// All sound is synthesized here: no audio files, no licences to track.
// Three independently adjustable buses: effects, engine (with wind) and music.

export interface Volumes {
  effects: number;
  engine: number;
  music: number;
}

export interface EngineState {
  throttle: number; // 0..1
  boost: boolean;
  speed: number; // m/s
  cockpit: boolean;
  on: boolean; // false in menus or while the aircraft is gone
}

export type MusicMood = 'menu' | 'flight' | 'off';

/** D minor, B flat, F, C: one bar each. Semitones above D2 (73.4 Hz). */
const CHORDS = [
  [0, 12, 15, 19],
  [-4, 8, 12, 15],
  [3, 15, 19, 22],
  [-2, 10, 14, 17],
];
const BAR = 4; // seconds
const note = (semitones: number) => 73.42 * 2 ** (semitones / 12);

interface Engine {
  tone: BiquadFilterNode;
  roar: GainNode;
  roarFilter: BiquadFilterNode;
  whine: GainNode;
  whineA: OscillatorNode;
  whineB: OscillatorNode;
  burner: GainNode;
  wind: GainNode;
  windFilter: BiquadFilterNode;
}

export class Sfx {
  private ctx: BaseAudioContext | null = null;
  private fx!: GainNode;
  private engineBus!: GainNode;
  private musicBus!: GainNode;
  private noise!: AudioBuffer;
  private engineNodes!: Engine;
  private volumes: Volumes = { effects: 0.7, engine: 0.6, music: 0.5 };
  private mood: MusicMood = 'off';
  private nextBar = 0;
  private bar = 0;
  private scheduler: ReturnType<typeof setInterval> | undefined;
  private last = new Map<string, number>();

  /** Pass a context only to render offline (tests); otherwise call unlock(). */
  constructor(context?: BaseAudioContext) {
    if (context) this.build(context);
  }

  /** Must be called from a user gesture (browser autoplay rules). Safe to repeat. */
  unlock(): void {
    if (!this.ctx) {
      try {
        this.build(new AudioContext());
      } catch {
        return;
      }
      this.scheduler = setInterval(() => this.schedule(), 250);
    }
    if (this.ctx instanceof AudioContext && this.ctx.state === 'suspended' && !document.hidden) void this.ctx.resume();
  }

  /** Silence a hidden tab. */
  setHidden(hidden: boolean): void {
    if (!(this.ctx instanceof AudioContext)) return;
    if (hidden) void this.ctx.suspend();
    else void this.ctx.resume();
  }

  dispose(): void {
    clearInterval(this.scheduler);
    if (this.ctx instanceof AudioContext) void this.ctx.close();
    this.ctx = null;
  }

