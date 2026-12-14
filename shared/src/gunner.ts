import { CLASSES, GRAVITY } from './constants';
import { ABILITIES, chestOf, dist, eyeOf, feet, muzzleOf, WEAPONS, type Combat, type Fighter } from './combat';
import type { Machine, VaultEvent } from './event';
import type { Rng } from './rng';
import type { InputState } from './sim';
import { forwardXZ, rightXZ, v3, type Vec3 } from './vec';

/**
 * A bot's trigger finger: perception, aim, bursts, reloads, the grenade launcher and class abilities, layered over
 * the movement the Bot already chose. Bots press the same buttons as players, so every shot goes through the same
 * server-side combat code (spread, bloom, falloff, shields).
 *
 * Perception: enemies in a 120° field of view (or close, or who just shot us) with line of sight; a cloaked Ghost
 * only up close or while revealed. Aim: a human-like turn rate, a reaction delay on each new target, and an aim
 * error that settles over a fraction of a second. Bursts keep bloom down; long range means shorter bursts.
 */
const TURN = 7; // rad/s
const VIEW = 70; // m
const FOV = 1.05; // rad either side

type Foe = { kind: 'op'; f: Fighter } | { kind: 'machine'; m: Machine };

export interface GunnerContext {
  event: VaultEvent | null;
  mates: Fighter[];
  /** The bot is mid-grapple or lining one up: leave its aim alone. */
  busy: boolean;
  /** The bot is holding a post (decrypting, guarding): strafe in place rather than walk off. */
  holding: boolean;
}

export class Gunner {
  yaw: number;
  pitch = 0;
  foe: Foe | null = null;
  private think = 0;
  private reaction = 0;
  private err = { yaw: 0, pitch: 0 };
  private burst = 0;
  private pause = 0;
  private strafe = { dir: 1, until: 0 };
  private lastGrenade = -99;
  private reloadToggle = false;
  private time = 0;

  constructor(readonly me: Fighter, private readonly combat: Combat, private readonly r: Rng) {
    this.yaw = me.aimYaw;
  }

  get engaged() { return this.foe !== null; }

