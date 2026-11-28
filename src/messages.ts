import { createDecipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getMediaKeys, isJidGroup, jidNormalizedUser } from '@whiskeysockets/baileys';
import type { proto, WAMessage, WAMessageKey, WASocket } from '@whiskeysockets/baileys';
import { MediaError } from './media.js';

const documentTypes = new Set([
  'image/jpeg', 'image/png', 'image/apng', 'image/webp', 'image/gif',
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/3gpp',
]);

function contentOf(content?: proto.IMessage | null) {
  for (let depth = 0; content && depth < 5; depth += 1) {
    const inner = content.ephemeralMessage?.message ?? content.documentWithCaptionMessage?.message;
    if (!inner) return content;
    content = inner;
  }
}

export function messageText(content?: proto.IMessage | null) {
  const value = contentOf(content);
  return value?.conversation ?? value?.extendedTextMessage?.text ?? value?.imageMessage?.caption ??
    value?.videoMessage?.caption ?? value?.documentMessage?.caption ?? '';
}

type Media = (
  | { type: 'image'; content: proto.Message.IImageMessage }
  | { type: 'video'; content: proto.Message.IVideoMessage }
  | { type: 'document'; content: proto.Message.IDocumentMessage }
) & { quote?: proto.IContextInfo };

export function findMedia(message?: proto.IMessage | null, includeQuoted = true): Media | undefined {
  const current = contentOf(message);
  const context = current?.extendedTextMessage?.contextInfo ?? current?.imageMessage?.contextInfo ??
    current?.videoMessage?.contextInfo ?? current?.documentMessage?.contextInfo;
  const quoted = includeQuoted ? contentOf(context?.quotedMessage) : undefined;
  for (const source of [current, quoted]) {
    const quote = source === quoted ? context ?? undefined : undefined;
    if (source?.viewOnceMessage || source?.viewOnceMessageV2 || source?.viewOnceMessageV2Extension) continue;
    if (source?.imageMessage && !source.imageMessage.viewOnce) {
      return { type: 'image', content: source.imageMessage, quote };
    }
    if (source?.videoMessage && !source.videoMessage.viewOnce) {
      return { type: 'video', content: source.videoMessage, quote };
    }
    if (source?.documentMessage && documentTypes.has(source.documentMessage.mimetype?.split(';')[0] ?? '')) {
      return { type: 'document', content: source.documentMessage, quote };
    }
  }
}

export function mediaReactionKey(socket: WASocket, incoming: WAMessage, media: Media): WAMessageKey | undefined {
  if (!media.quote) return incoming.key;
  const { stanzaId, participant, remoteJid } = media.quote;
  const chat = incoming.key.remoteJid;
  if (!chat || !stanzaId || (remoteJid && remoteJid !== chat && remoteJid !== incoming.key.remoteJidAlt)) return;
  const author = knownAccountIds(participant);
  if (!author.user) return;
  const me = knownAccountIds(socket.user?.id, socket.user?.lid, socket.user?.phoneNumber);
  const fromMe = author.user === me.phone || author.user === me.lid;
  return { id: stanzaId, remoteJid: chat, fromMe, participant: isJidGroup(chat) ? author.user : undefined };
}

function cdnUrl(value?: string | null): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
    if (url.hostname.endsWith('.whatsapp.net')) return url.href;
  } catch {
    return;
  }
}

export async function loadMedia(media: Media, limit: number, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const { mediaKey, fileLength, fileSha256 } = media.content;
  if (Number(fileLength ?? 0) > limit) throw new MediaError('Esse arquivo passa do limite de tamanho do Doggin.');
  const url = cdnUrl(media.content.url);
  const path = media.content.directPath;
  const directPath = path && /^\/[^/\\]/.test(path) && !/[\r\n\\]/.test(path) ? path : undefined;
  if (!mediaKey || mediaKey.length !== 32 || (!url && !directPath)) {
    throw new MediaError('Não consegui baixar essa mídia. Envie o arquivo de novo.');
  }
  const target = directPath ? new URL(directPath, url ?? 'https://mmg.whatsapp.net') : url!;
  const response = await fetch(target, {
    headers: { Origin: 'https://web.whatsapp.com' },
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    redirect: 'error',
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new MediaError('Não consegui baixar essa mídia. Envie o arquivo de novo.');
  }

  // An encrypted upload has at most 16 bytes of padding and a 10-byte tag.
  const encryptedLimit = limit + 26;
  const parts: Buffer[] = [];
  let bytes = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > encryptedLimit) throw new MediaError('Esse arquivo passa do limite de tamanho do Doggin.');
      parts.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  const encrypted = Buffer.concat(parts, bytes);
  if (encrypted.length < 26 || (encrypted.length - 10) % 16 !== 0) {
    throw new MediaError('O arquivo chegou incompleto. Envie a mídia de novo.');
  }
  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, media.type);
  if (!iv || !cipherKey || !macKey) throw new MediaError('Não consegui abrir o arquivo do WhatsApp.');
  const ciphertext = encrypted.subarray(0, -10);
  const tag = createHmac('sha256', macKey).update(iv).update(ciphertext).digest().subarray(0, 10);
  if (!timingSafeEqual(tag, encrypted.subarray(-10))) {
    throw new MediaError('O arquivo chegou incompleto. Envie a mídia de novo.');
  }
  const decrypt = createDecipheriv('aes-256-cbc', cipherKey, iv);
  const result = Buffer.concat([decrypt.update(ciphertext), decrypt.final()]);
  if (result.length > limit) throw new MediaError('Esse arquivo passa do limite de tamanho do Doggin.');
  if (fileSha256?.length === 32 && !timingSafeEqual(fileSha256, createHash('sha256').update(result).digest())) {
    throw new MediaError('O arquivo chegou incompleto. Envie a mídia de novo.');
  }
  return result;
}

export function knownAccountIds(...ids: (string | null | undefined)[]) {
  const normalized = ids.map(id => jidNormalizedUser(id ?? undefined));
  const lid = normalized.find(id => /^\d+@lid$/.test(id));
  const phone = normalized.find(id => /^\d+@s\.whatsapp\.net$/.test(id));
  return { lid, phone, user: phone ?? lid };
}

export async function accountIds(socket: WASocket, ...ids: (string | null | undefined)[]) {
  let { lid, phone } = knownAccountIds(...ids);
  if (lid && !phone) {
    const known = await socket.signalRepository.lidMapping.getPNForLID(lid);
    const mapped = jidNormalizedUser(known ?? undefined);
    if (/^\d+@s\.whatsapp\.net$/.test(mapped)) phone = mapped;
  }
  return { lid, phone, user: phone ?? lid };
}

export function senderIds(socket: WASocket, message: WAMessage, group: boolean) {
  const { participant, participantAlt, remoteJid, remoteJidAlt } = message.key;
  return group ? accountIds(socket, participant, participantAlt) : accountIds(socket, remoteJid, remoteJidAlt);
}

export function transportStatus(error: unknown) {
  const response = error as { output?: { statusCode?: unknown }; statusCode?: unknown };
  const code = response?.output?.statusCode ?? response?.statusCode;
  return typeof code === 'number' ? code : undefined;
}