  private build(ctx: BaseAudioContext): void {
    this.ctx = ctx;
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -10;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.003;
    limiter.connect(ctx.destination);
    const bus = (volume: number) => {
      const g = ctx.createGain();
      g.gain.value = volume;
      g.connect(limiter);
      return g;
    };
    this.fx = bus(this.volumes.effects);
    this.engineBus = bus(this.volumes.engine);
    this.musicBus = bus(this.volumes.music);

    this.noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate);
    const data = this.noise.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    this.engineNodes = this.buildEngine(ctx);
  }

  private buildEngine(ctx: BaseAudioContext): Engine {
    const tone = ctx.createBiquadFilter();
    tone.type = 'lowpass';
    tone.frequency.value = 9000;
    tone.connect(this.engineBus);
    const layer = (type: BiquadFilterType, frequency: number, q = 0.7) => {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = type;
      filter.frequency.value = frequency;
      filter.Q.value = q;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      src.connect(filter).connect(gain).connect(tone);
      src.start(0, Math.random());
      return { filter, gain };
    };
    const roar = layer('lowpass', 300);
    const burner = layer('lowpass', 170, 4);
    const wind = layer('bandpass', 900, 0.5);
    const whine = ctx.createGain();
    whine.gain.value = 0;
    const whineFilter = ctx.createBiquadFilter();
    whineFilter.type = 'lowpass';
    whineFilter.frequency.value = 1400;
    whine.connect(whineFilter).connect(tone);
    const osc = (type: OscillatorType) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = 110;
      o.connect(whine);
      o.start();
      return o;
    };
    return {
      tone,
      roar: roar.gain,
      roarFilter: roar.filter,
      whine,
      whineA: osc('sawtooth'),
      whineB: osc('triangle'),
      burner: burner.gain,
      wind: wind.gain,
      windFilter: wind.filter,
    };
  }

  setVolumes(v: Volumes): void {
    this.volumes = v;
    if (!this.ctx) return;
    this.fx.gain.value = v.effects;
    this.engineBus.gain.value = v.engine;
    this.musicBus.gain.value = v.music;
  }

  /** Call every frame. */
  engine(s: EngineState): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const e = this.engineNodes;
    const t = ctx.currentTime;
    const set = (param: AudioParam, value: number, glide = 0.08) => param.setTargetAtTime(value, t, glide);
    const on = s.on ? 1 : 0;
    const air = Math.min(1, s.speed / 420);
    set(e.roar.gain, on * (0.12 + s.throttle * 0.3));
    set(e.roarFilter.frequency, 220 + s.throttle * 650 + (s.boost ? 500 : 0));
    set(e.whine.gain, on * (0.012 + s.throttle * 0.022));
    set(e.whineA.frequency, 90 + s.throttle * 190, 0.25);
    set(e.whineB.frequency, (90 + s.throttle * 190) * 2.02, 0.25);
    set(e.burner.gain, on * (s.boost ? 0.85 : 0), 0.15);
    set(e.wind.gain, on * air * air * 0.3);
    set(e.windFilter.frequency, 500 + air * 2200);
    set(e.tone.frequency, s.cockpit ? 1300 : 9000);
  }

  // ---- music --------------------------------------------------------------

  setMusic(mood: MusicMood): void {
    if (mood === this.mood) return;
    this.mood = mood;
    if (this.ctx) this.nextBar = Math.max(this.nextBar, this.ctx.currentTime + 0.1);
  }

  /** Queue bars up to `horizon` seconds ahead. */
  schedule(horizon = 1.5): void {
    const ctx = this.ctx;
    if (!ctx || this.mood === 'off' || this.volumes.music <= 0) return;
    if (this.nextBar < ctx.currentTime) this.nextBar = ctx.currentTime + 0.05;
    while (this.nextBar < ctx.currentTime + horizon) {
      this.playBar(ctx, this.nextBar, CHORDS[this.bar++ % CHORDS.length]);
      this.nextBar += BAR;
    }
  }

  private voice(
    ctx: BaseAudioContext, type: OscillatorType, frequency: number, start: number, length: number,
    peak: number, attack: number, destination: AudioNode,
  ): void {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.value = frequency;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, start);
    g.gain.linearRampToValueAtTime(peak, start + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, start + length);
    o.connect(g).connect(destination);
    o.start(start);
    o.stop(start + length + 0.05);
  }

  private playBar(ctx: BaseAudioContext, at: number, chord: number[]): void {
    const menu = this.mood === 'menu';
    const soft = ctx.createBiquadFilter();
    soft.type = 'lowpass';
    soft.frequency.value = menu ? 1100 : 600;
    soft.connect(this.musicBus);
    const level = menu ? 1 : 0.45;
    for (const n of chord.slice(1)) {
      this.voice(ctx, 'sawtooth', note(n) * 1.003, at, BAR + 1.2, 0.028 * level, 1.1, soft);
      this.voice(ctx, 'sawtooth', note(n) * 0.997, at, BAR + 1.2, 0.028 * level, 1.1, soft);
    }
    this.voice(ctx, 'sine', note(chord[0]), at, BAR, 0.16 * level, 0.08, this.musicBus);
    if (!menu) return;
    for (let i = 0; i < 8; i++) {
      const n = chord[1 + (i % 3)] + (i > 3 ? 24 : 12);
      this.voice(ctx, 'triangle', note(n), at + i * (BAR / 8), 0.42, 0.05, 0.012, this.musicBus);
    }
    // a slow heartbeat under the theme
    for (let i = 0; i < 4; i++) this.voice(ctx, 'sine', 52, at + i * (BAR / 4), 0.22, 0.14, 0.005, this.musicBus);
  }

  // ---- one-shots ----------------------------------------------------------

  private ready(key: string, gap: number): BaseAudioContext | null {
    const ctx = this.ctx;
    if (!ctx || this.volumes.effects <= 0) return null;
    if (ctx instanceof AudioContext && ctx.state !== 'running') return null;
    if (ctx.currentTime - (this.last.get(key) ?? -1) < gap) return null;
    this.last.set(key, ctx.currentTime);
    return ctx;
  }

  private envelope(ctx: BaseAudioContext, gain: number, duration: number, delay = 0): GainNode {
    const g = ctx.createGain();
    const t = ctx.currentTime + delay;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    g.connect(this.fx);
    return g;
  }

  private burst(ctx: BaseAudioContext, gain: number, duration: number, from: number, to: number, type: BiquadFilterType = 'lowpass'): void {
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.setValueAtTime(from, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(to, ctx.currentTime + duration);
    src.connect(filter).connect(this.envelope(ctx, gain, duration));
    src.start(0, Math.random() * 0.5);
    src.stop(ctx.currentTime + duration + 0.05);
  }

  private tone(ctx: BaseAudioContext, wave: OscillatorType, from: number, to: number, gain: number, duration: number, delay = 0): void {
    const osc = ctx.createOscillator();
    osc.type = wave;
    const t = ctx.currentTime + delay;
    osc.frequency.setValueAtTime(from, t);
    osc.frequency.exponentialRampToValueAtTime(to, t + duration);
    osc.connect(this.envelope(ctx, gain, duration, delay));
    osc.start(t);
    osc.stop(t + duration + 0.05);
  }

  /** `near` is 1 for your own aircraft, falling toward 0 with distance. */
  cannon(near: number): void {
    const ctx = this.ready(near > 0.9 ? 'gun' : 'gun-far', 0.06);
    if (!ctx) return;
    this.burst(ctx, 0.36 * near, 0.07, 2600, 500);
    this.tone(ctx, 'square', 150, 60, 0.11 * near, 0.06);
  }

  launch(near: number): void {
    const ctx = this.ready('launch', 0.1);
    if (ctx) this.burst(ctx, 0.45 * near, 0.9, 500, 3200, 'bandpass');
  }

  explosion(near: number): void {
    const ctx = this.ready('boom', 0.08);
    if (!ctx) return;
    this.burst(ctx, 0.9 * near, 1.4, 1800, 60);
    this.tone(ctx, 'sine', 90, 30, 0.6 * near, 0.8);
  }

  /** Rumble arriving after a strike `distance` metres away. */
  thunder(distance: number): void {
    const ctx = this.ready('thunder', 1.5);
    if (!ctx) return;
    const delay = Math.min(5, distance / 340);
    const loud = Math.max(0.15, Math.min(0.7, 1800 / distance));
    for (const [gain, duration, from, start] of [[loud, 2.8, 700, 0], [loud * 0.7, 3.6, 260, 0.35]]) {
      const src = ctx.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      const t = ctx.currentTime + delay + start;
      filter.frequency.setValueAtTime(from, t);
      filter.frequency.exponentialRampToValueAtTime(55, t + duration);
      src.connect(filter).connect(this.envelope(ctx, gain, duration, delay + start));
      src.start(t, Math.random());
      src.stop(t + duration + 0.05);
    }
  }

  /** Short rising chime: level up or achievement. */
  reward(): void {
    const ctx = this.ready('reward', 0.5);
    if (!ctx) return;
    [523, 659, 784, 1047].forEach((f, i) => this.tone(ctx, 'triangle', f, f, 0.13, 0.35, i * 0.08));
  }

  flare(): void {
    const ctx = this.ready('flare', 0.2);
    if (ctx) this.burst(ctx, 0.25, 0.35, 5000, 1500, 'highpass');
  }

  hitConfirm(): void {
    const ctx = this.ready('hit', 0.07);
    if (ctx) this.tone(ctx, 'triangle', 1900, 1500, 0.18, 0.05);
  }

  damaged(): void {
    const ctx = this.ready('hurt', 0.1);
    if (!ctx) return;
    this.burst(ctx, 0.35, 0.18, 900, 120);
    this.tone(ctx, 'sawtooth', 120, 50, 0.2, 0.15);
  }

  kill(): void {
    const ctx = this.ready('kill', 0.3);
    if (!ctx) return;
    [660, 880, 1320].forEach((f, i) => this.tone(ctx, 'triangle', f, f, 0.18, 0.16, i * 0.09));
  }

  /** Called every frame while the condition holds; the gap sets the rhythm. */
  locking(): void {
    const ctx = this.ready('locking', 0.22);
    if (ctx) this.tone(ctx, 'sine', 900, 900, 0.09, 0.07);
  }

  locked(): void {
    const ctx = this.ready('locked', 0.11);
    if (ctx) this.tone(ctx, 'sine', 1300, 1300, 0.09, 0.07);
  }

  incoming(): void {
    const ctx = this.ready('incoming', 0.16);
    if (ctx) this.tone(ctx, 'square', 620, 940, 0.12, 0.09);
  }

  /** Stall and terrain warning. */
  caution(): void {
    const ctx = this.ready('caution', 0.7);
    if (!ctx) return;
    this.tone(ctx, 'square', 440, 440, 0.07, 0.14);
    this.tone(ctx, 'square', 350, 350, 0.07, 0.14, 0.17);
  }

  denied(): void {
    const ctx = this.ready('denied', 0.25);
    if (ctx) this.tone(ctx, 'square', 180, 140, 0.1, 0.1);
  }

  hover(): void {
    const ctx = this.ready('hover', 0.05);
    if (ctx) this.tone(ctx, 'sine', 2200, 2000, 0.025, 0.035);
  }

  click(): void {
    const ctx = this.ready('click', 0.05);
    if (!ctx) return;
    this.tone(ctx, 'triangle', 700, 1100, 0.09, 0.07);
    this.burst(ctx, 0.04, 0.04, 6000, 3000, 'highpass');
  }

  countdown(go: boolean): void {
    const ctx = this.ready('count', 0.3);
    if (ctx) this.tone(ctx, 'sine', go ? 1320 : 660, go ? 1320 : 660, 0.22, go ? 0.5 : 0.18);
  }

  victory(): void {
    const ctx = this.ready('end', 1);
    if (!ctx) return;
    [0, 4, 7, 12].forEach((n, i) => this.tone(ctx, 'triangle', 293.66 * 2 ** (n / 12), 293.66 * 2 ** (n / 12), 0.2, 0.5, i * 0.12));
    for (const n of [0, 4, 7, 12]) this.tone(ctx, 'sawtooth', 146.83 * 2 ** (n / 12), 146.83 * 2 ** (n / 12), 0.045, 1.8, 0.5);
  }

  defeat(): void {
    const ctx = this.ready('end', 1);
    if (!ctx) return;
    [7, 3, 0, -5].forEach((n, i) => this.tone(ctx, 'triangle', 293.66 * 2 ** (n / 12), 293.66 * 2 ** (n / 12), 0.18, 0.6, i * 0.2));
    for (const n of [0, 3, 7]) this.tone(ctx, 'sawtooth', 73.42 * 2 ** (n / 12), 73.42 * 2 ** (n / 12), 0.06, 2.2, 0.7);
  }
}
