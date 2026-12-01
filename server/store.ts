// Ranked records, kept in one JSON file. Pilots are guests identified by a random
// id their browser made; the id is never sent back to anyone else.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { rankFor, seasonOf, START_RATING, type RankName } from '../shared/progression';

export interface PilotRecord {
  name: string;
  rating: number;
  matches: number;
  wins: number;
  losses: number;
  draws: number;
  kills: number;
  deaths: number;
  season: string;
  updated: number;
}

export interface Standing {
  name: string;
  rating: number;
  rank: RankName;
  matches: number;
  wins: number;
  losses: number;
  kills: number;
}

export interface Leaderboard {
  season: string;
  top: (Standing & { position: number })[];
  you: (Standing & { position: number | null }) | null;
}

export const isPilotId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

export class Store {
  private records = new Map<string, PilotRecord>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private sorted: { at: number; list: [string, PilotRecord][] } | null = null;

  /** `file` null keeps everything in memory (tests). */
  constructor(private file: string | null) {
    if (!file) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, PilotRecord>;
      for (const [id, r] of Object.entries(raw)) if (isPilotId(id)) this.records.set(id, r);
    } catch {
      /* no file yet */
    }
  }

  /** A pilot's record for the current season (new seasons start halfway home). */
  get(pilot: string, name = 'Pilot'): PilotRecord {
    const season = seasonOf();
    let r = this.records.get(pilot);
    if (!r) {
      r = { name, rating: START_RATING, matches: 0, wins: 0, losses: 0, draws: 0, kills: 0, deaths: 0, season, updated: Date.now() };
      this.records.set(pilot, r);
    } else if (r.season !== season) {
      Object.assign(r, { rating: Math.round((r.rating + START_RATING) / 2), matches: 0, wins: 0, losses: 0, draws: 0, kills: 0, deaths: 0, season });
    }
    return r;
  }

  touch(): void {
    this.sorted = null;
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.write();
    }, 2000);
  }

  write(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.records)));
    renameSync(tmp, this.file); // never leave a half-written file behind
  }

  private standing(r: PilotRecord): Standing {
    return { name: r.name, rating: r.rating, rank: rankFor(r.rating, r.matches), matches: r.matches, wins: r.wins, losses: r.losses, kills: r.kills };
  }

  leaderboard(limit: number, pilot?: string): Leaderboard {
    const season = seasonOf();
    // sorting every request would let a busy page do a lot of work: keep it a few seconds
    if (!this.sorted || Date.now() - this.sorted.at > 5000) {
      const list = [...this.records.entries()]
        .filter(([, r]) => r.season === season && r.matches > 0)
        .sort(([, a], [, b]) => b.rating - a.rating || b.wins - a.wins || a.updated - b.updated);
      this.sorted = { at: Date.now(), list };
    }
    const ranked = this.sorted.list;
    const top = ranked.slice(0, limit).map(([, r], i) => ({ ...this.standing(r), position: i + 1 }));
    let you: Leaderboard['you'] = null;
    if (pilot && isPilotId(pilot) && this.records.has(pilot)) {
      const at = ranked.findIndex(([id]) => id === pilot);
      you = { ...this.standing(this.get(pilot)), position: at < 0 ? null : at + 1 };
    }
    return { season, top, you };
  }
}

let current: Store = new Store(null);

export function useStore(store: Store): void {
  current = store;
}

export function store(): Store {
  return current;
}
