// Authoritative combat simulation: aircraft, cannon rounds, homing missiles,
// flares, damage, scoring and respawning. Deterministic and DOM-free so the
// multiplayer server can run it unchanged. All weapon numbers are fictional
// arcade values.
import { Vector3 } from 'three';
import { AIRCRAFT, tuningFor, type FlightTuning } from './aircraft';
import { constrainControls, createState, neutralControls, step, FIXED_DT, type Controls, type FlightState } from './flight';
import { groundAt, type MapId } from './terrain';

export const CANNON = {
  interval: 1 / 12, // s between rounds
  speed: 1100, // m/s on top of the shooter's velocity
  life: 1.25,
  damage: 4,
  heatPerShot: 0.036, // about 2.4 s of continuous fire before overheating
  cooling: 0.34, // per second
  recover: 0.3, // heat level at which an overheated gun works again
  spread: 0.0035, // rad
  assist: 0.035, // rad: rounds this close to the lead solution are nudged onto it
  hitRadius: 8,
};

export const MISSILE = {
  capacity: 4,
  rearm: 12, // s per missile
  cooldown: 2,
  lockCone: 0.32, // rad off the nose
  lockTime: 1.4,
  minRange: 150,
  maxRange: 2700,
  launchBoost: 60,
  acceleration: 220,
  maxSpeed: 560,
  turnRate: 0.9, // rad/s
  // Guidance freezes this long before impact. A break turn started then slips
  // past; flying straight (or holding one steady turn) does not.
  commit: 1.1,
  seekerCone: 1.05, // rad: overshoot past this and it never reacquires
  life: 9,
  fuse: 14,
  damage: 55,
};

export const FLARE = {
  capacity: 6,
  rearm: 8,
  cooldown: 1.2,
  life: 3,
  /** A flare only fools a missile that is inside this distance window. */
  decoyFar: 900,
  decoyNear: 70,
};

export const RESPAWN_DELAY = 4;
export const SPAWN_PROTECTION = 2.5;
const COLLISION_RADIUS = 9;
const CREDIT_WINDOW = 10; // s after a hit in which a crash still counts as a kill

export const maxHealthFor = (aircraft: string): number => 50 + AIRCRAFT[aircraft].ratings.durability * 10;

export interface Triggers {
  fire: boolean;
  missile: boolean;
  flare: boolean;
}

export interface Fighter {
  id: number;
  team: number;
  name: string;
  aircraft: string;
  tuning: FlightTuning;
  state: FlightState;
  controls: Controls;
  triggers: Triggers;
  health: number;
  maxHealth: number;
  alive: boolean;
  respawnIn: number;
  protection: number;
  lives: number; // counts respawns so renderers can reset trails
  heat: number;
  overheated: boolean;
  gunTimer: number;
  missiles: number;
  missileRearm: number;
  missileCooldown: number;
  flares: number;
  flareRearm: number;
  flareCooldown: number;
  held: { missile: boolean; flare: boolean };
  target: number | null;
  lock: number; // 0..1
  lastHitBy: number | null;
  lastHitAt: number;
  kills: number;
  deaths: number;
  shots: number;
  hits: number;
  damageDealt: number;
}

/** The most the server will rewind targets for a lagging shooter (300 ms). */
export const MAX_REWIND = 18;

export interface Bullet {
  rewind: number; // ticks: targets are hit-tested where the shooter saw them
  owner: number;
  position: Vector3;
  velocity: Vector3;
  life: number;
}

export interface Missile {
  id: number;
  owner: number;
  target: number | null; // null once it has lost track
  decoy: Vector3 | null;
  position: Vector3;
  velocity: Vector3;
  speed: number;
  life: number;
  committed: boolean;
}

export interface Flare {
  position: Vector3;
  velocity: Vector3;
  life: number;
}

