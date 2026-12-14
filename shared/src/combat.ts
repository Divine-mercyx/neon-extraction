import { CAPSULE_RADIUS, CLASSES, EYE_HEIGHT, FEET_OFFSET, GRAVITY, type ClassId, type SquadId } from './constants';
import type { Rng } from './rng';
import type { Character, InputState, Sim } from './sim';
import { aimDir, v3, type Vec3 } from './vec';
import { applyAttachment, cyberMods, isSuppressed, NO_LOADOUT, type Loadout } from './loadout';

/**
 * Milestone 3 combat, run by the server (and the in-page offline match): health and armour, the five weapons,
 * server-side hit detection with lag compensation, Thumper grenades, class abilities and redeploying.
 *
 * Clients never decide a hit. They send what they pressed and the server tick they were looking at (`viewTick`);
 * the server rewinds the other operatives to that moment (at most 250 ms: 100 ms of interpolation plus 150 ms of
 * ping) and traces the shot there, so what a player saw is what they hit.
 */

export type WeaponId = 'kestrel' | 'vektor' | 'breacher' | 'rail' | 'thumper';

export interface WeaponDef {
  name: string;
  kind: 'hitscan' | 'projectile';
  damage: number;
  /** Damage of a head hit (defaults to 1.5 × damage). */
  headDamage?: number;
  pellets: number;
  rpm: number;
  mag: number;
  /** Rounds carried beyond the magazine. */
  reserve: number;
  reload: number;
  /** Cone half-angle in radians: standing, moving, and while sliding (the Vektor's trick). */
  spread: number;
  moveSpread: number;
  slideSpread?: number;
  /** Bloom added per shot, recovered at 4× per second. */
  bloom: number;
  /** Damage is full up to falloffStart, then falls linearly to falloffMin at falloffEnd and beyond. */
  falloffStart: number;
  falloffEnd: number;
  falloffMin: number;
  range: number;
  /** Fraction of damage that goes straight through armour. */
  penetration: number;
  /** Muzzle velocity in m/s for bullet drop; omitted = a straight ray. */
  velocity?: number;
  /** Seconds the trigger must be held before the shot leaves. */
  charge?: number;
  /** View kick per shot (radians), applied by the shooter's client to its own aim. */
  recoil: { pitch: number; yaw: number };
  splash?: { damage: number; radius: number; minFraction: number; fuse: number; speed: number; restitution: number };
}

export const WEAPONS: Record<WeaponId, WeaponDef> = {
  kestrel: {
    name: 'M-88 Kestrel', kind: 'hitscan', damage: 28, pellets: 1, rpm: 650, mag: 30, reserve: 120, reload: 2.2,
    spread: 0.006, moveSpread: 0.018, bloom: 0.004, falloffStart: 60, falloffEnd: 140, falloffMin: 0.75, range: 220,
    penetration: 0.35, velocity: 880, recoil: { pitch: 0.011, yaw: 0.004 },
  },
  vektor: {
    name: 'Vektor-9 Smart SMG', kind: 'hitscan', damage: 19, pellets: 1, rpm: 950, mag: 36, reserve: 144, reload: 1.9,
    spread: 0.012, moveSpread: 0.02, slideSpread: 0.006, bloom: 0.003, falloffStart: 25, falloffEnd: 45, falloffMin: 0.5, range: 110,
    penetration: 0.15, recoil: { pitch: 0.006, yaw: 0.005 },
  },
  breacher: {
    name: 'SG-12 Breacher', kind: 'hitscan', damage: 14, headDamage: 18, pellets: 8, rpm: 180, mag: 8, reserve: 32, reload: 2.8,
    spread: 0.07, moveSpread: 0.085, bloom: 0, falloffStart: 10, falloffEnd: 30, falloffMin: 0.25, range: 45,
    penetration: 0.1, recoil: { pitch: 0.05, yaw: 0.01 },
  },
  rail: {
    name: 'VX-4 Rail Lance', kind: 'hitscan', damage: 85, headDamage: 155, pellets: 1, rpm: 55, mag: 5, reserve: 20, reload: 3,
    spread: 0, moveSpread: 0.03, bloom: 0, falloffStart: 400, falloffEnd: 400, falloffMin: 1, range: 400,
    penetration: 0.5, charge: 0.3, recoil: { pitch: 0.06, yaw: 0 },
  },
  thumper: {
    name: 'M-40 Thumper', kind: 'projectile', damage: 0, pellets: 1, rpm: 75, mag: 1, reserve: 2, reload: 0.9,
    spread: 0, moveSpread: 0, bloom: 0, falloffStart: 0, falloffEnd: 0, falloffMin: 1, range: 0,
    penetration: 1, recoil: { pitch: 0.03, yaw: 0 },
    splash: { damage: 110, radius: 5, minFraction: 0.3, fuse: 1.5, speed: 30, restitution: 0.45 },
  },
};

