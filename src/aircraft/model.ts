// Loads one aircraft on demand and gives it paint, gear state and effect anchors.
import * as THREE from 'three';
import { DECALS, PAINTS, type Paint } from '../../shared/cosmetics';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';

export interface ManifestAircraft {
  id: string;
  name: string;
  source: string;
  model: string;
  lod: string;
  size: [number, number, number]; // span, height, length
  cockpit: [number, number, number];
  hasCockpit: boolean;
  engines: [number, number, number][];
  nozzleRadius: number;
  wingtips: [number, number, number][];
  gun: [number, number, number];
  pylons: [number, number, number][];
  tris: number;
}

export interface Manifest {
  aircraft: ManifestAircraft[];
  credits: Record<string, { title: string; author: string; license: string; source: string }>;
}

let manifestPromise: Promise<Manifest> | null = null;
export function loadManifest(): Promise<Manifest> {
  manifestPromise ??= fetch('models/manifest.json').then((r) => {
    if (!r.ok) throw new Error(`manifest: HTTP ${r.status}`);
    return r.json();
  });
  return manifestPromise;
}

const loader = new GLTFLoader();
loader.setMeshoptDecoder(MeshoptDecoder);

/** Paint schemes for the untextured collection airframes: base, secondary, underside. */
export { PAINTS };

/**
 * Adds a two-tone scheme and panel lines to a standard material, computed in
 * aircraft space (the supplied collection ships without any textures).
 */
function paintMaterial(paint: Paint, decal: (typeof DECALS)[string], toAircraft: THREE.Matrix4, halfLength: number) {
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.62, metalness: 0.18, envMapIntensity: 0.7, side: THREE.DoubleSide });
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, {
      uToAircraft: { value: toAircraft },
      uBase: { value: new THREE.Color(paint.base) },
      uSecond: { value: new THREE.Color(paint.second) },
      uBelly: { value: new THREE.Color(paint.belly) },
      uHalf: { value: halfLength },
      uDecal: { value: decal.kind },
      uDecalColor: { value: new THREE.Color(decal.color) },
    });
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nuniform mat4 uToAircraft;\nvarying vec3 vAc;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvAc = (uToAircraft * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform vec3 uBase; uniform vec3 uSecond; uniform vec3 uBelly; uniform float uHalf; uniform float uDecal; uniform vec3 uDecalColor;
varying vec3 vAc;
float panelLine(float v, float spacing) {
  float f = fwidth(v) / spacing;
  float d = abs(fract(v / spacing - 0.5) - 0.5);
  return (1.0 - smoothstep(f * 0.5, f * 1.5, d)) * (1.0 - smoothstep(0.03, 0.12, f));
}`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
{
  float nz = vAc.z / uHalf; // -1 nose .. +1 tail
  float ax = abs(vAc.x);
  float blotch = step(0.35, sin(vAc.x * 0.55 + sin(vAc.z * 0.42) * 1.8) * sin(vAc.z * 0.37 - ax * 0.21));
  vec3 c = mix(uBase, uSecond, blotch);
  c = mix(uBelly, c, smoothstep(-0.55, -0.15, vAc.y));
  c = mix(uSecond * 0.7, c, step(-0.86, nz));                          // radome
  c = mix(c, uSecond, step(1.6, vAc.y));                              // fin tips
  // tail markings on the fins
  float fin = step(0.95, vAc.y) * step(0.3, nz);
  float mark = 0.0;
  if (uDecal > 0.5 && uDecal < 1.5) mark = step(1.12, vAc.y) * step(vAc.y, 1.42);
  else if (uDecal < 2.5) mark = step(0.55, fract((vAc.z + vAc.y * 0.9) * 0.75));
  else if (uDecal < 3.5) mark = mod(floor(vAc.z * 1.7) + floor(vAc.y * 1.7), 2.0);
  else if (uDecal < 4.5) mark = step(abs(vAc.y - 1.35 - (abs(fract(vAc.z * 0.8) - 0.5) - 0.25) * 0.9), 0.1);
  c = mix(c, uDecalColor, fin * mark * step(0.5, uDecal));
  c = mix(c, c * 0.45, smoothstep(0.78, 0.92, nz) * step(ax, 2.0));   // scorched exhaust area
  float lines = max(panelLine(vAc.z + 0.3, 1.55), panelLine(ax + 0.2, 1.3));
  c *= 1.0 - 0.28 * lines;
  diffuseColor.rgb = c;
}`,
      );
  };
  mat.customProgramCacheKey = () => 'afterburner-paint';
  return mat;
}

export class AircraftModel {
  readonly root = new THREE.Group();
  readonly spec: ManifestAircraft;
  private gearDown: THREE.Object3D[] = [];
  private gearUp: THREE.Object3D[] = [];
  private canopy: THREE.Object3D[] = [];
  private lights: { mesh: THREE.Mesh; phase: number }[] = [];
  private gearClip: { mixer: THREE.AnimationMixer; action: THREE.AnimationAction; duration: number } | null = null;