  /** One 60 Hz step: take the movement buttons and add aim, trigger, reload, weapon and ability. */
  apply(move: InputState, ctx: GunnerContext, dt: number): InputState {
    this.time += dt;
    const me = this.me;
    const out: InputState = { ...move, fire: false, reload: false, ability: false, weapon: me.slot };
    if (!me.alive) { this.foe = null; return out; }

    if (this.time >= this.think) {
      this.think = this.time + 0.2;
      const next = this.perceive(ctx);
      if (!sameFoe(next, this.foe)) {
        this.foe = next;
        this.reaction = this.r.range(0.22, 0.45);
        this.err = { yaw: this.r.range(-0.09, 0.09), pitch: this.r.range(-0.05, 0.05) };
      }
    }
    this.useAbility(out, ctx);

    const foe = this.foe;
    if (!foe || ctx.busy) {
      this.yaw = move.yaw;
      this.pitch = move.pitch;
      // Top the magazine up between fights.
      const w = WEAPONS[me.weapons[0]];
      if (me.slot === 1 && this.time - this.lastGrenade > 1) out.weapon = 0;
      else if (!foe && me.ammo[0] < w.mag * 0.4 && me.reserve[0] > 0 && me.reloadLeft === 0) { this.reloadToggle = !this.reloadToggle; out.reload = this.reloadToggle; }
      return out;
    }

    this.reaction -= dt;
    // Errors settle with an e-folding time of about 0.35 s.
    const settle = Math.exp(-dt / 0.35);
    this.err.yaw *= settle;
    this.err.pitch *= settle;

    const eye = muzzleOf(me.char, this.yaw);
    const aimPt = foe.kind === 'op' ? chestOf(foe.f.char) : foe.m.spheres[0]!.c;
    const d = dist(eye, aimPt);

    // Grenade: at the mech, or at a knot of enemies, when it's in a sensible range.
    let weapon: 0 | 1 = 0;
    const thumper = me.ammo[1] > 0 || me.reserve[1] > 0;
    if (thumper && d > 8 && d < 35 && this.time - this.lastGrenade > 6 && (foe.kind === 'machine' && foe.m.kind === 'mech' || this.cluster(aimPt) >= 2)) weapon = 1;
    if (me.slot === 1 && this.time - this.lastGrenade < 0.8) weapon = 1; // let the shot leave
    out.weapon = weapon;

    let wantPitch = Math.atan2(aimPt.y - eye.y, Math.hypot(aimPt.x - eye.x, aimPt.z - eye.z));
    if (weapon === 1) wantPitch = lob(eye, aimPt, WEAPONS.thumper.splash!.speed) ?? wantPitch;
    const wantYaw = Math.atan2(-(aimPt.x - eye.x), -(aimPt.z - eye.z));
    this.turnTo(wantYaw + this.err.yaw, wantPitch + this.err.pitch, dt);

    // Re-express the walk in the aim frame, so the bot keeps going where it meant to while it looks elsewhere.
    const f0 = forwardXZ(move.yaw), r0 = rightXZ(move.yaw);
    let wx = f0.x * move.forward + r0.x * move.right;
    let wz = f0.z * move.forward + r0.z * move.right;
    const hurt = (me.hp + me.armor) / (startHp(me) || 1) < 0.35;
    if (hurt && ctx.holding && foe.kind === 'op' && d < 30) {
      // Back off from the threat towards cover.
      wx = -(aimPt.x - eye.x) / d;
      wz = -(aimPt.z - eye.z) / d;
    } else if (ctx.holding && Math.hypot(wx, wz) < 0.2) {
      if (this.time > this.strafe.until) this.strafe = { dir: this.r.chance(0.5) ? 1 : -1, until: this.time + this.r.range(0.5, 1.1) };
      const rr = rightXZ(this.yaw);
      wx = rr.x * this.strafe.dir * 0.7;
      wz = rr.z * this.strafe.dir * 0.7;
    }
    const f1 = forwardXZ(this.yaw), r1 = rightXZ(this.yaw);
    out.yaw = this.yaw;
    out.pitch = this.pitch;
    out.forward = clamp(wx * f1.x + wz * f1.z, -1, 1);
    out.right = clamp(wx * r1.x + wz * r1.z, -1, 1);
    out.sprint = false;

    // Trigger.
    const w = WEAPONS[me.weapons[weapon]];
    const offYaw = Math.abs(angleDiff(wantYaw, this.yaw));
    const offPitch = Math.abs(wantPitch - this.pitch);
    const tol = Math.atan2(foe.kind === 'machine' ? 0.6 : 0.35, d) + 0.01;
    const onTarget = offYaw < tol && offPitch < tol * 1.5;
    const inRange = d < (weapon === 1 ? 35 : me.weapons[0] === 'breacher' ? 22 : w.range * 0.9);
    if (me.slot !== weapon || me.reloadLeft > 0 || this.reaction > 0 || !onTarget || !inRange) return out;

    if (weapon === 1) {
      out.fire = me.fireCooldown === 0 && me.ammo[1] > 0;
      if (out.fire) this.lastGrenade = this.time;
      return out;
    }
    if (w.charge) { out.fire = me.chargeLeft === 0 && me.fireCooldown === 0; return out; } // tap; it charges itself
    if (w.rpm < 300) { out.fire = me.fireCooldown === 0; return out; } // pump-action: one pull each
    if (this.pause > 0) { this.pause -= dt; return out; }
    if (this.burst <= 0) this.burst = d > 45 ? this.r.range(0.12, 0.25) : this.r.range(0.25, 0.6);
    this.burst -= dt;
    out.fire = true;
    if (this.burst <= 0) this.pause = d > 45 ? this.r.range(0.25, 0.45) : this.r.range(0.12, 0.3);
    return out;
  }

