// The pilot's career on this browser: XP, level, unlocks, achievements and the
// guest id that ties online results to the leaderboard. No account needed.
import type { Difficulty } from '../shared/ai';
import { BANNERS, DECALS, PAINTS, TITLES, TRAILS, type Cosmetics } from '../shared/cosmetics';
import { ACHIEVEMENTS, BOT_KILL_XP, levelFor, matchXp, type MatchOutcome } from '../shared/progression';
import { MAP_IDS, type MapId } from '../shared/terrain';

const KEY = 'afterburner.profile.v1';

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

interface Saved {
  pilot: string;
  xp: number;
  cosmetics: Omit<Cosmetics, 'paint'>;
  stats: Stats;
  maps: MapId[];
  achievements: Record<string, number>; // id -> when
  canyonSeconds: number;
  ranked: RankedView | null; // last rating seen from the server
}

export interface RankedView {
  rating: number;
  rank: string;
  matches: number;
}

export interface Notice {
  kind: 'xp' | 'level' | 'unlock' | 'achievement';
  text: string;
}

type Table = 'paint' | 'decal' | 'trail' | 'title' | 'banner';

const TABLES: Record<Table, Record<string, { label: string; level?: number; achievement?: string }>> = {
  paint: PAINTS, decal: DECALS, trail: TRAILS, title: TITLES, banner: BANNERS,
};

function newPilotId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function fresh(): Saved {
  return {
    pilot: newPilotId(),
    xp: 0,
    cosmetics: { decal: 'none', trail: 'white', title: 'none', banner: 'navy' },
    stats: { kills: 0, deaths: 0, gunKills: 0, missileKills: 0, decoys: 0, matches: 0, wins: 0, bestStreak: 0 },
    maps: [],
    achievements: {},
    canyonSeconds: 0,
    ranked: null,
  };
}

export class Profile {
  private data: Saved;
  private streak = 0;
  private dirty = false;
  /** Shown as toasts during play. */
  onNotice: (n: Notice) => void = () => {};

  constructor() {
    let saved: Partial<Saved> = {};
    try {
      saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    } catch {
      /* storage blocked: a fresh profile for this visit */
    }
    const base = fresh();
    this.data = {
      ...base,
      ...saved,
      cosmetics: { ...base.cosmetics, ...saved.cosmetics },
      stats: { ...base.stats, ...saved.stats },
      achievements: { ...saved.achievements },
      maps: Array.isArray(saved.maps) ? saved.maps.filter((m) => MAP_IDS.includes(m)) : [],
    };
    if (!/^[0-9a-f]{32}$/.test(this.data.pilot)) this.data.pilot = base.pilot;
    this.save();
  }

  get pilot(): string {
    return this.data.pilot;
  }

  get xp(): number {
    return this.data.xp;
  }

  get level() {
    return levelFor(this.data.xp);
  }

  get stats(): Readonly<Stats> {
    return this.data.stats;
  }

  get cosmetics(): Readonly<Saved['cosmetics']> {
    return this.data.cosmetics;
  }

  get ranked(): RankedView | null {
    return this.data.ranked;
  }

  setRanked(r: RankedView | null): void {
    this.data.ranked = r;
    this.save();
  }

  get achievements(): Readonly<Record<string, number>> {
    return this.data.achievements;
  }

