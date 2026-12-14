import type { ClassId, SquadId } from './constants';
import type { CombatFx, WeaponId } from './combat';
import type { MachineKind, VaultStage } from './event';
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

export type Phase = 'staging' | 'live' | 'results';

export interface RosterSlot { slot: number; squad: SquadId; classId: ClassId; charId: number | null; name: string; bot: boolean; skin?: string }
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
  /** This player's weapons, ammo and ability (null while spectating or staging). */
  c?: MyCombat | null;
  /** The vault event, machines, grenades and scores (live and results phases). */
  w?: WorldState | null;
  /** Shots, blasts, hits and eliminations that happened this tick. */
  fx?: CombatFx[];
}

export interface MyCombat {
  alive: boolean;
  /** Seconds until redeploy while eliminated. */
  redeploy: number;
  hp: number;
  armor: number;
  maxHp: number;
  maxArmor: number;
  weapons: [WeaponId, WeaponId];
  slot: 0 | 1;
  ammo: [number, number];
  reserve: [number, number];
  reload: number;
  charge: number;
  /** Seconds of ability left (shield/cloak running) and of cooldown. */
  ability: number;
  cooldown: number;
  glitched: boolean;
  carrier: boolean;
  kills: number;
  shots: number;
  hits: number;
  deaths: number;
}

export interface MachineState { id: number; kind: MachineKind; pos: Vec3; yaw: number; hp: number; max: number; team: SquadId | null }
export interface WorldState {
  /** Live seconds. */
  time: number;
  stage: VaultStage;
  landmark: string;
  vault: Vec3;
  decrypt: number;
  decryptSquad: SquadId | null;
  contested: boolean;
  surge: number;
  overclocked: boolean;
  openSquad: SquadId | null;
  core: Vec3;
  carrier: number | null;
  zones: Vec3[];
  zonesOpen: boolean;
  extract: number;
  grid: number;
  machines: MachineState[];
  grenades: { id: number; pos: Vec3 }[];
  scores: Record<SquadId, number>;
  news: { t: number; text: string }[];
  winner: SquadId | null;
  /** Seconds left of the results screen. */
  results: number;
  /** Seconds of the match left (9:00 limit). */
  left: number;
}

/**
 * id, x, y, z (cm), yaw, pitch (mrad), mode, grounded, anchor x, y, z (cm; 0 when not grappling),
 * hp, armor, flags (FLAG_*), weapon (index into WEAPON_IDS; +100 when the Thumper is out)
 */
export const ENTITY_STRIDE = 15;
export const FLAG_ALIVE = 1;
export const FLAG_SHIELD = 2;
export const FLAG_CLOAK = 4;
export const FLAG_CARRIER = 8;
export const FLAG_REVEALED = 16;
export const FLAG_GLITCHED = 32;
export const FLAG_RELOADING = 64;
export const WEAPON_IDS: WeaponId[] = ['kestrel', 'vektor', 'breacher', 'rail', 'thumper'];
const MODES: MoveMode[] = ['ground', 'air', 'slide', 'grapple'];

export interface EntityState {
  id: number; pos: Vec3; yaw: number; pitch: number; mode: MoveMode; grounded: boolean; anchor: Vec3 | null;
  hp: number; armor: number; flags: number; weapon: WeaponId; thumperOut: boolean;
}

export function packEntity(out: number[], s: EntityState) {
  const a = s.anchor;
  out.push(s.id, cm(s.pos.x), cm(s.pos.y), cm(s.pos.z), Math.round(s.yaw * 1000), Math.round(s.pitch * 1000), MODES.indexOf(s.mode), s.grounded ? 1 : 0,
    a ? cm(a.x) : 0, a ? cm(a.y) : 0, a ? cm(a.z) : 0, Math.max(0, Math.ceil(s.hp)), Math.max(0, Math.ceil(s.armor)), s.flags,
    WEAPON_IDS.indexOf(s.weapon) + (s.thumperOut ? 100 : 0));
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
      hp: e[i + 11]!,
      armor: e[i + 12]!,
      flags: e[i + 13]!,
      weapon: WEAPON_IDS[e[i + 14]! % 100] ?? 'kestrel',
      thumperOut: e[i + 14]! >= 100,
    });
  }
  return out;
}

const cm = (x: number) => Math.round(x * 100);
