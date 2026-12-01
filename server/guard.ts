// Limits for a match server on the open internet: which sites may use it, and
// how fast one address may open rooms. School networks put a whole class behind
// one address, so the per-address limits are generous; they exist to stop a
// script, not a classroom.

export interface GuardOptions {
  /** Pages allowed to connect, e.g. ["https://you.github.io"]. Null allows any. */
  origins: string[] | null;
  maxRooms: number;
  matchmakePerMinute: number; // joins, quick matches and room creations
  createPerMinute: number; // private rooms only
  connectionsPerAddress: number;
}

export const DEFAULT_GUARD: GuardOptions = {
  origins: null,
  maxRooms: 400,
  matchmakePerMinute: 120,
  createPerMinute: 40,
  connectionsPerAddress: 80,
};

/** ALLOWED_ORIGINS=https://a.example,https://b.example (no trailing slash). */
export function guardFromEnv(env: Record<string, string | undefined>): GuardOptions {
  const list = (env.ALLOWED_ORIGINS ?? '').split(',').map(normalOrigin).filter(Boolean);
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    ...DEFAULT_GUARD,
    origins: list.length ? list : null,
    maxRooms: num(env.MAX_ROOMS, DEFAULT_GUARD.maxRooms),
  };
}

/** Browsers send scheme and host in lower case, without a trailing slash. */
const normalOrigin = (o: string) => o.trim().replace(/\/+$/, '').toLowerCase();

export class Guard {
  rooms = 0;
  private hits = new Map<string, number[]>();
  private open = new Map<string, number>();

  constructor(readonly options: GuardOptions = DEFAULT_GUARD) {
    // forget old counters now and then so the maps cannot grow without bound
    setInterval(() => this.sweep(), 60_000).unref?.();
  }

  originAllowed(origin: string | null | undefined): boolean {
    const allowed = this.options.origins;
    if (!allowed) return true;
    return !!origin && allowed.map(normalOrigin).includes(normalOrigin(origin));
  }

  /** Sliding one-minute window per address and kind. */
  take(kind: string, address: string | undefined, perMinute: number, now = Date.now()): boolean {
    const key = `${kind}:${address ?? '?'}`;
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= perMinute) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  connect(address: string | undefined): boolean {
    const key = address ?? '?';
    const n = this.open.get(key) ?? 0;
    if (n >= this.options.connectionsPerAddress) return false;
    this.open.set(key, n + 1);
    return true;
  }

  disconnect(address: string | undefined): void {
    const key = address ?? '?';
    const n = (this.open.get(key) ?? 1) - 1;
    if (n > 0) this.open.set(key, n);
    else this.open.delete(key);
  }

  private sweep(now = Date.now()): void {
    for (const [key, times] of this.hits) if (!times.some((t) => now - t < 60_000)) this.hits.delete(key);
  }
}

let current = new Guard();

export function useGuard(g: Guard): void {
  current = g;
}

export function guard(): Guard {
  return current;
}
