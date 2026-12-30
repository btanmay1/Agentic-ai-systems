import { redis } from '@ap/core';
import { config } from '@ap/config';
import { prisma } from '@ap/database';
import { createLogger, metrics, registry } from '@ap/observability';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import { createHash } from 'node:crypto';
import { SESSION_COOKIE } from './auth.ts';
import { registerErrors } from './errors.ts';
import { accountRoutes } from './routes/account.ts';
import { agentRoutes } from './routes/agents.ts';
import { costRoutes } from './routes/costs.ts';
import { deploymentRoutes } from './routes/deployments.ts';
import { developerRoutes } from './routes/developer.ts';
import { executionRoutes } from './routes/executions.ts';
import { liveRoutes } from './routes/live.ts';
import { memoryRoutes } from './routes/memory.ts';
import { monitoringRoutes } from './routes/monitoring.ts';
import { organizationRoutes } from './routes/organizations.ts';
import { toolRoutes } from './routes/tools.ts';
import { triggerRoutes } from './routes/triggers.ts';
import { workflowRoutes } from './routes/workflows.ts';

export type App = Awaited<ReturnType<typeof buildApp>>;

export async function buildApp() {
  const cfg = config();
  const app = Fastify({
    loggerInstance: createLogger('api') as FastifyBaseLogger, trustProxy: cfg.TRUST_PROXY, bodyLimit: 1_000_000,
    genReqId: () => crypto.randomUUID(), forceCloseConnections: true,
  }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.decorateRequest('user', null);
  app.decorateRequest('org', null);
  registerErrors(app);

  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: cfg.RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute', redis: redis(), nameSpace: `${cfg.QUEUE_PREFIX}:rate:`,
    // If Redis is down, requests continue without a limit.
    skipOnError: true,
    keyGenerator: (req) => {
      const credential = req.headers.authorization ?? req.cookies[SESSION_COOKIE];
      return credential ? createHash('sha256').update(credential).digest('hex') : req.ip;
    },
  });
  await app.register(websocket, { options: { maxPayload: 4096 } });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Agent Platform API', version: '1.0.0', description: 'Send an API key as `Authorization: Bearer apk_...`. Lists return `{ data, nextCursor }`. Errors return `{ error: { code, message } }`.' },
      components: { securitySchemes: { apiKey: { type: 'http', scheme: 'bearer' } } }, security: [{ apiKey: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/api/docs' });

  app.addHook('onResponse', async (req, reply) => {
    metrics.httpDuration.observe({ method: req.method, route: req.routeOptions.url ?? 'unknown', status: reply.statusCode }, reply.elapsedTime / 1000);
  });

  app.get('/healthz', { schema: { hide: true }, config: { rateLimit: false } }, async () => ({ status: 'ok' }));
  app.get('/readyz', { schema: { hide: true }, config: { rateLimit: false } }, async (_req, reply) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return { status: 'ok' };
    } catch {
      return reply.status(503).send({ status: 'unavailable', database: 'down' });
    }
  });
  // nginx does not forward this path, so only the internal network can read it.
  app.get('/metrics', { schema: { hide: true }, config: { rateLimit: false } }, async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));

  await app.register(
    async (v1) => {
      for (const routes of [
        accountRoutes, organizationRoutes, agentRoutes, deploymentRoutes, executionRoutes, toolRoutes, memoryRoutes,
        workflowRoutes, triggerRoutes, monitoringRoutes, costRoutes, developerRoutes, liveRoutes,
      ]) await v1.register(routes);
    },
    { prefix: '/api/v1' },
  );
  return app;
}
