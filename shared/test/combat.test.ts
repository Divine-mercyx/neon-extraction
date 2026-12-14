import { beforeAll, describe, expect, it } from 'vitest';

import {
  ABILITIES, Combat, FEET_OFFSET, REDEPLOY_SECONDS, WEAPONS, falloff, idleInput, muzzleOf, rng,
  type Character, type ClassId, type Fighter, type InputState, type Sim, type SquadId,
} from '../src';
import { makeSim } from './helpers';

const DT = 1 / 60;
/** High above the city: nothing to hit but each other. */
const SKY = 150;

let sim: Sim;
beforeAll(async () => { sim = await makeSim(1337); });

function place(c: Character, x: number, y: number, z: number) {
  sim.setState(c, { ...sim.getState(c), pos: { x, y: y + FEET_OFFSET, z }, vel: { x: 0, y: 0, z: 0 }, mode: 'ground', grounded: true });
}

function setup(cls: [ClassId, ClassId] = ['enforcer', 'enforcer'], squads: [SquadId, SquadId] = ['alpha', 'bravo'], gap = 20) {
  for (const c of [...sim.characters]) sim.removeCharacter(c);
  const combat = new Combat(sim, rng(7), 30);
  const a = sim.addCharacter({ x: 0, y: SKY, z: 0 }, cls[0]);
  const b = sim.addCharacter({ x: 0, y: SKY, z: -gap }, cls[1]);
  place(a, 0, SKY, 0);
  place(b, 0, SKY, -gap);
  const shooter = combat.add(a, squads[0]);
  const victim = combat.add(b, squads[1]);
  return { combat, shooter, victim, a, b };
}

/** Yaw and pitch from a shooter's eye to a point. */
function aimAt(f: Fighter, p: { x: number; y: number; z: number }) {
  // Rounds leave from the shoulder, which moves with the yaw: a few fixed-point passes converge.
  let yaw = 0, pitch = 0;
  for (let k = 0; k < 4; k++) {
    const m = muzzleOf(f.char, yaw);
    const dx = p.x - m.x, dy = p.y - m.y, dz = p.z - m.z;
    yaw = Math.atan2(-dx, -dz);
    pitch = Math.atan2(dy, Math.hypot(dx, dz));
  }
  return { yaw, pitch };
}
const feetY = (f: Fighter) => f.char.pos.y - FEET_OFFSET;
const chest = (f: Fighter) => ({ x: f.char.pos.x, y: feetY(f) + 1.0, z: f.char.pos.z });
const head = (f: Fighter) => ({ x: f.char.pos.x, y: feetY(f) + 1.6, z: f.char.pos.z });

function input(over: Partial<InputState>): InputState { return { ...idleInput(), ...over }; }

/** Run both fighters' combat steps and the world update for a number of 60 Hz steps. */
function run(combat: Combat, steps: number, inputs: Map<Fighter, InputState>, tick = 0) {
  for (let i = 0; i < steps; i++) {
    for (const f of combat.fighters.values()) combat.step(f, inputs.get(f) ?? idleInput(), DT, tick);
    combat.update(DT);
  }
}

