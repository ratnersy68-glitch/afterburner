export type Quality = 'low' | 'medium' | 'high' | 'ultra';

export const ACTIONS = {
  throttleUp: 'Throttle up',
  throttleDown: 'Throttle down',
  rollLeft: 'Roll left',
  rollRight: 'Roll right',
  yawLeft: 'Yaw left',
  yawRight: 'Yaw right',
  pitchUp: 'Pitch up',
  pitchDown: 'Pitch down',
  boost: 'Afterburner',
  camera: 'Change camera',
  recenter: 'Recenter aim',
  fire: 'Cannon (also left mouse)',
  missile: 'Missile (also right mouse)',
  flare: 'Flares',
  scoreboard: 'Scoreboard (hold)',
} as const;

export type Action = keyof typeof ACTIONS;

export interface Settings {
  controlMode: 'aim' | 'stick';
  sensitivity: number;
  invertY: boolean;
  assist: boolean;
  cameraDistance: number;
  quality: Quality;
  cloudDensity: number;
  dynamicResolution: boolean;
  showFps: boolean;
  effectsVolume: number;
  musicVolume: number;
  engineVolume: number;
  aircraft: string;
  paint: string;
  keys: Record<Action, string>;
}

export const DEFAULTS: Settings = {
  controlMode: 'aim',
  sensitivity: 1,
  invertY: false,
  assist: true,
  cameraDistance: 1,
  quality: 'medium',
  cloudDensity: 1,
  dynamicResolution: true,
  showFps: false,
  effectsVolume: 0.7,
  musicVolume: 0.5,
  engineVolume: 0.5,
  aircraft: 'f22',
  paint: 'ghost',
  keys: {
    throttleUp: 'KeyW',
    throttleDown: 'KeyS',
    rollLeft: 'KeyA',
    rollRight: 'KeyD',
    yawLeft: 'KeyQ',
    yawRight: 'KeyE',
    pitchUp: 'ArrowDown',
    pitchDown: 'ArrowUp',
    boost: 'ShiftLeft',
    camera: 'KeyC',
    recenter: 'KeyR',
    fire: 'Space',
    missile: 'KeyG',
    flare: 'KeyF',
    scoreboard: 'Tab',
  },
};

const KEY = 'afterburner.settings.v1';

/**
 * First-run graphics level from what the browser says about the machine: school
 * Chromebooks (four cores or less, 4 GB or less) start on Low. Anyone can raise it.
 */
export function suggestedQuality(nav: { hardwareConcurrency?: number; deviceMemory?: number } = navigator as never): Quality {
  const cores = nav.hardwareConcurrency ?? 4;
  const memory = nav.deviceMemory ?? 8; // only Chromium reports it
  return cores <= 4 || memory <= 4 ? 'low' : 'medium';
}

export function loadSettings(): Settings {
  let raw: Partial<Settings> | null = null;
  try {
    raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
  } catch {
    // Storage can be unavailable in sandboxed iframes.
  }
  if (!raw) return { ...DEFAULTS, quality: suggestedQuality(), keys: { ...DEFAULTS.keys } };
  return { ...DEFAULTS, ...raw, keys: { ...DEFAULTS.keys, ...raw.keys } };
}

export function saveSettings(s: Settings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* keep settings for this session only */
  }
}
