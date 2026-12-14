import type RAPIER_NS from '@dimforge/rapier3d-compat';

import { Bot } from './bot';
import { CLASS_PRIMARY, Combat, feet, type Fighter } from './combat';
import { NO_LOADOUT, SKIN_IDS, type Loadout, type SkinId } from './loadout';
import { CLASSES, FEET_OFFSET, SQUADS, type ClassId, type SquadId } from './constants';
import { EVENT, VaultEvent } from './event';
import { Gunner } from './gunner';
import { generateMap, type GameMap } from './map';
import { NavGraph } from './nav';
import {
  FLAG_ALIVE, FLAG_CARRIER, FLAG_CLOAK, FLAG_GLITCHED, FLAG_RELOADING, FLAG_REVEALED, FLAG_SHIELD, NET_RATE, packEntity, SIM_DT, STAGING_SECONDS,
  STEPS_PER_TICK, unpackInput, type MyCombat, type Phase, type Roster, type Snapshot, type Welcome, type WorldState,
} from './net';
import type { CombatFx } from './combat';
import { rng, type Rng } from './rng';
import { idleInput, Sim, type Character, type InputState } from './sim';
import { v3, type Vec3 } from './vec';

/**
 * The authoritative match: 12 slots in four squads of three, humans and bots. Pure logic with no networking, so the
 * Colyseus room, the in-page offline mode and the tests all drive the same code.
 *
 * Phases: `staging` while players join (10 s by default); then `live`, when every slot nobody took is filled with a
 * bot. A player joining a live match takes over a bot's operative; a player leaving hands theirs back to a bot.
 */
export interface MatchOptions { seed?: number; stagingSeconds?: number; resultsSeconds?: number }
export interface JoinOptions { name?: string; squad?: SquadId; classId?: ClassId; loadout?: Loadout; skin?: SkinId }

const SLOT_CLASSES: ClassId[] = ['enforcer', 'netrunner', 'ghost'];
/** Inputs a client may bank (0.5 s): enough to ride out jitter, not enough to speed-hack. */
const MAX_TOKENS = 30;
const MAX_QUEUE = 45;

type Occupant = 'empty' | 'human' | 'bot';

interface Slot {
  index: number;
  squad: SquadId;
  squadIndex: number;
  classId: ClassId;
  loadout: Loadout;
  skin: SkinId;
  occupant: Occupant;
  name: string;
  char: Character | null;
  fighter: Fighter | null;
  bot: Bot | null;
  gunner: Gunner | null;
  queue: InputState[];
  nextSeq: number; // seq of queue[0]
  lastSeq: number; // last applied
  tokens: number;
  lastInput: InputState;
  dropped: number;
  /** Inputs actually simulated (dropped ones excluded). */
  applied: number;
}

interface SquadBrain { objective: number; until: number; overclock: boolean }

export class Match {
  readonly map: GameMap;
  readonly sim: Sim;
  readonly nav: NavGraph;
  readonly slots: Slot[] = [];
  phase: Phase = 'staging';
  tick = 0;
  /** Bumped whenever the roster changes, so the room knows to resend it. */
  rosterVersion = 0;
  private readonly r: Rng;
  private readonly stagingTicks: number;
  private readonly squads = new Map<SquadId, SquadBrain>();
  private readonly objectives: number[];
  readonly combat: Combat;
  event: VaultEvent | null = null;
  /** Combat effects of the last tick, sent with every snapshot. */
  private tickFx: CombatFx[] = [];
  private resultsLeft = 0;
  private readonly resultsSeconds: number;
  /** Finished matches since the room opened. */
  matches = 0;