/** Default primary per class; any class may carry any of the four guns. Everyone carries the Thumper. */
export const CLASS_PRIMARY: Record<ClassId, WeaponId> = { enforcer: 'kestrel', netrunner: 'vektor', ghost: 'rail' };
export const PRIMARIES: WeaponId[] = ['kestrel', 'vektor', 'breacher', 'rail'];

export const ABILITIES = {
  enforcer: { name: 'Aegis Directional Shield', duration: 8, cooldown: 20 },
  netrunner: { name: 'System Breach Pulse', duration: 0, cooldown: 25, radius: 25, hackSeconds: 12, glitchSeconds: 4 },
  ghost: { name: 'Refractive Cloak', duration: 6, cooldown: 22 },
} as const;

/** Enforcer passive (Subdermal Plating). */
export const ENFORCER_EXPLOSIVE = 0.7;
/** Shield: a curved barrier approximated by a rectangle this far in front, this big. */
export const SHIELD = { ahead: 1.1, halfWidth: 1.25, halfHeight: 1.15, centreUp: 1.1 };
export const REDEPLOY_SECONDS = 12;
/** Longest rewind: 100 ms of interpolation + 150 ms of ping, in seconds. */
export const MAX_REWIND = 0.25;

/** Hit volumes, relative to the feet: a head sphere and a body capsule (segment + radius). */
const HEAD = { up: 1.6, r: 0.2 };
// Torso and legs: a capsule from the shins to the shoulders (0.05 to 1.5 m with its radius); the head sits above it.
const BODY = { from: 0.45, to: 1.05, r: CAPSULE_RADIUS + 0.05 };

export interface Fighter {
  char: Character;
  loadout: Loadout;
  /** Weapon stats in use: the primary with its attachment applied, and the Thumper. */
  defs: [WeaponDef, WeaponDef];
  maxArmor: number;
  squad: SquadId;
  classId: ClassId;
  hp: number;
  armor: number;
  alive: boolean;
  redeployAt: number;
  weapons: [WeaponId, WeaponId];
  slot: 0 | 1;
  ammo: [number, number];
  reserve: [number, number];
  reloadLeft: number;
  fireCooldown: number;
  chargeLeft: number;
  bloom: number;
  abilityLeft: number;
  abilityCooldown: number;
  /** Shield yaw follows the owner's look while it is up. */
  aimYaw: number;
  aimPitch: number;
  glitchedUntil: number;
  /** Seen by everyone until this time (drone spotlight, carrier pulse, rail vapour trail, overclock). */
  revealedUntil: number;
  lastDamageAt: number;
  lastAttacker: number | null;
  moving: boolean;
  prev: { fire: boolean; reload: boolean; ability: boolean; weapon: 0 | 1 };
  stats: { kills: number; deaths: number; damage: number; shots: number; hits: number };
}

/** Something that isn't an operative but can be shot: turrets, drones, the Aegis mech. */
export interface Target {
  id: number;
  /** Squad it fights for, or null for corporate security. */
  team: SquadId | null;
  /** Hit spheres in world space. */
  spheres: { c: Vec3; r: number }[];
  /** Return the damage actually taken (a mech's front shield may take none). */
  damage(amount: number, from: Vec3, by: Fighter | null, explosive: boolean): number;
  alive: boolean;
}

export interface Grenade { id: number; owner: number; squad: SquadId; pos: Vec3; vel: Vec3; age: number }

/** Things that happened this tick, for the clients' effects and the kill feed. */
export type CombatFx =
  | { k: 'shot'; by: number; w: WeaponId; from: Vec3; to: Vec3; hit: 'none' | 'world' | 'body' | 'head' | 'target' | 'shield'; sup?: 1 }
  | { k: 'boom'; at: Vec3; r: number }
  | { k: 'kill'; by: number | null; victim: number; w: WeaponId | 'grid' | 'pve' | 'blast'; head: boolean }
  | { k: 'hurt'; victim: number; by: number | null; amount: number; from: Vec3 }
  | { k: 'pulse'; by: number; at: Vec3 };

export class Combat {
  readonly fighters = new Map<number, Fighter>();
  readonly grenades: Grenade[] = [];
  readonly fx: CombatFx[] = [];
  /** Turrets, drones and the mech, kept by the vault event. */
  targets: Target[] = [];
  /** Called when an operative is eliminated (the event drops the Data Core). */
  onDeath: ((f: Fighter, by: Fighter | null) => void) | null = null;
  /** Called when a Netrunner pulses (the event hacks turrets in range). */
  onBreach: ((f: Fighter) => void) | null = null;
  /** Where an operative redeploys. */
  redeployPoint: (f: Fighter) => Vec3 = (f) => f.char.spawn;
  time = 0;
  private nextGrenade = 1;
  /** Per-tick position history for lag compensation: tick → char id → feet position. */
  private readonly history: { tick: number; pos: Map<number, Vec3> }[] = [];

