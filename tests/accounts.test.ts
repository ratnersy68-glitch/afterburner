// @vitest-environment node
// Accounts against both storage backends: memory, and Postgres (pg-mem stands
// in for a real database here).
import { describe, expect, it } from 'vitest';
import { newDb } from 'pg-mem';
import { AccountError, Accounts } from '../server/accounts';
import { MemoryDb, PgDb, type Db } from '../server/db';
import { Guard, useGuard } from '../server/guard';
import { Store } from '../server/store';

useGuard(new Guard());

function pgMem(): Db {
  const { Pool } = newDb({ noAstCoverageCheck: true }).adapters.createPg();
  return new PgDb(new Pool());
}

const backends: [string, () => Db][] = [
  ['memory', () => new MemoryDb()],
  ['postgres', pgMem],
];

const fails = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(AccountError);
  expect((err as AccountError).status).toBe(status);
  return err as AccountError;
};

describe.each(backends)('accounts (%s)', (kind, make) => {
  const name = (n: string) => `${n}_${kind}`.slice(0, 16);

  it('creates accounts, refuses taken names and weak passwords', async () => {
    const db = make();
    await db.init();
    const a = new Accounts(db);
    const r = await a.register(name('Maverick'), 'top-gun-1986', '1.1.1.1');
    expect(r.token.length).toBeGreaterThan(30);
    expect(r.recoveryCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(r.account).toMatchObject({ username: name('Maverick'), profile: { xp: 0 } });
    await fails(a.register(name('MAVERICK'), 'another-password', '1.1.1.1'), 409); // names ignore case
    await fails(a.register('no spaces here', 'long enough', '1.1.1.1'), 400);
    await fails(a.register('ab', 'long enough', '1.1.1.1'), 400);
    await fails(a.register(name('Goose'), 'short', '1.1.1.1'), 400);
    // only hashes are stored
    const row = await db.accountByKey(name('maverick').toLowerCase());
    expect(JSON.stringify(row)).not.toContain('top-gun-1986');
    expect(JSON.stringify(row)).not.toContain(r.recoveryCode);
  });

  it('logs in, keeps the session, saves cleaned progress and logs out', async () => {
    const db = make();
    await db.init();
    const a = new Accounts(db);
    const { token: first } = await a.register(name('Iceman'), 'cool-and-calm', '2.2.2.2', { xp: 777, stats: { kills: 3 } });
    expect((await a.session(first))?.username).toBe(name('Iceman'));
    expect(a.view((await a.session(first))!).profile.xp).toBe(777); // guest progress carried over
    await fails(a.login(name('iceman'), 'wrong password', '2.2.2.2'), 401);
    await fails(a.login('nobody_here', 'whatever123', '2.2.2.2'), 401);
    const { token } = await a.login(name('ICEMAN'), 'cool-and-calm', '2.2.2.2');
    await a.saveProfile(token, { xp: 1234, stats: { kills: 9 }, cheat: true });
    const view = a.view((await a.session(token))!);
    expect(view.profile.xp).toBe(1234);
    expect(view.profile.stats.kills).toBe(9);
    expect(view.profile).not.toHaveProperty('cheat');
    await a.logout(token);
    expect(await a.session(token)).toBeNull();
    expect(await a.session(first)).not.toBeNull(); // other devices stay logged in
    await fails(a.saveProfile(token, {}), 401);
  });

  it('resets a forgotten password with the recovery code, once', async () => {
    const db = make();
    await db.init();
    const a = new Accounts(db);
    const { token: old, recoveryCode } = await a.register(name('Rooster'), 'first-password', '3.3.3.3');
    await fails(a.recover(name('Rooster'), 'AAAA-BBBB-CCCC', 'second-password', '3.3.3.3'), 401);
    const r = await a.recover(name('rooster'), recoveryCode.toLowerCase().replace(/-/g, ' '), 'second-password', '3.3.3.3');
    expect(r.recoveryCode).not.toBe(recoveryCode);
    expect(await a.session(old)).toBeNull(); // everyone else is signed out
    await fails(a.login(name('Rooster'), 'first-password', '3.3.3.3'), 401);
    expect((await a.login(name('Rooster'), 'second-password', '3.3.3.3')).account.username).toBe(name('Rooster'));
    await fails(a.recover(name('Rooster'), recoveryCode, 'third-password', '3.3.3.3'), 401); // the old code is spent
  });

  it('deletes an account with its ranking, only with the password', async () => {
    const db = make();
    await db.init();
    const a = new Accounts(db);
    const store = new Store(db);
    const { token, account } = await a.register(name('Phoenix'), 'phoenix-rising', '4.4.4.4');
    const rec = await store.load(account.id, account.username);
    rec.matches = 1;
    store.save(account.id);
    await new Promise((r) => setTimeout(r, 20));
    expect((await store.leaderboard(10, account.id)).you?.name).toBe(name('Phoenix'));
    await fails(a.remove(token, 'not it'), 401);
    expect(await a.remove(token, 'phoenix-rising')).toBe(account.id);
    store.forget(account.id);
    expect(await a.session(token)).toBeNull();
    expect(await db.getRanked(account.id)).toBeNull();
    await fails(a.login(name('Phoenix'), 'phoenix-rising', '4.4.4.4'), 401);
  });

  it('slows down password guessing', async () => {
    const db = make();
    await db.init();
    const a = new Accounts(db);
    await a.register(name('Hangman'), 'cannot-guess-me', '5.5.5.5');
    let refused = false;
    for (let i = 0; i < 12 && !refused; i++) {
      const err = await a.login(name('Hangman'), `guess-${i}`, `6.6.6.${i}`).then(() => null, (e) => e as AccountError);
      refused = err?.status === 429;
    }
    expect(refused).toBe(true); // even from many addresses, one name gets few tries a minute
  }, 20000);
});
