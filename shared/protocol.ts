// Wire format shared by the game client and the match server, plus validation of
// everything a client is allowed to say.
import { Quaternion, Vector3 } from 'three';
import { AIRCRAFT, DEFAULT_AIRCRAFT } from './aircraft';
import { sanitizeCosmetics, type Cosmetics } from './cosmetics';
import type { CombatEvent, CombatWorld, Fighter } from './combat';
import type { Controls, FlightState } from './flight';
import type { RankName } from './progression';
import { isMapId, type MapId } from './terrain';

export const PROTOCOL = 2; // 2: accounts (joining needs a login token)
export const ROOM_QUICK = 'quick';
export const ROOM_PRIVATE = 'private';
export const SNAPSHOT_EVERY = 2; // simulation ticks (30 Hz)
export const COUNTDOWN_SECONDS = 3;
export const RECONNECT_SECONDS = 20;
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
export const CODE_LENGTH = 6;

/**
 * Where the two pilots start: facing each other 4 km apart, offset sideways and
 * in height so two jets flying straight pass 300 m apart instead of colliding.
 */
export const SPAWNS = [
  { position: new Vector3(150, 2200, 2000), heading: 0 },
  { position: new Vector3(-150, 2260, -2000), heading: Math.PI },
] as const;

export interface Rules {
  mode: 'dogfight' | 'sudden';
  kills: 1 | 3 | 5;
  minutes: 3 | 5;
  map: MapId;
}

export const DEFAULT_RULES: Rules = { mode: 'dogfight', kills: 3, minutes: 3, map: 'cloudnine' };

export function sanitizeRules(raw: unknown): Rules {
  const r = (raw ?? {}) as Partial<Rules>;
  const mode = r.mode === 'sudden' ? 'sudden' : 'dogfight';
  return {
    mode,
    kills: mode === 'sudden' ? 1 : r.kills === 1 || r.kills === 5 ? r.kills : 3,
    minutes: r.minutes === 5 ? 5 : 3,
    map: isMapId(r.map) ? r.map : 'cloudnine',
  };
}

export interface Loadout extends Cosmetics {
  name: string;
  aircraft: string;
}

export function sanitizeLoadout(raw: unknown, fallbackName: string): Loadout {
  const r = (raw ?? {}) as Partial<Loadout>;
  // letters, digits, spaces and a little punctuation: names are shown to others
  const name = typeof r.name === 'string' ? r.name.replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 16) : '';
  return {
    name: name || fallbackName,
    aircraft: typeof r.aircraft === 'string' && Object.hasOwn(AIRCRAFT, r.aircraft) ? r.aircraft : DEFAULT_AIRCRAFT,
    ...sanitizeCosmetics(r),
  };
}

export type Phase = 'lobby' | 'countdown' | 'playing' | 'paused' | 'finished';

export interface PlayerInfo extends Loadout {
  slot: 0 | 1;
  ready: boolean;
  connected: boolean;
  rematch: boolean;
  ping: number;
}

export interface MatchResult {
  winner: 0 | 1 | null;
  reason: 'score' | 'time' | 'forfeit';
  score: [number, number];
  stats: { kills: number; deaths: number; accuracy: number | null; damage: number }[];
  /** Rating changes per slot in ranked (quick) matches; null in private rooms. */
  ranked: (RankChange | null)[] | null;
}

export interface RankChange {
  before: number;
  after: number;
  rank: RankName;
  matches: number;
}

export interface RoomInfo {
  protocol: number;
  phase: Phase;
  code: string | null; // private rooms only
  rules: Rules;
  players: PlayerInfo[];
  spectators: number;
  match: number; // increments for every match, so clients know to rebuild
  result: MatchResult | null;
  you: { slot: 0 | 1 | null };
}

// ---- inputs ---------------------------------------------------------------

export interface InputMessage {
  s: number; // sequence
  p: number;
  r: number;
  y: number;
  t: number;
  b: boolean;
  as: boolean;
  a: [number, number, number] | null;
  f: boolean;
  m: boolean;
  fl: boolean;
  v: number; // server tick of the world the player was looking at
}

const unit = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0);

/** Never trust numbers from the network. Returns null if the message is junk. */
export function sanitizeInput(raw: unknown): InputMessage | null {
  const r = raw as InputMessage;
  if (!r || typeof r.s !== 'number' || !Number.isInteger(r.s) || r.s < 0) return null;
  let a: InputMessage['a'] = null;
  if (Array.isArray(r.a) && r.a.length === 3 && r.a.every((n) => Number.isFinite(n))) {
    const len = Math.hypot(r.a[0], r.a[1], r.a[2]);
    if (len > 1e-3) a = [r.a[0] / len, r.a[1] / len, r.a[2] / len];
  }
  return {
    s: r.s,
    p: unit(r.p),
    r: unit(r.r),
    y: unit(r.y),
    t: Math.max(0, unit(r.t)),
    b: r.b === true,
    as: r.as === true,
    a,
    f: r.f === true,
    m: r.m === true,
    fl: r.fl === true,
    v: Number.isFinite(r.v) ? Math.floor(r.v) : 0,
  };
}

