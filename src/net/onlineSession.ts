// Client side of an authoritative match:
//  - own aircraft: predicted immediately, then reconciled with the server
//  - everyone else: interpolated about 100 ms in the past
//  - hits, damage and score: only ever what the server says
import { Quaternion, Vector3 } from 'three';
import { CANNON, CombatWorld, type CombatEvent, type Fighter } from '../../shared/combat';
import { constrainControls, createState, FIXED_DT, step, type Controls } from '../../shared/flight';
import {
  applyStatus, decodeEvent, decodeFlight, inputToControls, quat, SNAPSHOT_EVERY, SPAWNS,
  type FighterSnap, type InputMessage, type Phase, type PlayerInfo, type Snapshot, type WireEvent,
} from '../../shared/protocol';
import { groundAt, type MapId } from '../../shared/terrain';
import type { Session } from '../session';

const INTERPOLATION_DELAY = 6; // ticks (100 ms)
const MAX_PENDING = 120;

export class OnlineSession implements Session {
  readonly online = true;
  readonly world = new CombatWorld(1);
  me: Fighter;
  readonly spectating: boolean;
  /** Which match this session was built for. */
  readonly match: number;
  phase: Phase = 'countdown';
  count = 3;
  clock = 0;
  score: [number, number] = [0, 0];

  private snaps: Snapshot[] = [];
  private pending: InputMessage[] = [];
  private seq = 0;
  private renderTick = -1;
  private events: WireEvent[] = [];
  private correction = new Vector3();
  private latestOwn: FighterSnap | null = null;
  private gunTimer = 0;
  private bulletSeed = 0;

  constructor(
    players: PlayerInfo[],
    private slot: 0 | 1 | null,
    match: number,
    map: MapId,
    private send: (input: InputMessage) => void,
  ) {
    this.match = match;
    this.world.map = map;
    this.spectating = slot === null;
    for (const p of [...players].sort((a, b) => a.slot - b.slot)) {
      const f = this.world.add({
        team: p.slot,
        name: p.slot === slot ? 'You' : p.name,
        aircraft: p.aircraft,
        position: SPAWNS[p.slot].position.clone(),
        heading: SPAWNS[p.slot].heading,
      });
      f.protection = 0;
    }
    this.me = this.world.fighters[slot ?? 0];
  }

  /** Spectators choose whom to follow. */
  follow(next: number): void {
    if (this.spectating) this.me = this.world.fighters[((next % 2) + 2) % 2];
  }

  get frozen(): boolean {
    return this.phase !== 'playing';
  }

  receive(s: Snapshot): void {
    if (s.match !== this.match) return;
    const previous = this.snaps.at(-1);
    if (previous && s.k <= previous.k && s.phase === previous.phase) return;
    this.snaps.push(s);
    if (this.snaps.length > 40) this.snaps.shift();
    this.phase = s.phase;
    this.count = s.count;
    this.clock = s.clock;
    this.score = s.score;
    this.events.push(...s.e);
    // a hidden tab stops ticking: forget history nobody will see
    if (this.events.length > 200) this.events = this.events.filter((e) => e.k > s.k - 180);

    for (const snap of s.f) {
      const f = this.world.fighter(snap.id);
      if (!f) continue;
      applyStatus(snap, f);
      if (this.slot !== null && snap.id === this.slot + 1) this.reconcile(f, snap, s.ack[this.slot]);
    }
  }

  /** Rewind to the server's answer and replay the inputs it has not seen yet. */
  private reconcile(f: Fighter, snap: FighterSnap, ack: number): void {
    const respawned = !this.latestOwn || snap.lv !== this.latestOwn.lv;
    this.latestOwn = snap;
    this.pending = this.pending.filter((i) => i.s > ack);

    const before = f.state.position.clone();
    f.alive = snap.al;
    decodeFlight(snap, f.state);
    if (snap.al && this.phase === 'playing') {
      for (const input of this.pending) this.predictStep(f, input);
    }
    if (respawned || !snap.al) {
      this.correction.set(0, 0, 0);
      return;
    }
    // Hide small disagreements by easing them out; snap to large ones.
    this.correction.add(before).sub(f.state.position);
    if (this.correction.length() > 60) this.correction.set(0, 0, 0);
  }

  private scratch: Controls = { pitch: 0, roll: 0, yaw: 0, throttle: 0, boost: false, assist: true, aim: null };

  private predictStep(f: Fighter, input: InputMessage): void {
    this.scratch.aim = null;
    inputToControls(input, this.scratch);
    step(f.state, constrainControls(f.state, this.scratch), f.tuning, FIXED_DT);
  }

