// @vitest-environment node
// A real match server on a local port, driven by real SDK clients running the
// same OnlineSession the browser uses.
import { Client, type Room } from '@colyseus/sdk';
import { applySimulatedLatency, type Server } from '@colyseus/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { startServer } from '../server/app';
import { leadDirection } from '../shared/combat';
import { ROOM_PRIVATE, ROOM_QUICK, type RoomInfo, type Snapshot } from '../shared/protocol';
import { OnlineSession } from '../src/net/onlineSession';

const PORT = 2600 + Math.floor(Math.random() * 300);
const URL = `ws://127.0.0.1:${PORT}`;
let server: Server;

beforeAll(async () => {
  server = await startServer(PORT, '127.0.0.1');
});
afterAll(async () => {
  await server.gracefullyShutdown(false);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(what: string, test: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** One "browser": lobby state, a session per match, and a 60 Hz loop. */
class Player {
  info!: RoomInfo;
  session: OnlineSession | null = null;
  events: string[] = [];
  last: Snapshot | null = null;
  drive: (s: OnlineSession) => void = () => {};
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(public room: Room) {
    room.onMessage('room', (info: RoomInfo) => {
      this.info = info;
      const live = info.phase === 'countdown' || info.phase === 'playing';
      if (live && this.session?.match !== info.match) {
        const players = info.players;
        this.session = new OnlineSession(players, info.you.slot, info.match, info.rules.map, (i) => this.room.send('input', i));
      }
    });
    room.onMessage('snap', (s: Snapshot) => {
      this.last = s;
      this.session?.receive(s);
    });
    room.onMessage('pong', () => {});
    room.send('hello');
    let previous = performance.now();
    let owed = 0;
    this.timer = setInterval(() => {
      const now = performance.now();
      owed = Math.min(owed + ((now - previous) / 1000) * 60, 10);
      previous = now;
      for (; owed >= 1; owed--) {
        if (!this.session) continue;
        this.drive(this.session);
        for (const e of this.session.tick()) this.events.push(e.type);
      }
    }, 8);
  }

  async leave(): Promise<void> {
    clearInterval(this.timer);
    await this.room.leave().catch(() => {});
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

const client = () => new Client(URL);

async function privateMatch(rules: object, a = { name: 'Alpha', aircraft: 'f22' }, b = { name: 'Bravo', aircraft: 'su30' }) {
  const one = new Player(await client().create(ROOM_PRIVATE, { ...a, rules }));
  await until('host lobby', () => !!one.info);
  const two = new Player(await client().joinById(one.info.code!, b));
  await until('both seated', () => one.info.players.length === 2 && two.info?.players.length === 2);
  return [one, two] as const;
}

async function readyUp(one: Player, two: Player) {
  one.room.send('ready', true);
  two.room.send('ready', true);
  await until('countdown', () => one.info.phase === 'countdown' && !!one.session && !!two.session);
  await until('fight', () => one.session!.phase === 'playing' && two.session!.phase === 'playing');
}

/** Point the nose at the other aircraft and hold the trigger. */
function attack(s: OnlineSession) {
  const me = s.me;
  const enemy = s.world.fighters.find((f) => f !== me)!;
  const range = me.state.position.distanceTo(enemy.state.position);
  me.controls.aim = (range < 1400 && leadDirection(me.state, enemy.state)?.dir) ||
    new Vector3().subVectors(enemy.state.position, me.state.position).normalize();
  me.controls.throttle = range > 600 ? 1 : 0.6;
  me.controls.boost = range > 1500;
  const nose = new Vector3(0, 0, -1).applyQuaternion(me.state.orientation);
  me.triggers.fire = nose.angleTo(me.controls.aim) < 0.08 && range < 1200;
}

describe('private rooms', { timeout: 40000 }, () => {
  it('issues a six-character code, rejects wrong codes, and seats spectators', async () => {
    const [one, two] = await privateMatch({ mode: 'dogfight', kills: 5, minutes: 5 });
    expect(one.info.code).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(one.info.rules).toMatchObject({ kills: 5, minutes: 5 });
    expect(one.info.you.slot).toBe(0);
    expect(two.info.you.slot).toBe(1);
    await expect(client().joinById('ZZZZZZ', {})).rejects.toThrow();
    const watcher = new Player(await client().joinById(one.info.code!, { name: 'Eyes' }));
    await until('spectator', () => watcher.info?.you.slot === null && one.info.spectators === 1);
    await readyUp(one, two);
    await until('spectator sees the match', () => watcher.session?.phase === 'playing');
    expect(watcher.session!.spectating).toBe(true);
    await Promise.all([one.leave(), two.leave(), watcher.leave()]);
  });

  it('cleans up names and refuses unknown aircraft or rules', async () => {
    const one = new Player(await client().create(ROOM_PRIVATE, { name: '<img src=x onerror=1>', aircraft: 'ufo', rules: { kills: 999 } }));
    await until('lobby', () => !!one.info);
    expect(one.info.players[0].name).not.toContain('<');
    expect(one.info.players[0].aircraft).toBe('f22');
    expect(one.info.rules.kills).toBe(3);
    await one.leave();
  });
});

describe('a match', { timeout: 40000 }, () => {
  it('synchronizes movement, scores on the server, finishes and rematches', async () => {
    const [one, two] = await privateMatch({ mode: 'dogfight', kills: 1, minutes: 3 });
    await readyUp(one, two);
    // Bravo flies off line; Alpha hunts.
    two.drive = (s) => {
      s.me.controls.aim = new Vector3(0.35, 0.05, 1).normalize();
    };
    one.drive = attack;
    await sleep(1000);
    const mine = one.session!.me.state.position;
    const seen = two.session!.world.fighters[0].state.position;
    // the other screen shows Alpha slightly in the past, never far away
    expect(mine.distanceTo(seen)).toBeLessThan(120);
    expect(mine.z).toBeLessThan(1850);
    expect(one.session!.stats.correction).toBeLessThan(8);

    await until('a result', () => one.info.phase === 'finished' && two.info.phase === 'finished', 80000);
    expect(one.info.result).toEqual(two.info.result);
    expect(one.info.result!.winner).toBe(0);
    expect(one.info.result!.score[0]).toBe(1);
    expect(one.info.result!.stats[0].damage).toBeGreaterThan(50);
    expect(one.events).toContain('kill');
    expect(two.events).toContain('kill');

    const first = one.info.match;
    one.drive = two.drive = () => {};
    one.room.send('rematch');
    await until('rematch vote seen', () => two.info.players[0].rematch);
    two.room.send('rematch');
    await until('second match', () => one.session!.match === first + 1 && one.session!.phase === 'playing');
    expect(one.session!.score).toEqual([0, 0]);
    const start = one.session!.me.state.position.z;
    await sleep(500);
    expect(one.session!.me.state.position.z).toBeLessThan(start - 50);
    await Promise.all([one.leave(), two.leave()]);
  }, 110000);

  it('ignores a client that floods inputs to move faster', async () => {
    const [one, two] = await privateMatch({});
    await readyUp(one, two);
    const server0 = () => two.last!.f[0].p[2];
    const before = server0();
    const tick = two.last!.k;
    let s = 100000;
    const flood = setInterval(() => {
      for (let i = 0; i < 2; i++) one.room.send('input', { s: s++, p: 0, r: 0, y: 0, t: 1, b: false, as: true, a: null, f: false, m: false, fl: false, v: 0 });
    }, 10);
    await sleep(1000);
    clearInterval(flood);
    const metresPerTick = (before - server0()) / (two.last!.k - tick);
    expect(metresPerTick).toBeLessThan(5); // about 3.5 at cruise speed
    await Promise.all([one.leave(), two.leave()]);
  });

  it('pauses for a dropped pilot and resumes when they return', async () => {
    const [one, two] = await privateMatch({});
    await readyUp(one, two);
    const token = two.room.reconnectionToken;
    two.stop();
    two.room.reconnection.enabled = false;
    two.room.connection.close(4999);
    await until('pause', () => one.info.phase === 'paused' && one.session!.phase === 'paused');
    const held = one.last!.f[0].p[2];
    await sleep(400);
    expect(one.last!.f[0].p[2]).toBe(held);

    const back = new Player(await client().reconnect(token));
    await until('resume', () => one.session!.phase === 'playing' && back.session?.phase === 'playing', 12000);
    expect(back.info.you.slot).toBe(1);
    await Promise.all([one.leave(), back.leave()]);
  }, 20000);

  it('ends sudden death on the first loss, with no respawn', async () => {
    const [one, two] = await privateMatch({ mode: 'sudden', kills: 5 });
    expect(one.info.rules).toMatchObject({ mode: 'sudden', kills: 1 });
    await readyUp(one, two);
    // Bravo dives into the ground.
    two.drive = (s) => {
      s.me.controls.aim = new Vector3(0.2, -1, 0.2).normalize();
      s.me.controls.throttle = 1;
    };
    one.drive = (s) => {
      s.me.controls.aim = new Vector3(0, 0.1, -1).normalize();
    };
    await until('result', () => one.info.phase === 'finished', 30000);
    expect(one.info.result).toMatchObject({ winner: 0, reason: 'score', score: [1, 0] });
    expect(two.last!.f[1].al).toBe(false);
    await Promise.all([one.leave(), two.leave()]);
  });

  it('awards the match when a pilot leaves', async () => {
    const [one, two] = await privateMatch({});
    await readyUp(one, two);
    await two.leave();
    await until('forfeit', () => one.info.phase === 'finished');
    expect(one.info.result).toMatchObject({ winner: 0, reason: 'forfeit' });
    await one.leave();
  });

  it('plays with 150 ms of latency: prediction stays close', async () => {
    applySimulatedLatency(server.transport, 150);
    try {
      const [one, two] = await privateMatch({});
      await readyUp(one, two);
      let worst = 0;
      let t = 0;
      one.drive = (s) => {
        t++;
        // weave hard
        s.me.controls.aim = new Vector3(Math.sin(t / 50), 0.2 * Math.sin(t / 31), -1).normalize();
        worst = Math.max(worst, s.stats.correction);
      };
      await sleep(2500);
      expect(one.session!.stats.pending).toBeGreaterThan(5); // inputs really are in flight
      expect(worst).toBeLessThan(25);
      await Promise.all([one.leave(), two.leave()]);
    } finally {
      applySimulatedLatency(server.transport, 0);
    }
  }, 20000);
});

describe('quick match', { timeout: 40000 }, () => {
  it('pairs two strangers and opens a new room for a third', async () => {
    const a = new Player(await client().joinOrCreate(ROOM_QUICK, { name: 'A' }));
    const b = new Player(await client().joinOrCreate(ROOM_QUICK, { name: 'B' }));
    const c = new Player(await client().joinOrCreate(ROOM_QUICK, { name: 'C' }));
    await until('paired', () => a.info?.players.length === 2 && !!c.info);
    expect(a.room.roomId).toBe(b.room.roomId);
    expect(c.room.roomId).not.toBe(a.room.roomId);
    expect(a.info.code).toBeNull();
    await Promise.all([a.leave(), b.leave(), c.leave()]);
  });
});

describe('ranked play', { timeout: 40000 }, () => {
  const ids = ['a'.repeat(32), 'b'.repeat(32)];

  it('rates a quick match, keeps pilot ids private, and lists both on the leaderboard', async () => {
    const a = new Player(await client().joinOrCreate(ROOM_QUICK, { name: 'Ranked A', pilot: ids[0], trail: 'gold', title: 'ace' }));
    const b = new Player(await client().joinOrCreate(ROOM_QUICK, { name: 'Ranked B', pilot: ids[1] }));
    await until('paired', () => a.info?.players.length === 2 && b.info?.players.length === 2);
    expect(['cloudnine', 'canyon', 'storm', 'city']).toContain(a.info.rules.map);
    // cosmetics travel to the other player, unknown ones are dropped, ids never do
    expect(b.info.players.find((p) => p.slot === 0)).toMatchObject({ trail: 'gold', title: 'ace', banner: 'navy' });
    expect(JSON.stringify(b.info)).not.toContain(ids[0]);
    await readyUp(a, b);
    await b.leave();
    await until('forfeit', () => a.info.phase === 'finished');
    const ranked = a.info.result!.ranked!;
    expect(ranked[0]).toMatchObject({ before: 1000, rank: 'Cadet', matches: 1 });
    expect(ranked[0]!.after).toBeGreaterThan(1000);
    expect(ranked[1]!.after).toBeLessThan(1000);
    await a.leave();

    const http = URL.replace('ws', 'http');
    const board = await (await fetch(`${http}/api/leaderboard`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ pilot: ids[0] }) })).json();
    expect(board.top.map((r: { name: string }) => r.name)).toEqual(expect.arrayContaining(['Ranked A', 'Ranked B']));
    expect(board.you).toMatchObject({ name: 'Ranked A', position: 1, wins: 1 });
    expect(JSON.stringify(board)).not.toContain(ids[1]);
    const open = await (await fetch(`${http}/api/leaderboard`)).json();
    expect(open.you).toBeNull();
  });

  it('does not rate private matches', async () => {
    const [one, two] = await privateMatch({ map: 'city' }, { name: 'P1', aircraft: 'f22', pilot: ids[0] } as never, { name: 'P2', aircraft: 'f16', pilot: ids[1] } as never);
    expect(one.info.rules.map).toBe('city');
    await readyUp(one, two);
    expect(one.session!.world.map).toBe('city');
    await two.leave();
    await until('forfeit', () => one.info.phase === 'finished');
    expect(one.info.result!.ranked).toBeNull();
    await one.leave();
  });
});
