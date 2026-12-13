/** Game constants shared by client, server and bots, so every side simulates the same rules. */

export const TICK_RATE = 60; // physics steps per second on the client (the server will run 30 Hz in Milestone 2)
export const GRAVITY = 18; // m/s², a little above 9.81 so jumps feel tight rather than floaty

export const MAP_SIZE = 400; // the arena is MAP_SIZE × MAP_SIZE metres, centred on the origin
export const MAP_HALF = MAP_SIZE / 2;
export const BOUNDARY_HEIGHT = 90;

/** Capsule: total height = 2 × (CAPSULE_HALF + CAPSULE_RADIUS) = 1.8 m. Position is the capsule centre. */
export const CAPSULE_HALF = 0.55;
export const CAPSULE_RADIUS = 0.35;
export const FEET_OFFSET = CAPSULE_HALF + CAPSULE_RADIUS;
export const EYE_HEIGHT = 1.6; // above the feet

export const MOVE = {
  walkSpeed: 4.6,
  sprintMultiplier: 1.55,
  groundAccel: 42,
  groundDecel: 30,
  airAccel: 9,
  jumpVelocity: 6.6,
  slideMinSpeed: 5.5,
  slideBoost: 3.2, // added to current speed when a slide starts
  slideMaxSpeed: 11,
  slideDuration: 0.9,
  slideFriction: 5.5,
  slideCooldown: 0.6,
  mantleMin: 0.35, // ledge height above the feet that can be mantled
  mantleMax: 2.2,
  grappleRange: 45,
  grapplePullSpeed: 24,
  grappleAccel: 70,
  grappleMaxTime: 3,
  grappleCooldown: 1.2,
  grappleReleaseDistance: 2,
  grappleLift: 1.2, // the pull aims this far above the hook point
  fallRespawnY: -25, // safety net only; tests assert it is never reached
} as const;

export type ClassId = 'enforcer' | 'netrunner' | 'ghost';

export const CLASSES: Record<ClassId, { name: string; hp: number; armor: number; speed: number; grappleRange: number }> = {
  enforcer: { name: 'Enforcer', hp: 150, armor: 50, speed: 0.95, grappleRange: 1 },
  netrunner: { name: 'Netrunner', hp: 110, armor: 25, speed: 1.05, grappleRange: 1 },
  ghost: { name: 'Ghost', hp: 100, armor: 25, speed: 1.12, grappleRange: 1.25 },
};

export type SquadId = 'alpha' | 'bravo' | 'charlie' | 'delta';
export const SQUADS: SquadId[] = ['alpha', 'bravo', 'charlie', 'delta'];
