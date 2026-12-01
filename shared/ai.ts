// Practice opponents. A bot flies the same flight model with the same weapons as
// the player: it only chooses where to aim and which triggers to hold.
import { Vector3 } from 'three';
import { AIRCRAFT, tuningFor, type FlightTuning } from './aircraft';
import { CANNON, leadDirection, MISSILE, type CombatWorld, type Fighter, type Missile } from './combat';
import { ARENA_RADIUS, clearanceAt, homewardHeading } from './terrain';

export type Difficulty = 'rookie' | 'veteran' | 'ace';

interface Skill {
  turn: number; // fraction of the airframe's pitch rate the bot may use
  error: number; // rad of wandering aim
  reaction: number; // s before answering an incoming missile
  flareAt: number; // m: range at which flares are dropped
  flareChance: number; // share of incoming missiles it remembers to flare
  missileDelay: number; // s it holds a lock before firing
  missileGap: number; // s between its launches
  fireCone: number; // rad
  tracking: number; // s of anticipation when following a turning target
}

export const SKILLS: Record<Difficulty, Skill> = {
  rookie: { turn: 0.62, error: 0.065, reaction: 1.4, flareAt: 300, flareChance: 0.2, missileDelay: 3, missileGap: 14, fireCone: 0.09, tracking: 0.05 },
  veteran: { turn: 0.82, error: 0.03, reaction: 0.7, flareAt: 550, flareChance: 0.55, missileDelay: 1.4, missileGap: 9, fireCone: 0.065, tracking: 0.35 },
  ace: { turn: 1, error: 0.01, reaction: 0.3, flareAt: 650, flareChance: 0.85, missileDelay: 0.4, missileGap: 5, fireCone: 0.055, tracking: 0.5 },
};

export function botTuning(aircraft: string, difficulty: Difficulty): FlightTuning {
  const t = tuningFor(AIRCRAFT[aircraft]);
  const { turn } = SKILLS[difficulty];
  return { ...t, pitchRate: t.pitchRate * turn, rollRate: t.rollRate * (0.5 + turn / 2), maxG: t.maxG * turn };
}

export class Bot {
  private threatFor = 0;
  private breakFor = 0;
  private breakSide = 1;
  private lockedFor = 0;
  private sinceMissile = 0;
  private chaseFor = 0;
  private aim = new Vector3(0, 0, -1);
  private lastSolution = new Vector3();
  private hasLast = false;

  constructor(readonly fighterId: number, readonly difficulty: Difficulty, private phase = 0) {}

