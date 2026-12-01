// Where accounts, login sessions and ranked records live. Postgres in production
// (DATABASE_URL); memory, optionally saved to a JSON file, for development and tests.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface AccountRow {
  id: string;
  key: string; // lower-case username, unique
  username: string; // as the pilot typed it
  passHash: string;
  recoveryHash: string;
  profile: unknown;
  created: number;
}

export interface RankedRow {
  name: string;
  rating: number;
  matches: number;
  wins: number;
  losses: number;
  draws: number;
  kills: number;
  deaths: number;
  season: string;
  updated: number;
}

export interface Db {
  readonly kind: 'memory' | 'postgres';
  init(): Promise<void>;
  /** False when the username is taken. */
  createAccount(a: AccountRow): Promise<boolean>;
  accountByKey(key: string): Promise<AccountRow | null>;
  accountById(id: string): Promise<AccountRow | null>;
  setPassword(id: string, passHash: string, recoveryHash: string): Promise<void>;
  saveProfile(id: string, profile: unknown): Promise<void>;
  /** Removes the account with its sessions and ranked record. */
  deleteAccount(id: string): Promise<void>;
  createSession(tokenHash: string, accountId: string, expires: number): Promise<void>;
  sessionAccount(tokenHash: string, now: number): Promise<string | null>;
  deleteSession(tokenHash: string): Promise<void>;
  deleteSessions(accountId: string): Promise<void>;
  getRanked(accountId: string): Promise<RankedRow | null>;
  putRanked(accountId: string, r: RankedRow): Promise<void>;
  topRanked(season: string, limit: number): Promise<(RankedRow & { id: string })[]>;
  rankPosition(accountId: string, season: string): Promise<number | null>;
  close(): Promise<void>;
}

/** Leaderboard order: rating, then wins, then whoever got there first. */
const better = (a: RankedRow, b: RankedRow) => b.rating - a.rating || b.wins - a.wins || a.updated - b.updated;

// ---- memory ---------------------------------------------------------------

export class MemoryDb implements Db {
  readonly kind = 'memory';
  private accounts = new Map<string, AccountRow>();
  private sessions = new Map<string, { accountId: string; expires: number }>();
  private ranked = new Map<string, RankedRow>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** `file` keeps everything across restarts of a development server; null is memory only. */
  constructor(private file: string | null = null) {}

  async init(): Promise<void> {
    if (!this.file) return;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      this.accounts = new Map(raw.accounts ?? []);
      this.sessions = new Map(raw.sessions ?? []);
      this.ranked = new Map(raw.ranked ?? []);
    } catch {
      /* first run */
    }
  }

  private changed(): void {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write();
    }, 1000);
  }

  write(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ accounts: [...this.accounts], sessions: [...this.sessions], ranked: [...this.ranked] }));
    renameSync(tmp, this.file);
  }

  async createAccount(a: AccountRow): Promise<boolean> {
    if ([...this.accounts.values()].some((x) => x.key === a.key)) return false;
    this.accounts.set(a.id, structuredClone(a));
    this.changed();
    return true;
  }

  async accountByKey(key: string): Promise<AccountRow | null> {
    const a = [...this.accounts.values()].find((x) => x.key === key);
    return a ? structuredClone(a) : null;
  }

  async accountById(id: string): Promise<AccountRow | null> {
    const a = this.accounts.get(id);
    return a ? structuredClone(a) : null;
  }

  async setPassword(id: string, passHash: string, recoveryHash: string): Promise<void> {
    const a = this.accounts.get(id);
    if (a) Object.assign(a, { passHash, recoveryHash });
    this.changed();
  }

  async saveProfile(id: string, profile: unknown): Promise<void> {
    const a = this.accounts.get(id);
    if (a) a.profile = structuredClone(profile);
    this.changed();
  }

  async deleteAccount(id: string): Promise<void> {
    this.accounts.delete(id);
    this.ranked.delete(id);
    await this.deleteSessions(id);
  }

  async createSession(tokenHash: string, accountId: string, expires: number): Promise<void> {
    this.sessions.set(tokenHash, { accountId, expires });
    this.changed();
  }

  async sessionAccount(tokenHash: string, now: number): Promise<string | null> {
    const s = this.sessions.get(tokenHash);
    if (!s || s.expires <= now || !this.accounts.has(s.accountId)) return null;
    return s.accountId;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    this.sessions.delete(tokenHash);
    this.changed();
  }

  async deleteSessions(accountId: string): Promise<void> {
    for (const [k, s] of this.sessions) if (s.accountId === accountId) this.sessions.delete(k);
    this.changed();
  }

  async getRanked(accountId: string): Promise<RankedRow | null> {
    const r = this.ranked.get(accountId);
    return r ? { ...r } : null;
  }

  async putRanked(accountId: string, r: RankedRow): Promise<void> {
    if (!this.accounts.has(accountId)) return;
    this.ranked.set(accountId, { ...r });
    this.changed();
  }

  private board(season: string) {
    return [...this.ranked.entries()]
      .filter(([, r]) => r.season === season && r.matches > 0)
      .sort(([, a], [, b]) => better(a, b));
  }

  async topRanked(season: string, limit: number) {
    return this.board(season).slice(0, limit).map(([id, r]) => ({ ...r, id }));
  }

  async rankPosition(accountId: string, season: string): Promise<number | null> {
    const at = this.board(season).findIndex(([id]) => id === accountId);
    return at < 0 ? null : at + 1;
  }

  async close(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.write();
  }
}

