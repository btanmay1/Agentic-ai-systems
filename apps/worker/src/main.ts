import { config } from '@ap/config';
import { closeBus, redis } from '@ap/core';
import { prisma } from '@ap/database';
import { registry, startTracing } from '@ap/observability';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { startExecutor } from './executor.ts';
import { gatewayRoutes } from './gateway.ts';
import { startHousekeeping } from './housekeeping.ts';
import { log } from './log.ts';
import { startProvisioner } from './provisioner.ts';

await startTracing('worker');
const cfg = config();
const roles = new Set(cfg.WORKER_ROLES);

const app = Fastify({ loggerInstance: log as FastifyBaseLogger, requestTimeout: 0 });
app.get('/healthz', async (_req, reply) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { status: 'ok', roles: [...roles] };
  } catch {
    return reply.status(503).send({ status: 'unavailable' });
  }
});
app.get('/metrics', async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));
if (roles.has('gateway')) await app.register(gatewayRoutes, { prefix: '/internal/v1' });
await app.listen({ host: cfg.WORKER_HOST, port: cfg.WORKER_PORT });

const heartbeat = () => { for (const r of roles) redis().set(`${cfg.QUEUE_PREFIX}:heartbeat:${r}`, Date.now(), 'EX', 60).catch(() => undefined); };
heartbeat();
const beat = setInterval(heartbeat, 5_000);
redis().on('error', (err) => log.warn({ err: err.message }, 'redis'));

const executor = roles.has('executor') ? startExecutor() : null;
const housekeeping = roles.has('executor') ? startHousekeeping() : null;
const provisioner = roles.has('provisioner') ? startProvisioner() : null;
log.info({ roles: [...roles] }, 'worker started');

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    clearInterval(beat);
    // Work in progress gets a moment. What is left continues elsewhere when its lease ends.
    const grace = new Promise((r) => setTimeout(r, 10_000));
    await Promise.race([Promise.all([executor?.close(), housekeeping?.stop(), provisioner?.stop()]), grace]);
    await Promise.race([app.close(), new Promise((r) => setTimeout(r, 1_000))]);
    await closeBus();
    process.exit(0);
  });
}
