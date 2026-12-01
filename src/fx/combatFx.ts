// Pooled combat visuals: tracers, missiles, flares, smoke, sparks, explosions.
// Nothing is allocated per shot.
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import type { CombatWorld } from '../../shared/combat';
import type { Quality } from '../settings';

const PARTICLE_VERT = /* glsl */ `
attribute float size; attribute vec4 tint;
uniform float uScale;
varying vec4 vTint;
void main(){
  vTint = tint;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = min(size * uScale / max(-mv.z, 1.0), 512.0);
}`;

const PARTICLE_FRAG = /* glsl */ `
varying vec4 vTint;
void main(){
  float d = length(gl_PointCoord - 0.5) * 2.0;
  float a = smoothstep(1.0, 0.2, d) * vTint.a;
  if (a < 0.01) discard;
  gl_FragColor = vec4(vTint.rgb, a);
}`;

interface Particle {
  p: THREE.Vector3;
  v: THREE.Vector3;
  color: THREE.Color;
  age: number;
  life: number;
  size0: number;
  size1: number;
  alpha: number;
  drag: number;
  gravity: number;
}

export interface Emit {
  velocity?: THREE.Vector3;
  color: number;
  life: number;
  size: number;
  grow?: number;
  alpha?: number;
  drag?: number;
  gravity?: number;
}

/** Fixed-size ring buffer of point sprites; the oldest is recycled first. */
class Particles {
  readonly points: THREE.Points<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private pool: Particle[] = [];
  private next = 0;
  private pos: THREE.BufferAttribute;
  private size: THREE.BufferAttribute;
  private tint: THREE.BufferAttribute;

  constructor(count: number, blending: THREE.Blending) {
    for (let i = 0; i < count; i++) {
      this.pool.push({
        p: new THREE.Vector3(), v: new THREE.Vector3(), color: new THREE.Color(),
        age: 1, life: 0, size0: 0, size1: 0, alpha: 0, drag: 0, gravity: 0,
      });
    }
    const geo = new THREE.BufferGeometry();
    this.pos = new THREE.BufferAttribute(new Float32Array(count * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.size = new THREE.BufferAttribute(new Float32Array(count), 1).setUsage(THREE.DynamicDrawUsage);
    this.tint = new THREE.BufferAttribute(new Float32Array(count * 4), 4).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.pos);
    geo.setAttribute('size', this.size);
    geo.setAttribute('tint', this.tint);
    this.points = new THREE.Points(
      geo,
      new THREE.ShaderMaterial({
        uniforms: { uScale: { value: 600 } },
        vertexShader: PARTICLE_VERT,
        fragmentShader: PARTICLE_FRAG,
        transparent: true,
        depthWrite: false,
        blending,
      }),
    );
    this.points.frustumCulled = false;
    this.points.renderOrder = 4;
  }

  emit(at: THREE.Vector3, e: Emit): void {
    const q = this.pool[this.next];
    this.next = (this.next + 1) % this.pool.length;
    q.p.copy(at);
    if (e.velocity) q.v.copy(e.velocity);
    else q.v.set(0, 0, 0);
    q.color.set(e.color);
    q.age = 0;
    q.life = e.life;
    q.size0 = e.size;
    q.size1 = e.size * (e.grow ?? 1);
    q.alpha = e.alpha ?? 1;
    q.drag = e.drag ?? 0;
    q.gravity = e.gravity ?? 0;
  }

  update(dt: number): void {
    this.pool.forEach((q, i) => {
      let alpha = 0;
      let size = 0;
      if (q.age < q.life) {
        q.age += dt;
        q.v.multiplyScalar(Math.exp(-q.drag * dt));
        q.v.y -= q.gravity * dt;
        q.p.addScaledVector(q.v, dt);
        const t = Math.min(1, q.age / q.life);
        alpha = q.alpha * (1 - t) * Math.min(1, q.age * 20);
        size = q.size0 + (q.size1 - q.size0) * t;
      }
      this.pos.setXYZ(i, q.p.x, q.p.y, q.p.z);
      this.size.setX(i, size);
      this.tint.setXYZW(i, q.color.r, q.color.g, q.color.b, alpha);
    });
    this.pos.needsUpdate = this.size.needsUpdate = this.tint.needsUpdate = true;
  }

  clear(): void {
    for (const q of this.pool) q.age = q.life;
  }

  dispose(): void {
    this.points.removeFromParent();
    this.points.geometry.dispose();
    this.points.material.dispose();
  }
}

const POOL: Record<Quality, number> = { low: 500, medium: 1000, high: 1800, ultra: 3000 };
const MAX_TRACERS = 400;
const MAX_MISSILES = 32;

const jitter = (scale: number) =>
  new THREE.Vector3(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(scale * 2);

export class CombatFx {
  private glow!: Particles;
  private smoke!: Particles;
  private quality: Quality | null = null;
  private tracers: THREE.InstancedMesh;
  private missiles: THREE.Group[] = [];
  private trailClock = 0;
  private dummy = new THREE.Object3D();
  private flashes: { sprite: THREE.PointLight; age: number }[] = [];

  constructor(private scene: THREE.Scene) {
    const geo = new THREE.BoxGeometry(0.35, 0.35, 1);
    const mat = new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false });
    this.tracers = new THREE.InstancedMesh(geo, mat, MAX_TRACERS);
    this.tracers.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.tracers.frustumCulled = false;
    this.tracers.count = 0;
    scene.add(this.tracers);
    // Lights exist from the start so shaders are not recompiled mid-fight.
    for (let i = 0; i < 2; i++) {
      const light = new THREE.PointLight(0xffa050, 0, 400, 1.2);
      scene.add(light);
      this.flashes.push({ sprite: light, age: 1 });
    }
  }