  save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.data));
    } catch {
      /* this visit only */
    }
    this.dirty = false;
  }

  /** Save at most once a second while flying. */
  flush(): void {
    if (this.dirty) this.save();
  }

  /** Whether an item is unlocked, and if not, what it takes. */
  unlocked(table: Table, key: string): { ok: boolean; need: string } {
    const item = TABLES[table][key];
    if (!item) return { ok: false, need: '' };
    if (item.achievement) {
      const ok = !!this.data.achievements[item.achievement];
      return { ok, need: ok ? '' : `Achievement: ${ACHIEVEMENTS[item.achievement].name}` };
    }
    const ok = this.level.level >= (item.level ?? 1);
    return { ok, need: ok ? '' : `Level ${item.level}` };
  }

  setCosmetic(table: Exclude<Table, 'paint'>, key: string): boolean {
    if (!this.unlocked(table, key).ok) return false;
    this.data.cosmetics[table] = key;
    this.save();
    return true;
  }

  /** Add XP and report level-ups and anything they unlock. */
  addXp(amount: number, reason?: string): Notice[] {
    if (amount <= 0) return [];
    const before = this.level.level;
    this.data.xp += amount;
    this.dirty = true;
    const notices: Notice[] = reason ? [{ kind: 'xp', text: `+${amount} XP  ${reason}` }] : [];
    const after = this.level.level;
    if (after > before) {
      notices.push({ kind: 'level', text: `Level ${after}` });
      for (const table of Object.keys(TABLES) as Table[]) {
        for (const item of Object.values(TABLES[table])) {
          if (item.level && item.level > before && item.level <= after) notices.push({ kind: 'unlock', text: `Unlocked: ${item.label}` });
        }
      }
      this.save();
    }
    return notices;
  }

  private achieve(id: string): Notice[] {
    if (this.data.achievements[id]) return [];
    this.data.achievements[id] = Date.now();
    const a = ACHIEVEMENTS[id];
    const notices: Notice[] = [{ kind: 'achievement', text: `Achievement: ${a.name}` }];
    for (const t of Object.values(TITLES)) if (t.achievement === id) notices.push({ kind: 'unlock', text: `Unlocked title: ${t.label}` });
    notices.push(...this.addXp(a.xp));
    this.save();
    return notices;
  }

  private emit(notices: Notice[]): Notice[] {
    for (const n of notices) this.onNotice(n);
    return notices;
  }

  // ---- events from play ---------------------------------------------------

  flewMap(map: MapId): void {
    if (!this.data.maps.includes(map)) {
      this.data.maps.push(map);
      this.save();
    }
    if (MAP_IDS.every((m) => this.data.maps.includes(m))) this.emit(this.achieve('world'));
  }

  /** You shot someone down. Offline kills pay XP at once; online ones at the end. */
  scored(weapon: 'cannon' | 'missile' | 'collision' | 'ground', map: MapId, bot: Difficulty | null): void {
    const s = this.data.stats;
    s.kills++;
    if (weapon === 'cannon') s.gunKills++;
    if (weapon === 'missile') s.missileKills++;
    this.streak++;
    s.bestStreak = Math.max(s.bestStreak, this.streak);
    this.dirty = true;
    const notices: Notice[] = [];
    if (bot) notices.push(...this.addXp(BOT_KILL_XP[bot], 'bandit down'));
    notices.push(...this.achieve('first'));
    if (s.gunKills >= 25) notices.push(...this.achieve('gun'));
    if (s.missileKills >= 25) notices.push(...this.achieve('missile'));
    if (this.streak >= 5) notices.push(...this.achieve('streak'));
    if (bot === 'ace') notices.push(...this.achieve('acehunter'));
    if (map === 'storm') notices.push(...this.achieve('storm'));
    if (map === 'city') notices.push(...this.achieve('night'));
    this.emit(notices);
  }

  shotDown(): void {
    this.data.stats.deaths++;
    this.streak = 0;
    this.dirty = true;
  }

  decoyed(): void {
    this.data.stats.decoys++;
    this.dirty = true;
    if (this.data.stats.decoys >= 10) this.emit(this.achieve('decoy'));
  }

  /** Seconds spent low in the canyon (call each frame while it holds). */
  lowInCanyon(dt: number): void {
    if (this.data.achievements.canyon) return;
    this.data.canyonSeconds += dt;
    this.dirty = true;
    if (this.data.canyonSeconds >= 15) this.emit(this.achieve('canyon'));
  }

  /** A sortie or match starts: streaks do not carry over. */
  resetStreak(): void {
    this.streak = 0;
  }

  /** Award a finished online match. Returns the itemised XP and every notice. */
  finishedMatch(o: MatchOutcome, sudden: boolean): { items: { label: string; xp: number }[]; notices: Notice[] } {
    const s = this.data.stats;
    s.matches++;
    if (o.won) s.wins++;
    const items = matchXp(o);
    const notices = this.addXp(items.reduce((n, i) => n + i.xp, 0));
    if (o.won) notices.push(...this.achieve('win'));
    if (o.won && o.deaths === 0 && !o.forfeit) notices.push(...this.achieve('untouchable'));
    if (o.won && sudden && !o.forfeit) notices.push(...this.achieve('sudden'));
    if (s.matches >= 10) notices.push(...this.achieve('veteran'));
    this.save();
    return { items, notices };
  }
}