export type CombatEvent =
  | { type: 'shot'; by: number; position: Vector3; velocity: Vector3 }
  | { type: 'hit'; by: number | null; target: number; damage: number; position: Vector3; weapon: Weapon }
  | { type: 'launch'; by: number; target: number }
  | { type: 'burst'; position: Vector3 } // a missile detonating or expiring
  | { type: 'flare'; by: number }
  | { type: 'decoyed'; owner: number; target: number }
  | { type: 'kill'; by: number | null; victim: number; position: Vector3; weapon: Weapon }
  | { type: 'respawn'; id: number };

export type Weapon = 'cannon' | 'missile' | 'collision' | 'ground';

const forwardOf = (s: FlightState, out = new Vector3()) => out.set(0, 0, -1).applyQuaternion(s.orientation);

/**
 * Direction to shoot so a round meets a moving target, or null if out of reach.
 */
export function leadDirection(
  from: FlightState, target: { position: Vector3; velocity: Vector3 }, speed = CANNON.speed,
): { dir: Vector3; time: number } | null {
  const r = new Vector3().subVectors(target.position, from.position);
  const v = new Vector3().subVectors(target.velocity, from.velocity);
  const a = v.lengthSq() - speed * speed;
  const b = 2 * r.dot(v);
  const c = r.lengthSq();
  const disc = b * b - 4 * a * c;
  if (disc < 0 || Math.abs(a) < 1e-6) return null;
  const t = (-b - Math.sqrt(disc)) / (2 * a);
  if (t <= 0) return null;
  return { dir: r.addScaledVector(v, t).normalize(), time: t };
}

/** Closest approach between two points that each move linearly over one tick. */
function sweptDistance(a0: Vector3, a1: Vector3, b0: Vector3, b1: Vector3): number {
  const start = new Vector3().subVectors(a0, b0);
  const delta = new Vector3().subVectors(a1, b1).sub(start);
  const len = delta.lengthSq();
  const t = len > 1e-9 ? Math.max(0, Math.min(1, -start.dot(delta) / len)) : 0;
  return start.addScaledVector(delta, t).length();
}

export class CombatWorld {
  fighters: Fighter[] = [];
  bullets: Bullet[] = [];
  missiles: Missile[] = [];
  flares: Flare[] = [];
  events: CombatEvent[] = [];
  time = 0;
  tick = 0;
  /** False for one-life rules. */
  respawns = true;
  /** Whose ground the aircraft fly over. */
  map: MapId = 'cloudnine';
  /** Per shooter: how many ticks behind the present they see their enemies. */
  rewind = new Map<number, number>();
  private history = new Map<number, { position: Vector3; velocity: Vector3 }[]>();
  private nextId = 1;
  private nextMissile = 1;
  private seed: number;
  private previous = new Map<number, Vector3>();
  private accelerations = new Map<number, Vector3>();

  constructor(seed = 1) {
    this.seed = seed >>> 0;
  }

