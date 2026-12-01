// Look of each map: sky, light, fog, ground colours and cloud cover. The ground
// shape itself lives in shared/terrain.ts so the server collides with it too.
import * as THREE from 'three';
import { canyonCut, CITY_RADIUS, valueNoise, type MapId } from '../../shared/terrain';

export interface Environment {
  sun: THREE.Vector3;
  sunColor: number;
  sunIntensity: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  exposure: number;
  fogColor: number;
  fogDensity: number;
  sky: {
    zenith: THREE.Color;
    mid: THREE.Color;
    horizon: THREE.Color;
    glow: THREE.Color; // halo round the sun or moon
    disc: THREE.Color; // the disc itself
    band: THREE.Color; // warm band low on the sunward side
    horizonGlow: THREE.Color; // light from below the horizon (city glow)
    cloud: THREE.Color; // painted high cloud
    cloudAmount: number;
    cover: number; // 0 wisps, 0.4 overcast
    stars: number;
    discSize?: number;
  };
  clouds: { shadow: THREE.Color; lit: THREE.Color; glow: THREE.Color; layout: MapId };
  sea: { color: number; chop: number };
  /** Colour of the ground at a point. */
  paint(x: number, z: number, y: number, out: THREE.Color): void;
  rain: boolean;
  lightning: boolean;
  city: boolean;
}

const col = (r: number, g: number, b: number) => new THREE.Color(r, g, b);
const hex = (h: number) => new THREE.Color(h);

const tmp = new THREE.Color();

function paintCloudNine(x: number, z: number, y: number, c: THREE.Color): void {
  const v = valueNoise(x / 340, z / 340);
  if (y < 25) c.setHex(0xb8a57a);
  else if (y < 380) c.setHex(0x3d5a37).lerp(tmp.setHex(0x24412f), v);
  else c.setHex(0x6b6259).lerp(tmp.setHex(0x24412f), Math.max(0, 0.7 - (y - 380) / 400) * v);
  if (y + v * 220 > 900) c.lerp(tmp.setHex(0xe9eef4), Math.min(1, (y + v * 220 - 900) / 120));
  c.multiplyScalar(0.85 + valueNoise(x / 90, z / 90) * 0.3);
}

function paintCanyon(x: number, z: number, y: number, c: THREE.Color): void {
  const v = valueNoise(x / 420, z / 420);
  // sandstone strata, wobbling a little with position
  const strata = Math.sin(y * 0.085 + v * 2.4) * 0.5 + 0.5;
  c.setHex(0xa4552f).lerp(tmp.setHex(0xd39158), strata);
  c.lerp(tmp.setHex(0xe7c08c), Math.max(0, strata - 0.75) * 2);
  const cut = canyonCut(x, z);
  if (cut > 0.55) c.lerp(tmp.setHex(0x6e4a32), (cut - 0.55) * 1.6).lerp(tmp.setHex(0x55603a), Math.max(0, v - 0.55) * (cut - 0.55) * 3);
  if (Math.hypot(x, z) > 11000) c.lerp(tmp.setHex(0x7a5a55), 0.45);
  c.multiplyScalar(0.82 + valueNoise(x / 70, z / 70) * 0.3);
}

function paintStorm(x: number, z: number, y: number, c: THREE.Color): void {
  const v = valueNoise(x / 260, z / 260);
  if (y < 8) c.setHex(0x262626);
  else if (y < 260) c.setHex(0x2d4529).lerp(tmp.setHex(0x1f3322), v);
  else c.setHex(0x3a3531).lerp(tmp.setHex(0x221e1c), Math.min(1, (y - 260) / 400));
  c.multiplyScalar(0.8 + valueNoise(x / 60, z / 60) * 0.35);
}

function paintCity(x: number, z: number, y: number, c: THREE.Color): void {
  const r = Math.hypot(x, z);
  const river = Math.abs(z - Math.sin(x / 2600) * 1400 - 900) < 250 && r < CITY_RADIUS;
  if (river) c.setHex(0x0a1520);
  else if (r < CITY_RADIUS) c.setHex(0x1f2228).lerp(tmp.setHex(0x16191e), valueNoise(x / 400, z / 400));
  else c.setHex(0x161d16).lerp(tmp.setHex(0x22261f), Math.min(1, y / 300));
  c.multiplyScalar(0.85 + valueNoise(x / 80, z / 80) * 0.3);
}

