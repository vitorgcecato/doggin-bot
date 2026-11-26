import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { proto } from '@whiskeysockets/baileys';
import { readConfig, parseCommand } from '../dist/config.js';
import { Store, lockSession } from '../dist/store.js';
import { Queue } from '../dist/queue.js';
import { Outbox } from '../dist/outbox.js';
import { findMedia, messageText, loadMedia } from '../dist/messages.js';
import { attachAudio } from '../dist/sound.js';

test('permite personalizar prefixo e aliases sem sobreposição', () => {
  const config = readConfig({ DOGGIN_PREFIX: '.', DOGGIN_STICKER_COMMAND: 'st,figurinha' });
  assert.equal(config.labels.sticker, '.st');
  assert.deepEqual(parseCommand('.FIGURINHA', config), { command: 'sticker', args: [] });
  assert.deepEqual(parseCommand('.som video', config), { command: 'sound', args: ['video'] });
  assert.equal(parseCommand('!fig', config), undefined);
  assert.throws(() => readConfig({ DOGGIN_STICKER_COMMAND: 'som' }), /mais de uma definição/);
});

test('a data da cota vira à meia-noite de São Paulo', () => {
  const { dayFormat } = readConfig({});
  assert.equal(dayFormat.format(Date.parse('2026-11-27T02:59:59.000Z')), '2026-11-26');
  assert.equal(dayFormat.format(Date.parse('2026-11-27T03:00:00.000Z')), '2026-11-27');
});

