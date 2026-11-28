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
  soundMaxSeconds: 2,
};
const botConfig = (env = {}) => readConfig({ DOGGIN_SEND_INTERVAL_MS: '100', DOGGIN_CHAT_INTERVAL_MS: '100', ...env });
let dir;
let image;
let gif;
let video;
let silentVideo;
let stillVideo;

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
  silentVideo = await make('silent.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=96x48:r=12:d=1.5', '-c:v', 'libx264']);
  stillVideo = await make('still.mp4', [
    '-f', 'lavfi', '-i', 'color=navy:s=96x48:r=15:d=2',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=2', '-c:v', 'libx264', '-c:a', 'aac', '-shortest',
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

function* webpChunks(webp) {
  for (let offset = 12; offset + 8 <= webp.length;) {
    const length = webp.readUInt32LE(offset + 4);
    yield { tag: webp.toString('ascii', offset, offset + 4), offset };
    offset += 8 + length + (length % 2);
  }
}

function animationLoops(webp) {
  for (const { tag, offset } of webpChunks(webp)) {
    if (tag === 'ANIM') return webp.readUInt16LE(offset + 12);
  }
}

async function decodedSamples(name) {
  const { stdout } = await exec(config.ffmpeg, [
    '-v', 'error', '-i', join(dir, name), '-map', '0:a:0', '-f', 's16le', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024 });
  return stdout;
}

test('foto retangular preenche o quadrado de 512 por 512 abaixo de 100 KB', async () => {
  const landscape = join(dir, 'landscape.png');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x48',
    '-vf', 'drawbox=x=24:y=0:w=48:h=48:color=lime:t=fill', '-frames:v', '1', '-threads', '1', landscape,
  ]);
  const result = await convertMedia(await readFile(landscape), { mode: 'sticker' }, config);
  assert.equal(result.kind, 'sticker');
  assert.equal(result.animated, false);
  assert.ok(result.webp.length < 100_000);
  const { streams } = await probe('photo.webp', result.webp);
  assert.equal(streams[0].codec_name, 'webp');
  assert.deepEqual([streams[0].width, streams[0].height], [512, 512]);
  const { stdout: corner } = await exec(config.ffmpeg, [
    '-v', 'error', '-i', join(dir, 'photo.webp'), '-vf', 'crop=2:2:0:0',
    '-frames:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1',
  ], { encoding: 'buffer' });
  assert.ok(corner[1] > 200);
  assert.ok(corner[0] < 50);
  assert.equal(corner[3], 255);
});

test('GIF e vídeo sem faixa de áudio viram WebP animado abaixo de 500 KB', async () => {
  for (const [source, preferAudio] of [[gif, false], [silentVideo, true]]) {
    const result = await convertMedia(source, { mode: 'sticker', preferAudio }, config);
    assert.equal(result.kind, 'sticker');
    assert.equal(result.animated, true);
    assert.ok(result.webp.length < 500_000);
    assert.ok(webpDuration(result.webp) > 800);
    assert.ok(webpDuration(result.webp) <= 2100);
    assert.equal(animationLoops(result.webp), 0);
  }
});

test('um quadro transparente substitui o quadro opaco anterior mantendo a cadência do APNG', async () => {
  const file = join(dir, 'transparente.png');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', "color=red:s=64x64:r=2:d=1,format=rgba,geq=r=255:g=0:b=0:a='255*eq(N,0)'",
    '-frames:v', '2', '-c:v', 'apng', '-threads', '1', '-f', 'apng', file,
  ], { timeout: 10_000 });
  const result = await convertMedia(await readFile(file), { mode: 'sticker' }, config);
  assert.equal(result.kind, 'sticker');
  const frames = [...webpChunks(result.webp)].filter(({ tag }) => tag === 'ANMF');
  assert.deepEqual(frames.map(({ offset }) => result.webp.readUIntLE(offset + 20, 3)), [500, 500]);
  const transparent = frames[1].offset;
  assert.equal(result.webp[20] & 0x10, 0x10);
  assert.equal(result.webp[transparent + 23] & 0x02, 0x02);
  assert.equal(result.webp.toString('ascii', transparent + 24, transparent + 28), 'ALPH');
});

