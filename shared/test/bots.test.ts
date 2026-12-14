import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it } from 'vitest';

import { Bot, FEET_OFFSET, generateMap, Match, NavGraph, rng, Sim } from '../src';

beforeAll(async () => { await RAPIER.init(); });

/**
 * Milestone 2 bot verification. Bots press the same buttons as players, so these runs also exercise the shared
 * movement code on routes nobody scripted.
 */
describe('navigation graph', () => {
  it('every walkway, grapple and climb link on the map can actually be taken', () => {
    const map = generateMap(1337);
    const sim = new Sim(RAPIER, map);
    const nav = new NavGraph(map);
    const failures: string[] = [];
    const counts: Record<string, number> = {};
    for (const e of nav.edges.flat()) {
      if (e.kind === 'drop') continue;
      counts[e.kind] = (counts[e.kind] ?? 0) + 1;
      // Start a couple of metres off the link's start point, on a clear spot (not inside roof dressing).
      const near = [[1.5, 1.5], [-1.5, 1.5], [1.5, -1.5], [-1.5, -1.5], [0, 2], [2, 0], [0, 0]].map(([dx, dz]) => ({ x: e.start.x + dx!, y: e.start.y, z: e.start.z + dz! }));
      const at = near.find((p) => nav.isFree(p, 0.5)) ?? e.start;
      const c = sim.addCharacter({ x: at.x, y: at.y + FEET_OFFSET + 0.05, z: at.z });
      const bot = new Bot(c, sim, nav, rng(1));
      bot.forceEdge(e);
      let ok = false;
      for (let t = 0; t < 60 * 20 && !ok; t++) {
        sim.stepCharacter(c, bot.think({ objective: e.to, leader: null, mates: [] }), 1 / 60);
        ok = nav.nodeAt(c.pos) === e.to && c.grounded;
        if (sim.isClipping(c)) failures.push(`${e.kind} ${e.from}>${e.to} clipped`);
      }
      if (!ok) failures.push(`${e.kind} ${e.from}>${e.to}`);
      sim.removeCharacter(c);
    }
    expect(counts.walk).toBeGreaterThan(100);
    expect(counts.grapple).toBeGreaterThan(100);
    expect(counts.climb).toBeGreaterThan(200);
    expect(failures).toEqual([]);
  }, 120_000);

  it('plans across the map from every spawn to the centre without the street', () => {
    const map = generateMap(1337);
    const nav = new NavGraph(map);
    const centre = map.buildings.findIndex((b) => b.col === 4 && b.row === 4);
    for (const s of map.spawns) {
      const from = nav.nodeAt(s.points[0]!);
      const path = nav.path(from, centre)!;
      expect(path.length).toBeGreaterThan(0);
      expect(path.every((e) => e.kind !== 'drop' && e.kind !== 'climb')).toBe(true);
    }
    expect(nav.path(nav.street, centre)![0]!.kind).toBe('climb');
  });
});

