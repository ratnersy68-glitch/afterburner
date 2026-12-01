// Aircraft hangar: the selected jet, gear down, on a lit platform. Drag to turn
// it, scroll to move closer.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { AircraftModel } from '../aircraft/model';

const PLATFORM_TOP = 0.6;

function floorTexture(): THREE.Texture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  g.fillStyle = '#141a23';
  g.fillRect(0, 0, size, size);
  // brushed plate with seams
  for (let i = 0; i < 2600; i++) {
    g.fillStyle = `rgba(170,190,215,${Math.random() * 0.035})`;
    g.fillRect(Math.random() * size, Math.random() * size, 20 + Math.random() * 90, 1);
  }
  g.strokeStyle = 'rgba(150,175,205,0.16)';
  g.lineWidth = 2;
  g.strokeRect(1, 1, size - 2, size - 2);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(24, 24);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export class Hangar {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(34, 1, 0.5, 600);
  private turntable = new THREE.Group();
  private model: AircraftModel | null = null;
  private yaw = -0.75;
  private pitch = 0.2;
  private spin = 0;
  private zoom = 1;
  private idle = 0;
  private gear = 0;
  private dragging = false;
  active = false;

  constructor(renderer: THREE.WebGLRenderer, canvas: HTMLCanvasElement) {
    const s = this.scene;
    s.background = new THREE.Color(0x080c14);
    s.fog = new THREE.Fog(0x080c14, 60, 190);
    const pmrem = new THREE.PMREMGenerator(renderer);
    s.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    s.environmentIntensity = 0.55;
    pmrem.dispose();

    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(160, 64).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ map: floorTexture(), roughness: 0.42, metalness: 0.55 }),
    );
    const deck = new THREE.Mesh(
      new THREE.CylinderGeometry(14, 14.6, PLATFORM_TOP, 72),
      new THREE.MeshStandardMaterial({ color: 0x1c2533, roughness: 0.35, metalness: 0.8 }),
    );
    deck.position.y = PLATFORM_TOP / 2;
    const ring = (radius: number, width: number, color: number, y: number) => {
      const m = new THREE.Mesh(
        new THREE.RingGeometry(radius, radius + width, 96).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color, toneMapped: false }),
      );
      m.position.y = y;
      return m;
    };
    s.add(floor, deck, ring(13.4, 0.12, 0x3aa7ff, PLATFORM_TOP + 0.01), ring(15.4, 0.08, 0x1d4f7d, 0.02));

    // back wall: ribs with light strips, fading into the dark
    const rib = new THREE.BoxGeometry(1.2, 26, 1.2);
    const strip = new THREE.BoxGeometry(0.16, 17, 0.1);
    const ribMat = new THREE.MeshStandardMaterial({ color: 0x1a2230, roughness: 0.6, metalness: 0.5 });
    const cool = new THREE.MeshBasicMaterial({ color: 0x9fc8f0, toneMapped: false });
    const warm = new THREE.MeshBasicMaterial({ color: 0xff8a3d, toneMapped: false });
    for (let i = 0; i < 22; i++) {
      const a = (i / 22) * Math.PI * 2;
      const post = new THREE.Mesh(rib, ribMat);
      post.position.set(Math.sin(a) * 62, 13, Math.cos(a) * 62);
      post.lookAt(0, 13, 0);
      const light = new THREE.Mesh(strip, i % 11 === 0 ? warm : cool);
      light.position.set(0, -1, 0.66);
      post.add(light);
      s.add(post);
    }

    const key = new THREE.DirectionalLight(0xfff0dc, 2.4);
    key.position.set(14, 24, 10);
    const rim = new THREE.DirectionalLight(0x4d9dff, 1.8);
    rim.position.set(-18, 9, -16);
    s.add(key, rim, new THREE.HemisphereLight(0x9bb6d8, 0x0a0f18, 0.45), this.turntable);

    canvas.addEventListener('pointerdown', (e) => {
      if (!this.active) return;
      this.dragging = true;
      this.spin = 0;
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      if (!this.active || !this.dragging) return;
      this.yaw += e.movementX * 0.008;
      this.spin = e.movementX * 0.008 * 40;
      this.pitch = THREE.MathUtils.clamp(this.pitch + e.movementY * 0.004, 0.02, 0.9);
      this.idle = 0;
    });
    const release = () => (this.dragging = false);
    canvas.addEventListener('pointerup', release);
    canvas.addEventListener('pointercancel', release);
    canvas.addEventListener('wheel', (e) => {
      if (!this.active) return;
      this.zoom = THREE.MathUtils.clamp(this.zoom * (1 + Math.sign(e.deltaY) * 0.08), 0.65, 1.35);
    }, { passive: true });
  }

  show(model: AircraftModel): void {
    this.model = model;
    model.root.position.set(0, 0, 0);
    model.root.quaternion.identity();
    model.setCockpitView(false);
    model.setGear(true);
    // measure with the gear down, then replay the extension
    model.root.position.y = PLATFORM_TOP - model.floorOffset();
    model.poseGear(0);
    this.gear = 0;
    this.turntable.add(model.root);
  }

  update(dt: number, time: number): void {
    this.idle += dt;
    if (!this.dragging) {
      this.yaw += this.spin * dt;
      this.spin *= Math.exp(-dt * 3);
      if (this.idle > 2) this.yaw += dt * 0.16;
    }
    this.turntable.rotation.y = this.yaw;
    if (this.model) {
      this.model.update(time);
      if (this.gear < 1) {
        this.gear = Math.min(1, this.gear + dt / 1.2);
        this.model.poseGear(this.gear);
      }
    }
    const length = this.model?.spec.size[2] ?? 19;
    // narrow screens need more distance to keep the whole jet in view
    const fit = Math.max(1, 1.45 / this.camera.aspect);
    const distance = length * 2.15 * this.zoom * fit;
    this.camera.position.set(0, 2.5 + Math.sin(this.pitch) * distance, Math.cos(this.pitch) * distance);
    this.camera.lookAt(0, 3, 0);
  }

  resize(width: number, height: number): void {
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
  }
}
