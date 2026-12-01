// One 1v1 match room. The server owns the simulation: clients send inputs only.
import { Room, matchMaker, ServerError, type AuthContext, type Client } from '@colyseus/core';
import { CombatWorld, MAX_REWIND } from '../shared/combat';
import { FIXED_DT } from '../shared/flight';
import { MAP_IDS } from '../shared/terrain';
import { rankFor, rate } from '../shared/progression';
import { store } from './store';
import { accounts } from './accounts';
import { guard } from './guard';
import {
  CODE_ALPHABET, CODE_LENGTH, COUNTDOWN_SECONDS, DEFAULT_RULES, encodeEvent, encodeFighter, encodeFlares,
  encodeMissiles, inputToControls, PROTOCOL, RECONNECT_SECONDS, sanitizeInput, sanitizeLoadout, sanitizeRules,
  SNAPSHOT_EVERY, SPAWNS, type InputMessage, type Loadout, type MatchResult, type Phase, type RoomInfo, type Rules,
  type RankChange, type Snapshot, type WireEvent,
} from '../shared/protocol';

/** Seconds the world keeps running after the deciding blow, so it can be seen. */
const AFTERMATH = 2.5;
const MAX_QUEUE = 8;
const STALE_AFTER = 30; // ticks without input before triggers are released

/** Who a connection belongs to, settled at matchmaking. */
interface Pilot {
  address: string | undefined;
  id: string;
  username: string;
}

interface Seat {
  sessionId: string;
  pilot: string; // account id
  loadout: Loadout;
  ready: boolean;
  connected: boolean;
  rematch: boolean;
  ping: number;
  queue: InputMessage[];
  ack: number;
  silent: number;
}

export class MatchRoom extends Room {
  protected isPrivate = false;
  private rules: Rules = DEFAULT_RULES;
  private seats: (Seat | null)[] = [null, null];
  private phase: Phase = 'lobby';
  private world = new CombatWorld();
  private count = 0;
  private clockLeft = 0;
  private aftermath: number | null = null;
  private pending: MatchResult | null = null;
  private result: MatchResult | null = null;
  private match = 0;
  private events: WireEvent[] = [];
  private accumulator = 0;
  private ticks = 0;
  private dropDeadline = 0;

  /**
   * Runs on every matchmaking request, before a seat is reserved: refuses other
   * sites and anyone opening rooms faster than a person could.
   */
  static async onAuth(_token: string | undefined, options: { token?: unknown } | undefined, context: AuthContext): Promise<Pilot> {
    const g = guard();
    // browsers always send Origin; only non-browser clients can leave it out
    const origin = context.headers.get('origin');
    if (origin !== null && !g.originAllowed(origin)) throw new ServerError(403, 'This page is not allowed to use this match server.');
    const address = context.ip;
    const o = g.options;
    if (!g.take('matchmake', address, o.matchmakePerMinute)) throw new ServerError(429, 'Too many attempts from your network. Wait a minute and try again.');
    const url = String(context.req?.url ?? '');
    if (url.includes('/create/') && !g.take('create', address, o.createPerMinute)) {
      throw new ServerError(429, 'Too many rooms opened from your network. Wait a minute and try again.');
    }
    // every pilot and spectator is logged in
    const account = await accounts().session(options?.token);
    if (!account) throw new ServerError(401, 'Log in to play online.');
    return { address, id: account.id, username: account.username };
  }

  private counted = false;