  private perceive(ctx: GunnerContext): Foe | null {
    const me = this.me;
    const eye = eyeOf(me.char);
    let best: Foe | null = null;
    let bestScore = Infinity;
    for (const o of this.combat.fighters.values()) {
      if (!o.alive || o.squad === me.squad) continue;
      const c = chestOf(o.char);
      const d = dist(eye, c);
      if (d > VIEW) continue;
      const bearing = Math.atan2(-(c.x - eye.x), -(c.z - eye.z));
      const shotMe = me.lastAttacker === o.char.id && this.combat.time - me.lastDamageAt < 2;
      const revealed = this.combat.time < o.revealedUntil;
      if (!shotMe && !revealed && d > 10 && Math.abs(angleDiff(bearing, this.yaw)) > FOV) continue;
      if (this.combat.visibility(o) < 1 && !revealed && d > 8) continue;
      const head = v3(c.x, c.y + 0.45, c.z);
      if (!this.combat.visible(eye, c) && !this.combat.visible(eye, head)) continue;
      const score = d * (shotMe ? 0.4 : 1) * (o === ctx.event?.carrier ? 0.6 : 1);
      if (score < bestScore) { bestScore = score; best = { kind: 'op', f: o }; }
    }
    for (const m of ctx.event?.machines ?? []) {
      if (!m.alive || m.team === me.squad) continue;
      const c = m.spheres[0]!.c;
      const d = dist(eye, c);
      if (d > 45) continue;
      // Machines only matter when they shoot at us or stand on the way to the vault.
      const score = d * (m.aimTarget === me.char.id ? 1.2 : 2.2);
      if (score >= bestScore || !this.combat.visible(eye, c)) continue;
      bestScore = score;
      best = { kind: 'machine', m };
    }
    return best;
  }

  private useAbility(out: InputState, ctx: GunnerContext) {
    const me = this.me;
    if (me.abilityCooldown > 0 || me.abilityLeft > 0 || ctx.busy) return;
    const under = this.combat.time - me.lastDamageAt < 1;
    const health = (me.hp + me.armor) / (startHp(me) || 1);
    let use = false;
    if (me.classId === 'enforcer') {
      const mateDown = ctx.mates.some((m) => m.alive && m.hp / startHpOf(m) < 0.4 && dist(feet(m.char), feet(me.char)) < 10);
      use = !!this.foe && (under && health < 0.8 || mateDown);
    } else if (me.classId === 'netrunner') {
      const r = ABILITIES.netrunner.radius - 3;
      const near = (p: Vec3) => dist(p, feet(me.char)) < r;
      use = [...this.combat.fighters.values()].some((o) => o.alive && o.squad !== me.squad && near(feet(o.char)) && this.combat.visible(eyeOf(me.char), chestOf(o.char)))
        || (ctx.event?.machines ?? []).some((m) => m.alive && m.kind !== 'mech' && m.team !== me.squad && near(m.pos));
    } else {
      use = (under && health < 0.6) || (ctx.event?.carrier === me && !this.foe);
    }
    if (use) out.ability = true;
  }

  /** Enemies within 5 m of a point. */
  private cluster(p: Vec3) {
    let n = 0;
    for (const o of this.combat.fighters.values()) if (o.alive && o.squad !== this.me.squad && dist(chestOf(o.char), p) < 5) n++;
    return n;
  }

  private turnTo(yaw: number, pitch: number, dt: number) {
    const max = TURN * dt;
    this.yaw = wrap(this.yaw + clamp(angleDiff(yaw, this.yaw), -max, max));
    this.pitch = clamp(this.pitch + clamp(pitch - this.pitch, -max, max), -1.3, 1.3);
  }
}

/** Launch pitch that lands a projectile on `to` (the flatter of the two arcs), or null when out of reach. */
export function lob(from: Vec3, to: Vec3, speed: number): number | null {
  // The Thumper adds 2 m/s of loft to the shell; close enough to fold into the speed here.
  const x = Math.hypot(to.x - from.x, to.z - from.z);
  const y = to.y - from.y;
  const v2 = speed * speed;
  const disc = v2 * v2 - GRAVITY * (GRAVITY * x * x + 2 * y * v2);
  if (disc < 0) return null;
  return Math.atan((v2 - Math.sqrt(disc)) / (GRAVITY * x));
}

const startHp = (f: Fighter) => CLASSES[f.classId].hp + CLASSES[f.classId].armor;
const startHpOf = (f: Fighter) => CLASSES[f.classId].hp;
const sameFoe = (a: Foe | null, b: Foe | null) => a === b || (!!a && !!b && (a.kind === 'op' && b.kind === 'op' ? a.f === b.f : a.kind === 'machine' && b.kind === 'machine' && a.m === b.m));
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const angleDiff = (a: number, b: number) => wrap(a - b);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
