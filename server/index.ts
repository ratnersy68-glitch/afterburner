import { fileURLToPath } from 'node:url';
import { applySimulatedLatency } from '@colyseus/core';
import { startServer } from './app';
import { store } from './store';
import { guard, guardFromEnv } from './guard';

const port = Number(process.env.PORT) || 2567;
// Local only unless HOST says otherwise (use HOST=0.0.0.0 to accept other computers).
const host = process.env.HOST || '127.0.0.1';

// ranked records: DATA_FILE, or data/pilots.json in the project folder
const dataFile = process.env.DATA_FILE || fileURLToPath(new URL('../data/pilots.json', import.meta.url));
const server = await startServer(port, host, { dataFile, guard: guardFromEnv(process.env) });

// Development aid: SIM_LATENCY=150 adds that much round-trip delay.
const latency = Number(process.env.SIM_LATENCY);
if (latency > 0) applySimulatedLatency(server.transport, latency);

const origins = guard().options.origins;
console.log(`AFTERBURNER match server on ws://${host}:${port}`);
console.log(origins ? `Accepting pages from: ${origins.join(', ')}` : 'Accepting pages from any site (set ALLOWED_ORIGINS before going public)');
console.log(`Ranked records: ${dataFile}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    store().write();
    void server.gracefullyShutdown(false).finally(() => process.exit(0));
  });
}
