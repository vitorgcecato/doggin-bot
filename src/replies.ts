import { generateWAMessageFromContent, prepareWAMessageMedia } from '@whiskeysockets/baileys';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { stickerSize } from './media.js';
import type { Result } from './media.js';
import { attachAudio, audioSidecar } from './sound.js';

export async function prepareReply(socket: WASocket, jid: string, quoted: WAMessage, result: Result) {
  const userJid = socket.user?.id;
  if (!userJid) throw new Error('A sessão ainda não está pronta para enviar mensagens.');
  const options = { upload: socket.waUploadToServer, mediaUploadTimeoutMs: 20_000 };
  if (result.kind === 'soundVideo') {
    const content = await prepareWAMessageMedia({
      video: result.video, mimetype: 'video/mp4', caption: 'Versão em vídeo com som.',
    }, options);
    return generateWAMessageFromContent(jid, content, { userJid, quoted });
  }

  const animated = result.kind === 'soundSticker' || result.animated;
  const visual = await prepareWAMessageMedia({
    sticker: result.webp, isAnimated: animated, width: stickerSize, height: stickerSize,
  }, options);
  const outgoing = generateWAMessageFromContent(jid, visual, { userJid, quoted });
  const sticker = outgoing.message?.stickerMessage;
  if (!sticker || !outgoing.message) throw new Error('O WhatsApp retornou uma figurinha vazia.');
  sticker.isAnimated = animated;
  if (result.kind === 'soundSticker') {
    const clips = await prepareWAMessageMedia({
      audio: result.opus,
      mimetype: 'audio/ogg; codecs=opus',
      seconds: Math.max(1, Math.ceil(result.durationMs / 1000)),
    }, options);
    const audio = clips.audioMessage;
    if (!audio?.mediaKey || !audio.fileEncSha256) throw new Error('Não consegui preparar o áudio da figurinha.');
    audio.streamingSidecar = await audioSidecar(result.opus, audio.mediaKey, audio.fileEncSha256);
    attachAudio(outgoing.message, audio);
  }
  return outgoing;
}
