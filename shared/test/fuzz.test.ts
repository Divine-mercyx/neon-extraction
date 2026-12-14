import { describe, expect, it } from 'vitest';

import { FEET_OFFSET, MAP_HALF, rng, type InputState, idleInput } from '../src';
import { makeSim, run } from './helpers';

/**
 * Milestone 1 verification: 12 operatives with random inputs (sprint, slide, jump, grapple in every direction)
 * for two simulated minutes each, on three maps. None may clip into geometry, fall forever, or leave the arena.
 */
describe('fuzz: no wall-clipping, no infinite falls', () => {
  it('the clipping check itself fires on a capsule inside a wall', async () => {
    const sim = await makeSim();
    const b = sim.map.buildings[0]!;
    const inside = sim.addCharacter({ x: b.cx, y: b.height / 2, z: b.cz });
    const outside = sim.addCharacter({ x: b.cx + b.hx + 3, y: FEET_OFFSET + 0.05, z: b.cz });
    sim.world.step();
    expect(sim.isClipping(inside)).toBe(true);
    expect(sim.isClipping(outside)).toBe(false);
  });

  for (const seed of [1337, 42, 9001]) {
    it(`seed ${seed}`, async () => {
      const sim = await makeSim(seed);
      for (const s of sim.map.spawns) for (const p of s.points) sim.addCharacter(p, (['enforcer', 'netrunner', 'ghost'] as const)[s.points.indexOf(p)]);
      const r = rng(seed * 31);
      const plans = new Map<number, { until: number; input: InputState }>();
      const plan = (t: number): InputState => ({
        ...idleInput(),
        forward: r.pick([1, 1, 1, 0, -1]),
        right: r.pick([0, 0, 1, -1]),
        yaw: r.range(-Math.PI, Math.PI),
        pitch: r.range(-0.3, 1.2),
        sprint: r.chance(0.6),
        jump: r.chance(0.3),
        slide: r.chance(0.25),
        grapple: r.chance(0.25) && t >= 0,
      });
      let clips = 0;
      let checks = 0;
      let grapples = 0;
      let slides = 0;
      let minFeet = Infinity;
      let tick = 0;
      run(sim, 120, (id, t) => {
        let p = plans.get(id);
        if (!p || t > p.until) {
          p = { until: t + r.range(0.3, 2), input: plan(t) };
          plans.set(id, p);
        }
        // Buttons are pulsed so presses register as edges.
        const pulse = Math.floor(t * 4) % 2 === 0;
        return { ...p.input, jump: p.input.jump && pulse, grapple: p.input.grapple && pulse, slide: p.input.slide };
      }, () => {
        tick++;
        for (const c of sim.characters) {
          if (c.mode === 'grapple') grapples++;
          if (c.mode === 'slide') slides++;
          minFeet = Math.min(minFeet, c.pos.y - FEET_OFFSET);
          expect(Math.abs(c.pos.x)).toBeLessThan(MAP_HALF);
          expect(Math.abs(c.pos.z)).toBeLessThan(MAP_HALF);
          if (tick % 5 === 0) {
            checks++;
            if (sim.isClipping(c)) clips++;
          }
        }
      });
      expect(checks).toBe((120 * 60 / 5) * 12); // every operative checked 12 times a second
      expect(clips).toBe(0);
      expect(sim.characters.every((c) => c.respawns === 0)).toBe(true);
      expect(minFeet).toBeGreaterThan(-0.1);
      // The random inputs really exercised the movement modes.
      expect(grapples).toBeGreaterThan(500);
      expect(slides).toBeGreaterThan(500);
    }, 120_000);
  }
});
