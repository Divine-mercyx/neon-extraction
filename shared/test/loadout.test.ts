import { beforeAll, describe, expect, it } from 'vitest';

import {
  ABILITIES, applyAttachment, ATTACHMENTS, CLASSES, Combat, CYBERWARE, FEET_OFFSET, idleInput, parseLoadout, parseSkin, rng, WEAPONS,
  type AttachmentId, type Loadout, type Sim, type WeaponDef,
} from '../src';
import { makeSim } from './helpers';

let sim: Sim;
beforeAll(async () => { sim = await makeSim(1337); });

/** A rough "power" number: damage over a fight at mid range, with the whole magazine. Side-grades must not raise it much. */
function power(w: WeaponDef) {
  return w.damage * w.pellets * w.mag;
}

function fighter(loadout: Loadout, classId: 'enforcer' | 'netrunner' | 'ghost' = 'enforcer') {
  for (const c of [...sim.characters]) sim.removeCharacter(c);
  const combat = new Combat(sim, rng(3), 30);
  const c = sim.addCharacter({ x: 0, y: 150 + FEET_OFFSET, z: 0 }, classId);
  return { combat, f: combat.add(c, 'alpha', undefined, loadout) };
}

describe('loadout side-grades', () => {
  it('every attachment trades something away and never adds damage', () => {
    for (const id of Object.keys(ATTACHMENTS) as AttachmentId[]) {
      for (const base of [WEAPONS.kestrel, WEAPONS.vektor, WEAPONS.breacher, WEAPONS.rail]) {
        const w = applyAttachment(base, id);
        expect(w.damage).toBe(base.damage);
        expect(w.headDamage).toBe(base.headDamage);
        expect(w.rpm).toBe(base.rpm);
        if (id === 'none') { expect(w).toBe(base); continue; }
        // Something got worse: range, recoil, reload, magazine or spread.
        const worse = w.range < base.range || w.recoil.pitch > base.recoil.pitch || w.reload > base.reload || w.mag < base.mag || w.spread > base.spread;
        expect(worse, `${id} on ${base.name}`).toBe(true);
        // No more than a quarter more rounds downrange per magazine.
        expect(power(w) / power(base)).toBeLessThanOrEqual(1.34);
      }
    }
  });

  it('every implant has a matching cost', () => {
    for (const [id, c] of Object.entries(CYBERWARE)) {
      if (id === 'none') continue;
      expect(c.up.length > 0 && c.down.length > 0).toBe(true);
      const m = c.mods;
      const gains = (m.armor ?? 0) > 0 || (m.cooldown ?? 1) < 1 || (m.blast ?? 1) < 1;
      const costs = (m.armor ?? 0) < 0 || (m.cooldown ?? 1) > 1;
      expect(gains && costs, id).toBe(true);
    }
  });

  it('the server cleans up whatever a client sends', () => {
    expect(parseLoadout({ attachment: 'heavy', cyberware: 'reflex' })).toEqual({ attachment: 'heavy', cyberware: 'reflex' });
    expect(parseLoadout({ attachment: 'railgun9000', cyberware: 42 })).toEqual({ attachment: 'none', cyberware: 'none' });
    expect(parseLoadout('nonsense')).toEqual({ attachment: 'none', cyberware: 'none' });
    expect(parseLoadout(undefined)).toEqual({ attachment: 'none', cyberware: 'none' });
    expect(parseSkin('chrome')).toBe('chrome');
    expect(parseSkin('<script>')).toBe('standard');
  });

  it('an extended magazine holds more and reloads slower in combat', () => {
    const { f } = fighter({ attachment: 'extended', cyberware: 'none' });
    expect(f.ammo[0]).toBe(Math.round(WEAPONS.kestrel.mag * 1.25));
    expect(f.defs[0].reload).toBeCloseTo(WEAPONS.kestrel.reload * 1.15, 6);
    expect(f.defs[1]).toBe(WEAPONS.thumper);
  });

  it('plating adds armour and lengthens the ability cooldown; reflex does the reverse', () => {
    const plated = fighter({ attachment: 'none', cyberware: 'plating' });
    expect(plated.f.armor).toBe(CLASSES.enforcer.armor + 20);
    expect(plated.f.maxArmor).toBe(CLASSES.enforcer.armor + 20);
    expect(plated.combat.cooldownOf(plated.f)).toBeCloseTo(ABILITIES.enforcer.cooldown * 1.15, 6);
    const quick = fighter({ attachment: 'none', cyberware: 'reflex' }, 'ghost');
    expect(quick.f.armor).toBe(CLASSES.ghost.armor - 15);
    expect(quick.combat.cooldownOf(quick.f)).toBeCloseTo(ABILITIES.ghost.cooldown * 0.85, 6);
  });

  it('suppressed shots are marked so clients keep them off the radar', () => {
    const { combat, f } = fighter({ attachment: 'suppressor', cyberware: 'none' });
    combat.record(0);
    combat.step(f, { ...idleInput(), fire: true, pitch: 0.2 }, 1 / 60, 0);
    const shot = combat.fx.find((x) => x.k === 'shot');
    expect(shot && shot.k === 'shot' && shot.sup).toBe(1);
    const plain = fighter({ attachment: 'heavy', cyberware: 'none' });
    plain.combat.record(0);
    plain.combat.step(plain.f, { ...idleInput(), fire: true, pitch: 0.2 }, 1 / 60, 0);
    const s2 = plain.combat.fx.find((x) => x.k === 'shot');
    expect(s2 && s2.k === 'shot' && s2.sup).toBeUndefined();
  });
});