export function inputToControls(i: InputMessage, c: Controls): void {
  c.pitch = i.p;
  c.roll = i.r;
  c.yaw = i.y;
  c.throttle = i.t;
  c.boost = i.b;
  c.assist = i.as;
  c.aim = i.a ? (c.aim ?? new Vector3()).fromArray(i.a) : null;
}

// ---- snapshots ------------------------------------------------------------

export type Triple = [number, number, number];

export interface FighterSnap {
  id: number;
  p: Triple;
  v: Triple;
  q: [number, number, number, number];
  r: Triple;
  n: number[]; // throttle, energy, boosting, boostLocked, stall, g
  hp: number;
  al: boolean;
  pr: number;
  lv: number;
  w: number[]; // heat, overheated, missiles, flares, target (0 = none), lock, gunTimer
  s: number[]; // kills, deaths, shots, hits, damage
}

export interface Snapshot {
  k: number; // server tick
  match: number;
  phase: Phase;
  count: number; // countdown / reconnect seconds remaining
  clock: number; // match seconds remaining
  score: [number, number];
  ack: [number, number]; // last input sequence applied, per slot
  f: FighterSnap[];
  m: number[][]; // id, owner, target (0 = none), position, velocity
  fl: number[][]; // position, velocity
  e: WireEvent[];
}

export type WireEvent = Record<string, unknown> & { type: CombatEvent['type']; k: number };

const triple = (v: Vector3): Triple => [v.x, v.y, v.z];

export function encodeFighter(f: Fighter): FighterSnap {
  const s = f.state;
  return {
    id: f.id,
    p: triple(s.position),
    v: triple(s.velocity),
    q: [s.orientation.x, s.orientation.y, s.orientation.z, s.orientation.w],
    r: triple(s.rates),
    n: [s.throttle, s.energy, +s.boosting, +s.boostLocked, s.stall, s.g],
    hp: f.health,
    al: f.alive,
    pr: f.protection,
    lv: f.lives,
    w: [f.heat, +f.overheated, f.missiles, f.flares, f.target ?? 0, f.lock, f.gunTimer],
    s: [f.kills, f.deaths, f.shots, f.hits, f.damageDealt],
  };
}

export function decodeFlight(snap: FighterSnap, into: FlightState): FlightState {
  into.position.fromArray(snap.p);
  into.velocity.fromArray(snap.v);
  into.orientation.fromArray(snap.q);
  into.rates.fromArray(snap.r);
  [into.throttle, into.energy] = snap.n;
  into.boosting = !!snap.n[2];
  into.boostLocked = !!snap.n[3];
  into.stall = snap.n[4];
  into.g = snap.n[5];
  return into;
}

/** Everything except motion (which is predicted or interpolated separately). */
export function applyStatus(snap: FighterSnap, f: Fighter): void {
  f.health = snap.hp;
  f.protection = snap.pr;
  f.lives = snap.lv;
  const [heat, over, missiles, flares, target, lock] = snap.w;
  f.heat = heat;
  f.overheated = !!over;
  f.missiles = missiles;
  f.flares = flares;
  f.target = target || null;
  f.lock = lock;
  [f.kills, f.deaths, f.shots, f.hits, f.damageDealt] = snap.s;
}

export function encodeEvent(e: CombatEvent, tick: number): WireEvent {
  const out: Record<string, unknown> = { ...e, k: tick };
  for (const key of ['position', 'velocity']) {
    const v = out[key];
    if (v instanceof Vector3) out[key] = triple(v);
  }
  return out as WireEvent;
}

export function decodeEvent(w: WireEvent): CombatEvent {
  const out: Record<string, unknown> = { ...w };
  for (const key of ['position', 'velocity']) {
    if (Array.isArray(out[key])) out[key] = new Vector3().fromArray(out[key] as number[]);
  }
  delete out.k;
  return out as unknown as CombatEvent;
}

export function encodeMissiles(world: CombatWorld): number[][] {
  return world.missiles.map((m) => [m.id, m.owner, m.target ?? 0, ...triple(m.position), ...triple(m.velocity)]);
}

export function encodeFlares(world: CombatWorld): number[][] {
  return world.flares.map((f) => [...triple(f.position), ...triple(f.velocity)]);
}

export const quat = (q: [number, number, number, number], out = new Quaternion()) => out.fromArray(q);
