import { FEET_OFFSET, SQUADS, type SquadId } from './constants';
import { chestOf, dist, feet, type Combat, type CombatFx, type Fighter, type Target } from './combat';
import type { Building, GameMap } from './map';
import type { NavGraph } from './nav';
import type { Rng } from './rng';
import type { InputState } from './sim';
import { v3, type Vec3 } from './vec';

/**
 * The Corporate Data Vault: the match's single objective (GDD section 2, "Detailed Match Flow").
 *
 *  0:30  the vault crashes onto one of the three central landmarks, guarded by turrets, drones and an Aegis mech.
 *        Holding Interact within 4 m decrypts it over 25 s; another squad taking over resets the progress.
 *        Once open, a squad takes the Data Core, or the decrypting squad first starts an Overclock Surge (45 s
 *        more, the squad's position broadcast to everyone, payout doubled).
 *        The carrier can't grapple and pulses its position every 8 s; it drops the core where it falls. A core on
 *        the street (where a carrier could never climb back up) is recalled to the vault.
 *  5:30  the containment grid starts closing in from the outer skyscrapers (25 HP/s outside), down to the inner
 *        rings by 7:30.
 *  6:30  two extraction zones open on opposite roofs of the inner ring. Holding the core inside one for 15 s
 *        wins the match.
 *  8:00  the end of Phase 3: no extraction, no winner.
 */
export const EVENT = {
  crashAt: 30,
  decryptSeconds: 25,
  vaultRadius: 4,
  overclockSeconds: 45,
  pickupRadius: 2.5,
  carrierPulseEvery: 8,
  carrierPulseShows: 2.5,
  gridStart: 330,
  gridEnd: 450,
  gridFrom: 200,
  gridTo: 110,
  gridDps: 25,
  extractOpensAt: 390,
  extractSeconds: 15,
  extractRadius: 6,
  matchSeconds: 480,
  payout: 2000,
  scoreKill: 100,
  scoreDecrypt: 500,
  scoreSchematic: 750,
  scoreMachine: 150,
} as const;

export type VaultStage = 'incoming' | 'locked' | 'surge' | 'open' | 'carried' | 'dropped' | 'extracted' | 'timeout';
export type MachineKind = 'turret' | 'drone' | 'mech';

/** Turrets, drones and the Aegis mech: targets the combat code can shoot, with a little AI of their own. */
export class Machine implements Target {
  hp: number;
  readonly maxHp: number;
  team: SquadId | null = null;
  hackedUntil = 0;
  glitchedUntil = 0;
  yaw: number;
  aimTarget: number | null = null;
  private cooldown = 0;
  private sweepDir = 1;
  /** Drones orbit, the mech patrols. */
  private phase = 0;
  private walkTo: Vec3 | null = null;
  lastHitBy: Fighter | null = null;

  constructor(readonly id: number, readonly kind: MachineKind, public pos: Vec3, private readonly home: Vec3, private readonly roof: Building | null, yaw: number, private readonly ev: VaultEvent) {
    this.maxHp = this.hp = MACHINE[kind].hp;
    this.yaw = yaw;
    this.phase = yaw;
  }

  get alive() { return this.hp > 0; }

  get spheres() {
    const p = this.pos;
    if (this.kind === 'mech') return [{ c: v3(p.x, p.y + 2.2, p.z), r: 1.3 }, { c: v3(p.x, p.y + 3.7, p.z), r: 0.7 }];
    if (this.kind === 'drone') return [{ c: v3(p.x, p.y, p.z), r: 0.7 }];
    return [{ c: v3(p.x, p.y + 1.0, p.z), r: 0.65 }];
  }

  get eye(): Vec3 {
    const p = this.pos;
    return this.kind === 'mech' ? v3(p.x, p.y + 3.7, p.z) : this.kind === 'drone' ? v3(p.x, p.y - 0.8, p.z) : v3(p.x, p.y + 1.3, p.z);
  }

  damage(amount: number, from: Vec3, by: Fighter | null, explosive: boolean): number {
    if (!this.alive) return 0;
    // The mech's front plate turns most of what hits it from ahead.
    if (this.kind === 'mech') {
      const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
      const dx = from.x - this.pos.x, dz = from.z - this.pos.z;
      const l = Math.hypot(dx, dz) || 1;
      if ((fx * dx + fz * dz) / l > 0.5) amount *= explosive ? 0.5 : 0.2;
    }
    const dealt = Math.min(this.hp, amount);
    this.hp -= dealt;
    if (by) this.lastHitBy = by;
    // Shooting a machine draws its attention.
    if (by && by.squad !== this.team) this.aimTarget = by.char.id;
    if (this.hp <= 0) this.ev.machineDown(this, by);
    return dealt;
  }