test('o som nativo gera uma faixa Opus sincronizada com a animação', async () => {
  for (const [source, request] of [[video, { mode: 'native' }], [stillVideo, { mode: 'sticker', preferAudio: true }]]) {
    const result = await convertMedia(source, request, config);
    assert.equal(result.kind, 'soundSticker');
    assert.equal(result.durationMs, webpDuration(result.webp));
    assert.equal(animationLoops(result.webp), 1);
    const { streams, format } = await probe('sound.ogg', result.opus);
    assert.equal(streams[0].codec_name, 'opus');
    assert.ok(Math.abs(Number(format.duration) - result.durationMs / 1000) < 0.1);
    const samples = await decodedSamples('sound.ogg');
    assert.equal(samples.length / 2, result.durationMs * 48);
    let peak = 0;
    for (let i = 0; i < samples.length; i += 2) peak = Math.max(peak, Math.abs(samples.readInt16LE(i)));
    assert.ok(peak > 512, 'O tom de teste precisa estar presente no áudio decodificado');
  }
});

test('o áudio que passa do final do vídeo termina com o ciclo da figurinha', async () => {
  const file = join(dir, 'audio-longer.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=15:d=2',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=4',
    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', file,
  ], { timeout: 10_000 });
  const result = await convertMedia(await readFile(file), { mode: 'native' }, readConfig({}));
  assert.equal(result.kind, 'soundSticker');
  assert.equal(result.durationMs, 2_000);
  assert.equal(webpDuration(result.webp), result.durationMs);
  assert.equal(animationLoops(result.webp), 1);
  await writeFile(join(dir, 'audio-trimmed.ogg'), result.opus);
  assert.equal((await decodedSamples('audio-trimmed.ogg')).length / 2, result.durationMs * 48);
});

test('uma figurinha sonora respeita o limite configurado de dez segundos', async () => {
  const file = join(dir, 'long-video.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=15:d=12',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=12',
    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', '-shortest', file,
  ], { timeout: 10_000 });
  const result = await convertMedia(await readFile(file), { mode: 'sticker', preferAudio: true },
    readConfig({ DOGGIN_SOUND_MAX_SECONDS: '10' }));
  assert.equal(result.kind, 'soundSticker');
  assert.ok(result.durationMs >= 9_990 && result.durationMs <= 10_000, `A animação durou ${result.durationMs} ms`);
  assert.equal(webpDuration(result.webp), result.durationMs);
  assert.ok(result.webp.length <= 500_000);
  const { streams, format } = await probe('long-sound.ogg', result.opus);
  assert.equal(streams[0].codec_name, 'opus');
  assert.ok(Math.abs(Number(format.duration) - 10) < 0.1);
});

test('uma figurinha sonora de 30 segundos cabe em 500 KB com áudio e animação sincronizados', async () => {
  const file = join(dir, 'extended-video.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=24:d=32',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=32',
    '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-crf', '29', '-c:a', 'aac', '-shortest', file,
  ], { timeout: 10_000 });
  const result = await convertMedia(await readFile(file), { mode: 'sticker', preferAudio: true },
    readConfig({ DOGGIN_SOUND_MAX_SECONDS: '30' }));
  assert.equal(result.kind, 'soundSticker');
  assert.equal(result.durationMs, 30_000);
  assert.equal(webpDuration(result.webp), result.durationMs);
  assert.equal(animationLoops(result.webp), 1);
  assert.ok(result.webp.length <= 500_000);
  assert.equal(result.webp.toString('ascii', 12, 16), 'VP8X');
  assert.deepEqual([result.webp.readUIntLE(24, 3) + 1, result.webp.readUIntLE(27, 3) + 1], [512, 512]);
  await writeFile(join(dir, 'extended-sound.ogg'), result.opus);
  const samples = await decodedSamples('extended-sound.ogg');
  assert.equal(samples.length / 2, result.durationMs * 48);
  let peak = 0;
  for (let i = samples.length - 9600; i < samples.length; i += 2) {
    peak = Math.max(peak, Math.abs(samples.readInt16LE(i)));
  }
  assert.ok(peak > 512, 'O tom de teste precisa continuar presente no fim do áudio');
});

