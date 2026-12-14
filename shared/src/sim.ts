import type RAPIER_NS from '@dimforge/rapier3d-compat';

import { CAPSULE_HALF, CAPSULE_RADIUS, CLASSES, EYE_HEIGHT, FEET_OFFSET, GRAVITY, MOVE, type ClassId } from './constants';
import type { Box, GameMap } from './map';
import { aimDir, forwardXZ, lenXZ, rightXZ, v3, type Vec3 } from './vec';

type Rapier = typeof RAPIER_NS;

/** What a player (or bot) is pressing this tick. Buttons are "held"; the simulation finds the press edges itself. */
export interface InputState {
  forward: number; // -1..1
  right: number; // -1..1
  yaw: number;
  pitch: number;
  sprint: boolean;
  jump: boolean;
  slide: boolean;
  grapple: boolean;
  /** Combat (Milestone 3); the movement simulation ignores these. */
  fire: boolean;
  reload: boolean;
  ability: boolean;
  /** Decrypt the vault, take the Data Core, pick a dropped core up. */
  interact: boolean;
  /** At an unlocked vault: start the Overclock Surge instead of taking the core. */
  overclock: boolean;
  /** 0 = primary, 1 = Thumper. */
  weapon: 0 | 1;
  /** Server tick the player's screen showed for other operatives (lag compensation). */
  viewTick: number;
}
export const idleInput = (yaw = 0): InputState => ({
  forward: 0, right: 0, yaw, pitch: 0, sprint: false, jump: false, slide: false, grapple: false,
  fire: false, reload: false, ability: false, interact: false, overclock: false, weapon: 0, viewTick: 0,
});

export type MoveMode = 'ground' | 'air' | 'slide' | 'grapple';

export interface Character {
  id: number;
  classId: ClassId;
  pos: Vec3; // capsule centre
  vel: Vec3;
  mode: MoveMode;
  grounded: boolean;
  slideTime: number;
  slideCooldown: number;
  grappleAnchor: Vec3 | null;
  grappleTime: number;
  grappleCooldown: number;
  /** Set by the vault event in Milestone 3: the Data Core carrier can't grapple. */
  grappleLocked: boolean;
  respawns: number;
  spawn: Vec3;
  prev: Pick<InputState, 'jump' | 'slide' | 'grapple'>;
  /** Parentless capsule collider; its position is set directly, so each character can be stepped on its own. */
  collider: RAPIER_NS.Collider;
}

/**
 * Everything that decides how a character moves next. The server sends this to the owning client, which restores it
 * and replays its unacknowledged inputs (prediction and reconciliation). Plain numbers, so it survives msgpack/JSON.
 */
export interface CharState {
  pos: Vec3;
  vel: Vec3;
  mode: MoveMode;
  grounded: boolean;
  slideTime: number;
  slideCooldown: number;
  grappleAnchor: Vec3 | null;
  grappleTime: number;
  grappleCooldown: number;
  grappleLocked: boolean;
  prev: Pick<InputState, 'jump' | 'slide' | 'grapple'>;
}

/** Rotation quaternion for an axis-aligned rotation. */
export function boxRotation(rot: Box['rot']) {
  if (!rot) return { x: 0, y: 0, z: 0, w: 1 };
  const s = Math.sin(rot.angle / 2);
  return rot.axis === 'x' ? { x: s, y: 0, z: 0, w: Math.cos(rot.angle / 2) } : { x: 0, y: 0, z: s, w: Math.cos(rot.angle / 2) };
}

// Collision groups: high 16 bits = membership, low 16 bits = what it interacts with.
const WORLD_GROUP = 0x0001_ffff;
const CHARACTER_GROUP = 0x0002_0001; // characters only touch the world (squads pass through each other)
const WORLD_ONLY_QUERY = 0x0001_0001; // queries that should see level geometry only

/**
 * The movement simulation. The same code runs on the client (prediction), the server (authority, Milestone 2)
 * and in the headless tests, so movement can't drift between them.
 */
export class Sim {
  readonly world: RAPIER_NS.World;
  readonly characters: Character[] = [];
  private readonly controller: RAPIER_NS.KinematicCharacterController;
  private nextId = 1;

  constructor(private readonly R: Rapier, readonly map: GameMap) {
    this.world = new R.World({ x: 0, y: -GRAVITY, z: 0 });
    const fixed = this.world.createRigidBody(R.RigidBodyDesc.fixed());
    for (const b of map.boxes) {
      const desc = R.ColliderDesc.cuboid(b.half.x, b.half.y, b.half.z).setTranslation(b.center.x, b.center.y, b.center.z).setRotation(boxRotation(b.rot)).setCollisionGroups(WORLD_GROUP);
      this.world.createCollider(desc, fixed);
    }
    this.controller = this.world.createCharacterController(0.03);
    this.controller.setUp({ x: 0, y: 1, z: 0 });
    this.controller.setMaxSlopeClimbAngle((50 * Math.PI) / 180);
    this.controller.setMinSlopeSlideAngle((55 * Math.PI) / 180);
    this.controller.enableAutostep(0.45, 0.25, false);
    this.controller.enableSnapToGround(0.4);
    this.controller.setSlideEnabled(true);
    this.world.step();
  }