  /** 30 Hz. */
  update(dt: number, now: number, combat: Combat) {
    if (!this.alive) return;
    if (this.team && now >= this.hackedUntil) this.team = null;
    this.cooldown = Math.max(0, this.cooldown - dt);
    const def = MACHINE[this.kind];

    if (this.kind === 'drone') {
      this.phase += dt * 0.22;
      this.pos = v3(this.home.x + Math.cos(this.phase) * 16, this.home.y + 11, this.home.z + Math.sin(this.phase) * 16);
      // The spotlight: anyone under it is revealed, and a Ghost loses the cloak.
      for (const f of combat.fighters.values()) {
        if (!f.alive || f.squad === this.team) continue;
        const p = feet(f.char);
        if (Math.hypot(p.x - this.pos.x, p.z - this.pos.z) < 8 && this.pos.y > p.y && combat.visible(this.eye, chestOf(f.char))) {
          f.revealedUntil = Math.max(f.revealedUntil, combat.time + 1);
          combat.uncloak(f);
        }
      }
    } else if (this.kind === 'mech' && this.roof && now >= this.glitchedUntil) {
      const b = this.roof;
      if (!this.walkTo || Math.hypot(this.walkTo.x - this.pos.x, this.walkTo.z - this.pos.z) < 1) {
        this.walkTo = v3(b.cx + this.ev.r.range(-b.hx + 4, b.hx - 4), b.height, b.cz + this.ev.r.range(-b.hz + 4, b.hz - 4));
      }
      if (this.aimTarget === null) {
        const dx = this.walkTo.x - this.pos.x, dz = this.walkTo.z - this.pos.z;
        const l = Math.hypot(dx, dz) || 1;
        this.pos = v3(this.pos.x + (dx / l) * 2 * dt, this.pos.y, this.pos.z + (dz / l) * 2 * dt);
        this.turn(Math.atan2(-dx, -dz), 1.5 * dt);
      }
    }

    if (now < this.glitchedUntil) return;
    // Acquire and track. Turrets sweep and only see inside their arc; drones and the mech see all round.
    let target = this.aimTarget !== null ? combat.fighters.get(this.aimTarget) ?? null : null;
    if (target && (!target.alive || target.squad === this.team || !this.canSee(target, combat, def.range))) target = null;
    if (!target) {
      let best = Infinity;
      for (const f of combat.fighters.values()) {
        if (!f.alive || f.squad === this.team) continue;
        const d = dist(this.eye, chestOf(f.char));
        if (d > def.range || d >= best) continue;
        if (this.kind === 'turret' && Math.abs(angleDiff(this.bearing(f), this.yaw)) > 0.6) continue;
        // A cloaked Ghost is only noticed up close.
        if (combat.visibility(f) < 1 && d > 6 && combat.time >= f.revealedUntil) continue;
        if (!combat.visible(this.eye, chestOf(f.char))) continue;
        best = d;
        target = f;
      }
    }
    this.aimTarget = target ? target.char.id : null;
    if (!target) {
      if (this.kind === 'turret') {
        this.yaw = wrap(this.yaw + this.sweepDir * 0.8 * dt);
        if (Math.abs(angleDiff(this.yaw, this.phase)) > 1.4) this.sweepDir = -Math.sign(angleDiff(this.yaw, this.phase));
      }
      return;
    }
    const want = this.bearing(target);
    this.turn(want, def.turn * dt);
    if (Math.abs(angleDiff(want, this.yaw)) > 0.12 || this.cooldown > 0) return;
    this.cooldown = 1 / def.rate;
    const to = chestOf(target.char);
    const d = dist(this.eye, to);
    // Hit chance falls with range and a moving target; misses still show a tracer.
    const p = Math.max(0.1, 0.6 - (d / def.range) * 0.35 - (target.moving ? 0.2 : 0));
    const hit = this.ev.r.chance(p);
    const end = hit ? to : v3(to.x + this.ev.r.range(-1.5, 1.5), to.y + this.ev.r.range(-0.8, 1.2), to.z + this.ev.r.range(-1.5, 1.5));
    combat.fx.push({ k: 'shot', by: -this.id, w: this.kind === 'mech' ? 'kestrel' : 'vektor', from: this.eye, to: end, hit: hit ? 'body' : 'world' });
    if (hit) combat.damage(target, def.damage, 0.3, null, this.eye, 'pve', false, false);
  }