test('a figurinha preserva a cadência original com quadros regulares e variáveis', async () => {
  const file = join(dir, 'fps-original.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x96:r=25:d=0.8',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=0.8',
    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', '-shortest', file,
  ], { timeout: 10_000 });
  const result = await convertMedia(await readFile(file), { mode: 'native' }, readConfig({}));
  assert.equal(result.kind, 'soundSticker');
  assert.equal(result.durationMs, 800);
  assert.ok(result.webp.length <= 500_000);
  const frameTimes = [...webpChunks(result.webp)].filter(({ tag }) => tag === 'ANMF')
    .map(({ offset }) => result.webp.readUIntLE(offset + 20, 3));
  assert.deepEqual(frameTimes, Array(20).fill(40));

  const variable = join(dir, 'fps-variable.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-i', file, '-vf', "select='not(eq(mod(n,4),1))'",
    '-fps_mode', 'vfr', '-c:v', 'libx264', '-threads', '1', '-c:a', 'copy', variable,
  ], { timeout: 10_000 });
  const uneven = await convertMedia(await readFile(variable), { mode: 'native' }, readConfig({}));
  assert.equal(uneven.kind, 'soundSticker');
  assert.equal(uneven.durationMs, 800);
  const unevenTimes = [...webpChunks(uneven.webp)].filter(({ tag }) => tag === 'ANMF')
    .map(({ offset }) => uneven.webp.readUIntLE(offset + 20, 3));
  assert.deepEqual(unevenTimes, Array.from({ length: 5 }, () => [80, 40, 40]).flat());
});

test('uma figurinha sonora detalhada mantém o movimento em quadros WebP independentes', async () => {
  const file = join(dir, 'moving-sound.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x160:r=24:d=12.5',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=12.5',
    '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-crf', '33', '-c:a', 'aac', '-shortest', file,
  ], { timeout: 10_000 });
  const result = await convertMedia(await readFile(file), { mode: 'native' }, readConfig({}));
  assert.equal(result.kind, 'soundSticker');
  assert.equal(result.durationMs, 12_500);
  assert.equal(webpDuration(result.webp), result.durationMs);
  assert.ok(result.webp.length <= 500_000);
  const frames = [...webpChunks(result.webp)].filter(({ tag }) => tag === 'ANMF');
  assert.ok(frames.length >= 100, `A animação ficou com ${frames.length} quadros`);
  for (const { offset } of frames) {
    const bounds = [8, 11, 14, 17].map(field => result.webp.readUIntLE(offset + field, 3));
    assert.deepEqual(bounds, [0, 0, 511, 511]);
    assert.equal(result.webp[offset + 23] & 0x02, 0x02);
  }
  await writeFile(join(dir, 'moving-sound.ogg'), result.opus);
  assert.equal((await decodedSamples('moving-sound.ogg')).length / 2, result.durationMs * 48);
});

test('figurinha longa preenche o quadrado e mantém o áudio até o último quadro mesmo com metadados de cor reservados', async () => {
  const file = join(dir, 'reserved-color.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=12:d=75.25',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=76',
    '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-crf', '30', '-c:a', 'aac',
    '-bsf:v', 'h264_metadata=matrix_coefficients=3:colour_primaries=3:transfer_characteristics=3', file,
  ], { timeout: 10_000 });
  const input = await readFile(file);
  const { streams } = await probe('original-color.mp4', input);
  assert.equal(streams[0].color_space, 'reserved');

  const result = await convertMedia(input, { mode: 'sticker', preferAudio: true }, readConfig({}));
  assert.equal(result.kind, 'soundSticker');
  assert.equal(result.durationMs, 75_250);
  assert.equal(webpDuration(result.webp), result.durationMs);
  assert.equal(animationLoops(result.webp), 1);
  assert.ok(result.webp.length <= 500_000);
  assert.equal(result.webp.toString('ascii', 12, 16), 'VP8X');
  assert.deepEqual([result.webp.readUIntLE(24, 3) + 1, result.webp.readUIntLE(27, 3) + 1], [512, 512]);
  await writeFile(join(dir, 'reserved-sound.ogg'), result.opus);
  assert.equal((await decodedSamples('reserved-sound.ogg')).length / 2, result.durationMs * 48);
});

