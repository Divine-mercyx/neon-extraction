import { describe, expect, it } from 'vitest';

import { FEET_OFFSET, idleInput, lenXZ, MOVE, type InputState } from '../src';
import { makeSim, run } from './helpers';

const hold = (i: Partial<InputState>, yaw = 0): InputState => ({ ...idleInput(yaw), ...i });

describe('movement', () => {
  it('lands all 12 operatives on their spawn roofs without clipping', async () => {
    const sim = await makeSim();
    for (const s of sim.map.spawns) for (const p of s.points) sim.addCharacter(p);
    run(sim, 1, () => idleInput());
    for (const c of sim.characters) {
      expect(c.grounded).toBe(true);
      expect(sim.isClipping(c)).toBe(false);
      expect(Math.abs(c.pos.y - c.spawn.y)).toBeLessThan(0.2);
    }
  });

  it('walks, sprints faster, and slides faster still', async () => {
    const sim = await makeSim();
    // Street level, in the middle of a street, so nothing is in the way.
    const c = sim.addCharacter({ x: 22, y: FEET_OFFSET + 0.05, z: 0 }, 'enforcer');
    const yaw = Math.PI; // facing +Z along the street
    run(sim, 1.5, () => hold({ forward: 1 }, yaw));
    const walk = lenXZ(c.vel);
    expect(walk).toBeCloseTo(MOVE.walkSpeed * 0.95, 1);
    run(sim, 1.5, () => hold({ forward: 1, sprint: true }, yaw));
    const sprint = lenXZ(c.vel);
    expect(sprint).toBeGreaterThan(walk * 1.4);
    let peak = 0;
    run(sim, 0.3, () => hold({ forward: 1, sprint: true, slide: true }, yaw), () => { peak = Math.max(peak, lenXZ(c.vel)); });
    expect(c.mode).toBe('slide');
    expect(peak).toBeGreaterThan(sprint + 2);
  });

  it('jumps about a metre and lands again', async () => {
    const sim = await makeSim();
    const c = sim.addCharacter({ x: 22, y: FEET_OFFSET + 0.05, z: 0 });
    run(sim, 0.5, () => idleInput());
    const y0 = c.pos.y;
    let top = y0;
    run(sim, 1.2, (_, t) => hold({ jump: t < 0.05 }), () => { top = Math.max(top, c.pos.y); });
    expect(top - y0).toBeGreaterThan(1);
    expect(top - y0).toBeLessThan(1.5);
    expect(c.grounded).toBe(true);
  });

  it('falls off a roof onto the street instead of forever', async () => {
    const sim = await makeSim();
    const c = sim.addCharacter({ x: 22, y: 60, z: 22 });
    run(sim, 4, () => idleInput());
    expect(c.grounded).toBe(true);
    // The controller keeps a 3 cm skin; snap-to-ground holds it within a few centimetres.
    expect(c.pos.y - FEET_OFFSET).toBeGreaterThanOrEqual(0);
    expect(c.pos.y - FEET_OFFSET).toBeLessThan(0.15);
    expect(c.respawns).toBe(0);
  });

  it('mantles onto a waist-high planter', async () => {
    const sim = await makeSim();
    const box = sim.map.boxes.find((b) => b.kind === 'cover' && b.half.y === 0.5 && b.half.x === 0.9)!;
    const top = box.center.y + box.half.y;
    // Stand 2 m south of the planter, facing north (-Z).
    const c = sim.addCharacter({ x: box.center.x, y: top - 1 + FEET_OFFSET + 0.05, z: box.center.z + box.half.z + 2 });
    run(sim, 0.4, () => idleInput());
    let best = -Infinity;
    run(sim, 1.5, (_, t) => hold({ forward: 1, jump: t > 0.15 && t < 0.25 }, 0), () => {
      if (Math.abs(c.pos.z - box.center.z) < box.half.z) best = Math.max(best, c.pos.y - FEET_OFFSET);
    });
    expect(best).toBeGreaterThan(top - 0.1);
  });

  it('launches high off a street jump pad', async () => {
    const sim = await makeSim();
    const pad = sim.map.jumpPads.find((p) => p.center.y === 0)!;
    const c = sim.addCharacter({ x: pad.center.x, y: FEET_OFFSET + 0.3, z: pad.center.z });
    let top = 0;
    run(sim, 3, () => idleInput(), () => { top = Math.max(top, c.pos.y); });
    expect(top).toBeGreaterThan(25);
  });

  it('grapples to a wall and is pulled towards it, then lets go', async () => {
    const sim = await makeSim();
    const b = sim.map.buildings.find((b) => b.col === 4 && b.row === 4)!; // the spire
    // On the street, 12 m south of the spire's south face, aiming north and up.
    const c = sim.addCharacter({ x: b.cx, y: FEET_OFFSET + 0.05, z: b.cz + b.hz + 12 });
    run(sim, 0.3, () => idleInput());
    const start = { ...c.pos };
    run(sim, 0.1, (_, t) => hold({ grapple: t < 0.05, pitch: 0.9 }, 0));
    expect(c.mode).toBe('grapple');
    const anchor = c.grappleAnchor!;
    const d0 = Math.hypot(anchor.x - start.x, anchor.y - start.y, anchor.z - start.z);
    run(sim, 0.6, () => hold({ pitch: 0.9 }, 0));
    const d1 = Math.hypot(anchor.x - c.pos.x, anchor.y - c.pos.y, anchor.z - c.pos.z);
    expect(d1).toBeLessThan(d0 * 0.6);
    expect(c.pos.y).toBeGreaterThan(start.y + 5);
    run(sim, 4, () => idleInput());
    expect(c.mode).not.toBe('grapple');
    expect(sim.isClipping(c)).toBe(false);
  });

  it('will not grapple while locked (the Data Core carrier)', async () => {
    const sim = await makeSim();
    const b = sim.map.buildings.find((b) => b.col === 4 && b.row === 4)!;
    const c = sim.addCharacter({ x: b.cx, y: FEET_OFFSET + 0.05, z: b.cz + b.hz + 12 });
    c.grappleLocked = true;
    run(sim, 0.3, (_, t) => hold({ grapple: t > 0.1 && t < 0.15, pitch: 0.9 }, 0));
    expect(c.mode).not.toBe('grapple');
  });
});