  async onCreate(options: { rules?: unknown }): Promise<void> {
    const g = guard();
    if (g.rooms >= g.options.maxRooms) throw new ServerError(503, 'The match server is full. Try again in a few minutes.');
    g.rooms++;
    this.counted = true;
    this.maxMessagesPerSecond = 150;
    this.patchRate = null; // state is sent as snapshots, not schema patches
    if (this.isPrivate) {
      this.rules = sanitizeRules(options?.rules);
      this.roomId = await this.freeCode();
      await this.setPrivate(true);
      this.maxClients = 10; // two pilots and up to eight spectators
    } else {
      this.maxClients = 2;
      // ranked rooms rotate through the maps
      this.rules = { ...DEFAULT_RULES, map: MAP_IDS[Math.floor(Math.random() * MAP_IDS.length)] };
    }

    this.onMessage('hello', (client) => this.sendInfo(client));
    this.onMessage('ping', (client, msg: { t?: number; rtt?: number }) => {
      const seat = this.seatOf(client);
      if (seat && Number.isFinite(msg?.rtt)) seat.ping = Math.max(0, Math.min(9999, Math.round(msg.rtt!)));
      client.send('pong', { t: msg?.t });
    });
    this.onMessage('loadout', (client, msg) => {
      const seat = this.seatOf(client);
      if (!seat || this.phase !== 'lobby') return;
      seat.loadout = { ...sanitizeLoadout(msg, seat.loadout.name), name: seat.loadout.name };
      seat.ready = false;
      this.sendInfo();
    });
    this.onMessage('ready', (client, msg: boolean) => {
      const seat = this.seatOf(client);
      if (!seat || this.phase !== 'lobby') return;
      seat.ready = msg === true;
      if (this.seats.every((s) => s?.ready && s.connected)) this.startMatch();
      else this.sendInfo();
    });
    this.onMessage('rematch', (client) => {
      const seat = this.seatOf(client);
      if (!seat || this.phase !== 'finished') return;
      seat.rematch = true;
      if (this.seats.every((s) => s?.rematch && s.connected)) this.startMatch();
      else this.sendInfo();
    });
    this.onMessage('input', (client, msg) => {
      const seat = this.seatOf(client);
      const input = sanitizeInput(msg);
      if (!seat || !input || input.s <= (seat.queue.at(-1)?.s ?? seat.ack)) return;
      seat.queue.push(input);
    });

    // measured here: the room clock reports no delta when patching is off
    let last = performance.now();
    this.setSimulationInterval(() => {
      const now = performance.now();
      this.advance((now - last) / 1000);
      last = now;
    }, 1000 / 60);
    // pings and spectator counts drift: refresh the lobby once a second
    this.clock.setInterval(() => this.sendInfo(), 1000);
  }

  private async freeCode(): Promise<string> {
    for (;;) {
      let code = '';
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      const taken = await matchMaker.query({ roomId: code });
      if (!taken.length) return code;
    }
  }

  onDispose(): void {
    if (this.counted) guard().rooms--;
  }

  onJoin(client: Client, options: Record<string, unknown>): void {
    const pilot = client.auth as Pilot;
    if (!guard().connect(pilot.address)) throw new ServerError(429, 'Too many connections from your network.');
    client.userData = { address: pilot.address };
    const free = this.seats.findIndex((s) => !s);
    const spectate = this.isPrivate && (options?.spectate === true || free < 0);
    if (!spectate && free >= 0) {
      this.seats[free] = {
        sessionId: client.sessionId,
        pilot: pilot.id,
        // the name others see is always the account's username
        loadout: { ...sanitizeLoadout(options, pilot.username), name: pilot.username },
        ready: false,
        connected: true,
        rematch: false,
        ping: 0,
        queue: [],
        ack: 0,
        silent: 0,
      };
      // a newcomer replaces an opponent who left: back to the lobby
      if (this.phase === 'finished') this.toLobby();
      // have the ranked record ready by the time the match ends
      if (!this.isPrivate) store().load(pilot.id, pilot.username).catch((err) => console.error('could not load a ranked record:', err.message));
    }
    this.sendInfo();
  }

  /** The connection was lost without a goodbye: hold the seat for a while. */
  onDrop(client: Client): void {
    const seat = this.seatOf(client);
    if (!seat) return;
    seat.connected = false;
    seat.queue = [];
    void this.allowReconnection(client, RECONNECT_SECONDS);
    if (this.phase === 'playing' || this.phase === 'countdown') {
      this.phase = 'paused';
      this.dropDeadline = Date.now() + RECONNECT_SECONDS * 1000;
    }
    this.sendInfo();
  }

  onReconnect(client: Client): void {
    const seat = this.seatOf(client);
    if (!seat) return;
    seat.connected = true;
    seat.queue = [];
    seat.ack = 0; // the client restarts its sequence
    if (this.phase === 'paused' && this.seats.every((s) => s?.connected)) {
      // brief countdown before the fight resumes
      this.phase = 'countdown';
      this.count = COUNTDOWN_SECONDS;
    }
    this.sendInfo();
  }