  setQuality(q: Quality): void {
    if (q === this.quality) return;
    this.quality = q;
    this.glow?.dispose();
    this.smoke?.dispose();
    this.glow = new Particles(POOL[q], THREE.AdditiveBlending);
    this.smoke = new Particles(POOL[q], THREE.NormalBlending);
    this.scene.add(this.smoke.points, this.glow.points);
  }

  /** Visual-only missile model, loaded once and cloned into a pool. */
  async loadMissile(url: string): Promise<void> {
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const gltf = await loader.loadAsync(url);
    for (let i = 0; i < MAX_MISSILES; i++) {
      const m = new THREE.Group();
      m.add(gltf.scene.clone(true));
      m.visible = false;
      this.scene.add(m);
      this.missiles.push(m);
    }
  }

  setViewport(height: number, fovDegrees: number): void {
    const scale = height / (2 * Math.tan((fovDegrees * Math.PI) / 360));
    this.glow.points.material.uniforms.uScale.value = scale;
    this.smoke.points.material.uniforms.uScale.value = scale;
  }

  sparks(at: THREE.Vector3, velocity: THREE.Vector3, count = 8): void {
    for (let i = 0; i < count; i++) {
      this.glow.emit(at, { velocity: jitter(60).add(velocity), color: 0xffc060, life: 0.25 + Math.random() * 0.25, size: 1.6, drag: 2, gravity: 20 });
    }
  }

  explosion(at: THREE.Vector3, velocity: THREE.Vector3, big: boolean): void {
    const s = big ? 1 : 0.45;
    const drift = velocity.clone().multiplyScalar(0.35);
    this.glow.emit(at, { color: 0xfff2d0, life: 0.22, size: 90 * s, grow: 1.5 });
    for (let i = 0; i < (big ? 44 : 14); i++) {
      this.glow.emit(at, { velocity: jitter(55 * s).add(drift), color: i % 3 ? 0xff7a1e : 0xffc24a, life: 0.5 + Math.random() * 0.8, size: 12 * s, grow: 2.6, drag: 2.2 });
    }
    for (let i = 0; i < (big ? 34 : 10); i++) {
      this.smoke.emit(at, { velocity: jitter(38 * s).add(drift), color: 0x3a3d43, life: 1.6 + Math.random() * 1.8, size: 7 * s, grow: 3.6, alpha: 0.55, drag: 1.6 });
    }
    if (big) {
      // burning fragments
      for (let i = 0; i < 26; i++) {
        this.glow.emit(at, { velocity: jitter(130).add(velocity.clone().multiplyScalar(0.6)), color: 0xffa538, life: 1 + Math.random() * 1.4, size: 2.4, drag: 0.6, gravity: 40 });
      }
      const flash = this.flashes.reduce((a, b) => (a.age > b.age ? a : b));
      flash.sprite.position.copy(at);
      flash.age = 0;
    }
  }