test('a cota reserva três pedidos, devolve falhas e guarda a confirmação', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doggin-store-test-'));
  const path = join(dir, 'state.sqlite');
  const phone = '5511000000000@s.whatsapp.net';
  const lid = '1234@lid';
  const day = '2026-11-26';
  let store = new Store(path);
  try {
    assert.equal(store.reserve('1', lid, day, 3), 'reserved');
    store.rememberIdentity(lid, phone);
    assert.equal(store.reserve('1', phone, day, 3), 'duplicate');
    assert.equal(store.reserve('2', phone, day, 3), 'reserved');
    assert.equal(store.reserve('3', lid, day, 3), 'reserved');
    assert.equal(store.reserve('4', phone, day, 3), 'quota');
    store.cancel('2');
    assert.equal(store.reserve('4', phone, day, 3), 'reserved');
    store.beginSend('1');
    store.markSent('1');
    store.beginSend('4');
    store.close();

    store = new Store(path);
    store.recover();
    assert.equal(store.used(phone, day), 2);
    assert.equal(store.reserve('1', phone, day, 3), 'duplicate');
    assert.equal(store.reserve('novo-dia', lid, '2026-11-27', 3), 'reserved');
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('o Plus cobre o mesmo usuário via LID e o grupo perde acesso na expiração', () => {
  const store = new Store(':memory:');
  try {
    const phone = '5511000000000@s.whatsapp.net';
    const lid = '1234@lid';
    const group = '123@g.us';
    const now = Date.now();
    assert.equal(store.activateGroup(group, lid, now), 'requires_plus');
    store.rememberIdentity(lid, phone);
    const expiry = store.grantPlus(phone, 1, now);
    assert.equal(store.plusUntil(lid), expiry);
    assert.equal(store.activateGroup(group, lid, now), 'activated');
    assert.equal(store.activateGroup(group, phone, now), 'active');
    assert.equal(store.groupIsActive(group, expiry), false);
    for (let request = 0; request < 5; request += 1) {
      assert.equal(store.reserve(String(request), lid, '2026-11-26', 3, now), 'reserved');
    }
    assert.equal(store.used(phone, '2026-11-26'), 0);
    store.revokePlus(lid);
    assert.equal(store.groupIsActive(group, now), false);
  } finally {
    store.close();
  }
});

test('duas instâncias não conseguem abrir a mesma sessão', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doggin-lock-test-'));
  const path = join(dir, 'lock.sqlite');
  const lock = lockSession(path);
  try {
    assert.throws(() => lockSession(path), /já está rodando/);
  } finally {
    lock.close();
    lockSession(path).close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a fila impede duas conversões do mesmo usuário e mantém a ordem', async () => {
  const errors = [];
  const queue = new Queue(1, 1, error => errors.push(error));
  const release = Promise.withResolvers();
  const order = [];
  assert.equal(queue.add({ owner: 'a', run: async () => { await release.promise; order.push('a'); } }), 'accepted');
  assert.equal(queue.add({ owner: 'a', run: async () => order.push('erro') }), 'already_queued');
  assert.equal(queue.add({ owner: 'b', run: async () => order.push('b') }), 'accepted');
  assert.equal(queue.add({ owner: 'c', run: async () => order.push('erro') }), 'full');
  release.resolve();
  await queue.idle();
  assert.deepEqual(order, ['a', 'b']);
  assert.deepEqual(errors, []);
});

test('a fila de envio limita texto, reserva uma vaga para mídia e espaça as mensagens', async () => {
  const outbox = new Outbox({ workers: 1, textQueueSize: 2, sendIntervalMs: 15, chatIntervalMs: 45, queueWaitMs: 5_000 });
  const signal = new AbortController().signal;
  const started = [];
  const release = Promise.withResolvers();
  const first = outbox.send('a', 'text', signal, async () => {
    started.push(performance.now());
    await release.promise;
  });
  const unexpected = async () => assert.fail('Envio excedente aceito');
  assert.equal(await outbox.send('a', 'text', signal, unexpected), false);
  const media = outbox.send('a', 'media', signal, async () => started.push(performance.now()));
  const second = outbox.send('b', 'text', signal, async () => started.push(performance.now()));
  assert.equal(await outbox.send('c', 'text', signal, unexpected), false);
  assert.equal(await outbox.send('d', 'media', signal, unexpected), false);
  assert.equal(started.length, 1);
  assert.deepEqual(outbox.status(), { running: 1, waiting: 2, sent: 0, discarded: 3, failed: 0 });
  release.resolve();
  assert.deepEqual(await Promise.all([first, media, second]), [true, true, true]);
  await outbox.idle();
  assert.ok(started[1] - started[0] >= 44, 'intervalo na mesma conversa');
  assert.ok(started[2] - started[1] >= 14, 'intervalo global');
  assert.deepEqual(outbox.status(), { running: 0, waiting: 0, sent: 3, discarded: 3, failed: 0 });
});

test('a fila de envio descarta mensagens vencidas ou canceladas antes de chamar o transporte', async () => {
  const outbox = new Outbox({ workers: 1, textQueueSize: 2, sendIntervalMs: 10_000, chatIntervalMs: 10_000, queueWaitMs: 1000 });
  const abort = new AbortController();
  const release = Promise.withResolvers();
  const inFlight = outbox.send('a', 'text', abort.signal, () => release.promise);
  const cancelled = outbox.send('b', 'text', abort.signal, async () => assert.fail('Envio após desconexão'));
  abort.abort();
  release.resolve();
  assert.equal(await inFlight, true);
  assert.equal(await cancelled, false);
  assert.equal(await outbox.send('c', 'media', new AbortController().signal, async () => assert.fail('Envio vencido')), false);
  await outbox.idle();
  assert.equal(outbox.status().discarded, 2);
});

test('reconhece mídia na legenda ou citada e preserva a visualização única', () => {
  const gif = { mimetype: 'image/gif', caption: '!fig' };
  const wrapped = { ephemeralMessage: { message: { documentWithCaptionMessage: { message: { documentMessage: gif } } } } };
  assert.equal(messageText(wrapped), '!fig');
  assert.equal(findMedia(wrapped).type, 'document');
  assert.equal(findMedia({
    extendedTextMessage: { text: '!fig', contextInfo: { quotedMessage: { videoMessage: {} } } },
  }).type, 'video');
  assert.equal(findMedia({ imageMessage: { viewOnce: true } }), undefined);
});

test('recusa destinos fora do WhatsApp e mídia acima do limite antes do download', async () => {
  const signal = new AbortController().signal;
  await assert.rejects(loadMedia({
    type: 'image', content: { mediaKey: Buffer.alloc(32), url: 'https://example.test/file' },
  }, 1024, signal), /Não consegui baixar/);
  await assert.rejects(loadMedia({
    type: 'image', content: { fileLength: 1025, url: 'https://mmg.whatsapp.net/midia' },
  }, 1024, signal), /limite de tamanho/);
});

function field(bytes) {
  let cursor = 0;
  const varint = () => {
    let value = 0;
    let shift = 0;
    while (cursor < bytes.length) {
      const byte = bytes[cursor++];
      value |= (byte & 127) << shift;
      if (byte < 128) return value;
      shift += 7;
    }
    throw new Error('Campo protobuf incompleto.');
  };
  const tag = varint();
  assert.equal(tag & 7, 2);
  const size = varint();
  return { number: tag >>> 3, data: bytes.subarray(cursor, cursor + size) };
}

test('o encoder de som preserva mensagens comuns e carrega áudio no envelope', () => {
  const ordinary = { conversation: 'Doggin' };
  const before = proto.Message.encode(ordinary).finish();
  const marked = { stickerMessage: { isAnimated: true } };
  attachAudio(marked, { mimetype: 'audio/ogg; codecs=opus' });
  assert.deepEqual(proto.Message.encode(ordinary).finish(), before);

  const envelope = field(proto.Message.encode({ ...marked }).finish());
  assert.equal(envelope.number, 134);
  const embedded = field(envelope.data);
  assert.equal(embedded.number, 1);
  const sticker = field(embedded.data);
  assert.equal(sticker.number, 26);
  // The only known field in this fixture is isAnimated. Its bytes precede the audio.
  const visual = proto.Message.StickerMessage.encode(marked.stickerMessage).finish();
  const audio = field(sticker.data.subarray(visual.length));
  assert.equal(audio.number, 26);
  assert.equal(proto.Message.AudioMessage.decode(audio.data).mimetype, 'audio/ogg; codecs=opus');
});
