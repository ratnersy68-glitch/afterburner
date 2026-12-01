// Builds the Colyseus server. Used by server/index.ts and by the tests.
import { createEndpoint, createRouter, matchMaker, Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { PROTOCOL, ROOM_PRIVATE, ROOM_QUICK } from '../shared/protocol';
import { AccountError, accounts, Accounts, useAccounts } from './accounts';
import { MemoryDb, type Db } from './db';
import { Guard, guard, useGuard, type GuardOptions, DEFAULT_GUARD } from './guard';
import { MatchRoom, PrivateRoom } from './MatchRoom';
import { store, Store, useStore } from './store';

export interface ServerOptions {
  /** Accounts and ranked records. Defaults to memory (optionally saved to `dataFile`). */
  db?: Db;
  dataFile?: string | null;
  guard?: GuardOptions;
}

/**
 * The address to rate-limit by. Behind a hosting proxy the last forwarded
 * address is the one the proxy saw (earlier entries can be made up by the client).
 */
export function clientAddress(headers: Headers | undefined): string {
  const forwarded = headers?.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',').at(-1)!.trim();
  return headers?.get('x-real-ip') ?? 'direct';
}

type Ctx = { body?: unknown; request?: Request; headers?: Headers };
const HEADERS = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };

/**
 * POST with a plain-text JSON body: no CORS preflight, and tokens and passwords
 * stay out of URLs and logs. Only pages on the allow list may call these.
 */
function api(path: string, handler: (body: Record<string, unknown>, address: string) => Promise<unknown>) {
  return createEndpoint(path, { method: ['POST'] }, async (raw) => {
    const ctx = raw as Ctx;
    const headers = ctx.request?.headers ?? ctx.headers;
    const origin = headers?.get('origin') ?? null;
    if (origin !== null && !guard().originAllowed(origin)) {
      return Response.json({ error: 'This page is not allowed to use this server.' }, { status: 403, headers: HEADERS });
    }
    let body: Record<string, unknown> = {};
    try {
      const parsed = typeof ctx.body === 'string' ? JSON.parse(ctx.body || '{}') : ctx.body;
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
    } catch {
      return Response.json({ error: 'Malformed request.' }, { status: 400, headers: HEADERS });
    }
    try {
      return Response.json((await handler(body, clientAddress(headers))) ?? { ok: true }, { headers: HEADERS });
    } catch (err) {
      if (err instanceof AccountError) return Response.json({ error: err.message }, { status: err.status, headers: HEADERS });
      console.error(`${path} failed:`, (err as Error).message);
      return Response.json({ error: 'The server had a problem. Try again in a moment.' }, { status: 500, headers: HEADERS });
    }
  });
}

export async function startServer(port: number, host?: string, options: ServerOptions = {}): Promise<Server> {
  const db = options.db ?? new MemoryDb(options.dataFile ?? null);
  await db.init();
  useStore(new Store(db));
  useAccounts(new Accounts(db));
  useGuard(new Guard(options.guard ?? DEFAULT_GUARD));

  // Matchmaking answers only pages on the allow list (when there is one).
  matchMaker.controller.getCorsHeaders = (headers: Headers) => {
    const origin = headers.get('origin');
    return { 'Access-Control-Allow-Origin': origin && guard().originAllowed(origin) ? origin : 'null', Vary: 'Origin' };
  };

  const server = new Server({
    transport: new WebSocketTransport({
      maxPayload: 4 * 1024,
      // the WebSocket itself is checked too: a seat reservation from elsewhere is useless
      beforeUpgrade: (_request, context) => {
        const origin = context.headers.get('origin');
        if (origin !== null && !guard().originAllowed(origin)) return new Response('origin not allowed', { status: 403 });
      },
    }),
    greet: false,
    gracefullyShutdown: false,
  });

  server.router = createRouter({
    // open to every page, so a game on the wrong site can say why it cannot play online
    status: createEndpoint('/api/status', { method: 'GET' }, async (raw) => {
      const ctx = raw as Ctx;
      const origin = (ctx.request?.headers ?? ctx.headers)?.get('origin') ?? null;
      return Response.json(
        { ok: true, protocol: PROTOCOL, allowed: origin === null || guard().originAllowed(origin), storage: db.kind },
        { headers: HEADERS },
      );
    }),
    register: api('/api/auth/register', (b, address) => accounts().register(b.username, b.password, address, b.profile)),
    login: api('/api/auth/login', (b, address) => accounts().login(b.username, b.password, address)),
    recover: api('/api/auth/recover', (b, address) => accounts().recover(b.username, b.recoveryCode, b.password, address)),
    logout: api('/api/auth/logout', async (b) => {
      await accounts().logout(b.token);
    }),
    me: api('/api/account', async (b) => ({ account: accounts().view(await accounts().require(b.token)) })),
    save: api('/api/account/save', async (b) => {
      await accounts().saveProfile(b.token, b.profile);
    }),
    remove: api('/api/account/delete', async (b) => {
      store().forget(await accounts().remove(b.token, b.password));
    }),
    leaderboard: api('/api/leaderboard', async (b) => {
      const me = await accounts().session(b.token);
      return store().leaderboard(50, me?.id ?? null);
    }),
  });
  server.define(ROOM_QUICK, MatchRoom);
  server.define(ROOM_PRIVATE, PrivateRoom);
  await server.listen(port, host);
  return server;
}
