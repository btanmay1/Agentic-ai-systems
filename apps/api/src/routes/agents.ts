import { loadProvider } from '@ap/core';
import { insertVersion, prisma, saveCredential, toDefinition, versionInclude, visibleTools, type Db, type Prisma } from '@ap/database';
import { proposeAgent, ProviderError } from '@ap/providers';
import { ACTIVE_DEPLOYMENT, agentDefinitionSchema, can, INCOMING_DEPLOYMENT, MOCK_MODEL, type AgentDefinition } from '@ap/shared';
import { z } from 'zod';
import { audit, org, requirePermission, type OrgContext } from '../auth.ts';
import { badRequest, conflict, found, HttpError } from '../errors.ts';
import { idParams, type Routes } from '../http.ts';

const LIVE = [...ACTIVE_DEPLOYMENT, ...INCOMING_DEPLOYMENT];

/** Checks everything a definition refers to, and settles the approval rules. */
export async function checkDefinition(db: Db, ctx: OrgContext, d: AgentDefinition): Promise<{ definition: AgentDefinition; toolIds: Map<string, string> }> {
  const { organizationId } = ctx;
  if (new Set(d.tools.map((t) => t.name)).size !== d.tools.length) throw badRequest('A tool is listed twice');
  const rows = await db.tool.findMany({ where: { name: { in: d.tools.map((t) => t.name) }, ...visibleTools(organizationId) } });
  const byName = new Map(rows.map((r) => [r.name, r]));
  const ids = [...d.tools.flatMap((t) => (t.integrationId ? [t.integrationId] : [])), ...(d.config.providerId ? [d.config.providerId] : [])];
  const integrations = new Map((await db.integration.findMany({ where: { id: { in: ids }, organizationId } })).map((i) => [i.id, i]));

  const provider = d.config.providerId ? integrations.get(d.config.providerId) : null;
  if (provider === undefined || (provider && !provider.kind.startsWith('llm_'))) throw badRequest('Choose a connected model provider');
  if (!provider && d.config.model !== MOCK_MODEL) throw badRequest(`Connect a model provider to use ${d.config.model}, or use ${MOCK_MODEL}`);

  const tools = d.tools.map((t) => {
    const row = byName.get(t.name);
    if (!row) throw badRequest(`There is no tool named ${t.name}`);
    if (t.integrationId && integrations.get(t.integrationId)?.kind !== row.integrationKind) throw badRequest(`${t.name} needs an integration of the kind ${row.integrationKind}`);
    const requireApproval = t.requireApproval ?? row.risk !== 'safe';
    if (!requireApproval && row.risk === 'dangerous' && !can(ctx.role, 'integrations:write')) {
      throw new HttpError(403, 'forbidden', `Only an admin can let ${t.name} run without approval`);
    }
    return { ...t, requireApproval };
  });
  return { definition: { ...d, tools }, toolIds: new Map(rows.map((r) => [r.name, r.id])) };
}

