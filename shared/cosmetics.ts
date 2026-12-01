// Cosmetic unlocks. None of them changes how an aircraft flies or fights.

export interface Paint {
  label: string;
  base: number;
  second: number;
  belly: number;
  level: number; // pilot level that unlocks it
}

export const PAINTS: Record<string, Paint> = {
  ghost: { label: 'Ghost Grey', base: 0x7d8894, second: 0x5b6672, belly: 0x9aa3ad, level: 1 },
  midnight: { label: 'Midnight', base: 0x222b3a, second: 0x111722, belly: 0x39475c, level: 1 },
  arctic: { label: 'Arctic', base: 0xc9d1d9, second: 0x56697d, belly: 0xdfe5ea, level: 1 },
  ember: { label: 'Ember', base: 0x3a3d42, second: 0xb4521f, belly: 0x6a6f76, level: 1 },
  mirage: { label: 'Mirage', base: 0xb49a72, second: 0x7d6446, belly: 0xcdbb9c, level: 3 },
  raven: { label: 'Raven', base: 0x16171b, second: 0x5a1c1c, belly: 0x2a2c31, level: 6 },
  royal: { label: 'Royal', base: 0x1d3a6e, second: 0xd9dee6, belly: 0x9fb0c8, level: 10 },
  legend: { label: 'Sky Legend', base: 0x2e3238, second: 0xd8a52a, belly: 0x50555d, level: 18 },
};

/** Tail-fin markings, drawn by the paint shader. `kind` selects the pattern. */
export const DECALS: Record<string, { label: string; kind: number; color: number; level: number }> = {
  none: { label: 'Plain', kind: 0, color: 0xffffff, level: 1 },
  band: { label: 'Fin band', kind: 1, color: 0xe3e7ec, level: 2 },
  chevron: { label: 'Chevrons', kind: 2, color: 0xf08a3a, level: 4 },
  checker: { label: 'Checkers', kind: 3, color: 0xe6e9ee, level: 7 },
  bolt: { label: 'Lightning', kind: 4, color: 0x58b4ff, level: 12 },
};

export const TRAILS: Record<string, { label: string; color: number; level: number }> = {
  white: { label: 'Vapour white', color: 0xebf1ff, level: 1 },
  blue: { label: 'Sky blue', color: 0x6fb8ff, level: 3 },
  amber: { label: 'Amber', color: 0xffb347, level: 5 },
  crimson: { label: 'Crimson', color: 0xff5050, level: 9 },
  violet: { label: 'Violet', color: 0xb68cff, level: 14 },
  gold: { label: 'Gold', color: 0xffd65a, level: 20 },
};

/** Titles shown beside a callsign. Some come from achievements instead of levels. */
export const TITLES: Record<string, { label: string; level?: number; achievement?: string }> = {
  none: { label: 'No title', level: 1 },
  wingman: { label: 'Wingman', level: 2 },
  hunter: { label: 'Hunter', level: 6 },
  interceptor: { label: 'Interceptor', level: 10 },
  ace: { label: 'Ace', level: 15 },
  legend: { label: 'Living Legend', level: 25 },
  untouchable: { label: 'Untouchable', achievement: 'untouchable' },
  stormchaser: { label: 'Storm Chaser', achievement: 'storm' },
  nightowl: { label: 'Night Owl', achievement: 'night' },
  canyonrunner: { label: 'Canyon Runner', achievement: 'canyon' },
};

/** Profile banners: two colours for a card stripe. */
export const BANNERS: Record<string, { label: string; from: number; to: number; level: number }> = {
  navy: { label: 'Navy', from: 0x1a2a44, to: 0x0d1524, level: 1 },
  graphite: { label: 'Graphite', from: 0x3a3f47, to: 0x1c1f24, level: 1 },
  steel: { label: 'Steel', from: 0x5d7088, to: 0x232c38, level: 4 },
  ember: { label: 'Ember', from: 0x8a3c16, to: 0x23160f, level: 8 },
  aurora: { label: 'Aurora', from: 0x1d6b74, to: 0x1b1f45, level: 13 },
  gold: { label: 'Gold', from: 0x9b7420, to: 0x2a2110, level: 22 },
};

export interface Cosmetics {
  paint: string;
  decal: string;
  trail: string;
  title: string;
  banner: string;
}

export const DEFAULT_COSMETICS: Cosmetics = { paint: 'ghost', decal: 'none', trail: 'white', title: 'none', banner: 'navy' };

const pick = (table: Record<string, unknown>, v: unknown, fallback: string) =>
  typeof v === 'string' && Object.hasOwn(table, v) ? v : fallback;

/** Only known keys get through; unlock state is the owner's business. */
export function sanitizeCosmetics(raw: unknown): Cosmetics {
  const r = (raw ?? {}) as Partial<Cosmetics>;
  return {
    paint: pick(PAINTS, r.paint, DEFAULT_COSMETICS.paint),
    decal: pick(DECALS, r.decal, DEFAULT_COSMETICS.decal),
    trail: pick(TRAILS, r.trail, DEFAULT_COSMETICS.trail),
    title: pick(TITLES, r.title, DEFAULT_COSMETICS.title),
    banner: pick(BANNERS, r.banner, DEFAULT_COSMETICS.banner),
  };
}

export const hexColor = (n: number) => `#${n.toString(16).padStart(6, '0')}`;
