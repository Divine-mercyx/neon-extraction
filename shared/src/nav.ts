import { FEET_OFFSET } from './constants';
import type { Building, GameMap } from './map';
import { v3, type Vec3 } from './vec';

/**
 * Navigation graph for the bots. Nodes are roofs plus one node for the street. Edges are the ways a body can get from
 * one to the next with the movement rules everyone shares:
 *
 * - `walk`: along a walkway (both directions).
 * - `grapple`: from the edge of a roof, hook the parapet of a neighbour that is not much lower, and pull across.
 * - `drop`: vault the parapet and fall to the street (the last resort; the street node then climbs back up).
 * - `climb`: from the street, stand off a facade and grapple to its parapet; or ride a street jump pad.
 *
 * Positions are at foot level.
 */
export type EdgeKind = 'walk' | 'grapple' | 'drop' | 'climb' | 'pad';

export interface NavEdge {
  from: number;
  to: number;
  kind: EdgeKind;
  cost: number;
  /** Where to stand (feet) before taking the edge. */
  start: Vec3;
  /** Grapple target, for `grapple` and `climb`. */
  aim?: Vec3;
  /** A point on the destination to head for once across. */
  land: Vec3;
}

export const STREET_Y_MAX = 6; // feet below this and off every roof: on the street

export class NavGraph {
  readonly street: number;
  readonly edges: NavEdge[][];

  constructor(readonly map: GameMap) {
    const B = map.buildings;
    this.street = B.length;
    this.edges = Array.from({ length: B.length + 1 }, () => []);
    const add = (e: NavEdge) => {
      // Roof dressing is placed at random: slide a standing point along the edge until it is clear of cover.
      if (e.from !== this.street && e.kind !== 'walk') e.start = this.clear(e.start);
      this.edges[e.from]!.push(e);
    };

    for (const w of map.walkways) {
      const a = B[w.a]!;
      const b = B[w.b]!;
      const length = Math.hypot(w.atB.x - w.atA.x, w.atB.y - w.atA.y, w.atB.z - w.atA.z);
      add({ from: w.a, to: w.b, kind: 'walk', cost: length + 10, start: w.atA, land: inward(b, w.atB, 4) });
      add({ from: w.b, to: w.a, kind: 'walk', cost: length + 10, start: w.atB, land: inward(a, w.atA, 4) });
    }

    // Grapple links between orthogonal neighbours: only up, level, or slightly down, so the hook line clears our own
    // parapet and the pull ends at their parapet.
    for (let i = 0; i < B.length; i++) {
      for (let j = 0; j < B.length; j++) {
        const a = B[i]!;
        const b = B[j]!;
        if (Math.abs(a.col - b.col) + Math.abs(a.row - b.row) !== 1) continue;
        if (b.height < a.height - 1) continue;
        const e = facing(a, b);
        add({ from: i, to: j, kind: 'grapple', cost: e.gap * 1.6 + 14, start: e.start, aim: e.aim, land: v3(b.cx, b.height, b.cz) });
      }
    }

    // Drops: from the middle of each roof edge to the street.
    for (let i = 0; i < B.length; i++) {
      const b = B[i]!;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const start = v3(b.cx + dx * (b.hx - 1.2), b.height, b.cz + dz * (b.hz - 1.2));
        add({ from: i, to: this.street, kind: 'drop', cost: 250, start, land: v3(b.cx + dx * (b.hx + 5), 0, b.cz + dz * (b.hz + 5)) });
      }
    }

