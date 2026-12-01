// Builds the Colyseus server. Used by server/index.ts and by the tests.
import { createEndpoint, createRouter, matchMaker, Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { PROTOCOL, ROOM_PRIVATE, ROOM_QUICK } from '../shared/protocol';
import { Guard, guard, useGuard, type GuardOptions, DEFAULT_GUARD } from './guard';
import { MatchRoom, PrivateRoom } from './MatchRoom';
import { store, Store, useStore } from './store';

export interface ServerOptions {
  /** Ranked records; null keeps them in memory only. */
  dataFile?: string | null;
  guard?: GuardOptions;
}

export async function startServer(port: number, host?: string, options: ServerOptions = {}): Promise<Server> {
  useStore(new Store(options.dataFile ?? null));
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
  // read-only and public: the browser game may be hosted on another origin
  server.router = createRouter({
    // open to every page, so a game on the wrong site can say why it cannot play online
    status: createEndpoint('/api/status', { method: 'GET' }, async (ctx) => {
      const c = ctx as { request?: Request; headers?: Headers };
      const origin = c.request?.headers.get('origin') ?? c.headers?.get('origin') ?? null;
      return Response.json(
        { ok: true, protocol: PROTOCOL, allowed: origin === null || guard().originAllowed(origin) },
        { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } },
      );
    }),
    // POST with a plain-text body (no CORS preflight) so the pilot id stays out of URLs and logs
    leaderboard: createEndpoint('/api/leaderboard', { method: ['GET', 'POST'] }, async (ctx) => {
      let pilot: string | undefined;
      const body = (ctx as { body?: unknown }).body;
      try {
        const parsed = typeof body === 'string' ? JSON.parse(body) : body;
        if (typeof parsed?.pilot === 'string') pilot = parsed.pilot;
      } catch {
        /* no pilot: just the table */
      }
      return Response.json(store().leaderboard(50, pilot), {
        headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' },
      });
    }),
  });
  server.define(ROOM_QUICK, MatchRoom);
  server.define(ROOM_PRIVATE, PrivateRoom);
  await server.listen(port, host);
  return server;
}
