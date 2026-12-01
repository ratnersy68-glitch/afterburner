// The world around the fight: sky, ground, sea, clouds and weather for whichever
// map is loaded. Only one map is built at a time.
import * as THREE from 'three';
import { ARENA_RADIUS, buildingAt, CITY_BLOCK, CITY_RADIUS, landHeight, valueNoise, type MapId } from '../../shared/terrain';
import type { Quality } from '../settings';
import { ENVIRONMENTS, type Environment } from './environments';

// ---- sky ------------------------------------------------------------------

const SKY_FRAG = /* glsl */ `
uniform vec3 uSun, uZenith, uMid, uHorizon, uGlow, uDisc, uBand, uHorizonGlow, uCloud;
uniform float uTime, uCloudAmount, uCover, uStars, uFlash, uDiscSize;
varying vec3 vDir;
float h(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7))) * 43758.5453); }
float h3(vec3 p){ return fract(sin(dot(p, vec3(127.1,311.7,74.7))) * 43758.5453); }
float n(vec2 p){ vec2 i=floor(p), f=fract(p); f=f*f*(3.0-2.0*f);
  return mix(mix(h(i),h(i+vec2(1,0)),f.x), mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x), f.y); }
float fbm(vec2 p){ float a=0.5, s=0.0; for(int i=0;i<4;i++){ s+=a*n(p); p*=2.13; a*=0.5; } return s; }
void main(){
  vec3 d = normalize(vDir);
  float y = max(d.y, 0.0);
  vec3 col = mix(uHorizon, uMid, smoothstep(0.0, 0.22, y));
  col = mix(col, uZenith, smoothstep(0.18, 0.85, y));
  float s = max(dot(d, uSun), 0.0);
  col += uGlow * (pow(s, 6.0) * 0.24 + pow(s, 80.0) * 0.55);
  col += uDisc * smoothstep(1.0 - 0.00065 * uDiscSize, 1.0 - 0.0003 * uDiscSize, s);
  col += uBand * pow(s, 2.0) * (1.0 - smoothstep(0.0, 0.2, y));
  col += uHorizonGlow * (1.0 - smoothstep(0.0, 0.16, y));
  if (uStars > 0.0 && d.y > 0.0) {
    vec3 q = d * 260.0;
    vec3 cell = floor(q);
    float star = step(0.9965, h3(cell)) * smoothstep(0.22, 0.0, length(fract(q) - 0.5));
    col += vec3(0.9, 0.93, 1.0) * star * uStars * (0.4 + 0.6 * h3(cell + 1.0)) * smoothstep(0.02, 0.2, y);
  }
  float c = 0.0;
  if (d.y > 0.0) {
    vec2 uv = d.xz / (d.y + 0.12);
    c = smoothstep(0.52 - uCover, 0.86 - uCover, fbm(uv * vec2(1.3, 3.4) + uTime * 0.003));
    col = mix(col, uCloud, c * uCloudAmount * smoothstep(0.0, 0.16, d.y));
  }
  col = mix(col, uHorizon * 0.9, smoothstep(0.0, -0.08, d.y));
  col += vec3(0.7, 0.76, 0.95) * uFlash * (0.35 + 0.65 * c);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}`;

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main(){
  vDir = position;
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = p.xyww;
}`;

function createSky(env: Environment): THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial> {
  const k = env.sky;
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(100, 32, 24),
    new THREE.ShaderMaterial({
      uniforms: {
        uSun: { value: env.sun }, uZenith: { value: k.zenith }, uMid: { value: k.mid }, uHorizon: { value: k.horizon },
        uGlow: { value: k.glow }, uDisc: { value: k.disc }, uBand: { value: k.band }, uHorizonGlow: { value: k.horizonGlow },
        uCloud: { value: k.cloud }, uCloudAmount: { value: k.cloudAmount }, uCover: { value: k.cover }, uStars: { value: k.stars },
        uTime: { value: 0 }, uFlash: { value: 0 }, uDiscSize: { value: k.discSize ?? 1 },
      },
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
    }),
  );
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  return sky;
}

// ---- ground and sea -------------------------------------------------------

/** Lamp-lit streets drawn on the city ground from world position. */
function streetLights(mat: THREE.MeshStandardMaterial): void {
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vW;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vW;')
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
vec2 g = fract(vW.xz / ${CITY_BLOCK.toFixed(1)});
vec2 e = min(g, 1.0 - g) * ${CITY_BLOCK.toFixed(1)};
float street = 1.0 - smoothstep(1.5, 4.0, min(e.x, e.y));
float avenue = 1.0 - smoothstep(3.0, 12.0, min(e.x, e.y));
float r = length(vW.xz);
float inside = 1.0 - smoothstep(${(CITY_RADIUS * 0.85).toFixed(1)}, ${CITY_RADIUS.toFixed(1)}, r);
float river = step(250.0, abs(vW.z - sin(vW.x / 2600.0) * 1400.0 - 900.0));
float far = smoothstep(1500.0, 6000.0, length(vW - cameraPosition));
float lamps = mix(street * 0.8 + avenue * 0.12, 0.06, far) * inside * river;
totalEmissiveRadiance += vec3(1.0, 0.55, 0.2) * lamps;`,
      );
  };
}

