import { Client } from '@colyseus/sdk';
import RAPIER from '@dimforge/rapier3d-compat';

import { Match, NET_RATE, ROOM_NAME, type ClassId, type InputBatch, type Loadout, type Roster, type SkinId, type Snapshot, type SquadId, type Welcome } from '@neon/shared';

/**
 * The client's connection to a match. `online` talks to the Colyseus server; `offline` runs the same shared Match in
 * the page (used when no server answers, or with ?offline), so the game is always playable and both paths exercise
 * identical prediction code.
 */
export interface LinkHandlers {
  welcome(w: Welcome): void;
  roster(r: Roster): void;
  snap(s: Snapshot): void;
  pong(t: number): void;
  stats?(s: unknown): void;
}

export interface GameLink {
  readonly mode: 'online' | 'offline';
  send(batch: InputBatch): void;
  ping(t: number): void;
  requestStats(): void;
  close(): void;
}

export interface JoinOptions { name?: string; squad?: SquadId; classId?: ClassId; loadout?: Loadout; skin?: SkinId }

export function serverUrl(params: URLSearchParams): string {
  const fromQuery = params.get('server');
  if (fromQuery) return fromQuery;
  const fromEnv = import.meta.env.VITE_SERVER_URL as string | undefined;
  if (fromEnv) return fromEnv;
  const ws = location.protocol === 'https:' ? 'wss' : 'ws';
  // In development the page (Vite, port 5173) and the game server (2567) are separate. A production build is served
  // by the game server itself (see server/src/static.ts and the Dockerfile), so it connects back to the same address.
  if (import.meta.env.DEV || !location.host) return `${ws}://${location.hostname || 'localhost'}:2567`;
  return `${ws}://${location.host}`;
}

export async function connectOnline(url: string, opts: JoinOptions, h: LinkHandlers, timeoutMs = 3000): Promise<GameLink> {
  const client = new Client(url);
  const join = client.joinOrCreate(ROOM_NAME, opts);
  const room = await Promise.race([
    join,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no server at ${url}`)), timeoutMs)),
  ]);
  room.onMessage('welcome', (w: Welcome) => h.welcome(w));
  room.onMessage('roster', (r: Roster) => h.roster(r));
  room.onMessage('snap', (s: Snapshot) => h.snap(s));
  room.onMessage('pong', (t: number) => h.pong(t));
  room.onMessage('stats', (s: unknown) => h.stats?.(s));
  return {
    mode: 'online',
    send: (b) => room.send('in', b),
    ping: (t) => room.send('ping', t),
    requestStats: () => room.send('stats'),
    close: () => { void room.leave(); },
  };
}

/** The whole match in the page: the same rules and bots, with no network in between. */
export async function connectOffline(seed: number, opts: JoinOptions, h: LinkHandlers): Promise<GameLink> {
  await RAPIER.init();
  const match = new Match(RAPIER, { seed, stagingSeconds: 0 });
  const slot = match.join(opts)!;
  queueMicrotask(() => {
    h.welcome(match.welcome(slot));
    h.roster(match.roster());
  });
  let sent = match.rosterVersion;
  let next = performance.now();
  const timer = setInterval(() => {
    // Keep 30 Hz on average even when timers are throttled.
    const now = performance.now();
    let n = 0;
    while (now >= next && n < 8) {
      match.update();
      if (match.rosterVersion !== sent) { sent = match.rosterVersion; h.roster(match.roster()); }
      h.snap(match.snapshot(slot));
      next += 1000 / NET_RATE;
      n++;
    }
    if (now - next > 1000) next = now;
  }, 1000 / NET_RATE / 2);
  return {
    mode: 'offline',
    send: (b) => match.input(slot, b.s, b.i),
    ping: (t) => queueMicrotask(() => h.pong(t)),
    requestStats: () => {},
    close: () => clearInterval(timer),
  };
}

/**
 * Wrap handlers and a link with artificial latency (?lag=ms&jitter=ms), applied half each way and kept in order like
 * a real WebSocket. Used to check prediction under bad connections.
 */
export function withLag(lagMs: number, jitterMs: number) {
  // One ordered queue per direction (a WebSocket never reorders); separate timers could fire out of order when
  // two deadlines are within a millisecond, which the server rightly treats as a gap in the input sequence.
  const channel = () => {
    const q: { at: number; fn: () => void }[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const pump = () => {
      timer = null;
      const now = performance.now();
      while (q.length > 0 && q[0]!.at <= now) q.shift()!.fn();
      if (q.length > 0) timer = setTimeout(pump, Math.max(0, q[0]!.at - now));
    };
    return (fn: () => void) => {
      const last = q.length > 0 ? q[q.length - 1]!.at : 0;
      q.push({ at: Math.max(last, performance.now() + lagMs / 2 + Math.random() * (jitterMs / 2)), fn });
      if (timer === null) timer = setTimeout(pump, Math.max(0, q[0]!.at - performance.now()));
    };
  };
  const up = channel();
  const down = channel();
  const later = (fn: () => void, isUp: boolean) => (isUp ? up : down)(fn);
  return {
    handlers(h: LinkHandlers): LinkHandlers {
      return {
        welcome: (w) => later(() => h.welcome(w), false),
        roster: (r) => later(() => h.roster(r), false),
        snap: (s) => later(() => h.snap(s), false),
        pong: (t) => later(() => h.pong(t), false),
        stats: (s) => later(() => h.stats?.(s), false),
      };
    },
    link(l: GameLink): GameLink {
      return {
        mode: l.mode,
        send: (b) => later(() => l.send(b), true),
        ping: (t) => later(() => l.ping(t), true),
        requestStats: () => later(() => l.requestStats(), true),
        close: () => l.close(),
      };
    },
  };
}
