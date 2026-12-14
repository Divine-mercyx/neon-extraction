import { EYE_HEIGHT, FEET_OFFSET } from './constants';
import type { NavEdge, NavGraph } from './nav';
import type { Rng } from './rng';
import { idleInput, type Character, type InputState, type Sim } from './sim';
import { forwardXZ, v3, type Vec3 } from './vec';

/**
 * Tactical AI operative. Bots press the same buttons as players (an InputState per 60 Hz step), so they move under
 * exactly the same physics, speeds and cooldowns.
 *
 * Behaviour is a small utility tree: every quarter second each state is scored and the best one runs.
 *  - advance: path across the roofs to the squad objective (the leader) or to the leader's roof (followers).
 *  - regroup: a follower more than 20 m from its leader goes straight back to it.
 *  - wait:    the leader holds while a squadmate is more than 20 m behind.
 *  - hold:    at the objective, move between positions near it.
 * Combat states (cover & suppress, ability synergy, escort) arrive with weapons in Milestone 3.
 */
export type BotState = 'advance' | 'regroup' | 'wait' | 'hold';

export interface SquadContext {
  /** Node the bot should end up on. */
  objective: number;
  /** The squad leader's character (a human if the squad has one), or null if this bot leads. */
  leader: Character | null;
  /** Squadmates, excluding this bot. */
  mates: Character[];
  /** A spot this bot should stand on (the vault, the dropped core, an extraction zone); it leads itself there. */
  post?: Vec3 | null;
}

export interface BotStats {
  ticks: number;
  stateTicks: Record<BotState, number>;
  streetTicks: number;
  visited: Set<number>;
  grappleTries: number;
  grappleHits: number;
  edgeFailures: number;
  edgesDone: number;
  stuckEvents: number;
  cohesiveTicks: number; // ticks within 20 m of the leader (followers only)
  followerTicks: number;
}

const TURN_RATE = 9; // rad/s, so bots turn like a person on a mouse rather than snapping
const COHESION = 20;
const DT = 1 / 60;

type Phase = 'approach' | 'aim' | 'hop' | 'fly' | 'cross' | 'vault';

export class Bot {
  state: BotState = 'advance';
  yaw: number;
  pitch = 0;
  readonly stats: BotStats = {
    ticks: 0, stateTicks: { advance: 0, regroup: 0, wait: 0, hold: 0 }, streetTicks: 0, visited: new Set(),
    grappleTries: 0, grappleHits: 0, edgeFailures: 0, edgesDone: 0, stuckEvents: 0, cohesiveTicks: 0, followerTicks: 0,
  };

  private time = 0;
  private nextThink = 0;
  private plan: NavEdge[] = [];
  private planTarget = -2;
  private phase: Phase = 'approach';
  private phaseTime = 0;
  private tries = 0;
  private holdPoint: Vec3 | null = null;
  private holdUntil = 0;
  private lastNode = -1;
  private penalties = new Map<NavEdge, number>();
  private progress = { at: v3(), time: 0 };
  private unstick = { until: 0, dir: 1, jump: false };
  private jumpToggle = false;
  private flyChecked = false;
  private leaderRoof = -1;
  private waitSince = -1;
  /** Leader only: distance to the furthest squadmate; the leader walks instead of sprinting when they trail. */
  private squadSpread = 0;
  private lastPos: Vec3;
  private rejoinUntil = 0;

  constructor(readonly c: Character, private readonly sim: Sim, private readonly nav: NavGraph, private readonly r: Rng, yaw = 0) {
    this.yaw = yaw;
    this.lastPos = { ...c.pos };
  }

  /** Mid-grapple or lining one up: the gunner must leave the aim alone. */
  get busy() {
    return this.c.mode === 'grapple' || (this.plan.length > 0 && (this.phase === 'aim' || this.phase === 'hop' || this.phase === 'fly'));
  }

  /** At its post (or holding around the objective), as opposed to travelling. */
  get holding() { return this.plan.length === 0; }

  /** For tests and the debug overlay. */
  debug() {
    return { state: this.state, phase: this.phase, node: this.lastNode, target: this.planTarget, plan: this.plan.map((e) => `${e.kind}:${e.from}>${e.to}`).join(' ') };
  }