  private bearing(f: Fighter) { const p = feet(f.char); return Math.atan2(-(p.x - this.pos.x), -(p.z - this.pos.z)); }
  private turn(want: number, max: number) { this.yaw = wrap(this.yaw + Math.max(-max, Math.min(max, angleDiff(want, this.yaw)))); }
  private canSee(f: Fighter, combat: Combat, range: number) {
    const c = chestOf(f.char);
    return dist(this.eye, c) <= range * 1.15 && combat.visible(this.eye, c);
  }
}

const MACHINE: Record<MachineKind, { hp: number; range: number; rate: number; damage: number; turn: number }> = {
  turret: { hp: 260, range: 36, rate: 3, damage: 6, turn: 2 },
  drone: { hp: 120, range: 28, rate: 2, damage: 4, turn: 4 },
  mech: { hp: 1200, range: 42, rate: 3, damage: 9, turn: 1.5 },
};

export interface ExtractionZone { pos: Vec3; building: number }

export class VaultEvent {
  stage: VaultStage = 'incoming';
  /** Which landmark roof the vault lands on (building index) and where. */
  readonly vaultBuilding: number;
  readonly vaultPos: Vec3;
  readonly landmark: string;
  decrypt = 0;
  decryptSquad: SquadId | null = null;
  contested = false;
  surgeLeft = 0;
  /** When the vault opened: a short window to choose the Overclock before Interact takes the core. */
  private openedAt = 0;
  overclocked = false;
  openSquad: SquadId | null = null;
  carrier: Fighter | null = null;
  corePos: Vec3;
  readonly zones: ExtractionZone[];
  zonesOpen = false;
  extractLeft: number = EVENT.extractSeconds;
  winner: SquadId | null = null;
  machines: Machine[] = [];
  readonly scores: Record<SquadId, number> = { alpha: 0, bravo: 0, charlie: 0, delta: 0 };
  /** Event news for the HUD: [time, text]. */
  readonly news: { t: number; text: string }[] = [];
  private nextPulse = 0;
  /** When a core lying where nobody can carry it on (the street, a walkway) is recalled to the vault. */
  private recallAt = Infinity;
  time = 0;

  constructor(readonly map: GameMap, private readonly nav: NavGraph, private readonly combat: Combat, readonly r: Rng) {
    const lm = r.pick(map.landmarks);
    this.landmark = lm.name;
    this.vaultBuilding = map.buildings.findIndex((b) => Math.abs(b.cx - lm.top.x) < 1 && Math.abs(b.cz - lm.top.z) < 1);
    this.vaultPos = this.freeNear(lm.top);
    this.corePos = { ...this.vaultPos };
    // Two opposite roofs on the second ring.
    const B = map.buildings;
    const mid = (Math.sqrt(B.length) - 1) / 2;
    const ring2 = B.map((b, i) => ({ b, i })).filter(({ b }) => Math.max(Math.abs(b.col - mid), Math.abs(b.row - mid)) === 2 && (b.col === mid || b.row === mid));
    const first = r.pick(ring2);
    const opposite = ring2.find(({ b }) => b.col === 2 * mid - first.b.col && b.row === 2 * mid - first.b.row) ?? ring2.find((x) => x !== first)!;
    this.zones = [first, opposite].map(({ b, i }) => ({ pos: this.freeNear(v3(b.cx, b.height, b.cz)), building: i }));
    combat.onBreach = (f) => this.breach(f);
    combat.onDeath = (f, by) => { this.scoreKill(by, f); this.died(f); };
  }

  get over() { return this.stage === 'extracted' || this.stage === 'timeout'; }

  /** Half-size of the safe square, centred on the map. */
  gridHalf(t = this.time): number {
    if (t <= EVENT.gridStart) return EVENT.gridFrom;
    if (t >= EVENT.gridEnd) return EVENT.gridTo;
    return EVENT.gridFrom + (EVENT.gridTo - EVENT.gridFrom) * ((t - EVENT.gridStart) / (EVENT.gridEnd - EVENT.gridStart));
  }

  /** Where the Data Core is right now (on the vault, with its carrier, or where it fell). */
  get coreAt(): Vec3 { return this.carrier ? feet(this.carrier.char) : this.corePos; }

