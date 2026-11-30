import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { jidNormalizedUser } from '@whiskeysockets/baileys';
import type { AnyMessageContent, WASocket } from '@whiskeysockets/baileys';
import type { Doggin } from './bot.js';

type Connection = { socket: WASocket; signal: AbortSignal };
type Message = { id: string; text: string; image?: Buffer };
const maxImage = 10 * 1024 ** 2;
const maxBody = Math.ceil(maxImage / 3) * 4 + 24_000;

async function readMessage(req: IncomingMessage, destination: string): Promise<Message | undefined> {
  if (req.headers['content-type'] !== 'application/json' || Number(req.headers['content-length']) > maxBody) {
    req.resume();
    return;
  }
  let bytes = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBody) return;
    chunks.push(chunk);
  }
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return;
  }
  if (!data || data.destination !== destination || typeof data.id !== 'string' ||
      !/^3EB0[A-F0-9]{18}$/.test(data.id) || typeof data.text !== 'string' || data.text.length > 4000) return;
  if (data.image === undefined) return data.text.trim() ? { id: data.id, text: data.text } : undefined;
  if (typeof data.image !== 'string' || data.text.length > 1024) return;
  const image = Buffer.from(data.image, 'base64');
  if (image.length > maxImage || image[0] !== 0xff || image[1] !== 0xd8 || image[2] !== 0xff) return;
  return { id: data.id, text: data.text, image };
}

async function sendWithAck(socket: WASocket, jid: string, message: Message, signal: AbortSignal) {
  const acknowledged = Promise.withResolvers<string | undefined>();
  const onAck = ({ attrs }: { attrs: Record<string, string> }) => {
    if (attrs.id === message.id) acknowledged.resolve(attrs.error ?? '');
  };
  const cancel = () => acknowledged.resolve(undefined);
  socket.ws.on('CB:ack,class:message', onAck);
  signal.addEventListener('abort', cancel, { once: true });
  let timer: NodeJS.Timeout | undefined;
  try {
    signal.throwIfAborted();
    const content: AnyMessageContent = message.image
      ? { image: message.image, caption: message.text, mimetype: 'image/jpeg' }
      : { text: message.text, linkPreview: null };
    await socket.sendMessage(jid, content, {
      messageId: message.id, mediaUploadTimeoutMs: 25_000,
    });
    timer = setTimeout(cancel, 20_000);
    const error = await acknowledged.promise;
    if (error !== '') throw Object.assign(new Error('WhatsApp não confirmou o envio do WHADIS.'), { statusCode: Number(error) });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    socket.ws.off('CB:ack,class:message', onAck);
  }
}

export class Whadis {
  #connection?: Connection;
  #destinationJid?: string;
  #sending = false;
  #server = createServer({ requestTimeout: 10_000 }, (req, res) => {
    void this.#handle(req, res).catch(() => {
      if (!res.destroyed && !res.writableEnded) res.writeHead(502).end();
    });
  });

  constructor(
    private readonly destination: string,
    private readonly bot: Pick<Doggin, 'sendWhadis'>,
    private readonly isPaused: () => boolean,
  ) {}

  async start(directory: string) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw new Error('Diretório do WHADIS inválido.');
    await chmod(directory, 0o700);
    const path = join(directory, 'send.sock');
    const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previous) {
      if (!previous.isSocket()) throw new Error('Caminho de envio do WHADIS inválido.');
      await unlink(path);
    }
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(path, () => {
        this.#server.off('error', reject);
        resolve();
      });
    });
    await chmod(path, 0o600);
  }

  setConnection(connection?: Connection) {
    this.#connection = connection;
    this.#destinationJid = undefined;
  }

  async #handle(req: IncomingMessage, res: ServerResponse) {
    const connection = this.#connection;
    const ready = connection && !connection.signal.aborted && !this.isPaused();
    if (req.method === 'GET' && req.url === '/ready') return res.writeHead(ready ? 204 : 503).end();
    if (req.method !== 'POST' || req.url !== '/send') return res.writeHead(404).end();
    if (!ready || this.#sending) {
      req.resume();
      return res.writeHead(503).end();
    }
    const message = await readMessage(req, this.destination);
    if (!message) return res.writeHead(400).end();
    if (res.destroyed || this.#sending || this.#connection !== connection || connection.signal.aborted || this.isPaused()) {
      return res.writeHead(503).end();
    }
    this.#sending = true;
    const request = new AbortController();
    const disconnect = () => request.abort();
    res.once('close', disconnect);
    const signal = AbortSignal.any([connection.signal, request.signal, AbortSignal.timeout(175_000)]);
    try {
      const { socket } = connection;
      if (!this.#destinationJid) {
        const contacts = await socket.onWhatsApp(this.destination);
        const target = contacts?.find(({ exists, jid }) => exists && jid)?.jid;
        const jid = jidNormalizedUser(target);
        const sender = [socket.user?.id, socket.user?.lid, socket.user?.phoneNumber].map(jidNormalizedUser);
        if (!jid || !/^\d+@(s\.whatsapp\.net|lid|hosted|hosted\.lid)$/.test(jid) || sender.includes(jid)) {
          return res.writeHead(422).end();
        }
        signal.throwIfAborted();
        this.#destinationJid = jid;
      }
      const chat = this.#destinationJid;
      const sent = await this.bot.sendWhadis(chat, Boolean(message.image), signal,
        () => sendWithAck(socket, chat, message, signal));
      return res.writeHead(sent ? 204 : 503).end();
    } finally {
      res.off('close', disconnect);
      this.#sending = false;
    }
  }

  async close() {
    if (this.#server.listening) await new Promise<void>(resolve => this.#server.close(() => resolve()));
  }
}
