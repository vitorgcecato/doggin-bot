import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Whadis } from '../dist/whadis.js';

function call(socketPath, path, payload) {
  const body = payload ? JSON.stringify(payload) : undefined;
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path, method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : undefined,
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('WHADIS sends only to its configured contact and waits for the matching WhatsApp acknowledgement', { timeout: 5000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'doggin-whadis-'));
  const path = join(directory, 'send.sock');
  const destination = '5511999900020';
  const ws = new EventEmitter();
  const wire = new EventEmitter();
  const active = new AbortController();
  let paused = false;
  let transmissions = 0;
  const socket = {
    ws,
    user: { id: '5511999900010:1@s.whatsapp.net' },
    onWhatsApp: async () => [{ exists: true, jid: destination + '@s.whatsapp.net' }],
    async sendMessage(jid, content, options) {
      transmissions++;
      wire.emit('send', { jid, content, options });
    },
  };
  const bot = {
    async sendWhadis(jid, isImage, signal, send) {
      assert.equal(jid, destination + '@s.whatsapp.net');
      assert.equal(isImage, true);
      signal.throwIfAborted();
      await send();
      return true;
    },
  };
  const bridge = new Whadis(destination, bot, () => paused);
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const message = { destination, id: '3EB01234567890ABCDEF12', text: 'Imagem de teste', image: bytes.toString('base64') };
  try {
    await bridge.start(directory);
    assert.equal(await call(path, '/ready'), 503);
    bridge.setConnection({ socket, signal: active.signal });
    assert.equal(await call(path, '/ready'), 204);
    assert.equal(await call(path, '/send', { ...message, destination: '5511999900030' }), 400);
    const sending = once(wire, 'send');
    let completed = false;
    const sent = call(path, '/send', message).then((code) => {
      completed = true;
      return code;
    });
    const [{ jid, content, options }] = await sending;
    assert.equal(jid, destination + '@s.whatsapp.net');
    assert.equal(options.messageId, message.id);
    assert.deepEqual(content.image, bytes);
    assert.equal(content.caption, message.text);
    ws.emit('CB:ack,class:message', { attrs: { id: 'other-message' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(completed, false);
    ws.emit('CB:ack,class:message', { attrs: { id: message.id } });
    assert.equal(await sent, 204);
    paused = true;
    assert.equal(await call(path, '/send', message), 503);
    assert.equal(transmissions, 1);
  } finally {
    active.abort();
    await bridge.close();
    await rm(directory, { recursive: true, force: true });
  }
});