  addCharacter(spawn: Vec3, classId: ClassId = 'enforcer', id?: number): Character {
    if (id !== undefined) this.nextId = Math.max(this.nextId, id + 1);
    const R = this.R;
    const collider = this.world.createCollider(R.ColliderDesc.capsule(CAPSULE_HALF, CAPSULE_RADIUS).setTranslation(spawn.x, spawn.y, spawn.z).setCollisionGroups(CHARACTER_GROUP));
    const c: Character = {
      id: id ?? this.nextId++,
      classId,
      pos: { ...spawn },
      vel: v3(),
      mode: 'air',
      grounded: false,
      slideTime: 0,
      slideCooldown: 0,
      grappleAnchor: null,
      grappleTime: 0,
      grappleCooldown: 0,
      grappleLocked: false,
      respawns: 0,
      spawn: { ...spawn },
      prev: { jump: false, slide: false, grapple: false },
      collider,
    };
    this.characters.push(c);
    return c;
  }

  /** Cast a ray against the world, ignoring characters. Returns the hit distance or null. */
  raycast(origin: Vec3, dir: Vec3, max: number, exclude?: Character): number | null {
    const hit = this.world.castRay(new this.R.Ray(origin, dir), max, true, undefined, WORLD_ONLY_QUERY, exclude?.collider);
    return hit ? hit.timeOfImpact : null;
  }

  /** Advance every character by dt with its input. */
  step(dt: number, inputs: Map<number, InputState>) {
    for (const c of this.characters) this.stepCharacter(c, inputs.get(c.id) ?? idleInput(), dt);
  }

  removeCharacter(c: Character) {
    const i = this.characters.indexOf(c);
    if (i < 0) return;
    this.characters.splice(i, 1);
    this.world.removeCollider(c.collider, false);
  }

  getState(c: Character): CharState {
    return {
      pos: { ...c.pos }, vel: { ...c.vel }, mode: c.mode, grounded: c.grounded, slideTime: c.slideTime, slideCooldown: c.slideCooldown,
      grappleAnchor: c.grappleAnchor ? { ...c.grappleAnchor } : null, grappleTime: c.grappleTime, grappleCooldown: c.grappleCooldown,
      grappleLocked: c.grappleLocked, prev: { ...c.prev },
    };
  }

  setState(c: Character, s: CharState) {
    c.pos = { ...s.pos }; c.vel = { ...s.vel }; c.mode = s.mode; c.grounded = s.grounded; c.slideTime = s.slideTime;
    c.slideCooldown = s.slideCooldown; c.grappleAnchor = s.grappleAnchor ? { ...s.grappleAnchor } : null; c.grappleTime = s.grappleTime;
    c.grappleCooldown = s.grappleCooldown; c.grappleLocked = s.grappleLocked; c.prev = { ...s.prev };
    c.collider.setTranslation(c.pos);
  }