  constructor(private readonly sim: Sim, private readonly r: Rng, private readonly tickRate: number) {}

  add(char: Character, squad: SquadId, primary: WeaponId = CLASS_PRIMARY[char.classId], loadout: Loadout = NO_LOADOUT): Fighter {
    const cls = CLASSES[char.classId];
    const weapons: [WeaponId, WeaponId] = [primary, 'thumper'];
    const defs: [WeaponDef, WeaponDef] = [applyAttachment(WEAPONS[primary], loadout.attachment), WEAPONS.thumper];
    const maxArmor = Math.max(0, cls.armor + cyberMods(loadout.cyberware).armor);
    const f: Fighter = {
      char, loadout, defs, maxArmor, squad, classId: char.classId, hp: cls.hp, armor: maxArmor, alive: true, redeployAt: 0,
      weapons, slot: 0, ammo: [defs[0].mag, 1], reserve: [defs[0].reserve, WEAPONS.thumper.reserve],
      reloadLeft: 0, fireCooldown: 0, chargeLeft: 0, bloom: 0, abilityLeft: 0, abilityCooldown: 0, aimYaw: 0, aimPitch: 0,
      glitchedUntil: 0, revealedUntil: 0, lastDamageAt: -99, lastAttacker: null, moving: false,
      prev: { fire: false, reload: false, ability: false, weapon: 0 },
      stats: { kills: 0, deaths: 0, damage: 0, shots: 0, hits: 0 },
    };
    this.fighters.set(char.id, f);
    return f;
  }

  remove(charId: number) { this.fighters.delete(charId); }

  /** Switch a fighter's class or primary (a player taking over a slot, or choosing a loadout) and refill it. */
  refit(f: Fighter, classId: ClassId, primary: WeaponId, loadout: Loadout = NO_LOADOUT) {
    f.classId = classId;
    f.char.classId = classId;
    f.weapons = [primary, 'thumper'];
    f.loadout = loadout;
    f.defs = [applyAttachment(WEAPONS[primary], loadout.attachment), WEAPONS.thumper];
    f.maxArmor = Math.max(0, CLASSES[classId].armor + cyberMods(loadout.cyberware).armor);
    this.refill(f);
  }

  /** Bring an operative back at once (a new match). */
  revive(f: Fighter) {
    f.alive = true;
    this.refill(f);
    f.redeployAt = 0;
    f.abilityCooldown = 0;
    f.glitchedUntil = f.revealedUntil = 0;
    f.lastAttacker = null;
  }

  private refill(f: Fighter) {
    const cls = CLASSES[f.classId];
    f.hp = cls.hp;
    f.armor = f.maxArmor;
    f.ammo = [f.defs[0].mag, 1];
    f.reserve = [f.defs[0].reserve, WEAPONS.thumper.reserve];
    f.slot = 0;
    f.reloadLeft = f.fireCooldown = f.chargeLeft = f.bloom = 0;
    f.abilityLeft = 0;
  }

  /** Record where everyone is at the end of a server tick (for rewinding shots). */
  record(tick: number) {
    const pos = new Map<number, Vec3>();
    for (const f of this.fighters.values()) pos.set(f.char.id, feet(f.char));
    this.history.push({ tick, pos });
    const keep = Math.ceil(MAX_REWIND * this.tickRate) + 4;
    while (this.history.length > keep) this.history.shift();
  }

  /** Feet position of a character at a (fractional) past tick, clamped to the history we keep. */
  private rewound(f: Fighter, viewTick: number): Vec3 {
    const h = this.history;
    if (h.length === 0) return feet(f.char);
    const newest = h[h.length - 1]!.tick;
    const t = Math.max(newest - MAX_REWIND * this.tickRate, Math.min(newest, viewTick));
    for (let i = h.length - 1; i > 0; i--) {
      const a = h[i - 1]!;
      const b = h[i]!;
      if (t >= a.tick && t <= b.tick) {
        const pa = a.pos.get(f.char.id);
        const pb = b.pos.get(f.char.id);
        if (!pa || !pb) return feet(f.char);
        const k = b.tick === a.tick ? 1 : (t - a.tick) / (b.tick - a.tick);
        return v3(pa.x + (pb.x - pa.x) * k, pa.y + (pb.y - pa.y) * k, pa.z + (pb.z - pa.z) * k);
      }
    }
    return h[h.length - 1]!.pos.get(f.char.id) ?? feet(f.char);
  }

