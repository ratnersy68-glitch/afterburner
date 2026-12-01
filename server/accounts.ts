// Pilot accounts: username and password, no email. Passwords and recovery codes
// are stored only as scrypt hashes; login sessions only as SHA-256 hashes of
// random tokens, so a leaked database does not let anyone sign in.
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { CODE_ALPHABET } from '../shared/protocol';
import { freshProfile, sanitizeProfile, type ProfileData } from '../shared/profileData';
import { guard } from './guard';
import { MemoryDb, type AccountRow, type Db } from './db';

export const USERNAME_RULE = /^[A-Za-z0-9_-]{3,16}$/;
export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 128;
const SESSION_DAYS = 90;
const SCRYPT: ScryptOptions = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export class AccountError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface AccountView {
  id: string;
  username: string;
  profile: ProfileData;
}

// ---- hashing ----------------------------------------------------------------

// Each hash needs about 16 MB: at most two at once, so a whole class signing
// in together cannot run a small server out of memory.
let running = 0;
const queue: (() => void)[] = [];
async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (running >= 2) await new Promise<void>((go) => queue.push(go));
  running++;
  try {
    return await work();
  } finally {
    running--;
    queue.shift()?.();
  }
}

const derive = (secret: string, salt: Buffer) =>
  slot(() => new Promise<Buffer>((done, fail) => scrypt(secret.normalize('NFKC'), salt, 32, SCRYPT, (err, key) => (err ? fail(err) : done(key)))));

export async function hashSecret(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(secret, salt);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifySecret(secret: string, stored: string): Promise<boolean> {
  const [kind, salt, key] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await derive(secret, Buffer.from(salt, 'base64'));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');

/** Twelve characters in three groups, without look-alikes (0/O, 1/I). */
export function newRecoveryCode(): string {
  const bytes = randomBytes(12);
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8)}`;
}

const normalCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

// ---- accounts -----------------------------------------------------------------

function checkUsername(username: unknown): string {
  if (typeof username !== 'string' || !USERNAME_RULE.test(username.trim())) {
    throw new AccountError(400, 'Usernames are 3 to 16 letters or numbers (- and _ are allowed too).');
  }
  return username.trim();
}

function checkPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    throw new AccountError(400, `Passwords need at least ${PASSWORD_MIN} characters.`);
  }
  if (password.length > PASSWORD_MAX) throw new AccountError(400, 'That password is too long.');
  return password;
}

export class Accounts {
  private dummy: Promise<string> | null = null;

  constructor(readonly db: Db) {}

  view(a: AccountRow): AccountView {
    return { id: a.id, username: a.username, profile: sanitizeProfile(a.profile) };
  }

  private async startSession(accountId: string): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.db.createSession(tokenHash(token), accountId, Date.now() + SESSION_DAYS * 86_400_000);
    return token;
  }

  /** `carry` is the progress a guest had in this browser, kept for the new account. */
  async register(username: unknown, password: unknown, address: string, carry?: unknown) {
    const name = checkUsername(username);
    const pass = checkPassword(password);
    if (!guard().take('register', address, 30)) throw new AccountError(429, 'Too many new accounts from your network. Wait a minute.');
    const recoveryCode = newRecoveryCode();
    const row: AccountRow = {
      id: randomUUID(),
      key: name.toLowerCase(),
      username: name,
      passHash: await hashSecret(pass),
      recoveryHash: await hashSecret(normalCode(recoveryCode)),
      profile: carry ? sanitizeProfile(carry) : freshProfile(),
      created: Date.now(),
    };
    if (!(await this.db.createAccount(row))) throw new AccountError(409, 'That username is taken. Try another.');
    return { token: await this.startSession(row.id), account: this.view(row), recoveryCode };
  }

  async login(username: unknown, password: unknown, address: string) {
    if (typeof username !== 'string' || typeof password !== 'string') throw new AccountError(400, 'Enter your username and password.');
    const key = username.trim().toLowerCase();
    if (!guard().take('login', address, 40) || !guard().take(`login:${key}`, 'any', 10)) {
      throw new AccountError(429, 'Too many tries. Wait a minute and try again.');
    }
    const row = await this.db.accountByKey(key);
    // the same work whether or not the name exists, so timing gives nothing away
    this.dummy ??= hashSecret(randomBytes(12).toString('hex'));
    const ok = await verifySecret(password, row?.passHash ?? (await this.dummy));
    if (!row || !ok) throw new AccountError(401, 'Wrong username or password.');
    return { token: await this.startSession(row.id), account: this.view(row) };
  }

  /** Forgotten password: the recovery code sets a new one and is replaced. */
  async recover(username: unknown, code: unknown, password: unknown, address: string) {
    if (typeof username !== 'string' || typeof code !== 'string') throw new AccountError(400, 'Enter your username and recovery code.');
    const pass = checkPassword(password);
    const key = username.trim().toLowerCase();
    if (!guard().take('recover', address, 10) || !guard().take(`recover:${key}`, 'any', 5)) {
      throw new AccountError(429, 'Too many tries. Wait a minute and try again.');
    }
    const row = await this.db.accountByKey(key);
    this.dummy ??= hashSecret(randomBytes(12).toString('hex'));
    const ok = await verifySecret(normalCode(code), row?.recoveryHash ?? (await this.dummy));
    if (!row || !ok) throw new AccountError(401, 'That username and recovery code do not match.');
    const recoveryCode = newRecoveryCode();
    await this.db.setPassword(row.id, await hashSecret(pass), await hashSecret(normalCode(recoveryCode)));
    await this.db.deleteSessions(row.id); // sign out everywhere else
    return { token: await this.startSession(row.id), account: this.view(row), recoveryCode };
  }

  /** The account behind a session token, or null. */
  async session(token: unknown): Promise<AccountRow | null> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const id = await this.db.sessionAccount(tokenHash(token), Date.now());
    return id ? this.db.accountById(id) : null;
  }

  async require(token: unknown): Promise<AccountRow> {
    const row = await this.session(token);
    if (!row) throw new AccountError(401, 'Your login has expired. Log in again.');
    return row;
  }

  async logout(token: unknown): Promise<void> {
    if (typeof token === 'string') await this.db.deleteSession(tokenHash(token));
  }

  async saveProfile(token: unknown, profile: unknown): Promise<void> {
    const row = await this.require(token);
    if (JSON.stringify(profile ?? null).length > 16_000) throw new AccountError(413, 'Profile too large.');
    await this.db.saveProfile(row.id, sanitizeProfile(profile));
  }

  async remove(token: unknown, password: unknown): Promise<string> {
    const row = await this.require(token);
    if (typeof password !== 'string' || !(await verifySecret(password, row.passHash))) {
      throw new AccountError(401, 'Wrong password.');
    }
    await this.db.deleteAccount(row.id);
    return row.id;
  }
}

let current = new Accounts(new MemoryDb());

export function useAccounts(a: Accounts): void {
  current = a;
}

export function accounts(): Accounts {
  return current;
}
