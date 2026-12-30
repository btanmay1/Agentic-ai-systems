import { config } from '@ap/config';
import { liveChannel, newRedis } from '@ap/core';
import type { Redis } from 'ioredis';
import type { WebSocket } from 'ws';
import { resolveOrg } from '../auth.ts';
import type { Routes } from '../http.ts';

/** Browsers get a short message when something changes, then read it through the API. */
export const liveRoutes: Routes = async (app) => {
  const rooms = new Map<string, Set<WebSocket>>();
  let sub: Redis | undefined;
  const subscriber = () => {
    if (!sub) {
      sub = newRedis();
      sub.on('error', () => undefined);
      sub.on('message', (channel: string, message: string) => rooms.get(channel)?.forEach((s) => s.send(message)));
    }
    return sub;
  };
  app.addHook('onClose', async () => sub?.disconnect());

  app.get('/live', {
    websocket: true, schema: { hide: true },
    preValidation: async (req, reply) => {
      // Browsers send cookies on WebSockets from any site, so the origin is checked.
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== new URL(config().PUBLIC_URL).host && new URL(origin).host !== req.headers.host) return reply.status(403).send({ error: { code: 'forbidden', message: 'Unknown origin' } });
      req.org = await resolveOrg(req, (req.query as { organizationId?: string }).organizationId);
    },
  }, (socket: WebSocket, req) => {
    const channel = liveChannel(req.org!.organizationId);
    const room = rooms.get(channel) ?? new Set();
    if (!room.size) void subscriber().subscribe(channel);
    rooms.set(channel, room.add(socket));
    const ping = setInterval(() => socket.ping(), 30_000);
    // Access is checked again now and then, so that a removed member stops receiving.
    const recheck = setInterval(() => resolveOrg(req, req.org!.organizationId).catch(() => socket.close(4001)), 60_000);
    socket.on('error', () => socket.close());
    socket.on('close', () => {
      clearInterval(ping);
      clearInterval(recheck);
      room.delete(socket);
      if (!room.size) {
        rooms.delete(channel);
        void subscriber().unsubscribe(channel);
      }
    });
  });
};