describe('recovery', () => {
  it('a bot that falls to the street climbs back onto the roofs from anywhere', () => {
    const map = generateMap(1337);
    const sim = new Sim(RAPIER, map);
    const nav = new NavGraph(map);
    const centre = map.buildings.findIndex((b) => b.col === 4 && b.row === 4);
    const r = rng(7);
    const failures: string[] = [];
    let tried = 0;
    while (tried < 24) {
      const p = { x: r.range(-180, 180), y: 0, z: r.range(-180, 180) };
      const inside = map.buildings.some((b) => Math.abs(p.x - b.cx) < b.hx + 1.5 && Math.abs(p.z - b.cz) < b.hz + 1.5);
      if (inside || nav.nodeAt({ ...p, y: 1 }) !== nav.street || !nav.isFree(p, 1)) continue;
      tried++;
      const c = sim.addCharacter({ x: p.x, y: FEET_OFFSET + 0.05, z: p.z });
      const bot = new Bot(c, sim, nav, rng(tried));
      let t = 0;
      for (; t < 60 * 30; t++) {
        sim.stepCharacter(c, bot.think({ objective: centre, leader: null, mates: [] }), 1 / 60);
        const n = nav.nodeAt(c.pos);
        if (n >= 0 && n !== nav.street && c.grounded) break;
      }
      if (t === 60 * 30) failures.push(`from ${p.x.toFixed(0)},${p.z.toFixed(0)}: ${JSON.stringify(bot.debug())} at ${c.pos.x.toFixed(1)},${c.pos.y.toFixed(1)},${c.pos.z.toFixed(1)}`);
      sim.removeCharacter(c);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});

describe('12-bot matches', () => {
  for (const seed of [1337, 42, 9001]) {
    it(`seed ${seed}: two minutes of four bot squads`, () => {
      const m = new Match(RAPIER, { seed, stagingSeconds: 0 });
      let clips = 0;
      for (let t = 0; t < 30 * 120; t++) {
        m.update();
        if (t % 15 === 0) for (const s of m.slots) if (m.sim.isClipping(s.char!)) clips++;
      }
      const bots = m.slots.map((s) => ({ s, st: s.bot!.stats }));
      const followers = bots.filter((b) => b.st.followerTicks > 0);
      const cohesion = followers.reduce((a, b) => a + b.st.cohesiveTicks, 0) / followers.reduce((a, b) => a + b.st.followerTicks, 0);
      const street = bots.reduce((a, b) => a + b.st.streetTicks, 0) / bots.reduce((a, b) => a + b.st.ticks, 0);
      console.log(`seed ${seed}: cohesion ${(cohesion * 100).toFixed(1)}%, street ${(street * 100).toFixed(1)}%, roofs visited ${bots.map((b) => b.st.visited.size).join(',')}, edge failures ${bots.reduce((a, b) => a + b.st.edgeFailures, 0)}, kills ${m.slots.reduce((a, s) => a + s.fighter!.stats.kills, 0)}, vault ${m.event!.stage} ${(m.event!.decrypt * 100).toFixed(0)}%`);
      expect(clips).toBe(0);
      expect(m.slots.every((s) => s.char!.respawns === 0)).toBe(true);
      expect(followers.length).toBeGreaterThanOrEqual(8); // (more when a carrier takes over the lead)
      expect(cohesion).toBeGreaterThan(0.85); // GDD: bots stick within 20 m of squadmates
      expect(street).toBeLessThan(0.03);
      for (const b of bots) expect(b.st.visited.size).toBeGreaterThanOrEqual(3); // everyone left the spawn roof
      // Every squad ends up at or next to its objective's neighbourhood: the middle 5 x 5 block.
      for (const s of m.slots) {
        const n = m.nav.nodeAt(s.char!.pos);
        const b = m.map.buildings[n];
        // (An operative who was eliminated redeploys further out and may still be on the way back.)
        if (b && s.fighter!.alive && s.fighter!.stats.deaths === 0) expect(Math.max(Math.abs(b.col - 4), Math.abs(b.row - 4))).toBeLessThanOrEqual(3);
      }
    }, 120_000);
  }

  it('bots follow a human squad leader', () => {
    const m = new Match(RAPIER, { seed: 1337, stagingSeconds: 0 });
    const slot = m.join({ squad: 'alpha' })!;
    const me = m.slots[slot]!.char!;
    // Drive the human towards the centre along the spawn's walkway line, then stop.
    const yaw = m.map.spawns.find((s) => s.squad === 'alpha')!.yaw;
    let seq = 0;
    for (let t = 0; t < 30 * 30; t++) {
      const forward = t < 30 * 6 ? 1 : 0;
      m.input(slot, seq, [[forward, 0, yaw, 0, 0, 0, 0], [forward, 0, yaw, 0, 0, 0, 0]]);
      seq += 2;
      m.update();
    }
    const mates = m.slots.filter((s) => s.squad === 'alpha' && s.index !== slot);
    for (const s of mates) expect(Math.hypot(s.char!.pos.x - me.pos.x, s.char!.pos.z - me.pos.z)).toBeLessThan(20);
  }, 60_000);
});
