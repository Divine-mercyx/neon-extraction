import { SIM_DT, NET_RATE, type EntityState } from './net';
import type { CharState, Character, InputState, Sim } from './sim';
import { v3, type Vec3 } from './vec';

/**
 * Client-side prediction and reconciliation for the local player.
 *
 * Each 60 Hz step the client applies its input at once (no input lag) and remembers it. When a snapshot arrives,
 * the client restores the server's state for the last input the server applied and replays the rest. If the replay
 * lands somewhere else than where we were, the difference is a correction: small ones are blended out over a few
 * frames (the `offset` for rendering), large ones snap.
 */
export class Predictor {
  private pending: { seq: number; input: InputState }[] = [];
  nextSeq = 0;
  lastAck = -1;
  corrections = 0;
  maxCorrection = 0;
  reconciles = 0;
  /** Add to the predicted position when rendering; decays to zero. */
  readonly offset: Vec3 = v3();

  constructor(private readonly sim: Sim, readonly me: Character) {}

  get unacked() { return this.pending.length; }

  /** Apply one input locally. Returns its sequence number, which goes to the server with it. */
  step(input: InputState): number {
    const seq = this.nextSeq++;
    this.pending.push({ seq, input });
    this.sim.stepCharacter(this.me, input, SIM_DT);
    return seq;
  }

  reconcile(ack: number, state: CharState) {
    if (ack < this.lastAck) return; // stale (out of order) snapshot
    this.lastAck = ack;
    this.reconciles++;
    while (this.pending.length > 0 && this.pending[0]!.seq <= ack) this.pending.shift();
    const before = { ...this.me.pos };
    this.sim.setState(this.me, state);
    for (const p of this.pending) this.sim.stepCharacter(this.me, p.input, SIM_DT);
    const after = this.me.pos;
    const err = Math.hypot(before.x - after.x, before.y - after.y, before.z - after.z);
    if (err > 1e-3) {
      this.corrections++;
      this.maxCorrection = Math.max(this.maxCorrection, err);
      if (err < 4) {
        this.offset.x += before.x - after.x;
        this.offset.y += before.y - after.y;
        this.offset.z += before.z - after.z;
      } else {
        this.offset.x = this.offset.y = this.offset.z = 0;
      }
    }
  }

  /** Blend corrections out: about 90% gone after 0.2 s. */
  decay(dt: number) {
    const k = Math.exp(-dt * 12);
    this.offset.x *= k;
    this.offset.y *= k;
    this.offset.z *= k;
  }
}

/**
 * Remote characters are drawn a little in the past (100 ms, three server ticks) by interpolating between the two
 * snapshots around that moment. That hides the 30 Hz update rate and normal network jitter.
 */
export const INTERP_DELAY_TICKS = 3;

export class Interpolator {
  private snaps: { t: number; ents: Map<number, EntityState> }[] = [];
  /** Estimated current server tick (fractional), advanced by local time and nudged towards arrivals. */
  private clock = -1;
  /** Server tick (fractional) of what the last sample showed: sent with inputs for lag-compensated shots. */
  renderTick = 0;
  holds = 0; // frames where the render time ran past the newest snapshot (buffer underrun)
  frames = 0;
  received = 0;

  push(t: number, ents: EntityState[]) {
    this.received++;
    if (this.snaps.length > 0 && t <= this.snaps[this.snaps.length - 1]!.t) return;
    this.snaps.push({ t, ents: new Map(ents.map((e) => [e.id, e])) });
    while (this.snaps.length > 60) this.snaps.shift();
    if (this.clock < 0 || Math.abs(this.clock - t) > 6) this.clock = t;
  }

  get latestTick() { return this.snaps.length ? this.snaps[this.snaps.length - 1]!.t : -1; }

  /** Advance the clock by real time and return every entity at the render time. */
  sample(dt: number): Map<number, EntityState> {
    const out = new Map<number, EntityState>();
    if (this.snaps.length === 0) return out;
    this.frames++;
    const latest = this.latestTick;
    this.clock += dt * NET_RATE;
    this.clock += (latest - this.clock) * Math.min(1, dt * 2); // drift correction
    let rt = this.clock - INTERP_DELAY_TICKS;
    if (rt > latest) { rt = latest; this.holds++; }
    this.renderTick = rt;
    let i = this.snaps.length - 1;
    while (i > 0 && this.snaps[i - 1]!.t > rt) i--;
    const b = this.snaps[i]!;
    const a = i > 0 ? this.snaps[i - 1]! : b;
    const f = b.t === a.t ? 1 : Math.max(0, Math.min(1, (rt - a.t) / (b.t - a.t)));
    for (const [id, eb] of b.ents) {
      const ea = a.ents.get(id) ?? eb;
      out.set(id, {
        ...(f < 0.5 ? ea : eb),
        pos: lerp(ea.pos, eb.pos, f),
        yaw: ea.yaw + wrap(eb.yaw - ea.yaw) * f,
        pitch: ea.pitch + (eb.pitch - ea.pitch) * f,
      });
    }
    return out;
  }
}

const lerp = (a: Vec3, b: Vec3, f: number): Vec3 => ({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f });
const wrap = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));
