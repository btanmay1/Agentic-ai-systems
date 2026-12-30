import { config } from '@ap/config';
import { redis } from '@ap/core';
import { Prisma, prisma } from '@ap/database';
import { ALERT_CONDITIONS, type AlertCondition } from '@ap/shared';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { found } from '../errors.ts';
import { bigCursor, idParams, page, pageQuery, type Routes } from '../http.ts';

const RANGES = { '24h': { hours: 24, bucket: 'hour' }, '7d': { hours: 168, bucket: 'day' }, '30d': { hours: 720, bucket: 'day' } } as const;
const rangeQuery = z.object({ range: z.enum(['24h', '7d', '30d']).default('24h'), agentId: z.uuid().optional() });

export const monitoringRoutes: Routes = async (app) => {
  const tags = ['monitoring'];
  const read = requirePermission('read');

  app.get('/overview', { onRequest: read, schema: { tags, summary: 'Metrics for all agents, or for one', querystring: rangeQuery } }, async (req) => {
    const { organizationId } = org(req);
    const { hours, bucket } = RANGES[req.query.range];
    const since = new Date(Date.now() - hours * 3_600_000);
    const mine = (alias: string) => Prisma.sql`${Prisma.raw(alias)}.organization_id = ${organizationId}::uuid ${req.query.agentId ? Prisma.sql`AND ${Prisma.raw(alias)}.agent_id = ${req.query.agentId}::uuid` : Prisma.empty}`;

    const [totals] = await prisma.$queryRaw<Record<string, number | null>[]>`
      SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
        count(*) FILTER (WHERE status IN ('failed', 'timed_out'))::int AS failed, count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
        count(*) FILTER (WHERE status IN ('queued', 'running', 'waiting_approval'))::int AS open,
        avg(active_ms) FILTER (WHERE finished_at IS NOT NULL)::float8 AS avg_ms,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY active_ms) FILTER (WHERE finished_at IS NOT NULL) AS p95_ms,
        coalesce(sum(tool_call_count), 0)::int AS tool_calls, coalesce(sum(greatest(attempt - 1, 0)), 0)::int AS retries
      FROM agent_executions e WHERE ${mine('e')} AND queued_at >= ${since}`;
    const [tokens] = await prisma.$queryRaw<Record<string, number>[]>`
      SELECT coalesce(sum(input_tokens + cached_tokens), 0)::float8 AS input, coalesce(sum(output_tokens), 0)::float8 AS output FROM usage_records u WHERE ${mine('u')} AND created_at >= ${since}`;
    const [cost] = await prisma.$queryRaw<{ total: number; unpriced: number }[]>`
      SELECT coalesce(sum(amount_usd), 0)::float8 AS total, count(*) FILTER (WHERE amount_usd IS NULL)::int AS unpriced FROM cost_records c WHERE ${mine('c')} AND kind = 'estimated' AND created_at >= ${since}`;
    const series = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT b AS time, count(e.id)::int AS total, count(e.id) FILTER (WHERE e.status = 'succeeded')::int AS succeeded,
        count(e.id) FILTER (WHERE e.status IN ('failed', 'timed_out'))::int AS failed,
        count(e.id) FILTER (WHERE e.status NOT IN ('succeeded', 'failed', 'timed_out'))::int AS other,
        coalesce(avg(e.active_ms) FILTER (WHERE e.finished_at IS NOT NULL), 0)::float8 / 1000 AS avg_seconds
      FROM generate_series(date_trunc(${bucket}, ${since}::timestamp), date_trunc(${bucket}, now() AT TIME ZONE 'UTC'), ('1 ' || ${bucket})::interval) b
      LEFT JOIN agent_executions e ON date_trunc(${bucket}, e.queued_at) = b AND ${mine('e')} GROUP BY b ORDER BY b`;
    const agentStates = await prisma.$queryRaw<{ status: string; count: number }[]>`
      SELECT coalesce(d.status::text, 'draft') AS status, count(*)::int AS count FROM agents a
      LEFT JOIN LATERAL (SELECT status FROM agent_deployments WHERE agent_id = a.id ORDER BY (status IN ('running', 'paused')) DESC, created_at DESC LIMIT 1) d ON true
      WHERE a.organization_id = ${organizationId}::uuid AND a.archived_at IS NULL GROUP BY 1`;
    const tools = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT t.tool_name AS name, count(*)::int AS calls, count(*) FILTER (WHERE t.status = 'failed')::int AS failed, coalesce(avg(t.duration_ms), 0)::float8 AS avg_ms
      FROM tool_calls t JOIN agent_executions e ON e.id = t.execution_id WHERE ${mine('e')} AND t.created_at >= ${since} GROUP BY 1 ORDER BY 2 DESC LIMIT 20`;
    const errors = await prisma.$queryRaw<Record<string, unknown>[]>`
      SELECT coalesce(error_code, 'unknown') AS code, count(*)::int AS count, max(finished_at) AS last FROM agent_executions e
      WHERE ${mine('e')} AND queued_at >= ${since} AND status IN ('failed', 'timed_out') GROUP BY 1 ORDER BY 2 DESC LIMIT 10`;
    return {
      executions: totals, tokens, cost: { estimatedUsd: cost!.total, unpricedCalls: cost!.unpriced }, series, tools, errors,
      agents: { total: agentStates.reduce((n, s) => n + s.count, 0), byStatus: Object.fromEntries(agentStates.map((s) => [s.status, s.count])) },
    };
  });

  app.get('/system-health', { onRequest: read, schema: { tags, summary: 'Whether each part of the platform is working' } }, async () => {
    const timed = async (fn: () => Promise<unknown>) => {
      const start = performance.now();
      try {
        await Promise.race([fn(), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 2_000).unref())]);
        return { status: 'ok', latencyMs: Math.round(performance.now() - start) };
      } catch {
        return { status: 'down', latencyMs: null };
      }
    };
    // Each worker process keeps a heartbeat in Redis for every role that it has.
    const role = async (name: string) => {
      const beat = await redis().get(`${config().QUEUE_PREFIX}:heartbeat:${name}`).catch(() => null);
      return { status: beat && Date.now() - Number(beat) < 20_000 ? 'ok' : 'down', latencyMs: null };
    };
    const [database, cache, executor, gateway, provisioner] = await Promise.all([timed(() => prisma.$queryRaw`SELECT 1`), timed(() => redis().ping()), role('executor'), role('gateway'), role('provisioner')]);
    return { data: { api: { status: 'ok', latencyMs: 0 }, database, redis: cache, executor, gateway, provisioner } };
  });

  // ------------------------------------------------------------------ logs

  const logQuery = z.object({
    level: z.enum(['debug', 'info', 'warn', 'error']).optional(), agentId: z.uuid().optional(), executionId: z.uuid().optional(),
    search: z.string().max(200).optional(), from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
  });
  const LEVELS = ['debug', 'info', 'warn', 'error'] as const;
  const logWhere = (organizationId: string, q: z.infer<typeof logQuery>): Prisma.ExecutionLogWhereInput => ({
    organizationId, ...(q.level ? { level: { in: LEVELS.slice(LEVELS.indexOf(q.level)) } } : {}), ...(q.agentId ? { agentId: q.agentId } : {}), ...(q.executionId ? { executionId: q.executionId } : {}),
    ...(q.search ? { message: { contains: q.search, mode: 'insensitive' } } : {}),
    ...(q.from || q.to ? { createdAt: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) } } : {}),
  });

  app.get('/logs', { onRequest: read, schema: { tags, summary: 'Search logs, newest first. The level includes everything more severe', querystring: logQuery.extend(pageQuery.shape) } }, async (req) => {
    const before = bigCursor(req.query.cursor);
    const rows = await prisma.executionLog.findMany({
      where: { ...logWhere(org(req).organizationId, req.query), ...(before ? { id: { lt: before } } : {}) }, orderBy: { id: 'desc' }, take: req.query.limit + 1,
      include: { execution: { select: { agent: { select: { name: true } } } } },
    });
    return page(rows.map(({ execution, ...r }) => ({ ...r, id: String(r.id), agentName: execution.agent.name })), req.query.limit, (r) => r.id);
  });

  app.get('/logs/download', { onRequest: read, schema: { tags, summary: 'Download up to 10,000 matching log lines', querystring: logQuery } }, async (req, reply) => {
    const rows = await prisma.executionLog.findMany({ where: logWhere(org(req).organizationId, req.query), orderBy: { id: 'desc' }, take: 10_000 });
    const lines = rows.reverse().map((r) => JSON.stringify({ time: r.createdAt, level: r.level, agentId: r.agentId, executionId: r.executionId, message: r.message }));
    return reply.header('content-disposition', 'attachment; filename="logs.jsonl"').type('application/x-ndjson').send(lines.join('\n'));
  });

  // ---------------------------------------------------------------- alerts

  const alertBody = z.object({
    name: z.string().trim().min(1).max(100), agentId: z.uuid().nullable().default(null), condition: z.enum(Object.keys(ALERT_CONDITIONS) as [AlertCondition, ...AlertCondition[]]),
    threshold: z.number().positive(), windowMinutes: z.number().int().min(1).max(10_080).default(60), enabled: z.boolean().default(true),
  });
  const write = requirePermission('alerts:write');
  const checkAgent = async (organizationId: string, agentId: string | null) => agentId && found(await prisma.agent.findFirst({ where: { id: agentId, organizationId } }), 'Agent');

  app.get('/alerts', { onRequest: read, schema: { tags, summary: 'List alert rules' } }, async (req) => ({ data: await prisma.alert.findMany({ where: { organizationId: org(req).organizationId }, orderBy: { createdAt: 'asc' } }) }));

  app.post('/alerts', { onRequest: write, schema: { tags, summary: 'Create an alert rule', body: alertBody } }, async (req, reply) => {
    const { organizationId } = org(req);
    await checkAgent(organizationId, req.body.agentId);
    const a = await prisma.alert.create({ data: { organizationId, ...req.body } });
    await audit(req, 'alert.created', 'alert', a.id, { name: a.name });
    return reply.status(201).send(a);
  });

  app.put('/alerts/:id', { onRequest: write, schema: { tags, summary: 'Change an alert rule', params: idParams, body: alertBody } }, async (req) => {
    const { organizationId } = org(req);
    await checkAgent(organizationId, req.body.agentId);
    await audit(req, 'alert.updated', 'alert', req.params.id);
    return prisma.alert.update({ where: { id: req.params.id, organizationId }, data: req.body });
  });

  app.delete('/alerts/:id', { onRequest: write, schema: { tags, summary: 'Delete an alert rule', params: idParams } }, async (req, reply) => {
    await prisma.alert.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'alert.deleted', 'alert', req.params.id);
    return reply.status(204).send();
  });

  app.get('/notifications', { onRequest: read, schema: { tags, summary: 'List notifications, newest first' } }, async (req) => {
    const where = { organizationId: org(req).organizationId };
    return { data: await prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, take: 50 }), unread: await prisma.notification.count({ where: { ...where, readAt: null } }) };
  });

  app.post('/notifications/read', { onRequest: read, schema: { tags, summary: 'Mark all notifications as read' } }, async (req, reply) => {
    await prisma.notification.updateMany({ where: { organizationId: org(req).organizationId, readAt: null }, data: { readAt: new Date() } });
    return reply.status(204).send();
  });
};