  constructor(R: typeof RAPIER_NS, opts: MatchOptions = {}) {
    const seed = opts.seed ?? 1337;
    this.r = rng(seed ^ 0x5eed);
    this.map = generateMap(seed);
    this.sim = new Sim(R, this.map);
    this.nav = new NavGraph(this.map);
    this.stagingTicks = Math.round((opts.stagingSeconds ?? STAGING_SECONDS) * NET_RATE);
    this.resultsSeconds = opts.resultsSeconds ?? 15;
    this.combat = new Combat(this.sim, rng(seed ^ 0xc0b), NET_RATE);
    this.combat.redeployPoint = (f) => this.redeployPoint(f);
    let i = 0;
    for (const squad of SQUADS) {
      for (let k = 0; k < 3; k++) {
        this.slots.push({ index: i++, squad, squadIndex: k, classId: SLOT_CLASSES[k]!, loadout: NO_LOADOUT, skin: SKIN_IDS[(i * 3) % SKIN_IDS.length]!, occupant: 'empty', name: '', char: null, fighter: null, bot: null, gunner: null, queue: [], nextSeq: 0, lastSeq: -1, tokens: 0, lastInput: idleInput(), dropped: 0, applied: 0 });
      }
    }
    // Objectives for M2 are the three central landmarks and the roofs around them (the vault lands on one in M3).
    const B = this.map.buildings;
    this.objectives = B.map((_, j) => j).filter((j) => {
      const b = B[j]!;
      return Math.max(Math.abs(b.col - 4), Math.abs(b.row - 4)) <= 2;
    });
    if (this.stagingTicks <= 0) this.goLive();
  }

  get seed() { return this.map.seed; }

  /** Seat a player. Returns the slot index, or null if the match is full. */
  join(opts: JoinOptions = {}): number | null {
    const want: Occupant = this.phase === 'staging' ? 'empty' : 'bot';
    const free = this.slots.filter((s) => s.occupant === want);
    if (free.length === 0) return null;
    const humans = (sq: SquadId) => this.slots.filter((s) => s.squad === sq && s.occupant === 'human').length;
    // Fill squads with humans first, so players end up together; honour a requested squad if it has room.
    const pick = free.find((s) => s.squad === opts.squad) ?? [...free].sort((a, b) => humans(b.squad) - humans(a.squad) || a.index - b.index)[0]!;
    pick.occupant = 'human';
    pick.name = (opts.name ?? '').slice(0, 16) || `Operative ${pick.index + 1}`;
    if (opts.classId && SLOT_CLASSES.includes(opts.classId)) pick.classId = opts.classId;
    pick.loadout = opts.loadout ?? NO_LOADOUT;
    pick.skin = opts.skin ?? 'standard';
    if (pick.char) this.combat.refit(pick.fighter!, pick.classId, CLASS_PRIMARY[pick.classId], pick.loadout);
    else pick.char = this.spawn(pick);
    pick.bot = null;
    pick.gunner = null;
    pick.queue = [];
    pick.nextSeq = 0;
    pick.lastSeq = -1;
    pick.tokens = 0;
    pick.lastInput = idleInput(this.spawnYaw(pick));
    this.rosterVersion++;
    return pick.index;
  }

  leave(index: number) {
    const s = this.slots[index];
    if (!s || s.occupant !== 'human') return;
    s.queue = [];
    if (this.phase === 'staging') {
      if (s.char) { this.sim.removeCharacter(s.char); this.combat.remove(s.char.id); }
      s.char = null;
      s.fighter = null;
      s.occupant = 'empty';
      s.classId = SLOT_CLASSES[s.squadIndex]!;
    } else {
      s.occupant = 'bot';
      s.bot = new Bot(s.char!, this.sim, this.nav, rng(this.r.int(1, 1e9)), s.lastInput.yaw);
      s.gunner = new Gunner(s.fighter!, this.combat, rng(this.r.int(1, 1e9)));
    }
    s.name = s.occupant === 'bot' ? botName(s) : '';
    this.rosterVersion++;
  }

  /** Queue a batch of inputs from a player. Out-of-order or repeated inputs are skipped. */
  input(index: number, firstSeq: unknown, packed: unknown) {
    const s = this.slots[index];
    if (!s || s.occupant !== 'human' || typeof firstSeq !== 'number' || !Number.isInteger(firstSeq) || !Array.isArray(packed)) return;
    let expected = s.lastSeq + 1 + s.queue.length;
    for (let k = 0; k < packed.length && k < 600; k++) {
      const seq = firstSeq + k;
      if (seq < expected) continue; // already have it
      if (seq > expected) break; // a gap (WebSocket is ordered and reliable, so this means a bad client)
      const i = unpackInput(packed[k]);
      if (!i) break;
      if (s.queue.length >= MAX_QUEUE) {
        // A client that stalled and is catching up: skip its oldest inputs (they count as applied, so the sequence
        // stays whole). Its next snapshot carries the true state and prediction corrects to it.
        s.queue.shift();
        s.lastSeq++;
        s.dropped++;
      }
      s.queue.push(i);
      expected++;
    }
  }

