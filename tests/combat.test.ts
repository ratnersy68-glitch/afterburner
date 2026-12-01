import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { Bot, botTuning, type Difficulty } from '../shared/ai';
import { AIRCRAFT } from '../shared/aircraft';
import { CANNON, CombatWorld, FLARE, MISSILE, RESPAWN_DELAY, type CombatEvent, type Fighter } from '../shared/combat';
import { FIXED_DT } from '../shared/flight';

/** Attacker at the origin, target `range` metres dead ahead, both heading north. */
function duel(range = 600) {
  const w = new CombatWorld(5);
  const a = w.add({ team: 0, name: 'a', aircraft: 'f22', position: new Vector3(0, 2500, 0) });
  const b = w.add({ team: 1, name: 'b', aircraft: 'f22', position: new Vector3(0, 2500, -range) });
  a.protection = b.protection = 0;
  return { w, a, b };
}

function run(w: CombatWorld, seconds: number, each?: () => void): CombatEvent[] {
  const events: CombatEvent[] = [];
  for (let i = 0; i < seconds / FIXED_DT; i++) {
    each?.();
    w.step();
    events.push(...w.drain());
  }
  return events;
}

describe('cannon', () => {
  it('damages a target ahead and credits the shooter', () => {
    const { w, a, b } = duel(500);
    a.triggers.fire = true;
    run(w, 1);
    expect(b.health).toBeLessThan(b.maxHealth);
    expect(a.hits).toBeGreaterThan(3);
    expect(a.damageDealt).toBeCloseTo(b.maxHealth - b.health);
  });

  it('overheats, so holding fire does not shoot forever', () => {
    const { w, a } = duel(3000);
    a.triggers.fire = true;
    run(w, 10);
    // far fewer than the 120 rounds an unlimited gun would manage
    expect(a.shots).toBeLessThan(10 / CANNON.interval * 0.75);
  });

  it('cannot hit through spawn protection', () => {
    const { w, a, b } = duel(400);
    b.protection = 5;
    a.triggers.fire = true;
    run(w, 1);
    expect(b.health).toBe(b.maxHealth);
  });
});

describe('missiles and flares', () => {
  const lockAndFire = (w: CombatWorld, a: Fighter) => {
    run(w, MISSILE.lockTime + 0.1);
    expect(a.lock).toBe(1);
    a.triggers.missile = true;
    return run(w, FIXED_DT * 2);
  };

  it('needs a completed lock', () => {
    const { w, a } = duel(900);
    a.triggers.missile = true;
    run(w, 0.2);
    expect(w.missiles.length).toBe(0);
    expect(a.missiles).toBe(MISSILE.capacity);
  });

  it('fires one per press and hits a target that does nothing', () => {
    const { w, a, b } = duel(900);
    lockAndFire(w, a);
    const events = run(w, 6); // button stays held
    expect(a.missiles).toBe(MISSILE.capacity - 1);
    expect(events.some((e) => e.type === 'hit' && e.weapon === 'missile')).toBe(true);
    expect(b.health).toBeLessThanOrEqual(b.maxHealth - MISSILE.damage);
  });

  it('is fooled by well timed flares', () => {
    const { w, a, b } = duel(1500);
    lockAndFire(w, a);
    const events = run(w, 7, () => {
      const m = w.missiles[0];
      b.triggers.flare = !!m && m.position.distanceTo(b.state.position) < FLARE.decoyFar * 0.7;
    });
    expect(events.some((e) => e.type === 'decoyed')).toBe(true);
    expect(b.health).toBe(b.maxHealth);
  });

  it('is still fooled by flares after guidance has committed', () => {
    const { w, a, b } = duel(1500);
    lockAndFire(w, a);
    run(w, 7, () => {
      const m = w.missiles[0];
      b.triggers.flare = !!m && m.position.distanceTo(b.state.position) < 250;
    });
    expect(b.health).toBe(b.maxHealth);
  });

  it('ignores flares dropped far too early', () => {
    const { w, a, b } = duel(2200);
    lockAndFire(w, a);
    b.triggers.flare = true;
    const events = run(w, 9);
    expect(events.some((e) => e.type === 'decoyed')).toBe(false);
    expect(b.health).toBeLessThan(b.maxHealth);
  });

  /** Target flies straight, then breaks hard once the missile is within `at` metres. */
  const breakAt = (at: number, range: number) => {
    const { w, a, b } = duel(range);
    lockAndFire(w, a);
    let broke = false;
    run(w, 9, () => {
      const m = w.missiles[0];
      if (m && m.position.distanceTo(b.state.position) < at) broke = true;
      if (broke) {
        b.controls.aim = new Vector3(1, 0.2, 0.6).normalize();
        b.controls.throttle = 1;
      }
    });
    return b.health < b.maxHealth;
  };

  it('can be beaten by a well timed break turn, but not a last-moment one', () => {
    for (const range of [900, 1300, 2000]) {
      expect(breakAt(450, range), `timed ${range}`).toBe(false);
      expect(breakAt(150, range), `late ${range}`).toBe(true);
    }
  });
});

