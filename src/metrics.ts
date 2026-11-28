import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export type Activity = {
  id: string;
  user: string;
  lid?: string;
  phone?: string;
  group?: string;
  day: string;
  at: number;
};

type Metric = 'command' | 'reply' | 'sticker' | 'sound_sticker' | 'image' | 'gif' | 'video';

function loadKey(path: string): Buffer {
  try {
    const key = readFileSync(path);
    if (key.length !== 32) throw new Error('Chave de métricas inválida.');
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const key = randomBytes(32);
    writeFileSync(path, key, { flag: 'wx', mode: 0o600 });
    return key;
  }
}

export class Metrics {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;
  #lastWarning = -Infinity;

  constructor(path: string, keyPath: string) {
    this.#key = loadKey(keyPath);
    this.#db = new DatabaseSync(path, { timeout: 150 });
    try {
      this.#db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS seen (
          id TEXT NOT NULL, metric TEXT NOT NULL, at_ms INTEGER NOT NULL,
          PRIMARY KEY (id, metric)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS seen_age ON seen(at_ms);
        CREATE TABLE IF NOT EXISTS daily (
          day TEXT NOT NULL, metric TEXT NOT NULL, total INTEGER NOT NULL,
          PRIMARY KEY (day, metric)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY) STRICT;
        CREATE TABLE IF NOT EXISTS aliases (id TEXT PRIMARY KEY, canonical TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS active_groups (id TEXT PRIMARY KEY, last_seen_ms INTEGER NOT NULL) STRICT;
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #digest(kind: 'message' | 'user' | 'group', value: string) {
    return createHmac('sha256', this.#key).update(kind + '\0' + value).digest('hex');
  }

  #recordPerson(activity: Activity) {
    const id = this.#digest('user', activity.user);
    if (activity.lid && activity.phone) {
      const alias = this.#digest('user', activity.lid);
      const phone = this.#digest('user', activity.phone);
      this.#db.prepare('INSERT INTO aliases VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET canonical = excluded.canonical')
        .run(alias, phone);
      this.#db.prepare('DELETE FROM people WHERE id = ?').run(alias);
    }
    const existing = this.#db.prepare('SELECT canonical FROM aliases WHERE id = ?').get(id);
    this.#db.prepare('INSERT OR IGNORE INTO people VALUES (?)').run(String(existing?.canonical ?? id));
  }

  record(metric: Metric, activity: Activity) {
    let transaction = false;
    try {
      this.#db.exec('BEGIN IMMEDIATE');
      transaction = true;
      const { changes } = this.#db.prepare('INSERT OR IGNORE INTO seen VALUES (?, ?, ?)')
        .run(this.#digest('message', activity.id), metric, activity.at);
      if (changes) {
        this.#db.prepare('INSERT INTO daily VALUES (?, ?, 1) ON CONFLICT(day, metric) DO UPDATE SET total = total + 1')
          .run(activity.day, metric);
        if (metric === 'reply' || metric === 'sticker' || metric === 'sound_sticker') {
          this.#recordPerson(activity);
          if (activity.group) {
            this.#db.prepare(`
              INSERT INTO active_groups VALUES (?, ?)
              ON CONFLICT (id) DO UPDATE SET last_seen_ms = MAX(last_seen_ms, excluded.last_seen_ms)
            `).run(this.#digest('group', activity.group), activity.at);
          }
        }
      }
      this.#db.exec('COMMIT');
    } catch {
      if (transaction && this.#db.isTransaction) this.#db.exec('ROLLBACK');
      this.#warn();
    }
  }

  prune(at = Date.now()) {
    try {
      this.#db.prepare('DELETE FROM seen WHERE at_ms < ?').run(at - 7 * 86_400_000);
      this.#db.prepare('DELETE FROM active_groups WHERE last_seen_ms < ?').run(at - 30 * 86_400_000);
    } catch {
      this.#warn();
    }
  }

  #warn() {
    const now = performance.now();
    if (now - this.#lastWarning >= 60_000) {
      this.#lastWarning = now;
      console.warn('Não foi possível registrar uma métrica do Doggin.');
    }
  }

  close() {
    this.#db.close();
  }
}
