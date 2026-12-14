import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import RAPIER from '@dimforge/rapier3d-compat';
import { ROOM_NAME } from '@neon/shared';

import { MatchRoom, type RoomOptions } from './room';
import { staticHandler } from './static';

/** Starts the game server. With `root`, it also serves the built page in that folder on the same port. */
export async function startServer(port: number, room: RoomOptions = {}, root: string | null = null) {
  await RAPIER.init();
  const server = new Server({
    transport: new WebSocketTransport(),
    greet: false,
    express: root ? (app) => { app.use(staticHandler(root)); } : undefined,
  });
  server.define(ROOM_NAME, MatchRoom, room);
  await server.listen(port);
  return server;
}