  /**
   * One 60 Hz step of a fighter's trigger, reload, weapon switch and ability, right after its movement step.
   * `viewTick` is the server tick the shooter's screen showed (players), or the current tick (bots).
   */
  step(f: Fighter, input: InputState, dt: number, viewTick: number) {
    const pressed = {
      fire: input.fire && !f.prev.fire,
      reload: input.reload && !f.prev.reload,
      ability: input.ability && !f.prev.ability,
    };
    const slotChanged = input.weapon !== f.prev.weapon;
    f.prev = { fire: input.fire, reload: input.reload, ability: input.ability, weapon: input.weapon };
    f.aimYaw = input.yaw;
    f.aimPitch = input.pitch;
    f.moving = Math.hypot(f.char.vel.x, f.char.vel.z) > 1.5;
    if (!f.alive) return;

    f.fireCooldown = Math.max(0, f.fireCooldown - dt);
    f.bloom = Math.max(0, f.bloom - dt * 4 * Math.max(f.bloom, 0.002));
    f.abilityCooldown = Math.max(0, f.abilityCooldown - dt);
    if (f.abilityLeft > 0) {
      f.abilityLeft = Math.max(0, f.abilityLeft - dt);
      if (f.abilityLeft === 0) f.abilityCooldown = this.cooldownOf(f);
    }

    if (slotChanged && (input.weapon === 0 || input.weapon === 1) && input.weapon !== f.slot) {
      f.slot = input.weapon;
      f.reloadLeft = 0;
      f.chargeLeft = 0;
      f.fireCooldown = Math.max(f.fireCooldown, 0.35); // raise the weapon
    }
    const w = f.defs[f.slot];

    if (f.reloadLeft > 0) {
      f.reloadLeft -= dt;
      if (f.reloadLeft <= 0) {
        f.reloadLeft = 0;
        const take = Math.min(w.mag - f.ammo[f.slot], f.reserve[f.slot]);
        f.ammo[f.slot] += take;
        f.reserve[f.slot] -= take;
      }
    } else if ((pressed.reload || (input.fire && f.ammo[f.slot] === 0)) && f.ammo[f.slot] < w.mag && f.reserve[f.slot] > 0) {
      f.reloadLeft = w.reload;
      f.chargeLeft = 0;
    }

    if (pressed.ability && f.abilityCooldown === 0 && f.abilityLeft === 0) this.useAbility(f);

    // Trigger. The Rail Lance charges first; everything else fires while held, at its rate of fire.
    if (f.reloadLeft > 0 || f.ammo[f.slot] === 0) { f.chargeLeft = 0; return; }
    if (w.charge) {
      if (pressed.fire && f.fireCooldown === 0 && f.chargeLeft === 0) f.chargeLeft = w.charge;
      if (f.chargeLeft > 0) {
        f.chargeLeft -= dt;
        if (f.chargeLeft <= 0) { f.chargeLeft = 0; this.fire(f, w, input, viewTick); }
      }
      return;
    }
    if (input.fire && f.fireCooldown === 0) this.fire(f, w, input, viewTick);
  }

  /** Ability cooldown with the operative's implant applied. */
  cooldownOf(f: Fighter) { return ABILITIES[f.classId].cooldown * cyberMods(f.loadout.cyberware).cooldown; }

  private useAbility(f: Fighter) {
    const a = ABILITIES[f.classId];
    if (f.classId === 'netrunner') {
      const n = ABILITIES.netrunner;
      for (const o of this.fighters.values()) {
        if (o.squad === f.squad || !o.alive) continue;
        if (dist(feet(o.char), feet(f.char)) <= n.radius) o.glitchedUntil = this.time + n.glitchSeconds;
      }
      this.onBreach?.(f);
      this.fx.push({ k: 'pulse', by: f.char.id, at: feet(f.char) });
      f.abilityCooldown = this.cooldownOf(f);
    } else {
      f.abilityLeft = a.duration;
    }
  }

  private fire(f: Fighter, w: WeaponDef, input: InputState, viewTick: number) {
    f.fireCooldown = 60 / w.rpm;
    f.ammo[f.slot]--;
    f.stats.shots++;
    if (f.classId === 'ghost' && f.abilityLeft > 0) { f.abilityLeft = 0; f.abilityCooldown = this.cooldownOf(f); } // firing breaks the cloak
    const eye = muzzleOf(f.char, input.yaw);
    if (w.kind === 'projectile') {
      const s = w.splash!;
      const d = aimDir(input.yaw, input.pitch);
      this.grenades.push({ id: this.nextGrenade++, owner: f.char.id, squad: f.squad, pos: v3(eye.x + d.x * 0.6, eye.y + d.y * 0.6, eye.z + d.z * 0.6), vel: v3(d.x * s.speed + f.char.vel.x * 0.5, d.y * s.speed + 2 + f.char.vel.y * 0.5, d.z * s.speed + f.char.vel.z * 0.5), age: 0 });
      return;
    }
    if (w.charge) f.revealedUntil = Math.max(f.revealedUntil, this.time + 2); // the vapour trail gives the shooter away
    const sliding = f.char.mode === 'slide';
    const cone = (sliding && w.slideSpread !== undefined ? w.slideSpread : f.moving ? w.moveSpread : w.spread) + f.bloom;
    f.bloom += w.bloom;
    let hitAny = false;
    for (let p = 0; p < w.pellets; p++) {
      const dir = jitter(aimDir(input.yaw, input.pitch), cone, this.r);
      const r = this.trace(f, w, eye, dir, viewTick);
      if (r.hit === 'body' || r.hit === 'head' || r.hit === 'target') hitAny = true;
      // One tracer per trigger pull is plenty for the shotgun.
      if (p === 0 || w.pellets === 1) this.fx.push({ k: 'shot', by: f.char.id, w: f.weapons[f.slot], from: eye, to: r.end, hit: r.hit, ...(f.slot === 0 && isSuppressed(f.loadout) ? { sup: 1 as const } : {}) });
    }
    if (hitAny) f.stats.hits++;
  }

