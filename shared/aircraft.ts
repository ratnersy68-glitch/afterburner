// Fictional, competitively balanced handling data. Shared by client and (later) server.

export interface Ratings {
  speed: number;
  acceleration: number;
  agility: number;
  durability: number;
}

export interface AircraftSpec {
  id: string;
  ratings: Ratings; // 1..10, every aircraft sums to the same total
  difficulty: 'Easy' | 'Medium' | 'Hard';
}

export const RATING_TOTAL = 28;

const spec = (
  id: string, speed: number, acceleration: number, agility: number, durability: number,
  difficulty: AircraftSpec['difficulty'],
): AircraftSpec => ({ id, ratings: { speed, acceleration, agility, durability }, difficulty });

export const AIRCRAFT: Record<string, AircraftSpec> = {
  f22: spec('f22', 8, 7, 8, 5, 'Medium'),
  f15: spec('f15', 9, 7, 5, 7, 'Medium'),
  f16: spec('f16', 7, 8, 9, 4, 'Medium'),
  f18: spec('f18', 6, 7, 7, 8, 'Easy'),
  f14: spec('f14', 9, 6, 4, 9, 'Hard'),
  f35: spec('f35', 6, 8, 6, 8, 'Easy'),
  su30: spec('su30', 7, 6, 9, 6, 'Hard'),
  f15lp: spec('f15lp', 8, 8, 7, 5, 'Easy'),
};

export const DEFAULT_AIRCRAFT = 'f22';

export interface FlightTuning {
  maxSpeed: number; // m/s, level flight, full throttle, no afterburner
  boostSpeed: number; // m/s with afterburner
  stallSpeed: number;
  cornerSpeed: number; // speed of best turning
  thrust: number; // m/s^2
  boostThrust: number; // extra m/s^2
  pitchRate: number; // rad/s
  rollRate: number;
  yawRate: number;
  inertia: number; // s, time constant of angular response
  maxG: number;
}

export function tuningFor(spec: AircraftSpec): FlightTuning {
  const { speed, acceleration, agility, durability } = spec.ratings;
  return {
    maxSpeed: 218 + speed * 8,
    boostSpeed: 300 + speed * 12,
    stallSpeed: 63 - agility * 0.5,
    cornerSpeed: 165,
    thrust: 20 + acceleration * 2.2,
    boostThrust: 18 + acceleration * 1.6,
    pitchRate: 1.19 + agility * 0.015,
    rollRate: 3.1 + agility * 0.1,
    yawRate: 0.3 + agility * 0.015,
    // Heavy (durable) airframes answer the stick more slowly.
    inertia: 0.16 + durability * 0.005,
    // Arcade limit, deliberately far above a real airframe so turns feel eager.
    maxG: 16 + agility * 0.22,
  };
}