  onLeave(client: Client): void {
    guard().disconnect((client.userData as { address?: string } | undefined)?.address);
    const slot = this.seats.findIndex((s) => s?.sessionId === client.sessionId);
    if (slot < 0) {
      this.sendInfo();
      return;
    }
    const inMatch = this.phase === 'playing' || this.phase === 'countdown' || this.phase === 'paused';
    if (inMatch) {
      const winner = (1 - slot) as 0 | 1;
      this.finish(this.pending ?? { ...this.tally('forfeit'), winner });
    }
    this.seats[slot] = null;
    const other = this.seats[1 - slot];
    if (other) {
      other.ready = false;
      other.rematch = false;
    }
    if (this.phase === 'lobby' || !other) this.toLobby();
    this.sendInfo();
  }

  private seatOf(client: Client): Seat | null {
    return this.seats.find((s) => s?.sessionId === client.sessionId) ?? null;
  }

  private toLobby(): void {
    this.phase = 'lobby';
    this.result = null;
    this.pending = null;
    for (const s of this.seats) if (s) s.ready = s.rematch = false;
  }

  private startMatch(): void {
    this.match++;
    this.world = new CombatWorld(Math.floor(Math.random() * 2 ** 31));
    this.world.respawns = this.rules.mode !== 'sudden';
    this.world.map = this.rules.map;
    this.seats.forEach((seat, slot) => {
      const s = seat!;
      s.ready = s.rematch = false;
      s.queue = [];
      s.ack = 0; // clients restart their sequence with each match
      s.silent = 0;
      this.world.add({ team: slot, name: s.loadout.name, aircraft: s.loadout.aircraft, position: SPAWNS[slot].position.clone(), heading: SPAWNS[slot].heading });
    });
    this.clockLeft = this.rules.minutes * 60;
    this.count = COUNTDOWN_SECONDS;
    this.aftermath = null;
    this.pending = null;
    this.result = null;
    this.events = [];
    this.phase = 'countdown';
    this.sendInfo();
  }

  private advance(seconds: number): void {
    if (this.phase === 'lobby' || this.phase === 'finished') return;
    this.accumulator += Math.min(seconds, 0.25);
    while (this.accumulator >= FIXED_DT) {
      this.accumulator -= FIXED_DT;
      this.tick();
    }
  }

  private tick(): void {
    this.ticks++;
    if (this.phase === 'countdown') {
      this.count -= FIXED_DT;
      this.consumeInputs(); // acknowledged but the world stays frozen
      if (this.count <= 0) {
        this.phase = 'playing';
        this.count = 0;
        this.sendInfo();
      }
    } else if (this.phase === 'paused') {
      this.count = Math.max(0, (this.dropDeadline - Date.now()) / 1000);
    } else if (this.phase === 'playing') {
      this.consumeInputs();
      this.world.step(FIXED_DT);
      for (const e of this.world.drain()) this.events.push(encodeEvent(e, this.ticks));
      this.referee();
    } else {
      return;
    }
    if (this.ticks % SNAPSHOT_EVERY === 0) this.sendSnapshot();
  }

  /** One input per player per tick, so nobody can fly faster by sending more. */
  private consumeInputs(): void {
    this.seats.forEach((seat, slot) => {
      const fighter = this.world.fighters[slot];
      if (!seat || !fighter) return;
      // After a network hiccup, drop the backlog but keep one-shot presses.
      let missile = false;
      let flare = false;
      while (seat.queue.length > MAX_QUEUE) {
        const old = seat.queue.shift()!;
        missile ||= old.m;
        flare ||= old.fl;
      }
      const input = seat.queue.shift();
      if (!input) {
        if (++seat.silent > STALE_AFTER) fighter.triggers = { fire: false, missile: false, flare: false };
        return;
      }
      seat.silent = 0;
      seat.ack = input.s;
      inputToControls(input, fighter.controls);
      fighter.triggers.fire = input.f;
      fighter.triggers.missile = input.m || missile;
      fighter.triggers.flare = input.fl || flare;
      this.world.rewind.set(fighter.id, Math.max(0, Math.min(MAX_REWIND, this.ticks - input.v)));
    });
  }

  /** A point is each loss by the opponent, however they came to grief. */
  private score(): [number, number] {
    const [a, b] = this.world.fighters;
    return [b?.deaths ?? 0, a?.deaths ?? 0];
  }