  /** Trace one bullet: world, shields, operatives (rewound), then turrets/drones/mech. Applies the damage. */
  private trace(f: Fighter, w: WeaponDef, eye: Vec3, dir: Vec3, viewTick: number): { end: Vec3; hit: 'none' | 'world' | 'body' | 'head' | 'target' | 'shield' } {
    // Bullet drop: aim at where the round actually lands at the distance it travels (one correction is enough at
    // these ranges: 11 cm at 100 m for the Kestrel).
    const straight = this.sim.raycast(eye, dir, w.range) ?? w.range;
    if (w.velocity) {
      const t = straight / w.velocity;
      const drop = 0.5 * GRAVITY * t * t;
      const aimPt = v3(eye.x + dir.x * straight, eye.y + dir.y * straight - drop, eye.z + dir.z * straight);
      const l = dist(aimPt, eye) || 1;
      dir = v3((aimPt.x - eye.x) / l, (aimPt.y - eye.y) / l, (aimPt.z - eye.z) / l);
    }
    const wall = this.sim.raycast(eye, dir, w.range);
    let best = wall ?? w.range;
    let what: 'none' | 'world' | 'body' | 'head' | 'target' | 'shield' = wall === null ? 'none' : 'world';
    let victim: Fighter | null = null;
    let target: Target | null = null;

    for (const o of this.fighters.values()) {
      if (!o.alive || o === f || o.squad === f.squad) continue;
      const base = this.rewound(o, viewTick);
      const head = raySphere(eye, dir, v3(base.x, base.y + HEAD.up, base.z), HEAD.r);
      const body = rayCapsule(eye, dir, v3(base.x, base.y + BODY.from, base.z), v3(base.x, base.y + BODY.to, base.z), BODY.r);
      // The nearer of the two volumes is what the round strikes first.
      const isHead = head !== null && (body === null || head <= body);
      const d = isHead ? head : body;
      if (d !== null && d < best) { best = d; what = isHead ? 'head' : 'body'; victim = o; target = null; }
    }
    for (const t of this.targets) {
      if (!t.alive || t.team === f.squad) continue;
      for (const s of t.spheres) {
        const d = raySphere(eye, dir, s.c, s.r);
        if (d !== null && d < best) { best = d; what = 'target'; target = t; victim = null; }
      }
    }
    // Enemy Aegis shields stop rounds (allies shoot out through their own).
    for (const o of this.fighters.values()) {
      if (o.squad === f.squad || !o.alive || o.classId !== 'enforcer' || o.abilityLeft <= 0) continue;
      const d = rayShield(eye, dir, o);
      if (d !== null && d < best) { best = d; what = 'shield'; victim = null; target = null; }
    }

    const end = v3(eye.x + dir.x * best, eye.y + dir.y * best, eye.z + dir.z * best);
    const fall = falloff(w, best);
    if (victim) {
      const dmg = (what === 'head' ? (w.headDamage ?? w.damage * 1.5) : w.damage) * fall;
      this.damage(victim, dmg, w.penetration, f, eye, f.weapons[f.slot], what === 'head', false);
    } else if (target) {
      const dealt = target.damage(w.damage * fall, eye, f, false);
      f.stats.damage += dealt;
    }
    return { end, hit: what };
  }

  /** Apply damage to an operative: armour first (minus what penetrates), then health. */
  damage(v: Fighter, amount: number, penetration: number, by: Fighter | null, from: Vec3, w: WeaponId | 'grid' | 'pve' | 'blast', head: boolean, explosive: boolean) {
    if (!v.alive || amount <= 0) return;
    if (explosive && v.classId === 'enforcer') amount *= ENFORCER_EXPLOSIVE;
    if (explosive) amount *= cyberMods(v.loadout.cyberware).blast;
    const absorbed = Math.min(v.armor, amount * (1 - penetration));
    v.armor -= absorbed;
    v.hp -= amount - absorbed;
    v.lastDamageAt = this.time;
    if (by) { v.lastAttacker = by.char.id; by.stats.damage += amount; }
    this.fx.push({ k: 'hurt', victim: v.char.id, by: by?.char.id ?? null, amount: Math.round(amount), from });
    if (v.hp <= 0) this.kill(v, by, w, head);
  }

