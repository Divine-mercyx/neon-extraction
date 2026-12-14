import type { ClassId, SquadId } from './constants';
import type { CharState, InputState, MoveMode } from './sim';
import type { Vec3 } from './vec';

/**
 * Wire protocol between the Colyseus room and the browser. The same messages also flow through the in-page loopback
 * used when no server is reachable, so both paths run the same code.
 *
 * Timing: the simulation steps at 60 Hz everywhere. The client sends one input per 60 Hz step, numbered by `seq`.
 * The server applies each input exactly once, in order, and every 30 Hz tick sends each player a snapshot that names
 * the last input it applied (`ack`) together with that player's full movement state. The client restores that state
 * and replays the inputs the server has not applied yet. Characters never collide with each other, so the replay
 * lands exactly where the client already was unless something really differed (then it is smoothed out).
 */
export const SIM_RATE = 60;
export const NET_RATE = 30;
export const STEPS_PER_TICK = SIM_RATE / NET_RATE;
export const SIM_DT = 1 / SIM_RATE;
export const ROOM_NAME = 'neon_match';
export const STAGING_SECONDS = 10;

/** Client → server: `{ s: seq of the first input, i: packed inputs }`. */
export interface InputBatch { s: number; i: PackedInput[] }
export type PackedInput = [forward: number, right: number, yaw: number, pitch: number, buttons: number, weapon: number, viewTick: number];

const SPRINT = 1;
const JUMP = 2;
const SLIDE = 4;
const GRAPPLE = 8;
const FIRE = 16;
const RELOAD = 32;
const ABILITY = 64;
const INTERACT = 128;
const OVERCLOCK = 256;

export function packInput(i: InputState): PackedInput {
  const b = (i.sprint ? SPRINT : 0) | (i.jump ? JUMP : 0) | (i.slide ? SLIDE : 0) | (i.grapple ? GRAPPLE : 0) | (i.fire ? FIRE : 0)
    | (i.reload ? RELOAD : 0) | (i.ability ? ABILITY : 0) | (i.interact ? INTERACT : 0) | (i.overclock ? OVERCLOCK : 0);
  return [i.forward, i.right, i.yaw, i.pitch, b, i.weapon, i.viewTick];
}

/** Decode and validate one input from the network. Anything malformed becomes null and is ignored. */
export function unpackInput(p: unknown): InputState | null {
  if (!Array.isArray(p) || p.length !== 7) return null;
  const [f, r, yaw, pitch, b, w, vt] = p as unknown[];
  if (![f, r, yaw, pitch, b, w, vt].every((x) => typeof x === 'number' && Number.isFinite(x))) return null;
  const n = (x: unknown) => x as number;
  return {
    forward: Math.max(-1, Math.min(1, n(f))),
    right: Math.max(-1, Math.min(1, n(r))),
    yaw: n(yaw),
    pitch: Math.max(-1.55, Math.min(1.55, n(pitch))),
    sprint: (n(b) & SPRINT) !== 0,
    jump: (n(b) & JUMP) !== 0,
    slide: (n(b) & SLIDE) !== 0,
    grapple: (n(b) & GRAPPLE) !== 0,
    fire: (n(b) & FIRE) !== 0,
    reload: (n(b) & RELOAD) !== 0,
    ability: (n(b) & ABILITY) !== 0,
    interact: (n(b) & INTERACT) !== 0,
    overclock: (n(b) & OVERCLOCK) !== 0,
    weapon: n(w) === 1 ? 1 : 0,
    viewTick: n(vt),
  };
}

export type Phase = 'staging' | 'live';

export interface RosterSlot { slot: number; squad: SquadId; classId: ClassId; charId: number | null; name: string; bot: boolean }
export interface Roster { phase: Phase; stagingLeft: number; slots: RosterSlot[] }

export interface Welcome { seed: number; slot: number; squad: SquadId; classId: ClassId; charId: number; tick: number }

/** Server → client, per player, 30 Hz. */
export interface Snapshot {
  /** Server tick (30 Hz). */
  t: number;
  /** Last input seq applied for this player (-1 before the first). */
  a: number;
  /** This player's full movement state after input `a`. */
  me: CharState | null;
  /** Every character, packed: see ENTITY_STRIDE. */
  e: number[];
}

/** id, x, y, z (cm), yaw, pitch (mrad), mode, grounded, anchor x, y, z (cm; 0 when not grappling) */
export const ENTITY_STRIDE = 11;
const MODES: MoveMode[] = ['ground', 'air', 'slide', 'grapple'];

export interface EntityState { id: number; pos: Vec3; yaw: number; pitch: number; mode: MoveMode; grounded: boolean; anchor: Vec3 | null }

export function packEntity(out: number[], s: EntityState) {
  const a = s.anchor;
  out.push(s.id, cm(s.pos.x), cm(s.pos.y), cm(s.pos.z), Math.round(s.yaw * 1000), Math.round(s.pitch * 1000), MODES.indexOf(s.mode), s.grounded ? 1 : 0,
    a ? cm(a.x) : 0, a ? cm(a.y) : 0, a ? cm(a.z) : 0);
}

export function unpackEntities(e: number[]): EntityState[] {
  const out: EntityState[] = [];
  for (let i = 0; i + ENTITY_STRIDE <= e.length; i += ENTITY_STRIDE) {
    const mode = MODES[e[i + 6]!] ?? 'air';
    out.push({
      id: e[i]!,
      pos: { x: e[i + 1]! / 100, y: e[i + 2]! / 100, z: e[i + 3]! / 100 },
      yaw: e[i + 4]! / 1000,
      pitch: e[i + 5]! / 1000,
      mode,
      grounded: e[i + 7] === 1,
      anchor: mode === 'grapple' ? { x: e[i + 8]! / 100, y: e[i + 9]! / 100, z: e[i + 10]! / 100 } : null,
    });
  }
  return out;
}

const cm = (x: number) => Math.round(x * 100);