  /** One 30 Hz server tick of live time. `inputs` holds each operative's latest buttons. */
  update(dt: number, inputs: Map<number, InputState>) {
    if (this.over) return;
    this.time += dt;
    const t = this.time;
    const fighters = [...this.combat.fighters.values()];
    const pressing = (f: Fighter, k: 'interact' | 'overclock') => f.alive && !!inputs.get(f.char.id)?.[k];

    if (this.stage === 'incoming' && t >= EVENT.crashAt) this.crash();

    if (this.stage === 'locked') {
      // Squads holding Interact at the vault. Two at once: contested, no progress.
      const at = new Set<SquadId>();
      for (const f of fighters) if (pressing(f, 'interact') && dist(feet(f.char), this.vaultPos) <= EVENT.vaultRadius) at.add(f.squad);
      this.contested = at.size > 1;
      if (at.size === 1) {
        const sq = [...at][0]!;
        if (sq !== this.decryptSquad) {
          if (this.decryptSquad && this.decrypt > 0) this.say(`${sq.toUpperCase()} took over the decryption`);
          this.decryptSquad = sq;
          this.decrypt = 0;
        }
        this.decrypt = Math.min(1, this.decrypt + dt / EVENT.decryptSeconds);
        if (this.decrypt >= 1) {
          this.stage = 'open';
          this.openedAt = t;
          this.openSquad = sq;
          this.scores[sq] += EVENT.scoreDecrypt;
          this.say(`${sq.toUpperCase()} cracked the vault`);
        }
      }
    }

    if (this.stage === 'open') {
      for (const f of fighters) {
        if (dist(feet(f.char), this.vaultPos) > EVENT.vaultRadius) continue;
        if (!this.overclocked && f.squad === this.openSquad && pressing(f, 'overclock')) {
          this.stage = 'surge';
          this.surgeLeft = EVENT.overclockSeconds;
          this.overclocked = true;
          this.say(`${f.squad.toUpperCase()} started an Overclock Surge: double payout`);
          break;
        }
        if (pressing(f, 'interact') && t - this.openedAt >= 0.75) { this.take(f); break; }
      }
    } else if (this.stage === 'surge') {
      this.surgeLeft -= dt;
      // The surge broadcasts the squad's position the whole time.
      for (const f of fighters) if (f.squad === this.openSquad && f.alive) f.revealedUntil = Math.max(f.revealedUntil, this.combat.time + 0.5);
      if (this.surgeLeft <= 0) { this.stage = 'open'; this.say('Overclock complete: the Data Core is ready'); }
    } else if (this.stage === 'dropped') {
      if (t >= this.recallAt) {
        // A carrier can't grapple, so a core on the street (or off any roof) could never be carried back up.
        this.corePos = { ...this.vaultPos };
        this.stage = 'open';
        this.openedAt = t;
        this.recallAt = Infinity;
        this.say('The Data Core was recalled to the vault');
        return;
      }
      for (const f of fighters) {
        // Not from the street: a carrier there could never climb back up.
        const reachable = this.nodeOf(this.corePos) !== this.nav.street;
        if (reachable && pressing(f, 'interact') && dist(feet(f.char), this.corePos) <= EVENT.pickupRadius) { this.take(f); break; }
      }
    }

    // A carrier who ends up on the street drops the core there.
    if (this.carrier && this.carrier.char.grounded && this.nodeOf(feet(this.carrier.char)) === this.nav.street) {
      const f = this.carrier;
      this.died(f);
    }
    if (this.carrier) {
      const c = this.carrier;
      c.char.grappleLocked = true;
      if (t >= this.nextPulse) {
        this.nextPulse = t + EVENT.carrierPulseEvery;
        c.revealedUntil = Math.max(c.revealedUntil, this.combat.time + EVENT.carrierPulseShows);
        this.combat.fx.push({ k: 'pulse', by: c.char.id, at: feet(c.char) });
      }
    }

    if (!this.zonesOpen && t >= EVENT.extractOpensAt) this.openZones();
    if (this.zonesOpen && this.carrier) {
      const p = feet(this.carrier.char);
      const inside = this.zones.some((z) => Math.hypot(p.x - z.pos.x, p.z - z.pos.z) <= EVENT.extractRadius && Math.abs(p.y - z.pos.y) < 3);
      if (inside) {
        this.extractLeft -= dt;
        if (this.extractLeft <= 0) {
          this.stage = 'extracted';
          this.winner = this.carrier.squad;
          this.scores[this.winner] += EVENT.payout * (this.overclocked ? 2 : 1);
          this.say(`${this.winner.toUpperCase()} extracted the Data Core`);
          return;
        }
      } else this.extractLeft = EVENT.extractSeconds;
    } else this.extractLeft = EVENT.extractSeconds;

    // The containment grid.
    const half = this.gridHalf();
    if (half < EVENT.gridFrom) {
      for (const f of fighters) {
        if (!f.alive) continue;
        const p = feet(f.char);
        if (Math.abs(p.x) > half || Math.abs(p.z) > half) this.combat.damage(f, EVENT.gridDps * dt, 1, null, p, 'grid', false, false);
      }
    }

    for (const m of this.machines) m.update(dt, t, this.combat);

    if (t >= EVENT.matchSeconds) {
      this.stage = 'timeout';
      this.say('Time: the Data Core was not extracted');
    }
  }

