// Deterministic arcade flight model. No rendering or DOM dependencies, so the
// authoritative server can run the exact same step function.
import { Quaternion, Vector3 } from 'three';
import type { FlightTuning } from './aircraft';
import { ARENA_RADIUS, homewardHeading } from './terrain';

export const GRAVITY = 9.81;
export const FIXED_DT = 1 / 60;
export const CEILING = 9000;

export interface Controls {
  pitch: number; // +1 nose up
  roll: number; // +1 right wing down
  yaw: number; // +1 nose right
  throttle: number; // commanded 0..1
  boost: boolean;
  assist: boolean;
  /** Mouse-aim direction in world space; null for direct stick control. */
  aim: Vector3 | null;
}

export interface FlightState {
  position: Vector3;
  velocity: Vector3;
  orientation: Quaternion;
  rates: Vector3; // current pitch, yaw, roll rates (rad/s, control convention)
  throttle: number; // spooled engine output 0..1
  energy: number; // afterburner energy 0..1
  boosting: boolean;
  boostLocked: boolean; // drained: must recharge before relighting
  stall: number; // 0 = flying, 1 = fully stalled
  g: number; // load factor felt along aircraft up
}

export function neutralControls(): Controls {
  return { pitch: 0, roll: 0, yaw: 0, throttle: 0.7, boost: false, assist: true, aim: null };
}

export function createState(position: Vector3, heading = 0, speed = 200): FlightState {
  const orientation = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), heading);
  return {
    position: position.clone(),
    velocity: new Vector3(0, 0, -speed).applyQuaternion(orientation),
    orientation,
    rates: new Vector3(),
    throttle: 0.7,
    energy: 1,
    boosting: false,
    boostLocked: false,
    stall: 0,
    g: 1,
  };
}

const clamp = (v: number, lo = -1, hi = 1) => (v < lo ? lo : v > hi ? hi : v);
const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const approach = (v: number, target: number, tau: number, dt: number) =>
  v + (target - v) * (1 - Math.exp(-dt / tau));

const fwd = new Vector3();
const up = new Vector3();
const right = new Vector3();
const local = new Vector3();
const accel = new Vector3();
const axis = new Vector3();
const dq = new Quaternion();
const inv = new Quaternion();

/** Control authority as a function of airspeed: peaks at corner speed. */
export function turnAuthority(speed: number, t: FlightTuning): number {
  const slow = smooth(t.stallSpeed * 0.5, t.cornerSpeed, speed);
  const fast = 1 - 0.38 * smooth(t.cornerSpeed * 1.15, t.boostSpeed, speed);
  return (0.18 + 0.82 * slow) * fast;
}

/** Bank angle (rad, + = right wing down) relative to the horizon. */
export function bankAngle(q: Quaternion): number {
  right.set(1, 0, 0).applyQuaternion(q);
  up.set(0, 1, 0).applyQuaternion(q);
  return Math.atan2(-right.y, up.y);
}

/**
 * Mouse-aim instructor: turns "point the nose there" into stick deflections,
 * banking into large corrections the way a pilot would.
 */
export function steerToAim(s: FlightState, aim: Vector3): { pitch: number; roll: number; yaw: number } {
  inv.copy(s.orientation).invert();
  local.copy(aim).normalize().applyQuaternion(inv);
  const off = Math.acos(clamp(-local.z));
  const pitchErr = Math.atan2(local.y, Math.max(-local.z, 0.05));
  const yawErr = Math.atan2(local.x, Math.max(-local.z, 0.05));

  // Large error: roll the lift vector onto the target, then pull.
  let rollErr = Math.atan2(local.x, local.y);
  let pull = 1;
  // Slightly below the nose: push instead of rolling inverted.
  if (local.y < 0 && off < 0.45) {
    rollErr = Math.atan2(-local.x, -local.y);
    pull = -1;
  }
  const turnRoll = clamp(rollErr * 2.2 - s.rates.z * 0.35);
  const turnPitch = pull * clamp(off * 3.5) * Math.max(0, Math.cos(rollErr)) ** 2;

  // Small error: wings level and fine corrections.
  const bank = bankAngle(s.orientation);
  fwd.set(0, 0, -1).applyQuaternion(s.orientation);
  const level = Math.abs(fwd.y) > 0.95 ? 0 : clamp(-bank * 1.4 - s.rates.z * 0.3);
  const finePitch = clamp(pitchErr * 5 - s.rates.x * 0.6);

  const w = smooth(0.035, 0.2, off);
  return {
    pitch: clamp(finePitch * (1 - w) + turnPitch * w),
    roll: clamp(level * (1 - w) + turnRoll * w),
    yaw: clamp(yawErr * 3 - s.rates.y * 0.8),
  };
}

