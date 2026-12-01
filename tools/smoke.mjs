// Checks a deployed AFTERBURNER from the outside.
//   npm run smoke -- https://your-game-site/ wss://your-match-server
// The game URL is the page players open; the server URL is what VITE_SERVER_URL was set to.
import { Client } from '@colyseus/sdk';

const [gameArg, serverArg] = process.argv.slice(2);
if (!gameArg || !serverArg) {
  console.error('usage: npm run smoke -- <game page URL> <match server wss:// URL>');
  process.exit(2);
}
const game = new URL(gameArg.endsWith('/') || gameArg.endsWith('.html') ? gameArg : `${gameArg}/`);
const server = serverArg.replace(/\/$/, '');
const http = server.replace(/^ws/, 'http');
const local = (u) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(u).hostname);

let failed = 0;
const pass = (m) => console.log(`  ok    ${m}`);
const warn = (m) => console.log(`  warn  ${m}`);
const fail = (m) => {
  failed++;
  console.log(`  FAIL  ${m}`);
};
const check = async (name, fn) => {
  try {
    await fn();
  } catch (err) {
    fail(`${name}: ${err.message}`);
  }
};
const get = async (url, init) => {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r;
};

console.log(`Game   ${game.href}\nServer ${server}\n`);

await check('game page', async () => {
  if (game.protocol !== 'https:' && !local(game.href)) fail('the game is not served over HTTPS (Google Sites and browsers will block parts of it)');
  const html = await (await get(game)).text();
  if (!html.includes('AFTERBURNER')) throw new Error('page does not look like the game');
  pass('page loads');
  const script = html.match(/<script[^>]+src="([^"]+\.js)"/)?.[1];
  if (!script) throw new Error('no script tag found (is this the built dist/ folder, not the source?)');
  const js = await (await get(new URL(script, game))).text();
  if (js.includes(server)) pass('build points at this match server');
  else fail(`the built game does not contain ${server}: rebuild with VITE_SERVER_URL=${server}`);
});

await check('models', async () => {
  const manifest = await (await get(new URL('models/manifest.json', game))).json();
  const first = manifest.aircraft?.[0];
  if (!first) throw new Error('manifest lists no aircraft');
  // manifest paths are relative to the page; a real model starts with the bytes "glTF"
  const model = await get(new URL(first.model, game));
  const bytes = new Uint8Array(await model.arrayBuffer());
  if (String.fromCharCode(...bytes.slice(0, 4)) !== 'glTF') throw new Error(`${first.model} is not a model file (got ${model.headers.get('content-type')})`);
  pass(`manifest and ${first.name} model load (${Math.round(bytes.length / 1024)} KB)`);
});

await check('match server', async () => {
  if (!server.startsWith('wss://') && !local(http)) fail('the match server must use wss:// for a game served over HTTPS');
  // a free host may need up to a minute to wake the server
  const until = Date.now() + 90_000;
  for (;;) {
    try {
      await get(`${http}/__healthcheck`);
      break;
    } catch (err) {
      if (Date.now() > until) throw err;
      process.stdout.write('  ...   waiting for the server to wake\r');
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  pass('health check answers');
  const board = await (await get(`${http}/api/leaderboard`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).json();
  pass(`leaderboard answers (${board.top.length} ranked pilots this season, ${board.season})`);
});

await check('allowed origins', async () => {
  const r = await fetch(`${http}/matchmake/joinOrCreate/quick`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://not-your-game.invalid' },
    body: JSON.stringify({ name: 'Smoke test' }),
  });
  if (r.ok) warn('the server accepts pages from any site: set ALLOWED_ORIGINS to the game site');
  else pass('pages from other sites are refused');
  const ok = await fetch(`${http}/matchmake/joinOrCreate/private`, { method: 'OPTIONS', headers: { Origin: game.origin } });
  const allowed = ok.headers.get('access-control-allow-origin');
  if (allowed === game.origin || allowed === '*') pass(`the game site (${game.origin}) is allowed`);
  else fail(`the game site ${game.origin} is not in ALLOWED_ORIGINS (server allowed: ${allowed})`);
});

await check('accounts', async () => {
  const status = await (await get(`${http}/api/status`)).json();
  if (status.storage === 'postgres') pass('accounts are kept in the database');
  else fail(`accounts are kept in ${status.storage} and would be lost on restart: set DATABASE_URL`);
  // joining without a login must be refused (this check creates no account)
  const room = await new Client(server).joinOrCreate('quick', { name: 'Smoke test' }).then(
    (r) => r,
    (err) => err,
  );
  if (room instanceof Error && /log in/i.test(room.message)) pass('playing online needs a login');
  else {
    if (!(room instanceof Error)) await room.leave();
    fail(`an anonymous join was not refused as expected (${room.message ?? 'it was accepted'})`);
  }
});

console.log(failed ? `\n${failed} problem(s) found.` : '\nAll checks passed.');
process.exit(failed ? 1 : 0);
