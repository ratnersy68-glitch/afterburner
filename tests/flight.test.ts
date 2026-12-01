import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { AIRCRAFT, RATING_TOTAL, tuningFor } from '../shared/aircraft';
import { ARENA_RADIUS, homewardHeading } from '../shared/terrain';
import { createState, neutralControls, step, FIXED_DT, type Controls, type FlightState } from '../shared/flight';

const t = tuningFor(AIRCRAFT.f22);
const nose = (s: FlightState) => new Vector3(0, 0, -1).applyQuaternion(s.orientation);
const top = (s: FlightState) => new Vector3(0, 1, 0).applyQuaternion(s.orientation);

function run(s: FlightState, c: Partial<Controls>, seconds: number, tuning = t, each?: (s: FlightState) => void) {
  const controls = { ...neutralControls(), ...c };
  for (let i = 0; i < seconds / FIXED_DT; i++) {
    step(s, controls, tuning);
    each?.(s);
  }
  return s;
}

const fresh = (speed = 210) => createState(new Vector3(0, 2500, 0), 0, speed);

describe('flight model', () => {
  it('holds level flight hands off', () => {
    const s = run(fresh(), {}, 20);
    expect(Math.abs(s.position.y - 2500)).toBeLessThan(60);
    expect(s.velocity.length()).toBeGreaterThan(150);
  });

  it('tops out near each airframe maximum and boosts beyond it', () => {
    for (const spec of Object.values(AIRCRAFT)) {
      const tu = tuningFor(spec);
      const cruise = run(fresh(), { throttle: 1 }, 40, tu).velocity.length();
      expect(cruise).toBeGreaterThan(tu.maxSpeed * 0.93);
      expect(cruise).toBeLessThan(tu.maxSpeed * 1.03);
      const boosted = run(fresh(cruise), { throttle: 1, boost: true }, 6.5, tu).velocity.length();
      expect(boosted).toBeGreaterThan(cruise + 40);
    }
  });

  it('drains and recharges the afterburner', () => {
    const s = run(fresh(), { boost: true }, 9);
    expect(s.boosting).toBe(false);
    run(s, {}, 14);
    expect(s.energy).toBeGreaterThan(0.95);
  });

  it('has momentum: rotation builds up instead of snapping', () => {
    const s = fresh();
    run(s, { roll: 1 }, FIXED_DT);
    const first = s.rates.z;
    run(s, { roll: 1 }, 0.6);
    expect(first).toBeLessThan(s.rates.z * 0.25);
    // flight path lags behind the nose in a pull
    const p = run(fresh(), { pitch: 1 }, 0.8);
    expect(nose(p).angleTo(p.velocity)).toBeGreaterThan(0.05);
    expect(nose(p).angleTo(p.velocity)).toBeLessThan(0.6);
  });

  it('flies a complete loop', () => {
    const s = fresh(260);
    let inverted = false;
    let turned = 0;
    let prev = nose(s);
    run(s, { pitch: 1, throttle: 1, boost: true }, 13, t, (st) => {
      if (top(st).y < -0.8) inverted = true;
      turned += prev.angleTo(nose(st));
      prev = nose(st);
    });
    expect(inverted).toBe(true);
    expect(turned).toBeGreaterThan(Math.PI * 2);
  });

  it('turns when banked and pulled', () => {
    const s = fresh();
    run(s, { roll: 1, assist: false }, 0.4);
    run(s, { pitch: 0.8, throttle: 1, assist: false }, 3);
    expect(Math.abs(nose(s).x)).toBeGreaterThan(0.3);
  });

  it('stalls when slow and recovers with nose down and power', () => {
    const s = fresh(48);
    let stalled = 0;
    run(s, { throttle: 0, pitch: 0.4 }, 5, t, (st) => (stalled = Math.max(stalled, st.stall)));
    expect(stalled).toBeGreaterThan(0.5);
    run(s, { throttle: 1, boost: true }, 8);
    expect(s.stall).toBeLessThan(0.1);
    expect(s.velocity.length()).toBeGreaterThan(t.stallSpeed * 1.5);
  });

  it('mouse aim brings the nose onto the target from any direction', () => {
    const targets = [[1, 0, -1], [-1, 0.5, -0.4], [0, 1, -0.3], [0.2, -0.3, -1], [0, 0.05, -1]];
    for (const v of targets) {
      const aim = new Vector3(...v).normalize();
      const s = run(fresh(), { aim, throttle: 1 }, 7);
      expect(nose(s).angleTo(aim), `target ${v}`).toBeLessThan(0.02);
    }
  });

  it('mouse aim levels the wings once on target', () => {
    const aim = new Vector3(1, 0, 0);
    const s = createState(new Vector3(0, 2500, 0), 0, 210);
    run(s, { aim: new Vector3(1, 0, -1).normalize(), throttle: 1 }, 3);
    run(s, { aim, throttle: 1 }, 8);
    expect(top(s).y).toBeGreaterThan(0.95);
  });

  it('assist levels a gentle bank but leaves inverted flight alone', () => {
    const s = fresh();
    run(s, { roll: 1 }, 0.35);
    expect(top(s).y).toBeLessThan(0.8);
    run(s, {}, 8);
    expect(top(s).y).toBeGreaterThan(0.97);
  });

  it('turns back into the arena even when flying straight out', () => {
    const s = createState(new Vector3(ARENA_RADIUS + 100, 2500, 0), -Math.PI / 2, 220);
    const c = neutralControls();
    for (let i = 0; i < 30 / FIXED_DT; i++) {
      const n = nose(s);
      if (Math.hypot(s.position.x, s.position.z) > ARENA_RADIUS) {
        const [x, z] = homewardHeading(s.position.x, s.position.z, n.x, n.z);
        c.aim = new Vector3(x, 0, z);
      }
      step(s, c, t);
    }
    expect(Math.hypot(s.position.x, s.position.z)).toBeLessThan(ARENA_RADIUS);
  });

  it('stays finite under random inputs', () => {
    const s = fresh();
    let seed = 7;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    for (let k = 0; k < 600; k++) {
      run(s, { pitch: r(), roll: r(), yaw: r(), throttle: Math.abs(r()), boost: r() > 0 }, 0.5);
    }
    expect(Number.isFinite(s.position.length())).toBe(true);
    expect(s.orientation.length()).toBeCloseTo(1, 5);
    expect(s.velocity.length()).toBeLessThan(700);
  });

  it('gives every aircraft the same rating budget', () => {
    for (const a of Object.values(AIRCRAFT)) {
      expect(Object.values(a.ratings).reduce((x, y) => x + y, 0), a.id).toBe(RATING_TOTAL);
    }
  });
});