  /** One 30 Hz server tick. */
  update() {
    this.tick++;
    if (this.phase === 'staging' && (this.tick >= this.stagingTicks || this.slots.every((s) => s.occupant === 'human'))) this.goLive();
    const live = this.phase === 'live';

    for (const s of this.slots) {
      if (s.occupant !== 'human' || !s.char) continue;
      s.tokens = Math.min(MAX_TOKENS, s.tokens + STEPS_PER_TICK);
      const n = Math.min(s.queue.length, Math.floor(s.tokens));
      for (let k = 0; k < n; k++) {
        const i = s.queue.shift()!;
        this.sim.stepCharacter(s.char, this.movable(s, i), SIM_DT);
        if (live) this.combat.step(s.fighter!, i, SIM_DT, i.viewTick);
        s.lastInput = i;
        s.lastSeq++;
        s.applied++;
      }
      s.tokens -= n;
    }

    if (live) {
      this.updateSquads();
      for (let step = 0; step < STEPS_PER_TICK; step++) {
        for (const s of this.slots) {
          if (s.occupant !== 'bot' || !s.bot || !s.char) continue;
          const f = s.fighter!;
          let input: InputState;
          if (!f.alive) input = { ...idleInput(s.lastInput.yaw), pitch: s.lastInput.pitch };
          else {
            const ctx = this.squadContext(s);
            const move = s.bot.think(ctx);
            input = s.gunner!.apply(move, { event: this.event, mates: this.mates(s), busy: s.bot.busy, holding: s.bot.holding || !!ctx.post }, SIM_DT);
            this.objectiveButtons(s, input, ctx.post ?? null);
          }
          s.lastInput = input;
          this.sim.stepCharacter(s.char, input, SIM_DT);
          this.combat.step(f, input, SIM_DT, this.tick);
        }
        this.combat.update(SIM_DT);
      }
      const inputs = new Map<number, InputState>();
      for (const s of this.slots) if (s.char) inputs.set(s.char.id, s.lastInput);
      this.event!.update(1 / NET_RATE, inputs);
      if (this.event!.over) {
        this.phase = 'results';
        this.resultsLeft = this.resultsSeconds;
        this.matches++;
        this.rosterVersion++;
      }
    } else if (this.phase === 'results') {
      this.resultsLeft -= 1 / NET_RATE;
      if (this.resultsLeft <= 0) this.restart();
    }
    this.combat.record(this.tick);
    this.tickFx = this.combat.fx.splice(0);
  }

  /** Eliminated operatives don't move (but keep looking around). */
  private movable(s: Slot, i: InputState): InputState {
    return s.fighter && !s.fighter.alive && this.phase !== 'staging' ? { ...idleInput(i.yaw), pitch: i.pitch } : i;
  }

  snapshot(index: number): Snapshot {
    const s = this.slots[index];
    const e: number[] = [];
    for (const o of this.slots) {
      if (!o.char || !o.fighter) continue;
      const c = o.char;
      const f = o.fighter;
      const flags = (f.alive ? FLAG_ALIVE : 0) | (f.classId === 'enforcer' && f.abilityLeft > 0 ? FLAG_SHIELD : 0)
        | (f.classId === 'ghost' && f.abilityLeft > 0 ? FLAG_CLOAK : 0) | (this.event?.carrier === f ? FLAG_CARRIER : 0)
        | (this.combat.time < f.revealedUntil ? FLAG_REVEALED : 0) | (this.combat.time < f.glitchedUntil ? FLAG_GLITCHED : 0)
        | (f.reloadLeft > 0 ? FLAG_RELOADING : 0);
      packEntity(e, {
        id: c.id, pos: c.pos, yaw: o.lastInput.yaw, pitch: o.lastInput.pitch, mode: c.mode, grounded: c.grounded, anchor: c.grappleAnchor,
        hp: f.hp, armor: f.armor, flags, weapon: f.weapons[0], thumperOut: f.slot === 1,
      });
    }
    const me = s?.occupant === 'human' && s.char ? this.sim.getState(s.char) : null;
    return { t: this.tick, a: s?.lastSeq ?? -1, me, e, c: s?.fighter && s.occupant === 'human' ? this.myCombat(s.fighter) : null, w: this.world(), fx: this.tickFx };
  }

