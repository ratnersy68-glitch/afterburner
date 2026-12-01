// @vitest-environment node
// The internet-facing limits: allowed origins, rate limits and the room cap.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { Server } from '@colyseus/core';
import { startServer } from '../server/app';
import { Guard, guardFromEnv } from '../server/guard';

describe('guard rules', () => {
  it('reads the allow list and limits from the environment', () => {
    const g = guardFromEnv({ ALLOWED_ORIGINS: 'https://a.example/, https://b.example', MAX_ROOMS: '12' });
    expect(g.origins).toEqual(['https://a.example', 'https://b.example']);
    expect(g.maxRooms).toBe(12);
    expect(guardFromEnv({}).origins).toBeNull();
    expect(new Guard(guardFromEnv({ ALLOWED_ORIGINS: 'https://MyName.github.io/' })).originAllowed('https://myname.github.io')).toBe(true);
  });

  it('counts per address in a one-minute window', () => {
    const g = new Guard({ ...guardFromEnv({}), connectionsPerAddress: 2 });
    expect([1, 2, 3].map(() => g.take('x', '1.2.3.4', 2, 1000))).toEqual([true, true, false]);
    expect(g.take('x', '5.6.7.8', 2, 1000)).toBe(true); // other addresses are separate
    expect(g.take('x', '1.2.3.4', 2, 1000 + 61_000)).toBe(true); // a minute later
    expect([g.connect('a'), g.connect('a'), g.connect('a')]).toEqual([true, true, false]);
    g.disconnect('a');
    expect(g.connect('a')).toBe(true);
  });
});

const PORT = 2900 + Math.floor(Math.random() * 90);
const HTTP = `http://127.0.0.1:${PORT}`;
const GOOD = 'https://game.example';
let server: Server;
let token = '';

beforeAll(async () => {
  server = await startServer(PORT, '127.0.0.1', {
    guard: { ...guardFromEnv({ ALLOWED_ORIGINS: GOOD }), createPerMinute: 3, maxRooms: 3 },
  });
  const r = await fetch(`${HTTP}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain', Origin: GOOD },
    body: JSON.stringify({ username: 'guardtest', password: 'long enough' }),
  });
  token = (await r.json()).token;
});
afterAll(async () => {
  await server.gracefullyShutdown(false);
});

const matchmake = (method: string, room: string, origin: string) =>
  fetch(`${HTTP}/matchmake/${method}/${room}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ name: 'T', token }),
  });

describe('internet-facing server', () => {
  it('refuses pages that are not on the allow list', async () => {
    const bad = await matchmake('joinOrCreate', 'quick', 'https://evil.example');
    expect(bad.ok).toBe(false);
    expect(await bad.text()).toMatch(/not allowed/);
    const good = await matchmake('joinOrCreate', 'quick', GOOD);
    expect(good.ok).toBe(true);
    expect(good.headers.get('access-control-allow-origin')).toBe(GOOD);
    const seat = await good.json();

    // a WebSocket from another site is turned away even with a valid seat
    const status = await new Promise<number | string>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/${seat.processId}/${seat.roomId}?sessionId=${seat.sessionId}`, { headers: { Origin: 'https://evil.example' } });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      ws.on('open', () => resolve('open'));
      ws.on('error', () => resolve('error'));
    });
    expect(status).toBe(403);
  });

  it('refuses account requests from other sites and matchmaking without a login', async () => {
    const r = await fetch(`${HTTP}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example' },
      body: JSON.stringify({ username: 'guardtest', password: 'long enough' }),
    });
    expect(r.status).toBe(403);
    const anonymous = await fetch(`${HTTP}/matchmake/joinOrCreate/quick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: GOOD },
      body: JSON.stringify({ name: 'T' }),
    });
    expect(anonymous.ok).toBe(false);
    expect(await anonymous.text()).toMatch(/log in/i);
  });

  it('tells any page whether it may play, so a misdeployed game can say why not', async () => {
    const ask = async (origin: string) => (await fetch(`${HTTP}/api/status`, { headers: { Origin: origin } })).json();
    expect(await ask(GOOD)).toMatchObject({ ok: true, allowed: true, protocol: 2, storage: 'memory' });
    expect(await ask('https://evil.example')).toMatchObject({ ok: true, allowed: false });
  });

  it('caps rooms overall and room creation per minute', async () => {
    // the quick room from the first test is open: two more reach the cap of three
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push(await matchmake('create', 'private', GOOD));
    expect(statuses[0].ok && statuses[1].ok).toBe(true);
    expect(await statuses[2].text()).toMatch(/full/);
    // a fourth creation in the same minute is refused before anything is built
    const fast = await matchmake('create', 'private', GOOD);
    expect(fast.status).toBe(429);
    expect(await fast.text()).toMatch(/Too many rooms/);
  });
});