describe('combat', () => {
  it('falloff is flat, then linear, then floored', () => {
    const w = WEAPONS.kestrel;
    expect(falloff(w, 10)).toBe(1);
    expect(falloff(w, w.falloffEnd + 50)).toBe(w.falloffMin);
    expect(falloff(w, (w.falloffStart + w.falloffEnd) / 2)).toBeCloseTo((1 + w.falloffMin) / 2, 5);
  });

  it('a body shot spends armour first, minus what penetrates', () => {
    const { combat, shooter, victim } = setup();
    combat.record(0);
    combat.step(shooter, input({ ...aimAt(shooter, chest(victim)), fire: true }), DT, 0);
    const w = WEAPONS.kestrel;
    const absorbed = w.damage * (1 - w.penetration);
    expect(victim.armor).toBeCloseTo(50 - absorbed, 4);
    expect(victim.hp).toBeCloseTo(150 - (w.damage - absorbed), 4);
    expect(shooter.ammo[0]).toBe(w.mag - 1);
    expect(combat.fx.some((x) => x.k === 'shot' && x.hit === 'body')).toBe(true);
  });

  it('a head shot does more than a body shot', () => {
    const { combat, shooter, victim } = setup(['enforcer', 'netrunner']);
    combat.record(0);
    combat.step(shooter, input({ ...aimAt(shooter, head(victim)), fire: true }), DT, 0);
    const lost = 110 + 25 - victim.hp - victim.armor;
    expect(combat.fx.some((x) => x.k === 'shot' && x.hit === 'head')).toBe(true);
    expect(lost).toBeGreaterThan(WEAPONS.kestrel.damage);
  });

  it('holding the trigger fires at the rate of fire and reloads an empty magazine', () => {
    const { combat, shooter, victim } = setup(['enforcer', 'enforcer'], ['alpha', 'bravo'], 30);
    victim.hp = victim.armor = 1e9; // a training dummy
    combat.record(0);
    const w = WEAPONS.kestrel;
    const aim = aimAt(shooter, chest(victim));
    run(combat, 60, new Map([[shooter, input({ ...aim, fire: true })]]));
    expect(shooter.stats.shots).toBeGreaterThanOrEqual(Math.floor(w.rpm / 60) - 1);
    expect(shooter.stats.shots).toBeLessThanOrEqual(Math.ceil(w.rpm / 60) + 1);
    run(combat, 60 * 5, new Map([[shooter, input({ ...aim, fire: true })]]));
    // The magazine ran dry, a reload started by itself, and the reserve paid for it.
    expect(shooter.reserve[0]).toBeLessThan(w.reserve);
    expect(shooter.ammo[0] + shooter.reserve[0] + shooter.stats.shots).toBe(w.mag + w.reserve);
  });

  it('friendly fire is off', () => {
    const { combat, shooter, victim } = setup(['enforcer', 'enforcer'], ['alpha', 'alpha']);
    combat.record(0);
    combat.step(shooter, input({ ...aimAt(shooter, chest(victim)), fire: true }), DT, 0);
    expect(victim.hp).toBe(150);
    expect(victim.armor).toBe(50);
  });

  it('rewinds the target to the tick the shooter saw, but no further than the cap', () => {
    const { combat, shooter, victim, b } = setup(['enforcer', 'netrunner']);
    const was = chest(victim);
    // Ticks 0..4 the target stands at A, then it steps 2 m sideways.
    for (let t = 0; t <= 4; t++) combat.record(t);
    place(b, 2, SKY, -20);
    for (let t = 5; t <= 8; t++) combat.record(t);
    const aim = aimAt(shooter, was);

    combat.step(shooter, input({ ...aim, fire: true }), DT, 3); // saw tick 3: the target was still at A
    expect(victim.hp).toBeLessThan(110 + 25);
    const hp = victim.hp;

    shooter.fireCooldown = 0;
    combat.step(shooter, input({ ...aim, fire: false }), DT, 8);
    combat.step(shooter, input({ ...aim, fire: true }), DT, 8); // saw tick 8: A is empty
    expect(victim.hp).toBe(hp);

    // A view older than MAX_REWIND (0.25 s = 7.5 ticks at 30 Hz) is clamped: tick 30 history, target at A until 20.
    const s2 = setup(['enforcer', 'netrunner']);
    for (let t = 0; t <= 20; t++) s2.combat.record(t);
    place(s2.b, 2, SKY, -20);
    for (let t = 21; t <= 30; t++) s2.combat.record(t);
    s2.combat.step(s2.shooter, input({ ...aimAt(s2.shooter, was), fire: true }), DT, 10);
    expect(s2.victim.hp).toBe(110);
    expect(s2.victim.armor).toBe(25);
  });

  it('an Aegis shield stops rounds from the front, and the Enforcer can shoot out through it', () => {
    const { combat, shooter, victim } = setup();
    combat.record(0);
    // The victim raises its shield facing the shooter (+z from where it stands).
    combat.step(victim, input({ yaw: Math.PI, ability: true }), DT, 0);
    expect(victim.abilityLeft).toBeGreaterThan(0);
    combat.step(shooter, input({ ...aimAt(shooter, chest(victim)), fire: true }), DT, 0);
    expect(victim.hp).toBe(150);
    expect(victim.armor).toBe(50);
    expect(combat.fx.some((x) => x.k === 'shot' && x.by === shooter.char.id && x.hit === 'shield')).toBe(true);
    // The Enforcer's own rounds pass its shield.
    combat.step(victim, input({ ...aimAt(victim, chest(shooter)), fire: true }), DT, 0);
    expect(shooter.hp + shooter.armor).toBeLessThan(200);
  });

  it('an eliminated operative redeploys with full health after the timer', () => {
    const { combat, shooter, victim } = setup(['enforcer', 'ghost']);
    let deaths = 0;
    combat.onDeath = () => deaths++;
    victim.hp = 1;
    victim.armor = 0;
    combat.record(0);
    combat.step(shooter, input({ ...aimAt(shooter, chest(victim)), fire: true }), DT, 0);
    expect(victim.alive).toBe(false);
    expect(deaths).toBe(1);
    expect(shooter.stats.kills).toBe(1);
    expect(combat.fx.some((x) => x.k === 'kill' && x.victim === victim.char.id)).toBe(true);
    run(combat, Math.round((REDEPLOY_SECONDS - 0.5) * 60), new Map());
    expect(victim.alive).toBe(false);
    run(combat, 60, new Map());
    expect(victim.alive).toBe(true);
    expect(victim.hp).toBe(100);
    expect(victim.ammo[0]).toBe(WEAPONS.rail.mag);
  });

  it('the Rail Lance fires only after its charge, and gives the shooter away', () => {
    const { combat, shooter, victim } = setup(['ghost', 'netrunner'], ['alpha', 'bravo'], 60);
    combat.record(0);
    const aim = aimAt(shooter, chest(victim));
    combat.step(shooter, input({ ...aim, fire: true }), DT, 0);
    expect(shooter.stats.shots).toBe(0);
    run(combat, Math.ceil(WEAPONS.rail.charge! * 60) + 1, new Map([[shooter, input({ ...aim, fire: true })]]));
    expect(shooter.stats.shots).toBe(1);
    expect(victim.hp + victim.armor).toBeLessThan(135 - 60);
    expect(shooter.revealedUntil).toBeGreaterThan(combat.time);
  });

  it('the Ghost cloak hides, and firing breaks it', () => {
    const { combat, shooter, victim } = setup(['ghost', 'enforcer'], ['alpha', 'bravo'], 30);
    victim.hp = victim.armor = 1e9;
    combat.record(0);
    combat.step(shooter, input({ ability: true }), DT, 0);
    expect(combat.visibility(shooter)).toBeCloseTo(0.1);
    const aim = aimAt(shooter, chest(victim));
    run(combat, Math.ceil(WEAPONS.rail.charge! * 60) + 2, new Map([[shooter, input({ ...aim, fire: true })]]));
    expect(combat.visibility(shooter)).toBe(1);
    expect(shooter.abilityCooldown).toBeGreaterThan(ABILITIES.ghost.cooldown - 1);
  });

  it('the Netrunner pulse glitches enemies in range and calls the hack hook', () => {
    const { combat, shooter, victim } = setup(['netrunner', 'enforcer']);
    let breaches = 0;
    combat.onBreach = () => breaches++;
    combat.step(shooter, input({ ability: true }), DT, 0);
    expect(breaches).toBe(1);
    expect(victim.glitchedUntil).toBeGreaterThan(combat.time);
    expect(shooter.abilityCooldown).toBe(ABILITIES.netrunner.cooldown);
  });

  it('a Thumper grenade detonates on an enemy and the blast hurts Enforcers less', () => {
    const blast = (cls: ClassId) => {
      const { combat, shooter, victim } = setup(['enforcer', cls], ['alpha', 'bravo'], 10);
      victim.armor = 0;
      victim.hp = 1000; // survive, so the whole blast counts
      combat.record(0);
      // Raise the launcher (slot 2), then fire it straight at the target.
      run(combat, 30, new Map([[shooter, input({ weapon: 1 })]]));
      const aim = aimAt(shooter, chest(victim));
      run(combat, 60, new Map([[shooter, input({ ...aim, weapon: 1, fire: true })]]));
      expect(combat.fx.some((x) => x.k === 'boom')).toBe(true);
      return { lost: 1000 - victim.hp, shooter };
    };
    const ghost = blast('ghost');
    const enforcer = blast('enforcer');
    expect(ghost.lost).toBeGreaterThan(WEAPONS.thumper.splash!.damage * 0.8);
    expect(enforcer.lost).toBeCloseTo(ghost.lost * 0.7, 0);
    expect(ghost.shooter.ammo[1]).toBe(0);
  });

  it('a Thumper grenade bounces off a roof and goes off on its fuse', async () => {
    const { combat, shooter } = setup(['enforcer', 'enforcer']);
    const b = sim.map.buildings[0]!;
    place(shooter.char, b.cx, b.height + 6, b.cz);
    run(combat, 30, new Map([[shooter, input({ weapon: 1 })]]));
    run(combat, 1, new Map([[shooter, input({ pitch: -1.2, weapon: 1, fire: true })]]));
    expect(combat.grenades.length).toBe(1);
    let bounced = false;
    let lowest = Infinity;
    for (let i = 0; i < 120 && combat.grenades.length; i++) {
      const g = combat.grenades[0]!;
      lowest = Math.min(lowest, g.pos.y);
      if (g.vel.y > 0.5 && g.age > 0.1) bounced = true;
      combat.update(DT);
    }
    expect(bounced).toBe(true);
    expect(lowest).toBeGreaterThan(b.height - 0.2); // never fell through the roof
    expect(combat.grenades.length).toBe(0);
    expect(combat.fx.some((x) => x.k === 'boom')).toBe(true);
  });
});