describe('destruction and respawn', () => {
  it('scores a kill and brings the victim back at full strength', () => {
    const { w, a, b } = duel();
    w.damage(b, 999, a, 'cannon', b.state.position.clone());
    expect(b.alive).toBe(false);
    expect(a.kills).toBe(1);
    expect(b.deaths).toBe(1);
    run(w, RESPAWN_DELAY + 0.1);
    expect(b.alive).toBe(true);
    expect(b.health).toBe(b.maxHealth);
    expect(b.state.position.distanceTo(a.state.position)).toBeGreaterThan(3000);
  });

  it('credits a crash to whoever last hit the pilot', () => {
    const { w, a, b } = duel();
    w.damage(b, 10, a, 'cannon', b.state.position.clone());
    b.state.position.y = -10;
    run(w, FIXED_DT * 2);
    expect(b.alive).toBe(false);
    expect(a.kills).toBe(1);
  });
});

function botMatch(aircraft: [string, string], skill: [Difficulty, Difficulty], seconds: number, seed = 3) {
  const w = new CombatWorld(seed);
  const a = w.add({ team: 0, name: 'a', aircraft: aircraft[0], position: new Vector3(0, 2200, 2000), tuning: botTuning(aircraft[0], skill[0]) });
  const b = w.add({ team: 1, name: 'b', aircraft: aircraft[1], position: new Vector3(300, 2300, -2000), heading: Math.PI, tuning: botTuning(aircraft[1], skill[1]) });
  const bots = [new Bot(a.id, skill[0], seed), new Bot(b.id, skill[1], seed + 2.3)];
  let groundDeaths = 0;
  for (let i = 0; i < seconds / FIXED_DT; i++) {
    for (const bot of bots) bot.think(w, FIXED_DT);
    w.step();
    for (const e of w.drain()) if (e.type === 'kill' && e.weapon === 'ground' && e.by === null) groundDeaths++;
    expect(Number.isFinite(a.state.position.length() + b.state.position.length())).toBe(true);
  }
  return { a, b, groundDeaths };
}

describe('practice bots', () => {
  it('can fly and fight for five minutes without flying into the ground', () => {
    const r = botMatch(['f22', 'su30'], ['veteran', 'veteran'], 300);
    expect(r.groundDeaths).toBe(0);
    expect(r.a.kills + r.b.kills).toBeGreaterThan(0);
  }, 30000);

  it('gets harder with difficulty', () => {
    let ace = 0;
    let rookie = 0;
    for (const seed of [1, 4, 9]) {
      const r = botMatch(['f22', 'f22'], ['ace', 'rookie'], 240, seed);
      ace += r.a.kills;
      rookie += r.b.kills;
    }
    expect(ace).toBeGreaterThan(rookie * 1.5);
  }, 60000);

  it('every aircraft can score', () => {
    for (const id of Object.keys(AIRCRAFT)) {
      const r = botMatch([id, 'f22'], ['veteran', 'rookie'], 180);
      expect(r.a.damageDealt, id).toBeGreaterThan(0);
    }
  }, 90000);
});
