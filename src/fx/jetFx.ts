// Engine flames, wingtip vapour trails and near-camera speed streaks.
import * as THREE from 'three';
import type { AircraftModel } from '../aircraft/model';
import type { FlightState } from '../../shared/flight';

const FLAME_VERT = /* glsl */ `
varying float vT; varying vec3 vN; varying vec3 vV;
void main(){
  vT = uv.y;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalize(normalMatrix * normal); vV = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}`;

const FLAME_FRAG = /* glsl */ `
uniform float uPower; uniform float uBoost; uniform float uTime;
varying float vT; varying vec3 vN; varying vec3 vV;
void main(){
  float facing = abs(dot(normalize(vN), normalize(vV)));
  float along = 1.0 - vT;                       // 0 at nozzle, 1 at tip
  float diamonds = 0.8 + 0.2 * sin(along * 34.0 - uTime * 60.0);
  vec3 dry = vec3(1.0, 0.42, 0.12);
  vec3 wet = mix(vec3(0.55, 0.72, 1.0), vec3(1.0, 0.45, 0.14), smoothstep(0.1, 0.7, along));
  vec3 col = mix(dry, wet, uBoost) * (0.8 + uBoost * 0.45);
  float a = pow(1.0 - along, 1.6) * pow(facing, 1.4) * diamonds * uPower;
  gl_FragColor = vec4(col * a, a);
}`;

function glowTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,240,215,1)');
  grad.addColorStop(0.25, 'rgba(255,150,70,0.55)');
  grad.addColorStop(1, 'rgba(255,90,20,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** One glow texture for every engine of every aircraft: never disposed. */
let sharedGlow: THREE.Texture | null = null;

export class Exhaust {
  private material: THREE.ShaderMaterial;
  private flames: THREE.Mesh[] = [];
  private glows: THREE.Sprite[] = [];
  private boost = 0;

  constructor(model: AircraftModel) {
    const r = model.spec.nozzleRadius;
    this.material = new THREE.ShaderMaterial({
      uniforms: { uPower: { value: 0 }, uBoost: { value: 0 }, uTime: { value: 0 } },
      vertexShader: FLAME_VERT,
      fragmentShader: FLAME_FRAG,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
    });
    // Unit length along +Z (aft), base at the origin.
    const geo = new THREE.CylinderGeometry(0.15, 1, 1, 18, 8, true).translate(0, 0.5, 0).rotateX(Math.PI / 2);
    const glow = new THREE.SpriteMaterial({ map: (sharedGlow ??= glowTexture()), blending: THREE.AdditiveBlending, depthWrite: false });
    for (const [x, y, z] of model.spec.engines) {
      const flame = new THREE.Mesh(geo, this.material);
      flame.position.set(x, y, z);
      flame.scale.set(r * 1.15, r * 1.15, 1);
      flame.renderOrder = 3;
      const sprite = new THREE.Sprite(glow.clone());
      sprite.position.set(x, y, z + 0.15);
      sprite.renderOrder = 3;
      model.root.add(flame, sprite);
      this.flames.push(flame);
      this.glows.push(sprite);
    }
  }

  dispose(): void {
    // Detach first: the model's own dispose must not see these shared objects.
    for (const o of [...this.flames, ...this.glows]) o.removeFromParent();
    this.flames[0]?.geometry.dispose();
    this.material.dispose();
    for (const g of this.glows) g.material.dispose();
  }

  update(s: FlightState, time: number, dt: number): void {
    this.boost += ((s.boosting ? 1 : 0) - this.boost) * Math.min(1, dt * 8);
    const u = this.material.uniforms;
    u.uTime.value = time;
    u.uBoost.value = this.boost;
    u.uPower.value = 0.25 + s.throttle * 0.45 + this.boost * 0.5;
    const flicker = 1 + Math.sin(time * 71) * 0.04 + Math.sin(time * 113) * 0.03;
    const length = (1.2 + s.throttle * 1.8 + this.boost * 5.5) * flicker;
    for (const f of this.flames) f.scale.z = length;
    for (const g of this.glows) {
      g.scale.setScalar((0.8 + s.throttle * 0.5 + this.boost * 1.8) * flicker);
      g.material.opacity = 0.15 + s.throttle * 0.25 + this.boost * 0.45;
    }
  }
}

const TRAIL_POINTS = 90;

/** Camera-facing ribbon that follows one wingtip. */
class Ribbon {
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  private points: { p: THREE.Vector3; a: number }[] = [];
  private pos = new THREE.BufferAttribute(new Float32Array(TRAIL_POINTS * 6), 3);
  private alpha = new THREE.BufferAttribute(new Float32Array(TRAIL_POINTS * 2), 1);

  constructor(color: number, private width = 1) {
    const geo = new THREE.BufferGeometry();
    this.pos.setUsage(THREE.DynamicDrawUsage);
    this.alpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.pos);
    geo.setAttribute('alpha', this.alpha);
    const index: number[] = [];
    for (let i = 0; i < TRAIL_POINTS - 1; i++) {
      const a = i * 2;
      index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
    }
    geo.setIndex(index);
    geo.setDrawRange(0, 0);
    this.mesh = new THREE.Mesh(
      geo,
      new THREE.ShaderMaterial({
        vertexShader: 'attribute float alpha; varying float vA; void main(){ vA = alpha; gl_Position = projectionMatrix * viewMatrix * vec4(position,1.0); }',
        uniforms: { uColor: { value: new THREE.Color(color) } },
        fragmentShader: 'uniform vec3 uColor; varying float vA; void main(){ gl_FragColor = vec4(uColor, vA); }',
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
  }

  push(p: THREE.Vector3, strength: number, camera: THREE.Vector3): void {
    this.points.unshift({ p: p.clone(), a: strength });
    if (this.points.length > TRAIL_POINTS) this.points.pop();
    const dir = new THREE.Vector3();
    const side = new THREE.Vector3();
    const view = new THREE.Vector3();
    this.points.forEach((pt, i) => {
      const next = this.points[Math.min(i + 1, this.points.length - 1)];
      const prev = this.points[Math.max(i - 1, 0)];
      dir.subVectors(prev.p, next.p);
      view.subVectors(camera, pt.p);
      side.crossVectors(dir, view).normalize().multiplyScalar((0.12 + (i / TRAIL_POINTS) * 0.9) * this.width);
      this.pos.setXYZ(i * 2, pt.p.x + side.x, pt.p.y + side.y, pt.p.z + side.z);
      this.pos.setXYZ(i * 2 + 1, pt.p.x - side.x, pt.p.y - side.y, pt.p.z - side.z);
      const a = pt.a * (1 - i / TRAIL_POINTS) * Math.min(1, i / 3);
      this.alpha.setX(i * 2, a);
      this.alpha.setX(i * 2 + 1, a);
    });
    this.pos.needsUpdate = true;
    this.alpha.needsUpdate = true;
    this.mesh.geometry.setDrawRange(0, Math.max(0, this.points.length - 1) * 6);
  }

  clear(): void {
    this.points = [];
    this.mesh.geometry.setDrawRange(0, 0);
  }
}

/**
 * Wingtip vortices in hard turns, plus a faint engine contrail behind every
 * jet, both in the pilot's chosen trail colour.
 */
export class WingTrails {
  private ribbons: Ribbon[];
  private tip = new THREE.Vector3();
  private tail = new THREE.Vector3();

  constructor(scene: THREE.Scene, private model: AircraftModel, color = 0xebf1ff) {
    this.ribbons = [new Ribbon(color), new Ribbon(color), new Ribbon(color, 2.2)];
    scene.add(...this.ribbons.map((r) => r.mesh));
    const engines = model.spec.engines;
    for (const e of engines) this.tail.add(new THREE.Vector3(...e));
    this.tail.divideScalar(Math.max(1, engines.length)).z += 2;
  }

  /** Call after the model's world matrix is current. */
  update(s: FlightState, camera: THREE.Vector3): void {
    const strength = Math.min(0.55, Math.max(0, (Math.abs(s.g) - 7) / 10));
    for (let i = 0; i < 2; i++) {
      this.tip.fromArray(this.model.spec.wingtips[i]).applyMatrix4(this.model.root.matrixWorld);
      this.ribbons[i].push(this.tip, strength, camera);
    }
    this.tip.copy(this.tail).applyMatrix4(this.model.root.matrixWorld);
    this.ribbons[2].push(this.tip, 0.1 + s.throttle * 0.08 + (s.boosting ? 0.12 : 0), camera);
  }

  clear(): void {
    this.ribbons.forEach((r) => r.clear());
  }

  dispose(): void {
    for (const r of this.ribbons) {
      r.mesh.removeFromParent();
      r.mesh.geometry.dispose();
      (r.mesh.material as THREE.Material).dispose();
    }
  }
}

/** Dust/moisture flecks around the camera: the main cue for speed in open air. */
export class SpeedStreaks {
  private static COUNT = 140;
  private static BOX = 220;
  readonly lines: THREE.LineSegments;
  private seeds: THREE.Vector3[] = [];
  private pos = new THREE.BufferAttribute(new Float32Array(SpeedStreaks.COUNT * 6), 3);

  constructor() {
    for (let i = 0; i < SpeedStreaks.COUNT; i++) {
      this.seeds.push(new THREE.Vector3(Math.random(), Math.random(), Math.random()).multiplyScalar(SpeedStreaks.BOX));
    }
    const geo = new THREE.BufferGeometry();
    this.pos.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.pos);
    this.lines = new THREE.LineSegments(
      geo,
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.22, depthWrite: false }),
    );
    this.lines.frustumCulled = false;
  }

  update(camera: THREE.Vector3, velocity: THREE.Vector3): void {
    const box = SpeedStreaks.BOX;
    const wrap = (v: number, c: number) => c + ((((v - c + box / 2) % box) + box) % box) - box / 2;
    const speed = velocity.length();
    (this.lines.material as THREE.LineBasicMaterial).opacity = Math.max(0, Math.min(0.3, (speed - 120) / 900));
    this.seeds.forEach((s, i) => {
      const x = wrap(s.x, camera.x);
      const y = wrap(s.y, camera.y);
      const z = wrap(s.z, camera.z);
      this.pos.setXYZ(i * 2, x, y, z);
      this.pos.setXYZ(i * 2 + 1, x - velocity.x * 0.022, y - velocity.y * 0.022, z - velocity.z * 0.022);
    });
    this.pos.needsUpdate = true;
  }
}