test('o MP4 com áudio preserva as dimensões, a taxa de quadros e a duração do vídeo', async () => {
  const input = join(dir, 'unframed-input.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x160:r=25:d=8',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=8',
    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', '-shortest', input,
  ], { timeout: 10_000 });
  const result = await convertMedia(await readFile(input), { mode: 'video' }, readConfig({}));
  assert.equal(result.kind, 'soundVideo');
  const { streams } = await probe('reaction.mp4', result.video);
  assert.deepEqual(streams.map(stream => stream.codec_name), ['h264', 'aac']);
  assert.deepEqual([streams[0].width, streams[0].height], [96, 160]);
  assert.equal(streams[0].avg_frame_rate, '25/1');
  assert.deepEqual(streams.map(stream => Number(stream.duration)), [8, 8]);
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

test('o grupo principal e !som respondem vídeos longos com MP4 e !fig pede figurinha', async t => {
  const file = join(dir, 'long-quality-input.mp4');
  await exec(config.ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=96x160:r=25:d=11',
    '-f', 'lavfi', '-i', 'sine=f=880:r=48000:d=11',
    '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', '-shortest', file,
  ], { timeout: 10_000 });
  const original = await whatsappMedia(await readFile(file), 'video');
  t.mock.method(globalThis, 'fetch', async () => new Response(original.encrypted));

  const chat = '123@g.us';
  const user = '5511000000000@s.whatsapp.net';
  const store = new Store(':memory:');
  store.setGroupSettings({ mainGroup: chat, admin: null });
  const bot = new Doggin(botConfig({}), store);
  const delivered = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async () => {},
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test-output', directPath: '/test-output' }),
    relayMessage: async (_, content) => { delivered.push(content.videoMessage ? 'video' : 'sticker'); },
  };
  try {
    for (const [id, caption] of [['auto', ''], ['som', '!som'], ['fig', '!fig']]) {
      await bot.receive(socket, {
        key: { remoteJid: chat, participant: user, id }, message: { videoMessage: { ...original.content, caption } },
      }, new AbortController().signal);
      await bot.idle();
    }
    assert.deepEqual(delivered, ['video', 'video', 'sticker']);
  } finally {
    await bot.idle();
    store.close();
  }
});

