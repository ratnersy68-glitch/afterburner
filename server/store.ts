// Ranked records, keyed by account. Records of pilots in a match are loaded when
// they take a seat, so the result can be rated at once; writes go out afterwards.
import { rankFor, seasonOf, START_RATING, type RankName } from '../shared/progression';
import { MemoryDb, type Db, type RankedRow } from './db';

export type PilotRecord = RankedRow;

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

const fresh = (name: string, season: string): PilotRecord => ({
  name, rating: START_RATING, matches: 0, wins: 0, losses: 0, draws: 0, kills: 0, deaths: 0, season, updated: Date.now(),
});

export class Store {
  private cache = new Map<string, PilotRecord>();
  private top: { at: number; season: string; list: (PilotRecord & { id: string })[] } | null = null;

  constructor(readonly db: Db) {}

  /** Fetch (or start) a pilot's record for this season and keep it at hand. */
  async load(accountId: string, name: string): Promise<PilotRecord> {
    const season = seasonOf();
    let r = this.cache.get(accountId) ?? (await this.db.getRanked(accountId)) ?? fresh(name, season);
    if (r.season !== season) {
      // a new season starts halfway home
      r = { ...fresh(name, season), rating: Math.round((r.rating + START_RATING) / 2) };
    }
    this.cache.set(accountId, r);
    return r;
  }

  /** A record loaded earlier, ready to be rated synchronously. */
  cached(accountId: string): PilotRecord | undefined {
    return this.cache.get(accountId);
  }

  save(accountId: string): void {
    const r = this.cache.get(accountId);
    if (!r) return;
    this.top = null;
    this.db.putRanked(accountId, r).catch((err) => console.error('could not save a ranked record:', err.message));
  }

  forget(accountId: string): void {
    this.cache.delete(accountId);
    this.top = null;
  }

  private standing(r: PilotRecord): Standing {
    return { name: r.name, rating: r.rating, rank: rankFor(r.rating, r.matches), matches: r.matches, wins: r.wins, losses: r.losses, kills: r.kills };
  }

  async leaderboard(limit: number, accountId?: string | null): Promise<Leaderboard> {
    const season = seasonOf();
    // a few seconds of caching keeps a busy menu from querying on every visit
    if (!this.top || this.top.season !== season || Date.now() - this.top.at > 5000) {
      this.top = { at: Date.now(), season, list: await this.db.topRanked(season, limit) };
    }
    const top = this.top.list.map((r, i) => ({ ...this.standing(r), position: i + 1 }));
    let you: Leaderboard['you'] = null;
    if (accountId) {
      const mine = await this.db.getRanked(accountId);
      if (mine && mine.season === season) you = { ...this.standing(mine), position: await this.db.rankPosition(accountId, season) };
    }
    return { season, top, you };
  }
}

let current = new Store(new MemoryDb());

export function useStore(store: Store): void {
  current = store;
}

export function store(): Store {
  return current;
}
