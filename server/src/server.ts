import { Server } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';
import RAPIER from '@dimforge/rapier3d-compat';
import { ROOM_NAME } from '@neon/shared';

import { MatchRoom, type RoomOptions } from './room';

export async function startServer(port: number, room: RoomOptions = {}) {
  await RAPIER.init();
  const server = new Server({ transport: new WebSocketTransport(), greet: false });
  server.define(ROOM_NAME, MatchRoom, room);
  await server.listen(port);
  return server;
}
