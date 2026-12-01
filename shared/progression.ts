// Pilot levels, ranked tiers, rating maths and achievements. Pure functions so
// the client, the server and the tests agree.

export const MAX_LEVEL = 40;

/** XP needed to go from `level` to the next one. */
export function xpForNext(level: number): number {
  return 400 + 100 * level;
}

export function levelFor(xp: number): { level: number; into: number; need: number } {
  let level = 1;
  let left = Math.max(0, Math.floor(xp));
  while (level < MAX_LEVEL && left >= xpForNext(level)) {
    left -= xpForNext(level);
    level++;
  }
  return { level, into: left, need: level >= MAX_LEVEL ? 0 : xpForNext(level) };
}

// ---- ranked ---------------------------------------------------------------

export const START_RATING = 1000;
export const PLACEMENT_MATCHES = 5;

export const RANKS = [
  { name: 'Cadet', min: -Infinity },
  { name: 'Bronze', min: 0 },
  { name: 'Silver', min: 1050 },
  { name: 'Gold', min: 1150 },
  { name: 'Platinum', min: 1250 },
  { name: 'Diamond', min: 1350 },
  { name: 'Ace', min: 1450 },
  { name: 'Sky Legend', min: 1600 },
] as const;

export type RankName = (typeof RANKS)[number]['name'];

/** Everyone is a Cadet until their placement matches are done. */
export function rankFor(rating: number, matches: number): RankName {
  if (matches < PLACEMENT_MATCHES) return 'Cadet';
  let name: RankName = 'Bronze';
  for (const r of RANKS) if (r.min !== -Infinity && rating >= r.min) name = r.name;
  return name;
}

/** Elo with a larger step during placement. Returns the new ratings. */
export function rate(a: { rating: number; matches: number }, b: { rating: number; matches: number }, scoreA: 0 | 0.5 | 1): [number, number] {
  const expected = 1 / (1 + 10 ** ((b.rating - a.rating) / 400));
  const k = (m: number) => (m < PLACEMENT_MATCHES ? 48 : 28);
  const da = Math.round(k(a.matches) * (scoreA - expected));
  const db = Math.round(k(b.matches) * (1 - scoreA - (1 - expected)));
  return [a.rating + da, b.rating + db];
}

/** Seasons run by calendar quarter: "2026-Q4". */
export function seasonOf(date = new Date()): string {
  return `${date.getUTCFullYear()}-Q${Math.floor(date.getUTCMonth() / 3) + 1}`;
}

export function seasonLabel(season: string): string {
  const [year, q] = season.split('-Q');
  const months = ['January–March', 'April–June', 'July–September', 'October–December'][Number(q) - 1] ?? '';
  return `Season ${year}.${q} · ${months}`;
}

// ---- match XP --------------------------------------------------------------

export interface MatchOutcome {
  won: boolean;
  draw: boolean;
  forfeit: boolean; // the opponent left
  kills: number;
  deaths: number;
  damage: number;
}

/** XP for one finished online match, itemised for the results screen. */
export function matchXp(o: MatchOutcome): { label: string; xp: number }[] {
  const items: { label: string; xp: number }[] = [{ label: 'Match completed', xp: 100 }];
  if (o.won) items.push({ label: o.forfeit ? 'Win by forfeit' : 'Victory', xp: o.forfeit ? 75 : 150 });
  else if (o.draw) items.push({ label: 'Draw', xp: 60 });
  if (o.kills) items.push({ label: `${o.kills} elimination${o.kills > 1 ? 's' : ''}`, xp: o.kills * 50 });
  const damage = Math.min(100, Math.round(o.damage / 4));
  if (damage) items.push({ label: 'Damage dealt', xp: damage });
  if (o.won && o.deaths === 0 && !o.forfeit) items.push({ label: 'Flawless', xp: 75 });
  return items;
}

/** XP for shooting down an AI bandit offline. */
export const BOT_KILL_XP = { rookie: 20, veteran: 35, ace: 55 } as const;

// ---- achievements -----------------------------------------------------------

export interface Achievement {
  name: string;
  text: string;
  xp: number;
}

export const ACHIEVEMENTS: Record<string, Achievement> = {
  first: { name: 'First Blood', text: 'Shoot down your first aircraft.', xp: 100 },
  gun: { name: 'Gunslinger', text: '25 eliminations with the cannon.', xp: 300 },
  missile: { name: 'Fox Two', text: '25 eliminations with missiles.', xp: 300 },
  decoy: { name: 'Smoke and Mirrors', text: 'Defeat 10 missiles with flares.', xp: 250 },
  streak: { name: 'Ace in a Day', text: 'Five eliminations without being shot down.', xp: 300 },
  acehunter: { name: 'Ace Hunter', text: 'Shoot down an Ace-level bandit.', xp: 200 },
  win: { name: 'First Victory', text: 'Win an online match.', xp: 200 },
  untouchable: { name: 'Untouchable', text: 'Win an online match without losing an aircraft.', xp: 300 },
  sudden: { name: 'Last Pilot Flying', text: 'Win a sudden-death match.', xp: 200 },
  veteran: { name: 'Veteran', text: 'Finish 10 online matches.', xp: 300 },
  world: { name: 'Globetrotter', text: 'Fly on all four maps.', xp: 200 },
  storm: { name: 'Storm Chaser', text: 'Score an elimination in Pacific Storm.', xp: 150 },
  night: { name: 'Night Owl', text: 'Score an elimination in Midnight City.', xp: 150 },
  canyon: { name: 'Canyon Runner', text: "Fly 15 seconds within 150 m of the ground in Deadman's Canyon.", xp: 200 },
};
