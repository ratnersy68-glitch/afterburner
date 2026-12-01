import { fileURLToPath } from 'node:url';
import { applySimulatedLatency } from '@colyseus/core';
import pg from 'pg';
import { startServer } from './app';
import { MemoryDb, PgDb, type Db } from './db';
import { guard, guardFromEnv } from './guard';

const port = Number(process.env.PORT) || 2567;
// Local only unless HOST says otherwise (use HOST=0.0.0.0 to accept other computers).
const host = process.env.HOST || '127.0.0.1';

// Accounts and rankings: a Postgres database when DATABASE_URL is set (needed on
// hosts that wipe their files on restart), otherwise a JSON file for development.
const dataFile = process.env.DATA_FILE || fileURLToPath(new URL('../data/accounts.json', import.meta.url));
let db: Db;
if (process.env.REQUIRE_DATABASE && !process.env.DATABASE_URL) {
  // without it, accounts would live only until the next restart: refuse instead
  console.error('DATABASE_URL is not set. Accounts need a database here; see DEPLOY.md.');
  process.exit(1);
}
if (process.env.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5, idleTimeoutMillis: 30_000 });
  pool.on('error', (err) => console.error('database connection problem:', err.message));
  db = new PgDb(pool);
} else {
  db = new MemoryDb(dataFile);
}

const server = await startServer(port, host, { db, guard: guardFromEnv(process.env) }).catch((err: Error) => {
  console.error(`Could not start: ${err.message}`);
  if (process.env.DATABASE_URL) console.error('Check DATABASE_URL: it should be the full postgresql://… connection string from Neon.');
  process.exit(1);
});

// Development aid: SIM_LATENCY=150 adds that much round-trip delay.
const latency = Number(process.env.SIM_LATENCY);
if (latency > 0) applySimulatedLatency(server.transport, latency);

const origins = guard().options.origins;
console.log(`AFTERBURNER match server on ws://${host}:${port}`);
console.log(origins ? `Accepting pages from: ${origins.join(', ')}` : 'Accepting pages from any site (set ALLOWED_ORIGINS before going public)');
console.log(db.kind === 'postgres' ? 'Accounts: Postgres database (DATABASE_URL)' : `Accounts: ${dataFile} (set DATABASE_URL for a host that loses its files)`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void server
      .gracefullyShutdown(false)
      .then(() => db.close())
      .finally(() => process.exit(0));
  });
}
