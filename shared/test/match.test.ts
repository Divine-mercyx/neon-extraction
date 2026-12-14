import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it } from 'vitest';

import { generateMap, idleInput, Match, packInput, Predictor, rng, Sim, SIM_DT, unpackEntities, type InputState } from '../src';

beforeAll(async () => { await RAPIER.init(); });

describe('match: squads, staging and bot backfill', () => {
  it('seats players squad by squad and fills the rest with bots when staging ends', () => {
    const m = new Match(RAPIER, { stagingSeconds: 10 });
    const a = m.join({ name: 'A' })!;
    const b = m.join({ name: 'B' })!;
    expect(m.slots[a]!.squad).toBe(m.slots[b]!.squad); // strangers are grouped, so humans play together
    const c = m.join({ squad: 'delta', classId: 'ghost' })!;
    expect(m.slots[c]!.squad).toBe('delta');
    expect(m.slots[c]!.char!.classId).toBe('ghost');
    expect(m.roster().phase).toBe('staging');
    expect(m.sim.characters).toHaveLength(3); // nobody else exists yet
    for (let t = 0; t < 10 * 30; t++) m.update();
    const r = m.roster();
    expect(r.phase).toBe('live');
    expect(r.slots.filter((s) => s.bot)).toHaveLength(9);
    expect(m.sim.characters).toHaveLength(12);
    const squads = new Map<string, number>();
    for (const s of r.slots) squads.set(s.squad, (squads.get(s.squad) ?? 0) + 1);
    expect([...squads.values()]).toEqual([3, 3, 3, 3]);
  });

  it('a player joining a live match takes over a bot, and a bot takes over when they leave', () => {
    const m = new Match(RAPIER, { stagingSeconds: 0 });
    expect(m.roster().slots.every((s) => s.bot)).toBe(true);
    for (let t = 0; t < 60; t++) m.update();
    const slot = m.join({ name: 'late' })!;
    const char = m.slots[slot]!.char!;
    expect(m.slots[slot]!.bot).toBeNull();
    expect(m.sim.characters).toHaveLength(12);
    m.leave(slot);
    expect(m.slots[slot]!.bot).not.toBeNull();
    expect(m.slots[slot]!.char).toBe(char); // same operative, same place
  });

  it('refuses a 13th player', () => {
    const m = new Match(RAPIER, { stagingSeconds: 10 });
    for (let i = 0; i < 12; i++) expect(m.join()).not.toBeNull();
    expect(m.join()).toBeNull();
    m.update();
    expect(m.phase).toBe('live'); // full lobby starts at once
  });

  it('a player leaving during staging frees the slot', () => {
    const m = new Match(RAPIER, { stagingSeconds: 10 });
    const a = m.join()!;
    m.leave(a);
    expect(m.sim.characters).toHaveLength(0);
    expect(m.slots[a]!.char).toBeNull();
  });
});

describe('match: inputs', () => {
  it('ignores malformed input and repeats, and acks what it applied', () => {
    const m = new Match(RAPIER, { stagingSeconds: 10 });
    const s = m.join()!;
    const fwd = packInput({ ...idleInput(), forward: 1 });
    m.input(s, 0, [fwd, fwd, [1, 2, 'x', 0, 0], fwd]); // the bad one stops the batch
    m.input(s, 0, [fwd, fwd]); // repeats
    m.input(s, 'nope', [fwd]);
    m.input(s, 2, [[NaN, 0, 0, 0, 0]]);
    m.update();
    expect(m.snapshot(s).a).toBe(1);
  });

  it('caps a client at the simulation rate (no speed hacks)', () => {
    const m = new Match(RAPIER, { stagingSeconds: 10 });
    const s = m.join()!;
    const fwd = packInput({ ...idleInput(m.map.spawns[0]!.yaw), forward: 1, sprint: true });
    let seq = 0;
    for (let t = 0; t < 60; t++) { // two seconds, sending 6 inputs per tick (3x too many)
      m.input(s, seq, Array.from({ length: 6 }, () => fwd));
      seq += 6;
      m.update();
    }
    // 2 s at 60 Hz plus the 0.5 s bank: never more than 150 simulated, and the excess is dropped.
    expect(m.slots[s]!.applied).toBeLessThanOrEqual(150);
    expect(m.slots[s]!.dropped).toBeGreaterThan(150);
  });

  it('a client that floods after a stall loses its oldest inputs, not the rest of the match', () => {
    const m = new Match(RAPIER, { stagingSeconds: 10 });
    const s = m.join()!;
    const fwd = packInput({ ...idleInput(), forward: 1 });
    m.input(s, 0, Array.from({ length: 200 }, () => fwd));
    for (let t = 0; t < 40; t++) m.update();
    m.input(s, 200, [fwd, fwd]);
    for (let t = 0; t < 5; t++) m.update();
    expect(m.snapshot(s).a).toBe(201);
    expect(m.slots[s]!.dropped).toBe(155);
  });

  it('snapshots pack every character and the player state', () => {
    const m = new Match(RAPIER, { stagingSeconds: 0 });
    const s = m.join()!;
    m.update();
    const snap = m.snapshot(s);
    expect(snap.me).not.toBeNull();
    const ents = unpackEntities(snap.e);
    expect(ents).toHaveLength(12);
    const mine = ents.find((e) => e.id === m.slots[s]!.char!.id)!;
    expect(Math.abs(mine.pos.x - snap.me!.pos.x)).toBeLessThan(0.006);
  });
});

