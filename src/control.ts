import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { lstat, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { WASocket } from '@whiskeysockets/baileys';
import { Whadis } from './whadis.js';
import type { Config } from './config.js';
import type { Doggin } from './bot.js';
import type { Groups } from './groups.js';
import type { Store } from './store.js';

type QrSource = {
  addData: (text: string) => void;
  make: () => void;
  modules: boolean[][];
};
const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode') as new (version: number, correction: number) => QrSource;
const { L } = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel') as { L: number };
const qrLifetimeMs = 30_000;
type Connection = 'connecting' | 'pairing' | 'expired' | 'relink' | 'connected' | 'disconnected' | 'restricted';

function send(res: ServerResponse, code: number, payload: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function accountId(value: unknown) {
  if (typeof value !== 'string' || value.length > 35) return;
  const cleaned = value.trim().replace(/[\s()-]/g, '');
  if (/^\d+@lid$/.test(cleaned)) return cleaned;
  const phone = cleaned.match(/^\+?([1-9]\d{7,14})(?:@s\.whatsapp\.net)?$/)?.[1];
  return phone ? phone + '@s.whatsapp.net' : undefined;
}

async function actionBody(req: IncomingMessage) {
  let body = '';
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk;
    if (Buffer.byteLength(body) > 4096) return;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    return;
  }
}

export class Control {
  #connection: Connection = 'connecting';
  #qr?: { rows: string[]; expiresAt: number };
  #retry?: () => void;
  readonly #whadis?: Whadis;
  readonly #server = createServer({ requestTimeout: 5000 }, (req, res) => {
    void this.#handle(req, res).catch(() => send(res, 500, { error: 'operation_failed' }));
  });

  constructor(
    private readonly config: Config, private readonly store: Store, private readonly bot: Doggin,
    private readonly groups: Groups,
  ) {
    const destination = config.whadisDestination;
    if (destination && /^[1-9]\d{7,14}$/.test(destination)) {
      this.#whadis = new Whadis(destination, bot, () => store.isPaused());
    }
  }

  async start(path: string) {
    const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (previous) {
      if (!previous.isSocket()) throw new Error('O caminho do painel local precisa ser um socket.');
      // O processo já possui o bloqueio exclusivo dos dados do bot.
      await unlink(path);
    }
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(path, () => {
        this.#server.off('error', reject);
        resolve();
      });
    });
    try {
      await this.#whadis?.start(join(dirname(path), 'whadis'));
    } catch {
      await this.#whadis?.close();
      console.error('Não consegui iniciar o socket de envio do WHADIS.');
    }
  }

  setConnection(connection: Connection, socket?: WASocket, signal?: AbortSignal) {
    this.#connection = connection;
    this.#qr = undefined;
    this.#whadis?.setConnection(socket && signal ? { socket, signal } : undefined);
  }

  setQr(value: string) {
    this.setConnection('pairing');
    try {
      const qr = new QRCode(-1, L);
      qr.addData(value);
      qr.make();
      this.#qr = {
        rows: qr.modules.map(row => row.map(cell => cell ? '1' : '0').join('')),
        expiresAt: Date.now() + qrLifetimeMs,
      };
    } catch {
      console.error('Não consegui renderizar o QR no painel local.');
    }
  }

  waitForPairing(stop: AbortSignal, state: 'expired' | 'relink' = 'expired') {
    this.setConnection(state);
    if (stop.aborted) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      const onStop = () => finish(false);
      const finish = (retry: boolean) => {
        this.#retry = undefined;
        stop.removeEventListener('abort', onStop);
        resolve(retry);
      };
      this.#retry = () => finish(true);
      stop.addEventListener('abort', onStop, { once: true });
    });
  }

  async #handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method === 'GET' && req.url === '/panel') {
      const qr = this.#qr;
      return send(res, 200, {
        connection: this.#connection,
        canPair: Boolean(this.#retry),
        qr: qr && qr.expiresAt > Date.now() ? qr : null,
        ...this.bot.status(),
      });
    }
    if (req.method !== 'POST' || req.url !== '/actions') return send(res, 404, { error: 'not_found' });
    const body = await actionBody(req);
    if (!body) return send(res, 400, { error: 'invalid_request' });
    const action = body.action;
    if (action === 'pair') {
      if (!this.#retry) return send(res, 409, { error: 'pairing_unavailable' });
      if (this.#connection === 'relink' && body.confirm !== true) return send(res, 400, { error: 'invalid_request' });
      this.setConnection('connecting');
      this.#retry();
      return send(res, 200, { ok: true, connection: 'connecting', canPair: false });
    }
    if (action === 'pause' || action === 'resume') {
      if (action === 'resume' && this.#connection !== 'connected') {
        return send(res, 409, { error: 'bot_not_connected' });
      }
      this.store.setPaused(action === 'pause');
      return send(res, 200, { ok: true, paused: this.store.isPaused() });
    }
    if (action === 'bot-enabled') {
      if (typeof body.enabled !== 'boolean') return send(res, 400, { error: 'invalid_request' });
      this.bot.setEnabled(body.enabled);
      return send(res, 200, { ok: true, enabled: this.store.isEnabled() });
    }
    if (action === 'reset-quotas') {
      this.store.resetDailyQuota(this.config.dayFormat.format(Date.now()));
      return send(res, 200, { ok: true });
    }
    if (action === 'groups') {
      if (body.refresh === true) this.groups.refresh();
      return send(res, 200, this.groups.list(this.config.freeGroups));
    }
    if (action === 'group-settings') {
      const mainGroup = body.mainGroup;
      const admin = body.admin === null ? null : accountId(body.admin);
      if (admin === undefined) return send(res, 400, { error: 'invalid_account' });
      if (mainGroup !== null && (typeof mainGroup !== 'string' ||
        (mainGroup !== this.store.groupSettings().mainGroup && !this.groups.has(mainGroup)))) {
        return send(res, 400, { error: 'invalid_group' });
      }
      this.store.setGroupSettings({ mainGroup, admin });
      return send(res, 200, this.groups.list(this.config.freeGroups));
    }
    if (action === 'subscribers') {
      const accounts = this.store.subscribers();
      const plus = accounts.filter(item => item.plan === 'plus').length;
      const plan = body.plan;
      if (plan != null && plan !== 'plus' && plan !== 'pro') return send(res, 400, { error: 'invalid_plan' });
      return send(res, 200, {
        total: accounts.length, plus, pro: accounts.length - plus,
        accounts: plan ? accounts.filter(item => item.plan === plan) : accounts,
      });
    }
    const user = accountId(body.account);
    if (!user) return send(res, 400, { error: 'invalid_account' });
    switch (action) {
      case 'plan': {
        const { plan, days } = body;
        if (plan === 'basic') this.store.revokePlan(user);
        else if ((plan === 'plus' || plan === 'pro') && typeof days === 'number' &&
          Number.isInteger(days) && days >= 1 && days <= 3650) {
          this.store.grantPlan(user, plan, days);
        } else return send(res, 400, { error: 'invalid_plan' });
        break;
      }
      case 'block': {
        if (typeof body.reason !== 'string' || body.reason.length > 160) return send(res, 400, { error: 'invalid_reason' });
        this.store.block(user, body.reason.trim() || 'Bloqueio manual');
        break;
      }
      case 'unblock':
        this.store.unblock(user);
        break;
      case 'lookup':
        break;
      default:
        return send(res, 400, { error: 'invalid_request' });
    }
    const plan = this.store.planFor(user);
    return send(res, 200, {
      user, plan, block: this.store.blockFor(user) ?? null,
      remaining: plan.name === 'basic'
        ? Math.max(0, this.config.freeQuota - this.store.used(user, this.config.dayFormat.format(new Date()))) : null,
      history: this.store.history(user),
    });
  }

  async close() {
    await this.#whadis?.close();
    if (this.#server.listening) await new Promise<void>(resolve => this.#server.close(() => resolve()));
  }
}