  /**
   * Advance one character by dt. Characters never collide with each other, so each one can be stepped on its own
   * clock: the server steps a player exactly once per input it receives, and the client replays the same inputs from
   * the same state and lands on the same result.
   */
  stepCharacter(c: Character, input: InputState, dt: number) {
    c.collider.setTranslation(c.pos);
    const cls = CLASSES[c.classId];
    const pressed = {
      jump: input.jump && !c.prev.jump,
      slide: input.slide && !c.prev.slide,
      grapple: input.grapple && !c.prev.grapple,
    };
    c.prev = { jump: input.jump, slide: input.slide, grapple: input.grapple };
    c.slideCooldown = Math.max(0, c.slideCooldown - dt);
    c.grappleCooldown = Math.max(0, c.grappleCooldown - dt);

    const fwd = forwardXZ(input.yaw);
    const right = rightXZ(input.yaw);
    let wx = fwd.x * input.forward + right.x * input.right;
    let wz = fwd.z * input.forward + right.z * input.right;
    const wl = Math.hypot(wx, wz);
    if (wl > 1) { wx /= wl; wz /= wl; }
    const sprinting = input.sprint && input.forward > 0.3 && c.mode !== 'slide';
    const target = MOVE.walkSpeed * cls.speed * (sprinting ? MOVE.sprintMultiplier : 1);

    // Grapple: fire on press, release on a second press, on jump, on arrival or after the time limit.
    if (pressed.grapple && c.mode !== 'grapple' && c.grappleCooldown === 0 && !c.grappleLocked) {
      const eye = v3(c.pos.x, c.pos.y - FEET_OFFSET + EYE_HEIGHT, c.pos.z);
      const dir = aimDir(input.yaw, input.pitch);
      const range = MOVE.grappleRange * cls.grappleRange;
      const t = this.raycast(eye, dir, range, c);
      if (t !== null && t > 2) {
        c.grappleAnchor = v3(eye.x + dir.x * t, eye.y + dir.y * t, eye.z + dir.z * t);
        c.mode = 'grapple';
        c.grappleTime = 0;
        pressed.grapple = false;
      }
    }
    if (c.mode === 'grapple') {
      const a = c.grappleAnchor!;
      const d = v3(a.x - c.pos.x, a.y - c.pos.y, a.z - c.pos.z);
      const dist = Math.hypot(d.x, d.y, d.z);
      c.grappleTime += dt;
      if (pressed.grapple || pressed.jump || dist < MOVE.grappleReleaseDistance || c.grappleTime > MOVE.grappleMaxTime || c.grappleLocked) {
        this.releaseGrapple(c, pressed.jump);
        pressed.jump = false;
      } else {
        // Pull towards a point a little above the hook, so the line lifts you over the lip you hooked.
        const k = Math.min(1, (MOVE.grappleAccel * dt) / MOVE.grapplePullSpeed);
        const p = v3(d.x, d.y + MOVE.grappleLift, d.z);
        const pl = Math.hypot(p.x, p.y, p.z);
        c.vel.x += (p.x / pl * MOVE.grapplePullSpeed - c.vel.x) * k;
        c.vel.y += (p.y / pl * MOVE.grapplePullSpeed - c.vel.y) * k;
        c.vel.z += (p.z / pl * MOVE.grapplePullSpeed - c.vel.z) * k;
      }
    }

    if (c.mode !== 'grapple') {
      // Mantle: a ledge in front of the chest that is low enough to climb, when jumping or moving forward in the air.
      if ((pressed.jump || (!c.grounded && input.forward > 0.3)) && c.vel.y < 4) {
        const ledge = this.findLedge(c, fwd);
        if (ledge !== null) {
          c.vel.y = Math.sqrt(2 * GRAVITY * (ledge + 0.45));
          c.vel.x = fwd.x * Math.max(3, lenXZ(c.vel));
          c.vel.z = fwd.z * Math.max(3, lenXZ(c.vel));
          c.mode = 'air';
          c.grounded = false;
          pressed.jump = false;
        }
      }

      if (c.mode === 'slide') {
        c.slideTime -= dt;
        const sp = lenXZ(c.vel);
        const ns = Math.max(0, sp - MOVE.slideFriction * dt);
        if (sp > 0) { c.vel.x *= ns / sp; c.vel.z *= ns / sp; }
        if (c.slideTime <= 0 || ns < 3 || !input.slide || !c.grounded) {
          c.mode = c.grounded ? 'ground' : 'air';
          c.slideCooldown = MOVE.slideCooldown;
        }
        if (pressed.jump && c.grounded) {
          // Slide-jump keeps the slide's momentum: the "slide boost".
          c.vel.y = MOVE.jumpVelocity;
          c.mode = 'air';
          c.grounded = false;
          c.slideCooldown = MOVE.slideCooldown;
        }
      } else if (c.grounded) {
        const accel = wl > 0.01 ? MOVE.groundAccel : MOVE.groundDecel;
        approachXZ(c.vel, wx * target, wz * target, accel * dt);
        const sp = lenXZ(c.vel);
        if (pressed.slide && c.slideCooldown === 0 && sp >= MOVE.slideMinSpeed) {
          const ns = Math.min(MOVE.slideMaxSpeed, sp + MOVE.slideBoost);
          c.vel.x *= ns / sp;
          c.vel.z *= ns / sp;
          c.mode = 'slide';
          c.slideTime = MOVE.slideDuration;
        } else if (pressed.jump) {
          c.vel.y = MOVE.jumpVelocity;
          c.mode = 'air';
          c.grounded = false;
        } else c.mode = 'ground';
      } else {
        // Air control: steer, but never brake below the current speed (keeps grapple and pad momentum).
        const cur = lenXZ(c.vel);
        approachXZ(c.vel, wx * Math.max(target, cur), wz * Math.max(target, cur), MOVE.airAccel * dt * (wl > 0.01 ? 1 : 0));
        c.mode = 'air';
      }
      if (!c.grounded) c.vel.y -= GRAVITY * dt;
    }

    // Move with the character controller: it slides along walls and never lets the capsule penetrate geometry.
    const desired = { x: c.vel.x * dt, y: c.vel.y * dt, z: c.vel.z * dt };
    this.controller.computeColliderMovement(c.collider, desired, this.R.QueryFilterFlags.EXCLUDE_SENSORS, undefined, (col) => col.handle !== c.collider.handle && col.parent()?.isFixed() === true);
    const m = this.controller.computedMovement();
    const wasGrounded = c.grounded;
    c.grounded = this.controller.computedGrounded();
    c.pos = { x: c.pos.x + m.x, y: c.pos.y + m.y, z: c.pos.z + m.z };
    c.collider.setTranslation(c.pos);

    // Blocked motion removes the matching velocity, so we don't keep pushing into a wall or ceiling.
    if (Math.abs(desired.x) > 1e-6 && Math.abs(m.x) < Math.abs(desired.x) * 0.9) c.vel.x = m.x / dt;
    if (Math.abs(desired.z) > 1e-6 && Math.abs(m.z) < Math.abs(desired.z) * 0.9) c.vel.z = m.z / dt;
    if (desired.y > 0 && m.y < desired.y * 0.5) c.vel.y = 0;
    if (c.grounded && c.vel.y < 0) c.vel.y = 0;
    if (c.grounded && !wasGrounded && c.mode === 'air') c.mode = 'ground';
    // Landed next to a hook that is below us: the pull is done. (Brushing a parapet on the way across is not landing.)
    if (c.mode === 'grapple' && c.grounded && c.grappleAnchor && c.grappleAnchor.y < c.pos.y && Math.hypot(c.grappleAnchor.x - c.pos.x, c.grappleAnchor.z - c.pos.z) < 3) this.releaseGrapple(c, false);

    // Pneumatic jump pads.
    if (c.grounded) {
      const feetY = c.pos.y - FEET_OFFSET;
      for (const p of this.map.jumpPads) {
        if (Math.abs(feetY - p.center.y) < 0.35 && Math.abs(c.pos.x - p.center.x) <= p.halfX && Math.abs(c.pos.z - p.center.z) <= p.halfZ) {
          c.vel.y = p.power;
          c.grounded = false;
          c.mode = 'air';
          break;
        }
      }
    }

    // Safety net: the street and the boundary should make this unreachable; tests assert it never fires.
    if (c.pos.y < MOVE.fallRespawnY) this.respawn(c);
  }