  private myCombat(f: Fighter): MyCombat {
    return {
      alive: f.alive, redeploy: f.alive ? 0 : Math.max(0, f.redeployAt - this.combat.time), hp: f.hp, armor: f.armor, maxHp: CLASSES[f.classId].hp, maxArmor: f.maxArmor, weapons: f.weapons, slot: f.slot,
      ammo: f.ammo, reserve: f.reserve, reload: f.reloadLeft, charge: f.chargeLeft, ability: f.abilityLeft, cooldown: f.abilityCooldown,
      glitched: this.combat.time < f.glitchedUntil, carrier: this.event?.carrier === f, kills: f.stats.kills, deaths: f.stats.deaths, shots: f.stats.shots, hits: f.stats.hits,
    };
  }

  /** The event block of a snapshot (shared by every player). */
  world(): WorldState | null {
    const ev = this.event;
    if (!ev) return null;
    const round = (p: Vec3) => v3(Math.round(p.x * 100) / 100, Math.round(p.y * 100) / 100, Math.round(p.z * 100) / 100);
    return {
      time: ev.time, stage: ev.stage, landmark: ev.landmark, vault: ev.vaultPos, decrypt: ev.decrypt, decryptSquad: ev.decryptSquad, contested: ev.contested,
      surge: Math.max(0, ev.surgeLeft), overclocked: ev.overclocked, openSquad: ev.openSquad, core: round(ev.coreAt), carrier: ev.carrier?.char.id ?? null,
      zones: ev.zones.map((z) => z.pos), zonesOpen: ev.zonesOpen, extract: ev.extractLeft, grid: ev.gridHalf(),
      machines: ev.machines.map((m) => ({ id: m.id, kind: m.kind, pos: round(m.pos), yaw: Math.round(m.yaw * 1000) / 1000, hp: Math.ceil(m.hp), max: m.maxHp, team: m.team })),
      grenades: this.combat.grenades.map((g) => ({ id: g.id, pos: round(g.pos) })),
      scores: { ...ev.scores }, news: ev.news.slice(-5), winner: ev.winner,
      results: this.phase === 'results' ? Math.max(0, this.resultsLeft) : 0, left: Math.max(0, EVENT.matchSeconds - ev.time),
    };
  }

  welcome(index: number): Welcome {
    const s = this.slots[index]!;
    return { seed: this.seed, slot: index, squad: s.squad, classId: s.classId, charId: s.char!.id, tick: this.tick };
  }

  roster(): Roster {
    return {
      phase: this.phase,
      stagingLeft: this.phase === 'staging' ? Math.max(0, (this.stagingTicks - this.tick) / NET_RATE) : 0,
      slots: this.slots.map((s) => ({ slot: s.index, squad: s.squad, classId: s.classId, charId: s.char?.id ?? null, name: s.name, bot: s.occupant === 'bot', skin: s.skin })),
    };
  }

  humans() { return this.slots.filter((s) => s.occupant === 'human').length; }

  private goLive() {
    this.phase = 'live';
    for (const s of this.slots) {
      if (s.occupant !== 'empty') continue;
      s.occupant = 'bot';
      s.char = this.spawn(s);
      s.bot = new Bot(s.char, this.sim, this.nav, rng(this.r.int(1, 1e9)), this.spawnYaw(s));
      s.gunner = new Gunner(s.fighter!, this.combat, rng(this.r.int(1, 1e9)));
      s.name = botName(s);
    }
    this.event = new VaultEvent(this.map, this.nav, this.combat, rng(this.r.int(1, 1e9)));
    this.squads.clear();
    this.rosterVersion++;
  }

