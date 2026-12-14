import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it } from 'vitest';

import { Combat, EVENT, FEET_OFFSET, generateMap, idleInput, Match, NavGraph, rng, Sim, VaultEvent, type Fighter, type InputState, type SquadId, type Vec3 } from '../src';

beforeAll(async () => { await RAPIER.init(); });

/** A vault event with two lone operatives and no machines, driven at 30 Hz. */
function scene(seed = 1337) {
  const map = generateMap(seed);
  const sim = new Sim(RAPIER, map);
  const nav = new NavGraph(map);
  const combat = new Combat(sim, rng(1), 30);
  const ev = new VaultEvent(map, nav, combat, rng(seed));
  const mk = (squad: SquadId) => {
    const c = sim.addCharacter(map.spawns[0]!.points[0]!, 'enforcer');
    return combat.add(c, squad);
  };
  const a = mk('alpha');
  const b = mk('bravo');
  const put = (f: Fighter, p: Vec3) => sim.setState(f.char, { ...sim.getState(f.char), pos: { x: p.x, y: p.y + FEET_OFFSET, z: p.z }, vel: { x: 0, y: 0, z: 0 } });
  const held = new Map<number, InputState>();
  const press = (f: Fighter, over: Partial<InputState>) => held.set(f.char.id, { ...idleInput(), ...over });
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 30); i++) {
      combat.update(1 / 60);
      combat.update(1 / 60);
      ev.update(1 / 30, held);
      if (ev.time >= EVENT.crashAt && ev.machines.length) ev.machines = []; // no guards in these tests
    }
  };
  return { map, sim, combat, ev, a, b, put, press, run };
}