    // Climbs from the street: stand a few metres off the middle of a facade and hook its parapet.
    for (let i = 0; i < B.length; i++) {
      const b = B[i]!;
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const off = 6;
        // Walkways meet facades in the middle; climb 6 m to one side so the line never catches one.
        const lx = dz !== 0 ? 6 : 0;
        const lz = dx !== 0 ? 6 : 0;
        const start = v3(b.cx + dx * (b.hx + off) + lx, 0, b.cz + dz * (b.hz + off) + lz);
        if (Math.abs(start.x) > 195 || Math.abs(start.z) > 195) continue;
        const aim = v3(b.cx + dx * b.hx + lx, b.height + 0.95, b.cz + dz * b.hz + lz);
        add({ from: this.street, to: i, kind: 'climb', cost: 60, start, aim, land: v3(b.cx, b.height, b.cz) });
      }
    }
  }

  /** Nearest point to `p` along the roof edge (either side) that no cover, stair house or parapet occupies. */
  private clear(p: Vec3): Vec3 {
    const b = this.map.buildings.find((q) => Math.abs(p.x - q.cx) <= q.hx && Math.abs(p.z - q.cz) <= q.hz);
    if (!b) return p;
    const edgeAlongX = Math.abs(Math.abs(p.z - b.cz) - b.hz) < Math.abs(Math.abs(p.x - b.cx) - b.hx);
    for (const o of [0, 1.5, -1.5, 3, -3, 4.5, -4.5, 6, -6, 8, -8]) {
      const q = edgeAlongX ? v3(p.x + o, p.y, p.z) : v3(p.x, p.y, p.z + o);
      if (Math.abs(q.x - b.cx) > b.hx - 1.5 || Math.abs(q.z - b.cz) > b.hz - 1.5) continue;
      if (this.isFree(q)) return q;
    }
    return p;
  }

  isFree(p: Vec3, margin = 0.8): boolean {
    for (const box of this.map.boxes) {
      if (box.kind !== 'cover' && box.kind !== 'metal' && box.kind !== 'stairhouse') continue;
      if (box.center.y - box.half.y > p.y + 1.5 || box.center.y + box.half.y < p.y + 0.2) continue;
      if (Math.abs(p.x - box.center.x) < box.half.x + margin && Math.abs(p.z - box.center.z) < box.half.z + margin) return false;
    }
    return true;
  }

  /** The roof a body stands on (by its capsule centre), the street node, or -1 when in the air above neither. */
  nodeAt(pos: Vec3): number {
    const feet = pos.y - FEET_OFFSET;
    const B = this.map.buildings;
    for (let i = 0; i < B.length; i++) {
      const b = B[i]!;
      if (Math.abs(pos.x - b.cx) <= b.hx + 0.3 && Math.abs(pos.z - b.cz) <= b.hz + 0.3 && feet > b.height - 0.6 && feet < b.height + 6) return i;
    }
    if (feet < STREET_Y_MAX) return this.street;
    return -1;
  }

  /** Cheapest edge sequence between two nodes (Dijkstra; the graph is small). `penalty` lets a bot avoid an edge that just failed. */
  path(from: number, to: number, penalty?: (e: NavEdge) => number): NavEdge[] | null {
    if (from === to) return [];
    const n = this.edges.length;
    const dist = new Array<number>(n).fill(Infinity);
    const via = new Array<NavEdge | null>(n).fill(null);
    const done = new Array<boolean>(n).fill(false);
    dist[from] = 0;
    for (;;) {
      let u = -1;
      for (let i = 0; i < n; i++) if (!done[i] && dist[i]! < Infinity && (u < 0 || dist[i]! < dist[u]!)) u = i;
      if (u < 0) return null;
      if (u === to) break;
      done[u] = true;
      for (const e of this.edges[u]!) {
        const d = dist[u]! + e.cost + (penalty ? penalty(e) : 0);
        if (d < dist[e.to]!) { dist[e.to] = d; via[e.to] = e; }
      }
    }
    const out: NavEdge[] = [];
    for (let at = to; at !== from; ) {
      const e = via[at]!;
      out.unshift(e);
      at = e.from;
    }
    return out;
  }
}

/** A point `d` metres from a roof edge point towards the roof centre. */
function inward(b: Building, p: Vec3, d: number): Vec3 {
  const dx = b.cx - p.x;
  const dz = b.cz - p.z;
  const l = Math.hypot(dx, dz) || 1;
  return v3(p.x + (dx / l) * d, b.height, p.z + (dz / l) * d);
}

/** Standing point on `a` facing `b`, and the parapet point on `b` to hook. */
function facing(a: Building, b: Building) {
  const alongX = a.col !== b.col;
  const s = alongX ? Math.sign(b.cx - a.cx) : Math.sign(b.cz - a.cz);
  if (alongX) {
    const lateral = clamp((a.cz + b.cz) / 2 + 6, Math.max(a.cz - a.hz, b.cz - b.hz) + 3, Math.min(a.cz + a.hz, b.cz + b.hz) - 3);
    const edgeA = a.cx + s * a.hx;
    const faceB = b.cx - s * b.hx;
    return { start: v3(edgeA - s * 2.2, a.height, lateral), aim: v3(faceB, b.height + 0.95, lateral), gap: Math.abs(faceB - edgeA) };
  }
  const lateral = clamp((a.cx + b.cx) / 2 + 6, Math.max(a.cx - a.hx, b.cx - b.hx) + 3, Math.min(a.cx + a.hx, b.cx + b.hx) - 3);
  const edgeA = a.cz + s * a.hz;
  const faceB = b.cz - s * b.hz;
  return { start: v3(lateral, a.height, edgeA - s * 2.2), aim: v3(lateral, b.height + 0.95, faceB), gap: Math.abs(faceB - edgeA) };
}

const clamp = (x: number, lo: number, hi: number) => (lo > hi ? (lo + hi) / 2 : Math.min(hi, Math.max(lo, x)));