  /** A fighter's latest state was eliminated: drop the core where they fell. Called by Combat. */
  private died(f: Fighter) {
    if (this.carrier !== f) return;
    const fell = f.alive;
    this.carrier = null;
    f.char.grappleLocked = false;
    this.corePos = feet(f.char);
    if (this.corePos.y < 0) this.corePos.y = 0;
    this.stage = 'dropped';
    // On a roof it waits to be picked up; on the street it's recalled to the vault (5 s), on a walkway in 15 s.
    const n = this.nodeOf(this.corePos);
    this.recallAt = n === this.nav.street ? this.time + 5 : n < 0 ? this.time + 15 : Infinity;
    this.extractLeft = EVENT.extractSeconds;
    this.say(`${f.squad.toUpperCase()} ${fell ? 'fell to the street with' : 'dropped'} the Data Core`);
  }

  private take(f: Fighter) {
    this.carrier = f;
    this.stage = 'carried';
    f.char.grappleLocked = true;
    this.nextPulse = this.time;
    this.say(`${f.squad.toUpperCase()} has the Data Core`);
  }

  private openZones() {
    this.zonesOpen = true;
    this.say('Extraction zones are open');
  }

  private crash() {
    this.stage = 'locked';
    this.say(`The Data Vault came down on ${this.landmark}`);
    const b = this.map.buildings[this.vaultBuilding]!;
    let id = 1;
    const inset = 3.5;
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const;
    for (const [sx, sz] of corners.slice(0, 3)) {
      const p = this.freeNear(v3(b.cx + sx * (b.hx - inset), b.height, b.cz + sz * (b.hz - inset)));
      const outward = Math.atan2(-(sx), -(sz)); // look out over the roof edge first
      this.machines.push(new Machine(id++, 'turret', p, p, b, outward, this));
    }
    for (let k = 0; k < 2; k++) this.machines.push(new Machine(id++, 'drone', v3(), this.vaultPos, b, k * Math.PI, this));
    const mp = this.freeNear(v3(b.cx + b.hx * 0.4, b.height, b.cz - b.hz * 0.4));
    this.machines.push(new Machine(id++, 'mech', mp, mp, b, 0, this));
    this.combat.targets = this.machines;
  }

  /** A Netrunner pulse takes over turrets and drones in range for a while and stuns the mech. */
  private breach(f: Fighter) {
    const p = feet(f.char);
    for (const m of this.machines) {
      if (!m.alive || dist(m.pos, p) > 25) continue;
      if (m.kind === 'mech') { m.glitchedUntil = this.time + 4; continue; }
      m.team = f.squad;
      m.hackedUntil = this.time + 12;
      m.aimTarget = null;
    }
  }

  machineDown(m: Machine, by: Fighter | null) {
    const killer = by ?? m.lastHitBy;
    if (killer) {
      this.scores[killer.squad] += m.kind === 'mech' ? EVENT.scoreSchematic : EVENT.scoreMachine;
      if (m.kind === 'mech') this.say(`${killer.squad.toUpperCase()} downed the Aegis mech and took its schematic`);
    }
    this.combat.fx.push({ k: 'boom', at: m.spheres[0]!.c, r: m.kind === 'mech' ? 4 : 2 } as CombatFx);
  }

  scoreKill(by: Fighter | null, victim: Fighter) {
    if (by && by.squad !== victim.squad) this.scores[by.squad] += EVENT.scoreKill;
  }

  private say(text: string) { this.news.push({ t: this.time, text }); if (this.news.length > 20) this.news.shift(); }

  private nodeOf(p: Vec3) { return this.nav.nodeAt(v3(p.x, p.y + FEET_OFFSET, p.z)); }

  /** Nearest open roof point to `p` (the vault and zones sit clear of cover). */
  private freeNear(p: Vec3): Vec3 {
    for (let r = 0; r <= 10; r += 1.5) {
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        const q = v3(p.x + Math.cos(a) * r, p.y, p.z + Math.sin(a) * r);
        if (this.nav.isFree(q, 1.2)) return q;
        if (r === 0) break;
      }
    }
    return { ...p };
  }

  /** Squad standings, best first. */
  standings() { return SQUADS.map((s) => ({ squad: s, score: this.scores[s] })).sort((a, b) => b.score - a.score); }
}

const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const angleDiff = (a: number, b: number) => wrap(a - b);
