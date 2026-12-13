import { Client } from '@colyseus/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { idleInput, packInput, ROOM_NAME, unpackEntities, type Roster, type Snapshot, type Welcome } from '@neon/shared';

import { startServer } from '../src/server';

const PORT = 25670 + Math.floor(Math.random() * 1000);
let server: Awaited<ReturnType<typeof startServer>>;

beforeAll(async () => { server = await startServer(PORT, { stagingSeconds: 1.5, seed: 4242, debug: true }); });
afterAll(async () => { await server.gracefullyShutdown(false); });

interface Player { room: Awaited<ReturnType<Client['joinOrCreate']>>; welcome: Welcome; roster: Roster | null; snaps: Snapshot[] }

async function join(options: Record<string, unknown> = {}): Promise<Player> {
  const client = new Client(`ws://localhost:${PORT}`);
  const room = await client.joinOrCreate(ROOM_NAME, options);
  const p = { room, roster: null, snaps: [] } as unknown as Player;
  await new Promise<void>((resolve) => {
    room.onMessage('welcome', (w: Welcome) => { p.welcome = w; resolve(); });
    room.onMessage('roster', (r: Roster) => { p.roster = r; });
    room.onMessage('snap', (s: Snapshot) => { p.snaps.push(s); });
    room.onMessage('pong', () => {});
    room.onMessage('stats', () => {});
  });
  return p;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Colyseus room', () => {
  it('four players share one match: squads, bot backfill, 30 Hz snapshots, acked inputs, takeover on leave', async () => {
    const players = await Promise.all([join({ name: 'P1' }), join({ name: 'P2' }), join({ name: 'P3', squad: 'charlie' }), join({ name: 'P4', classId: 'ghost' })]);
    // Same room, same seed, distinct characters.
    expect(new Set(players.map((p) => p.room.roomId)).size).toBe(1);
    expect(new Set(players.map((p) => p.welcome.seed))).toEqual(new Set([4242]));
    expect(new Set(players.map((p) => p.welcome.charId)).size).toBe(4);
    expect(players[2]!.welcome.squad).toBe('charlie');
    expect(players[3]!.welcome.classId).toBe('ghost');

    // Each player walks forward for a second.
    for (let k = 0; k < 60; k++) {
      for (const p of players) p.room.send('in', { s: k, i: [packInput({ ...idleInput(), forward: 1 })] });
      await wait(1000 / 60);
    }
    await wait(1800); // staging ends at 1.5 s
    for (const p of players) {
      expect(p.roster!.phase).toBe('live');
      expect(p.roster!.slots.filter((s) => s.bot)).toHaveLength(8);
      expect(p.roster!.slots.filter((s) => !s.bot && s.name)).toHaveLength(4);
      const last = p.snaps[p.snaps.length - 1]!;
      expect(last.a).toBe(59); // every input applied, in order
      expect(unpackEntities(last.e)).toHaveLength(12);
      // ~30 snapshots a second while connected (3.8 s here); allow slack for timer jitter.
      expect(p.snaps.length).toBeGreaterThan(80);
    }
    // Everyone sees the same server tick for the same entity data.
    const t = Math.min(...players.map((p) => p.snaps[p.snaps.length - 1]!.t));
    const views = players.map((p) => JSON.stringify(p.snaps.find((s) => s.t === t)!.e));
    expect(new Set(views).size).toBe(1);

    // A player leaves: a bot takes over their operative.
    const leaving = players.pop()!;
    const id = leaving.welcome.charId;
    await leaving.room.leave();
    await wait(300);
    const slot = players[0]!.roster!.slots.find((s) => s.charId === id)!;
    expect(slot.bot).toBe(true);

    // Server-side health of everyone in the match.
    const stats = await new Promise<{ bots: { clipping: boolean }[]; players: { clipping: boolean; dropped: number }[] }>((resolve) => {
      players[0]!.room.onMessage('stats', resolve);
      players[0]!.room.send('stats');
    });
    expect(stats.bots).toHaveLength(9);
    expect(stats.players.every((p) => !p.clipping && p.dropped === 0)).toBe(true);
    expect(stats.bots.every((b) => !b.clipping)).toBe(true);
    await Promise.all(players.map((p) => p.room.leave()));
  }, 30_000);

  it('answers pings', async () => {
    const p = await join();
    const rtt = await new Promise<number>((resolve) => {
      const t0 = performance.now();
      p.room.onMessage('pong', () => resolve(performance.now() - t0));
      p.room.send('ping', t0);
    });
    expect(rtt).toBeLessThan(200);
    await p.room.leave();
  });
});
