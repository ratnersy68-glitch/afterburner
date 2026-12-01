// What the renderer needs from a game, whether it is simulated here (offline) or
// on the match server (online).
import { Vector3 } from 'three';
import { Bot, botTuning, type Difficulty } from '../shared/ai';
import { CombatWorld, type CombatEvent, type Fighter } from '../shared/combat';
import { FIXED_DT } from '../shared/flight';
import type { MapId } from '../shared/terrain';

export interface Session {
  readonly online: boolean;
  /** Fighters, missiles, flares and bullets to draw. */
  readonly world: CombatWorld;
  /** The aircraft this screen follows. */
  readonly me: Fighter;
  readonly spectating: boolean;
  /** Advance one fixed step and return what happened. */
  tick(): CombatEvent[];
  /** Visual-only correction to add to a fighter's drawn position. */
  offset(id: number): Vector3 | null;
}

export const OFFLINE_SPAWN = new Vector3(0, 2100, 3500);

export interface BanditSetup {
  id: string;
  name: string;
}

export class LocalSession implements Session {
  readonly online = false;
  readonly spectating = false;
  readonly world = new CombatWorld(Date.now());
  readonly me: Fighter;
  private bots: Bot[];

  constructor(aircraft: string, bandits: BanditSetup[], difficulty: Difficulty, map: MapId = 'cloudnine') {
    this.world.map = map;
    this.me = this.world.add({ team: 0, name: 'You', aircraft, position: OFFLINE_SPAWN });
    this.bots = bandits.map((b, i) => {
      // bandits arrive head-on, spread across the sky ahead
      const f = this.world.add({
        team: 1,
        name: b.name,
        aircraft: b.id,
        position: new Vector3((i - (bandits.length - 1) / 2) * 700, 2250 + i * 150, -600 - i * 250),
        heading: Math.PI,
        tuning: botTuning(b.id, difficulty),
      });
      return new Bot(f.id, difficulty, i * 2.1);
    });
  }

  tick(): CombatEvent[] {
    for (const bot of this.bots) bot.think(this.world, FIXED_DT);
    this.world.step(FIXED_DT);
    return this.world.drain();
  }

  offset(): null {
    return null;
  }
}