  /** After the results screen: everyone back to their spawn roof, fresh loadouts, a new vault. */
  private restart() {
    for (const s of this.slots) {
      if (!s.char || !s.fighter) continue;
      const sp = this.map.spawns.find((x) => x.squad === s.squad)!;
      const p = sp.points[s.squadIndex]!;
      this.sim.setState(s.char, { ...this.sim.getState(s.char), pos: v3(p.x, p.y + FEET_OFFSET + 0.05, p.z), vel: v3(), mode: 'air', grounded: false, grappleAnchor: null, grappleTime: 0, grappleLocked: false });
      this.combat.revive(s.fighter);
      s.fighter.stats = { kills: 0, deaths: 0, damage: 0, shots: 0, hits: 0 };
      if (s.occupant === 'bot') {
        s.bot = new Bot(s.char, this.sim, this.nav, rng(this.r.int(1, 1e9)), sp.yaw);
        s.gunner = new Gunner(s.fighter, this.combat, rng(this.r.int(1, 1e9)));
      }
    }
    this.combat.grenades.length = 0;
    this.event = new VaultEvent(this.map, this.nav, this.combat, rng(this.r.int(1, 1e9)));
    this.squads.clear();
    this.phase = 'live';
    this.rosterVersion++;
  }

  private spawn(s: Slot): Character {
    const sp = this.map.spawns.find((x) => x.squad === s.squad)!;
    const c = this.sim.addCharacter(sp.points[s.squadIndex]!, s.classId);
    s.fighter = this.combat.add(c, s.squad, CLASS_PRIMARY[s.classId], s.loadout);
    return c;
  }

  private spawnYaw(s: Slot) { return this.map.spawns.find((x) => x.squad === s.squad)!.yaw; }

  /**
   * Where an eliminated operative comes back: the outermost roof on its squad's side of the map that is still
   * well inside the containment grid (never the vault roof), so a redeploy is a fresh approach, not a free respawn
   * on the objective.
   */
  private redeployPoint(f: Fighter): Vec3 {
    const sp = this.map.spawns.find((x) => x.squad === f.squad)!;
    const half = this.event ? this.event.gridHalf(this.event.time + 20) : 200;
    const B = this.map.buildings;
    const home = B[this.nav.nodeAt(v3(sp.points[0]!.x, sp.points[0]!.y + FEET_OFFSET, sp.points[0]!.z))];
    const mid = (Math.sqrt(B.length) - 1) / 2;
    const dc = home ? Math.sign(home.col - mid) : 0;
    const dr = home ? Math.sign(home.row - mid) : 0;
    for (let ring = 4; ring >= 1; ring--) {
      const i = B.findIndex((b) => b.col === mid + dc * ring && b.row === mid + dr * ring);
      const b = B[i];
      if (!b || i === this.event?.vaultBuilding) continue;
      if (Math.max(Math.abs(b.cx) + b.hx, Math.abs(b.cz) + b.hz) > half - 4) continue;
      const k = this.slots.find((s) => s.fighter === f)?.squadIndex ?? 0;
      for (const o of [0, 3, -3, 6, -6]) {
        const p = v3(b.cx + (dr !== 0 ? o + (k - 1) * 2 : 0), b.height, b.cz + (dc !== 0 ? o + (k - 1) * 2 : 0));
        if (this.nav.isFree(p)) return p;
      }
      return v3(b.cx, b.height, b.cz);
    }
    return feet(f.char);
  }

  private updateSquads() {
    const now = this.tick / NET_RATE;
    const ev = this.event;
    const nodeOf = (p: Vec3) => this.nav.nodeAt(v3(p.x, p.y + FEET_OFFSET, p.z));
    for (const sq of SQUADS) {
      let brain = this.squads.get(sq);
      if (!brain || now >= brain.until) {
        const taken = new Set([...this.squads.values()].map((b) => b.objective));
        const options = this.objectives.filter((o) => !taken.has(o));
        brain = { objective: this.r.pick(options.length ? options : this.objectives), until: now + this.r.range(45, 75), overclock: this.r.chance(0.35) };
        this.squads.set(sq, brain);
      }
      if (!ev) continue;
      // The vault event drives the objective once it's announced.
      if (ev.carrier) {
        if (ev.carrier.squad === sq) brain.objective = this.nearestZone(ev.carrier).building;
        else {
          const n = nodeOf(feet(ev.carrier.char));
          if (n >= 0 && n !== this.nav.street) brain.objective = n;
        }
      } else if (ev.stage === 'dropped') {
        const n = nodeOf(ev.corePos);
        brain.objective = n >= 0 ? n : ev.vaultBuilding;
      } else if (ev.time > EVENT.crashAt - 25 && !ev.over) brain.objective = ev.vaultBuilding;
    }
  }

