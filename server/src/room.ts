import { Room, type Client } from '@colyseus/core';
import RAPIER from '@dimforge/rapier3d-compat';
import { CLASSES, Match, NET_RATE, parseLoadout, parseSkin, SQUADS, STAGING_SECONDS, type ClassId, type SquadId } from '@neon/shared';

export interface RoomOptions { seed?: number; stagingSeconds?: number; debug?: boolean }

/**
 * One match: up to 12 players in four squads of three. The room only moves messages; the rules live in the shared
 * `Match`, which the tests and the offline mode drive directly.
 *
 * Messages in:  `in` { s, i } input batch · `ping` t
 * Messages out: `welcome` once · `roster` on change and each second of staging · `snap` 30 Hz per player · `pong` t
 */
export class MatchRoom extends Room {
  override maxClients = 12;
  override maxMessagesPerSecond = 240;
  private match!: Match;
  private readonly slots = new Map<string, number>();
  private sentRoster = -1;
  private debug = false;

  override onCreate(options: RoomOptions = {}) {
    const seed = Number.isInteger(options.seed) ? options.seed! : Math.floor(Math.random() * 1_000_000);
    this.debug = options.debug === true;
    this.match = new Match(RAPIER, { seed, stagingSeconds: options.stagingSeconds ?? STAGING_SECONDS });
    this.onMessage('in', (client, msg: { s?: unknown; i?: unknown } | undefined) => {
      const slot = this.slots.get(client.sessionId);
      if (slot !== undefined && msg) this.match.input(slot, msg.s, msg.i);
    });
    this.onMessage('ping', (client, t: unknown) => { if (typeof t === 'number') client.send('pong', t); });
    if (this.debug) this.onMessage('stats', (client) => client.send('stats', this.stats()));
    this.setSimulationInterval(() => this.tick(), 1000 / NET_RATE);
  }

  override onJoin(client: Client, options: { name?: unknown; squad?: unknown; classId?: unknown; loadout?: unknown; skin?: unknown } = {}) {
    const slot = this.match.join({
      name: typeof options.name === 'string' ? options.name : undefined,
      squad: SQUADS.includes(options.squad as SquadId) ? (options.squad as SquadId) : undefined,
      classId: typeof options.classId === 'string' && options.classId in CLASSES ? (options.classId as ClassId) : undefined,
      loadout: parseLoadout(options.loadout),
      skin: parseSkin(options.skin),
    });
    if (slot === null) throw new Error('match is full');
    this.slots.set(client.sessionId, slot);
    client.send('welcome', this.match.welcome(slot));
    client.send('roster', this.match.roster());
    if (this.match.humans() >= this.maxClients) void this.lock();
  }

  override onLeave(client: Client) {
    const slot = this.slots.get(client.sessionId);
    if (slot === undefined) return;
    this.slots.delete(client.sessionId);
    this.match.leave(slot);
  }

  private tick() {
    this.match.update();
    const staging = this.match.phase === 'staging';
    if (this.match.rosterVersion !== this.sentRoster || (staging && this.match.tick % NET_RATE === 0)) {
      this.sentRoster = this.match.rosterVersion;
      this.broadcast('roster', this.match.roster());
    }
    for (const client of this.clients) {
      const slot = this.slots.get(client.sessionId);
      if (slot !== undefined) client.send('snap', this.match.snapshot(slot));
    }
  }

  private stats() {
    const m = this.match;
    return {
      tick: m.tick,
      phase: m.phase,
      humans: m.humans(),
      bots: m.slots.filter((s) => s.bot).map((s) => {
        const st = s.bot!.stats;
        return {
          slot: s.index, squad: s.squad, state: s.bot!.state, node: m.nav.nodeAt(s.char!.pos), visited: st.visited.size,
          streetTicks: st.streetTicks, ticks: st.ticks, cohesiveTicks: st.cohesiveTicks, followerTicks: st.followerTicks,
          edgeFailures: st.edgeFailures, clipping: m.sim.isClipping(s.char!), respawns: s.char!.respawns,
        };
      }),
      players: m.slots.filter((s) => s.occupant === 'human').map((s) => ({ slot: s.index, squad: s.squad, lastSeq: s.lastSeq, queued: s.queue.length, dropped: s.dropped, clipping: m.sim.isClipping(s.char!) })),
    };
  }
}
