import { reindexMemories, saveMemory, searchMemory } from '@ap/core';
import { prisma } from '@ap/database';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { badRequest, found } from '../errors.ts';
import { idParams, page, pageQuery, type Routes } from '../http.ts';

export const memoryRoutes: Routes = async (app) => {
  const tags = ['memory'];
  const read = requirePermission('read');
  const write = requirePermission('memory:write');
  const select = {
    id: true, agentId: true, spaceId: true, source: true, content: true, metadata: true, expiresAt: true, createdAt: true,
    agent: { select: { name: true } }, space: { select: { name: true } }, embedding: { select: { model: true } },
  } as const;

  app.get('/memories', { onRequest: read, schema: { tags, summary: 'List memories, newest first', querystring: pageQuery.extend({ agentId: z.uuid().optional(), spaceId: z.uuid().optional(), source: z.enum(['agent', 'user', 'outcome']).optional() }) } }, async (req) => {
    const { limit, cursor, agentId, spaceId, source } = req.query;
    const rows = await prisma.agentMemory.findMany({
      where: { organizationId: org(req).organizationId, ...(agentId ? { agentId } : {}), ...(spaceId ? { spaceId } : {}), ...(source ? { source } : {}), ...(cursor ? { createdAt: { lt: new Date(cursor) } } : {}) },
      select, orderBy: { createdAt: 'desc' }, take: limit + 1,
    });
    return page(rows, limit, (r) => r.createdAt.toISOString());
  });

  app.post('/agents/:id/memories/search', {
    onRequest: read, schema: { tags, summary: 'Search as the agent would', params: idParams, body: z.object({ query: z.string().min(1).max(2_000), limit: z.number().int().min(1).max(50).default(10), topic: z.string().optional(), mode: z.enum(['vector', 'long_term']).default('vector') }) },
  }, async (req) => {
    const { organizationId } = org(req);
    found(await prisma.agent.findFirst({ where: { id: req.params.id, organizationId } }), 'Agent');
    return { data: await searchMemory({ organizationId, agentId: req.params.id, ...req.body }) };
  });

  app.post('/memories', {
    onRequest: write,
    schema: { tags, summary: 'Add knowledge to an agent or to a shared space', body: z.object({ agentId: z.uuid().optional(), spaceId: z.uuid().optional(), content: z.string().trim().min(1).max(20_000), topic: z.string().max(100).optional(), expiresAt: z.iso.datetime().nullable().optional() }) },
  }, async (req, reply) => {
    const { organizationId } = org(req);
    const { agentId, spaceId, content, topic, expiresAt } = req.body;
    if (Boolean(agentId) === Boolean(spaceId)) throw badRequest('Choose either an agent or a shared space');
    if (agentId) found(await prisma.agent.findFirst({ where: { id: agentId, organizationId } }), 'Agent');
    if (spaceId) found(await prisma.memorySpace.findFirst({ where: { id: spaceId, organizationId } }), 'Shared space');
    const id = await saveMemory({ organizationId, agentId, spaceId, content, source: 'user', metadata: topic ? { topic } : {}, ...(expiresAt === undefined ? {} : { expiresAt: expiresAt ? new Date(expiresAt) : null }) });
    await audit(req, 'memory.created', 'memory', id);
    return reply.status(201).send(await prisma.agentMemory.findUnique({ where: { id }, select }));
  });

  app.delete('/memories/:id', { onRequest: write, schema: { tags, summary: 'Delete a memory', params: idParams } }, async (req, reply) => {
    await prisma.agentMemory.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'memory.deleted', 'memory', req.params.id);
    return reply.status(204).send();
  });

  app.post('/agents/:id/memories/reindex', { onRequest: write, schema: { tags, summary: 'Compute embeddings again, after changing the model provider', params: idParams } }, async (req) => {
    const { organizationId } = org(req);
    found(await prisma.agent.findFirst({ where: { id: req.params.id, organizationId } }), 'Agent');
    return { reindexed: await reindexMemories(organizationId, req.params.id) };
  });

  // ---------------------------------------------------------- shared spaces

  app.get('/memory-spaces', { onRequest: read, schema: { tags, summary: 'List shared spaces and who may use them' } }, async (req) => ({
    data: await prisma.memorySpace.findMany({ where: { organizationId: org(req).organizationId }, include: { grants: { include: { agent: { select: { name: true } } } }, _count: { select: { memories: true } } }, orderBy: { name: 'asc' } }),
  }));

  app.post('/memory-spaces', { onRequest: write, schema: { tags, summary: 'Create a shared space', body: z.object({ name: z.string().trim().min(1).max(100) }) } }, async (req, reply) => {
    const s = await prisma.memorySpace.create({ data: { organizationId: org(req).organizationId, name: req.body.name } });
    await audit(req, 'memory_space.created', 'memory_space', s.id, { name: s.name });
    return reply.status(201).send(s);
  });

  app.delete('/memory-spaces/:id', { onRequest: write, schema: { tags, summary: 'Delete a shared space and its memories', params: idParams } }, async (req, reply) => {
    await prisma.memorySpace.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'memory_space.deleted', 'memory_space', req.params.id);
    return reply.status(204).send();
  });

  const grantParams = idParams.extend({ agentId: z.uuid() });
  app.put('/memory-spaces/:id/grants/:agentId', { onRequest: write, schema: { tags, summary: 'Let an agent use a shared space', params: grantParams, body: z.object({ canWrite: z.boolean() }) } }, async (req) => {
    const { organizationId } = org(req);
    const { id: spaceId, agentId } = req.params;
    found(await prisma.memorySpace.findFirst({ where: { id: spaceId, organizationId } }), 'Shared space');
    found(await prisma.agent.findFirst({ where: { id: agentId, organizationId } }), 'Agent');
    await audit(req, 'memory_space.granted', 'memory_space', spaceId, { agentId, canWrite: req.body.canWrite });
    return prisma.memorySpaceGrant.upsert({ where: { spaceId_agentId: { spaceId, agentId } }, update: req.body, create: { spaceId, agentId, ...req.body } });
  });

  app.delete('/memory-spaces/:id/grants/:agentId', { onRequest: write, schema: { tags, summary: 'Take a shared space away from an agent', params: grantParams } }, async (req, reply) => {
    const { id: spaceId, agentId } = req.params;
    found(await prisma.memorySpace.findFirst({ where: { id: spaceId, organizationId: org(req).organizationId } }), 'Shared space');
    await prisma.memorySpaceGrant.delete({ where: { spaceId_agentId: { spaceId, agentId } } });
    await audit(req, 'memory_space.revoked', 'memory_space', spaceId, { agentId });
    return reply.status(204).send();
  });
};
