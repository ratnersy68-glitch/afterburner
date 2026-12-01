import type { Action, Settings } from './settings';

export interface PadState {
  pitch: number;
  roll: number;
  yaw: number;
  throttle: number; // rate -1..1
  boost: boolean;
}

/** Keyboard, mouse and gamepad. Mouse motion is accumulated between frames. */
export class Input {
  private down = new Set<string>();
  private pressed = new Set<string>();
  private padButtons: boolean[] = [];
  private buttons = new Set<number>();
  mouseX = 0;
  mouseY = 0;
  wheel = 0;
  active = false; // true while flying (not in menus)
  onPauseRequest: () => void = () => {};
  /** The page may not lock the pointer (some embeds): steer with the cursor's offset instead. */
  lockRefused = false;
  onLockRefused: () => void = () => {};
  private cursor: { x: number; y: number } | null = null;

  constructor(private canvas: HTMLCanvasElement, private settings: () => Settings) {
    addEventListener('keydown', (e) => {
      if (!this.active) return;
      if (e.code === 'Escape' || e.code === 'KeyP') {
        e.preventDefault();
        this.onPauseRequest();
        return;
      }
      // Stop the host page (Google Sites etc.) from scrolling or tabbing away.
      if (e.code.startsWith('Arrow') || e.code === 'Space' || e.code === 'Tab') e.preventDefault();
      if (!e.repeat) this.pressed.add(e.code);
      this.down.add(e.code);
    });
    addEventListener('keyup', (e) => this.down.delete(e.code));
    addEventListener('blur', () => {
      this.down.clear();
      this.buttons.clear();
    });
    addEventListener('mouseup', (e) => this.buttons.delete(e.button));
    addEventListener('mousemove', (e) => {
      this.cursor = { x: e.clientX, y: e.clientY };
      if (!this.active) return;
      this.mouseX += e.movementX;
      this.mouseY += e.movementY;
    });
    canvas.addEventListener('wheel', (e) => {
      if (!this.active) return;
      e.preventDefault();
      this.wheel += Math.sign(e.deltaY);
    }, { passive: false });
    canvas.addEventListener('mousedown', (e) => {
      if (!this.active) return;
      e.preventDefault();
      this.buttons.add(e.button);
      this.lockPointer();
    });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    // leaving the frame must not leave the stick held over
    document.documentElement.addEventListener('mouseleave', () => (this.cursor = null));
    document.addEventListener('pointerlockerror', () => this.refuse());
    // Browsers swallow Escape while the pointer is locked: losing the lock pauses.
    document.addEventListener('pointerlockchange', () => {
      if (!document.pointerLockElement && this.active) this.onPauseRequest();
    });
  }

  get locked(): boolean {
    return document.pointerLockElement === this.canvas;
  }

  lockPointer(): void {
    window.focus();
    this.canvas.focus();
    if (this.locked) return;
    // inside a frame a refusal is final; in a tab it may only be the post-Escape cooldown
    if (this.lockRefused && window.self !== window.top) return;
    // Sandboxed iframes may refuse; then the cursor steers instead.
    try {
      const r = this.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
      r?.catch?.(() => this.refuse());
    } catch {
      this.refuse();
    }
  }

  private refuse(): void {
    if (this.lockRefused) return;
    this.lockRefused = true;
    this.onLockRefused();
  }

  /**
   * When the pointer cannot be locked, the cursor's offset from the centre of
   * the view is a stick: -1..1 on each axis (right and down positive). Null
   * while the pointer is locked (real mouse motion steers then).
   */
  cursorStick(): [number, number] | null {
    if (this.locked || !this.lockRefused) return null;
    if (!this.cursor) return [0, 0];
    const r = Math.max(1, Math.min(innerWidth, innerHeight) / 2);
    const shape = (v: number) => {
      const a = Math.abs(v);
      return a < 0.05 ? 0 : Math.sign(v) * Math.min(1, (a - 0.05) / 0.75);
    };
    return [shape((this.cursor.x - innerWidth / 2) / r), shape((this.cursor.y - innerHeight / 2) / r)];
  }

  release(): void {
    this.down.clear();
    this.buttons.clear();
    this.pressed.clear();
    this.mouseX = this.mouseY = this.wheel = 0;
    if (document.pointerLockElement) document.exitPointerLock();
  }

  mouseButton(button: number): boolean {
    return this.buttons.has(button);
  }

  held(a: Action): boolean {
    const code = this.settings().keys[a];
    if (this.down.has(code)) return true;
    return code === 'ShiftLeft' && this.down.has('ShiftRight');
  }

  tapped(a: Action): boolean {
    return this.pressed.has(this.settings().keys[a]);
  }

  /** Standard-mapping gamepad: sticks fly, triggers throttle, RB afterburner, A/X/B weapons. */
  gamepad(): PadState & Record<'camera' | 'pause' | 'fire' | 'missile' | 'flare' | 'scoreboard', boolean> {
    const out = {
      pitch: 0, roll: 0, yaw: 0, throttle: 0, boost: false,
      camera: false, pause: false, fire: false, missile: false, flare: false, scoreboard: false,
    };
    const pad = navigator.getGamepads?.().find((p) => p && p.mapping === 'standard');
    if (!pad) return out;
    const dz = (v: number) => (Math.abs(v) < 0.14 ? 0 : (v - Math.sign(v) * 0.14) / 0.86);
    const curve = (v: number) => v * Math.abs(v) * 0.6 + v * 0.4;
    out.roll = curve(dz(pad.axes[0] ?? 0));
    out.pitch = curve(dz(pad.axes[1] ?? 0)) * (this.settings().invertY ? -1 : 1);
    out.yaw = curve(dz(pad.axes[2] ?? 0));
    out.throttle = (pad.buttons[7]?.value ?? 0) - (pad.buttons[6]?.value ?? 0);
    out.boost = !!pad.buttons[5]?.pressed;
    out.fire = !!pad.buttons[0]?.pressed;
    out.missile = !!pad.buttons[2]?.pressed;
    out.flare = !!pad.buttons[1]?.pressed;
    out.scoreboard = !!pad.buttons[8]?.pressed;
    const edge = (i: number) => !!pad.buttons[i]?.pressed && !this.padButtons[i];
    out.camera = edge(3);
    out.pause = edge(9);
    this.padButtons = pad.buttons.map((b) => b.pressed);
    return out;
  }

  endFrame(): void {
    this.pressed.clear();
    this.mouseX = this.mouseY = this.wheel = 0;
  }
}
