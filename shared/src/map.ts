import { BOUNDARY_HEIGHT, FEET_OFFSET, MAP_HALF, SQUADS, type SquadId } from './constants';
import { rng, type Rng } from './rng';
import { v3, type Vec3 } from './vec';

/**
 * Procedural rooftop arena. Deterministic for a seed, so every client and the server build the same world.
 *
 * Layout: a 9 × 9 grid of skyscrapers 44 m apart over a 400 m × 400 m street level. Roofs are linked by sloped
 * walkways, ringed by parapets, and dressed with cover (planters, AC units, crates), stair houses, neon signs and
 * pneumatic jump pads. The four squads spawn on equidistant perimeter roofs facing the centre, where the three
 * landmarks of the vault event sit (Milestone 3).
 */

export type BoxKind = 'street' | 'building' | 'parapet' | 'cover' | 'metal' | 'bridge' | 'stairhouse' | 'boundary';

export interface Box {
  kind: BoxKind;
  center: Vec3;
  half: Vec3;
  /** Rotation about one axis, radians (only walkways are rotated). */
  rot?: { axis: 'x' | 'z'; angle: number };
}

export interface JumpPad { center: Vec3; halfX: number; halfZ: number; power: number }
export interface NeonSign { center: Vec3; /** outward facade normal, axis-aligned */ normal: Vec3; width: number; height: number; color: number }
export type LandmarkId = 'helipad-atrium' | 'server-spire' | 'skybridge-plaza';
export interface Landmark { id: LandmarkId; name: string; top: Vec3 }
export interface Building { cx: number; cz: number; hx: number; hz: number; height: number; col: number; row: number }
export interface Spawn { squad: SquadId; points: Vec3[]; yaw: number }
/** A walkway between two roofs (indices into `buildings`), with a standing point on each roof at its ends. */
export interface Walkway { a: number; b: number; atA: Vec3; atB: Vec3 }

export interface GameMap {
  seed: number;
  boxes: Box[];
  buildings: Building[];
  jumpPads: JumpPad[];
  signs: NeonSign[];
  landmarks: Landmark[];
  spawns: Spawn[];
  walkways: Walkway[];
}

export const GRID = 9;
export const CELL = 44;
const MID = (GRID - 1) / 2;
const cellX = (col: number) => (col - MID) * CELL;

const NEON = [0xff2bd6, 0x19e6ff, 0xffd23f, 0x7c4dff, 0xff5a36, 0x39ff88];
const MAX_WALKWAY_SLOPE = (30 * Math.PI) / 180;
const PARAPET_H = 1.1;
const PARAPET_T = 0.4;
const WALKWAY_W = 3.2;
const WALKWAY_T = 0.4;

/** Perimeter roofs where squads spawn: middle of each edge, so all four are the same distance from the centre. */
const SPAWN_CELLS: [SquadId, number, number][] = [
  ['alpha', MID, 0],
  ['bravo', GRID - 1, MID],
  ['charlie', MID, GRID - 1],
  ['delta', 0, MID],
];
const LANDMARK_CELLS: [LandmarkId, string, number, number][] = [
  ['server-spire', 'The Server Spire', MID, MID],
  ['helipad-atrium', 'The Helipad Atrium', MID - 1, MID + 1],
  ['skybridge-plaza', 'The Skybridge Plaza', MID + 1, MID - 1],
];

function heightFor(col: number, row: number, r: Rng): number {
  const ring = Math.max(Math.abs(col - MID), Math.abs(row - MID));
  if (ring === 0) return 40;
  if (SPAWN_CELLS.some(([, c, w]) => c === col && w === row)) return 28;
  if (ring === 1) return r.pick([31, 33, 34]);
  if (ring === 2) return r.pick([26, 28, 30]);
  return r.pick([22, 24, 25, 27]);
}