describe('vault event', () => {
  it('crashes at 0:30, decrypts in 25 s of holding Interact, and a takeover resets the progress', () => {
    const { ev, a, b, put, press, run } = scene();
    put(a, ev.vaultPos);
    put(b, ev.vaultPos);
    run(29.9);
    expect(ev.stage).toBe('incoming');
    run(0.2);
    expect(ev.stage).toBe('locked');
    press(a, { interact: true });
    run(10);
    expect(ev.decrypt).toBeCloseTo(10 / EVENT.decryptSeconds, 1);
    // Both squads at once: contested, no progress.
    press(b, { interact: true });
    run(3);
    expect(ev.contested).toBe(true);
    expect(ev.decrypt).toBeCloseTo(10 / EVENT.decryptSeconds, 1);
    // Bravo takes over: progress starts again from zero.
    press(a, {});
    run(1);
    expect(ev.decryptSquad).toBe('bravo');
    expect(ev.decrypt).toBeLessThan(0.1);
    run(EVENT.decryptSeconds - 0.8); // opens with ~0.2 s to spare, before Interact (still held) takes the core
    expect(ev.stage).toBe('open');
    expect(ev.openSquad).toBe('bravo');
    expect(ev.scores.bravo).toBe(EVENT.scoreDecrypt);
  });

  it('the carrier can not grapple, drops the core on elimination, and extraction takes 15 s in a zone', () => {
    const { ev, combat, a, b, put, press, run } = scene();
    put(a, ev.vaultPos);
    run(EVENT.crashAt + 0.1);
    press(a, { interact: true });
    run(EVENT.decryptSeconds + 0.2);
    expect(ev.stage).toBe('open');
    run(0.4); // the overclock window passes, then the held Interact takes the core
    expect(ev.stage).toBe('open');
    run(0.5);
    expect(ev.stage).toBe('carried');
    expect(ev.carrier).toBe(a);
    expect(a.char.grappleLocked).toBe(true);
    expect(ev.zones).toHaveLength(2);
    // Eliminated: the core drops where the carrier fell, and anyone can pick it up.
    press(a, {});
    combat.kill(a, b, 'kestrel', false);
    expect(ev.stage).toBe('dropped');
    expect(a.char.grappleLocked).toBe(false);
    put(b, ev.corePos);
    press(b, { interact: true });
    run(0.1);
    expect(ev.carrier).toBe(b);
    // The zones only open at 6:30: until then standing in one does nothing.
    put(b, ev.zones[0]!.pos);
    run(20);
    expect(ev.zonesOpen).toBe(false);
    expect(ev.extractLeft).toBe(EVENT.extractSeconds);
    run(EVENT.extractOpensAt - ev.time + 0.1);
    expect(ev.zonesOpen).toBe(true);
    expect(ev.carrier).toBe(b); // the grid never reaches the inner-ring roofs
    // In a zone for 10 s, out, then back: the countdown restarts.
    put(b, ev.zones[0]!.pos);
    run(10);
    expect(ev.extractLeft).toBeLessThan(6);
    put(b, ev.vaultPos);
    run(0.1);
    expect(ev.extractLeft).toBe(EVENT.extractSeconds);
    put(b, ev.zones[1]!.pos);
    run(EVENT.extractSeconds + 0.1);
    expect(ev.stage).toBe('extracted');
    expect(ev.winner).toBe('bravo');
    expect(ev.scores.bravo).toBe(EVENT.payout + EVENT.scoreKill);
  });

  it('an Overclock Surge adds 45 s, reveals the squad and doubles the payout', () => {
    const { ev, combat, a, put, press, run } = scene();
    put(a, ev.vaultPos);
    run(EVENT.crashAt + 0.1);
    press(a, { interact: true });
    run(EVENT.decryptSeconds + 0.2);
    press(a, { overclock: true });
    run(0.1);
    expect(ev.stage).toBe('surge');
    press(a, {});
    run(1);
    expect(a.revealedUntil).toBeGreaterThan(combat.time);
    run(EVENT.overclockSeconds);
    expect(ev.stage).toBe('open');
    press(a, { interact: true });
    run(0.1);
    put(a, ev.zones[0]!.pos);
    run(EVENT.extractOpensAt - ev.time + EVENT.extractSeconds + 0.2);
    expect(ev.winner).toBe('alpha');
    expect(ev.scores.alpha).toBe(EVENT.scoreDecrypt + 2 * EVENT.payout);
  });

  it('the containment grid closes from 5:30 to 7:30 and burns 25 HP/s outside; the match ends at 8:00', () => {
    const { ev, a, b, put, run } = scene();
    put(a, ev.vaultPos);
    put(b, { x: 175, y: 0, z: 0 }); // the street near the edge
    run(EVENT.gridStart - 1);
    expect(b.hp).toBe(150);
    expect(ev.gridHalf()).toBe(EVENT.gridFrom);
    run(60);
    expect(ev.gridHalf()).toBeLessThan(EVENT.gridFrom);
    expect(b.alive).toBe(false); // 175 m out: the grid passed it at ~6:05
    expect(a.alive).toBe(true);
    run(EVENT.matchSeconds - ev.time + 0.1);
    expect(ev.gridHalf()).toBe(EVENT.gridTo);
    expect(ev.stage).toBe('timeout');
    expect(ev.winner).toBe(null);
  });

  it('turrets defend the vault and a Netrunner pulse turns them', () => {
    const map = generateMap(1337);
    const sim = new Sim(RAPIER, map);
    const combat = new Combat(sim, rng(1), 30);
    const ev = new VaultEvent(map, new NavGraph(map), combat, rng(1337));
    const c = sim.addCharacter(map.spawns[0]!.points[0]!, 'netrunner');
    const f = combat.add(c, 'alpha');
    sim.setState(c, { ...sim.getState(c), pos: { x: ev.vaultPos.x, y: ev.vaultPos.y + FEET_OFFSET, z: ev.vaultPos.z } });
    for (let i = 0; i < (EVENT.crashAt + 6) * 30; i++) { combat.update(1 / 60); combat.update(1 / 60); ev.update(1 / 30, new Map()); }
    expect(ev.machines.filter((m) => m.kind === 'turret')).toHaveLength(3);
    expect(ev.machines.some((m) => m.kind === 'mech')).toBe(true);
    expect(f.hp + f.armor).toBeLessThan(135); // something shot at us
    // Pulse: turrets and drones within 25 m join alpha for 12 s.
    combat.revive(f);
    combat.step(f, { ...idleInput(), ability: true }, 1 / 60, 0);
    const turned = ev.machines.filter((m) => m.team === 'alpha');
    expect(turned.length).toBeGreaterThan(0);
    expect(turned.every((m) => m.kind !== 'mech')).toBe(true);
  });
});

