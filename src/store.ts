import { DatabaseSync } from 'node:sqlite';

const dayMs = 86_400_000;
export const maxPlanDays = 3650;

export function validPlanDays(days: number) {
  return Number.isInteger(days) && days >= 1 && days <= maxPlanDays;
}

export type Plan = 'basic' | 'plus' | 'pro';
export type PaidPlan = Exclude<Plan, 'basic'>;

type GroupSettings = { mainGroup: string | null; admin: string | null };
type GroupAddition = { addedBy: string | null; present: number; disabled: number };
type GroupAccess = { free?: boolean; mainOnly?: boolean };
type Account = { user?: string; lid?: string; phone?: string };
type GroupGift = { id: string; admin: string; bot: Account; members: Account[]; plan: PaidPlan; days: number };
type GiftResult = { status: 'applied'; granted: number; alreadyPro: number }
  | { status: 'forbidden' | 'duplicate' | 'unavailable' };

type Delivery = {
  plan: Plan;
  media: 'image' | 'gif' | 'video';
  format: 'sticker' | 'soundSticker' | 'soundVideo';
  at: number;
};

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
    try {
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      this.#transaction(() => {
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS identities (lid TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE) STRICT;
          CREATE TABLE IF NOT EXISTS plus (user_id TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS pro (user_id TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL) STRICT;
          CREATE TABLE IF NOT EXISTS group_gifts (message_id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE IF NOT EXISTS groups (
            group_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, legacy_until_ms INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE TABLE IF NOT EXISTS group_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1), main_group TEXT, admin_id TEXT
          ) STRICT;
          INSERT OR IGNORE INTO group_settings (id) VALUES (1);
          CREATE TABLE IF NOT EXISTS group_additions (
            group_id TEXT PRIMARY KEY, added_by TEXT,
            present INTEGER NOT NULL CHECK (present IN (0, 1)),
            disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
          ) STRICT;
          CREATE TABLE IF NOT EXISTS requests (
            id TEXT PRIMARY KEY, user_id TEXT NOT NULL, day TEXT NOT NULL, created_ms INTEGER NOT NULL,
            counts INTEGER NOT NULL CHECK (counts IN (0, 1)),
            state TEXT NOT NULL CHECK (state IN ('queued', 'sending', 'sent'))
          ) STRICT;
          CREATE INDEX IF NOT EXISTS requests_user_day ON requests (user_id, day) WHERE counts = 1;
          CREATE INDEX IF NOT EXISTS requests_created ON requests (created_ms);
          CREATE INDEX IF NOT EXISTS requests_user_history
            ON requests (user_id, created_ms DESC) WHERE state <> 'queued';
          CREATE TABLE IF NOT EXISTS deliveries (
            request_id TEXT PRIMARY KEY REFERENCES requests(id) ON DELETE CASCADE,
            plan TEXT NOT NULL CHECK (plan IN ('basic', 'plus', 'pro')),
            media TEXT NOT NULL CHECK (media IN ('image', 'gif', 'video')),
            format TEXT NOT NULL CHECK (format IN ('sticker', 'soundSticker', 'soundVideo')),
            sent_ms INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE IF NOT EXISTS blocks (
            user_id TEXT PRIMARY KEY, reason TEXT NOT NULL, blocked_ms INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE IF NOT EXISTS dispatch (
            id INTEGER PRIMARY KEY CHECK (id = 1), paused INTEGER NOT NULL CHECK (paused IN (0, 1))
          ) STRICT;
          INSERT OR IGNORE INTO dispatch VALUES (1, 0);
          CREATE TABLE IF NOT EXISTS bot_operation (
            id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
          ) STRICT;
          INSERT OR IGNORE INTO bot_operation VALUES (1, 1);
        `);
        if (!this.#db.prepare('PRAGMA table_info(groups)').all().some(column => column.name === 'legacy_until_ms')) {
          this.#db.exec(`
            ALTER TABLE groups ADD COLUMN legacy_until_ms INTEGER NOT NULL DEFAULT 0;
            UPDATE groups SET legacy_until_ms = COALESCE((
              SELECT MAX(expires_ms) FROM plus
              WHERE user_id = groups.owner_id OR user_id = (
                SELECT CASE WHEN lid = groups.owner_id THEN phone ELSE lid END
                FROM identities WHERE lid = groups.owner_id OR phone = groups.owner_id
              )
            ), 0);
          `);
        }
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #transaction<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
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

  #paidUntil(plan: PaidPlan, user: string): number {
    const table = plan === 'pro' ? 'pro' : 'plus';
    const row = this.#db.prepare(`SELECT COALESCE(MAX(expires_ms), 0) AS value FROM ${table} WHERE user_id IN (?, ?)`)
      .get(user, this.#otherId(user));
    return Number(row?.value ?? 0);
  }

  plusUntil(user: string): number {
    return this.#paidUntil('plus', user);
  }

  planFor(user: string, now = Date.now()): { name: Plan; expiresMs: number } {
    const other = this.#otherId(user);
    const row = this.#db.prepare(`
      SELECT name, expires_ms AS expiresMs FROM (
        SELECT 'pro' AS name, expires_ms FROM pro WHERE user_id IN (?, ?)
        UNION ALL SELECT 'plus', expires_ms FROM plus WHERE user_id IN (?, ?)
      )
      WHERE expires_ms > ? ORDER BY (name = 'pro') DESC, expires_ms DESC LIMIT 1
    `).get(user, other, user, other, now) as { name: PaidPlan; expiresMs: number } | undefined;
    return row ?? { name: 'basic', expiresMs: 0 };
  }

  grantPlus(user: string, days: number, now = Date.now()): number {
    return this.grantPlan(user, 'plus', days, now);
  }

  grantPlan(user: string, plan: PaidPlan, days: number, now = Date.now()): number {
    if (!validPlanDays(days)) throw new Error('Informe uma validade de 1 a ' + maxPlanDays + ' dias.');
    return this.#transaction(() => this.#grantPlan(user, plan, days, now, false));
  }

  #grantPlan(user: string, plan: PaidPlan, days: number, now: number, keepOtherPlan: boolean): number {
    const current = this.planFor(user, now);
    const table = plan === 'pro' ? 'pro' : 'plus';
    const alternate = plan === 'pro' ? 'plus' : 'pro';
    const expires = Math.max(this.#paidUntil(plan, user), now) + days * dayMs;
    if (!keepOtherPlan) {
      this.#db.prepare(`DELETE FROM ${alternate} WHERE user_id IN (?, ?)`).run(user, this.#otherId(user));
    }
    this.#db.prepare(`INSERT INTO ${table} (user_id, expires_ms) VALUES (?, ?)
      ON CONFLICT (user_id) DO UPDATE SET expires_ms = excluded.expires_ms`)
      .run(user, expires);
    if (current.name !== plan) this.#cancelUserRequests(user);
    return expires;
  }

  giftGroup({ id, admin, bot, members, plan, days }: GroupGift, now = Date.now()): GiftResult {
    if (!validPlanDays(days)) throw new Error('Informe uma validade de 1 a ' + maxPlanDays + ' dias.');
    return this.#transaction(() => {
      if (!this.isAdmin(admin) || !this.canSend(admin)) return { status: 'forbidden' };
      if (this.#db.prepare('SELECT 1 FROM group_gifts WHERE message_id = ?').get(id)) return { status: 'duplicate' };
      if (!bot.user) return { status: 'unavailable' };
      for (const { lid, phone } of [bot, ...members]) {
        if (lid && phone) this.rememberIdentity(lid, phone);
      }
      const canonical = (user: string) => user.endsWith('@lid') ? this.#otherId(user) : user;
      const recipients = new Set(members.flatMap(({ user }) => user ? [canonical(user)] : []));
      if (!recipients.delete(canonical(bot.user))) return { status: 'unavailable' };

      let alreadyPro = 0;
      for (const user of recipients) {
        if (plan === 'plus' && this.planFor(user, now).name === 'pro') alreadyPro += 1;
        else this.#grantPlan(user, plan, days, now, true);
      }
      this.#db.prepare('INSERT INTO group_gifts VALUES (?)').run(id);
      return { status: 'applied', granted: recipients.size - alreadyPro, alreadyPro };
    });
  }

  revokePlus(user: string) {
    this.#transaction(() => {
      this.#db.prepare('DELETE FROM plus WHERE user_id IN (?, ?)').run(user, this.#otherId(user));
      this.#cancelUserRequests(user);
    });
  }

  revokePlan(user: string) {
    this.#transaction(() => {
      const other = this.#otherId(user);
      this.#db.prepare('DELETE FROM plus WHERE user_id IN (?, ?)').run(user, other);
      this.#db.prepare('DELETE FROM pro WHERE user_id IN (?, ?)').run(user, other);
      this.#cancelUserRequests(user);
    });
  }

  subscribers(now = Date.now()) {
    return this.#db.prepare(`
      WITH grants AS (
        SELECT user_id, expires_ms, 'plus' AS plan FROM plus
        UNION ALL SELECT user_id, expires_ms, 'pro' FROM pro
      ), accounts AS (
        SELECT COALESCE(identities.phone, grants.user_id) AS user,
          MAX(CASE WHEN plan = 'plus' THEN expires_ms END) AS plus_until,
          MAX(CASE WHEN plan = 'pro' THEN expires_ms END) AS pro_until
        FROM grants LEFT JOIN identities ON identities.lid = grants.user_id
        WHERE expires_ms > ? GROUP BY COALESCE(identities.phone, grants.user_id)
      )
      SELECT user, CASE WHEN pro_until IS NULL THEN 'plus' ELSE 'pro' END AS plan,
        COALESCE(pro_until, plus_until) AS expiresMs
      FROM accounts ORDER BY plan, user
    `).all(now) as { user: string; plan: PaidPlan; expiresMs: number }[];
  }

  #cancelUserRequests(user: string) {
    this.#db.prepare("DELETE FROM requests WHERE user_id IN (?, ?) AND state = 'queued'")
      .run(user, this.#otherId(user));
  }

  blockFor(user: string) {
    return this.#db.prepare(`
      SELECT reason, blocked_ms AS blockedMs FROM blocks WHERE user_id IN (?, ?)
      ORDER BY blocked_ms DESC LIMIT 1
    `).get(user, this.#otherId(user)) as { reason: string; blockedMs: number } | undefined;
  }

  block(user: string, reason: string, now = Date.now()) {
    this.#transaction(() => {
      this.#db.prepare(`
        INSERT INTO blocks VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE
        SET reason = excluded.reason, blocked_ms = excluded.blocked_ms
      `).run(user, reason, now);
      this.#cancelUserRequests(user);
    });
  }

  unblock(user: string) {
    return this.#db.prepare('DELETE FROM blocks WHERE user_id IN (?, ?)').run(user, this.#otherId(user)).changes !== 0;
  }

  isPaused() {
    return this.#db.prepare('SELECT paused FROM dispatch WHERE id = 1').get()?.paused === 1;
  }

  isEnabled() {
    return this.#db.prepare('SELECT enabled FROM bot_operation WHERE id = 1').get()?.enabled === 1;
  }

  setEnabled(enabled: boolean) {
    this.#transaction(() => {
      this.#db.prepare('UPDATE bot_operation SET enabled = ? WHERE id = 1').run(Number(enabled));
      if (!enabled) this.#cancelQueued();
    });
  }

  setPaused(paused: boolean) {
    this.#transaction(() => {
      this.#db.prepare('UPDATE dispatch SET paused = ? WHERE id = 1').run(Number(paused));
      if (paused) this.#cancelQueued();
    });
  }

  canSend(user: string) {
    return this.isEnabled() && !this.isPaused() && !this.blockFor(user);
  }

  groupSettings(): GroupSettings {
    return this.#db.prepare('SELECT main_group AS mainGroup, admin_id AS admin FROM group_settings WHERE id = 1')
      .get() as GroupSettings;
  }

  setGroupSettings(settings: GroupSettings) {
    this.#db.prepare('UPDATE group_settings SET main_group = ?, admin_id = ? WHERE id = 1')
      .run(settings.mainGroup, settings.admin);
  }

  isMainGroup(group: string): boolean {
    return this.#db.prepare('SELECT 1 FROM group_settings WHERE main_group = ?').get(group) !== undefined;
  }

  isAdmin(user: string): boolean {
    return this.#db.prepare('SELECT 1 FROM group_settings WHERE admin_id IN (?, ?)')
      .get(user, this.#otherId(user)) !== undefined;
  }

  #groupAddition(group: string) {
    return this.#db.prepare('SELECT added_by AS addedBy, present, disabled FROM group_additions WHERE group_id = ?')
      .get(group) as GroupAddition | undefined;
  }

  #legacyGroup(group: string) {
    return this.#db.prepare('SELECT owner_id, legacy_until_ms FROM groups WHERE group_id = ?')
      .get(group) as { owner_id: string; legacy_until_ms: number } | undefined;
  }

  noteGroupAddition(group: string, user?: string) {
    this.#db.prepare(`
      INSERT INTO group_additions (group_id, added_by, present) VALUES (?, ?, 1)
      ON CONFLICT (group_id) DO UPDATE SET
        added_by = excluded.added_by, present = 1,
        disabled = CASE WHEN group_additions.present = 1 AND
          (group_additions.added_by IS excluded.added_by OR group_additions.added_by = ?)
          THEN group_additions.disabled ELSE 0 END
    `).run(group, user ?? null, user ? this.#otherId(user) : null);
  }

  noteGroupRemoval(group: string) {
    this.#db.prepare(`
      INSERT INTO group_additions (group_id, present) VALUES (?, 0)
      ON CONFLICT (group_id) DO UPDATE SET present = 0
    `).run(group);
  }

  groupAdder(group: string, now = Date.now()) {
    const user = this.#groupAddition(group)?.addedBy;
    if (!user) return null;
    const other = this.#otherId(user);
    return { user: other.endsWith('@s.whatsapp.net') ? other : user,
      role: this.isAdmin(user) ? 'admin' : this.planFor(user, now).name };
  }

  #canSponsor(user: string, now: number): boolean {
    return !this.blockFor(user) && (this.isAdmin(user) || this.planFor(user, now).name === 'pro');
  }

  groupIsActive(group: string, now = Date.now(), access: GroupAccess = {}): boolean {
    const addition = this.#groupAddition(group);
    if (addition?.present === 0) return false;
    if (this.isMainGroup(group)) return true;
    if (access.mainOnly) return false;
    if (access.free) return true;
    if (addition) return !!addition.addedBy && !addition.disabled && this.#canSponsor(addition.addedBy, now);
    const row = this.#legacyGroup(group);
    if (!row || this.blockFor(row.owner_id)) return false;
    const plan = this.planFor(row.owner_id, now);
    return this.isAdmin(row.owner_id) || plan.name === 'pro' || (plan.name === 'plus' && now < row.legacy_until_ms);
  }

  canActivateGroup(group: string, user: string, now = Date.now()): boolean {
    const addition = this.#groupAddition(group);
    const sponsor = addition ? addition.addedBy : this.#legacyGroup(group)?.owner_id;
    return addition?.present !== 0 && (sponsor === user || sponsor === this.#otherId(user)) && this.#canSponsor(user, now);
  }

  activateGroup(group: string, user: string, now = Date.now()) {
    return this.#transaction(() => {
      if (!this.canSend(user)) return 'disabled';
      if (!this.#canSponsor(user, now)) return 'requires_pro';
      if (!this.canActivateGroup(group, user, now)) return 'disabled';
      if (this.groupIsActive(group, now)) return 'active';
      this.#db.prepare('UPDATE group_additions SET disabled = 0 WHERE group_id = ?').run(group);
      return 'activated';
    });
  }

  deactivateGroup(group: string, user: string): boolean {
    return this.#transaction(() => {
      const other = this.#otherId(user);
      if (this.#groupAddition(group)) {
        return this.#db.prepare(`UPDATE group_additions SET disabled = 1
          WHERE group_id = ? AND present = 1 AND added_by IN (?, ?)`)
          .run(group, user, other).changes !== 0;
      }
      return this.#db.prepare('DELETE FROM groups WHERE group_id = ? AND owner_id IN (?, ?)')
        .run(group, user, other).changes !== 0;
    });
  }

  used(user: string, day: string): number {
    const row = this.#db.prepare('SELECT count(*) AS total FROM requests WHERE user_id IN (?, ?) AND day = ? AND counts = 1')
      .get(user, this.#otherId(user), day);
    return Number(row?.total ?? 0);
  }

  resetDailyQuota(day: string) {
    this.#db.prepare("UPDATE requests SET counts = 0 WHERE day = ? AND counts = 1 AND state = 'sent'").run(day);
  }

  reserve(id: string, user: string, day: string, quota: number, now = Date.now()) {
    return this.#transaction(() => {
      if (!this.canSend(user)) return 'disabled';
      if (this.#db.prepare('SELECT 1 FROM requests WHERE id = ?').get(id)) return 'duplicate';
      const counts = this.planFor(user, now).name === 'basic' ? 1 : 0;
      if (counts && this.used(user, day) >= quota) return 'quota';
      this.#db.prepare("INSERT INTO requests VALUES (?, ?, ?, ?, ?, 'queued')").run(id, user, day, now, counts);
      return 'reserved';
    });
  }

  isPending(id: string) {
    return this.#db.prepare("SELECT 1 FROM requests WHERE id = ? AND state = 'queued'").get(id) !== undefined;
  }

  beginSend(id: string, access: GroupAccess & { group?: string; paidOnly?: boolean } = {}, now = Date.now()): Plan | undefined {
    return this.#transaction(() => {
      const request = this.#db.prepare("SELECT user_id, counts FROM requests WHERE id = ? AND state = 'queued'")
        .get(id) as { user_id: string; counts: number } | undefined;
      if (!request || !this.canSend(request.user_id)) return;
      if (access.group && !this.groupIsActive(access.group, now, access)) return;
      const plan = this.planFor(request.user_id, now).name;
      if (plan === 'basic' && (access.paidOnly || request.counts === 0)) return;
      this.#db.prepare("UPDATE requests SET state = 'sending' WHERE id = ?").run(id);
      return plan;
    });
  }

  markSent(id: string, delivery?: Delivery) {
    this.#transaction(() => {
      const write = this.#db.prepare("UPDATE requests SET state = 'sent' WHERE id = ? AND state = 'sending'").run(id);
      if (write.changes !== 0 && delivery) {
        this.#db.prepare('INSERT INTO deliveries VALUES (?, ?, ?, ?, ?)')
          .run(id, delivery.plan, delivery.media, delivery.format, delivery.at);
      }
    });
  }

  history(user: string) {
    return this.#db.prepare(`
      SELECT r.created_ms AS requestedMs, d.sent_ms AS sentMs, r.state, d.plan, d.media, d.format,
        r.counts AS countedInQuota
      FROM requests r LEFT JOIN deliveries d ON d.request_id = r.id
      WHERE r.user_id IN (?, ?) AND r.state <> 'queued'
      ORDER BY r.created_ms DESC LIMIT 20
    `).all(user, this.#otherId(user));
  }

  cancel(id: string) {
    return this.#db.prepare("DELETE FROM requests WHERE id = ? AND state = 'queued'").run(id).changes !== 0;
  }

  recover(now = Date.now()) {
    this.#cancelQueued();
    this.pruneRequests(now);
  }

  #cancelQueued() {
    this.#db.exec("DELETE FROM requests WHERE state = 'queued'");
  }

  pruneRequests(now = Date.now()) {
    this.#db.prepare("DELETE FROM requests WHERE created_ms < ? AND state <> 'queued'").run(now - 7 * dayMs);
  }

  close() {
    this.#db.close();
  }
}