  kill(v: Fighter, by: Fighter | null, w: WeaponId | 'grid' | 'pve' | 'blast', head: boolean) {
    if (!v.alive) return;
    v.alive = false;
    v.hp = 0;
    v.abilityLeft = 0;
    v.redeployAt = this.time + REDEPLOY_SECONDS;
    v.stats.deaths++;
    if (by && by !== v) by.stats.kills++;
    this.fx.push({ k: 'kill', by: by?.char.id ?? null, victim: v.char.id, w, head });
    this.onDeath?.(v, by);
  }

  /** Advance grenades and bring eliminated operatives back. Once per 60 Hz step. */
  update(dt: number) {
    this.time += dt;
    for (const f of this.fighters.values()) {
      if (!f.alive && this.time >= f.redeployAt) {
        const at = this.redeployPoint(f);
        this.sim.setState(f.char, { ...this.sim.getState(f.char), pos: v3(at.x, at.y + FEET_OFFSET + 0.05, at.z), vel: v3(), mode: 'air', grounded: false, grappleAnchor: null, grappleTime: 0 });
        f.alive = true;
        this.refill(f);
        f.lastAttacker = null;
      }
    }
    for (let i = this.grenades.length - 1; i >= 0; i--) {
      const g = this.grenades[i]!;
      if (this.stepGrenade(g, dt)) { this.explode(g); this.grenades.splice(i, 1); }
    }
  }

  /** Returns true when the grenade goes off. */
  private stepGrenade(g: Grenade, dt: number): boolean {
    const s = WEAPONS.thumper.splash!;
    g.age += dt;
    if (g.age >= s.fuse) return true;
    g.vel.y -= GRAVITY * dt;
    const speed = Math.hypot(g.vel.x, g.vel.y, g.vel.z);
    if (speed > 1e-4) {
      const dir = v3(g.vel.x / speed, g.vel.y / speed, g.vel.z / speed);
      const step = speed * dt;
      // Impact on an enemy operative or machine detonates at once.
      for (const o of this.fighters.values()) {
        if (!o.alive || o.squad === g.squad) continue;
        const b = feet(o.char);
        const d = rayCapsule(g.pos, dir, v3(b.x, b.y + BODY.from, b.z), v3(b.x, b.y + HEAD.up, b.z), BODY.r + 0.1);
        if (d !== null && d <= step) { g.pos = v3(g.pos.x + dir.x * d, g.pos.y + dir.y * d, g.pos.z + dir.z * d); return true; }
      }
      for (const t of this.targets) {
        if (!t.alive || t.team === g.squad) continue;
        for (const sp of t.spheres) {
          const d = raySphere(g.pos, dir, sp.c, sp.r + 0.1);
          if (d !== null && d <= step) { g.pos = v3(g.pos.x + dir.x * d, g.pos.y + dir.y * d, g.pos.z + dir.z * d); return true; }
        }
      }
      // Walls and floors (and enemy shields) bounce it.
      const wall = this.sim.raycast(g.pos, dir, step + 0.08);
      let shieldHit: { d: number; n: Vec3 } | null = null;
      for (const o of this.fighters.values()) {
        if (o.squad === g.squad || !o.alive || o.classId !== 'enforcer' || o.abilityLeft <= 0) continue;
        const d = rayShield(g.pos, dir, o);
        if (d !== null && d <= step) shieldHit = { d, n: aimDir(o.aimYaw, 0) };
      }
      if (shieldHit || wall !== null) {
        const d = shieldHit ? shieldHit.d : wall!;
        const n = shieldHit ? shieldHit.n : this.surfaceNormal(g.pos, dir, d);
        g.pos = v3(g.pos.x + dir.x * Math.max(0, d - 0.08), g.pos.y + dir.y * Math.max(0, d - 0.08), g.pos.z + dir.z * Math.max(0, d - 0.08));
        const vn = g.vel.x * n.x + g.vel.y * n.y + g.vel.z * n.z;
        g.vel = v3((g.vel.x - 2 * vn * n.x) * s.restitution, (g.vel.y - 2 * vn * n.y) * s.restitution, (g.vel.z - 2 * vn * n.z) * s.restitution);
      } else {
        g.pos = v3(g.pos.x + g.vel.x * dt, g.pos.y + g.vel.y * dt, g.pos.z + g.vel.z * dt);
      }
    }
    return false;
  }