  tick(): CombatEvent[] {
    const out: CombatEvent[] = [];
    this.correction.multiplyScalar(Math.exp(-FIXED_DT * 10));

    // ---- own aircraft -----------------------------------------------------
    if (this.slot !== null && (this.phase === 'playing' || this.phase === 'countdown')) {
      const f = this.me;
      const c = f.controls;
      const input: InputMessage = {
        s: ++this.seq,
        p: c.pitch,
        r: c.roll,
        y: c.yaw,
        t: c.throttle,
        b: c.boost,
        as: c.assist,
        a: c.aim ? (c.aim.toArray() as [number, number, number]) : null,
        f: f.triggers.fire,
        m: f.triggers.missile,
        fl: f.triggers.flare,
        v: Math.max(0, Math.floor(this.renderTick)),
      };
      this.send(input);
      if (this.phase === 'playing') {
        this.pending.push(input);
        if (this.pending.length > MAX_PENDING) this.pending.shift();
        if (f.alive) {
          this.predictStep(f, input);
          this.predictGun(f, out);
        }
      }
    }

    // ---- everyone else ------------------------------------------------------
    const latest = this.snaps.at(-1);
    if (latest) {
      const want = latest.k - INTERPOLATION_DELAY;
      if (this.renderTick < 0 || Math.abs(want - this.renderTick) > 30) this.renderTick = want;
      else if (latest.phase === 'playing') {
        // run at 1 tick per tick, nudged toward the target delay
        this.renderTick += 1 + Math.max(-0.1, Math.min(0.1, (want - this.renderTick) * 0.02));
        this.renderTick = Math.min(this.renderTick, latest.k + SNAPSHOT_EVERY);
      } else {
        this.renderTick = latest.k;
      }
      this.interpolate();
    }

    // Server events surface when the picture reaches the moment they happened.
    const waiting: WireEvent[] = [];
    for (const w of this.events) {
      const mine = this.slot !== null && (w.by === this.slot + 1 || w.target === this.slot + 1 || w.victim === this.slot + 1 || w.id === this.slot + 1);
      if (!mine && w.k > this.renderTick) {
        waiting.push(w);
        continue;
      }
      const e = decodeEvent(w);
      if (e.type === 'shot') {
        if (this.slot !== null && e.by === this.slot + 1) continue; // already predicted
        this.addBullet(e.by, e.position, e.velocity);
      }
      out.push(e);
    }
    this.events = waiting;

    this.advanceTracers();
    return out;
  }

  /** Draw and hear our own cannon at once; the server decides what it hits. */
  private predictGun(f: Fighter, out: CombatEvent[]): void {
    this.gunTimer = Math.max(0, this.gunTimer - FIXED_DT);
    if (!f.triggers.fire || f.overheated || this.gunTimer > 0) return;
    this.gunTimer += CANNON.interval;
    const nose = new Vector3(0, 0, -1).applyQuaternion(f.state.orientation);
    const wobble = () => (((this.bulletSeed = (this.bulletSeed * 73 + 41) % 101) / 101) - 0.5) * 2 * CANNON.spread;
    const velocity = nose.clone().add(new Vector3(wobble(), wobble(), wobble())).normalize()
      .multiplyScalar(CANNON.speed).add(f.state.velocity);
    const position = f.state.position.clone().addScaledVector(nose, 7);
    this.addBullet(f.id, position, velocity);
    out.push({ type: 'shot', by: f.id, position, velocity });
  }

  private addBullet(owner: number, position: Vector3, velocity: Vector3): void {
    this.world.bullets.push({ owner, position: position.clone(), velocity: velocity.clone(), life: CANNON.life, rewind: 0 });
  }

  /** Tracers are decoration here: they just fly until they expire or strike. */
  private advanceTracers(): void {
    this.world.bullets = this.world.bullets.filter((b) => {
      b.position.addScaledVector(b.velocity, FIXED_DT);
      b.life -= FIXED_DT;
      if (b.life <= 0 || b.position.y <= groundAt(b.position.x, b.position.z, this.world.map)) return false;
      return !this.world.fighters.some((f) => f.id !== b.owner && f.alive && f.state.position.distanceTo(b.position) < CANNON.hitRadius);
    });
  }

  private interpolate(): void {
    const t = this.renderTick;
    let i = this.snaps.length - 1;
    while (i > 0 && this.snaps[i - 1].k >= t) i--;
    const b = this.snaps[i];
    const a = this.snaps[i - 1] ?? b;
    const u = b.k > a.k ? Math.max(0, Math.min(1.5, (t - a.k) / (b.k - a.k))) : 1;

    const from = createState(new Vector3());
    const q = new Quaternion();
    for (const next of b.f) {
      if (this.slot !== null && next.id === this.slot + 1) continue;
      const f = this.world.fighter(next.id);
      const prev = a.f.find((x) => x.id === next.id) ?? next;
      if (!f) continue;
      // no sliding across a respawn
      const base = prev.lv === next.lv ? prev : next;
      decodeFlight(base, from);
      decodeFlight(next, f.state);
      f.state.position.lerpVectors(from.position, f.state.position, u);
      f.state.velocity.lerpVectors(from.velocity, f.state.velocity, Math.min(1, u));
      f.state.orientation.copy(from.orientation).slerp(quat(next.q, q), Math.min(1, u));
      f.alive = next.al;
    }

    this.world.missiles = b.m.map((m) => {
      const p = a.m.find((x) => x[0] === m[0]);
      const velocity = new Vector3(m[6], m[7], m[8]);
      const position = new Vector3(m[3], m[4], m[5]);
      if (p) position.lerpVectors(new Vector3(p[3], p[4], p[5]), position, u);
      else position.addScaledVector(velocity, (t - b.k) * FIXED_DT);
      return {
        id: m[0], owner: m[1], target: m[2] || null, decoy: null, position, velocity,
        speed: velocity.length(), life: 1, committed: false,
      };
    });
    this.world.flares = b.fl.map((f) => ({
      position: new Vector3(f[0], f[1], f[2]).addScaledVector(new Vector3(f[3], f[4], f[5]), (t - b.k) * FIXED_DT),
      velocity: new Vector3(f[3], f[4], f[5]),
      life: 1,
    }));
  }

  offset(id: number): Vector3 | null {
    return this.slot !== null && id === this.slot + 1 ? this.correction : null;
  }

  /** Diagnostics for tests. */
  get stats() {
    return { pending: this.pending.length, correction: this.correction.length(), renderTick: this.renderTick, latest: this.snaps.at(-1)?.k ?? 0 };
  }
}