  /** One 60 Hz step of decisions; returns the buttons to press this step. */
  think(ctx: SquadContext): InputState {
    const c = this.c;
    this.time += DT;
    this.stats.ticks++;
    const node = this.nav.nodeAt(c.pos);
    if (node >= 0) this.lastNode = node;
    if (node === this.nav.street) this.stats.streetTicks++;
    if (node >= 0 && node !== this.nav.street) this.stats.visited.add(node);
    // A redeploy teleports the bot: give it time to rejoin before cohesion counts again.
    if (dist(c.pos, this.lastPos) > 10) this.rejoinUntil = this.time + 25;
    this.lastPos = { ...c.pos };
    if (ctx.leader && !ctx.post && this.time >= this.rejoinUntil) {
      this.stats.followerTicks++;
      if (dist(c.pos, ctx.leader.pos) <= COHESION) this.stats.cohesiveTicks++;
    }

    if (this.time >= this.nextThink) {
      this.nextThink = this.time + 0.25;
      this.state = this.choose(ctx);
    }
    this.stats.stateTicks[this.state]++;

    // Arrived over the current edge (the walk may have carried us across before its phases finished).
    if (this.plan.length > 0 && this.plan[0]!.to === node && c.grounded) this.edgeDone();
    const target = this.targetNode(ctx);
    // Mid-edge (in the air, on a grapple, crossing a walkway) we finish the move before re-planning.
    const committed = this.phase === 'fly' || this.phase === 'vault' || c.mode === 'grapple';
    if (!committed && this.lastNode >= 0 && (target !== this.planTarget || this.plan.length === 0 || this.plan[0]!.from !== this.lastNode)) {
      if (this.lastNode !== target) this.replan(target);
      else { this.plan = []; this.planTarget = target; }
    }

    if (this.plan.length > 0) return this.followEdge(this.plan[0]!);
    // Arrived: hold near the leader or around the objective.
    return this.holdAround(ctx);
  }

  private choose(ctx: SquadContext): BotState {
    const c = this.c;
    const scores: Record<BotState, number> = { advance: 0.5, regroup: 0, wait: 0, hold: 0.2 };
    if (ctx.post) return this.lastNode === ctx.objective ? 'hold' : 'advance';
    if (ctx.leader) {
      const d = dist(c.pos, ctx.leader.pos);
      if (d > COHESION) scores.regroup = 0.6 + (d - COHESION) / 40;
      const leaderNode = this.nav.nodeAt(ctx.leader.pos);
      if (leaderNode >= 0 && leaderNode === this.lastNode) scores.hold = 0.55;
    } else {
      const behind = ctx.mates.filter((m) => dist(m.pos, c.pos) > COHESION).length;
      // Waiting is worth it for up to 8 s at a time, then the squad catches up on the move for a while.
      if (behind === 0) this.waitSince = -1;
      else if (this.waitSince < 0) this.waitSince = this.time;
      const waited = this.waitSince < 0 ? 0 : this.time - this.waitSince;
      const here = this.nav.nodeAt(c.pos);
      const onRoof = here >= 0 && here !== this.nav.street;
      if (behind > 0 && waited < 8 && onRoof) scores.wait = 0.55 + 0.05 * behind;
      if (waited > 14) this.waitSince = this.time;
      this.squadSpread = Math.max(0, ...ctx.mates.map((m) => dist(m.pos, c.pos)));
      if (this.lastNode === ctx.objective) scores.hold = 0.6;
    }
    let best: BotState = 'advance';
    for (const k of Object.keys(scores) as BotState[]) if (scores[k] > scores[best]) best = k;
    return best;
  }

  private targetNode(ctx: SquadContext): number {
    if (this.state === 'wait') return this.lastNode;
    if (ctx.leader && !ctx.post) {
      // Follow the leader's last roof; never follow them down to the street (they will climb back up).
      const n = this.nav.nodeAt(ctx.leader.pos);
      if (n >= 0 && n !== this.nav.street) this.leaderRoof = n;
      return this.leaderRoof >= 0 ? this.leaderRoof : this.lastNode;
    }
    return ctx.objective;
  }

  /** Test hook: take exactly this edge next. */
  forceEdge(e: NavEdge) {
    this.plan = [e];
    this.planTarget = e.to;
    this.setPhase('approach');
  }

  private replan(target: number) {
    this.planTarget = target;
    // The street is one node, so walking along it costs nothing in the graph: charge the distance to a climb's
    // start, or a bot that fell would walk the street to the objective's facade instead of climbing the nearest one.
    // Bots walk to a link's start in a straight line, so from the street only climbs in plain sight are cheap.
    const c = this.c;
    const onStreet = this.lastNode === this.nav.street;
    const p = this.nav.path(this.lastNode, target, (e) => {
      let extra = this.penalties.get(e) ?? 0;
      // Carrying the Data Core locks the grapple: walkways and drops only.
      if (c.grappleLocked && (e.kind === 'grapple' || e.kind === 'climb')) extra += 1e5;
      if (onStreet && e.from === this.nav.street) {
        const d = Math.hypot(e.start.x - c.pos.x, e.start.z - c.pos.z);
        extra += d;
        const eye = v3(c.pos.x, c.pos.y, c.pos.z);
        const dir = v3((e.start.x - c.pos.x) / (d || 1), 0, (e.start.z - c.pos.z) / (d || 1));
        if (d > 1 && this.sim.raycast(eye, dir, d, c) !== null) extra += 1000;
      }
      return extra;
    });
    this.plan = p ?? [];
    this.setPhase('approach');
  }