  private random(): number {
    this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  add(opts: { team: number; name: string; aircraft: string; position: Vector3; heading?: number; tuning?: FlightTuning }): Fighter {
    const maxHealth = maxHealthFor(opts.aircraft);
    const f: Fighter = {
      id: this.nextId++,
      team: opts.team,
      name: opts.name,
      aircraft: opts.aircraft,
      tuning: opts.tuning ?? tuningFor(AIRCRAFT[opts.aircraft]),
      state: createState(opts.position, opts.heading ?? 0, 210),
      controls: neutralControls(),
      triggers: { fire: false, missile: false, flare: false },
      health: maxHealth,
      maxHealth,
      alive: true,
      respawnIn: 0,
      protection: SPAWN_PROTECTION,
      lives: 0,
      heat: 0,
      overheated: false,
      gunTimer: 0,
      missiles: MISSILE.capacity,
      missileRearm: 0,
      missileCooldown: 0,
      flares: FLARE.capacity,
      flareRearm: 0,
      flareCooldown: 0,
      held: { missile: false, flare: false },
      target: null,
      lock: 0,
      lastHitBy: null,
      lastHitAt: -Infinity,
      kills: 0,
      deaths: 0,
      shots: 0,
      hits: 0,
      damageDealt: 0,
    };
    this.fighters.push(f);
    return f;
  }

  fighter(id: number | null): Fighter | undefined {
    return id === null ? undefined : this.fighters.find((f) => f.id === id);
  }

  enemiesOf(f: Fighter): Fighter[] {
    return this.fighters.filter((o) => o.team !== f.team && o.alive);
  }

  missilesChasing(id: number): Missile[] {
    return this.missiles.filter((m) => m.target === id);
  }

  /** Where a fighter was `ago` ticks back (clamped to what is remembered). */
  private past(f: Fighter, ago: number): { position: Vector3; velocity: Vector3 } {
    const h = this.history.get(f.id);
    if (!h?.length || ago <= 0) return f.state;
    return h[Math.max(0, h.length - 1 - ago)];
  }

  private remember(): void {
    for (const f of this.fighters) {
      let h = this.history.get(f.id);
      if (!h) this.history.set(f.id, (h = []));
      h.push({ position: f.state.position.clone(), velocity: f.state.velocity.clone() });
      if (h.length > MAX_REWIND + 2) h.shift();
    }
  }

  step(dt: number = FIXED_DT): void {
    this.time += dt;
    this.tick++;
    for (const f of this.fighters) this.previous.set(f.id, f.state.position.clone());

    for (const f of this.fighters) {
      if (!f.alive) {
        if (!this.respawns) continue;
        f.respawnIn -= dt;
        if (f.respawnIn <= 0) this.respawn(f);
        this.previous.set(f.id, f.state.position.clone());
        continue;
      }
      const before = f.state.velocity.clone();
      step(f.state, constrainControls(f.state, f.controls), f.tuning, dt);
      this.accelerations.set(f.id, f.state.velocity.clone().sub(before).divideScalar(dt));
      f.protection = Math.max(0, f.protection - dt);
      this.updateWeapons(f, dt);
    }

    this.remember();
    this.updateBullets(dt);
    this.updateMissiles(dt);
    this.updateFlares(dt);
    this.collisions();

    for (const f of this.fighters) {
      const p = f.state.position;
      if (f.alive && p.y <= groundAt(p.x, p.z, this.map) + 3) this.destroy(f, null, 'ground');
    }
  }

  private updateWeapons(f: Fighter, dt: number): void {
    // cannon
    f.gunTimer = Math.max(0, f.gunTimer - dt);
    // the barrels only cool while the trigger is released (or locked out)
    if (!f.triggers.fire || f.overheated) f.heat = Math.max(0, f.heat - CANNON.cooling * dt);
    if (f.overheated && f.heat <= CANNON.recover) f.overheated = false;
    if (f.triggers.fire && !f.overheated && f.gunTimer <= 0) this.fireCannon(f);

    // rearming
    if (f.missiles < MISSILE.capacity) {
      f.missileRearm += dt;
      if (f.missileRearm >= MISSILE.rearm) {
        f.missiles++;
        f.missileRearm = 0;
      }
    }
    if (f.flares < FLARE.capacity) {
      f.flareRearm += dt;
      if (f.flareRearm >= FLARE.rearm) {
        f.flares++;
        f.flareRearm = 0;
      }
    }
    f.missileCooldown = Math.max(0, f.missileCooldown - dt);
    f.flareCooldown = Math.max(0, f.flareCooldown - dt);

    this.updateLock(f, dt);

    // Missiles and flares fire once per press: holding the button does nothing more.
    if (f.triggers.missile && !f.held.missile) this.launch(f);
    if (f.triggers.flare && !f.held.flare) this.dropFlares(f);
    f.held.missile = f.triggers.missile;
    f.held.flare = f.triggers.flare;
  }

  private fireCannon(f: Fighter): void {
    const nose = forwardOf(f.state);
    let dir = nose.clone();
    let best: number = CANNON.assist;
    const rewind = Math.min(MAX_REWIND, this.rewind.get(f.id) ?? 0);
    for (const e of this.enemiesOf(f)) {
      const lead = leadDirection(f.state, this.past(e, rewind));
      if (!lead || lead.time > CANNON.life) continue;
      const off = lead.dir.angleTo(nose);
      if (off < best) {
        best = off;
        dir = lead.dir;
      }
    }
    dir.x += (this.random() - 0.5) * 2 * CANNON.spread;
    dir.y += (this.random() - 0.5) * 2 * CANNON.spread;
    dir.z += (this.random() - 0.5) * 2 * CANNON.spread;
    dir.normalize();
    const position = f.state.position.clone().addScaledVector(nose, 7);
    const velocity = dir.multiplyScalar(CANNON.speed).add(f.state.velocity);
    this.bullets.push({ owner: f.id, position, velocity, life: CANNON.life, rewind });
    f.gunTimer += CANNON.interval;
    f.heat = Math.min(1, f.heat + CANNON.heatPerShot);
    if (f.heat >= 1) f.overheated = true;
    f.shots++;
    f.protection = 0; // opening fire ends spawn protection
    this.events.push({ type: 'shot', by: f.id, position: position.clone(), velocity: velocity.clone() });
  }

  /** The best lock candidate is the enemy nearest the nose. */
  private updateLock(f: Fighter, dt: number): void {
    const nose = forwardOf(f.state);
    let best: Fighter | null = null;
    let bestAngle = Infinity;
    for (const e of this.enemiesOf(f)) {
      const to = new Vector3().subVectors(e.state.position, f.state.position);
      const range = to.length();
      if (range > MISSILE.maxRange) continue;
      let angle = nose.angleTo(to);
      if (e.id === f.target) angle *= 0.7; // stick with the current target
      if (angle < bestAngle) {
        bestAngle = angle;
        best = e;
      }
    }
    const previousTarget = f.target;
    f.target = best?.id ?? null;
    if (f.target !== previousTarget) f.lock = 0;
    let inCone = false;
    if (best) {
      const to = new Vector3().subVectors(best.state.position, f.state.position);
      inCone = to.length() >= MISSILE.minRange && nose.angleTo(to) < MISSILE.lockCone;
    }
    f.lock = inCone && f.missiles > 0
      ? Math.min(1, f.lock + dt / MISSILE.lockTime)
      : Math.max(0, f.lock - dt * 1.8);
  }

  private launch(f: Fighter): void {
    if (f.lock < 1 || f.missiles <= 0 || f.missileCooldown > 0 || f.target === null) return;
    const nose = forwardOf(f.state);
    const speed = f.state.velocity.length() + MISSILE.launchBoost;
    const under = new Vector3(0, -2, 0).applyQuaternion(f.state.orientation);
    this.missiles.push({
      id: this.nextMissile++,
      owner: f.id,
      target: f.target,
      decoy: null,
      position: f.state.position.clone().add(under),
      velocity: nose.multiplyScalar(speed),
      speed,
      life: MISSILE.life,
      committed: false,
    });
    f.missiles--;
    f.missileCooldown = MISSILE.cooldown;
    f.protection = 0;
    this.events.push({ type: 'launch', by: f.id, target: f.target });
  }

  private dropFlares(f: Fighter): void {
    if (f.flares <= 0 || f.flareCooldown > 0) return;
    f.flares--;
    f.flareCooldown = FLARE.cooldown;
    const down = new Vector3(0, -1, 0).applyQuaternion(f.state.orientation);
    const side = new Vector3(1, 0, 0).applyQuaternion(f.state.orientation);
    const dropped: Flare[] = [];
    for (const k of [-1, -0.35, 0.35, 1]) {
      dropped.push({
        position: f.state.position.clone(),
        velocity: f.state.velocity.clone().multiplyScalar(0.55).addScaledVector(down, 35).addScaledVector(side, k * 40),
        life: FLARE.life,
      });
    }
    this.flares.push(...dropped);
    this.events.push({ type: 'flare', by: f.id });

    // Timing matters: too early or too late and the missile ignores them.
    for (const m of this.missiles) {
      if (m.target !== f.id) continue;
      const d = m.position.distanceTo(f.state.position);
      if (d > FLARE.decoyNear && d < FLARE.decoyFar) {
        m.target = null;
        m.committed = false;
        m.decoy = dropped[1].position; // live reference: the missile chases it
        this.events.push({ type: 'decoyed', owner: m.owner, target: f.id });
      }
    }
    // Flares also break enemy locks that are still building.
    for (const e of this.fighters) if (e.target === f.id) e.lock = 0;
  }

  private updateBullets(dt: number): void {
    const keep: Bullet[] = [];
    for (const b of this.bullets) {
      const from = b.position.clone();
      b.position.addScaledVector(b.velocity, dt);
      b.life -= dt;
      const owner = this.fighter(b.owner);
      let hit = false;
      for (const f of this.fighters) {
        if (!f.alive || !owner || f.team === owner.team) continue;
        const before = b.rewind ? this.past(f, b.rewind + 1).position : this.previous.get(f.id)!;
        const now = b.rewind ? this.past(f, b.rewind).position : f.state.position;
        if (sweptDistance(from, b.position, before, now) < CANNON.hitRadius) {
          hit = true;
          owner.hits++;
          this.damage(f, CANNON.damage, owner, 'cannon', b.position.clone());
          break;
        }
      }
      if (!hit && b.life > 0 && b.position.y > groundAt(b.position.x, b.position.z, this.map)) keep.push(b);
    }
    this.bullets = keep;
  }

  private updateMissiles(dt: number): void {
    const keep: Missile[] = [];
    for (const m of this.missiles) {
      m.life -= dt;
      m.speed = Math.min(MISSILE.maxSpeed, m.speed + MISSILE.acceleration * dt);
      const dir = m.velocity.clone().normalize();
      const target = this.fighter(m.target);
      if (m.target !== null && !target?.alive) m.target = null;

      const goal = m.target !== null ? target!.state.position : m.decoy;
      if (goal && !m.committed) {
        let to = new Vector3().subVectors(goal, m.position);
        const direct = dir.angleTo(to);
        if (m.target !== null) {
          const guide = this.intercept(m, target!);
          to = guide.direction;
          if (guide.time < MISSILE.commit) m.committed = true;
        }
        const angle = dir.angleTo(to);
        if (m.target !== null && direct > MISSILE.seekerCone) {
          m.target = null; // overshot
        } else if (angle > 1e-4) {
          const axis = new Vector3().crossVectors(dir, to).normalize();
          if (axis.lengthSq() > 0.5) dir.applyAxisAngle(axis, Math.min(angle, MISSILE.turnRate * dt));
        }
      }
      m.velocity.copy(dir).multiplyScalar(m.speed);
      const from = m.position.clone();
      m.position.addScaledVector(m.velocity, dt);

      let done = false;
      const owner = this.fighter(m.owner);
      for (const f of this.fighters) {
        // a fooled missile is harmless
        if (m.decoy || !f.alive || !owner || f.team === owner.team) continue;
        if (sweptDistance(from, m.position, this.previous.get(f.id)!, f.state.position) < MISSILE.fuse) {
          done = true;
          owner.hits++;
          this.damage(f, MISSILE.damage, owner, 'missile', m.position.clone());
          break;
        }
      }
      if (m.decoy && m.position.distanceTo(m.decoy) < 25) done = true;
      if (m.life <= 0 || m.position.y <= groundAt(m.position.x, m.position.z, this.map)) done = true;
      if (done) this.events.push({ type: 'burst', position: m.position.clone() });
      else keep.push(m);
    }
    this.missiles = keep;
  }

  /** Where to steer to meet a target that keeps doing what it is doing now. */
  private intercept(m: Missile, target: Fighter): { direction: Vector3; time: number } {
    const s = target.state;
    const turn = this.accelerations.get(target.id) ?? new Vector3();
    const aim = new Vector3();
    let time = m.position.distanceTo(s.position) / m.speed;
    for (let i = 0; i < 4; i++) {
      // a turn cannot be extrapolated far, so its weight is capped
      const t = Math.min(time, 1.5);
      aim.copy(s.position).addScaledVector(s.velocity, time).addScaledVector(turn, 0.5 * t * t);
      const speed = Math.min(MISSILE.maxSpeed, m.speed + (MISSILE.acceleration * time) / 2);
      time = aim.distanceTo(m.position) / speed;
    }
    return { direction: aim.sub(m.position), time };
  }

  private updateFlares(dt: number): void {
    for (const f of this.flares) {
      f.velocity.multiplyScalar(Math.exp(-dt * 0.9));
      f.velocity.y -= 25 * dt;
      f.position.addScaledVector(f.velocity, dt);
      f.life -= dt;
    }
    this.flares = this.flares.filter((f) => f.life > 0);
  }

  private collisions(): void {
    for (let i = 0; i < this.fighters.length; i++) {
      for (let j = i + 1; j < this.fighters.length; j++) {
        const a = this.fighters[i];
        const b = this.fighters[j];
        if (!a.alive || !b.alive || a.protection > 0 || b.protection > 0) continue;
        if (sweptDistance(this.previous.get(a.id)!, a.state.position, this.previous.get(b.id)!, b.state.position) < COLLISION_RADIUS) {
          this.destroy(a, b.team === a.team ? null : b, 'collision');
          this.destroy(b, b.team === a.team ? null : a, 'collision');
        }
      }
    }
  }

  damage(target: Fighter, amount: number, by: Fighter | null, weapon: Weapon, position: Vector3): void {
    if (!target.alive || target.protection > 0) return;
    const dealt = Math.min(amount, target.health);
    target.health -= dealt;
    if (by) {
      by.damageDealt += dealt;
      target.lastHitBy = by.id;
      target.lastHitAt = this.time;
    }
    this.events.push({ type: 'hit', by: by?.id ?? null, target: target.id, damage: dealt, position, weapon });
    if (target.health <= 0) this.destroy(target, by, weapon);
  }

  private destroy(f: Fighter, by: Fighter | null, weapon: Weapon): void {
    if (!f.alive) return;
    if (!by && this.time - f.lastHitAt < CREDIT_WINDOW) by = this.fighter(f.lastHitBy) ?? null;
    f.alive = false;
    f.health = 0;
    f.respawnIn = RESPAWN_DELAY;
    f.deaths++;
    f.lock = 0;
    f.target = null;
    f.state.boosting = false;
    if (by) by.kills++;
    for (const m of this.missiles) if (m.target === f.id) m.target = null;
    this.events.push({ type: 'kill', by: by?.id ?? null, victim: f.id, position: f.state.position.clone(), weapon });
  }

  /** Spawn on a ring around the arena, as far from the enemy as possible. */
  private respawn(f: Fighter): void {
    // (history is cleared below: a rewound shot must not hit the old position)
    let best = new Vector3();
    let bestDistance = -1;
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const p = new Vector3(Math.cos(a) * 5200, 2100, Math.sin(a) * 5200);
      const nearest = Math.min(1e9, ...this.enemiesOf(f).map((e) => e.state.position.distanceTo(p)));
      const score = nearest + this.random() * 400;
      if (score > bestDistance) {
        bestDistance = score;
        best = p;
      }
    }
    // face the middle of the arena
    f.state = createState(best, Math.atan2(best.x, best.z), 210);
    f.alive = true;
    f.health = f.maxHealth;
    f.protection = SPAWN_PROTECTION;
    f.heat = 0;
    f.overheated = false;
    f.missiles = MISSILE.capacity;
    f.flares = FLARE.capacity;
    f.missileRearm = f.flareRearm = f.missileCooldown = f.flareCooldown = 0;
    f.lastHitBy = null;
    f.lastHitAt = -Infinity;
    f.lives++;
    f.controls = neutralControls();
    this.history.delete(f.id);
    this.events.push({ type: 'respawn', id: f.id });
  }

  /** Hand the accumulated events to the caller. */
  drain(): CombatEvent[] {
    const out = this.events;
    this.events = [];
    return out;
  }
}