  think(world: CombatWorld, dt: number): void {
    const me = world.fighter(this.fighterId);
    if (!me?.alive) {
      this.threatFor = this.breakFor = this.lockedFor = this.chaseFor = 0;
      return;
    }
    const skill = SKILLS[this.difficulty];
    const s = me.state;
    const p = s.position;
    const nose = new Vector3(0, 0, -1).applyQuaternion(s.orientation);
    const c = me.controls;
    c.pitch = c.roll = c.yaw = 0;
    c.assist = true;
    c.throttle = 0.85;
    c.boost = false;
    me.triggers.fire = me.triggers.missile = me.triggers.flare = false;
    this.sinceMissile += dt;
    this.breakFor = Math.max(0, this.breakFor - dt);

    const threat = this.nearestThreat(world, me);
    this.threatFor = threat ? this.threatFor + dt : 0;
    const enemy = world.fighter(me.target) ?? world.enemiesOf(me)[0];
    const aim = this.aim.copy(nose);

    if (threat && this.threatFor > skill.reaction) {
      // Turn across the missile's path and drop flares as it closes.
      const los = new Vector3().subVectors(threat.position, p).normalize();
      const across = new Vector3().crossVectors(los, new Vector3(0, 1, 0)).normalize();
      if (across.dot(nose) < 0) across.negate();
      aim.copy(across).addScaledVector(nose, 0.25).setY(across.y + 0.15);
      c.throttle = 1;
      c.boost = true;
      // decided once per missile, repeatably
      const roll = ((Math.imul(threat.id * 31 + me.id, 2654435761) >>> 0) % 1000) / 1000;
      if (roll < skill.flareChance && threat.position.distanceTo(p) < skill.flareAt) me.triggers.flare = true;
    } else if (enemy) {
      const to = new Vector3().subVectors(enemy.state.position, p);
      const range = to.length();
      const lead = leadDirection(s, enemy.state);
      const solution = lead && range < 1400 ? lead.dir : to.clone().normalize();
      const off = nose.angleTo(solution);

      if (this.breakFor > 0) {
        // extend: open the distance (with a little offset) before turning back in
        aim.set(-to.x - to.z * 0.35 * this.breakSide, 0, -to.z + to.x * 0.35 * this.breakSide).normalize().setY(0.12);
        c.throttle = 1;
        c.boost = s.energy > 0.15;
      } else {
        const w = world.time + this.phase;
        aim.copy(solution);
        // Lead the moving aim point, or the nose always trails a turning target.
        if (this.hasLast && dt > 0) {
          const drift = solution.clone().sub(this.lastSolution).divideScalar(dt).clampLength(0, 1.2);
          aim.addScaledVector(drift, skill.tracking);
        }
        aim.x += Math.sin(w * 1.7) * skill.error;
        aim.y += Math.sin(w * 2.3 + 1) * skill.error;
        aim.z += Math.cos(w * 1.3) * skill.error;
        const speed = s.velocity.length();
        // turning hard: hold the best turning speed; otherwise match the range
        if (off > 0.5 && range < 900) c.throttle = speed > me.tuning.cornerSpeed * 1.1 ? 0.35 : 1;
        else c.throttle = range > 900 ? 1 : range > 350 ? 0.8 : speed > enemy.state.velocity.length() ? 0.3 : 0.7;
        c.boost = range > 1500 && s.energy > 0.5;
        if (off < skill.fireCone && range < 1000 && me.heat < 0.8) me.triggers.fire = true;
      }

      this.lastSolution.copy(solution);
      this.hasLast = true;

      // Stuck circling each other: extend away and come back.
      this.chaseFor = off > 0.3 && range < 900 && this.breakFor <= 0 ? this.chaseFor + dt : Math.max(0, this.chaseFor - dt * 2);
      // the two bots must not extend in lockstep, so patience differs between them
      if (this.chaseFor > 6 + (this.phase % 5)) {
        this.chaseFor = 0;
        this.breakFor = 3.5;
        this.breakSide = -this.breakSide;
      }

      this.lockedFor = me.lock >= 1 ? this.lockedFor + dt : 0;
      if (this.lockedFor > skill.missileDelay && this.sinceMissile > skill.missileGap && range < 2600 && me.missiles > 0) {
        me.triggers.missile = true;
        this.sinceMissile = 0;
      }
    }

    this.avoidTraffic(world, me, nose, aim);

    // Survival overrides everything: arena edge, then terrain.
    if (Math.hypot(p.x, p.z) > ARENA_RADIUS * 0.92) {
      const [x, z] = homewardHeading(p.x, p.z, nose.x, nose.z);
      aim.set(x, 0, z);
    }
    if (p.y > 5500) aim.setY(Math.min(aim.y, -0.15));
    const ahead = p.clone().addScaledVector(s.velocity, 3.5);
    const map = world.map;
    const floor = Math.max(clearanceAt(p.x, p.z, map), clearanceAt(ahead.x, ahead.z, map), clearanceAt((p.x + ahead.x) / 2, (p.z + ahead.z) / 2, map));
    if (Math.min(p.y, ahead.y) < floor + 350) {
      aim.set(nose.x, 0, nose.z).normalize().setY(0.8);
      c.throttle = 1;
      c.boost = p.y < floor + 200;
    }
    // Bots use a ceiling of its own so a slow climb never turns into a stall.
    if (s.velocity.length() < me.tuning.stallSpeed * 1.5) {
      aim.setY(Math.min(aim.y, 0));
      c.throttle = 1;
      c.boost = true;
    }
    c.aim = aim.normalize();
  }

  /**
   * Predict the closest pass with every other aircraft and steer away from it.
   * Both pilots push opposite ways, so a head-on merge becomes a near miss.
   */
  private avoidTraffic(world: CombatWorld, me: Fighter, nose: Vector3, aim: Vector3): void {
    for (const other of world.fighters) {
      if (other === me || !other.alive) continue;
      const r = new Vector3().subVectors(other.state.position, me.state.position);
      const v = new Vector3().subVectors(other.state.velocity, me.state.velocity);
      const t = Math.max(0, -r.dot(v) / Math.max(1, v.lengthSq()));
      if (t > 2.2) continue;
      const miss = r.addScaledVector(v, t); // where they will be, relative to me
      const gap = miss.length();
      if (gap > 55) continue;
      const away = gap > 1 ? miss.divideScalar(-gap) : new Vector3().crossVectors(nose, new Vector3(0, 1, 0)).normalize();
      away.addScaledVector(nose, -away.dot(nose)).normalize();
      aim.copy(nose).addScaledVector(away, 0.7).normalize();
      me.triggers.missile = false;
    }
  }

  private nearestThreat(world: CombatWorld, me: Fighter): Missile | null {
    let best: Missile | null = null;
    let range = MISSILE.maxSpeed * 4;
    for (const m of world.missilesChasing(me.id)) {
      const d = m.position.distanceTo(me.state.position);
      if (d < range) {
        range = d;
        best = m;
      }
    }
    return best;
  }
}

/** Effective cannon range, used by the HUD's lead marker. */
export const GUN_RANGE = CANNON.speed * CANNON.life * 0.8;
