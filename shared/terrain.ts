// Ground for every map: deterministic height fields used for rendering and for
// collision, on the client and on the match server alike.

export const ARENA_RADIUS = 12000;
export const SEA_LEVEL = 0;

export const MAP_IDS = ['cloudnine', 'canyon', 'storm', 'city'] as const;
export type MapId = (typeof MAP_IDS)[number];

export const MAP_INFO: Record<MapId, { name: string; blurb: string }> = {
  cloudnine: { name: 'Cloud Nine', blurb: 'Golden-hour cumulus over a quiet coast' },
  canyon: { name: "Deadman's Canyon", blurb: 'Desert mesas cut by deep, winding canyons' },
  storm: { name: 'Pacific Storm', blurb: 'Open ocean, volcanic islands, rain and lightning' },
  city: { name: 'Midnight City', blurb: 'Night over a lit city of towers' },
};

export function isMapId(v: unknown): v is MapId {
  return typeof v === 'string' && (MAP_IDS as readonly string[]).includes(v);
}

function hash(x: number, z: number): number {
  let h = Math.imul(x, 374761393) ^ Math.imul(z, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function valueNoise(x: number, z: number): number {
  const xi = Math.floor(x);
  const zi = Math.floor(z);
  const xf = x - xi;
  const zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = zf * zf * (3 - 2 * zf);
  const a = hash(xi, zi);
  const b = hash(xi + 1, zi);
  const c = hash(xi, zi + 1);
  const d = hash(xi + 1, zi + 1);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Direction to fly when outside the arena: the current heading turned toward the
 * centre by at most 60 degrees, so there is always a definite way round.
 */
export function homewardHeading(x: number, z: number, noseX: number, noseZ: number): [number, number] {
  const heading = Math.atan2(noseZ, noseX);
  let diff = Math.atan2(-z, -x) - heading;
  diff = Math.atan2(Math.sin(diff), Math.cos(diff));
  const turned = heading + Math.max(-1.05, Math.min(1.05, diff));
  return [Math.cos(turned), Math.sin(turned)];
}

function ridges(x: number, z: number, f: number, octaves: number): number {
  let ridge = 0;
  let amp = 1;
  for (let i = 0; i < octaves; i++) {
    const n = 1 - Math.abs(valueNoise(x * f + i * 17.1, z * f - i * 9.2) * 2 - 1);
    ridge += n * n * amp;
    amp *= 0.48;
    f *= 2.15;
  }
  return ridge;
}

function cloudNineHeight(x: number, z: number): number {
  const s = 1 / 5200;
  const continent = valueNoise(x * s + 11.3, z * s - 4.7) * 0.7 + valueNoise(x * s * 2.3, z * s * 2.3) * 0.3;
  const land = Math.max(0, continent - 0.47) / 0.53;
  if (land <= 0) return -40;
  return -8 + land * 260 + Math.pow(land, 1.4) * ridges(x, z, 1 / 1700, 4) * 900;
}

/** How deep the canyon network cuts here: 1 on a canyon floor, 0 on the mesa. */
export function canyonCut(x: number, z: number): number {
  // two families of winding lines, where smooth noise crosses its mid value
  const a = Math.abs(valueNoise(x / 3100 + 3.7, z / 3100 - 8.1) - 0.5);
  const b = Math.abs(valueNoise(x / 4700 - 12.4, z / 4700 + 2.2) - 0.5);
  const line = Math.min(a, b * 1.25);
  return 1 - smooth(0.018, 0.075, line);
}

function canyonHeight(x: number, z: number): number {
  // terraced mesa, lower toward the middle, with ranges beyond the arena
  const r = Math.hypot(x, z);
  const n = valueNoise(x / 2300, z / 2300) * 0.65 + valueNoise(x / 900 + 5, z / 900 - 3) * 0.35;
  let mesa = 520 + n * 520;
  const step = 110;
  const terrace = Math.floor(mesa / step) * step;
  mesa = terrace + smooth(0.78, 1, (mesa - terrace) / step) * step;
  const range = smooth(9500, 15000, r) * ridges(x, z, 1 / 2100, 3) * 1300;
  const cut = canyonCut(x, z);
  return mesa * (1 - cut * 0.9) + 25 * cut + range;
}

function stormHeight(x: number, z: number): number {
  // scattered volcanic islands in open water
  const s = 1 / 2600;
  const n = valueNoise(x * s + 40.2, z * s + 9.6) * 0.75 + valueNoise(x * s * 3, z * s * 3) * 0.25;
  const land = Math.max(0, n - 0.66) / 0.34;
  if (land <= 0) return -60;
  const cone = Math.pow(land, 1.6) * 780;
  return -10 + land * 90 + cone + Math.pow(land, 1.2) * ridges(x, z, 1 / 600, 2) * 120;
}

// ---- Midnight City --------------------------------------------------------

export const CITY_BLOCK = 170;
export const CITY_RADIUS = 7600;

export interface Building {
  x: number; // footprint centre
  z: number;
  w: number; // full width (x)
  d: number; // full depth (z)
  h: number; // roof height
  seed: number;
}

/** Height a tower may reach here: tall downtown, falling away to the suburbs. */
export function skyline(x: number, z: number): number {
  const r = Math.hypot(x - 900, z + 600);
  const core = Math.exp(-(r * r) / (2 * 2300 * 2300));
  const second = Math.exp(-((x + 4200) ** 2 + (z - 3300) ** 2) / (2 * 1300 * 1300));
  const edge = 1 - smooth(CITY_RADIUS * 0.75, CITY_RADIUS, Math.hypot(x, z));
  return (40 + core * 430 + second * 230) * edge;
}

/** The building on one grid cell, or null for a plaza, park or river. */
export function buildingAt(cx: number, cz: number): Building | null {
  const x = (cx + 0.5) * CITY_BLOCK;
  const z = (cz + 0.5) * CITY_BLOCK;
  if (Math.hypot(x, z) > CITY_RADIUS) return null;
  // a river crosses the city
  if (Math.abs(z - Math.sin(x / 2600) * 1400 - 900) < 260) return null;
  const h0 = hash(cx * 7 + 3, cz * 13 - 5);
  if (h0 < 0.14) return null;
  const top = skyline(x, z);
  if (top < 12) return null;
  const h1 = hash(cx - 91, cz + 37);
  const h2 = hash(cx + 55, cz - 71);
  const tall = h1 * h1;
  return {
    x: x + (h2 - 0.5) * 20,
    z: z + (h1 - 0.5) * 20,
    w: 62 + h2 * 64,
    d: 62 + h0 * 64,
    h: 22 + top * (0.35 + tall * 0.65),
    seed: h0,
  };
}

function cityGround(x: number, z: number): number {
  return 2 + smooth(CITY_RADIUS, CITY_RADIUS + 4000, Math.hypot(x, z)) * ridges(x, z, 1 / 2600, 3) * 500;
}

function cityHeight(x: number, z: number): number {
  const b = buildingAt(Math.floor(x / CITY_BLOCK), Math.floor(z / CITY_BLOCK));
  const ground = cityGround(x, z);
  if (b && Math.abs(x - b.x) <= b.w / 2 && Math.abs(z - b.z) <= b.d / 2) return Math.max(ground, b.h);
  return ground;
}

// ---- lookup ---------------------------------------------------------------

const HEIGHT: Record<MapId, (x: number, z: number) => number> = {
  cloudnine: cloudNineHeight,
  canyon: canyonHeight,
  storm: stormHeight,
  city: cityHeight,
};

export function terrainHeight(x: number, z: number, map: MapId = 'cloudnine'): number {
  return HEIGHT[map](x, z);
}

/** The land itself, without buildings (what the terrain mesh shows). */
export function landHeight(x: number, z: number, map: MapId = 'cloudnine'): number {
  return map === 'city' ? cityGround(x, z) : HEIGHT[map](x, z);
}

export function groundAt(x: number, z: number, map: MapId = 'cloudnine'): number {
  return Math.max(SEA_LEVEL, HEIGHT[map](x, z));
}

/**
 * A cautious floor for pilots planning ahead: in the city it is the skyline,
 * not the street between two towers.
 */
export function clearanceAt(x: number, z: number, map: MapId = 'cloudnine'): number {
  if (map === 'city') return Math.max(groundAt(x, z, map), skyline(x, z));
  return groundAt(x, z, map);
}
