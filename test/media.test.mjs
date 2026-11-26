import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { encryptedStream, proto } from '@whiskeysockets/baileys';
import { convertMedia, checkMediaTools, webpDuration } from '../dist/media.js';
import { readConfig } from '../dist/config.js';
import { Doggin } from '../dist/bot.js';
import { Store } from '../dist/store.js';
import { loadMedia } from '../dist/messages.js';

const exec = promisify(execFile);
const config = {
  ffmpeg: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobe: process.env.FFPROBE_PATH || 'ffprobe',
  maxInputBytes: 16 * 1024 * 1024,
  maxSeconds: 2,
};
let dir;
let image;
let gif;
let video;

before(async () => {
  await checkMediaTools(config);
  dir = await mkdtemp(join(tmpdir(), 'doggin-media-test-'));
  const make = async (name, args) => {
    const file = join(dir, name);
    await exec(config.ffmpeg, ['-v', 'error', ...args, '-threads', '1', file], { timeout: 10_000 });
    return readFile(file);
  };
  image = await make('photo.png', ['-f', 'lavfi', '-i', 'color=red:s=96x48', '-frames:v', '1']);
  gif = await make('motion.gif', ['-f', 'lavfi', '-i', 'testsrc2=s=96x48:r=12:d=1']);
  video = await make('audio.mp4', [
    '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=15:d=2.5',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=2.5', '-c:v', 'libx264', '-c:a', 'aac', '-shortest',
  ]);
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function probe(name, bytes) {
  const file = join(dir, name);
  await writeFile(file, bytes);
  const { stdout } = await exec(config.ffprobe, [
    '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file,
  ]);
  return JSON.parse(stdout);
}

test('foto vira WebP de 512 por 512 abaixo de 100 KB', async () => {
  const result = await convertMedia(image, { mode: 'sticker' }, config);
  assert.equal(result.kind, 'sticker');
  assert.equal(result.animated, false);
  assert.ok(result.webp.length < 100_000);
  const { streams } = await probe('photo.webp', result.webp);
  assert.equal(streams[0].codec_name, 'webp');
  assert.deepEqual([streams[0].width, streams[0].height], [512, 512]);
});

test('GIF e vídeo viram WebP animado abaixo de 500 KB', async () => {
  for (const source of [gif, video]) {
    const result = await convertMedia(source, { mode: 'sticker' }, config);
    assert.equal(result.kind, 'sticker');
    assert.equal(result.animated, true);
    assert.ok(result.webp.length < 500_000);
    assert.ok(webpDuration(result.webp) > 800);
    assert.ok(webpDuration(result.webp) <= 2100);
  }
});

test('o som nativo gera uma faixa Opus sincronizada com a animação', async () => {
  const result = await convertMedia(video, { mode: 'native' }, config);
  assert.equal(result.kind, 'soundSticker');
  assert.equal(result.durationMs, webpDuration(result.webp));
  const { streams, format } = await probe('sound.ogg', result.opus);
  assert.equal(streams[0].codec_name, 'opus');
  assert.ok(Math.abs(Number(format.duration) - result.durationMs / 1000) < 0.1);
});

test('o modo de compatibilidade produz um MP4 quadrado com áudio', async () => {
  const result = await convertMedia(video, { mode: 'video' }, config);
  assert.equal(result.kind, 'soundVideo');
  const { streams } = await probe('reaction.mp4', result.video);
  assert.deepEqual(streams.map(stream => stream.codec_name), ['h264', 'aac']);
  assert.deepEqual([streams[0].width, streams[0].height], [512, 512]);
});

test('som exige faixa de áudio e arquivo inválido gera erro compreensível', async () => {
  await assert.rejects(convertMedia(gif, { mode: 'native' }, config), /faixa de áudio/);
  await assert.rejects(convertMedia(Buffer.from('texto'), { mode: 'sticker' }, config), /abrir a mídia/);
});

async function whatsappMedia(input, type) {
  const info = await encryptedStream(input, type);
  try {
    return {
      encrypted: await readFile(info.encFilePath),
      content: {
        mediaKey: info.mediaKey,
        fileLength: info.fileLength,
        fileSha256: info.fileSha256,
        url: 'https://mmg.whatsapp.net/test-media',
      },
    };
  } finally {
    await rm(info.encFilePath, { force: true });
  }
}

test('processa foto no grupo Free até a cota e preserva a vaga em uma falha', async t => {
  const original = await whatsappMedia(image, 'image');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(String(url), original.content.url);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return new Response(original.encrypted);
  });
  const group = '120000000000000000@g.us';
  const user = '5511000000000@s.whatsapp.net';
  const store = new Store(':memory:');
  const bot = new Doggin(readConfig({ DOGGIN_FREE_GROUPS: group }), store);
  const text = [];
  const sent = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async (_, content) => text.push(content.text),
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test-output', directPath: '/test-output' }),
    relayMessage: async (chat, content) => sent.push({ chat, content }),
  };
  const signal = new AbortController().signal;
  const process = async (id, caption, chat = group) => {
    await bot.receive(socket, {
      key: { remoteJid: chat, participant: user, id },
      message: { imageMessage: { ...original.content, caption } },
    }, signal);
    await bot.idle();
  };

  try {
    await process('pv', '!fig', user);
    assert.match(text.at(-1), /recurso do Doggin Plus/);
    await process('sem-audio', '!som');
    assert.match(text.at(-1), /não tem uma faixa de áudio/);
    for (const id of ['fig1', 'fig2', 'fig3', 'fig4']) await process(id, '!fig');
    assert.equal(sent.length, 3);
    assert.ok(sent.every(msg => msg.chat === group && msg.content.stickerMessage?.width === 512));
    assert.match(text.at(-1), /usou as 3 figurinhas de hoje/);
    await process('fig1', '!fig');
    assert.equal(sent.length, 3);

    store.grantPlus(user, 30);
    await process('pv-plus', '!fig', user);
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1).chat, user);
  } finally {
    await bot.idle();
    store.close();
  }
});

