import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { encodeWAMessage, proto, unpadRandomMax16 } from '@whiskeysockets/baileys';
import { readConfig, parseCommand } from '../dist/config.js';
import { Doggin } from '../dist/bot.js';
import { Store, lockSession } from '../dist/store.js';
import { Queue } from '../dist/queue.js';
import { Outbox } from '../dist/outbox.js';
import { findMedia, mediaReactionKey, messageText, loadMedia } from '../dist/messages.js';
import { attachAudio } from '../dist/sound.js';
import { Groups } from '../dist/groups.js';

test('permite personalizar prefixo e aliases sem sobreposição', () => {
  const config = readConfig({ DOGGIN_PREFIX: '.', DOGGIN_STICKER_COMMAND: 'st,figurinha' });
  assert.equal(config.labels.sticker, '.st');
  assert.deepEqual(parseCommand('.FIGURINHA', config), { command: 'sticker', args: [] });
  assert.deepEqual(parseCommand('.som video', config), { command: 'sound', args: ['video'] });
  assert.equal(parseCommand('!fig', config), undefined);
  assert.deepEqual(parseCommand('!crop', readConfig({})), { command: 'sticker', args: [] });
  assert.deepEqual(parseCommand('.crop', config), { command: 'sticker', args: [] });
  assert.deepEqual(parseCommand('!crop', readConfig({ DOGGIN_SOUND_COMMAND: 'crop' })), { command: 'sound', args: [] });
  assert.deepEqual(parseCommand('!presentear', readConfig({ DOGGIN_SOUND_COMMAND: 'presentear' })), { command: 'sound', args: [] });
  assert.deepEqual(parseCommand('!dar all 7 plus', readConfig({ DOGGIN_GIFT_COMMAND: 'dar' })), { command: 'gift', args: ['all', '7', 'plus'] });
  assert.throws(() => readConfig({ DOGGIN_STICKER_COMMAND: 'som' }), /mais de uma definição/);
});

test('a data da cota vira à meia-noite de São Paulo', () => {
  const { dayFormat } = readConfig({});
  assert.equal(dayFormat.format(Date.parse('2026-11-27T02:59:59.000Z')), '2026-11-26');
  assert.equal(dayFormat.format(Date.parse('2026-11-27T03:00:00.000Z')), '2026-11-27');
});

