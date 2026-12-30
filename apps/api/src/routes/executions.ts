import { cancelExecution, createExecution, recordEvent, requeueIfDecided } from '@ap/core';
import { prisma, type AgentExecution, type Prisma } from '@ap/database';
import { EXECUTION_STATUSES, isFinished, redact, redactText } from '@ap/shared';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { conflict, found } from '../errors.ts';
import { bigCursor, idParams, page, pageQuery, type Routes } from '../http.ts';

const include = { agent: { select: { id: true, name: true, icon: true } }, version: { select: { version: true, config: { select: { model: true, maxSteps: true, maxCostUsd: true, timeoutSeconds: true } } } } } satisfies Prisma.AgentExecutionInclude;

/** What clients see. Leases and epochs stay inside. */
function view<T extends AgentExecution>({ epoch: _e, leasedUntil: _l, availableAt: _a, cancelRequested: _c, ...e }: T) {
  return { ...e, input: redactText(e.input) };
}

export const executionRoutes: Routes = async (app) => {
  const tags = ['executions'];
  const read = requirePermission('read');
  const write = requirePermission('executions:write');
  const load = async (req: FastifyRequest, id: string) => found(await prisma.agentExecution.findFirst({ where: { id, organizationId: org(req).organizationId }, include }), 'Execution');

  app.post('/agents/:id/executions', {
    onRequest: write,
    schema: {
      tags, summary: 'Start an execution. Repeating an idempotency key returns the first execution', params: idParams,
      headers: z.object({ 'idempotency-key': z.string().min(1).max(200).optional() }),
      body: z.object({ input: z.string().trim().min(1).max(100_000), conversationId: z.string().min(1).max(200).optional(), idempotencyKey: z.string().min(1).max(200).optional() }),
    },
  }, async (req, reply) => {
    const { organizationId, actor } = org(req);
    found(await prisma.agent.findFirst({ where: { id: req.params.id, organizationId } }), 'Agent');
    const key = req.body.idempotencyKey ?? req.headers['idempotency-key'];
    const { execution, created } = await createExecution({
      organizationId, agentId: req.params.id, input: req.body.input, source: actor.type === 'api_key' ? 'api' : 'manual',
      conversationId: req.body.conversationId, idempotencyKey: key ? `client:${key}` : null,
    });
    if (execution.agentId !== req.params.id) throw conflict('That idempotency key was used for another agent');
    return reply.status(created ? 201 : 200).send(view(execution));
  });

  app.get('/executions', {
    onRequest: read,
    schema: {
      tags, summary: 'List executions, newest first',
      querystring: pageQuery.extend({
        agentId: z.uuid().optional(), deploymentId: z.uuid().optional(), triggerId: z.uuid().optional(), workflowRunId: z.uuid().optional(), status: z.enum(EXECUTION_STATUSES).optional(),
        source: z.string().max(20).optional(), search: z.string().max(200).optional(), from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
      }),
    },
  }, async (req) => {
    const { limit, cursor, search, from, to, ...exact } = req.query;
    const filters = Object.fromEntries(Object.entries(exact).filter(([, v]) => v !== undefined));
    const upper = [cursor, to].filter((v): v is string => Boolean(v)).map((v) => new Date(v)).sort((a, b) => a.getTime() - b.getTime())[0];
    const rows = await prisma.agentExecution.findMany({
      where: {
        organizationId: org(req).organizationId, ...filters,
        ...(from || upper ? { queuedAt: { ...(from ? { gte: new Date(from) } : {}), ...(upper ? { lt: upper } : {}) } } : {}),
        ...(search ? { OR: [{ input: { contains: search, mode: 'insensitive' } }, { output: { contains: search, mode: 'insensitive' } }, { error: { contains: search, mode: 'insensitive' } }] } : {}),
      },
      include, orderBy: { queuedAt: 'desc' }, take: limit + 1,
    });
    const result = page(rows, limit, (r) => r.queuedAt.toISOString());
    return { ...result, data: result.data.map((e) => ({ ...view(e), input: redactText(e.input).slice(0, 300), output: e.output?.slice(0, 300) ?? null })) };
  });

  app.get('/executions/:id', { onRequest: read, schema: { tags, summary: 'Get an execution', params: idParams } }, async (req) => view(await load(req, req.params.id)));

  app.get('/executions/:id/events', { onRequest: read, schema: { tags, summary: 'The timeline of an execution, oldest first', params: idParams, querystring: z.object({ after: z.string().optional(), limit: z.coerce.number().int().min(1).max(1000).default(500) }) } }, async (req) => {
    const e = await load(req, req.params.id);
    const after = bigCursor(req.query.after);
    const rows = await prisma.executionEvent.findMany({ where: { executionId: e.id, ...(after ? { id: { gt: after } } : {}) }, orderBy: { id: 'asc' }, take: req.query.limit });
    return { data: rows.map((r) => ({ ...r, id: String(r.id) })) };
  });

  app.get('/executions/:id/logs', { onRequest: read, schema: { tags, summary: 'The logs of an execution, oldest first', params: idParams } }, async (req) => {
    const e = await load(req, req.params.id);
    const rows = await prisma.executionLog.findMany({ where: { executionId: e.id }, orderBy: { id: 'asc' }, take: 5_000 });
    return { data: rows.map((r) => ({ ...r, id: String(r.id) })) };
  });

  app.get('/executions/:id/tool-calls', { onRequest: read, schema: { tags, summary: 'The tool calls of an execution', params: idParams } }, async (req) => {
    const e = await load(req, req.params.id);
    const calls = await prisma.toolCall.findMany({ where: { executionId: e.id }, orderBy: { createdAt: 'asc' } });
    return { data: calls.map((c) => ({ ...c, input: redact(c.input), output: c.output === null ? null : redactText(c.output) })) };
  });

  app.get('/executions/:id/artifacts', { onRequest: read, schema: { tags, summary: 'The files that an execution wrote', params: idParams } }, async (req) => {
    const e = await load(req, req.params.id);
    return { data: await prisma.executionArtifact.findMany({ where: { executionId: e.id }, select: { id: true, path: true, size: true, updatedAt: true }, orderBy: { path: 'asc' } }) };
  });

  app.get('/executions/:id/artifacts/:artifactId', { onRequest: read, schema: { tags, summary: 'Download a file', params: idParams.extend({ artifactId: z.uuid() }) } }, async (req, reply) => {
    const e = await load(req, req.params.id);
    const f = found(await prisma.executionArtifact.findFirst({ where: { id: req.params.artifactId, executionId: e.id } }), 'File');
    // Always a download: an agent could have written HTML.
    return reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.path.split('/').at(-1)!)}`).type('application/octet-stream').send(Buffer.from(f.content));
  });

  app.post('/executions/:id/cancel', { onRequest: write, schema: { tags, summary: 'Stop an execution', params: idParams } }, async (req) => {
    const e = await load(req, req.params.id);
    if (isFinished(e.status)) throw conflict('This execution has already ended');
    await cancelExecution(e);
    await audit(req, 'execution.cancelled', 'execution', e.id);
    return view(await load(req, e.id));
  });

  app.post('/executions/:id/retry', { onRequest: write, schema: { tags, summary: 'Start a new execution with the same input', params: idParams } }, async (req, reply) => {
    const e = await load(req, req.params.id);
    if (!isFinished(e.status)) throw conflict('This execution has not ended yet');
    const { execution } = await createExecution({ organizationId: e.organizationId, agentId: e.agentId, input: e.input, conversationId: e.conversationId, source: org(req).actor.type === 'api_key' ? 'api' : 'manual' });
    return reply.status(201).send(view(execution));
  });

  app.get('/approvals', { onRequest: read, schema: { tags, summary: 'Tool calls that wait for a person' } }, async (req) => {
    const calls = await prisma.toolCall.findMany({
      where: { status: 'pending_approval', execution: { organizationId: org(req).organizationId } }, orderBy: { createdAt: 'asc' }, take: 200,
      include: { execution: { select: { id: true, agent: { select: { id: true, name: true, icon: true } } } } },
    });
    return { data: calls.map((c) => ({ ...c, input: redact(c.input) })) };
  });

  app.post('/executions/:id/tool-calls/:callId/decision', {
    onRequest: requirePermission('approvals:decide'),
    schema: { tags, summary: 'Approve or deny a tool call', params: idParams.extend({ callId: z.string() }), body: z.object({ approve: z.boolean(), note: z.string().max(2_000).optional() }) },
  }, async (req) => {
    const e = await load(req, req.params.id);
    const { approve, note } = req.body;
    const { actor } = org(req);
    const { count } = await prisma.toolCall.updateMany({
      where: { executionId: e.id, callId: req.params.callId, status: 'pending_approval' },
      data: { status: approve ? 'approved' : 'denied', decidedBy: actor.name, decidedAt: new Date(), note: note ?? null, ...(approve ? {} : { finishedAt: new Date() }) },
    });
    if (!count) throw conflict('This call is not waiting for a decision');
    const call = await prisma.toolCall.findUniqueOrThrow({ where: { executionId_callId: { executionId: e.id, callId: req.params.callId } } });
    await recordEvent(e, approve ? 'approval.granted' : 'approval.denied', `${actor.name} ${approve ? 'approved' : 'denied'} ${call.toolName}`, { callId: call.callId, tool: call.toolName, ...(note ? { note } : {}) });
    await audit(req, approve ? 'tool_call.approved' : 'tool_call.denied', 'execution', e.id, { tool: call.toolName, callId: call.callId });
    await requeueIfDecided(e);
    return { callId: call.callId, status: call.status };
  });
};