  private nearestZone(f: Fighter) {
    const p = feet(f.char);
    const ev = this.event!;
    return ev.zones.reduce((a, b) => (Math.hypot(b.pos.x - p.x, b.pos.z - p.z) < Math.hypot(a.pos.x - p.x, a.pos.z - p.z) ? b : a));
  }

  /** The bot of a squad who works the objective: the carrier, else the one nearest to it. */
  private worker(sq: SquadId, at: Vec3): Slot | null {
    let best: Slot | null = null;
    let bestD = Infinity;
    for (const o of this.slots) {
      if (o.squad !== sq || o.occupant !== 'bot' || !o.fighter?.alive) continue;
      const d = Math.hypot(feet(o.char!).x - at.x, feet(o.char!).z - at.z);
      if (d < bestD) { bestD = d; best = o; }
    }
    return best;
  }

  /** The spot this bot must stand on for the event, if any. */
  private post(s: Slot): Vec3 | null {
    const ev = this.event;
    if (!ev || ev.over || !s.fighter?.alive) return null;
    if (ev.carrier === s.fighter) return this.nearestZone(s.fighter).pos;
    if (ev.carrier) return null;
    const at = ev.stage === 'dropped' ? ev.corePos : ev.stage === 'locked' || ev.stage === 'open' || ev.stage === 'surge' ? ev.vaultPos : null;
    if (!at || (ev.stage === 'surge' && ev.openSquad !== s.squad)) return null;
    return this.worker(s.squad, at) === s ? at : null;
  }

  /** Interact and Overclock for a bot standing on its post. */
  private objectiveButtons(s: Slot, input: InputState, post: Vec3 | null) {
    const ev = this.event;
    input.interact = false;
    input.overclock = false;
    if (!ev || !post || !s.char) return;
    const d = Math.hypot(feet(s.char).x - post.x, feet(s.char).z - post.z);
    if (d > 2.2 || Math.abs(feet(s.char).y - post.y) > 2.5) return;
    if (ev.stage === 'open' && ev.openSquad === s.squad && !ev.overclocked && this.squads.get(s.squad)?.overclock && this.mates(s).some((m) => m.alive)) input.overclock = true;
    else input.interact = ev.stage === 'locked' || ev.stage === 'open' || ev.stage === 'dropped';
  }

  private mates(s: Slot): Fighter[] {
    return this.slots.filter((o) => o.squad === s.squad && o !== s && o.fighter).map((o) => o.fighter!);
  }

  private squadContext(s: Slot) {
    const mates = this.slots.filter((o) => o.squad === s.squad && o !== s && o.char && o.fighter?.alive);
    const leaderSlot = mates.concat(s).sort((a, b) => this.rank(a) - this.rank(b))[0]!;
    const post = this.post(s);
    const brain = this.squads.get(s.squad)!;
    const nodeOf = (p: Vec3) => this.nav.nodeAt(v3(p.x, p.y + FEET_OFFSET, p.z));
    const postNode = post ? nodeOf(post) : -1;
    return {
      objective: post && postNode >= 0 ? postNode : brain.objective,
      leader: leaderSlot === s ? null : leaderSlot.char,
      mates: mates.map((o) => o.char!),
      post: post && postNode >= 0 ? post : null,
    };
  }

  /** Humans lead their squad; the Data Core carrier leads a squad of bots; otherwise the lowest slot does. */
  private rank(s: Slot) { return (s.occupant === 'human' ? 0 : 10) + (this.event?.carrier === s.fighter ? -5 : 0) + s.squadIndex; }
}

const botName = (s: Slot) => `${s.squad.toUpperCase()}-${['K', 'V', 'R'][s.squadIndex]}${s.index + 1} [AI]`;