test('presentear aplica o plano em grupo pelo administrador e registra cada mensagem uma vez', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'doggin-gift-test-'));
  const path = join(directory, 'doggin.sqlite');
  const chat = '123@g.us';
  const admin = '5511000000001@s.whatsapp.net';
  const plus = '5511000000002@s.whatsapp.net';
  const pro = '5511000000003@s.whatsapp.net';
  const moderator = '5511000000004@s.whatsapp.net';
  const outsider = '5511000000005@s.whatsapp.net';
  const ownNumber = '5511000000099@s.whatsapp.net';
  const signal = new AbortController().signal;
  const config = readConfig({ DOGGIN_SEND_INTERVAL_MS: '100', DOGGIN_CHAT_INTERVAL_MS: '100' });
  const day = 86_400_000;
  const replies = [];
  let lookups = 0;
  let store = new Store(path);
  const socket = {
    user: { id: ownNumber },
    groupMetadata: async jid => {
      assert.equal(jid, chat);
      lookups += 1;
      return { id: chat, participants: [
        { id: '100@lid', phoneNumber: admin }, { id: '200@lid' }, { id: plus }, { id: pro },
        { id: moderator, admin: 'admin' }, { id: '700@lid' }, { id: '999@lid' },
      ] };
    },
    signalRepository: { lidMapping: { getPNsForLIDs: async () => [
      { lid: '200@lid', pn: plus }, { lid: '999@lid', pn: ownNumber },
    ] } },
    sendMessage: async (jid, content) => { replies.push([jid, content.text]); },
  };
  const receive = (bot, id, participant, text = '!presentear all 7 plus', remoteJid = chat) => bot.receive(socket, {
    key: { id, participant, remoteJid }, message: { conversation: text },
  }, signal);

  try {
    store.setGroupSettings({ mainGroup: '456@g.us', admin: '100@lid' });
    store.rememberIdentity('100@lid', admin);
    const priorPlus = store.grantPlan(plus, 'plus', 3);
    const priorPro = store.grantPlan(pro, 'pro', 14);
    const bot = new Doggin(config, store);

    await receive(bot, 'moderator', moderator);
    await receive(bot, 'private', admin, '!presentear all 7 plus', admin);
    await receive(bot, 'invalid', admin, '!presentear all 1.5 plus');
    assert.equal(lookups, 0);
    assert.equal(replies.length, 1);
    assert.match(replies[0][1], /!presentear all 7 plus/);
    assert.equal(store.planFor(moderator).name, 'basic');

    await Promise.all([receive(bot, 'gift', admin), receive(bot, 'gift', admin)]);
    assert.equal(replies.length, 2);
    assert.deepEqual(replies[1], [chat, 'Presente Doggin Plus de 7 dias aplicado a 4 participantes. 1 já tinha Pro ativo.']);
    assert.equal(store.planFor(admin).name, 'plus');
    assert.equal(store.planFor(moderator).name, 'plus');
    assert.equal(store.planFor('700@lid').name, 'plus');
    assert.equal(store.planFor(plus).expiresMs, priorPlus + 7 * day);
    assert.equal(store.planFor(pro).expiresMs, priorPro);
    assert.equal(store.planFor(outsider).name, 'basic');
    assert.equal(store.planFor(ownNumber).name, 'basic');

    store.close();
    store = new Store(path);
    const restarted = new Doggin(config, store);
    await receive(restarted, 'gift', admin);
    assert.equal(replies.length, 2);
    assert.equal(store.planFor('200@lid').expiresMs, priorPlus + 7 * day);

    const receiveFromOwnAccount = id => restarted.receive(socket, {
      key: { id, remoteJid: chat, fromMe: true }, message: { conversation: '!presentear ALL 1 PRO' },
    }, signal);
    await receiveFromOwnAccount('own-without-permission');
    assert.equal(replies.length, 2);
    assert.equal(store.planFor(plus).name, 'plus');
    store.setGroupSettings({ mainGroup: '456@g.us', admin: ownNumber });
    await receiveFromOwnAccount('gift-pro');
    assert.equal(store.planFor(plus).name, 'pro');
    assert.equal(store.planFor(plus, Date.now() + 2 * day).expiresMs, priorPlus + 7 * day);
    assert.equal(store.planFor(pro).expiresMs, priorPro + day);
  } finally {
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('o reset restaura as cotas de hoje e preserva o histórico e as reservas em andamento', () => {
  const store = new Store(':memory:');
  const first = '5511000000001@s.whatsapp.net';
  const second = '5511000000002@s.whatsapp.net';
  const day = '2026-11-27';
  const previous = '2026-11-26';
  const sent = (id, user, date) => {
    assert.equal(store.reserve(id, user, date, 3), 'reserved');
    assert.equal(store.beginSend(id), 'basic');
    store.markSent(id, { plan: 'basic', media: 'image', format: 'sticker', at: Date.now() });
  };
  try {
    sent('antes', first, previous);
    sent('hoje-a', first, day);
    sent('hoje-b', second, day);
    assert.equal(store.reserve('na-fila', first, day, 3), 'reserved');
    assert.equal(store.reserve('enviando', first, day, 3), 'reserved');
    assert.equal(store.beginSend('enviando'), 'basic');
    assert.equal(store.reserve('sem-vaga', first, day, 3), 'quota');

    store.resetDailyQuota(day);
    assert.equal(store.used(first, day), 2);
    assert.equal(store.used(second, day), 0);
    assert.equal(store.used(first, previous), 1);
    assert.equal(store.history(second)[0].format, 'sticker');
    assert.equal(store.reserve('hoje-b', second, day, 3), 'duplicate');
    assert.equal(store.reserve('nova-vaga', first, day, 3), 'reserved');
    assert.equal(store.beginSend('na-fila'), 'basic');
    store.markSent('enviando');
    assert.equal(store.used(first, day), 3);
  } finally {
    store.close();
  }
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

test('Plus e Pro cobrem o mesmo usuário via LID e novas ativações exigem Pro', () => {
  const store = new Store(':memory:');
  try {
    const phone = '5511000000000@s.whatsapp.net';
    const lid = '1234@lid';
    const group = '123@g.us';
    const now = Date.now();
    assert.equal(store.activateGroup(group, lid, now), 'requires_pro');
    store.rememberIdentity(lid, phone);
    const plusExpiry = store.grantPlus(phone, 1, now);
    assert.equal(store.plusUntil(lid), plusExpiry);
    assert.equal(store.activateGroup(group, phone, now), 'requires_pro');
    store.noteGroupAddition(group, lid);
    assert.equal(store.groupIsActive(group, now), false);
    const expiry = store.grantPlan(lid, 'pro', 1, now);
    assert.deepEqual({ ...store.planFor(phone, now) }, { name: 'pro', expiresMs: expiry });
    assert.deepEqual(store.subscribers(now).map(row => ({ ...row })), [
      { user: phone, plan: 'pro', expiresMs: expiry },
    ]);
    assert.equal(store.activateGroup('456@g.us', lid, now), 'disabled');
    assert.equal(store.groupIsActive(group, now), true);
    assert.equal(store.activateGroup(group, phone, now), 'active');
    assert.equal(store.deactivateGroup(group, phone), true);
    store.noteGroupAddition(group, phone);
    assert.equal(store.groupIsActive(group, now), false);
    assert.equal(store.activateGroup(group, lid, now), 'activated');
    assert.equal(store.groupIsActive(group, expiry), false);
    for (let request = 0; request < 5; request += 1) {
      assert.equal(store.reserve(String(request), lid, '2026-11-26', 3, now), 'reserved');
    }
    assert.equal(store.used(phone, '2026-11-26'), 0);
    store.revokePlan(phone);
    assert.equal(store.planFor(lid, now).name, 'basic');
    assert.equal(store.groupIsActive(group, now), false);
  } finally {
    store.close();
  }
});

test('registra quem adicionou o bot e usa somente o grupo escolhido ou um responsável habilitado', async () => {
  const store = new Store(':memory:');
  const groups = new Groups(store);
  const mainGroup = '123@g.us';
  const secondary = '456@g.us';
  const oldGroup = '789@g.us';
  const me = { id: '5511999999999:7@s.whatsapp.net', lid: '5000@lid' };
  const admin = '5511000000001@s.whatsapp.net';
  const pro = '5511000000002@s.whatsapp.net';
  const basic = '5511000000003@s.whatsapp.net';
  const signal = new AbortController().signal;
  const socket = {
    user: me,
    groupFetchAllParticipating: async () => ({
      [mainGroup]: { id: mainGroup, subject: 'Principal' },
      [secondary]: { id: secondary, subject: 'Secundário' },
      [oldGroup]: { id: oldGroup, subject: 'Antigo', owner: pro },
    }),
    signalRepository: { lidMapping: { getPNForLID: async () => admin } },
  };
  const event = (id, action, author, participants = [{ id: me.lid }]) =>
    groups.onParticipants(socket, { id, action, author, participants }, signal);
  try {
    store.setGroupSettings({ mainGroup, admin });
    store.grantPlan(pro, 'pro', 30);
    groups.connect(socket);
    await Promise.resolve();
    assert.equal(groups.list(new Set()).status, 'ready');
    assert.equal(groups.has(mainGroup), true);
    assert.equal(store.groupIsActive(mainGroup), true);
    assert.equal(store.groupIsActive(oldGroup), false);

    await event(secondary, 'add', pro, [{ id: basic }]);
    assert.equal(store.groupAdder(secondary), null);
    await event(secondary, 'add', basic);
    assert.deepEqual(store.groupAdder(secondary), { user: basic, role: 'basic' });
    assert.equal(store.groupIsActive(secondary), false);
    assert.equal(store.activateGroup(secondary, pro), 'disabled');
    await event(secondary, 'remove', basic);
    await event(secondary, 'add', pro);
    assert.equal(store.groupIsActive(secondary), true);
    store.revokePlan(pro);
    assert.equal(store.groupIsActive(secondary), false);

    await event(secondary, 'remove', pro);
    await groups.onCreated(socket, {
      id: secondary, subject: 'Secundário', owner: '6000@lid', participants: [{ id: me.lid }],
    }, signal);
    assert.deepEqual(store.groupAdder(secondary), { user: admin, role: 'admin' });
    assert.equal(store.groupIsActive(secondary), true);

    const day = '2026-11-27';
    assert.equal(store.reserve('fig', basic, day, 3), 'reserved');
    store.setGroupSettings({ mainGroup: secondary, admin });
    assert.equal(store.beginSend('fig', { group: mainGroup, mainOnly: true }), undefined);
    await event(secondary, 'remove', admin);
    assert.equal(store.groupIsActive(secondary), false);
    assert.equal(groups.has(secondary), false);
  } finally {
    groups.disconnect(socket);
    store.close();
  }
});

test('a migração preserva cotas, planos Plus e grupos existentes até a validade anterior', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doggin-migration-test-'));
  const path = join(dir, 'doggin.sqlite');
  const now = Date.now();
  const expires = now + 86_400_000;
  const group = '123@g.us';
  const phone = '5511000000000@s.whatsapp.net';
  const lid = '1234@lid';
  const day = '2026-11-27';
  const prior = new DatabaseSync(path);
  let store;
  try {
    prior.exec(`
      CREATE TABLE identities (lid TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE) STRICT;
      CREATE TABLE plus (user_id TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL) STRICT;
      CREATE TABLE groups (group_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL) STRICT;
      CREATE TABLE requests (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, day TEXT NOT NULL, created_ms INTEGER NOT NULL,
        counts INTEGER NOT NULL, state TEXT NOT NULL
      ) STRICT;
    `);
    prior.prepare('INSERT INTO identities VALUES (?, ?)').run(lid, phone);
    prior.prepare('INSERT INTO groups VALUES (?, ?)').run(group, lid);
    prior.prepare('INSERT INTO plus VALUES (?, ?)').run(phone, expires);
    prior.prepare('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)').run('antigo', lid, day, now, 1, 'sent');
    store = new Store(path);
    assert.equal(store.used(phone, day), 1);
    assert.equal(store.history(phone)[0].state, 'sent');
    assert.equal(store.planFor(lid, now).expiresMs, expires);
    assert.equal(store.groupIsActive(group, now), true);
    store.grantPlus(phone, 1, now);
    const reopened = new Store(path);
    try {
      assert.equal(reopened.planFor(phone, expires).name, 'plus');
      assert.equal(reopened.groupIsActive(group, expires), false);
      assert.equal(reopened.activateGroup(group, phone, expires), 'requires_pro');
    } finally {
      reopened.close();
    }
  } finally {
    store?.close();
    prior.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('bloqueio e pausa persistem, cancelam reservas e preservam envios iniciados', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'doggin-dispatch-test-'));
  const path = join(dir, 'doggin.sqlite');
  const phone = '5511000000000@s.whatsapp.net';
  const lid = '1234@lid';
  const day = '2026-11-27';
  const now = Date.now();
  const store = new Store(path);
  const operator = new Store(path);
  try {
    store.rememberIdentity(lid, phone);
    assert.equal(store.reserve('aguardando', lid, day, 3, now), 'reserved');
    operator.block(phone, 'Abuso de fila', now);
    assert.equal(store.blockFor(lid).reason, 'Abuso de fila');
    assert.equal(store.beginSend('aguardando'), undefined);
    assert.equal(store.used(phone, day), 0);
    assert.equal(store.reserve('bloqueado', lid, day, 3, now), 'disabled');
    assert.equal(operator.unblock(lid), true);
    assert.equal(store.reserve('enviado', lid, day, 3, now), 'reserved');
    assert.equal(store.beginSend('enviado'), 'basic');
    store.markSent('enviado', { plan: 'basic', media: 'video', format: 'soundSticker', at: now });
    assert.equal(store.history(phone)[0].format, 'soundSticker');
    assert.equal(store.reserve('incerto', phone, day, 3, now), 'reserved');
    assert.equal(store.beginSend('incerto'), 'basic');
    assert.equal(store.reserve('descartar', phone, day, 3, now), 'reserved');
    operator.setPaused(true);
    const reopened = new Store(path);
    try {
      assert.equal(reopened.isPaused(), true);
      assert.equal(reopened.isPending('descartar'), false);
      assert.equal(reopened.used(phone, day), 2);
      assert.equal(reopened.reserve('pausado', phone, day, 3, now), 'disabled');
      reopened.setPaused(false);
      assert.equal(reopened.reserve('incerto', phone, day, 3, now), 'duplicate');
      assert.equal(reopened.history(phone).length, 2);
      reopened.pruneRequests(now + 8 * 86_400_000);
      assert.equal(reopened.history(phone).length, 0);
    } finally {
      reopened.close();
    }
  } finally {
    operator.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a fila reserva espaço para outras conversas quando um grupo atinge seu limite', async () => {
  const errors = [];
  const queue = new Queue(1, 4, error => errors.push(error), 2);
  const hold = Promise.withResolvers();
  const work = { run: () => hold.promise };
  assert.equal(queue.add({ ...work, chat: 'grupo-1' }), 'accepted');
  assert.equal(queue.add({ ...work, chat: 'grupo-1' }), 'accepted');
  assert.equal(queue.add({ ...work, chat: 'grupo-1' }), 'chat_full');
  assert.equal(queue.add({ ...work, chat: 'grupo-2' }), 'accepted');
  hold.resolve();
  await queue.idle();
  assert.equal(queue.add({ ...work, chat: 'grupo-1' }), 'accepted');
  await queue.idle();
  assert.deepEqual(errors, []);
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

test('a fila mantém a ordem por pessoa e usa o worker livre para outra pessoa', async () => {
  const errors = [];
  const queue = new Queue(2, 2, error => errors.push(error), 4, 3);
  const release = Promise.withResolvers();
  const order = [];
  try {
    assert.equal(queue.add({ owner: 'a', run: async () => { order.push('a1'); await release.promise; } }), 'accepted');
    assert.equal(queue.add({ owner: 'a', run: async () => { order.push('a2'); } }), 'accepted');
    assert.equal(queue.add({ owner: 'a', run: async () => { order.push('a3'); } }), 'accepted');
    assert.equal(queue.add({ owner: 'a', run: async () => { order.push('erro'); } }), 'owner_full');
    assert.equal(queue.add({ owner: 'b', run: async () => { order.push('b1'); } }), 'accepted');
    assert.equal(queue.add({ owner: 'c', run: async () => { order.push('erro'); } }), 'full');
    assert.deepEqual(order, ['a1', 'b1']);
  } finally {
    release.resolve();
    await queue.idle();
  }
  assert.deepEqual(order, ['a1', 'b1', 'a2', 'a3']);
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
  const chat = '123@g.us';
  const participant = '4000@lid';
  const reply = {
    key: { remoteJid: chat, id: 'comando' },
    message: { extendedTextMessage: { text: '!fig', contextInfo: {
      stanzaId: 'video-original', participant, quotedMessage: { videoMessage: {} },
    } } },
  };
  const media = findMedia(reply.message);
  assert.equal(media.type, 'video');
  assert.deepEqual(mediaReactionKey({ user: { lid: '5000@lid' } }, reply, media), {
    id: 'video-original', remoteJid: chat, fromMe: false, participant,
  });
  assert.equal(mediaReactionKey({}, reply, { ...media, quote: { ...media.quote, remoteJid: '456@g.us' } }), undefined);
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
  if ((tag & 7) === 0) {
    const value = varint();
    return { number: tag >>> 3, value, rest: bytes.subarray(cursor) };
  }
  assert.equal(tag & 7, 2);
  const size = varint();
  return { number: tag >>> 3, data: bytes.subarray(cursor, cursor + size) };
}

test('o encoder de som preserva mensagens comuns e carrega áudio no envelope', () => {
  const ordinary = { conversation: 'Doggin' };
  const before = proto.Message.encode(ordinary).finish();
  const marked = { stickerMessage: { isAnimated: true } };
  attachAudio(marked, { mimetype: 'audio/ogg; codecs=opus', ptt: false });
  assert.deepEqual(proto.Message.encode(ordinary).finish(), before);

  const envelope = field(unpadRandomMax16(encodeWAMessage({ ...marked })));
  assert.equal(envelope.number, 134);
  const embedded = field(envelope.data);
  assert.equal(embedded.number, 1);
  const sticker = field(embedded.data);
  assert.equal(sticker.number, 26);
  // O marcador e o áudio ficam depois dos campos de figurinha que o Baileys conhece.
  const visual = proto.Message.StickerMessage.encode(marked.stickerMessage).finish();
  const marker = field(sticker.data.subarray(visual.length));
  assert.equal(marker.number, 24);
  assert.equal(marker.value, 0);
  const audio = field(marker.rest);
  assert.equal(audio.number, 26);
  const attachment = proto.Message.AudioMessage.decode(audio.data);
  assert.equal(attachment.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(attachment.ptt, false);
  assert.ok(Object.hasOwn(attachment, 'ptt'));
});
