import { describe, expect, it } from 'vitest';
import { sanitizeCosmetics } from '../shared/cosmetics';
import { levelFor, matchXp, rankFor, rate, seasonOf, xpForNext } from '../shared/progression';
import { Profile } from '../src/profile';

describe('progression rules', () => {
  it('levels follow the XP curve', () => {
    expect(levelFor(0)).toEqual({ level: 1, into: 0, need: xpForNext(1) });
    expect(levelFor(xpForNext(1)).level).toBe(2);
    expect(levelFor(xpForNext(1) + xpForNext(2) - 1).level).toBe(2);
    expect(levelFor(1e9).need).toBe(0);
  });

  it('ratings are zero-sum between equals and placement shows Cadet', () => {
    const [a, b] = rate({ rating: 1000, matches: 10 }, { rating: 1000, matches: 10 }, 1);
    expect(a - 1000).toBe(1000 - b);
    expect(a).toBeGreaterThan(1000);
    // beating a much stronger pilot pays more than beating an equal
    const [upset] = rate({ rating: 1000, matches: 10 }, { rating: 1400, matches: 10 }, 1);
    expect(upset - 1000).toBeGreaterThan(a - 1000);
    expect(rankFor(1500, 2)).toBe('Cadet');
    expect(rankFor(1000, 5)).toBe('Bronze');
    expect(rankFor(1460, 30)).toBe('Ace');
    expect(rankFor(1700, 30)).toBe('Sky Legend');
    expect(seasonOf(new Date('2026-12-01T00:00:00Z'))).toBe('2026-Q4');
  });

  it('match XP rewards playing, winning and fighting', () => {
    const total = (o: Parameters<typeof matchXp>[0]) => matchXp(o).reduce((n, i) => n + i.xp, 0);
    const loss = total({ won: false, draw: false, forfeit: false, kills: 0, deaths: 3, damage: 0 });
    const win = total({ won: true, draw: false, forfeit: false, kills: 3, deaths: 1, damage: 300 });
    expect(loss).toBeGreaterThan(0);
    expect(win).toBeGreaterThan(loss * 3);
  });

  it('unknown cosmetics fall back to defaults', () => {
    expect(sanitizeCosmetics({ paint: 'chrome', trail: 'gold', title: '<b>', banner: 1 })).toEqual({
      paint: 'ghost', decal: 'none', trail: 'gold', title: 'none', banner: 'navy',
    });
  });
});

describe('pilot profile', () => {
  it('pays bandit kills, unlocks by level and refuses locked items', () => {
    const p = new Profile();
    p.adopt({ id: 'acc-1', username: 'Tester', profile: {} });
    expect(p.pilot).toBe('acc-1');
    expect(p.username).toBe('Tester');
    expect(p.setCosmetic('trail', 'gold')).toBe(false);
    const seen: string[] = [];
    p.onNotice = (n) => seen.push(n.text);
    p.scored('cannon', 'storm', 'ace');
    expect(seen).toEqual(expect.arrayContaining(['Achievement: First Blood', 'Achievement: Ace Hunter', 'Achievement: Storm Chaser']));
    expect(p.unlocked('title', 'stormchaser').ok).toBe(true);
    expect(p.setCosmetic('title', 'stormchaser')).toBe(true);
    const notices = p.addXp(10000);
    expect(notices.some((n) => n.kind === 'level')).toBe(true);
    expect(notices.some((n) => n.text === 'Unlocked: Sky blue')).toBe(true);
    expect(p.setCosmetic('trail', 'blue')).toBe(true);
  });

  it('awards a won match with its achievements once', () => {
    const p = new Profile();
    p.adoptGuest();
    const first = p.finishedMatch({ won: true, draw: false, forfeit: false, kills: 3, deaths: 0, damage: 300 }, true);
    expect(first.notices.map((n) => n.text)).toEqual(expect.arrayContaining(['Achievement: First Victory', 'Achievement: Untouchable', 'Achievement: Last Pilot Flying']));
    const second = p.finishedMatch({ won: true, draw: false, forfeit: false, kills: 3, deaths: 0, damage: 300 }, true);
    expect(second.notices.filter((n) => n.kind === 'achievement')).toHaveLength(0);
    expect(p.stats.wins).toBe(2);
  });
});

describe('saving to the account', () => {
  it('sends changes through the sink, batches them, and keeps the newer copy', async () => {
    const sent: number[] = [];
    const p = new Profile();
    p.adopt({ id: 'acc-2', username: 'Saver', profile: { xp: 100, updated: 5 } });
    expect(p.xp).toBe(100);
    p.sink = async (data) => {
      sent.push(data.xp);
    };
    p.addXp(50, 'test');
    p.flush(); // first background save goes out
    await Promise.resolve();
    p.addXp(25, 'test');
    p.flush(); // within ten seconds of the last: held back
    await Promise.resolve();
    expect(sent).toEqual([150]);
    p.save(true); // urgent: goes now
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([150, 175]);
    // a failed save keeps trying: the server copy is older, so the local one wins on the next login
    p.sink = async () => {
      throw new Error('offline');
    };
    p.addXp(10, 'test');
    p.save(true);
    await new Promise((r) => setTimeout(r, 0));
    const again = new Profile();
    again.adopt({ id: 'acc-2', username: 'Saver', profile: { xp: 175, updated: 6 } });
    // node has no localStorage, so there is no local copy here: the server's wins
    expect(again.xp).toBe(175);
  });

  it('cleans any profile the server is handed', async () => {
    const { sanitizeProfile } = await import('../shared/profileData');
    const clean = sanitizeProfile({ xp: -5, stats: { kills: 1e12, hacks: 3 }, achievements: { first: 1, fake: 2 }, maps: ['city', 'moon'], cosmetics: { trail: 'gold', banner: 'x' } });
    expect(clean.xp).toBe(0);
    expect(clean.stats.kills).toBe(10_000_000);
    expect(clean.stats).not.toHaveProperty('hacks');
    expect(Object.keys(clean.achievements)).toEqual(['first']);
    expect(clean.maps).toEqual(['city']);
    expect(clean.cosmetics).toEqual({ decal: 'none', trail: 'gold', title: 'none', banner: 'navy' });
  });
});

describe('first-run graphics level', () => {
  it('starts Chromebook-class machines on Low', async () => {
    const { suggestedQuality } = await import('../src/settings');
    expect(suggestedQuality({ hardwareConcurrency: 4, deviceMemory: 4 })).toBe('low');
    expect(suggestedQuality({ hardwareConcurrency: 2 })).toBe('low');
    expect(suggestedQuality({ hardwareConcurrency: 8, deviceMemory: 4 })).toBe('low');
    expect(suggestedQuality({ hardwareConcurrency: 8, deviceMemory: 8 })).toBe('medium');
    expect(suggestedQuality({ hardwareConcurrency: 12 })).toBe('medium');
  });
});
