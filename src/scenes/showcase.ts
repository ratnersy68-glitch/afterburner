// Main-menu backdrop: the chosen jet cruising through Cloud Nine while the
// camera drifts around it.
import * as THREE from 'three';
import type { AircraftModel } from '../aircraft/model';
import { Exhaust } from '../fx/jetFx';
import { createState } from '../../shared/flight';

const SPEED = 190;

export class Showcase {
  private model: AircraftModel | null = null;
  private exhaust: Exhaust | null = null;
  private state = createState(new THREE.Vector3(0, 2300, 3200));
  private clock = 0;
  readonly velocity = new THREE.Vector3(0, 0, -SPEED);

  constructor(private scene: THREE.Scene) {
    this.state.throttle = 0.75;
  }

  show(model: AircraftModel): void {
    this.exhaust?.dispose();
    this.model = model;
    model.setGear(false);
    model.setCockpitView(false);
    model.root.visible = true;
    this.exhaust = new Exhaust(model);
    this.scene.add(model.root);
  }

  /** Detach effects so the model can move to the hangar or be disposed. */
  release(): void {
    this.exhaust?.dispose();
    this.exhaust = null;
    this.model?.root.removeFromParent();
    this.model = null;
  }

  update(camera: THREE.PerspectiveCamera, dt: number): void {
    const model = this.model;
    if (!model) return;
    this.clock += dt;
    const p = this.state.position;
    p.z -= SPEED * dt;
    if (p.z < -4000) p.z = 4500;
    model.root.position.set(p.x, p.y + Math.sin(this.clock * 0.7) * 1.2, p.z);
    model.root.rotation.set(Math.sin(this.clock * 0.43) * 0.03, 0, Math.sin(this.clock * 0.31) * 0.16);
    model.root.updateMatrixWorld();
    model.update(this.clock);
    this.exhaust!.update(this.state, this.clock, dt);

    // front quarter, swinging slowly
    const angle = 2.45 + Math.sin(this.clock * 0.11) * 0.85;
    const radius = model.spec.size[2] * 1.75 * Math.max(1, 1.3 / camera.aspect);
    camera.position.set(Math.sin(angle) * radius, 3.5 + Math.sin(this.clock * 0.17) * 2.5, Math.cos(angle) * radius).add(model.root.position);
    camera.up.set(0, 1, 0);
    camera.lookAt(model.root.position);
    if (camera.fov !== 42 || camera.near !== 1) {
      camera.fov = 42;
      camera.near = 1;
      camera.updateProjectionMatrix();
    }
    camera.updateMatrixWorld();
  }
}