test('reage à mídia do grupo principal e informa a cota após cada figurinha do Básico', async t => {
  const originals = {
    image: await whatsappMedia(image, 'image'),
    gif: await whatsappMedia(gif, 'document'),
    video: await whatsappMedia(video, 'video'),
  };
  for (const [type, original] of Object.entries(originals)) original.content.url += '/' + type;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const original = Object.values(originals).find(input => input.content.url === String(url));
    assert.ok(original);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    return new Response(original.encrypted);
  });
  const group = '120000000000000000@g.us';
  const user = '5511000000000@s.whatsapp.net';
  const secondary = '456@g.us';
  const store = new Store(':memory:');
  store.setGroupSettings({ mainGroup: group, admin: null });
  const bot = new Doggin(botConfig({ DOGGIN_FREE_GROUPS: secondary }), store);
  const text = [];
  const sent = [];
  const events = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async (chat, content, options) => {
      if (content.react) events.push([content.react.text, content.react.key.id, chat]);
      else {
        text.push(content.text);
        events.push(['texto', options.quoted.key.id, chat]);
      }
    },
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test-output', directPath: '/test-output' }),
    relayMessage: async (chat, content) => {
      sent.push({ chat, content });
      events.push(['figurinha', content.stickerMessage.contextInfo.stanzaId, chat]);
    },
  };
  const signal = new AbortController().signal;
  const process = async (id, caption, chat = group, type = 'image') => {
    const media = { ...originals[type].content, caption };
    const message = type === 'gif' ? { documentMessage: { ...media, mimetype: 'image/gif' } }
      : type === 'video' ? { videoMessage: media } : { imageMessage: media };
    await bot.receive(socket, {
      key: { remoteJid: chat, participant: user, id },
      message,
    }, signal);
    await bot.idle();
  };

  try {
    await process('pv', '!fig', user);
    await process('secundario', '', secondary);
    await bot.receive(socket, {
      key: { remoteJid: group, participant: user, id: 'citada' },
      message: { extendedTextMessage: { text: 'olá', contextInfo: { quotedMessage: { imageMessage: originals.image.content } } } },
    }, signal);
    await bot.idle();
    assert.equal(text.length, 0);
    assert.equal(sent.length, 0);
    assert.equal(events.length, 0);
    await process('sem-audio', '!som');
    assert.match(text.at(-1), /não tem uma faixa de áudio/);
    assert.deepEqual(events.map(event => event[0]), ['⏳', 'texto', '⚠️']);
    await process('foto', 'legenda sem comando');
    await process('gif', '', group, 'gif');
    await process('video', '', group, 'video');
    assert.deepEqual(text.slice(1).map(value => value.match(/(\d) de 3/)[1]), ['2', '1', '0']);
    assert.deepEqual(events.slice(3), ['foto', 'gif', 'video'].flatMap(id =>
      ['⏳', 'figurinha', '✅', 'texto'].map(event => [event, id, group])));
    const before = events.length;
    await process('cota-automatica', '');
    assert.deepEqual(events.slice(before), [['texto', 'cota-automatica', group]]);
    assert.match(text.at(-1), /0 de 3 figurinhas disponíveis hoje/);
    await process('cota-comando', '!fig');
    assert.equal(sent.length, 3);
    assert.ok(sent.every(msg => msg.chat === group && msg.content.stickerMessage?.width === 512));
    assert.deepEqual(sent.map(msg => msg.content.stickerMessage.isAnimated), [false, true, true]);
    assert.deepEqual(store.history(user).map(row => [row.media, row.format]).sort(), [
      ['gif', 'sticker'], ['image', 'sticker'], ['video', 'soundSticker'],
    ]);
    assert.match(text.at(-1), /0 de 3 figurinhas disponíveis hoje/);
    await process('foto', '');
    assert.equal(sent.length, 3);

    store.grantPlus(user, 30);
    await process('pv-plus-sem-comando', '', user);
    assert.equal(sent.length, 3);
    const previousTextCount = text.length;
    await process('pv-plus', '!fig', user);
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1).chat, user);
    assert.equal(text.length, previousTextCount);
    assert.deepEqual(events.slice(-3), ['⏳', 'figurinha', '✅'].map(event => [event, 'pv-plus', user]));
    assert.ok(store.history(user).some(row => row.plan === 'plus' && row.media === 'image' && row.format === 'sticker'));
  } finally {
    await bot.idle();
    store.close();
  }
});

test('uma pessoa pode enviar três vídeos juntos no grupo principal', async t => {
  const original = await whatsappMedia(video, 'video');
  const allowDownload = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async () => {
    await allowDownload.promise;
    return new Response(original.encrypted);
  });
  const user = '5511000000000@s.whatsapp.net';
  const group = '123@g.us';
  const config = botConfig();
  const store = new Store(':memory:');
  store.setGroupSettings({ mainGroup: group, admin: null });
  const bot = new Doggin(config, store);
  const delivered = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async () => {},
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test-output', directPath: '/test-output' }),
    relayMessage: async (_, content) => { delivered.push(content.stickerMessage.contextInfo.stanzaId); },
  };
  const connection = new AbortController();
  const ids = ['video-1', 'video-2', 'video-3'];
  try {
    await Promise.all(ids.map(id => bot.receive(socket, {
      key: { remoteJid: group, participant: user, id }, message: { videoMessage: original.content },
    }, connection.signal)));
    assert.equal(bot.status().conversion.accepted, 3);
    assert.equal(bot.status().conversion.waiting, 2);
    allowDownload.resolve();
    await bot.idle();
    assert.deepEqual(delivered, ids);
    assert.deepEqual(store.history(user).map(row => row.format), ['soundSticker', 'soundSticker', 'soundSticker']);
    assert.equal(store.used(user, config.dayFormat.format(Date.now())), 3);
  } finally {
    connection.abort();
    allowDownload.resolve();
    await bot.idle();
    store.close();
  }
});