  private setPhase(p: Phase) {
    this.phase = p;
    this.phaseTime = 0;
    if (p === 'approach') this.tries = 0;
  }

  private edgeDone() {
    this.stats.edgesDone++;
    this.plan.shift();
    this.setPhase('approach');
  }

  private edgeFailed(e: NavEdge) {
    this.stats.edgeFailures++;
    this.penalties.set(e, (this.penalties.get(e) ?? 0) + 80);
    this.plan = [];
    this.planTarget = -2;
    this.setPhase('approach');
  }

  private followEdge(e: NavEdge): InputState {
    const c = this.c;
    this.phaseTime += DT;
    const node = this.nav.nodeAt(c.pos);
    if (node === e.to && c.grounded) { this.edgeDone(); return this.walkTo(e.land, true); }

    switch (this.phase) {
      case 'approach': {
        const tol = e.kind === 'walk' ? 0.6 : e.kind === 'drop' ? 1.2 : 0.7;
        if (distXZ(c.pos, e.start) <= tol && c.grounded) {
          this.setPhase(e.kind === 'walk' ? 'cross' : e.kind === 'drop' ? 'vault' : 'aim');
          return this.brake();
        }
        if (this.phaseTime > 25) { this.edgeFailed(e); return this.brake(); }
        return this.walkTo(e.start, distXZ(c.pos, e.start) > 4);
      }
      case 'cross':
        if (this.phaseTime > 15) { this.edgeFailed(e); return this.brake(); }
        return this.walkTo(e.land, true);
      case 'vault': {
        if (this.phaseTime > 8) { this.edgeFailed(e); return this.brake(); }
        this.jumpToggle = !this.jumpToggle;
        const input = this.walkTo(e.land, false);
        input.jump = this.jumpToggle && c.grounded;
        return input;
      }
      case 'aim':
      case 'hop': {
        // Roof to roof: jump first and fire near the top of the jump, so the line clears our own parapet.
        // From the street: fire standing.
        const eye = v3(c.pos.x, c.pos.y - FEET_OFFSET + EYE_HEIGHT, c.pos.z);
        const aim = v3(e.aim!.x, e.aim!.y + this.tries * 0.35, e.aim!.z);
        const dx = aim.x - eye.x;
        const dz = aim.z - eye.z;
        const wantYaw = Math.atan2(-dx, -dz);
        const wantPitch = Math.atan2(aim.y - eye.y, Math.hypot(dx, dz));
        this.turnTo(wantYaw, wantPitch);
        const input = { ...idleInput(this.yaw), pitch: this.pitch };
        const onTarget = Math.abs(angleDiff(wantYaw, this.yaw)) < 0.01 && Math.abs(wantPitch - this.pitch) < 0.01;
        const fire = () => {
          this.stats.grappleTries++;
          input.grapple = true;
          this.setPhase('fly');
          this.flyChecked = false;
        };
        if (this.phase === 'aim') {
          const settled = onTarget && Math.hypot(c.vel.x, c.vel.z) < 0.8 && c.grounded && c.grappleCooldown === 0 && this.phaseTime > 0.15;
          if (settled && e.kind === 'climb') fire();
          else if (settled) { input.jump = true; this.setPhase('hop'); }
          else if (this.phaseTime > 4) this.edgeFailed(e);
        } else if (c.vel.y < 1.2 && !c.grounded && this.phaseTime > 0.1) fire();
        else if (this.phaseTime > 1.2) this.setPhase('aim');
        return input;
      }
      case 'fly': {
        if (!this.flyChecked) {
          this.flyChecked = true;
          if (c.mode === 'grapple') this.stats.grappleHits++;
          else {
            // The hook found nothing in range: aim a little higher and try again, three times at most.
            this.tries++;
            if (this.tries >= 3) this.edgeFailed(e);
            else { this.phase = 'aim'; this.phaseTime = 0; }
            return this.brake();
          }
        }
        if (this.phaseTime > 7) {
          if (node >= 0) { this.plan = []; this.planTarget = -2; this.setPhase('approach'); }
          else this.edgeFailed(e);
          return this.brake();
        }
        // Keep pushing towards the far roof: the pull ends at the parapet and the forward input mantles over it.
        // No hops here: jump would cut the grapple line.
        this.turnTo(Math.atan2(-(e.land.x - c.pos.x), -(e.land.z - c.pos.z)), this.pitch);
        return { ...idleInput(this.yaw), pitch: this.pitch, forward: 1 };
      }
    }
  }

