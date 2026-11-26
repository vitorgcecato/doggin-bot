import { DatabaseSync } from 'node:sqlite';

const dayMs = 86_400_000;

export function lockSession(path: string) {
  const lock = new DatabaseSync(path);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (error) {
    lock.close();
    throw new Error('Não consegui reservar a sessão. Verifique se o Doggin já está rodando.', { cause: error });
  }
}

export class Store {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path, { timeout: 5000 });
    this.#db.exec(
      'PRAGMA journal_mode = WAL;' +
      'CREATE TABLE IF NOT EXISTS identities (lid TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE) STRICT;' +
      'CREATE TABLE IF NOT EXISTS plus (user_id TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL) STRICT;' +
      'CREATE TABLE IF NOT EXISTS groups (group_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL) STRICT;' +
      'CREATE TABLE IF NOT EXISTS requests (' +
      '  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, day TEXT NOT NULL, created_ms INTEGER NOT NULL,' +
      '  counts INTEGER NOT NULL CHECK (counts IN (0, 1)),' +
      '  state TEXT NOT NULL CHECK (state IN (\'queued\', \'sending\', \'sent\'))' +
      ') STRICT;' +
      'CREATE INDEX IF NOT EXISTS requests_user_day ON requests (user_id, day) WHERE counts = 1;' +
      'CREATE INDEX IF NOT EXISTS requests_created ON requests (created_ms);',
    );
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  rememberIdentity(lid: string, phone: string) {
    this.#db.prepare('INSERT INTO identities (lid, phone) VALUES (?, ?) ON CONFLICT DO NOTHING').run(lid, phone);
  }

  #otherId(user: string): string {
    const row = this.#db
      .prepare('SELECT CASE WHEN lid = ? THEN phone ELSE lid END AS other FROM identities WHERE lid = ? OR phone = ?')
      .get(user, user, user);
    return (row?.other as string | undefined) ?? user;
  }

  plusUntil(user: string): number {
    const row = this.#db.prepare('SELECT coalesce(max(expires_ms), 0) AS value FROM plus WHERE user_id IN (?, ?)')
      .get(user, this.#otherId(user));
    return Number(row?.value ?? 0);
  }

  grantPlus(user: string, days: number, now = Date.now()): number {
    return this.#transaction(() => {
      const expires = Math.max(this.plusUntil(user), now) + days * dayMs;
      this.#db.prepare('INSERT INTO plus VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET expires_ms = excluded.expires_ms')
        .run(user, expires);
      return expires;
    });
  }

  revokePlus(user: string) {
    this.#db.prepare('DELETE FROM plus WHERE user_id IN (?, ?)').run(user, this.#otherId(user));
  }

  #groupOwner(group: string): string | undefined {
    return this.#db.prepare('SELECT owner_id FROM groups WHERE group_id = ?').get(group)?.owner_id as string | undefined;
  }

  groupIsActive(group: string, now = Date.now()): boolean {
    const owner = this.#groupOwner(group);
    return owner !== undefined && this.plusUntil(owner) > now;
  }

  activateGroup(group: string, user: string, now = Date.now()) {
    return this.#transaction(() => {
      if (this.plusUntil(user) <= now) return 'requires_plus';
      if (this.groupIsActive(group, now)) return 'active';
      this.#db.prepare('INSERT INTO groups VALUES (?, ?) ON CONFLICT (group_id) DO UPDATE SET owner_id = excluded.owner_id')
        .run(group, user);
      return 'activated';
    });
  }

  deactivateGroup(group: string, user: string): boolean {
    const result = this.#db.prepare('DELETE FROM groups WHERE group_id = ? AND owner_id IN (?, ?)')
      .run(group, user, this.#otherId(user));
    return result.changes !== 0;
  }

  used(user: string, day: string): number {
    const row = this.#db.prepare('SELECT count(*) AS total FROM requests WHERE user_id IN (?, ?) AND day = ? AND counts = 1')
      .get(user, this.#otherId(user), day);
    return Number(row?.total ?? 0);
  }

  reserve(id: string, user: string, day: string, quota: number, now = Date.now()) {
    return this.#transaction(() => {
      if (this.#db.prepare('SELECT 1 FROM requests WHERE id = ?').get(id)) return 'duplicate';
      const counts = this.plusUntil(user) > now ? 0 : 1;
      if (counts && this.used(user, day) >= quota) return 'quota';
      this.#db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?, 'queued')").run(id, user, day, now, counts);
      return 'reserved';
    });
  }

  beginSend(id: string) {
    this.#db.prepare("UPDATE requests SET state = 'sending' WHERE id = ? AND state = 'queued'").run(id);
  }

  markSent(id: string) {
    this.#db.prepare("UPDATE requests SET state = 'sent' WHERE id = ? AND state = 'sending'").run(id);
  }

  cancel(id: string) {
    this.#db.prepare("DELETE FROM requests WHERE id = ? AND state = 'queued'").run(id);
  }

  recover(now = Date.now()) {
    this.#db.exec("DELETE FROM requests WHERE state = 'queued'");
    this.pruneRequests(now);
  }

  pruneRequests(now = Date.now()) {
    this.#db.prepare("DELETE FROM requests WHERE created_ms < ? AND state <> 'queued'").run(now - 7 * dayMs);
  }

  close() {
    this.#db.close();
  }
}