  /** Normal of the surface a ray hits: probe the three axes (level geometry is boxes, mostly axis-aligned). */
  private surfaceNormal(o: Vec3, dir: Vec3, d: number): Vec3 {
    // Back off a few centimetres along the incoming ray, so the side probes don't graze the face that was hit.
    const back = Math.max(0, d - 0.05);
    const p = v3(o.x + dir.x * back, o.y + dir.y * back, o.z + dir.z * back);
    const axes = [v3(1, 0, 0), v3(-1, 0, 0), v3(0, 1, 0), v3(0, -1, 0), v3(0, 0, 1), v3(0, 0, -1)];
    let best = v3(-dir.x, -dir.y, -dir.z);
    let bestD = Infinity;
    for (const a of axes) {
      if (a.x * dir.x + a.y * dir.y + a.z * dir.z >= 0) continue; // must face the incoming ray
      const from = v3(p.x + a.x * 0.2, p.y + a.y * 0.2, p.z + a.z * 0.2);
      const h = this.sim.raycast(from, v3(-a.x, -a.y, -a.z), 0.35);
      if (h !== null && h > 0.01 && h < bestD) { bestD = h; best = a; }
    }
    return best;
  }

  private explode(g: Grenade) {
    const s = WEAPONS.thumper.splash!;
    const owner = this.fighters.get(g.owner) ?? null;
    this.fx.push({ k: 'boom', at: { ...g.pos }, r: s.radius });
    const exposed = (c: Vec3) => {
      const d = dist(c, g.pos);
      if (d < 0.05) return true;
      const dir = v3((c.x - g.pos.x) / d, (c.y - g.pos.y) / d, (c.z - g.pos.z) / d);
      return this.sim.raycast(g.pos, dir, d) === null;
    };
    for (const o of this.fighters.values()) {
      if (!o.alive || o.squad === g.squad) continue;
      const b = feet(o.char);
      const c = v3(b.x, b.y + 0.9, b.z);
      const d = dist(c, g.pos);
      if (d > s.radius || !exposed(c)) continue;
      const amount = s.damage * (1 - (1 - s.minFraction) * (d / s.radius));
      this.damage(o, amount, 0.6, owner, g.pos, 'blast', false, true);
    }
    for (const t of this.targets) {
      if (!t.alive || t.team === g.squad) continue;
      const c = t.spheres[0]!.c;
      const d = Math.max(0, dist(c, g.pos) - t.spheres[0]!.r);
      if (d > s.radius || !exposed(c)) continue;
      const dealt = t.damage(s.damage * (1 - (1 - s.minFraction) * (d / s.radius)), g.pos, owner, true);
      if (owner) owner.stats.damage += dealt;
    }
  }

  /** Line of sight between two points through level geometry. */
  visible(a: Vec3, b: Vec3): boolean {
    const d = dist(a, b);
    if (d < 0.05) return true;
    return this.sim.raycast(a, v3((b.x - a.x) / d, (b.y - a.y) / d, (b.z - a.z) / d), d) === null;
  }

  /** How visible an operative is (Ghost cloak: 10% standing still, 25% moving). */
  visibility(f: Fighter): number {
    if (f.classId !== 'ghost' || f.abilityLeft <= 0) return 1;
    return f.moving ? 0.25 : 0.1;
  }

  /** Break a Ghost's cloak (drone spotlight). */
  uncloak(f: Fighter) {
    if (f.classId === 'ghost' && f.abilityLeft > 0) { f.abilityLeft = 0; f.abilityCooldown = this.cooldownOf(f); }
  }
}

export const feet = (c: Character): Vec3 => v3(c.pos.x, c.pos.y - FEET_OFFSET, c.pos.z);
export const eyeOf = (c: Character): Vec3 => v3(c.pos.x, c.pos.y - FEET_OFFSET + EYE_HEIGHT, c.pos.z);
/**
 * Where rounds leave from: the right shoulder, on the line the third-person crosshair looks along (the camera sits
 * behind this point), so a shot lands exactly under the crosshair at every distance.
 */
export const SHOULDER = { right: 0.65, up: 0.15 };
export const muzzleOf = (c: Character, yaw: number): Vec3 =>
  v3(c.pos.x + Math.cos(yaw) * SHOULDER.right, c.pos.y - FEET_OFFSET + EYE_HEIGHT + SHOULDER.up, c.pos.z - Math.sin(yaw) * SHOULDER.right);
export const chestOf = (c: Character): Vec3 => v3(c.pos.x, c.pos.y - FEET_OFFSET + 1.2, c.pos.z);
export const dist = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export function falloff(w: WeaponDef, d: number): number {
  if (d <= w.falloffStart) return 1;
  if (d >= w.falloffEnd) return w.falloffMin;
  return 1 - (1 - w.falloffMin) * ((d - w.falloffStart) / (w.falloffEnd - w.falloffStart));
}