function terrainChunks(env: Environment, map: MapId, segments: number): THREE.Group {
  const group = new THREE.Group();
  const extent = 44000;
  const n = 8;
  const size = extent / n;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0, flatShading: true });
  if (env.city) streetLights(mat);
  const c = new THREE.Color();

  for (let cx = 0; cx < n; cx++) {
    for (let cz = 0; cz < n; cz++) {
      const ox = -extent / 2 + (cx + 0.5) * size;
      const oz = -extent / 2 + (cz + 0.5) * size;
      // the city centre needs finer ground to draw its river banks
      const inner = env.city && Math.hypot(ox, oz) < 9000 ? 1.5 : 1;
      const geo = new THREE.PlaneGeometry(size, size, Math.round(segments * inner), Math.round(segments * inner));
      geo.rotateX(-Math.PI / 2);
      const pos = geo.attributes.position as THREE.BufferAttribute;
      const colors = new Float32Array(pos.count * 3);
      let highest = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i) + ox;
        const z = pos.getZ(i) + oz;
        const y = landHeight(x, z, map);
        highest = Math.max(highest, y);
        pos.setY(i, y);
        env.paint(x, z, y, c);
        colors.set([c.r, c.g, c.b], i * 3);
      }
      if (highest <= 0) {
        geo.dispose();
        continue; // entirely under water
      }
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geo.computeBoundingSphere();
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(ox, 0, oz);
      group.add(mesh);
    }
  }
  return group;
}

function sea(env: Environment): THREE.Mesh {
  const mat = new THREE.MeshStandardMaterial({ color: env.sea.color, roughness: 0.28, metalness: 0.15 });
  const chop = env.sea.chop.toFixed(2);
  mat.customProgramCacheKey = () => `sea-${chop}`;
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vW;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvW = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vW;')
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
float swell = sin(vW.x * 0.0041 + sin(vW.z * 0.0027) * 2.0) * sin(vW.z * 0.0035 + vW.x * 0.0011);
float chop = sin(vW.x * 0.021 + vW.z * 0.013) * sin(vW.z * 0.027 - vW.x * 0.009);
diffuseColor.rgb *= 1.0 + swell * 0.22 + chop * 0.08 * ${chop} * (1.0 - smoothstep(1500.0, 5000.0, length(vW - cameraPosition)));`,
      );
  };
  return new THREE.Mesh(new THREE.CircleGeometry(60000, 64).rotateX(-Math.PI / 2), mat);
}

// ---- city -----------------------------------------------------------------

const WINDOWS = /* glsl */ `
float wh(vec3 p){ return fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))) * 43758.5453); }
`;

/** Towers as one instanced batch, windows lit in the shader, beacons on top. */
class City {
  readonly group = new THREE.Group();
  private beacons: THREE.Points;

  constructor() {
    const list: { x: number; z: number; w: number; d: number; h: number; seed: number }[] = [];
    const k = Math.ceil(CITY_RADIUS / CITY_BLOCK);
    for (let cx = -k; cx < k; cx++) for (let cz = -k; cz < k; cz++) {
      const b = buildingAt(cx, cz);
      if (b) list.push(b);
    }
    const geo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
    const seeds = new Float32Array(list.length);
    const mat = new THREE.MeshStandardMaterial({ color: 0x1b202b, roughness: 0.55, metalness: 0.35 });
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float seed; varying float vSeed; varying vec3 vWP; varying vec3 vWN;')
        .replace(
          '#include <begin_vertex>',
          `#include <begin_vertex>
