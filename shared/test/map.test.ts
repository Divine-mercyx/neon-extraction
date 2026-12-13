import { describe, expect, it } from 'vitest';

import { FEET_OFFSET, generateMap, MAP_HALF } from '../src';

describe('map', () => {
  it('is the same for the same seed and different for another', () => {
    expect(JSON.stringify(generateMap(7))).toBe(JSON.stringify(generateMap(7)));
    expect(JSON.stringify(generateMap(7))).not.toBe(JSON.stringify(generateMap(8)));
  });

  it('has 81 buildings, 4 squads of 3 spawn points, and 3 landmarks', () => {
    const m = generateMap();
    expect(m.buildings).toHaveLength(81);
    expect(m.spawns.map((s) => s.squad)).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    expect(m.spawns.every((s) => s.points.length === 3)).toBe(true);
    expect(m.landmarks.map((l) => l.id).sort()).toEqual(['helipad-atrium', 'server-spire', 'skybridge-plaza']);
  });

  it('puts every squad the same distance from the centre, facing it', () => {
    const m = generateMap();
    const d = m.spawns.map((s) => Math.hypot(s.points[1]!.x, s.points[1]!.z));
    for (const x of d) expect(x).toBeCloseTo(d[0]!, 3);
    for (const s of m.spawns) {
      const p = s.points[1]!;
      const fx = -Math.sin(s.yaw), fz = -Math.cos(s.yaw);
      expect(fx * -p.x + fz * -p.z).toBeGreaterThan(0.99 * Math.hypot(p.x, p.z));
    }
  });

  it('keeps all level geometry inside the boundary walls', () => {
    const m = generateMap();
    for (const b of m.boxes) {
      if (b.kind === 'boundary' || b.kind === 'street') continue;
      expect(Math.abs(b.center.x) + b.half.x).toBeLessThanOrEqual(MAP_HALF);
      expect(Math.abs(b.center.z) + b.half.z).toBeLessThanOrEqual(MAP_HALF);
    }
  });

  it('spawns operatives just above a roof', () => {
    const m = generateMap();
    for (const s of m.spawns) {
      for (const p of s.points) {
        const b = m.buildings.find((b) => Math.abs(p.x - b.cx) < b.hx && Math.abs(p.z - b.cz) < b.hz)!;
        expect(b).toBeDefined();
        expect(p.y - FEET_OFFSET - b.height).toBeGreaterThan(0);
        expect(p.y - FEET_OFFSET - b.height).toBeLessThan(0.2);
      }
    }
  });
});