/** A fake network: messages arrive after a base latency plus random jitter, in order (like a WebSocket). */
class Pipe<T> {
  private q: { at: number; msg: T }[] = [];
  private last = 0;
  constructor(private latency: number, private jitter: number, private r = rng(7)) {}
  send(now: number, msg: T) {
    const at = Math.max(this.last, now + this.latency + this.r.range(0, this.jitter)); // ordered
    this.last = at;
    this.q.push({ at, msg });
  }
  receive(now: number): T[] {
    const out: T[] = [];
    while (this.q.length && this.q[0]!.at <= now) out.push(this.q.shift()!.msg);
    return out;
  }
}

describe('netcode: prediction and reconciliation', () => {
  for (const [latency, jitter] of [[0.03, 0.01], [0.12, 0.06], [0.25, 0.1]] as const) {
    it(`predicts exactly with ${latency * 1000} ms latency and ${jitter * 1000} ms jitter`, () => {
      const m = new Match(RAPIER, { stagingSeconds: 0, seed: 42 });
      const slot = m.join()!;
      const welcome = m.welcome(slot);
      // The client builds its own world from the seed, like the browser does.
      const sim = new Sim(RAPIER, generateMap(welcome.seed));
      const me = sim.addCharacter({ x: 0, y: 0, z: 0 }, welcome.classId, welcome.charId);
      sim.setState(me, m.snapshot(slot).me!);
      const pred = new Predictor(sim, me);
      const up = new Pipe<{ s: number; i: ReturnType<typeof packInput>[] }>(latency / 2, jitter / 2);
      const down = new Pipe<ReturnType<Match['snapshot']>>(latency / 2, jitter / 2);
      const r = rng(99);
      let input: InputState = idleInput(m.map.spawns[0]!.yaw);
      const steps = 60 * 40;
      for (let k = 0; k < steps + 60; k++) {
        const now = k * SIM_DT;
        if (k < steps) {
          if (k % 20 === 0) {
            input = { ...idleInput(), forward: r.pick([1, 1, 0, -1]), right: r.pick([0, 0, 1, -1]), yaw: input.yaw + r.range(-1, 1), pitch: r.range(-0.4, 0.9), sprint: r.chance(0.6), jump: r.chance(0.3), slide: r.chance(0.25), grapple: r.chance(0.25) };
          } else input = { ...input, jump: input.jump && r.chance(0.7), grapple: input.grapple && r.chance(0.8) };
          const seq = pred.step(input);
          up.send(now, { s: seq, i: [packInput(input)] });
        }
        for (const b of up.receive(now)) m.input(slot, b.s, b.i);
        if (k % 2 === 1) { m.update(); down.send(now, m.snapshot(slot)); }
        for (const snap of down.receive(now)) pred.reconcile(snap.a, snap.me!);
      }
      expect(pred.reconciles).toBeGreaterThan(1000);
      expect(pred.lastAck).toBe(steps - 1);
      expect(pred.corrections).toBe(0);
      const server = m.slots[slot]!.char!.pos;
      expect(me.pos).toEqual(server);
    });
  }

  it('a real mismatch is corrected and smoothed, not ignored', () => {
    const m = new Match(RAPIER, { stagingSeconds: 0 });
    const slot = m.join()!;
    const w = m.welcome(slot);
    const sim = new Sim(RAPIER, generateMap(w.seed));
    const me = sim.addCharacter({ x: 0, y: 0, z: 0 }, w.classId, w.charId);
    sim.setState(me, m.snapshot(slot).me!);
    const pred = new Predictor(sim, me);
    const fwd = { ...idleInput(m.map.spawns[0]!.yaw), forward: 1 };
    for (let k = 0; k < 10; k++) { pred.step(fwd); m.input(slot, k, [packInput(idleInput())]); } // the server gets different inputs
    for (let k = 0; k < 6; k++) m.update();
    pred.reconcile(m.snapshot(slot).a, m.snapshot(slot).me!);
    expect(pred.corrections).toBe(1);
    expect(Math.hypot(pred.offset.x, pred.offset.z)).toBeGreaterThan(0.1);
    pred.decay(0.5);
    expect(Math.hypot(pred.offset.x, pred.offset.z)).toBeLessThan(0.01);
  });
});