export const agentRoutes: Routes = async (app) => {
  const tags = ['agents'];
  const read = requirePermission('read');
  const write = requirePermission('agents:write');
  const load = async (req: { org: OrgContext | null }, id: string) => found(await prisma.agent.findFirst({ where: { id, organizationId: req.org!.organizationId } }), 'Agent');

  app.get('/agents', {
    onRequest: read,
    schema: { tags, summary: 'List agents', querystring: z.object({ search: z.string().max(100).optional(), category: z.string().optional(), tag: z.string().optional(), archived: z.enum(['true', 'false']).default('false') }) },
  }, async (req) => {
    const { search, category, tag, archived } = req.query;
    const { organizationId } = org(req);
    const agents = await prisma.agent.findMany({
      where: {
        organizationId, archivedAt: archived === 'true' ? { not: null } : null, ...(category ? { category } : {}), ...(tag ? { tags: { has: tag } } : {}),
        ...(search ? { OR: [{ name: { contains: search, mode: 'insensitive' } }, { description: { contains: search, mode: 'insensitive' } }] } : {}),
      },
      orderBy: { updatedAt: 'desc' }, take: 500,
      include: { versions: { orderBy: { version: 'desc' }, take: 1, include: { config: { select: { model: true } } } }, deployments: { orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, status: true, version: { select: { version: true } } } } },
    });
    const stats = await prisma.$queryRaw<{ agent_id: string; total: number; succeeded: number; failed: number; cost: number; last: Date | null }[]>`
      SELECT agent_id, count(*)::int AS total, count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
        count(*) FILTER (WHERE status IN ('failed', 'timed_out'))::int AS failed, coalesce(sum(estimated_cost_usd), 0)::float8 AS cost, max(queued_at) AS last
      FROM agent_executions WHERE organization_id = ${organizationId}::uuid AND queued_at > now() - interval '30 days' GROUP BY agent_id`;
    const byId = new Map(stats.map((s) => [s.agent_id, s]));
    return {
      data: agents.map(({ versions, deployments, ...a }) => {
        const d = deployments.find((x) => LIVE.includes(x.status as never)) ?? deployments[0];
        const s = byId.get(a.id);
        return {
          ...a, model: versions[0]?.config?.model ?? null, deployment: d ? { id: d.id, status: d.status, version: d.version.version } : null,
          last30Days: { executions: s?.total ?? 0, succeeded: s?.succeeded ?? 0, failed: s?.failed ?? 0, estimatedCostUsd: s?.cost ?? 0 }, lastActivityAt: s?.last ?? null,
        };
      }),
    };
  });

  app.post('/agents', { onRequest: write, schema: { tags, summary: 'Create an agent', body: agentDefinitionSchema } }, async (req, reply) => {
    const ctx = org(req);
    const agent = await prisma.$transaction(async (tx) => {
      const { definition: d, toolIds } = await checkDefinition(tx, ctx, req.body);
      const a = await tx.agent.create({ data: { organizationId: ctx.organizationId, name: d.name, description: d.description, icon: d.icon, category: d.category, tags: d.tags } });
      await insertVersion(tx, a.id, 1, d, toolIds, ctx.actor.name, 'First version');
      return a;
    });
    await audit(req, 'agent.created', 'agent', agent.id, { name: agent.name });
    return reply.status(201).send(agent);
  });

  app.get('/agents/:id', { onRequest: read, schema: { tags, summary: 'Get an agent with its newest configuration', params: idParams } }, async (req) => {
    const a = await load(req, req.params.id);
    const v = await prisma.agentVersion.findUniqueOrThrow({ where: { agentId_version: { agentId: a.id, version: a.latestVersion } }, include: versionInclude });
    const deployments = await prisma.agentDeployment.findMany({ where: { agentId: a.id, status: { in: LIVE } }, include: { version: { select: { version: true } } } });
    const d = deployments.find((x) => x.status === 'running' || x.status === 'paused') ?? deployments[0];
    return { ...a, definition: toDefinition(a, v), deployment: d ? { id: d.id, status: d.status, version: d.version.version } : null };
  });

  app.put('/agents/:id', {
    onRequest: write,
    schema: { tags, summary: 'Save a new version', params: idParams, body: agentDefinitionSchema.extend({ note: z.string().max(500).default(''), baseVersion: z.number().int().optional() }) },
  }, async (req) => {
    const ctx = org(req);
    const { note, baseVersion, ...body } = req.body;
    await load(req, req.params.id);
    const updated = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM agents WHERE id = ${req.params.id}::uuid FOR UPDATE`;
      const a = await tx.agent.findUniqueOrThrow({ where: { id: req.params.id } });
      if (a.archivedAt) throw conflict('This agent is archived');
      if (baseVersion && baseVersion !== a.latestVersion) throw conflict(`Someone saved version ${a.latestVersion} while you were editing. Reload to see it`);
      const { definition: d, toolIds } = await checkDefinition(tx, ctx, body);
      const version = a.latestVersion + 1;
      await insertVersion(tx, a.id, version, d, toolIds, ctx.actor.name, note);
      return tx.agent.update({ where: { id: a.id }, data: { name: d.name, description: d.description, icon: d.icon, category: d.category, tags: d.tags, latestVersion: version } });
    });
    await audit(req, 'agent.version_saved', 'agent', updated.id, { version: updated.latestVersion });
    return updated;
  });

  app.delete('/agents/:id', { onRequest: write, schema: { tags, summary: 'Archive an agent. Its history is kept', params: idParams } }, async (req, reply) => {
    const a = await load(req, req.params.id);
    if (await prisma.agentDeployment.count({ where: { agentId: a.id, status: { in: LIVE } } })) throw conflict('Terminate the deployment first');
    await prisma.$transaction([
      prisma.agent.update({ where: { id: a.id }, data: { archivedAt: new Date() } }),
      prisma.scheduledTrigger.updateMany({ where: { agentId: a.id }, data: { enabled: false } }),
    ]);
    await audit(req, 'agent.archived', 'agent', a.id);
    return reply.status(204).send();
  });

  app.post('/agents/:id/restore', { onRequest: write, schema: { tags, summary: 'Bring an archived agent back', params: idParams } }, async (req) => {
    const a = await load(req, req.params.id);
    await audit(req, 'agent.restored', 'agent', a.id);
    return prisma.agent.update({ where: { id: a.id }, data: { archivedAt: null } });
  });

  app.get('/agents/:id/versions', { onRequest: read, schema: { tags, summary: 'List versions with their configurations', params: idParams } }, async (req) => {
    const a = await load(req, req.params.id);
    const versions = await prisma.agentVersion.findMany({ where: { agentId: a.id }, orderBy: { version: 'desc' }, include: versionInclude, take: 100 });
    return { data: versions.map((v) => ({ id: v.id, version: v.version, note: v.note, createdBy: v.createdBy, createdAt: v.createdAt, definition: toDefinition(a, v) })) };
  });

  // ------------------------------------------------ natural language builder

  app.post('/agents/propose', {
    onRequest: write, config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
    schema: { tags, summary: 'Draft a configuration from a description. Nothing is saved', body: z.object({ description: z.string().trim().min(10).max(5_000), providerId: z.uuid().nullable().default(null), model: z.string().max(200).optional() }) },
  }, async (req) => {
    const { organizationId } = org(req);
    const { description, providerId, model } = req.body;
    if (providerId) {
      const p = await prisma.integration.findFirst({ where: { id: providerId, organizationId, kind: { startsWith: 'llm_' } } });
      if (!p) throw badRequest('Choose a connected model provider');
      if (!model) throw badRequest('Choose a model');
    }
    const { provider } = await loadProvider(organizationId, providerId);
    const tools = await prisma.tool.findMany({ where: visibleTools(organizationId) });
    try {
      const proposal = await proposeAgent(description, provider, model ?? MOCK_MODEL, tools, AbortSignal.timeout(120_000));
      return { ...proposal, definition: { ...proposal.definition, config: { ...proposal.definition.config, providerId } } };
    } catch (err) {
      if (err instanceof ProviderError) throw new HttpError(502, 'provider_error', err.message);
      throw err;
    }
  });

  // -------------------------------------------------------------- templates

  app.get('/templates', { onRequest: read, schema: { tags, summary: 'List templates' } }, async (req) => ({
    data: await prisma.agentTemplate.findMany({ where: { organizationId: org(req).organizationId }, orderBy: { name: 'asc' } }),
  }));

  app.post('/templates', { onRequest: write, schema: { tags, summary: 'Save a template', body: z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(1000).default(''), definition: agentDefinitionSchema }) } }, async (req, reply) => {
    const { definition } = await checkDefinition(prisma, org(req), req.body.definition);
    const t = await prisma.agentTemplate.create({ data: { organizationId: org(req).organizationId, name: req.body.name, description: req.body.description, definition: definition as unknown as Prisma.InputJsonObject } });
    await audit(req, 'template.created', 'template', t.id, { name: t.name });
    return reply.status(201).send(t);
  });

  app.delete('/templates/:id', { onRequest: write, schema: { tags, summary: 'Delete a template', params: idParams } }, async (req, reply) => {
    await prisma.agentTemplate.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'template.deleted', 'template', req.params.id);
    return reply.status(204).send();
  });

  // ---------------------------------------------------------------- secrets

  app.get('/agents/:id/secrets', { onRequest: read, schema: { tags, summary: 'List secret names. Values are never returned', params: idParams } }, async (req) => {
    const a = await load(req, req.params.id);
    return { data: await prisma.agentSecret.findMany({ where: { agentId: a.id }, select: { name: true, createdAt: true }, orderBy: { name: 'asc' } }) };
  });

  app.put('/agents/:id/secrets/:name', {
    onRequest: write, schema: { tags, summary: 'Set a secret', params: idParams.extend({ name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/, 'Use a name like MY_TOKEN') }), body: z.object({ value: z.string().min(4).max(10_000) }) },
  }, async (req, reply) => {
    const a = await load(req, req.params.id);
    const { name } = req.params;
    await prisma.$transaction(async (tx) => {
      const old = await tx.agentSecret.findUnique({ where: { agentId_name: { agentId: a.id, name } } });
      if (old) await tx.encryptedCredential.delete({ where: { id: old.credentialId } });
      await tx.agentSecret.create({ data: { agentId: a.id, name, credentialId: await saveCredential(tx, a.organizationId, req.body.value) } });
    });
    await audit(req, 'agent.secret_set', 'agent', a.id, { name });
    return reply.status(204).send();
  });

  app.delete('/agents/:id/secrets/:name', { onRequest: write, schema: { tags, summary: 'Delete a secret', params: idParams.extend({ name: z.string() }) } }, async (req, reply) => {
    const a = await load(req, req.params.id);
    const s = found(await prisma.agentSecret.findUnique({ where: { agentId_name: { agentId: a.id, name: req.params.name } } }), 'Secret');
    await prisma.encryptedCredential.delete({ where: { id: s.credentialId } });
    await audit(req, 'agent.secret_deleted', 'agent', a.id, { name: s.name });
    return reply.status(204).send();
  });
};
