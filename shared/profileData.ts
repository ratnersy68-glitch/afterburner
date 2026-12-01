// A pilot's saved career, as stored with their account. The game computes it;
// the server only stores it after cleaning it with sanitizeProfile. Everything in
// it is cosmetic: ratings live separately on the server.
import { sanitizeCosmetics, type Cosmetics } from './cosmetics';
import { ACHIEVEMENTS } from './progression';
import { MAP_IDS, type MapId } from './terrain';

export interface Stats {
  kills: number;
  deaths: number;
  gunKills: number;
  missileKills: number;
  decoys: number;
  matches: number;
  wins: number;
  bestStreak: number;
}

export interface ProfileData {
  xp: number;
  cosmetics: Omit<Cosmetics, 'paint'>;
  stats: Stats;
  maps: MapId[];
  achievements: Record<string, number>; // id -> when (ms)
  canyonSeconds: number;
  updated: number; // ms, for choosing between a local copy and the server's
}

export const STAT_KEYS: (keyof Stats)[] = ['kills', 'deaths', 'gunKills', 'missileKills', 'decoys', 'matches', 'wins', 'bestStreak'];

export function freshProfile(): ProfileData {
  return {
    xp: 0,
    cosmetics: { decal: 'none', trail: 'white', title: 'none', banner: 'navy' },
    stats: { kills: 0, deaths: 0, gunKills: 0, missileKills: 0, decoys: 0, matches: 0, wins: 0, bestStreak: 0 },
    maps: [],
    achievements: {},
    canyonSeconds: 0,
    updated: 0,
  };
}

const count = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0);

/** Keep only known fields with sane values, whatever arrives. */
export function sanitizeProfile(raw: unknown): ProfileData {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<ProfileData>;
  const base = freshProfile();
  const { paint: _, ...cosmetics } = sanitizeCosmetics({ ...base.cosmetics, ...(r.cosmetics ?? {}) });
  const stats = { ...base.stats };
  for (const k of STAT_KEYS) stats[k] = count((r.stats as Record<string, unknown> | undefined)?.[k], 10_000_000);
  const achievements: Record<string, number> = {};
  for (const [id, when] of Object.entries(r.achievements ?? {})) {
    if (Object.hasOwn(ACHIEVEMENTS, id)) achievements[id] = count(when, 8.64e15) || 1;
  }
  return {
    xp: count(r.xp, 100_000_000),
    cosmetics,
    stats,
    maps: Array.isArray(r.maps) ? MAP_IDS.filter((m) => (r.maps as unknown[]).includes(m)) : [],
    achievements,
    canyonSeconds: Math.min(1e6, Math.max(0, Number(r.canyonSeconds) || 0)),
    updated: count(r.updated, 8.64e15),
  };
}