export function generateMap(seed = 1337): GameMap {
  const r = rng(seed);
  const boxes: Box[] = [];
  const buildings: Building[] = [];
  const jumpPads: JumpPad[] = [];
  const signs: NeonSign[] = [];
  const walkways: Walkway[] = [];

  // Street level and the outer boundary, so nothing can fall forever or leave the arena.
  boxes.push({ kind: 'street', center: v3(0, -0.5, 0), half: v3(MAP_HALF, 0.5, MAP_HALF) });
  for (const [x, z, hx, hz] of [
    [MAP_HALF + 1, 0, 1, MAP_HALF + 2],
    [-MAP_HALF - 1, 0, 1, MAP_HALF + 2],
    [0, MAP_HALF + 1, MAP_HALF + 2, 1],
    [0, -MAP_HALF - 1, MAP_HALF + 2, 1],
  ] as const) {
    boxes.push({ kind: 'boundary', center: v3(x, BOUNDARY_HEIGHT / 2, z), half: v3(hx, BOUNDARY_HEIGHT / 2, hz) });
  }

  const grid: Building[][] = [];
  for (let col = 0; col < GRID; col++) {
    grid[col] = [];
    for (let row = 0; row < GRID; row++) {
      const height = heightFor(col, row, r);
      // Spawn roofs are all the same size, so every squad starts the same distance from the centre.
      const isSpawn = SPAWN_CELLS.some(([, c, w]) => c === col && w === row);
      const hx = isSpawn ? 16 : r.range(14, 17);
      const hz = isSpawn ? 16 : r.range(14, 17);
      const b: Building = { cx: cellX(col), cz: cellX(row), hx, hz, height, col, row };
      grid[col]![row] = b;
      buildings.push(b);
      boxes.push({ kind: 'building', center: v3(b.cx, height / 2, b.cz), half: v3(b.hx, height / 2, b.hz) });
    }
  }
  const at = (col: number, row: number) => grid[col]![row]!;

  // Walkways between neighbouring roofs. The cross from each spawn to the centre is always linked, so every squad
  // can walk in; other links are random. Too steep a link is skipped (grapples and jump pads cover those).
  const openings = new Map<Building, Set<'+x' | '-x' | '+z' | '-z'>>();
  const open = (b: Building, side: '+x' | '-x' | '+z' | '-z') => {
    if (!openings.has(b)) openings.set(b, new Set());
    openings.get(b)!.add(side);
  };
  for (let col = 0; col < GRID; col++) {
    for (let row = 0; row < GRID; row++) {
      const a = at(col, row);
      for (const [dc, dr] of [[1, 0], [0, 1]] as const) {
        if (col + dc >= GRID || row + dr >= GRID) continue;
        const b = at(col + dc, row + dr);
        const onCross = (col === MID && dc === 0) || (row === MID && dr === 0);
        if (!onCross && !r.chance(0.5)) continue;
        const alongX = dc === 1;
        const startEdge = alongX ? a.cx + a.hx : a.cz + a.hz;
        const endEdge = alongX ? b.cx - b.hx : b.cz - b.hz;
        const span = endEdge - startEdge;
        const dh = b.height - a.height;
        const angle = Math.atan2(dh, span);
        if (Math.abs(angle) > MAX_WALKWAY_SLOPE) continue;
        const length = Math.hypot(span, dh) + 1.2; // overlap 0.6 m onto each roof
        const midAlong = (startEdge + endEdge) / 2;
        const midY = (a.height + b.height) / 2 - (WALKWAY_T / 2) * Math.cos(angle);
        const center = alongX ? v3(midAlong, midY, a.cz) : v3(a.cx, midY, midAlong);
        const half = alongX ? v3(length / 2, WALKWAY_T / 2, WALKWAY_W / 2) : v3(WALKWAY_W / 2, WALKWAY_T / 2, length / 2);
        boxes.push({ kind: 'bridge', center, half, rot: alongX ? { axis: 'z', angle } : { axis: 'x', angle: -angle } });
        const inA = alongX ? v3(a.cx + a.hx - 2.5, a.height, a.cz) : v3(a.cx, a.height, a.cz + a.hz - 2.5);
        const inB = alongX ? v3(b.cx - b.hx + 2.5, b.height, a.cz) : v3(a.cx, b.height, b.cz - b.hz + 2.5);
        walkways.push({ a: buildings.indexOf(a), b: buildings.indexOf(b), atA: inA, atB: inB });
        open(a, alongX ? '+x' : '+z');
        open(b, alongX ? '-x' : '-z');
      }
    }
  }

  // Parapets around every roof, with a gap where a walkway lands.
  const GAP = WALKWAY_W / 2 + 0.9;
  for (const b of buildings) {
    const sides = openings.get(b) ?? new Set();
    const y = b.height + PARAPET_H / 2;
    for (const side of ['+x', '-x', '+z', '-z'] as const) {
      const alongX = side === '+z' || side === '-z'; // the wall runs along X on the ±Z sides
      const halfLen = alongX ? b.hx : b.hz;
      const fixed = side[0] === '+' ? 1 : -1;
      const pos = (along: number) =>
        alongX ? v3(b.cx + along, y, b.cz + fixed * (b.hz - PARAPET_T / 2)) : v3(b.cx + fixed * (b.hx - PARAPET_T / 2), y, b.cz + along);
      const seg = (from: number, to: number) => {
        const hl = (to - from) / 2;
        if (hl <= 0.2) return;
        const c = pos((from + to) / 2);
        boxes.push({ kind: 'parapet', center: c, half: alongX ? v3(hl, PARAPET_H / 2, PARAPET_T / 2) : v3(PARAPET_T / 2, PARAPET_H / 2, hl) });
      };
      if (sides.has(side)) {
        seg(-halfLen, -GAP);
        seg(GAP, halfLen);
      } else seg(-halfLen, halfLen);
    }
  }

  // Spawns: three operatives per squad near the inner edge of their perimeter roof, facing the centre.
  const spawns: Spawn[] = SPAWN_CELLS.map(([squad, col, row]) => {
    const b = at(col, row);
    const toCentre = v3(-b.cx, 0, -b.cz);
    const l = Math.hypot(toCentre.x, toCentre.z);
    const dir = v3(toCentre.x / l, 0, toCentre.z / l);
    const side = v3(-dir.z, 0, dir.x);
    const inset = Math.min(b.hx, b.hz) - 5;
    const base = v3(b.cx + dir.x * inset, b.height + FEET_OFFSET + 0.05, b.cz + dir.z * inset);
    const points = [-3, 0, 3].map((o) => v3(base.x + side.x * o, base.y, base.z + side.z * o));
    return { squad, points, yaw: Math.atan2(-dir.x, -dir.z) };
  });
  const spawnPoints = spawns.flatMap((s) => s.points);

  const landmarks: Landmark[] = LANDMARK_CELLS.map(([id, name, col, row]) => {
    const b = at(col, row);
    return { id, name, top: v3(b.cx, b.height, b.cz) };
  });

  // Roof dressing: cover, stair houses, jump pads and neon signs.
  for (const b of buildings) {
    const placed: { x: number; z: number; r: number }[] = spawnPoints.filter((p) => Math.abs(p.y - b.height - FEET_OFFSET) < 1).map((p) => ({ x: p.x, z: p.z, r: 2.5 }));
    const tryPlace = (radius: number, margin: number): { x: number; z: number } | null => {
      for (let i = 0; i < 20; i++) {
        const x = b.cx + r.range(-b.hx + margin, b.hx - margin);
        const z = b.cz + r.range(-b.hz + margin, b.hz - margin);
        if (placed.every((p) => Math.hypot(p.x - x, p.z - z) > p.r + radius + 1.6)) {
          placed.push({ x, z, r: radius });
          return { x, z };
        }
      }
      return null;
    };
    const top = b.height;

    if (r.chance(0.45)) {
      const p = tryPlace(2.2, 5);
      if (p) {
        boxes.push({ kind: 'stairhouse', center: v3(p.x, top + 1.6, p.z), half: v3(1.8, 1.6, 1.8) });
        signs.push({ center: v3(p.x, top + 2.4, p.z + 1.82), normal: v3(0, 0, 1), width: 2.6, height: 0.7, color: r.pick(NEON) });
      }
    }
    const coverCount = r.int(3, 6);
    for (let i = 0; i < coverCount; i++) {
      const type = r.pick(['planter', 'ac', 'crate', 'barrier'] as const);
      const size = { planter: v3(0.9, 0.5, 0.9), ac: v3(1.2, 1.1, 0.9), crate: v3(0.6, 0.6, 0.6), barrier: v3(1.6, 0.6, 0.25) }[type];
      const p = tryPlace(Math.hypot(size.x, size.z), 2.5);
      if (!p) continue;
      const swap = r.chance(0.5);
      const half = swap ? v3(size.z, size.y, size.x) : size;
      boxes.push({ kind: type === 'ac' || type === 'barrier' ? 'metal' : 'cover', center: v3(p.x, top + half.y, p.z), half });
    }
    if (r.chance(0.25)) {
      const p = tryPlace(1.5, 4);
      if (p) jumpPads.push({ center: v3(p.x, top, p.z), halfX: 1, halfZ: 1, power: 13 });
    }
    // A sign high on a random facade.
    const face = r.pick(['+x', '-x', '+z', '-z'] as const);
    const sh = r.range(2, 6);
    const sy = top - sh / 2 - r.range(1, 6);
    const n = face === '+x' ? v3(1, 0, 0) : face === '-x' ? v3(-1, 0, 0) : face === '+z' ? v3(0, 0, 1) : v3(0, 0, -1);
    const off = face[1] === 'x' ? v3(b.cx + n.x * (b.hx + 0.06), sy, b.cz + r.range(-b.hz + 4, b.hz - 4)) : v3(b.cx + r.range(-b.hx + 4, b.hx - 4), sy, b.cz + n.z * (b.hz + 0.06));
    signs.push({ center: off, normal: n, width: r.range(3, 8), height: sh, color: r.pick(NEON) });
  }

  // Street-level pneumatic pads at intersections, strong enough to launch back onto a roof.
  for (let i = 0; i < 14; i++) {
    const x = cellX(r.int(0, GRID - 2)) + CELL / 2;
    const z = cellX(r.int(0, GRID - 2)) + CELL / 2;
    if (jumpPads.some((p) => p.center.x === x && p.center.z === z)) continue;
    jumpPads.push({ center: v3(x, 0, z), halfX: 1.5, halfZ: 1.5, power: 34 });
  }

  return { seed, boxes, buildings, jumpPads, signs, landmarks, spawns, walkways };
}