// ---- postgres -------------------------------------------------------------

/** The part of a pg Pool this uses (also satisfied by pg-mem in tests). */
export interface PgPool {
  query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
  end(): Promise<void>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    username_key TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL,
    pass_hash TEXT NOT NULL,
    recovery_hash TEXT NOT NULL,
    profile JSONB NOT NULL,
    created BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS sessions_by_account ON sessions (account_id)`,
  `CREATE TABLE IF NOT EXISTS ranked (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    rating INTEGER NOT NULL,
    matches INTEGER NOT NULL,
    wins INTEGER NOT NULL,
    losses INTEGER NOT NULL,
    draws INTEGER NOT NULL,
    kills INTEGER NOT NULL,
    deaths INTEGER NOT NULL,
    season TEXT NOT NULL,
    updated BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ranked_by_season ON ranked (season, rating)`,
];

const toAccount = (r: Record<string, unknown>): AccountRow => ({
  id: String(r.id),
  key: String(r.username_key),
  username: String(r.username),
  passHash: String(r.pass_hash),
  recoveryHash: String(r.recovery_hash),
  profile: typeof r.profile === 'string' ? JSON.parse(r.profile) : r.profile,
  created: Number(r.created),
});

const toRanked = (r: Record<string, unknown>): RankedRow => ({
  name: String(r.name),
  rating: Number(r.rating),
  matches: Number(r.matches),
  wins: Number(r.wins),
  losses: Number(r.losses),
  draws: Number(r.draws),
  kills: Number(r.kills),
  deaths: Number(r.deaths),
  season: String(r.season),
  updated: Number(r.updated),
});

export class PgDb implements Db {
  readonly kind = 'postgres';

  constructor(private pool: PgPool) {}

  async init(): Promise<void> {
    for (const statement of SCHEMA) await this.pool.query(statement);
  }

  async createAccount(a: AccountRow): Promise<boolean> {
    await this.pool.query(
      `INSERT INTO accounts (id, username_key, username, pass_hash, recovery_hash, profile, created)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (username_key) DO NOTHING`,
      [a.id, a.key, a.username, a.passHash, a.recoveryHash, JSON.stringify(a.profile ?? {}), a.created],
    );
    // whoever holds the name now is the answer (no reliance on row counts)
    return (await this.accountByKey(a.key))?.id === a.id;
  }

  async accountByKey(key: string): Promise<AccountRow | null> {
    const r = await this.pool.query('SELECT * FROM accounts WHERE username_key = $1', [key]);
    return r.rows[0] ? toAccount(r.rows[0]) : null;
  }

  async accountById(id: string): Promise<AccountRow | null> {
    const r = await this.pool.query('SELECT * FROM accounts WHERE id = $1', [id]);
    return r.rows[0] ? toAccount(r.rows[0]) : null;
  }

  async setPassword(id: string, passHash: string, recoveryHash: string): Promise<void> {
    await this.pool.query('UPDATE accounts SET pass_hash = $2, recovery_hash = $3 WHERE id = $1', [id, passHash, recoveryHash]);
  }

  async saveProfile(id: string, profile: unknown): Promise<void> {
    await this.pool.query('UPDATE accounts SET profile = $2 WHERE id = $1', [id, JSON.stringify(profile)]);
  }

  async deleteAccount(id: string): Promise<void> {
    // explicit, so it does not depend on cascade support
    await this.pool.query('DELETE FROM sessions WHERE account_id = $1', [id]);
    await this.pool.query('DELETE FROM ranked WHERE account_id = $1', [id]);
    await this.pool.query('DELETE FROM accounts WHERE id = $1', [id]);
  }

  async createSession(tokenHash: string, accountId: string, expires: number): Promise<void> {
    await this.pool.query('INSERT INTO sessions (token_hash, account_id, expires) VALUES ($1, $2, $3)', [tokenHash, accountId, expires]);
  }

  async sessionAccount(tokenHash: string, now: number): Promise<string | null> {
    const r = await this.pool.query('SELECT account_id FROM sessions WHERE token_hash = $1 AND expires > $2', [tokenHash, now]);
    return r.rows[0] ? String(r.rows[0].account_id) : null;
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  async deleteSessions(accountId: string): Promise<void> {
    await this.pool.query('DELETE FROM sessions WHERE account_id = $1', [accountId]);
  }

  async getRanked(accountId: string): Promise<RankedRow | null> {
    const r = await this.pool.query('SELECT * FROM ranked WHERE account_id = $1', [accountId]);
    return r.rows[0] ? toRanked(r.rows[0]) : null;
  }

  async putRanked(accountId: string, x: RankedRow): Promise<void> {
    await this.pool.query(
      `INSERT INTO ranked (account_id, name, rating, matches, wins, losses, draws, kills, deaths, season, updated)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (account_id) DO UPDATE SET name = EXCLUDED.name, rating = EXCLUDED.rating, matches = EXCLUDED.matches,
         wins = EXCLUDED.wins, losses = EXCLUDED.losses, draws = EXCLUDED.draws, kills = EXCLUDED.kills,
         deaths = EXCLUDED.deaths, season = EXCLUDED.season, updated = EXCLUDED.updated`,
      [accountId, x.name, x.rating, x.matches, x.wins, x.losses, x.draws, x.kills, x.deaths, x.season, x.updated],
    );
  }

  async topRanked(season: string, limit: number) {
    const r = await this.pool.query(
      'SELECT * FROM ranked WHERE season = $1 AND matches > 0 ORDER BY rating DESC, wins DESC, updated ASC LIMIT $2',
      [season, limit],
    );
    return r.rows.map((row) => ({ ...toRanked(row), id: String(row.account_id) }));
  }

  async rankPosition(accountId: string, season: string): Promise<number | null> {
    const mine = await this.getRanked(accountId);
    if (!mine || mine.season !== season || mine.matches === 0) return null;
    const r = await this.pool.query(
      `SELECT COUNT(*) AS ahead FROM ranked WHERE season = $1 AND matches > 0 AND (
         rating > $2 OR (rating = $2 AND (wins > $3 OR (wins = $3 AND updated < $4))))`,
      [season, mine.rating, mine.wins, mine.updated],
    );
    return Number(r.rows[0].ahead) + 1;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