test('envia figurinha sonora no privado ao pedir !fig em um vídeo citado', async t => {
  const original = await whatsappMedia(video, 'video');
  t.mock.method(globalThis, 'fetch', async () => new Response(original.encrypted));
  const user = '5511000000000@s.whatsapp.net';
  const store = new Store(':memory:');
  store.grantPlus(user, 30);
  const bot = new Doggin(botConfig({ DOGGIN_SOUND_MAX_SECONDS: '2' }), store);
  const types = [];
  const wire = [];
  const reactions = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async (_, content) => {
      assert.ok(content.react);
      reactions.push([content.react.text, content.react.key.id]);
    },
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
      message: { extendedTextMessage: { text: '!fig', contextInfo: {
        stanzaId: 'video-citado', participant: user, quotedMessage: { videoMessage: original.content },
      } } },
    }, new AbortController().signal);
    await bot.idle();
    assert.deepEqual(types, ['sticker', 'audio']);
    assert.deepEqual(reactions, [['⏳', 'video-citado'], ['✅', 'video-citado']]);
    assert.equal(wire.length, 1);
    assert.ok(Buffer.from(wire[0]).includes(Buffer.from('audio/ogg')));
    assert.equal(store.history(user)[0].format, 'soundSticker');
  } finally {
    await bot.idle();
    store.close();
  }
});

test('desativar o bot cancela a conversão pendente e permite retomar o atendimento', { timeout: 5000 }, async t => {
  const original = await whatsappMedia(image, 'image');
  const started = Promise.withResolvers();
  const download = t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    started.resolve();
    await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    assert.fail('O download deveria ter sido cancelado');
  });
  const store = new Store(':memory:');
  const group = '123@g.us';
  const user = '5511000000000@s.whatsapp.net';
  const config = botConfig({ DOGGIN_FREE_GROUPS: group });
  const bot = new Doggin(config, store);
  const calls = [];
  const connection = new AbortController();
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async (_, content) => { calls.push(content.react?.text ?? content.text); },
    relayMessage: async () => { calls.push('figurinha'); },
  };
  const receive = (id, message) => bot.receive(socket, {
    key: { remoteJid: group, participant: user, id }, message,
  }, connection.signal);
  try {
    await receive('pendente', { imageMessage: { ...original.content, caption: '!fig' } });
    await started.promise;
    bot.setEnabled(false);
    await bot.idle();
    assert.equal(bot.status().enabled, false);
    assert.deepEqual(calls, ['⏳']);
    assert.equal(store.used(user, config.dayFormat.format(Date.now())), 0);
    await receive('durante', { conversation: '!ajuda' });
    assert.deepEqual(calls, ['⏳']);
    assert.equal(download.mock.callCount(), 1);
    bot.setEnabled(true);
    await receive('depois', { conversation: '!ajuda' });
    await bot.idle();
    assert.equal(bot.status().enabled, true);
    assert.match(calls.at(-1), /Doggin/);
  } finally {
    connection.abort();
    await bot.idle();
    store.close();
  }
});

test('o modo de teste converte mídia na conversa consigo mesmo sem Plus', async t => {
  const original = await whatsappMedia(image, 'image');
  const download = t.mock.method(globalThis, 'fetch', async () => new Response(original.encrypted));
  const store = new Store(':memory:');
  const bot = new Doggin(botConfig({ DOGGIN_MODE: 'test' }), store);
  const sent = [];
  const phone = '5511999999999@s.whatsapp.net';
  const lid = '1234@lid';
  const socket = {
    user: { id: '5511999999999:55@s.whatsapp.net', lid },
    sendMessage: async (_, content) => assert.ok(content.react),
    waUploadToServer: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/test-output', directPath: '/test-output' }),
    relayMessage: async (chat, content) => sent.push({ chat, content }),
  };
  const signal = new AbortController().signal;
  const process = (remoteJid, fromMe, id) => bot.receive(socket, {
    key: { remoteJid, remoteJidAlt: remoteJid === lid ? phone : undefined, fromMe, id },
    message: { imageMessage: { ...original.content, caption: '!fig' } },
  }, signal);
  try {
    await process('5511888888888@s.whatsapp.net', true, 'outra-conversa');
    await process('5511888888888@s.whatsapp.net', false, 'terceiro');
    await process('123@g.us', true, 'grupo');
    assert.equal(download.mock.callCount(), 0);
    assert.equal(store.plusUntil(phone), 0);
    await process(lid, true, 'minha-foto');
    await bot.idle();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat, lid);
    assert.equal(sent[0].content.stickerMessage?.width, 512);
  } finally {
    await bot.idle();
    store.close();
  }
});