  private releaseGrapple(c: Character, jumped: boolean) {
    c.mode = 'air';
    c.grappleAnchor = null;
    c.grappleCooldown = MOVE.grappleCooldown;
    if (jumped) c.vel.y = Math.max(c.vel.y, MOVE.jumpVelocity);
  }

  /** Height of a climbable ledge in front of the character, above its feet, or null. (The HUD uses it for prompts.) */
  findLedge(c: Character, fwd: Vec3): number | null {
    const feetY = c.pos.y - FEET_OFFSET;
    const chest = v3(c.pos.x, feetY + 0.9, c.pos.z);
    const wall = this.raycast(chest, fwd, CAPSULE_RADIUS + 0.55, c);
    if (wall === null) return null;
    const probe = v3(c.pos.x + fwd.x * (wall + 0.35), feetY + MOVE.mantleMax + 0.6, c.pos.z + fwd.z * (wall + 0.35));
    const down = this.raycast(probe, v3(0, -1, 0), MOVE.mantleMax + 0.6, c);
    if (down === null) return null;
    const ledge = probe.y - down - feetY;
    if (ledge < MOVE.mantleMin || ledge > MOVE.mantleMax) return null;
    // Room to stand on top: nothing directly above the ledge for a body height.
    const top = v3(probe.x, probe.y - down + 0.05, probe.z);
    if (this.raycast(top, v3(0, 1, 0), 1.85, c) !== null) return null;
    return ledge;
  }

  respawn(c: Character) {
    c.pos = { ...c.spawn };
    c.vel = v3();
    c.mode = 'air';
    c.grappleAnchor = null;
    c.respawns++;
    c.collider.setTranslation(c.pos);
  }

  /** True when a slightly shrunken capsule at the character's position overlaps level geometry (a wall-clip). */
  isClipping(c: Character): boolean {
    let hit = false;
    const shape = new this.R.Capsule(CAPSULE_HALF - 0.05, CAPSULE_RADIUS - 0.06);
    this.world.intersectionsWithShape(c.pos, { x: 0, y: 0, z: 0, w: 1 }, shape, (col) => {
      if (col.parent()?.isFixed()) { hit = true; return false; }
      return true;
    }, undefined, WORLD_ONLY_QUERY, c.collider);
    return hit;
  }
}

function approachXZ(v: Vec3, tx: number, tz: number, maxDelta: number) {
  const dx = tx - v.x;
  const dz = tz - v.z;
  const d = Math.hypot(dx, dz);
  if (d <= maxDelta || d === 0) { v.x = tx; v.z = tz; return; }
  v.x += (dx / d) * maxDelta;
  v.z += (dz / d) * maxDelta;
}
