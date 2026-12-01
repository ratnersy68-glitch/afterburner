// Offline flight session (free flight and AI practice). The CombatWorld is the
// source of truth; this class feeds it input and draws it, interpolated.
import * as THREE from 'three';
import type { Difficulty } from '../shared/ai';
import type { CombatEvent, CombatWorld, Fighter } from '../shared/combat';
import { createState, FIXED_DT } from '../shared/flight';
import { ARENA_RADIUS, homewardHeading, type MapId } from '../shared/terrain';
import { AircraftModel } from './aircraft/model';
import { Sfx } from './audio';
import { CameraRig, type CameraMode } from './camera';
import { CombatFx } from './fx/combatFx';
import { Exhaust, SpeedStreaks, WingTrails } from './fx/jetFx';
import { Input } from './input';
import type { OnlineSession } from './net/onlineSession';
import { Hangar } from './scenes/hangar';
import { Showcase } from './scenes/showcase';
import { LocalSession, OFFLINE_SPAWN, type BanditSetup, type Session } from './session';
import { loadSettings, type Quality, type Settings } from './settings';
import { CombatHud } from './ui/combatHud';
import { Hud } from './ui/hud';
import { World } from './world/world';
import { TRAILS } from '../shared/cosmetics';
import { Profile } from './profile';
import { groundAt } from '../shared/terrain';

const PIXEL_RATIO: Record<Quality, number> = { low: 0.75, medium: 1, high: 1.5, ultra: 2 };
const WORLD_UP = new THREE.Vector3(0, 1, 0);
const BANDITS = ['Vulkan', 'Kestrel', 'Marlin'];
const BANDIT_AIRCRAFT = ['su30', 'f16', 'f18'];

/** How one aircraft looks: model, paint and the cosmetics others can see. */
export interface Look {
  aircraft: string;
  paint: string;
  decal?: string;
  trail?: string;
  lod?: boolean;
}

export interface Sortie extends Look {
  bandits: number; // 0..3
  difficulty: Difficulty;
  map: MapId;
}

/** Menu backdrop, hangar, or a flight/match (which may have a menu over it). */
export type Stage = 'showcase' | 'hangar' | 'match';

/** What the renderer keeps for one aircraft in the world. */
interface Visual {
  fighterId: number;
  model: AircraftModel;
  low: AircraftModel | null;
  exhaust: Exhaust;
  trails: WingTrails;
  prevPos: THREE.Vector3;
  prevQuat: THREE.Quaternion;
  pos: THREE.Vector3;
  quat: THREE.Quaternion;
  lives: number;
}

