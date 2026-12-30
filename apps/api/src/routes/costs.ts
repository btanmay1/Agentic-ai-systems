import { budgetStates, prisma, Prisma } from '@ap/database';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { found } from '../errors.ts';
import { idParams, type Routes } from '../http.ts';

export const costRoutes: Routes = async (app) => {
  const tags = ['cost'];
  const read = requirePermission('read');
  const write = requirePermission('budgets:write');
  const amount = z.number().min(0).max(100_000);

  app.get('/costs', { onRequest: read, schema: { tags, summary: 'Usage and cost by day, agent and model', querystring: z.object({ days: z.coerce.number().int().min(1).max(365).default(30), agentId: z.uuid().optional() }) } }, async (req) => {
    const { organizationId } = org(req);
    const { days, agentId } = req.query;
    const since = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() - days + 1));
    const u = Prisma.sql`u.organization_id = ${organizationId}::uuid AND u.created_at >= ${since} ${agentId ? Prisma.sql`AND u.agent_id = ${agentId}::uuid` : Prisma.empty}`;
    const sums = Prisma.sql`coalesce(sum(c.amount_usd), 0)::float8 AS cost, coalesce(sum(u.input_tokens + u.cached_tokens), 0)::float8 AS input_tokens, coalesce(sum(u.output_tokens), 0)::float8 AS output_tokens`;
    const from = Prisma.sql`FROM usage_records u LEFT JOIN cost_records c ON c.usage_record_id = u.id`;
    const [byDay, byAgent, byModel, other, billed] = await Promise.all([
      prisma.$queryRaw`SELECT d AS day, ${sums} FROM generate_series(${since}::timestamp, now() AT TIME ZONE 'UTC', '1 day') d
        LEFT JOIN usage_records u ON date_trunc('day', u.created_at) = d AND ${u} LEFT JOIN cost_records c ON c.usage_record_id = u.id GROUP BY d ORDER BY d`,
      prisma.$queryRaw`SELECT u.agent_id AS "agentId", a.name, ${sums}, count(DISTINCT u.execution_id)::int AS executions ${from} JOIN agents a ON a.id = u.agent_id WHERE ${u} GROUP BY 1, 2 ORDER BY cost DESC, input_tokens DESC LIMIT 50`,
      prisma.$queryRaw`SELECT u.provider, u.model, ${sums}, count(*)::int AS calls, count(*) FILTER (WHERE c.amount_usd IS NULL)::int AS unpriced ${from} WHERE ${u} AND u.kind = 'model' GROUP BY 1, 2 ORDER BY cost DESC LIMIT 50`,
      prisma.$queryRaw<Record<string, number>[]>`SELECT count(*) FILTER (WHERE kind = 'tool')::int AS "toolCalls", coalesce(sum(duration_ms) FILTER (WHERE kind = 'runtime'), 0)::float8 / 1000 AS "runtimeSeconds",
        coalesce(sum(cpu_seconds), 0)::float8 AS "cpuSeconds", coalesce(sum(memory_mb_seconds), 0)::float8 AS "memoryMbSeconds" FROM usage_records u WHERE ${u}`,
      prisma.costRecord.findMany({ where: { organizationId, kind: 'billed', createdAt: { gte: since } }, orderBy: { createdAt: 'desc' } }),
    ]);
    return { since, byDay, byAgent, byModel, resources: other[0], billed: billed.map((b) => ({ id: String(b.id), provider: b.provider, amountUsd: b.amountUsd, note: b.note, createdAt: b.createdAt })) };
  });

  app.post('/costs/billed', { onRequest: write, schema: { tags, summary: 'Record what a provider really charged, to compare with the estimate', body: z.object({ provider: z.string().min(1).max(60), amountUsd: z.number().min(0).max(10_000_000), note: z.string().max(500).default('') }) } }, async (req, reply) => {
    const c = await prisma.costRecord.create({ data: { organizationId: org(req).organizationId, kind: 'billed', ...req.body } });
    await audit(req, 'cost.billed_recorded', 'cost', String(c.id), { amountUsd: c.amountUsd });
    return reply.status(201).send({ ...c, id: String(c.id), usageRecordId: null });
  });

  app.get('/budgets', { onRequest: read, schema: { tags, summary: 'List budgets with their current use' } }, async (req) => ({ data: await budgetStates(prisma, org(req).organizationId) }));

  app.put('/budgets', {
    onRequest: write,
    schema: { tags, summary: 'Set a budget. Executions stop when it is used up', body: z.object({ agentId: z.uuid().nullable().default(null), metric: z.enum(['cost_usd', 'tokens', 'executions']), period: z.enum(['day', 'month']), amount: z.number().positive() }) },
  }, async (req) => {
    const { organizationId } = org(req);
    const { agentId, metric, period, amount } = req.body;
    if (agentId) found(await prisma.agent.findFirst({ where: { id: agentId, organizationId } }), 'Agent');
    const old = await prisma.budgetLimit.findFirst({ where: { organizationId, agentId, metric, period } });
    const b = old ? await prisma.budgetLimit.update({ where: { id: old.id }, data: { amount } }) : await prisma.budgetLimit.create({ data: { organizationId, agentId, metric, period, amount } });
    await audit(req, 'budget.set', 'budget', b.id, { metric, period, amount });
    return b;
  });

  app.delete('/budgets/:id', { onRequest: write, schema: { tags, summary: 'Remove a budget', params: idParams } }, async (req, reply) => {
    await prisma.budgetLimit.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'budget.deleted', 'budget', req.params.id);
    return reply.status(204).send();
  });

  app.get('/prices', { onRequest: read, schema: { tags, summary: 'Model prices in USD per million tokens' } }, async (req) => {
    const rows = await prisma.modelPrice.findMany({ where: { OR: [{ organizationId: null }, { organizationId: org(req).organizationId }] }, orderBy: { model: 'asc' } });
    const own = new Set(rows.filter((r) => r.organizationId).map((r) => r.model));
    return { data: rows.filter((r) => r.organizationId || !own.has(r.model)).map(({ organizationId, ...r }) => ({ ...r, custom: organizationId !== null })) };
  });

  app.put('/prices', { onRequest: write, schema: { tags, summary: 'Set the price of a model for this organization', body: z.object({ model: z.string().trim().min(1).max(200), inputPerMTok: amount, outputPerMTok: amount, cachedPerMTok: amount, cacheWritePerMTok: amount }) } }, async (req) => {
    const { organizationId } = org(req);
    const old = await prisma.modelPrice.findFirst({ where: { organizationId, model: req.body.model } });
    await audit(req, 'price.set', 'price', req.body.model);
    return old ? prisma.modelPrice.update({ where: { id: old.id }, data: req.body }) : prisma.modelPrice.create({ data: { organizationId, ...req.body } });
  });

  app.delete('/prices/:id', { onRequest: write, schema: { tags, summary: 'Go back to the default price', params: idParams } }, async (req, reply) => {
    await prisma.modelPrice.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'price.deleted', 'price', req.params.id);
    return reply.status(204).send();
  });
};
