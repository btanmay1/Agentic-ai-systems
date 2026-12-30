import { prisma, saveCredential, visibleTools, type Integration, type Prisma } from '@ap/database';
import { findBuiltin, INTEGRATION_KINDS, schemaProblem } from '@ap/tool-registry';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { badRequest, conflict, found } from '../errors.ts';
import { idParams, type Routes } from '../http.ts';

const view = (i: Integration) => ({ id: i.id, kind: i.kind, name: i.name, settings: i.settings, hasSecret: i.credentialId !== null, createdAt: i.createdAt, updatedAt: i.updatedAt });

const toolBody = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/, 'Use lowercase letters, digits and _'),
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().min(1).max(2_000),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().regex(/^\/[^?#\s]*$/, 'Start with / and leave out the query'),
  integrationId: z.uuid(),
  inputSchema: z.record(z.string(), z.unknown()),
  timeoutSeconds: z.number().int().min(1).max(120).default(30),
  maxRetries: z.number().int().min(0).max(5).default(0),
});

export const toolRoutes: Routes = async (app) => {
  const tags = ['tools'];
  const read = requirePermission('read');
  const write = requirePermission('tools:write');
  const admin = requirePermission('integrations:write');

  app.get('/tools', { onRequest: read, schema: { tags, summary: 'List tools' } }, async (req) => {
    const { organizationId } = org(req);
    const tools = await prisma.tool.findMany({ where: visibleTools(organizationId), orderBy: [{ category: 'asc' }, { name: 'asc' }] });
    const uses = await prisma.$queryRaw<{ tool_id: string; agents: number }[]>`
      SELECT t.tool_id, count(DISTINCT v.agent_id)::int AS agents FROM agent_tools t JOIN agent_versions v ON v.id = t.version_id
      JOIN agents a ON a.id = v.agent_id AND a.latest_version = v.version AND a.archived_at IS NULL WHERE a.organization_id = ${organizationId}::uuid GROUP BY t.tool_id`;
    const byId = new Map(uses.map((u) => [u.tool_id, u.agents]));
    return { data: tools.map(({ organizationId: owner, ...t }) => ({ ...t, builtin: owner === null, agents: byId.get(t.id) ?? 0 })) };
  });

  const check = async (organizationId: string, b: z.infer<typeof toolBody>) => {
    if (findBuiltin(b.name)) throw conflict('A built-in tool has that name');
    const problem = schemaProblem(b.inputSchema);
    if (problem) throw badRequest(`Input schema: ${problem}`);
    const fields = Object.keys((b.inputSchema.properties ?? {}) as object);
    for (const m of b.path.matchAll(/\{(\w+)\}/g)) if (!fields.includes(m[1]!)) throw badRequest(`The path uses {${m[1]}}, which the input schema does not define`);
    if (!(await prisma.integration.findFirst({ where: { id: b.integrationId, organizationId, kind: 'http_api' } }))) throw badRequest('Choose an HTTP API integration');
    return {
      name: b.name, title: b.title, description: b.description, category: 'custom', risk: b.method === 'GET' ? 'sensitive' : 'dangerous', location: 'gateway',
      inputSchema: b.inputSchema as Prisma.InputJsonObject, outputSchema: { type: 'string' }, timeoutSeconds: b.timeoutSeconds, maxRetries: b.maxRetries,
      integrationId: b.integrationId, config: { method: b.method, path: b.path },
    };
  };

  app.post('/tools', { onRequest: write, schema: { tags, summary: 'Create a custom API tool', body: toolBody } }, async (req, reply) => {
    const { organizationId } = org(req);
    const t = await prisma.tool.create({ data: { ...(await check(organizationId, req.body)), organizationId } });
    await audit(req, 'tool.created', 'tool', t.id, { name: t.name });
    return reply.status(201).send(t);
  });

  app.put('/tools/:id', { onRequest: write, schema: { tags, summary: 'Change a custom tool', params: idParams, body: toolBody } }, async (req) => {
    const { organizationId } = org(req);
    const old = found(await prisma.tool.findFirst({ where: { id: req.params.id, organizationId } }), 'Tool');
    const data = await check(organizationId, req.body);
    // Agents were given the tool at a certain risk. Raising it needs a new grant.
    if (old.risk !== data.risk && (await prisma.agentTool.count({ where: { toolId: old.id } }))) throw conflict('Agents use this tool. Create a new tool to change between reading and writing');
    await audit(req, 'tool.updated', 'tool', old.id, { name: data.name });
    return prisma.tool.update({ where: { id: old.id }, data });
  });

  app.delete('/tools/:id', { onRequest: write, schema: { tags, summary: 'Delete a custom tool that no agent uses', params: idParams } }, async (req, reply) => {
    await prisma.tool.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'tool.deleted', 'tool', req.params.id);
    return reply.status(204).send();
  });

  // ----------------------------------------------------------- integrations

  app.get('/integration-kinds', { onRequest: read, schema: { tags, summary: 'The kinds of integration that can be connected' } }, async () => ({
    data: Object.entries(INTEGRATION_KINDS).map(([kind, k]) => ({ kind, title: k.title, description: k.description, category: k.category, secret: k.secret, secretRequired: k.secretRequired, settingsSchema: z.toJSONSchema(k.settings, { io: 'input', unrepresentable: 'any' }) })),
  }));

  app.get('/integrations', { onRequest: read, schema: { tags, summary: 'List integrations. Secrets are never returned' } }, async (req) => ({
    data: (await prisma.integration.findMany({ where: { organizationId: org(req).organizationId }, orderBy: { name: 'asc' } })).map(view),
  }));

  const settingsFor = (kind: string, settings: unknown): Prisma.InputJsonObject => {
    const k = INTEGRATION_KINDS[kind];
    if (!k) throw badRequest('Unknown kind of integration');
    const parsed = k.settings.safeParse(settings);
    if (!parsed.success) throw badRequest(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    return parsed.data as Prisma.InputJsonObject;
  };
  const name = z.string().trim().min(1).max(100);
  const settings = z.record(z.string(), z.unknown()).default({});

  app.post('/integrations', { onRequest: admin, schema: { tags, summary: 'Connect an integration', body: z.object({ kind: z.string(), name, settings, secret: z.string().min(1).max(10_000).optional() }) } }, async (req, reply) => {
    const { organizationId } = org(req);
    const { kind, secret } = req.body;
    const data = settingsFor(kind, req.body.settings);
    if (INTEGRATION_KINDS[kind]!.secretRequired && !secret) throw badRequest(`${INTEGRATION_KINDS[kind]!.secret} is required`);
    const row = await prisma.$transaction(async (tx) =>
      tx.integration.create({ data: { organizationId, kind, name: req.body.name, settings: data, credentialId: secret ? await saveCredential(tx, organizationId, secret) : null } }));
    await audit(req, 'integration.created', 'integration', row.id, { kind, name: row.name });
    return reply.status(201).send(view(row));
  });

  app.put('/integrations/:id', { onRequest: admin, schema: { tags, summary: 'Change an integration. Leave the secret out to keep it', params: idParams, body: z.object({ name, settings, secret: z.string().min(1).max(10_000).optional() }) } }, async (req) => {
    const { organizationId } = org(req);
    const old = found(await prisma.integration.findFirst({ where: { id: req.params.id, organizationId } }), 'Integration');
    const data = settingsFor(old.kind, req.body.settings);
    // A saved secret must not be sent to a new address without the person who knows it.
    const target = (s: unknown) => JSON.stringify(['baseUrl', 'url', 'host', 'port'].map((k) => (s as Record<string, unknown>)[k] ?? null));
    if (old.credentialId && !req.body.secret && target(old.settings) !== target(data)) throw badRequest('Enter the secret again to change the address');
    const row = await prisma.$transaction(async (tx) => {
      const credentialId = req.body.secret ? await saveCredential(tx, organizationId, req.body.secret) : old.credentialId;
      const updated = await tx.integration.update({ where: { id: old.id }, data: { name: req.body.name, settings: data, credentialId } });
      if (old.credentialId && old.credentialId !== credentialId) await tx.encryptedCredential.delete({ where: { id: old.credentialId } });
      return updated;
    });
    await audit(req, 'integration.updated', 'integration', row.id, { name: row.name, secretChanged: Boolean(req.body.secret) });
    return view(row);
  });

  app.delete('/integrations/:id', { onRequest: admin, schema: { tags, summary: 'Disconnect an integration that nothing uses', params: idParams } }, async (req, reply) => {
    const old = found(await prisma.integration.findFirst({ where: { id: req.params.id, organizationId: org(req).organizationId } }), 'Integration');
    await prisma.$transaction(async (tx) => {
      await tx.integration.delete({ where: { id: old.id } });
      if (old.credentialId) await tx.encryptedCredential.delete({ where: { id: old.credentialId } });
    });
    await audit(req, 'integration.deleted', 'integration', old.id, { name: old.name });
    return reply.status(204).send();
  });
};