export class Game {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(62, 1, 1, 90000);
  readonly input: Input;
  readonly rig = new CameraRig(this.camera);
  readonly hud = new Hud();
  readonly sfx = new Sfx();
  readonly profile = new Profile();
  private combatHud = new CombatHud();
  settings: Settings = loadSettings();
  running = false; // false while a menu is open: the world holds still
  session: Session | null = null;
  /** Set by the menu: network latency readout for online matches. */
  latency: () => number = () => 0;
  private visuals = new Map<number, Visual>();
  private fx: CombatFx;
  private world: World;
  private streaks = new SpeedStreaks();
  private aim = new THREE.Vector3(0, 0, -1);
  private stick = new THREE.Vector2();
  private accumulator = 0;
  private last = 0;
  private time = 0;
  private scale = 1; // dynamic resolution factor
  private viewShift = 0;
  private frames = 0;
  private frameTime = 0;
  private smokeClock = 0;
  private message = document.getElementById('hud-message')!;
  private sortie: Sortie | null = null;
  private bandits: BanditSetup[] = [];
  private loadToken = 0;
  private killCam: { at: THREE.Vector3; mode: CameraMode } | null = null;
  private missileReady: Promise<void>;
  stage: Stage = 'showcase';
  /** Pixels covered by menu panels at the left and right edges. */
  covered = { left: 0, right: 0 };
  private hangar: Hangar;
  private showcase: Showcase;
  private preview: AircraftModel | null = null;
  private previewKey = '';
  private previewToken = 0;
  private intro: CameraMode | null = null;
  private victory: number | null = null;
  private lastCount = 0;
  private lastPhase = '';

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: this.settings.quality !== 'low', powerPreference: 'high-performance' });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.input = new Input(canvas, () => this.settings);
    this.world = new World(this.scene, this.renderer);
    this.world.setMap('cloudnine');
    this.world.onThunder = (d) => this.sfx.thunder(d);
    this.fx = new CombatFx(this.scene);
    this.scene.add(this.streaks.lines);
    this.hangar = new Hangar(this.renderer, canvas);
    this.showcase = new Showcase(this.scene);
    document.addEventListener('visibilitychange', () => this.sfx.setHidden(document.hidden));
    addEventListener('resize', () => this.resize());
    this.applySettings();
    this.missileReady = this.fx.loadMissile('models/weapons/missile_short.glb');
    this.profile.onNotice = (n) => {
      if (n.kind === 'xp') this.combatHud.announce(n.text, false);
      else {
        this.combatHud.announce(n.text, true);
        this.sfx.reward();
      }
    };
  }

  get combat(): CombatWorld {
    return this.session!.world;
  }

  private get me(): Fighter | null {
    return this.session?.me ?? null;
  }

  private get online(): OnlineSession | null {
    return this.session?.online ? (this.session as OnlineSession) : null;
  }

  /** The followed aircraft's flight state (used by automated checks). */
  get state() {
    return this.me?.state ?? createState(OFFLINE_SPAWN);
  }

  applySettings(): void {
    this.world.setDetail(this.settings.quality, this.settings.cloudDensity);
    this.fx.setQuality(this.settings.quality);
    const { effectsVolume: effects, engineVolume: engine, musicVolume: music } = this.settings;
    this.sfx.setVolumes({ effects, engine, music });
    this.scale = 1;
    this.resize();
  }

  private resize(): void {
    const ratio = Math.min(devicePixelRatio, PIXEL_RATIO[this.settings.quality]) * this.scale;
    this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(innerWidth, innerHeight, false);
    this.camera.aspect = innerWidth / Math.max(1, innerHeight);
    this.viewShift = 0;
    this.camera.clearViewOffset();
    this.camera.updateProjectionMatrix();
    this.hangar?.resize(innerWidth, innerHeight);
  }

  // ---- menu backdrop and hangar ---------------------------------------------

  /** Show a menu stage. The previewed aircraft moves between the two. */
  setStage(stage: Stage): void {
    if (stage === this.stage) return;
    this.stage = stage;
    this.hangar.active = stage === 'hangar';
    if (stage !== 'match') this.endMatch();
    this.placePreview();
  }

  /** Load only the aircraft being looked at; a newer choice cancels an older one. */
  async setPreview(aircraft: string, paint: string, decal = this.profile.cosmetics.decal): Promise<void> {
    const key = `${aircraft}/${paint}/${decal}`;
    if (key === this.previewKey && this.preview) return;
    const token = ++this.previewToken;
    const model = await AircraftModel.load(aircraft, { paint, decal });
    if (token !== this.previewToken) {
      model.dispose();
      return;
    }
    this.showcase.release();
    this.preview?.dispose();
    this.preview = model;
    this.previewKey = key;
    this.placePreview();
  }

  private placePreview(): void {
    this.showcase.release();
    this.preview?.root.removeFromParent();
    if (!this.preview) return;
    if (this.stage === 'showcase') this.showcase.show(this.preview);
    else if (this.stage === 'hangar') this.hangar.show(this.preview);
  }

  /** Throw away the flight or match on screen. */
  private endMatch(): void {
    ++this.loadToken;
    for (const v of this.visuals.values()) this.disposeVisual(v);
    this.visuals.clear();
    this.session = null;
    this.killCam = null;
    this.intro = this.victory = null;
    this.running = false;
    this.fx.clear();
    this.combatHud.reset();
    this.rig.mode = 'chase';
    this.rig.cineReach = 1;
  }

  /** Orbit the winner while the results are up. */
  celebrate(fighterId: number): void {
    if (this.victory === fighterId || !this.visuals.has(fighterId)) return;
    this.victory = fighterId;
    this.killCam = null;
    this.rig.cineReach = 1;
    this.rig.mode = 'cinematic';
    this.rig.frameFront();
    this.rig.reset();
    this.message.textContent = '';
  }

  /** Load the aircraft needed for this sortie and build a fresh world. */
  async prepare(sortie: Sortie): Promise<void> {
    const bandits: BanditSetup[] = Array.from({ length: sortie.bandits }, (_, i) => ({ id: BANDIT_AIRCRAFT[i], name: `${BANDITS[i]} ${i + 1}` }));
    await this.build(
      [sortie, ...bandits.map((b) => ({ aircraft: b.id, paint: 'ember', lod: true }))],
      () => {
        this.sortie = sortie;
        this.bandits = bandits;
        this.session = new LocalSession(sortie.aircraft, bandits, sortie.difficulty, sortie.map);
      },
      sortie.map,
    );
  }

  /** Show an online match. `looks` are in fighter order. */
  async enterMatch(session: OnlineSession, looks: Look[]): Promise<void> {
    await this.build(looks.map((l) => ({ ...l, lod: true })), () => {
      this.session = session;
    }, session.world.map);
    if (this.session !== session) return;
    this.lastPhase = '';
    this.lastCount = 0;
    // open on a cinematic pass while the countdown runs
    if (session.phase === 'countdown') {
      this.intro = this.rig.mode;
      this.rig.mode = 'cinematic';
      this.rig.frameFront();
      this.rig.reset();
    }
  }

  /**
   * Only the aircraft in play are loaded. `adopt` swaps the session in once they
   * are ready; a newer request cancels an older one.
   */
  private async build(looks: Look[], adopt: () => void, map: MapId): Promise<void> {
    const token = ++this.loadToken;
    const loaded = await Promise.all(
      looks.map(async (l, i) => {
        const [model, low] = await Promise.all([
          AircraftModel.load(l.aircraft, { paint: l.paint, decal: l.decal }),
          // the first aircraft is normally the one the camera sits on
          l.lod && i > 0 ? AircraftModel.load(l.aircraft, { paint: l.paint, decal: l.decal, lod: true }) : null,
        ]);
        return { model, low, trail: TRAILS[l.trail ?? 'white']?.color };
      }),
    );
    await this.missileReady;
    const stale = () => {
      if (token === this.loadToken) return false;
      for (const o of loaded) {
        o.model.dispose();
        o.low?.dispose();
      }
      return true;
    };
    if (stale()) return;
    // Build the map and compile every shader now, behind the loading screen,
    // so the first seconds of the fight do not stutter on slow machines.
    this.world.setMap(map);
    const staging = new THREE.Group();
    staging.visible = false;
    for (const o of loaded) staging.add(o.model.root, ...(o.low ? [o.low.root] : []));
    this.scene.add(staging);
    await this.renderer.compileAsync(this.scene, this.camera).catch(() => {});
    staging.removeFromParent();
    for (const o of loaded) {
      o.model.root.removeFromParent();
      o.low?.root.removeFromParent();
    }
    if (stale()) return;

    this.stage = 'match';
    this.hangar.active = false;
    this.placePreview();
    this.rig.map = this.hud.map = map;
    for (const v of this.visuals.values()) this.disposeVisual(v);
    this.visuals.clear();
    adopt();
    loaded.forEach((o, i) => this.addVisual(this.combat.fighters[i], o.model, o.low, o.trail));
    this.profile.resetStreak();
    if (!this.session!.spectating) this.profile.flewMap(map);
    this.resetView();
    // engine flames, trails and glows exist only now: compile those too
    await this.renderer.compileAsync(this.scene, this.camera).catch(() => {});
  }

  /** Start the same offline sortie again without reloading anything. */
  restart(): void {
    if (!this.sortie || this.session?.online) return;
    const visuals = [...this.visuals.values()];
    this.session = new LocalSession(this.sortie.aircraft, this.bandits, this.sortie.difficulty, this.sortie.map);
    this.visuals.clear();
    this.combat.fighters.forEach((f, i) => {
      const v = visuals[i];
      v.fighterId = f.id;
      v.lives = -1;
      this.visuals.set(f.id, v);
    });
    this.resetView();
  }

  private resetView(): void {
    this.accumulator = 0;
    if (this.me) this.aim.set(0, 0, -1).applyQuaternion(this.me.state.orientation);
    this.stick.set(0, 0);
    this.message.textContent = '';
    if (this.killCam) this.rig.mode = this.killCam.mode;
    this.killCam = null;
    this.rig.cineReach = 1;
    if (this.intro) this.rig.mode = this.intro;
    if (this.victory !== null) this.rig.mode = 'chase';
    this.intro = this.victory = null;
    this.fx.clear();
    this.combatHud.reset();
    for (const v of this.visuals.values()) {
      this.snapVisual(v);
      v.model.setCockpitView(false);
    }
    this.rig.reset();
  }

  private addVisual(f: Fighter, model: AircraftModel, low: AircraftModel | null, trail?: number): void {
    this.scene.add(model.root);
    if (low) this.scene.add(low.root);
    const v: Visual = {
      fighterId: f.id,
      model,
      low,
      exhaust: new Exhaust(model),
      trails: new WingTrails(this.scene, model, trail),
      prevPos: new THREE.Vector3(),
      prevQuat: new THREE.Quaternion(),
      pos: new THREE.Vector3(),
      quat: new THREE.Quaternion(),
      lives: -1,
    };
    this.visuals.set(f.id, v);
  }

  private snapVisual(v: Visual): void {
    const f = this.combat.fighter(v.fighterId)!;
    v.prevPos.copy(f.state.position);
    v.pos.copy(f.state.position);
    v.prevQuat.copy(f.state.orientation);
    v.quat.copy(f.state.orientation);
    v.lives = f.lives;
    v.trails.clear();
  }

  private disposeVisual(v: Visual): void {
    v.trails.dispose();
    v.exhaust.dispose();
    v.model.dispose();
    v.low?.dispose();
  }

  start(): void {
    this.renderer.setAnimationLoop((t) => this.frame(t));
  }

  /** Mouse motion moves the aim point (mouse-aim) or a self-centring stick. */
  private gatherControls(dt: number): void {
    const me = this.me!;
    const s = this.settings;
    const input = this.input;
    const c = me.controls;
    const pad = input.gamepad();
    const key = (neg: Parameters<Input['held']>[0], pos: Parameters<Input['held']>[0]) =>
      (input.held(pos) ? 1 : 0) - (input.held(neg) ? 1 : 0);

    const rate = (key('throttleDown', 'throttleUp') + pad.throttle) * 0.55;
    c.throttle = THREE.MathUtils.clamp(c.throttle + rate * dt, 0, 1);
    c.boost = input.held('boost') || pad.boost;
    c.assist = s.assist;

    me.triggers.fire = input.mouseButton(0) || input.held('fire') || pad.fire;
    const missile = input.mouseButton(2) || input.held('missile') || pad.missile;
    if (missile && !me.triggers.missile && me.alive && (me.lock < 1 || me.missiles === 0)) this.sfx.denied();
    me.triggers.missile = missile;
    me.triggers.flare = input.held('flare') || pad.flare;

    const keyPitch = key('pitchDown', 'pitchUp') + pad.pitch;
    const keyRoll = key('rollLeft', 'rollRight') + pad.roll;
    const keyYaw = key('yawLeft', 'yawRight') + pad.yaw;

    const mx = input.mouseX * 0.0016 * s.sensitivity;
    const my = input.mouseY * 0.0016 * s.sensitivity * (s.invertY ? -1 : 1);
    const nose = new THREE.Vector3(0, 0, -1).applyQuaternion(me.state.orientation);
    const cursor = input.cursorStick();

    if (cursor && s.controlMode === 'aim') {
      // Embedded without mouse capture: the cursor says where to go relative to
      // the horizon. Sideways turns from the current heading, up/down sets the
      // climb angle, the centre flies level.
      const [sx, sy] = cursor;
      const heading = Math.atan2(nose.x, -nose.z) + sx * 1.0 * Math.min(1.5, s.sensitivity);
      const pitch = -sy * (s.invertY ? -1 : 1) * 1.25;
      this.aim.set(Math.cos(pitch) * Math.sin(heading), Math.sin(pitch), -Math.cos(pitch) * Math.cos(heading));
      if (Math.abs(keyPitch) > 0.15 || Math.abs(keyYaw) > 0.15) this.aim.copy(nose);
      const home = this.homeward(nose);
      if (home) this.aim.copy(home);
      c.aim = this.aim;
      c.pitch = keyPitch;
      c.roll = keyRoll;
      c.yaw = keyYaw;
    } else if (cursor) {
      // direct stick, unlocked: the cursor is the stick
      c.aim = null;
      c.pitch = THREE.MathUtils.clamp(keyPitch + cursor[1] * (s.invertY ? -1 : 1), -1, 1);
      c.roll = THREE.MathUtils.clamp(keyRoll + cursor[0], -1, 1);
      c.yaw = keyYaw;
      const home = this.homeward(nose);
      if (home) {
        c.aim = home;
        c.pitch = c.roll = c.yaw = 0;
      }
      this.aim.copy(nose);
    } else if (s.controlMode === 'aim') {
      // Rotate the aim point about the camera's own axes so the mouse feels the same at any attitude.
      const camUp = new THREE.Vector3(0, 1, 0).applyQuaternion(this.camera.quaternion);
      const camRight = new THREE.Vector3(1, 0, 0).applyQuaternion(this.camera.quaternion);
      if (this.rig.mode === 'cinematic') {
        camUp.set(0, 1, 0).applyQuaternion(me.state.orientation);
        camRight.set(1, 0, 0).applyQuaternion(me.state.orientation);
      }
      this.aim.applyAxisAngle(camUp, -mx).applyAxisAngle(camRight, -my).normalize();

      // While a stick or keys fly the jet, the aim point rides with the nose.
      const manual = Math.abs(keyPitch) + Math.abs(keyRoll) + Math.abs(keyYaw) > 0.15;
      if (Math.abs(keyPitch) > 0.15 || Math.abs(keyYaw) > 0.15 || input.tapped('recenter')) this.aim.copy(nose);
      else if (manual) this.aim.lerp(nose, Math.min(1, dt * 3)).normalize();

      // Keep it within reach of the nose.
      const angle = nose.angleTo(this.aim);
      const limit = 1.25;
      if (angle > limit) this.aim.lerp(nose, 1 - limit / angle).normalize();

      // Outside the arena the aim is steered back toward the centre.
      const home = this.homeward(nose);
      if (home) this.aim.copy(home);
      c.aim = this.aim;
      c.pitch = keyPitch;
      c.roll = keyRoll;
      c.yaw = keyYaw;
    } else {
      // Virtual stick: mouse deflects, springs back gently.
      this.stick.x = THREE.MathUtils.clamp(this.stick.x + mx * 2.2, -1, 1);
      this.stick.y = THREE.MathUtils.clamp(this.stick.y + my * 2.2, -1, 1);
      this.stick.multiplyScalar(Math.exp(-dt * 1.6));
      c.aim = null;
      c.pitch = THREE.MathUtils.clamp(keyPitch + this.stick.y, -1, 1);
      c.roll = THREE.MathUtils.clamp(keyRoll + this.stick.x, -1, 1);
      c.yaw = keyYaw;
      const home = this.homeward(nose);
      if (home) {
        c.aim = home;
        c.pitch = c.roll = c.yaw = 0;
      }
      this.aim.copy(nose);
    }

    if ((input.tapped('camera') || pad.camera) && !this.killCam && !this.intro) this.rig.cycle();
    if (pad.pause) input.onPauseRequest();
    this.showBoard = input.held('scoreboard') || pad.scoreboard;
  }

  private showBoard = false;

  /** Menu open during a live match: hold course, release every trigger. */
  private idleControls(): void {
    const me = this.me!;
    me.triggers.fire = me.triggers.missile = me.triggers.flare = false;
    me.controls.boost = false;
    me.controls.pitch = me.controls.roll = me.controls.yaw = 0;
    this.showBoard = false;
  }

  private spectatorControls(): void {
    const input = this.input;
    const pad = input.gamepad();
    if (input.tapped('camera') || pad.camera) this.rig.cycle();
    if (pad.pause) input.onPauseRequest();
    const step = input.tapped('yawRight') ? 1 : input.tapped('yawLeft') ? -1 : 0;
    if (step) {
      const online = this.online!;
      online.follow(online.world.fighters.indexOf(online.me) + step);
      this.rig.reset();
      this.combatHud.reset();
    }
    this.showBoard = input.held('scoreboard') || pad.scoreboard;
  }

  /** Autopilot target while outside the combat area, otherwise null. */
  private homeward(nose: THREE.Vector3): THREE.Vector3 | null {
    const p = this.me!.state.position;
    if (Math.hypot(p.x, p.z) <= ARENA_RADIUS) return null;
    const [x, z] = homewardHeading(p.x, p.z, nose.x, nose.z);
    return new THREE.Vector3(x, 0, z);
  }

  private simulate(): void {
    for (const v of this.visuals.values()) {
      const f = this.combat.fighter(v.fighterId)!;
      v.prevPos.copy(f.state.position);
      v.prevQuat.copy(f.state.orientation);
    }
    for (const e of this.session!.tick()) this.handle(e);
  }

  /** Turn simulation events into sound, particles and HUD feedback. */
  private handle(e: CombatEvent): void {
    const me = this.me!;
    const near = (p: THREE.Vector3) => Math.min(1, 120 / (120 + p.distanceTo(this.camera.position) * 0.6));
    const name = (id: number | null) => this.combat.fighter(id)?.name ?? '';
    switch (e.type) {
      case 'shot':
        this.sfx.cannon(e.by === me.id ? 1 : near(e.position));
        break;
      case 'launch':
        this.sfx.launch(e.by === me.id ? 1 : near(this.combat.fighter(e.by)!.state.position));
        break;
      case 'flare':
        if (e.by === me.id) this.sfx.flare();
        break;
      case 'decoyed':
        if (e.target === me.id) {
          this.combatHud.announce('Missile decoyed', true);
          if (!this.session!.spectating) this.profile.decoyed();
        }
        break;
      case 'burst':
        this.fx.explosion(e.position, new THREE.Vector3(), false);
        this.sfx.explosion(near(e.position) * 0.5);
        break;
      case 'hit': {
        const target = this.combat.fighter(e.target)!;
        this.fx.sparks(e.position, target.state.velocity, e.weapon === 'missile' ? 24 : 6);
        if (e.by === me.id) {
          this.combatHud.confirmHit();
          this.sfx.hitConfirm();
        }
        if (e.target === me.id) {
          // direction of the attacker on screen, for the damage arc
          const from = this.combat.fighter(e.by)?.state.position ?? e.position;
          const local = from.clone().applyMatrix4(this.camera.matrixWorldInverse);
          this.combatHud.tookDamage(Math.atan2(local.x, local.y));
          this.sfx.damaged();
        }
        break;
      }
      case 'kill': {
        const victim = this.combat.fighter(e.victim)!;
        this.fx.explosion(e.position, victim.state.velocity, true);
        this.sfx.explosion(e.victim === me.id ? 1 : Math.max(0.25, near(e.position)));
        const how = { cannon: 'cannon', missile: 'missile', collision: 'collision', ground: 'terrain' }[e.weapon];
        const text = e.by === null
          ? `${name(e.victim)} flew into the ${e.weapon === 'ground' ? 'ground' : 'way'}`
          : `${name(e.by)} ▸ ${name(e.victim)}  (${how})`;
        this.combatHud.announce(text, e.by === me.id || e.victim === me.id);
        if (e.by === me.id && !this.session!.spectating) {
          // offline bandits pay XP at once; online kills are paid with the match
          this.profile.scored(e.weapon, this.combat.map, this.online ? null : (this.sortie?.difficulty ?? null));
        }
        if (e.victim === me.id && !this.session!.spectating) this.profile.shotDown();
        if (e.by === me.id) {
          this.sfx.kill();
          this.message.textContent = `${name(e.victim).toUpperCase()} DOWN`;
          setTimeout(() => {
            if (this.me?.alive) this.message.textContent = '';
          }, 2500);
        }
        if (e.victim === me.id) {
          this.killCam = { at: e.position.clone(), mode: this.rig.mode };
          this.rig.mode = 'cinematic';
          this.rig.cineReach = 5;
          this.rig.reset();
          this.message.textContent = e.by === null ? 'AIRCRAFT LOST' : `SHOT DOWN BY ${name(e.by).toUpperCase()}`;
        }
        break;
      }
      case 'respawn': {
        const v = this.visuals.get(e.id)!;
        this.snapVisual(v);
        if (e.id === me.id) {
          this.aim.set(0, 0, -1).applyQuaternion(me.state.orientation);
          this.rig.mode = this.killCam?.mode ?? this.rig.mode;
          this.killCam = null;
          this.rig.cineReach = 1;
          this.rig.reset();
          this.message.textContent = '';
        }
        break;
      }
    }
  }

  private drawAircraft(alpha: number, dt: number): void {
    this.smokeClock += dt;
    const smoke = this.smokeClock >= 1 / 30;
    if (smoke) this.smokeClock = 0;
    for (const v of this.visuals.values()) {
      const f = this.combat.fighter(v.fighterId)!;
      v.pos.lerpVectors(v.prevPos, f.state.position, alpha);
      const correction = this.session!.offset(f.id);
      if (correction) v.pos.add(correction);
      v.quat.slerpQuaternions(v.prevQuat, f.state.orientation, alpha);

      // opponents switch to the light model at range
      const far = !!v.low && f !== this.me && v.pos.distanceTo(this.camera.position) > 420;
      for (const m of [v.model, v.low]) {
        if (!m) continue;
        m.root.visible = f.alive && (m === v.low) === far;
        m.root.position.copy(v.pos);
        m.root.quaternion.copy(v.quat);
      }
      v.model.root.updateMatrixWorld();
      v.model.update(this.time);
      v.exhaust.update(f.state, this.time, dt);
      if (this.running && f.alive) {
        v.trails.update(f.state, this.camera.position);
        if (smoke) {
          const tail = new THREE.Vector3(0, 0, v.model.spec.size[2] * 0.3).applyQuaternion(v.quat).add(v.pos);
          this.fx.damageTrail(tail, f.health / f.maxHealth);
        }
      } else if (!f.alive) {
        v.trails.clear();
      }
    }
  }

  private frame(now: number): void {
    const raw = this.last ? (now - this.last) / 1000 : FIXED_DT;
    this.last = now;
    const dt = THREE.MathUtils.clamp(raw, 0, 0.1);
    this.trackPerformance(raw);

    if (this.stage !== 'match') {
      this.menuFrame(dt);
      return;
    }

    const mine = this.me ? this.visuals.get(this.me.id) : undefined;
    if (this.running && mine) {
      this.time += dt;
      if (this.session!.spectating) this.spectatorControls();
      else if (this.input.active) this.gatherControls(dt);
      else this.idleControls();
      this.accumulator += dt;
      while (this.accumulator >= FIXED_DT) {
        this.simulate();
        this.accumulator -= FIXED_DT;
      }
    }
    this.input.endFrame();

    if (mine) {
      const me = this.me!;
      const fxDt = this.running ? dt : 0;
      const alpha = this.accumulator / FIXED_DT;
      this.drawAircraft(alpha, fxDt);
      for (const v of this.visuals.values()) v.model.setCockpitView(v === mine && this.rig.mode === 'cockpit');

      const aim = this.settings.controlMode === 'aim' && !this.killCam && !this.session!.spectating ? this.aim : null;
      const star = this.victory !== null ? (this.visuals.get(this.victory) ?? mine) : mine;
      const focus = this.killCam?.at ?? star.pos;
      this.rig.update(me.state, star.model.spec, focus, star.quat, this.settings.cameraDistance, this.time, dt, aim);
      this.shiftView(this.camera);
      this.fx.setViewport(this.renderer.domElement.height, this.camera.fov);
      this.fx.update(this.combat, alpha * FIXED_DT, fxDt, this.camera.position);
      this.streaks.update(this.camera.position, me.state.velocity);
      this.hud.update(me.state, me.tuning, this.camera, mine.pos, mine.quat, aim, this.rig.mode);
      this.hud.setAlive(me.alive);
      this.hud.setCinematic(this.intro !== null || this.victory !== null);
      this.message.hidden = this.showBoard;
      this.matchAudio(me);
      const p = me.state.position;
      if (this.running && me.alive && this.combat.map === 'canyon' && !this.session!.spectating && p.y - groundAt(p.x, p.z, 'canyon') < 150) {
        this.profile.lowInCanyon(dt);
      }

      if (this.running) {
        const positions = new Map([...this.visuals].map(([id, v]) => [id, v.pos]));
        this.combatHud.update(this.combat, me, this.camera, positions, dt, this.showBoard);
        if (!this.session!.spectating) this.warningSounds(me);
        const online = this.online;
        this.combatHud.matchBar(
          online
            ? {
                names: [online.world.fighters[0].name, online.world.fighters[1].name],
                score: online.score,
                clock: online.clock,
                phase: online.phase,
                count: online.count,
                ping: this.latency(),
                spectating: online.spectating ? me.name : null,
              }
            : null,
        );
      }
    }

    this.world.update(this.camera, this.time, this.running ? dt : 0);
    this.renderer.render(this.scene, this.camera);
  }

  /** Main menu and hangar. */
  private menuFrame(dt: number): void {
    this.time += dt;
    this.input.endFrame();
    this.sfx.setMusic('menu');
    this.sfx.engine({ throttle: 0, boost: false, speed: 0, cockpit: false, on: false });
    if (this.stage === 'hangar') {
      this.hangar.update(dt, this.time);
      this.shiftView(this.hangar.camera);
      this.renderer.render(this.hangar.scene, this.hangar.camera);
      return;
    }
    this.showcase.update(this.camera, dt);
    this.shiftView(this.camera);
    this.streaks.update(this.camera.position, this.showcase.velocity);
    this.world.update(this.camera, this.time, dt);
    this.renderer.render(this.scene, this.camera);
  }

  /** Centre the picture in the space the menu panels leave free. */
  private shiftView(camera: THREE.PerspectiveCamera): void {
    const wide = innerWidth > 640;
    const shift = wide ? Math.round((this.covered.left - this.covered.right) / 2) : 0;
    if (camera === this.camera) {
      if (shift === this.viewShift) return;
      this.viewShift = shift;
    }
    if (shift) camera.setViewOffset(innerWidth, innerHeight, -shift, 0, innerWidth, innerHeight);
    else camera.clearViewOffset();
  }

  private matchAudio(me: Fighter): void {
    const online = this.online;
    // offline menus freeze the world, so the engine falls quiet with it
    const live = this.running && me.alive && this.victory === null && (!!online || this.input.active);
    this.sfx.setMusic(this.victory !== null ? 'menu' : 'flight');
    this.sfx.engine({
      throttle: me.state.throttle,
      boost: me.state.boosting,
      speed: me.state.velocity.length(),
      cockpit: this.rig.mode === 'cockpit',
      on: live,
    });
    if (!online) return;
    if (online.phase === 'countdown') {
      const n = Math.ceil(online.count);
      if (n !== this.lastCount && n > 0) this.sfx.countdown(false);
      this.lastCount = n;
    } else if (online.phase === 'playing' && this.lastPhase === 'countdown') {
      this.sfx.countdown(true);
    }
    if (online.phase === 'playing' && this.intro) {
      this.rig.mode = this.intro;
      this.intro = null;
      this.rig.reset();
    }
    this.lastPhase = online.phase;
  }

  private warningSounds(me: Fighter): void {
    if (!me.alive) return;
    if (this.combat.missilesChasing(me.id).length) this.sfx.incoming();
    else if (this.hud.caution) this.sfx.caution();
    if (me.lock >= 1) this.sfx.locked();
    else if (me.lock > 0.1) this.sfx.locking();
  }

  /** FPS readout and dynamic render resolution. */
  private trackPerformance(dt: number): void {
    if (dt > 0.5) return; // tab was hidden
    this.frames++;
    this.frameTime += dt;
    if (this.frameTime < 1) return;
    const fps = this.frames / this.frameTime;
    this.frames = 0;
    this.frameTime = 0;
    this.profile.flush();
    this.hud.setFps(`${Math.round(fps)} FPS · ${Math.round(this.scale * 100)}% res`, this.settings.showFps);
    if (!this.settings.dynamicResolution || !this.running) return;
    const before = this.scale;
    if (fps < 45) this.scale = Math.max(0.55, this.scale - 0.1);
    else if (fps > 57) this.scale = Math.min(1, this.scale + 0.05);
    if (before !== this.scale) this.resize();
  }

  /** Read-only snapshot used by the automated browser checks. */
  debug() {
    const s = this.state;
    return {
      speed: s.velocity.length(),
      altitude: s.position.y,
      position: s.position.toArray(),
      nose: new THREE.Vector3(0, 0, -1).applyQuaternion(s.orientation).toArray(),
      up: WORLD_UP.clone().applyQuaternion(s.orientation).toArray(),
      throttle: s.throttle,
      energy: s.energy,
      boosting: s.boosting,
      camera: this.rig.mode,
      running: this.running,
      health: this.me?.health,
      fighters: this.combat.fighters.map((f) => ({ name: f.name, alive: f.alive, health: f.health, kills: f.kills, deaths: f.deaths, shots: f.shots, hits: f.hits })),
      missiles: this.combat.missiles.length,
      drawCalls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
    };
  }
}