vSeed = seed;
vWP = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
vWN = normalize(mat3(modelMatrix * instanceMatrix) * objectNormal);`,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\nvarying float vSeed; varying vec3 vWP; varying vec3 vWN;\n${WINDOWS}`)
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
if (abs(vWN.y) < 0.5) {
  float u = abs(vWN.x) > 0.5 ? vWP.z : vWP.x;
  vec2 cell = vec2(u / 3.6, vWP.y / 4.2);
  vec2 f = fract(cell);
  float pane = step(0.16, f.x) * step(f.x, 0.84) * step(0.22, f.y) * step(f.y, 0.78);
  vec3 id = vec3(floor(cell), vSeed * 97.0 + (abs(vWN.x) > 0.5 ? 0.0 : 31.0));
  float lit = step(0.58 - vSeed * 0.2, wh(id));
  vec3 tint = mix(vec3(1.0, 0.72, 0.42), vec3(0.62, 0.78, 1.0), step(0.7, wh(id + 5.0)));
  float near = 1.0 - smoothstep(1200.0, 4500.0, length(vWP - cameraPosition));
  vec3 windows = mix(tint * 0.14, tint * pane * lit * 0.95, near);
  totalEmissiveRadiance += windows * step(3.0, vWP.y);
}`,
        );
    };
    const mesh = new THREE.InstancedMesh(geo, mat, list.length);
    const m = new THREE.Matrix4();
    const beacon: number[] = [];
    list.forEach((b, i) => {
      m.makeScale(b.w, b.h, b.d).setPosition(b.x, 0, b.z);
      mesh.setMatrixAt(i, m);
      seeds[i] = b.seed;
      if (b.h > 260) beacon.push(b.x, b.h + 4, b.z);
    });
    geo.setAttribute('seed', new THREE.InstancedBufferAttribute(seeds, 1));
    mesh.computeBoundingSphere();
    this.beacons = new THREE.Points(
      new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(beacon, 3)),
      new THREE.PointsMaterial({ color: 0xff3020, size: 3, sizeAttenuation: false, toneMapped: false }),
    );
    this.group.add(mesh, this.beacons);
  }

  update(time: number): void {
    this.beacons.visible = time % 1.6 < 0.7;
  }

  dispose(): void {
    this.group.traverse((o) => {
      if (o instanceof THREE.Mesh || o instanceof THREE.Points) {
        o.geometry.dispose();
        (o.material as THREE.Material).dispose();
      }
    });
  }
}

// ---- weather --------------------------------------------------------------

const RAIN_BOX = 360;

class Rain {
  readonly mesh: THREE.LineSegments<THREE.BufferGeometry, THREE.ShaderMaterial>;

  constructor(count: number) {
    const seed = new Float32Array(count * 6);
    const end = new Float32Array(count * 2);
    for (let i = 0; i < count; i++) {
      const x = Math.random() * RAIN_BOX, y = Math.random() * RAIN_BOX, z = Math.random() * RAIN_BOX;
      seed.set([x, y, z, x, y, z], i * 6);
      end[i * 2 + 1] = 1;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(seed, 3));
    geo.setAttribute('end', new THREE.BufferAttribute(end, 1));
    this.mesh = new THREE.LineSegments(
      geo,
      new THREE.ShaderMaterial({
        uniforms: { uCam: { value: new THREE.Vector3() }, uRel: { value: new THREE.Vector3() }, uTime: { value: 0 } },
        vertexShader: /* glsl */ `