/** A random direction within `cone` radians of `d` (uniform over the cone's disc). */
function jitter(d: Vec3, cone: number, r: Rng): Vec3 {
  if (cone <= 0) return d;
  const up = Math.abs(d.y) < 0.99 ? v3(0, 1, 0) : v3(1, 0, 0);
  // Orthonormal basis around d.
  let ax = v3(d.y * up.z - d.z * up.y, d.z * up.x - d.x * up.z, d.x * up.y - d.y * up.x);
  const al = Math.hypot(ax.x, ax.y, ax.z);
  ax = v3(ax.x / al, ax.y / al, ax.z / al);
  const ay = v3(d.y * ax.z - d.z * ax.y, d.z * ax.x - d.x * ax.z, d.x * ax.y - d.y * ax.x);
  const a = r.next() * Math.PI * 2;
  const m = Math.sqrt(r.next()) * Math.tan(cone);
  const x = d.x + (ax.x * Math.cos(a) + ay.x * Math.sin(a)) * m;
  const y = d.y + (ax.y * Math.cos(a) + ay.y * Math.sin(a)) * m;
  const z = d.z + (ax.z * Math.cos(a) + ay.z * Math.sin(a)) * m;
  const l = Math.hypot(x, y, z);
  return v3(x / l, y / l, z / l);
}

/** Distance along a unit ray to a sphere, or null. */
export function raySphere(o: Vec3, d: Vec3, c: Vec3, r: number): number | null {
  const ox = o.x - c.x, oy = o.y - c.y, oz = o.z - c.z;
  const b = ox * d.x + oy * d.y + oz * d.z;
  const cc = ox * ox + oy * oy + oz * oz - r * r;
  const disc = b * b - cc;
  if (disc < 0) return null;
  const s = Math.sqrt(disc);
  const t = -b - s >= 0 ? -b - s : -b + s;
  return t >= 0 ? t : null;
}

/** Distance along a unit ray to a capsule (segment a–b, radius r), or null. */
export function rayCapsule(o: Vec3, d: Vec3, a: Vec3, b: Vec3, r: number): number | null {
  // Sample the closest approach between the ray and the segment, then refine with the end spheres and the cylinder.
  let best: number | null = null;
  const consider = (t: number | null) => { if (t !== null && (best === null || t < best)) best = t; };
  consider(raySphere(o, d, a, r));
  consider(raySphere(o, d, b, r));
  // Infinite cylinder around the segment axis, clipped to the segment.
  const ax = v3(b.x - a.x, b.y - a.y, b.z - a.z);
  const al = Math.hypot(ax.x, ax.y, ax.z);
  if (al > 1e-6) {
    const u = v3(ax.x / al, ax.y / al, ax.z / al);
    const oa = v3(o.x - a.x, o.y - a.y, o.z - a.z);
    const dd = d.x * u.x + d.y * u.y + d.z * u.z;
    const od = oa.x * u.x + oa.y * u.y + oa.z * u.z;
    const dp = v3(d.x - u.x * dd, d.y - u.y * dd, d.z - u.z * dd);
    const op = v3(oa.x - u.x * od, oa.y - u.y * od, oa.z - u.z * od);
    const A = dp.x * dp.x + dp.y * dp.y + dp.z * dp.z;
    const B = 2 * (dp.x * op.x + dp.y * op.y + dp.z * op.z);
    const C = op.x * op.x + op.y * op.y + op.z * op.z - r * r;
    const disc = B * B - 4 * A * C;
    if (A > 1e-9 && disc >= 0) {
      const s = Math.sqrt(disc);
      for (const t of [(-B - s) / (2 * A), (-B + s) / (2 * A)]) {
        if (t < 0) continue;
        const along = od + dd * t;
        if (along >= 0 && along <= al) { consider(t); break; }
      }
    }
  }
  return best;
}

/** Distance along a ray to an Enforcer's shield rectangle, or null. */
export function rayShield(o: Vec3, d: Vec3, f: Fighter): number | null {
  const n = aimDir(f.aimYaw, 0); // shield faces where the Enforcer looks (level)
  const base = feet(f.char);
  const c = v3(base.x + n.x * SHIELD.ahead, base.y + SHIELD.centreUp, base.z + n.z * SHIELD.ahead);
  const denom = d.x * n.x + d.y * n.y + d.z * n.z;
  if (Math.abs(denom) < 1e-6) return null;
  const t = ((c.x - o.x) * n.x + (c.y - o.y) * n.y + (c.z - o.z) * n.z) / denom;
  if (t < 0) return null;
  const p = v3(o.x + d.x * t, o.y + d.y * t, o.z + d.z * t);
  const side = v3(-n.z, 0, n.x);
  const lx = (p.x - c.x) * side.x + (p.z - c.z) * side.z;
  const ly = p.y - c.y;
  return Math.abs(lx) <= SHIELD.halfWidth && Math.abs(ly) <= SHIELD.halfHeight ? t : null;
}
