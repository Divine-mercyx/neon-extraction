import type RAPIER_NS from '@dimforge/rapier3d-compat';

import { Bot } from './bot';
import { SQUADS, type ClassId, type SquadId } from './constants';
import { generateMap, type GameMap } from './map';
import { NavGraph } from './nav';
import { NET_RATE, packEntity, SIM_DT, STAGING_SECONDS, STEPS_PER_TICK, unpackInput, type Phase, type Roster, type Snapshot, type Welcome } from './net';
import { rng, type Rng } from './rng';
import { idleInput, Sim, type Character, type InputState } from './sim';

/**
 * The authoritative match: 12 slots in four squads of three, humans and bots. Pure logic with no networking, so the
 * Colyseus room, the in-page offline mode and the tests all drive the same code.
 *
 * Phases: `staging` while players join (10 s by default); then `live`, when every slot nobody took is filled with a
 * bot. A player joining a live match takes over a bot's operative; a player leaving hands theirs back to a bot.
 */
export interface MatchOptions { seed?: number; stagingSeconds?: number }
export interface JoinOptions { name?: string; squad?: SquadId; classId?: ClassId }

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
  occupant: Occupant;
  name: string;
  char: Character | null;
  bot: Bot | null;
  queue: InputState[];
  nextSeq: number; // seq of queue[0]
  lastSeq: number; // last applied
  tokens: number;
  lastInput: InputState;
  dropped: number;
  /** Inputs actually simulated (dropped ones excluded). */
  applied: number;
}

interface SquadBrain { objective: number; until: number }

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

  constructor(R: typeof RAPIER_NS, opts: MatchOptions = {}) {
    const seed = opts.seed ?? 1337;
    this.r = rng(seed ^ 0x5eed);
    this.map = generateMap(seed);
    this.sim = new Sim(R, this.map);
    this.nav = new NavGraph(this.map);
    this.stagingTicks = Math.round((opts.stagingSeconds ?? STAGING_SECONDS) * NET_RATE);
    let i = 0;
    for (const squad of SQUADS) {
      for (let k = 0; k < 3; k++) {
        this.slots.push({ index: i++, squad, squadIndex: k, classId: SLOT_CLASSES[k]!, occupant: 'empty', name: '', char: null, bot: null, queue: [], nextSeq: 0, lastSeq: -1, tokens: 0, lastInput: idleInput(), dropped: 0, applied: 0 });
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
    if (pick.char) pick.char.classId = pick.classId;
    else pick.char = this.spawn(pick);
    pick.bot = null;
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
      if (s.char) this.sim.removeCharacter(s.char);
      s.char = null;
      s.occupant = 'empty';
      s.classId = SLOT_CLASSES[s.squadIndex]!;
    } else {
      s.occupant = 'bot';
      s.bot = new Bot(s.char!, this.sim, this.nav, rng(this.r.int(1, 1e9)), s.lastInput.yaw);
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

    for (const s of this.slots) {
      if (s.occupant !== 'human' || !s.char) continue;
      s.tokens = Math.min(MAX_TOKENS, s.tokens + STEPS_PER_TICK);
      const n = Math.min(s.queue.length, Math.floor(s.tokens));
      for (let k = 0; k < n; k++) {
        const i = s.queue.shift()!;
        this.sim.stepCharacter(s.char, i, SIM_DT);
        s.lastInput = i;
        s.lastSeq++;
        s.applied++;
      }
      s.tokens -= n;
    }

    if (this.phase === 'live') {
      this.updateSquads();
      for (let step = 0; step < STEPS_PER_TICK; step++) {
        for (const s of this.slots) {
          if (s.occupant !== 'bot' || !s.bot || !s.char) continue;
          const input = s.bot.think(this.squadContext(s));
          s.lastInput = input;
          this.sim.stepCharacter(s.char, input, SIM_DT);
        }
      }
    }
  }

  snapshot(index: number): Snapshot {
    const s = this.slots[index];
    const e: number[] = [];
    for (const o of this.slots) {
      if (!o.char) continue;
      const c = o.char;
      packEntity(e, { id: c.id, pos: c.pos, yaw: o.bot ? o.bot.yaw : o.lastInput.yaw, pitch: o.bot ? o.bot.pitch : o.lastInput.pitch, mode: c.mode, grounded: c.grounded, anchor: c.grappleAnchor });
    }
    return { t: this.tick, a: s?.lastSeq ?? -1, me: s?.occupant === 'human' && s.char ? this.sim.getState(s.char) : null, e };
  }

  welcome(index: number): Welcome {
    const s = this.slots[index]!;
    return { seed: this.seed, slot: index, squad: s.squad, classId: s.classId, charId: s.char!.id, tick: this.tick };
  }

  roster(): Roster {
    return {
      phase: this.phase,
      stagingLeft: this.phase === 'staging' ? Math.max(0, (this.stagingTicks - this.tick) / NET_RATE) : 0,
      slots: this.slots.map((s) => ({ slot: s.index, squad: s.squad, classId: s.classId, charId: s.char?.id ?? null, name: s.name, bot: s.occupant === 'bot' })),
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
      s.name = botName(s);
    }
    this.rosterVersion++;
  }

  private spawn(s: Slot): Character {
    const sp = this.map.spawns.find((x) => x.squad === s.squad)!;
    return this.sim.addCharacter(sp.points[s.squadIndex]!, s.classId);
  }

  private spawnYaw(s: Slot) { return this.map.spawns.find((x) => x.squad === s.squad)!.yaw; }

  private updateSquads() {
    const now = this.tick / NET_RATE;
    for (const sq of SQUADS) {
      let brain = this.squads.get(sq);
      if (!brain || now >= brain.until) {
        const taken = new Set([...this.squads.values()].map((b) => b.objective));
        const options = this.objectives.filter((o) => !taken.has(o));
        brain = { objective: this.r.pick(options.length ? options : this.objectives), until: now + this.r.range(45, 75) };
        this.squads.set(sq, brain);
      }
    }
  }

  private squadContext(s: Slot) {
    const mates = this.slots.filter((o) => o.squad === s.squad && o !== s && o.char);
    const leaderSlot = mates.concat(s).filter((o) => o.char).sort((a, b) => rank(a) - rank(b))[0]!;
    return {
      objective: this.squads.get(s.squad)!.objective,
      leader: leaderSlot === s ? null : leaderSlot.char,
      mates: mates.map((o) => o.char!),
    };
  }
}

/** Humans lead their squad; otherwise the lowest slot does. */
const rank = (s: Slot) => (s.occupant === 'human' ? 0 : 10) + s.squadIndex;
const botName = (s: Slot) => `${s.squad.toUpperCase()}-${['K', 'V', 'R'][s.squadIndex]}${s.index + 1} [AI]`;