test('prepara e envia a figurinha sonora pelo fluxo completo com transporte simulado', async t => {
  const original = await whatsappMedia(video, 'video');
  t.mock.method(globalThis, 'fetch', async () => new Response(original.encrypted));
  const user = '5511000000000@s.whatsapp.net';
  const store = new Store(':memory:');
  store.grantPlus(user, 30);
  const bot = new Doggin(readConfig({ DOGGIN_MAX_SECONDS: '2' }), store);
  const types = [];
  const wire = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async (_, content) => assert.fail(content.text),
    waUploadToServer: async (_, meta) => {
      types.push(meta.mediaType);
      return { mediaUrl: 'https://mmg.whatsapp.net/test-' + meta.mediaType, directPath: '/test-' + meta.mediaType };
    },
    relayMessage: async (_, content) => {
      assert.equal(content.stickerMessage?.isAnimated, true);
      wire.push(proto.Message.encode(content).finish());
    },
  };
  try {
    await bot.receive(socket, {
      key: { remoteJid: user, id: 'audio1' },
      message: { videoMessage: { ...original.content, caption: '!som' } },
    }, new AbortController().signal);
    await bot.idle();
    assert.deepEqual(types, ['sticker', 'audio']);
    assert.equal(wire.length, 1);
    assert.ok(Buffer.from(wire[0]).includes(Buffer.from('audio/ogg')));
  } finally {
    await bot.idle();
    store.close();
  }
});

test('descarta mídia se a assinatura de integridade do arquivo falhar', async t => {
  const original = await whatsappMedia(image, 'image');
  original.encrypted[0] ^= 1;
  t.mock.method(globalThis, 'fetch', async () => new Response(original.encrypted));
  await assert.rejects(loadMedia({ type: 'image', content: original.content }, 1024 * 1024,
    new AbortController().signal), /arquivo chegou incompleto/);
});
