// The pilot's career: XP, level, unlocks and achievements. It belongs to the
// logged-in account and is saved to the server; a copy stays in this browser so
// nothing is lost if a save fails. Builds without a match server keep a local
// guest profile instead.
import type { Difficulty } from '../shared/ai';
import { BANNERS, DECALS, PAINTS, TITLES, TRAILS } from '../shared/cosmetics';
import { freshProfile, sanitizeProfile, type ProfileData, type Stats } from '../shared/profileData';
import { ACHIEVEMENTS, BOT_KILL_XP, levelFor, matchXp, type MatchOutcome } from '../shared/progression';
import { MAP_IDS, type MapId } from '../shared/terrain';

export type { Stats };

const GUEST_KEY = 'afterburner.profile.v1';
const cacheKey = (id: string) => `afterburner.profile.${id}`;
const rankedKey = (id: string) => `afterburner.ranked.${id}`;
/** Background saves at most this often; match results and leaving the page save at once. */
const SYNC_EVERY = 10_000;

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

function read(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage blocked: the server copy still counts */
  }
}

export class Profile {
  private data: ProfileData = freshProfile();
  private owner: { id: string; username: string } | null = null;
  private rankedView: RankedView | null = null;
  private streak = 0;
  private unsynced = false;
  private lastSync = 0;
  private syncing = false;
  /** Shown as toasts during play. */
  onNotice: (n: Notice) => void = () => {};
  /** Sends the profile to the account on the server (set by the menu). */
  sink: ((data: ProfileData, urgent: boolean) => Promise<void>) | null = null;

  /** Load the career of the account that just logged in. */
  adopt(account: { id: string; username: string; profile: unknown }): void {
    const server = sanitizeProfile(account.profile);
    const local = read(cacheKey(account.id));
    const mine = local ? sanitizeProfile(local) : null;
    this.owner = { id: account.id, username: account.username };
    // a newer copy here means a save never reached the server: send it again
    this.data = mine && mine.updated > server.updated ? mine : server;
    this.unsynced = this.data !== server;
    this.rankedView = (read(rankedKey(account.id)) as RankedView | null) ?? null;
    this.streak = 0;
    write(cacheKey(account.id), this.data);
  }

  /** Builds without a server: a guest career in this browser only. */
  adoptGuest(): void {
    this.owner = null;
    this.data = sanitizeProfile(read(GUEST_KEY));
    this.rankedView = null;
  }

  /** Progress a guest made before creating an account, to carry into it (once). */
  guestProgress(): ProfileData | null {
    const guest = read(GUEST_KEY);
    if (!guest) return null;
    const data = sanitizeProfile(guest);
    return data.xp > 0 || Object.keys(data.achievements).length ? data : null;
  }

  forgetGuest(): void {
    write(GUEST_KEY, null);
  }

  /** After logging out: nothing of the previous pilot stays in memory. */
  reset(): void {
    this.owner = null;
    this.data = freshProfile();
    this.rankedView = null;
    this.unsynced = false;
  }

  get username(): string | null {
    return this.owner?.username ?? null;
  }

  /** The account id (ranked records belong to it), or '' for a guest. */
  get pilot(): string {
    return this.owner?.id ?? '';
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

  get cosmetics(): Readonly<ProfileData['cosmetics']> {
    return this.data.cosmetics;
  }

  get ranked(): RankedView | null {
    return this.rankedView;
  }

  setRanked(r: RankedView | null): void {
    this.rankedView = r;
    if (this.owner) write(rankedKey(this.owner.id), r);
  }

  get achievements(): Readonly<Record<string, number>> {
    return this.data.achievements;
  }

  /** Something changed: keep it here at once, send it to the server soon. */
  save(urgent = false): void {
    this.data.updated = Date.now();
    if (this.owner) write(cacheKey(this.owner.id), this.data);
    else write(GUEST_KEY, this.data);
    this.unsynced = !!this.owner;
    if (urgent) void this.sync(true);
  }

  private dirty = false;

  /** Called about once a second while playing. */
  flush(): void {
    if (this.dirty) {
      this.dirty = false;
      this.save();
    }
    if (this.unsynced && Date.now() - this.lastSync > SYNC_EVERY) void this.sync(false);
  }

  /** Send now (match over, leaving the page, logging out). */
  async sync(urgent = true): Promise<void> {
    if (!this.owner || !this.sink || !this.unsynced || this.syncing) return;
    this.syncing = true;
    this.lastSync = Date.now();
    const sent = this.data.updated;
    try {
      await this.sink(structuredClone(this.data), urgent);
      if (this.data.updated === sent) this.unsynced = false;
    } catch {
      /* stays unsynced; the next flush tries again */
    } finally {
      this.syncing = false;
    }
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
    this.save(true); // a finished match is saved to the account straight away
    return { items, notices };
  }
}