/** Outside the arena the autopilot takes over. Applied by client and server alike. */
export function constrainControls(s: FlightState, c: Controls): Controls {
  const p = s.position;
  if (Math.hypot(p.x, p.z) <= ARENA_RADIUS) return c;
  const nose = new Vector3(0, 0, -1).applyQuaternion(s.orientation);
  const [x, z] = homewardHeading(p.x, p.z, nose.x, nose.z);
  return { ...c, aim: new Vector3(x, 0, z), pitch: 0, roll: 0, yaw: 0 };
}

export function step(s: FlightState, c: Controls, t: FlightTuning, dt: number = FIXED_DT): void {
  const speed = s.velocity.length();

  // ---- engine -------------------------------------------------------------
  s.throttle = approach(s.throttle, clamp(c.throttle, 0, 1), 0.55, dt);
  if (s.energy <= 0) s.boostLocked = true;
  if (s.boostLocked && s.energy > 0.25) s.boostLocked = false;
  s.boosting = c.boost && !s.boostLocked && s.energy > 0;
  s.energy = clamp(s.energy + (s.boosting ? -dt / 7 : dt / 13), 0, 1);

  // ---- control inputs -----------------------------------------------------
  let { pitch, roll, yaw } = c;
  if (c.aim) {
    const a = steerToAim(s, c.aim);
    // Keys override the instructor per axis.
    if (Math.abs(pitch) < 0.05) pitch = a.pitch;
    if (Math.abs(roll) < 0.05) roll = a.roll;
    if (Math.abs(yaw) < 0.05) yaw = a.yaw;
  } else if (c.assist && Math.abs(c.roll) < 0.05 && Math.abs(c.pitch) < 0.05) {
    // Hands off: ease the wings level, but leave deliberate inverted flight alone.
    const bank = bankAngle(s.orientation);
    fwd.set(0, 0, -1).applyQuaternion(s.orientation);
    if (Math.abs(bank) < 1.7 && Math.abs(fwd.y) < 0.9) roll = clamp(-bank * 0.7);
  }

  const auth = turnAuthority(speed, t);
  let wantPitch = clamp(pitch) * t.pitchRate * auth * (pitch < 0 ? 0.6 : 1);
  // Never ask for more than the airframe's G limit.
  const gLimitRate = (t.maxG * GRAVITY) / Math.max(speed, 60);
  wantPitch = clamp(wantPitch, -gLimitRate, gLimitRate);
  const wantYaw = clamp(yaw) * t.yawRate * auth;
  const wantRoll = clamp(roll) * t.rollRate * (0.35 + 0.65 * smooth(t.stallSpeed * 0.5, 140, speed));

  s.rates.x = approach(s.rates.x, wantPitch, t.inertia * 1.5, dt);
  s.rates.y = approach(s.rates.y, wantYaw, t.inertia * 2, dt);
  s.rates.z = approach(s.rates.z, wantRoll, t.inertia, dt);

  // Local-axis rotation: pitch about +X, yaw right about -Y, roll right about -Z.
  axis.set(s.rates.x, -s.rates.y, -s.rates.z);
  const w = axis.length();
  if (w > 1e-6) s.orientation.multiply(dq.setFromAxisAngle(axis.divideScalar(w), w * dt)).normalize();

  // ---- aerodynamics -------------------------------------------------------
  fwd.set(0, 0, -1).applyQuaternion(s.orientation);
  up.set(0, 1, 0).applyQuaternion(s.orientation);
  right.set(1, 0, 0).applyQuaternion(s.orientation);

  const vf = s.velocity.dot(fwd);
  const vu = s.velocity.dot(up);
  const vr = s.velocity.dot(right);
  const aoa = Math.atan2(-vu, Math.max(vf, 1));

  // Lift fades out below stall speed and past the critical angle of attack.
  const airflow = smooth(t.stallSpeed * 0.65, t.stallSpeed * 1.35, speed);
  const critical = 1 - 0.65 * smooth(0.45, 0.95, Math.abs(aoa));
  const grip = airflow * critical;
  const targetStall = Math.max(1 - airflow, speed < t.cornerSpeed ? smooth(0.5, 0.9, Math.abs(aoa)) : 0);
  s.stall = approach(s.stall, targetStall, 0.25, dt);

  const lift = clamp(
    // pulls the flight path towards the nose (this lag is the felt momentum)
    -vu * 2.6 * grip +
      // trim: wings carry the aircraft's weight in upright level flight
      GRAVITY * Math.max(0, up.y) * airflow,
    -t.maxG * GRAVITY * 0.6,
    t.maxG * GRAVITY,
  );
  const side = clamp(-vr * 1.6 * airflow, -3 * GRAVITY, 3 * GRAVITY);

  accel.set(0, -GRAVITY, 0);
  accel.addScaledVector(up, lift);
  accel.addScaledVector(right, side);

  // Quadratic drag sized so full thrust balances exactly at max speed.
  const thin = 1 - 0.7 * smooth(CEILING - 1500, CEILING + 500, s.position.y);
  const thrust = (s.throttle * t.thrust + (s.boosting ? t.boostThrust : 0)) * thin;
  accel.addScaledVector(fwd, thrust);

  const topSpeed = s.boosting ? t.boostSpeed : t.maxSpeed;
  const topThrust = t.thrust + (s.boosting ? t.boostThrust : 0);
  const parasitic = (topThrust / (topSpeed * topSpeed)) * speed * speed;
  const induced = Math.abs(lift / GRAVITY - 1) * 0.55; // hard turns bleed speed
  const airbrake = c.throttle < 0.15 ? 0.00016 * speed * speed : 0;
  if (speed > 1) accel.addScaledVector(s.velocity, -(parasitic + induced + airbrake) / speed);

  s.velocity.addScaledVector(accel, dt);

  // Weathervane: the nose follows the airflow, strongly so in a stall.
  const v = s.velocity.length();
  if (v > 5) {
    local.copy(s.velocity).divideScalar(v);
    axis.crossVectors(fwd, local);
    const angle = Math.asin(clamp(axis.length()));
    if (angle > 1e-4) {
      // Proportional to the offset, so it never cancels fine pilot corrections.
      const gain = 0.15 + s.stall * 2.5;
      dq.setFromAxisAngle(axis.normalize(), angle * Math.min(1, gain * dt));
      s.orientation.premultiply(dq).normalize();
    }
  }
  // A stalled nose falls towards the ground until speed is regained.
  if (s.stall > 0.2) {
    fwd.set(0, 0, -1).applyQuaternion(s.orientation);
    axis.crossVectors(fwd, local.set(0, -1, 0));
    if (axis.lengthSq() > 1e-4) {
      dq.setFromAxisAngle(axis.normalize(), s.stall * 0.55 * dt);
      s.orientation.premultiply(dq).normalize();
    }
  }

  s.position.addScaledVector(s.velocity, dt);
  s.g = approach(s.g, lift / GRAVITY, 0.1, dt);
}