  private constructor(spec: ManifestAircraft) {
    this.spec = spec;
    this.root.name = `aircraft:${spec.id}`;
  }

  static async load(id: string, opts: { paint?: string; decal?: string; lod?: boolean } = {}): Promise<AircraftModel> {
    const manifest = await loadManifest();
    const spec = manifest.aircraft.find((a) => a.id === id);
    if (!spec) throw new Error(`unknown aircraft ${id}`);
    const gltf = await loader.loadAsync(opts.lod ? spec.lod : spec.model);
    const model = new AircraftModel(spec);
    model.setup(gltf, opts.paint ?? 'ghost', opts.decal ?? 'none');
    return model;
  }

  private setup(gltf: { scene: THREE.Group; animations: THREE.AnimationClip[] }, paintKey: string, decalKey: string) {
    const scene = gltf.scene;

    // Su-30: its single clip retracts the landing gear (0 = down, end = up).
    if (gltf.animations.length) {
      const mixer = new THREE.AnimationMixer(scene);
      const action = mixer.clipAction(gltf.animations[0]);
      action.play();
      action.paused = true;
      this.gearClip = { mixer, action, duration: gltf.animations[0].duration };
      this.poseGear(0);
    }

    this.root.add(scene);
    this.root.updateMatrixWorld(true);
    const textured = this.spec.source !== 'collection';
    const paint = PAINTS[paintKey] ?? PAINTS.ghost;
    const decal = DECALS[decalKey] ?? DECALS.none;

    scene.traverse((o) => {
      const name = o.name;
      if (name === 'GearDown') this.gearDown.push(o);
      if (name === 'GearUp') this.gearUp.push(o);
      if (name === 'Canopy') this.canopy.push(o);
      if (!(o instanceof THREE.Mesh)) return;
      // Part names survive on the node or on its parent, depending on quantization.
      const part = [o.name, o.parent?.name ?? ''];
      const is = (n: string) => part.includes(n);

      if (textured) {
        const m = o.material as THREE.MeshStandardMaterial;
        m.side = THREE.DoubleSide;
        if (m.map) {
          // Pixel-art textures: keep texels crisp.
          m.map.magFilter = THREE.NearestFilter;
          m.map.needsUpdate = true;
        }
        if (/light_texture/.test(m.name)) {
          m.emissive = new THREE.Color(0xffffff);
          m.emissiveMap = m.map;
          this.lights.push({ mesh: o, phase: this.lights.length < 2 ? 0 : 0.5 });
        } else {
          m.roughness = 0.55;
          m.metalness = 0.25;
        }
      } else if (is('Airframe') || is('GearUp')) {
        // Mesh-local -> aircraft space (root is still at the origin here).
        o.material = paintMaterial(paint, decal, o.matrixWorld.clone(), this.spec.size[2] / 2);
      } else if (is('Canopy')) {
        o.material = new THREE.MeshStandardMaterial({
          color: 0x1d2f45, roughness: 0.05, metalness: 0.9, transparent: true, opacity: 0.55,
          side: THREE.FrontSide, envMapIntensity: 1.6,
        });
        o.renderOrder = 2;
      }
    });
    for (const g of this.gearDown) g.visible = false;
  }

  setGear(down: boolean): void {
    for (const g of this.gearDown) g.visible = down;
    for (const g of this.gearUp) g.visible = !down;
    this.poseGear(down ? 1 : 0);
  }

  /** Animated gear only: 0 retracted, 1 fully down. */
  poseGear(extended: number): void {
    const g = this.gearClip;
    if (!g) return;
    // just short of the end: a time equal to the duration would wrap to the start
    g.action.time = Math.min(g.duration - 1e-4, (1 - extended) * g.duration);
    g.mixer.update(0);
  }

  /** Lowest point of what is currently visible, relative to the model origin. */
  floorOffset(): number {
    this.root.updateMatrixWorld(true);
    const box = new THREE.Box3();
    const part = new THREE.Box3();
    this.root.traverseVisible((o) => {
      if (!(o instanceof THREE.Mesh) || o.userData.effect) return;
      o.geometry.computeBoundingBox();
      box.union(part.copy(o.geometry.boundingBox!).applyMatrix4(o.matrixWorld));
    });
    return box.min.y - this.root.position.y;
  }

  /** The canopy bubble is hidden from the pilot's own eye point. */
  setCockpitView(inside: boolean): void {
    for (const c of this.canopy) c.visible = !inside;
  }

  update(time: number): void {
    for (const l of this.lights) l.mesh.visible = (time * 0.9 + l.phase) % 1 < 0.55;
  }

  dispose(): void {
    this.root.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
        const m = o.material as THREE.MeshStandardMaterial;
        m.map?.dispose();
        m.dispose();
      }
    });
    this.root.removeFromParent();
  }
}
