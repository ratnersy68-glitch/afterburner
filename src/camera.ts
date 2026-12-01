import * as THREE from 'three';
import type { FlightState } from '../shared/flight';
import type { ManifestAircraft } from './aircraft/model';
import { groundAt, type MapId } from '../shared/terrain';

export const CAMERA_MODES = ['chase', 'cockpit', 'cinematic'] as const;
export type CameraMode = (typeof CAMERA_MODES)[number];

const WORLD_UP = new THREE.Vector3(0, 1, 0);

export class CameraRig {
  mode: CameraMode = 'chase';
  private orient = new THREE.Quaternion();
  private fov = 62;
  private cineAngle = 0;
  /** > 1 pulls the cinematic orbit back, e.g. to frame an explosion. */
  cineReach = 1;
  private offset = new THREE.Vector3();
  private fwd = new THREE.Vector3();
  private up = new THREE.Vector3();
  private target = new THREE.Vector3();
  private m = new THREE.Matrix4();
  private snap = true;

  /** Ground the camera must stay above. */
  map: MapId = 'cloudnine';

  constructor(readonly camera: THREE.PerspectiveCamera) {}

  cycle(): void {
    this.mode = CAMERA_MODES[(CAMERA_MODES.indexOf(this.mode) + 1) % CAMERA_MODES.length];
    this.snap = true;
  }

  /** Start the next cinematic orbit ahead of the nose, off to one side. */
  frameFront(): void {
    this.cineAngle = -2.5;
  }

  reset(): void {
    this.snap = true;
  }

  update(
    s: FlightState, spec: ManifestAircraft, position: THREE.Vector3, orientation: THREE.Quaternion,
    distance: number, time: number, dt: number, aim: THREE.Vector3 | null,
  ): void {
    const cam = this.camera;
    const speed = s.velocity.length();
    const speedT = THREE.MathUtils.clamp((speed - 140) / 280, 0, 1);
    let fov = 62 + speedT * 12 + (s.boosting ? 7 : 0);
    let near = 1;

    if (this.mode === 'cockpit') {
      cam.position.fromArray(spec.cockpit).applyQuaternion(orientation).add(position);
      cam.quaternion.copy(orientation);
      fov = 72 + speedT * 6 + (s.boosting ? 4 : 0);
      near = 0.15;
    } else if (this.mode === 'cinematic') {
      this.cineAngle += dt * 0.18;
      const r = spec.size[2] * 1.75 * this.cineReach;
      this.offset.set(Math.sin(this.cineAngle) * r, r * (0.16 + 0.12 * Math.sin(this.cineAngle * 0.7)), Math.cos(this.cineAngle) * r);
      cam.position.copy(position).add(this.offset);
      cam.up.copy(WORLD_UP);
      cam.lookAt(position);
      fov = 48;
    } else {
      // Chase: the rig orientation trails the aircraft, and only partly follows roll.
      this.fwd.set(0, 0, -1).applyQuaternion(orientation);
      if (aim) this.fwd.lerp(aim, 0.55).normalize();
      this.up.set(0, 1, 0).applyQuaternion(orientation);
      // Blend toward the horizon for comfort, except near vertical where it is undefined.
      const level = 0.35 * (1 - Math.abs(this.fwd.y)) * (this.up.y > 0 ? 1 : 0);
      this.up.lerp(WORLD_UP, level).normalize();
      this.m.lookAt(this.offset.set(0, 0, 0), this.fwd, this.up);
      this.target.set(0, 0, 0);
      const want = new THREE.Quaternion().setFromRotationMatrix(this.m);
      if (this.snap) this.orient.copy(want);
      else this.orient.slerp(want, 1 - Math.exp(-dt * 6.5));

      const len = spec.size[2];
      const back = (len * 1.28 + speedT * 3 + (s.boosting ? 3 : 0)) * distance;
      this.offset.set(0, len * 0.27 * distance, back).applyQuaternion(this.orient);
      cam.position.copy(position).add(this.offset);
      cam.quaternion.copy(this.orient);
      cam.position.y = Math.max(cam.position.y, groundAt(cam.position.x, cam.position.z, this.map) + 4);
    }

    // Faint buffet under afterburner only.
    if (s.boosting && this.mode !== 'cinematic') {
      const k = this.mode === 'cockpit' ? 0.008 : 0.05;
      cam.position.x += Math.sin(time * 47) * k;
      cam.position.y += Math.sin(time * 59) * k;
    }

    this.fov = this.snap ? fov : this.fov + (fov - this.fov) * (1 - Math.exp(-dt * 3));
    if (Math.abs(cam.fov - this.fov) > 0.01 || cam.near !== near) {
      cam.fov = this.fov;
      cam.near = near;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    this.snap = false;
  }
}