  private holdAround(ctx: SquadContext): InputState {
    const c = this.c;
    const b = this.lastNode >= 0 && this.lastNode !== this.nav.street ? this.nav.map.buildings[this.lastNode] : undefined;
    if (ctx.post) {
      // Stand on the post itself (the street counts: a dropped core can end up down there).
      if (distXZ(c.pos, ctx.post) < 0.9) return this.brake();
      return this.walkTo(ctx.post, distXZ(c.pos, ctx.post) > 6);
    }
    if (!b) return this.brake();
    if (this.state === 'wait') {
      // Face the squadmate who is furthest behind.
      const far = ctx.mates.reduce<Character | null>((f, m) => (!f || dist(m.pos, c.pos) > dist(f.pos, c.pos) ? m : f), null);
      if (far) this.turnTo(Math.atan2(-(far.pos.x - c.pos.x), -(far.pos.z - c.pos.z)), 0);
      return this.brake();
    }
    // Followers stay near the leader: on this roof, or at the edge of it nearest a leader who is crossing over.
    const ln = ctx.leader ? this.nav.nodeAt(ctx.leader.pos) : -2;
    const nearLeader = ctx.leader && (ln === this.lastNode || ln === -1);
    const anchor = nearLeader ? ctx.leader!.pos : v3(b.cx, b.height, b.cz);
    const spread = nearLeader ? 4 : 7;
    if (!this.holdPoint || this.time > this.holdUntil || distXZ(this.holdPoint, anchor) > spread + 2) {
      for (let i = 0; i < 12; i++) {
        const p = v3(
          clamp(anchor.x + this.r.range(-spread, spread), b.cx - b.hx + 2.5, b.cx + b.hx - 2.5),
          b.height,
          clamp(anchor.z + this.r.range(-spread, spread), b.cz - b.hz + 2.5, b.cz + b.hz - 2.5),
        );
        if (this.nav.isFree(p) && distXZ(p, anchor) > 2.5) { this.holdPoint = p; break; }
      }
      this.holdUntil = this.time + this.r.range(3, 7);
    }
    if (!this.holdPoint || distXZ(c.pos, this.holdPoint) < 1) return this.brake();
    return this.walkTo(this.holdPoint, false);
  }

  /** Steer towards a point, with obstacle hops and side-steps when progress stalls. */
  private walkTo(p: Vec3, sprint: boolean): InputState {
    const c = this.c;
    const dx = p.x - c.pos.x;
    const dz = p.z - c.pos.z;
    const d = Math.hypot(dx, dz);
    const want = Math.atan2(-dx, -dz);
    this.turnTo(want, 0);
    const err = Math.abs(angleDiff(want, this.yaw));
    const input: InputState = { ...idleInput(this.yaw), forward: err < 0.9 ? (d < 1.5 ? 0.5 : 1) : 0.2, sprint: sprint && err < 0.3 && d > 3 && this.squadSpread < 12 };

    // Progress check every 0.6 s: if we have hardly moved while trying, hop (mantles low cover) then side-step.
    if (this.time - this.progress.time > 0.6) {
      const moved = distXZ(c.pos, this.progress.at);
      if (moved < 0.35 && d > 1.2 && c.mode !== 'grapple') {
        this.stats.stuckEvents++;
        this.unstick = { until: this.time + 0.7, dir: this.r.chance(0.5) ? 1 : -1, jump: true };
      }
      this.progress = { at: { ...c.pos }, time: this.time };
    }
    if (this.time < this.unstick.until) {
      input.right = this.unstick.dir;
      input.forward = 0.6;
      input.jump = this.unstick.jump && c.grounded;
      this.unstick.jump = false;
      input.sprint = false;
      return input;
    }
    // Look a little ahead: low cover in the way gets jumped (and mantled), tall cover gets skirted.
    if (c.grounded && d > 2) {
      const fwd = forwardXZ(this.yaw);
      const feet = c.pos.y - FEET_OFFSET;
      const shin = this.sim.raycast(v3(c.pos.x, feet + 0.4, c.pos.z), fwd, 1.4, c);
      if (shin !== null) {
        const head = this.sim.raycast(v3(c.pos.x, feet + 2.5, c.pos.z), fwd, 1.6, c);
        if (head === null) input.jump = !this.jumpToggle;
        else input.right = 1;
        this.jumpToggle = !this.jumpToggle;
      }
    }
    return input;
  }

  private brake(): InputState {
    return { ...idleInput(this.yaw), pitch: this.pitch };
  }

  private turnTo(yaw: number, pitch: number) {
    const max = TURN_RATE * DT;
    const d = angleDiff(yaw, this.yaw);
    this.yaw = wrap(this.yaw + Math.max(-max, Math.min(max, d)));
    this.pitch += Math.max(-max, Math.min(max, pitch - this.pitch));
  }
}

const dist = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const distXZ = (a: Vec3, b: Vec3) => Math.hypot(a.x - b.x, a.z - b.z);
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
const angleDiff = (a: number, b: number) => wrap(a - b);
const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