export const ENVIRONMENTS: Record<MapId, Environment> = {
  cloudnine: {
    sun: new THREE.Vector3(-0.45, 0.36, -0.82).normalize(),
    sunColor: 0xffdcab,
    sunIntensity: 2.7,
    hemiSky: 0xbcd8ff,
    hemiGround: 0x33414f,
    hemiIntensity: 0.7,
    exposure: 1,
    fogColor: 0xa6c6e6,
    fogDensity: 0.000044,
    sky: {
      zenith: col(0.045, 0.17, 0.46),
      mid: col(0.2, 0.44, 0.76),
      horizon: hex(0xa6c6e6),
      glow: col(1.0, 0.72, 0.36),
      disc: col(6, 5.4, 4.2),
      band: col(0.5, 0.26, 0.08),
      horizonGlow: col(0, 0, 0),
      cloud: col(1.0, 0.96, 0.9),
      cloudAmount: 0.4,
      cover: 0,
      stars: 0,
    },
    clouds: { shadow: col(0.3, 0.4, 0.58), lit: col(1.0, 0.93, 0.82), glow: col(0.55, 0.36, 0.14), layout: 'cloudnine' },
    sea: { color: 0x12365a, chop: 1 },
    paint: paintCloudNine,
    rain: false,
    lightning: false,
    city: false,
  },
  canyon: {
    sun: new THREE.Vector3(0.35, 0.58, -0.73).normalize(),
    sunColor: 0xfff0d8,
    sunIntensity: 3.0,
    hemiSky: 0xc9dcf2,
    hemiGround: 0x6a4630,
    hemiIntensity: 0.75,
    exposure: 0.95,
    fogColor: 0xd6c2a4,
    fogDensity: 0.00004,
    sky: {
      zenith: col(0.07, 0.2, 0.5),
      mid: col(0.32, 0.52, 0.78),
      horizon: hex(0xd8c4a6),
      glow: col(1.0, 0.88, 0.66),
      disc: col(6, 5.8, 5.2),
      band: col(0.25, 0.14, 0.05),
      horizonGlow: col(0, 0, 0),
      cloud: col(1, 0.98, 0.95),
      cloudAmount: 0.22,
      cover: 0,
      stars: 0,
    },
    clouds: { shadow: col(0.45, 0.47, 0.55), lit: col(1.0, 0.97, 0.92), glow: col(0.35, 0.25, 0.12), layout: 'canyon' },
    sea: { color: 0x2a3e4a, chop: 0.5 },
    paint: paintCanyon,
    rain: false,
    lightning: false,
    city: false,
  },
  storm: {
    sun: new THREE.Vector3(0.2, 0.7, 0.68).normalize(),
    sunColor: 0xc8d2e0,
    sunIntensity: 1.1,
    hemiSky: 0x8d99a8,
    hemiGround: 0x1d2328,
    hemiIntensity: 1.0,
    exposure: 1.05,
    fogColor: 0x56606a,
    fogDensity: 0.000105,
    sky: {
      zenith: col(0.12, 0.135, 0.16),
      mid: col(0.21, 0.235, 0.265),
      horizon: hex(0x56606a),
      glow: col(0.08, 0.09, 0.1),
      disc: col(0, 0, 0),
      band: col(0, 0, 0),
      horizonGlow: col(0, 0, 0),
      cloud: col(0.11, 0.12, 0.14),
      cloudAmount: 0.85,
      cover: 0.32,
      stars: 0,
    },
    clouds: { shadow: col(0.17, 0.19, 0.22), lit: col(0.46, 0.5, 0.55), glow: col(0, 0, 0), layout: 'storm' },
    sea: { color: 0x1b2a30, chop: 2.2 },
    paint: paintStorm,
    rain: true,
    lightning: true,
    city: false,
  },
  city: {
    sun: new THREE.Vector3(0.5, 0.42, -0.76).normalize(), // the moon
    sunColor: 0x9db4e0,
    sunIntensity: 0.9,
    hemiSky: 0x26355a,
    hemiGround: 0x6a4224, // sodium glow from the streets
    hemiIntensity: 1.25,
    exposure: 1.2,
    fogColor: 0x161b2c,
    fogDensity: 0.000058,
    sky: {
      zenith: col(0.004, 0.008, 0.025),
      mid: col(0.012, 0.022, 0.055),
      horizon: hex(0x1a2036),
      glow: col(0.05, 0.07, 0.12),
      disc: col(2.6, 2.7, 2.9),
      band: col(0, 0, 0),
      horizonGlow: col(0.2, 0.11, 0.05),
      cloud: col(0.07, 0.06, 0.07),
      cloudAmount: 0.35,
      cover: 0,
      stars: 0.9,
      discSize: 0.3,
    },
    clouds: { shadow: col(0.05, 0.06, 0.1), lit: col(0.2, 0.2, 0.28), glow: col(0.05, 0.05, 0.08), layout: 'city' },
    sea: { color: 0x070d16, chop: 0.6 },
    paint: paintCity,
    rain: false,
    lightning: false,
    city: true,
  },
};