test('uma rajada de 200 comandos respeita a capacidade e libera a cota ao desconectar', async t => {
  const original = await whatsappMedia(image, 'image');
  const release = Promise.withResolvers();
  const download = t.mock.method(globalThis, 'fetch', async () => {
    await release.promise;
    return new Response(original.encrypted);
  });
  const store = new Store(':memory:');
  const group = '123@g.us';
  const conf = botConfig({ DOGGIN_FREE_GROUPS: group, DOGGIN_WORKERS: '2', DOGGIN_QUEUE_SIZE: '3', DOGGIN_CHAT_QUEUE_SIZE: '5' });
  const bot = new Doggin(conf, store);
  const controller = new AbortController();
  const day = conf.dayFormat.format(Date.now());
  const user = index => `${5511888880000 + index}@s.whatsapp.net`;
  const texts = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async (_, content) => { if (content.text) texts.push(content.text); },
    waUploadToServer: async () => assert.fail('Upload após desconexão'),
    relayMessage: async () => assert.fail('Envio após desconexão'),
  };
  const burst = Array.from({ length: 200 }, (_, index) => bot.receive(socket, {
    key: { remoteJid: group, participant: user(index), id: String(index) },
    message: { imageMessage: { ...original.content, caption: '!fig' } },
  }, controller.signal));
  try {
    await Promise.all(burst);
    assert.deepEqual(bot.status().conversion, { running: 2, waiting: 3, accepted: 5, saturated: 195, expired: 0 });
    assert.equal(download.mock.callCount(), 2);
    assert.equal(texts.length, 1);
    assert.match(texts[0], /fila está cheia/);
    assert.equal(store.used(user(4), day), 1);
    assert.equal(store.used(user(5), day), 0);
  } finally {
    controller.abort();
    release.resolve();
    await bot.idle();
    try {
      for (let index = 0; index < 5; index += 1) assert.equal(store.used(user(index), day), 0);
      assert.equal(download.mock.callCount(), 2);
    } finally {
      store.close();
    }
  }
});

test('bloqueio enquanto a mídia é preparada impede a entrega e devolve a cota', async t => {
  const original = await whatsappMedia(image, 'image');
  t.mock.method(globalThis, 'fetch', async () => new Response(original.encrypted));
  const store = new Store(':memory:');
  const group = '123@g.us';
  const user = '5511000000000@s.whatsapp.net';
  const config = botConfig({ DOGGIN_FREE_GROUPS: group });
  const bot = new Doggin(config, store);
  let uploaded = 0;
  let sent = 0;
  const reactions = [];
  const socket = {
    user: { id: '5511999999999@s.whatsapp.net' },
    sendMessage: async (_, content) => {
      if (content.react) reactions.push(content.react.text);
      else sent += 1;
    },
    waUploadToServer: async () => {
      uploaded += 1;
      store.block(user, 'Teste');
      return { mediaUrl: 'https://mmg.whatsapp.net/test-output', directPath: '/test-output' };
    },
    relayMessage: async () => { sent += 1; },
  };
  try {
    await bot.receive(socket, {
      key: { remoteJid: group, participant: user, id: 'bloqueado' },
      message: { imageMessage: { ...original.content, caption: '!fig' } },
    }, new AbortController().signal);
    await bot.idle();
    assert.equal(uploaded, 1);
    assert.equal(sent, 0);
    assert.deepEqual(reactions, ['⏳']);
    assert.equal(store.used(user, config.dayFormat.format(Date.now())), 0);
    assert.equal(store.history(user).length, 0);
  } finally {
    await bot.idle();
    store.close();
  }
});

