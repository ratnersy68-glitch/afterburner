import { describe, expect, it } from 'vitest';
import { Vector3 } from 'three';
import { Bot, botTuning } from '../shared/ai';
import { CombatWorld } from '../shared/combat';
import { FIXED_DT } from '../shared/flight';
import { buildingAt, CITY_BLOCK, clearanceAt, groundAt, MAP_IDS } from '../shared/terrain';

describe('maps', () => {
  it('leave the spawn altitudes clear on every map', () => {
    for (const map of MAP_IDS) {
      let highest = 0;
      for (let a = 0; a < Math.PI * 2; a += 0.05) {
        for (const r of [0, 2000, 3500, 5200]) highest = Math.max(highest, groundAt(Math.cos(a) * r, Math.sin(a) * r, map));
      }
      expect(highest, map).toBeLessThan(1800);
    }
  });

  it('towers in Midnight City are solid: flying into one is fatal', () => {
    // find a tall tower near the middle
    let tower = null;
    for (let cx = -8; cx < 8 && !tower; cx++) for (let cz = -8; cz < 8 && !tower; cz++) {
      const b = buildingAt(cx, cz);
      if (b && b.h > 200) tower = b;
    }
    expect(tower).not.toBeNull();
    const w = new CombatWorld(1);
    w.map = 'city';
    // level flight at half the tower's height, straight at its side
    const f = w.add({ team: 0, name: 'x', aircraft: 'f22', position: new Vector3(tower!.x, tower!.h / 2, tower!.z + 600) });
    f.protection = 0;
    let lost = false;
    for (let i = 0; i < 5 / FIXED_DT && !lost; i++) {
      f.controls.aim = new Vector3(0, 0, -1);
      w.step();
      lost = w.drain().some((e) => e.type === 'kill');
    }
    expect(lost).toBe(true);
    // the same flight over Cloud Nine's sea is fine
    expect(groundAt(tower!.x, tower!.z, 'city')).toBeCloseTo(tower!.h);
    expect(clearanceAt(tower!.x + CITY_BLOCK / 2, tower!.z, 'city')).toBeGreaterThan(100);
  });

  it('bots dogfight on every map for two minutes without flying into the ground', { timeout: 60000 }, () => {
    for (const map of MAP_IDS) {
      const w = new CombatWorld(3);
      w.map = map;
      const a = w.add({ team: 0, name: 'a', aircraft: 'f16', position: new Vector3(0, 2100, 3000), tuning: botTuning('f16', 'veteran') });
      const b = w.add({ team: 1, name: 'b', aircraft: 'su30', position: new Vector3(0, 2100, -3000), heading: Math.PI, tuning: botTuning('su30', 'veteran') });
      const bots = [new Bot(a.id, 'veteran'), new Bot(b.id, 'veteran', 1)];
      let crashes = 0;
      for (let i = 0; i < 120 / FIXED_DT; i++) {
        for (const bot of bots) bot.think(w, FIXED_DT);
        w.step();
        crashes += w.drain().filter((e) => e.type === 'kill' && e.by === null).length;
      }
      expect(crashes, map).toBe(0);
    }
  });
});

describe('match spawns', () => {
  it('two pilots who fly straight pass each other instead of colliding', async () => {
    const { SPAWNS } = await import('../shared/protocol');
    for (const map of MAP_IDS) {
      const w = new CombatWorld(1);
      w.map = map;
      w.respawns = false;
      for (const s of SPAWNS) w.add({ team: SPAWNS.indexOf(s), name: 'x', aircraft: 'f22', position: s.position.clone(), heading: s.heading });
      let closest = Infinity;
      for (let i = 0; i < 30 / FIXED_DT; i++) {
        w.step();
        closest = Math.min(closest, w.fighters[0].state.position.distanceTo(w.fighters[1].state.position));
      }
      expect(w.fighters.every((f) => f.alive), map).toBe(true);
      expect(closest).toBeGreaterThan(200);
    }
  });
});