  /** Smoke and flame trailing a damaged aircraft. */
  damageTrail(at: THREE.Vector3, healthFraction: number): void {
    if (healthFraction > 0.55) return;
    this.smoke.emit(at, { velocity: jitter(3), color: healthFraction < 0.28 ? 0x17181b : 0x6a6f77, life: 1.8, size: 2.6, grow: 4.5, alpha: 0.65 });
    if (healthFraction < 0.28 && Math.random() < 0.6) {
      this.glow.emit(at, { velocity: jitter(5), color: 0xff6a18, life: 0.28, size: 3.4, grow: 0.5 });
    }
  }

  update(world: CombatWorld, alphaDt: number, dt: number, camera: THREE.Vector3): void {
    // Tracers: positions are extrapolated by the unsimulated remainder of the frame.
    let n = 0;
    for (const b of world.bullets) {
      if (n >= MAX_TRACERS) break;
      const speed = b.velocity.length();
      this.dummy.position.copy(b.position).addScaledVector(b.velocity, alphaDt);
      this.dummy.lookAt(this.dummy.position.clone().add(b.velocity));
      // widen with distance so tracers stay visible
      const w = Math.max(1, this.dummy.position.distanceTo(camera) / 220);
      this.dummy.scale.set(w, w, Math.min(18, speed * 0.014));
      this.dummy.updateMatrix();
      this.tracers.setMatrixAt(n++, this.dummy.matrix);
    }
    this.tracers.count = n;
    this.tracers.instanceMatrix.needsUpdate = true;

    this.trailClock += dt;
    const puff = this.trailClock >= 1 / 40;
    if (puff) this.trailClock = 0;

    this.missiles.forEach((mesh, i) => {
      const m = world.missiles[i];
      mesh.visible = !!m;
      if (!m) return;
      mesh.position.copy(m.position).addScaledVector(m.velocity, alphaDt);
      // model nose is -Z; Object3D.lookAt turns +Z to the target
      mesh.lookAt(mesh.position.clone().sub(m.velocity));
      const tail = mesh.position.clone().addScaledVector(m.velocity, -1.8 / m.speed);
      if (dt > 0) this.glow.emit(tail, { color: 0xffa040, life: 0.07, size: 5 });
      if (puff) {
        this.smoke.emit(tail, { velocity: jitter(1.5), color: 0xdfe4ea, life: 2.2, size: 2.2, grow: 4, alpha: 0.55 });
        // second puff halfway back keeps the trail continuous at speed
        this.smoke.emit(tail.addScaledVector(m.velocity, -0.0125), { velocity: jitter(1.5), color: 0xdfe4ea, life: 2.2, size: 2.2, grow: 4, alpha: 0.5 });
      }
    });

    for (const f of world.flares) {
      if (dt <= 0) break;
      this.glow.emit(f.position, { color: 0xfff0c0, life: 0.09, size: 7 });
      if (puff) this.smoke.emit(f.position, { velocity: jitter(2), color: 0xd8d4cc, life: 1.4, size: 2, grow: 3.5, alpha: 0.4 });
    }

    for (const f of this.flashes) {
      f.age += dt;
      f.sprite.intensity = Math.max(0, 1 - f.age / 0.5) * 3000;
    }
    this.glow.update(dt);
    this.smoke.update(dt);
  }

  clear(): void {
    this.glow.clear();
    this.smoke.clear();
    this.tracers.count = 0;
    for (const m of this.missiles) m.visible = false;
  }
}