test('o bot responde só nas conversas liberadas e ignora um assinante bloqueado', async () => {
  const store = new Store(':memory:');
  const user = '5511000000000@s.whatsapp.net';
  const lid = '1234@lid';
  const community = '123@g.us';
  const otherGroup = '456@g.us';
  const bot = new Doggin(botConfig({ DOGGIN_FREE_GROUPS: community }), store);
  const replies = [];
  const socket = { sendMessage: async (chat, { text }) => { replies.push({ chat, text }); } };
  const signal = new AbortController().signal;
  let id = 0;
  const command = async (remoteJid, conversation) => {
    await bot.receive(socket, {
      key: { remoteJid, participant: user, id: String(++id) },
      message: { conversation },
    }, signal);
    await bot.idle();
  };
  try {
    await command(user, '!plano id');
    await command(user, '!ajuda');
    await command(otherGroup, '!ajuda');
    await command(otherGroup, '!grupo id');
    await command(otherGroup, '!grupo ativar');
    assert.equal(replies.length, 0);
    assert.equal(store.groupIsActive(otherGroup), false);
    assert.equal(store.reserve('pendente-privado', user, '2026-11-27', 3), 'reserved');
    assert.equal(store.beginSend('pendente-privado', { paidOnly: true }), undefined);
    assert.equal(store.cancel('pendente-privado'), true);

    await command(community, '!plano');
    assert.match(replies.at(-1).text, /Doggin Básico/);
    store.grantPlus(user, 30);
    await command(user, '!plano');
    assert.match(replies.at(-1).text, /Doggin Plus ativo/);
    await command(otherGroup, '!grupo ativar');
    assert.equal(replies.length, 2);
    assert.equal(store.groupIsActive(otherGroup), false);

    store.grantPlan(user, 'pro', 30);
    store.noteGroupAddition(otherGroup, '5511000000001@s.whatsapp.net');
    await command(otherGroup, '!grupo ativar');
    assert.equal(store.groupIsActive(otherGroup), false);
    assert.equal(replies.length, 2);

    store.noteGroupRemoval(otherGroup);
    store.noteGroupAddition(otherGroup, user);
    await command(otherGroup, '!ajuda');
    assert.equal(store.groupIsActive(otherGroup), true);
    assert.equal(replies.at(-1).chat, otherGroup);
    assert.match(replies.at(-1).text, /Doggin/);

    store.rememberIdentity(lid, user);
    store.block(lid, 'Teste de bloqueio');
    await command(user, '!ajuda');
    await command(community, '!plano');
    await command(otherGroup, '!grupo ativar');
    assert.equal(replies.length, 3);

    store.unblock(lid);
    await command(otherGroup, '!grupo desativar');
    assert.equal(store.groupIsActive(otherGroup), false);
    await command(otherGroup, '!fig');
    assert.equal(replies.length, 3);
    await command(otherGroup, '!grupo ativar');
    assert.equal(store.groupIsActive(otherGroup), true);
    assert.match(replies.at(-1).text, /Doggin ativado/);
  } finally {
    await bot.idle();
    store.close();
  }
});

test('um limite do WhatsApp pausa a saída até retomada manual', async () => {
  const store = new Store(':memory:');
  const bot = new Doggin(botConfig(), store);
  const user = '5511000000000@s.whatsapp.net';
  store.grantPlus(user, 30);
  let sent = 0;
  const limited = Object.assign(new Error('envio limitado'), { output: { statusCode: 429 } });
  const socket = { sendMessage: async () => { sent += 1; throw limited; } };
  const signal = new AbortController().signal;
  const help = id => bot.receive(socket, {
    key: { remoteJid: user, id },
    message: { conversation: '!ajuda' },
  }, signal);
  try {
    await assert.rejects(help('limite'), error => error === limited);
    await bot.idle();
    assert.equal(store.isPaused(), true);
    await help('pausado');
    assert.equal(sent, 1);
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