attribute float end; uniform vec3 uCam; uniform vec3 uRel; uniform float uTime; varying float vA;
void main(){
  const float B = ${RAIN_BOX.toFixed(1)};
  vec3 fall = vec3(7.0, -42.0, 4.0);
  vec3 p = mod(position + fall * uTime - uCam + B * 0.5, B) - B * 0.5;
  float d = length(p);
  p += uCam + uRel * 0.022 * end;
  vA = (1.0 - smoothstep(B * 0.25, B * 0.5, d)) * smoothstep(3300.0, 2900.0, p.y) * mix(0.55, 0.15, end);
  gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
}`,
        fragmentShader: 'varying float vA; void main(){ gl_FragColor = vec4(0.72, 0.78, 0.86, vA); }',
        transparent: true,
        depthWrite: false,
      }),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 4;
  }

  update(camera: THREE.Vector3, velocity: THREE.Vector3, time: number): void {
    const u = this.mesh.material.uniforms;
    u.uCam.value.copy(camera);
    // streaks stretch along the rain's motion relative to the viewer
    u.uRel.value.set(7, -42, 4).sub(velocity);
    u.uTime.value = time;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}

/** Flashes in the overcast and, now and then, a visible bolt to the sea. */
class Lightning {
  readonly bolt: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  flash = 0;
  private wait = 3;
  private boltLife = 0;
  private second = -1;

  constructor() {
    this.bolt = new THREE.LineSegments(
      new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(64 * 6), 3)),
      new THREE.LineBasicMaterial({ color: 0xe6ecff, transparent: true, toneMapped: false, fog: false }),
    );
    this.bolt.frustumCulled = false;
    this.bolt.visible = false;
  }

  /** Returns the distance of a new strike, for thunder, or null. */
  update(camera: THREE.Vector3, dt: number): number | null {
    this.flash *= Math.exp(-dt * 9);
    this.boltLife -= dt;
    this.bolt.visible = this.boltLife > 0;
    this.bolt.material.opacity = Math.max(0, Math.min(1, this.boltLife * 6));
    if (this.second > 0) {
      this.second -= dt;
      if (this.second <= 0) this.flash = 0.8; // the familiar double flicker
    }
    this.wait -= dt;
    if (this.wait > 0) return null;
    this.wait = 4 + Math.random() * 9;
    const a = Math.random() * Math.PI * 2;
    const r = 2500 + Math.random() * 7000;
    const x = camera.x + Math.cos(a) * r;
    const z = camera.z + Math.sin(a) * r;
    this.flash = 1;
    this.second = 0.12;
    if (Math.random() < 0.6) this.strike(x, z);
    return r;
  }

  private strike(x: number, z: number): void {
    const pos = this.bolt.geometry.attributes.position as THREE.BufferAttribute;
    let px = x, py = 3200, pz = z;
    let i = 0;
    const segment = (nx: number, ny: number, nz: number) => {
      if (i >= 64) return;
      pos.setXYZ(i * 2, px, py, pz);
      pos.setXYZ(i * 2 + 1, nx, ny, nz);
      i++;
    };
    while (py > 0 && i < 56) {
      const nx = px + (Math.random() - 0.5) * 160;
      const nz = pz + (Math.random() - 0.5) * 160;
      const ny = Math.max(0, py - 60 - Math.random() * 90);
      // occasional short fork
      if (Math.random() < 0.15) {
        const keep = [px, py, pz];
        segment(px + (Math.random() - 0.5) * 300, py - 120, pz + (Math.random() - 0.5) * 300);
        [px, py, pz] = keep;
      }
      segment(nx, ny, nz);
      px = nx; py = ny; pz = nz;
    }
    this.bolt.geometry.setDrawRange(0, i * 2);
    pos.needsUpdate = true;
    this.boltLife = 0.28;
  }

  dispose(): void {
    this.bolt.geometry.dispose();
    this.bolt.material.dispose();
  }
}

// ---- clouds ---------------------------------------------------------------

function puffTexture(): THREE.Texture {
  const s = 128;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = s;
  const g = canvas.getContext('2d')!;
  const img = g.createImageData(s, s);
  for (let y = 0; y < s; y++) {
    for (let x = 0; x < s; x++) {
      const dx = (x / s) * 2 - 1;
      const dy = (y / s) * 2 - 1;
      let f = 0;
      let amp = 0.5;
      let freq = 4;
      for (let o = 0; o < 4; o++) {
        f += valueNoise((x / s) * freq + o * 31, (y / s) * freq - o * 17) * amp;
        amp *= 0.5;
        freq *= 2;
      }
      const r = Math.hypot(dx, dy) + (f - 0.47) * 0.85;
      const a = Math.max(0, Math.min(1, (0.95 - r) / 0.55));
      const i = (y * s + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = Math.round(200 + f * 55);
      img.data[i + 3] = Math.round(a * a * (3 - 2 * a) * 255 * (1 - Math.min(1, Math.max(0, (Math.hypot(dx, dy) - 0.8) / 0.2))));
    }
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  return tex;
}

interface Puff {
  x: number; y: number; z: number; size: number; shade: number; rot: number; alpha: number; d: number;
}

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function layoutPuffs(layout: MapId, density: number): Puff[] {
  const rnd = seeded(9);
  const puffs: Puff[] = [];
  const cluster = (cx: number, cy: number, cz: number, w: number, h: number, count: number, alpha = 0.78) => {
    const n = Math.max(5, Math.round(count * density));
    // Fewer puffs are drawn larger so the cloud keeps its volume.
    const grow = Math.pow(count / n, 0.3);
    for (let i = 0; i < n; i++) {
      const a = rnd() * Math.PI * 2;
      const r = Math.sqrt(rnd());
      const lift = rnd() * rnd();
      const y = lift * h * (1 - r * 0.75);
      puffs.push({
        x: cx + Math.cos(a) * r * w,
        y: cy + y,
        z: cz + Math.sin(a) * r * w * 0.8,
        size: w * (0.55 - r * 0.2 + rnd() * 0.25) * grow,
        shade: Math.min(1, y / (h * 0.55) + rnd() * 0.15),
        rot: rnd() * Math.PI * 2,
        alpha: alpha + rnd() * 0.2,
        d: 0,
      });
    }
  };
  const around = (count: number, inner: number, outer: number, place: (x: number, z: number, i: number) => void) => {
    for (let i = 0; i < count; i++) {
      const a = rnd() * Math.PI * 2;
      const r = inner + Math.sqrt(rnd()) * (outer - inner);
      place(Math.cos(a) * r, Math.sin(a) * r, i);
    }
  };
  const ring = (count: number, y0: number, alpha = 0.78) => {
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + rnd() * 0.1;
      const r = 19000 + rnd() * 5000;
      cluster(Math.cos(a) * r, y0 + rnd() * 700, Math.sin(a) * r, 1300 + rnd() * 900, 900 + rnd() * 1300, 12, alpha);
    }
  };

  if (layout === 'cloudnine') {
    // a low deck under the fight, with every fourth cloud up at or above it
    around(64, 1200, ARENA_RADIUS * 1.15, (x, z, i) => {
      const w = 180 + rnd() * 340;
      let y = i % 4 === 0 ? 2300 + rnd() * 1800 : 850 + rnd() * 450;
      if (Math.abs(x) < 900 && z > 0 && z < 4500) y = 850; // keep the opening view clear
      cluster(x, y, z, w, w * (0.45 + rnd() * 0.4), 30);
    });
    // towering landmarks for orientation
    for (const [x, z, h] of [[-4200, -6800, 3600], [6900, -2100, 3000], [2500, 7600, 4200], [-8200, 3300, 2700]]) {
      for (let k = 0; k < 4; k++) {
        const w = 900 - k * 150;
        cluster(x + (rnd() - 0.5) * 300, 1100 + (h / 4) * k, z + (rnd() - 0.5) * 300, w, h / 3.2, 34);
      }
    }
    ring(40, 700);
  } else if (layout === 'canyon') {
    // fair-weather cumulus well above the mesas
    around(34, 1500, ARENA_RADIUS * 1.2, (x, z) => {
      const w = 220 + rnd() * 320;
      cluster(x, 3300 + rnd() * 900, z, w, w * 0.4, 22);
    });
    ring(26, 2400, 0.5);
  } else if (layout === 'storm') {
    // ragged scud below the overcast, and dark towers in the distance
    around(90, 600, ARENA_RADIUS * 1.2, (x, z, i) => {
      const w = 260 + rnd() * 420;
      const y = i % 3 === 0 ? 2700 + rnd() * 600 : 700 + rnd() * 900;
      if (Math.abs(x) < 800 && Math.abs(z) < 4500 && y < 2600 && y > 1600) return;
      cluster(x, y, z, w, w * (0.35 + rnd() * 0.3), 22, 0.7);
    });
    for (const [x, z] of [[-6000, -5000], [7000, 4000], [-3000, 8500], [9000, -6500]]) {
      for (let k = 0; k < 5; k++) cluster(x + (rnd() - 0.5) * 400, 900 + k * 800, z + (rnd() - 0.5) * 400, 1300 - k * 120, 900, 30, 0.85);
    }
    ring(48, 500, 0.85);
  } else {
    around(26, 2000, ARENA_RADIUS * 1.2, (x, z) => {
      const w = 300 + rnd() * 400;
      cluster(x, 3400 + rnd() * 800, z, w, w * 0.35, 18, 0.55);
    });
  }
  return puffs;
}

const CLOUD_VERT = /* glsl */ `
attribute vec3 offset; attribute vec4 params; // size, shade, rotation, alpha
uniform vec3 uSun;
varying vec2 vUv; varying float vShade; varying float vAlpha; varying float vSunward; varying float vDist;
void main(){
  vUv = uv;
  vec4 mv = viewMatrix * vec4(offset, 1.0);
  float c = cos(params.z), s = sin(params.z);
  vec2 q = mat2(c, s, -s, c) * position.xy * params.x * 2.0;
  mv.xy += q;
  gl_Position = projectionMatrix * mv;
  vec3 toPuff = offset - cameraPosition;
  vDist = length(toPuff);
  vSunward = max(dot(toPuff / vDist, uSun), 0.0);
  // sun-side of each billboard is brighter
  vec3 sunView = (viewMatrix * vec4(uSun, 0.0)).xyz;
  vShade = clamp(params.y + dot(normalize(q + 0.0001), sunView.xy) * 0.22, 0.0, 1.0);
  // fade out as the camera flies through, so there is no popping
  vAlpha = params.w * smoothstep(params.x * 0.4, params.x * 2.0, vDist);
}`;

const CLOUD_FRAG = /* glsl */ `
uniform sampler2D uMap; uniform vec3 uHorizon; uniform float uFog;
uniform vec3 uShadow, uLit, uGlow; uniform float uFlash;
varying vec2 vUv; varying float vShade; varying float vAlpha; varying float vSunward; varying float vDist;
void main(){
  vec4 t = texture2D(uMap, vUv);
  float a = t.a * vAlpha;
  if (a < 0.012) discard;
  vec3 col = mix(uShadow, uLit, smoothstep(0.0, 1.0, vShade)) * (0.82 + t.r * 0.22);
  col += uGlow * pow(vSunward, 8.0) * (1.0 - t.a * 0.6);
  col += vec3(0.7, 0.76, 0.95) * uFlash * 0.8;
  float fog = 1.0 - exp(-pow(vDist * uFog * 0.7, 2.0));
  col = mix(col, uHorizon, fog);
  gl_FragColor = vec4(col, a * (1.0 - fog * 0.35));
  #include <colorspace_fragment>
}`;

class Clouds {
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, THREE.ShaderMaterial>;
  private puffs: Puff[];
  private offset: THREE.InstancedBufferAttribute;
  private params: THREE.InstancedBufferAttribute;
  private lastSort = new THREE.Vector3(Infinity, 0, 0);

  constructor(env: Environment, density: number) {
    this.puffs = layoutPuffs(env.clouds.layout, density);
    const quad = new THREE.PlaneGeometry(1, 1);
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = quad.index;
    geo.setAttribute('position', quad.attributes.position);
    geo.setAttribute('uv', quad.attributes.uv);
    this.offset = new THREE.InstancedBufferAttribute(new Float32Array(this.puffs.length * 3), 3);
    this.params = new THREE.InstancedBufferAttribute(new Float32Array(this.puffs.length * 4), 4);
    this.offset.setUsage(THREE.DynamicDrawUsage);
    this.params.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('offset', this.offset);
    geo.setAttribute('params', this.params);
    geo.instanceCount = this.puffs.length;
    this.mesh = new THREE.Mesh(
      geo,
      new THREE.ShaderMaterial({
        uniforms: {
          uMap: { value: puffTexture() },
          uSun: { value: env.sun },
          uHorizon: { value: new THREE.Color(env.fogColor) },
          uFog: { value: env.fogDensity },
          uShadow: { value: env.clouds.shadow },
          uLit: { value: env.clouds.lit },
          uGlow: { value: env.clouds.glow },
          uFlash: { value: 0 },
        },
        vertexShader: CLOUD_VERT,
        fragmentShader: CLOUD_FRAG,
        transparent: true,
        depthWrite: false,
      }),
    );
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
  }

  /** Back-to-front order only matters once the camera has moved a little. */
  update(camera: THREE.Vector3): void {
    if (camera.distanceToSquared(this.lastSort) < 120 * 120) return;
    this.lastSort.copy(camera);
    for (const p of this.puffs) p.d = (p.x - camera.x) ** 2 + (p.y - camera.y) ** 2 + (p.z - camera.z) ** 2;
    this.puffs.sort((a, b) => b.d - a.d);
    const o = this.offset.array as Float32Array;
    const q = this.params.array as Float32Array;
    this.puffs.forEach((p, i) => {
      o[i * 3] = p.x;
      o[i * 3 + 1] = p.y;
      o[i * 3 + 2] = p.z;
      q[i * 4] = p.size;
      q[i * 4 + 1] = p.shade;
      q[i * 4 + 2] = p.rot;
      q[i * 4 + 3] = p.alpha;
    });
    this.offset.needsUpdate = true;
    this.params.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    (this.mesh.material.uniforms.uMap.value as THREE.Texture).dispose();
    this.mesh.material.dispose();
  }
}

// ---- world ----------------------------------------------------------------

const DETAIL: Record<Quality, { terrain: number; clouds: number; rain: number }> = {
  low: { terrain: 28, clouds: 0.4, rain: 1200 },
  medium: { terrain: 44, clouds: 0.7, rain: 2500 },
  high: { terrain: 60, clouds: 1, rain: 4000 },
  ultra: { terrain: 80, clouds: 1.4, rain: 6000 },
};

function disposeTree(o: THREE.Object3D): void {
  o.traverse((x) => {
    if (x instanceof THREE.Mesh) {
      x.geometry.dispose();
      for (const m of [x.material].flat()) m.dispose();
    }
  });
}

export class World {
  readonly group = new THREE.Group();
  map: MapId | null = null;
  private env: Environment = ENVIRONMENTS.cloudnine;
  private sky: THREE.Mesh<THREE.SphereGeometry, THREE.ShaderMaterial> | null = null;
  private sun = new THREE.DirectionalLight();
  private hemi = new THREE.HemisphereLight();
  private seaMesh: THREE.Mesh | null = null;
  private clouds: Clouds | null = null;
  private terrain: THREE.Group | null = null;
  private city: City | null = null;
  private rain: Rain | null = null;
  private lightning: Lightning | null = null;
  private quality: Quality = 'medium';
  private density = 1;
  private built = { terrain: '', clouds: '', rain: '' };
  private envTarget: THREE.WebGLRenderTarget | null = null;
  private lastCamera = new THREE.Vector3();
  /** Called with the distance of each lightning strike, for thunder. */
  onThunder: (distance: number) => void = () => {};

  constructor(private scene: THREE.Scene, private renderer: THREE.WebGLRenderer) {
    scene.add(this.group);
    this.group.add(this.sun, this.hemi);
  }

  /** Build the chosen map. Nothing happens if it is already up. */
  setMap(map: MapId): void {
    if (map === this.map) return;
    this.map = map;
    const env = (this.env = ENVIRONMENTS[map]);
    this.scene.fog = new THREE.FogExp2(env.fogColor, env.fogDensity);
    this.renderer.toneMappingExposure = env.exposure;

    this.sky?.removeFromParent();
    this.sky?.geometry.dispose();
    this.sky?.material.dispose();
    this.sky = createSky(env);

    // sky-lit reflections for the paintwork
    const envScene = new THREE.Scene();
    const envSky = createSky(env);
    envScene.add(envSky);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envTarget?.dispose();
    this.envTarget = pmrem.fromScene(envScene, 0, 1, 1000);
    this.scene.environment = this.envTarget.texture;
    pmrem.dispose();
    envSky.geometry.dispose();
    envSky.material.dispose();

    this.sun.color.setHex(env.sunColor);
    this.sun.intensity = env.sunIntensity;
    this.sun.position.copy(env.sun);
    this.hemi.color.setHex(env.hemiSky);
    this.hemi.groundColor.setHex(env.hemiGround);
    this.hemi.intensity = env.hemiIntensity;

    if (this.seaMesh) disposeTree(this.seaMesh);
    this.seaMesh?.removeFromParent();
    this.seaMesh = sea(env);

    this.city?.group.removeFromParent();
    this.city?.dispose();
    this.city = env.city ? new City() : null;

    this.lightning?.bolt.removeFromParent();
    this.lightning?.dispose();
    this.lightning = env.lightning ? new Lightning() : null;

    this.group.add(this.sky, this.seaMesh);
    if (this.city) this.group.add(this.city.group);
    if (this.lightning) this.group.add(this.lightning.bolt);
    this.built = { terrain: '', clouds: '', rain: '' };
    this.rebuild();
  }

  setDetail(quality: Quality, density: number): void {
    this.quality = quality;
    this.density = density;
    this.rebuild();
  }

  private rebuild(): void {
    if (!this.map) return;
    const d = DETAIL[this.quality];
    const key = (...v: unknown[]) => `${this.map}/${v.join('/')}`;
    if (this.built.clouds !== key(d.clouds, this.density)) {
      this.clouds?.mesh.removeFromParent();
      this.clouds?.dispose();
      this.clouds = new Clouds(this.env, d.clouds * this.density);
      this.group.add(this.clouds.mesh);
      this.built.clouds = key(d.clouds, this.density);
    }
    if (this.built.terrain !== key(d.terrain)) {
      if (this.terrain) disposeTree(this.terrain);
      this.terrain?.removeFromParent();
      this.terrain = terrainChunks(this.env, this.map, d.terrain);
      this.group.add(this.terrain);
      this.built.terrain = key(d.terrain);
    }
    if (this.built.rain !== key(d.rain)) {
      this.rain?.mesh.removeFromParent();
      this.rain?.dispose();
      this.rain = this.env.rain ? new Rain(d.rain) : null;
      if (this.rain) this.group.add(this.rain.mesh);
      this.built.rain = key(d.rain);
    }
  }

  update(camera: THREE.Camera, time: number, dt: number): void {
    const p = camera.position;
    const velocity = p.clone().sub(this.lastCamera).divideScalar(Math.max(dt, 1e-3));
    if (velocity.length() > 900) velocity.set(0, 0, 0); // a cut, not motion
    this.lastCamera.copy(p);
    if (!this.sky) return;
    this.sky.position.copy(p);
    this.sky.material.uniforms.uTime.value = time;
    this.clouds?.update(p);
    this.city?.update(time);
    this.rain?.update(p, velocity, time);
    let flash = 0;
    if (this.lightning) {
      const strike = dt > 0 ? this.lightning.update(p, dt) : null;
      if (strike !== null) this.onThunder(strike);
      flash = this.lightning.flash;
    }
    this.sky.material.uniforms.uFlash.value = flash * 0.5;
    if (this.clouds) this.clouds.mesh.material.uniforms.uFlash.value = flash;
    this.hemi.intensity = this.env.hemiIntensity + flash * 1.6;
  }
}
