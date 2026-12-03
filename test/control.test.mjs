import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Control } from '../dist/control.js';

function panelRequest(socketPath, path, action) {
  const body = action ? JSON.stringify(action) : undefined;
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: body ? 'POST' : 'GET' }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('allows manual QR recovery after logout or expiry while dispatch is paused', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'doggin-pair-'));
  const path = join(dir, 'bot.sock');
  const stop = new AbortController();
  const control = new Control({}, { isPaused: () => true }, { status: () => ({ paused: true }) }, {});
  t.after(async () => {
    stop.abort();
    await control.close();
    await rm(dir, { recursive: true, force: true });
  });
  await control.start(path);
  assert.equal((await panelRequest(path, '/actions', { action: 'pair', confirm: true })).status, 409);
  const relink = control.waitForPairing(stop.signal, 'relink');
  const { body } = await panelRequest(path, '/panel');
  assert.deepEqual(body, { connection: 'relink', canPair: true, qr: null, paused: true });
  assert.equal((await panelRequest(path, '/actions', { action: 'pair' })).status, 400);
  assert.equal((await panelRequest(path, '/actions', { action: 'pair', confirm: true })).status, 200);
  assert.equal(await relink, true);
  const expired = control.waitForPairing(stop.signal);
  assert.equal((await panelRequest(path, '/actions', { action: 'pair' })).status, 200);
  assert.equal(await expired, true);
});
