import { emitWebhook, enqueueDeployment, enqueueExecution, publish } from '@ap/core';
import { isUniqueViolation, prisma, type DeploymentStatus, type Prisma } from '@ap/database';
import { ACTIVE_DEPLOYMENT, DEPLOYMENT_STATUSES, INCOMING_DEPLOYMENT } from '@ap/shared';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { badRequest, conflict, found } from '../errors.ts';
import { bigCursor, idParams, page, pageQuery, type Routes } from '../http.ts';

const include = {
  agent: { select: { id: true, name: true, icon: true } }, version: { select: { id: true, version: true } },
  runtimes: { orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, driver: true, externalId: true, status: true, cpuPercent: true, cpuSeconds: true, memoryMb: true, lastHealthAt: true, createdAt: true, stoppedAt: true } },
} satisfies Prisma.AgentDeploymentInclude;

const scaling = z.object({
  minReplicas: z.number().int().min(0).max(20).default(1), maxReplicas: z.number().int().min(1).max(20).default(1), concurrency: z.number().int().min(1).max(20).default(2),
});
const scalingOk = (s: { minReplicas: number; maxReplicas: number }) => {
  if (s.minReplicas > s.maxReplicas) throw badRequest('The minimum number of replicas is above the maximum');
};

export const deploymentRoutes: Routes = async (app) => {
  const tags = ['deployments'];
  const read = requirePermission('read');
  const write = requirePermission('deployments:write');
  const load = async (req: FastifyRequest, id: string) => found(await prisma.agentDeployment.findFirst({ where: { id, organizationId: org(req).organizationId }, include }), 'Deployment');

  app.get('/deployments', { onRequest: read, schema: { tags, summary: 'List deployments', querystring: z.object({ agentId: z.uuid().optional(), status: z.enum(DEPLOYMENT_STATUSES).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }) } }, async (req) => {
    const { agentId, status, limit } = req.query;
    return { data: await prisma.agentDeployment.findMany({ where: { organizationId: org(req).organizationId, ...(agentId ? { agentId } : {}), ...(status ? { status } : {}) }, include, orderBy: { createdAt: 'desc' }, take: limit }) };
  });

  app.post('/agents/:id/deployments', {
    onRequest: write,
    schema: { tags, summary: 'Deploy a version. The current deployment serves until the new one is healthy', params: idParams, body: scaling.extend({ version: z.number().int().positive().optional() }) },
  }, async (req, reply) => {
    const ctx = org(req);
    const { version, ...scale } = req.body;
    scalingOk(scale);
    const agent = found(await prisma.agent.findFirst({ where: { id: req.params.id, organizationId: ctx.organizationId, archivedAt: null } }), 'Agent');
    const v = found(await prisma.agentVersion.findUnique({ where: { agentId_version: { agentId: agent.id, version: version ?? agent.latestVersion } } }), 'Version');
    let d;
    try {
      d = await prisma.agentDeployment.create({
        data: { organizationId: ctx.organizationId, agentId: agent.id, versionId: v.id, status: 'validating', createdBy: ctx.actor.name, ...scale, logs: { create: { level: 'info', message: `${ctx.actor.name} requested a deployment of version ${v.version}` } } },
        include,
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('Another deployment of this agent is in progress');
      throw err;
    }
    await enqueueDeployment(d.id);
    await audit(req, 'deployment.created', 'deployment', d.id, { agent: agent.name, version: v.version });
    return reply.status(201).send(d);
  });

  app.get('/deployments/:id', { onRequest: read, schema: { tags, summary: 'Get a deployment', params: idParams } }, async (req) => {
    const d = await load(req, req.params.id);
    const counts = await prisma.agentExecution.groupBy({ by: ['status'], where: { deploymentId: d.id }, _count: true });
    return { ...d, executions: Object.fromEntries(counts.map((c) => [c.status, c._count])) };
  });

  app.get('/deployments/:id/logs', { onRequest: read, schema: { tags, summary: 'Read deployment logs, newest first', params: idParams, querystring: pageQuery } }, async (req) => {
    const d = await load(req, req.params.id);
    const before = bigCursor(req.query.cursor);
    const rows = await prisma.deploymentLog.findMany({ where: { deploymentId: d.id, ...(before ? { id: { lt: before } } : {}) }, orderBy: { id: 'desc' }, take: req.query.limit + 1 });
    return page(rows.map((r) => ({ ...r, id: String(r.id) })), req.query.limit, (r) => r.id);
  });

  app.patch('/deployments/:id', { onRequest: write, schema: { tags, summary: 'Change scaling', params: idParams, body: scaling.partial() } }, async (req) => {
    const d = await load(req, req.params.id);
    scalingOk({ minReplicas: req.body.minReplicas ?? d.minReplicas, maxReplicas: req.body.maxReplicas ?? d.maxReplicas });
    const data = Object.fromEntries(Object.entries(req.body).filter(([, v]) => v !== undefined));
    const updated = await prisma.agentDeployment.update({ where: { id: d.id }, data, include });
    await enqueueDeployment(d.id);
    await audit(req, 'deployment.scaled', 'deployment', d.id, data as Prisma.InputJsonObject);
    return updated;
  });

  /** Moves a deployment between states, only from the states that allow it. */
  const transition = (action: string, summary: string, from: readonly DeploymentStatus[], data: () => Prisma.AgentDeploymentUpdateManyMutationInput, message: string) =>
    app.post(`/deployments/:id/${action}`, { onRequest: write, schema: { tags, summary, params: idParams } }, async (req) => {
      const d = await load(req, req.params.id);
      let count = 0;
      try {
        ({ count } = await prisma.agentDeployment.updateMany({ where: { id: d.id, status: { in: [...from] } }, data: data() }));
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        throw conflict('Another deployment of this agent is in service');
      }
      if (!count) throw conflict(`A deployment that is ${d.status} cannot do this`);
      const { actor, organizationId } = org(req);
      await prisma.deploymentLog.create({ data: { deploymentId: d.id, level: 'info', message: `${message} by ${actor.name}` } });
      await audit(req, `deployment.${action}`, 'deployment', d.id);
      const now = await load(req, d.id);
      if (action === 'pause') await emitWebhook(organizationId, 'deployment.paused', { deploymentId: d.id, agentId: d.agentId });
      if (action === 'terminate') await emitWebhook(organizationId, 'deployment.terminated', { deploymentId: d.id, agentId: d.agentId });
      if (action === 'resume') {
        for (const e of await prisma.agentExecution.findMany({ where: { deploymentId: d.id, status: 'queued' }, select: { id: true, epoch: true }, take: 1000 })) await enqueueExecution(e.id, e.epoch);
      }
      await enqueueDeployment(d.id);
      await publish(organizationId, { type: 'deployment', id: d.id, agentId: d.agentId, status: now.status });
      return now;
    });

  transition('pause', 'Pause: running executions stop at their next step and continue after a resume', ['running'], () => ({ status: 'paused', statusReason: 'Paused by a user' }), 'Paused');
  transition('resume', 'Resume a paused deployment', ['paused'], () => ({ status: 'running', statusReason: null }), 'Resumed');
  transition('stop', 'Stop: containers are removed, and the deployment can be started again', [...ACTIVE_DEPLOYMENT, ...INCOMING_DEPLOYMENT], () => ({ status: 'stopped', statusReason: 'Stopped by a user' }), 'Stopped');
  transition('start', 'Start a stopped or failed deployment', ['stopped', 'failed'], () => ({ status: 'validating', statusReason: null }), 'Started');
  transition('restart', 'Restart: replace every container without losing executions', ['running', 'paused'], () => ({ replaceBefore: new Date() }), 'Restart requested');
  transition('terminate', 'Terminate: remove containers for good and stop unfinished executions', DEPLOYMENT_STATUSES.filter((s) => s !== 'terminated'), () => ({ status: 'terminated', statusReason: 'Terminated by a user' }), 'Terminated');

  app.post('/deployments/:id/rollback', { onRequest: write, schema: { tags, summary: 'Deploy the version that was in service before this one', params: idParams } }, async (req, reply) => {
    const d = await load(req, req.params.id);
    const previous = await prisma.agentDeployment.findFirst({ where: { agentId: d.agentId, deployedAt: { not: null, lt: d.deployedAt ?? d.createdAt }, versionId: { not: d.versionId } }, orderBy: { deployedAt: 'desc' }, include });
    if (!previous) throw conflict('There is no earlier version to go back to');
    try {
      const created = await prisma.agentDeployment.create({
        data: {
          organizationId: d.organizationId, agentId: d.agentId, versionId: previous.version.id, status: 'validating', createdBy: org(req).actor.name,
          minReplicas: d.minReplicas, maxReplicas: d.maxReplicas, concurrency: d.concurrency,
          logs: { create: { level: 'info', message: `Rollback from version ${d.version.version} to version ${previous.version.version} by ${org(req).actor.name}` } },
        },
        include,
      });
      await enqueueDeployment(created.id);
      await audit(req, 'deployment.rollback', 'deployment', created.id, { from: d.version.version, to: previous.version.version });
      return await reply.status(201).send(created);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict('Another deployment of this agent is in progress');
      throw err;
    }
  });
};
