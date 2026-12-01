import * as THREE from 'three';
import type { FlightState } from '../../shared/flight';
import type { FlightTuning } from '../../shared/aircraft';
import { ARENA_RADIUS, groundAt, type MapId } from '../../shared/terrain';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export class Hud {
  /** Ground the altitude warnings measure against. */
  map: MapId = 'cloudnine';
  private root = $('hud');
  private speed = $('hud-speed');
  private alt = $('hud-alt');
  private hdg = $('hud-hdg');
  private thr = $('hud-thr');
  private thrText = $('hud-thr-text');
  private ab = $('hud-ab');
  private warn = $('hud-warn');
  private nose = $('hud-nose');
  private aim = $('hud-aim');
  private fps = $('hud-fps');
  private cam = $('hud-cam');
  private horizon = $('hud-horizon');
  private v = new THREE.Vector3();
  private cache = new Map<HTMLElement, string>();
  /** True while a stall or terrain warning is showing (drives the warning tone). */
  caution = false;

  show(on: boolean): void {
    this.root.hidden = !on;
  }

  private text(el: HTMLElement, value: string): void {
    if (this.cache.get(el) !== value) {
      this.cache.set(el, value);
      el.textContent = value;
    }
  }

  private place(el: HTMLElement, world: THREE.Vector3, camera: THREE.Camera): void {
    this.v.copy(world).project(camera);
    const visible = this.v.z < 1;
    el.style.display = visible ? '' : 'none';
    if (visible) {
      el.style.transform = `translate(${(this.v.x * 0.5 + 0.5) * innerWidth}px, ${(-this.v.y * 0.5 + 0.5) * innerHeight}px)`;
    }
  }

  update(
    s: FlightState, t: FlightTuning, camera: THREE.Camera, position: THREE.Vector3, orientation: THREE.Quaternion,
    aim: THREE.Vector3 | null, mode: string,
  ): void {
    const speed = s.velocity.length();
    this.text(this.speed, String(Math.round(speed * 3.6)));
    this.text(this.alt, String(Math.round(s.position.y)));
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(orientation);
    const heading = (Math.atan2(fwd.x, -fwd.z) * 180) / Math.PI;
    this.text(this.hdg, String(Math.round((heading + 360) % 360)).padStart(3, '0'));
    this.thr.style.transform = `scaleY(${s.throttle})`;
    this.text(this.thrText, `${Math.round(s.throttle * 100)}%`);
    this.ab.style.transform = `scaleX(${s.energy})`;
    this.ab.classList.toggle('active', s.boosting);
    this.ab.classList.toggle('locked', s.boostLocked);
    this.text(this.cam, mode.toUpperCase());

    const agl = s.position.y - groundAt(s.position.x, s.position.z, this.map);
    let warning = '';
    if (agl < 350 && s.velocity.y < -25 && agl / -s.velocity.y < 7) warning = 'PULL UP';
    else if (s.stall > 0.35 || speed < t.stallSpeed) warning = 'STALL — NOSE DOWN, ADD POWER';
    else if (Math.hypot(s.position.x, s.position.z) > ARENA_RADIUS) warning = 'RETURNING TO COMBAT AREA';
    else if (agl < 120) warning = 'LOW ALTITUDE';
    this.text(this.warn, warning);
    this.caution = warning === 'PULL UP' || warning.startsWith('STALL');

    this.place(this.nose, this.v.copy(fwd).multiplyScalar(900).add(position).clone(), camera);
    if (aim) this.place(this.aim, aim.clone().multiplyScalar(900).add(position), camera);
    else this.aim.style.display = 'none';

    // Cockpit view: a horizon line that stays level with the world.
    const inCockpit = mode === 'cockpit';
    this.root.classList.toggle('cockpit', inCockpit);
    if (inCockpit) {
      const flat = new THREE.Vector3(fwd.x, 0, fwd.z);
      if (flat.lengthSq() > 0.05) {
        flat.normalize().multiplyScalar(900).add(camera.position);
        const side = new THREE.Vector3(-fwd.z, 0, fwd.x).normalize().multiplyScalar(100).add(flat);
        const a = flat.project(camera);
        const b = side.project(camera);
        const angle = Math.atan2(-(b.y - a.y) * innerHeight, (b.x - a.x) * innerWidth);
        this.horizon.style.display = a.z < 1 ? '' : 'none';
        this.horizon.style.transform =
          `translate(${(a.x * 0.5 + 0.5) * innerWidth}px, ${(-a.y * 0.5 + 0.5) * innerHeight}px) rotate(${angle}rad)`;
      } else {
        this.horizon.style.display = 'none';
      }
    }
  }

  /** Flight instruments mean nothing while the pilot is down. */
  setAlive(alive: boolean): void {
    this.root.classList.toggle('down', !alive);
  }

  /** Camera passes (match intro, victory) show only the match bar and countdown. */
  setCinematic(on: boolean): void {
    this.root.classList.toggle('pass', on);
  }

  setFps(value: string, visible: boolean): void {
    this.fps.hidden = !visible;
    this.text(this.fps, value);
  }
}