  private tally(reason: MatchResult['reason']): MatchResult {
    const score = this.score();
    const [a, b] = this.world.fighters;
    let winner: 0 | 1 | null = score[0] > score[1] ? 0 : score[1] > score[0] ? 1 : null;
    if (winner === null && a && b && Math.round(a.damageDealt) !== Math.round(b.damageDealt)) {
      winner = a.damageDealt > b.damageDealt ? 0 : 1;
    }
    return {
      winner,
      reason,
      score,
      stats: this.world.fighters.map((f) => ({
        kills: f.kills,
        deaths: f.deaths,
        accuracy: f.shots ? Math.min(1, f.hits / f.shots) : null,
        damage: Math.round(f.damageDealt),
      })),
      ranked: null,
    };
  }

  private referee(): void {
    if (this.aftermath !== null) {
      this.aftermath -= FIXED_DT;
      if (this.aftermath <= 0) this.finish(this.pending!);
      return;
    }
    this.clockLeft = Math.max(0, this.clockLeft - FIXED_DT);
    const score = this.score();
    const decided = Math.max(...score) >= this.rules.kills;
    if (decided || this.clockLeft <= 0) {
      this.pending = this.tally(decided ? 'score' : 'time');
      this.aftermath = decided ? AFTERMATH : 0;
    }
  }

  private finish(result: MatchResult): void {
    this.result = { ...result, ranked: this.isPrivate ? null : this.rate(result) };
    this.pending = null;
    this.aftermath = null;
    this.phase = 'finished';
    this.sendSnapshot();
    this.sendInfo();
  }

  /** Ranked rooms: move both pilots' ratings. Guests without an id are not rated. */
  private rate(result: MatchResult): (RankChange | null)[] | null {
    const [a, b] = this.seats;
    if (!a?.pilot || !b?.pilot || a.pilot === b.pilot) return null;
    const db = store();
    const ra = db.cached(a.pilot);
    const rb = db.cached(b.pilot);
    if (!ra || !rb) return null; // the database was unreachable: play on, unrated
    const records = [ra, rb];
    const before = records.map((r) => r.rating);
    const scoreA = result.winner === 0 ? 1 : result.winner === 1 ? 0 : 0.5;
    const after = rate(records[0], records[1], scoreA);
    const changes = records.map((r, slot) => {
      const seat = this.seats[slot]!;
      const stats = result.stats[slot];
      r.name = seat.loadout.name;
      r.rating = after[slot];
      r.matches++;
      if (result.winner === slot) r.wins++;
      else if (result.winner === null) r.draws++;
      else r.losses++;
      r.kills += stats?.kills ?? 0;
      r.deaths += stats?.deaths ?? 0;
      r.updated = Date.now();
      return { before: before[slot], after: r.rating, rank: rankFor(r.rating, r.matches), matches: r.matches };
    });
    db.save(a.pilot);
    db.save(b.pilot);
    return changes;
  }

  private sendSnapshot(): void {
    if (this.world.fighters.length < 2) return;
    const snapshot: Snapshot = {
      k: this.ticks,
      match: this.match,
      phase: this.phase,
      count: this.count,
      clock: this.clockLeft,
      score: this.score(),
      ack: [this.seats[0]?.ack ?? 0, this.seats[1]?.ack ?? 0],
      f: this.world.fighters.map(encodeFighter),
      m: encodeMissiles(this.world),
      fl: encodeFlares(this.world),
      e: this.events,
    };
    this.events = [];
    this.broadcast('snap', snapshot);
  }

  private sendInfo(only?: Client): void {
    const players = this.seats.flatMap((s, slot) =>
      s ? [{ ...s.loadout, slot: slot as 0 | 1, ready: s.ready, connected: s.connected, rematch: s.rematch, ping: s.ping }] : [],
    );
    for (const client of only ? [only] : this.clients) {
      const slot = this.seats.findIndex((s) => s?.sessionId === client.sessionId);
      const info: RoomInfo = {
        protocol: PROTOCOL,
        phase: this.phase,
        code: this.isPrivate ? this.roomId : null,
        rules: this.rules,
        players,
        spectators: this.clients.length - this.clients.filter((c) => this.seatOf(c)).length,
        match: this.match,
        result: this.result,
        you: { slot: slot < 0 ? null : (slot as 0 | 1) },
      };
      client.send('room', info);
    }
  }
}

export class PrivateRoom extends MatchRoom {
  protected override isPrivate = true;
}