describe('bot-vs-bot matches', () => {
  // GDD verification: "Run simulated bot-vs-bot matches to validate match pacing, event timers, and extraction
  // win/loss triggers." Four bot squads play whole matches; every timer and outcome is checked.
  for (const seed of [1337, 42, 9001]) {
    it(`seed ${seed}: a whole match`, () => {
      const m = new Match(RAPIER, { seed, stagingSeconds: 0, resultsSeconds: 3 });
      const log: { t: number; what: string }[] = [];
      let last = '';
      let crashAt = -1;
      let clips = 0;
      let gridDeaths = 0;
      const causes: Record<string, number> = {};
      for (let t = 0; t < 30 * (EVENT.matchSeconds + 5) && m.phase !== 'results'; t++) {
        m.update();
        const ev = m.event!;
        const key = `${ev.stage}${ev.zonesOpen ? '+zones' : ''}`;
        if (key !== last) { log.push({ t: ev.time, what: key }); last = key; }
        if (ev.stage === 'locked' && crashAt < 0) crashAt = ev.time;
        for (const x of (m as unknown as { tickFx: { k: string; w?: string }[] }).tickFx) if (x.k === 'kill') causes[x.w!] = (causes[x.w!] ?? 0) + 1;
        if (t % 30 === 0) for (const s of m.slots) if (m.sim.isClipping(s.char!)) clips++;
      }
      const ev = m.event!;
      const fighters = m.slots.map((s) => s.fighter!);
      const kills = fighters.reduce((a, f) => a + f.stats.kills, 0);
      const deaths = fighters.reduce((a, f) => a + f.stats.deaths, 0);
      const shots = fighters.reduce((a, f) => a + f.stats.shots, 0);
      const hits = fighters.reduce((a, f) => a + f.stats.hits, 0);
      gridDeaths = deaths - kills;
      console.log(`seed ${seed}: ${log.map((l) => `${fmt(l.t)} ${l.what}`).join(' → ')}; winner ${ev.winner ?? 'none'}; kills ${kills}, deaths ${deaths}, accuracy ${(100 * hits / Math.max(1, shots)).toFixed(0)}%, machines down ${ev.machines.filter((x) => !x.alive).length}/${ev.machines.length}; scores ${JSON.stringify(ev.scores)}; causes ${JSON.stringify(causes)}`);

      expect(m.phase).toBe('results');
      expect(clips).toBe(0);
      expect(crashAt).toBeGreaterThanOrEqual(EVENT.crashAt);
      expect(crashAt).toBeLessThan(EVENT.crashAt + 0.1);
      expect(ev.time).toBeLessThanOrEqual(EVENT.matchSeconds + 0.05);
      // An outcome: an extraction with a winner, or the 9:00 limit with none.
      if (ev.stage === 'extracted') {
        expect(ev.winner).not.toBeNull();
        expect(ev.zonesOpen).toBe(true);
      } else {
        expect(ev.stage).toBe('timeout');
        expect(ev.winner).toBeNull();
        expect(ev.time).toBeGreaterThanOrEqual(EVENT.matchSeconds - 0.05);
      }
      // Pacing: the squads fight (GDD: high-intensity), the vault gets opened, and the zones open by 6:30 at the latest.
      expect(kills).toBeGreaterThan(10);
      expect(log.some((l) => l.what.startsWith('open') || l.what.startsWith('surge') || l.what.startsWith('carried'))).toBe(true);
      const zonesAt = log.find((l) => l.what.endsWith('+zones'))?.t ?? Infinity;
      expect(zonesAt).toBeLessThanOrEqual(EVENT.extractOpensAt + 0.05);
      expect(gridDeaths).toBeGreaterThanOrEqual(0);
      // The results screen hands over to a fresh match.
      for (let t = 0; t < 30 * 4; t++) m.update();
      expect(m.phase).toBe('live');
      expect(m.event!.stage).toBe('incoming');
      expect(m.slots.every((s) => s.fighter!.alive)).toBe(true);
    }, 300_000);
  }
});

const fmt = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
