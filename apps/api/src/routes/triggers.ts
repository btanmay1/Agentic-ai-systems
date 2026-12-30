import { hashToken, newToken } from '@ap/config';
import { fireTrigger } from '@ap/core';
import { prisma, type ScheduledTrigger } from '@ap/database';
import { nextRun } from '@ap/shared';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { badRequest, found, HttpError, notFound } from '../errors.ts';
import { idParams, type Routes } from '../http.ts';

const view = ({ tokenHash: _, ...t }: ScheduledTrigger) => t;

const body = z.object({
  name: z.string().trim().min(1).max(100),
  input: z.string().trim().min(1).max(50_000),
  enabled: z.boolean().default(true),
  cron: z.string().max(100).nullable().default(null),
  timezone: z.string().max(60).default('UTC'),
  runAt: z.iso.datetime().nullable().default(null),
  eventType: z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/).nullable().default(null),
});

/** The columns that depend on the kind of trigger. */
function timing(kind: string, b: z.infer<typeof body>) {
  if (kind === 'cron') {
    if (!b.cron) throw badRequest('Enter a cron expression');
    try {
      return { cron: b.cron, timezone: b.timezone, nextRunAt: nextRun(b.cron, b.timezone), runAt: null, eventType: null };
    } catch (err) {
      throw badRequest(`Schedule: ${err instanceof Error ? err.message : 'not valid'}`);
    }
  }
  if (kind === 'once') {
    if (!b.runAt || new Date(b.runAt) <= new Date()) throw badRequest('Choose a time in the future');
    return { cron: null, runAt: new Date(b.runAt), nextRunAt: new Date(b.runAt), eventType: null };
  }
  if (kind === 'event' && !b.eventType) throw badRequest('Enter an event type');
  return { cron: null, runAt: null, nextRunAt: null, eventType: kind === 'event' ? b.eventType : null };
}

export const triggerRoutes: Routes = async (app) => {
  const tags = ['triggers'];
  const read = requirePermission('read');
  const write = requirePermission('triggers:write');
  const hookUrl = (token: string) => `/api/v1/hooks/${token}`;

  app.get('/triggers', { onRequest: read, schema: { tags, summary: 'List triggers', querystring: z.object({ agentId: z.uuid().optional() }) } }, async (req) => ({
    data: (await prisma.scheduledTrigger.findMany({ where: { organizationId: org(req).organizationId, ...(req.query.agentId ? { agentId: req.query.agentId } : {}) }, include: { agent: { select: { name: true } } }, orderBy: { createdAt: 'desc' } })).map(view),
  }));

  app.post('/triggers', { onRequest: write, schema: { tags, summary: 'Create a trigger. A webhook address is shown once', body: body.extend({ agentId: z.uuid(), kind: z.enum(['once', 'cron', 'webhook', 'event']) }) } }, async (req, reply) => {
    const { organizationId } = org(req);
    const { agentId, kind, name, input, enabled } = req.body;
    found(await prisma.agent.findFirst({ where: { id: agentId, organizationId, archivedAt: null } }), 'Agent');
    const token = kind === 'webhook' ? newToken('hook_') : null;
    const t = await prisma.scheduledTrigger.create({ data: { organizationId, agentId, kind, name, input, enabled, tokenHash: token && hashToken(token), ...timing(kind, req.body) } });
    await audit(req, 'trigger.created', 'trigger', t.id, { kind, name });
    return reply.status(201).send({ ...view(t), ...(token ? { webhookPath: hookUrl(token) } : {}) });
  });

  app.put('/triggers/:id', { onRequest: write, schema: { tags, summary: 'Change a trigger, or turn it on or off', params: idParams, body } }, async (req) => {
    const old = found(await prisma.scheduledTrigger.findFirst({ where: { id: req.params.id, organizationId: org(req).organizationId } }), 'Trigger');
    const { name, input, enabled } = req.body;
    // A one-time trigger that has fired can still be renamed or turned off.
    const time = old.kind === 'once' && !enabled ? {} : timing(old.kind, req.body);
    const t = await prisma.scheduledTrigger.update({ where: { id: old.id }, data: { name, input, enabled, ...time } });
    await audit(req, 'trigger.updated', 'trigger', t.id, { enabled });
    return view(t);
  });

  app.post('/triggers/:id/rotate', { onRequest: write, schema: { tags, summary: 'Replace the address of a webhook trigger', params: idParams } }, async (req) => {
    const old = found(await prisma.scheduledTrigger.findFirst({ where: { id: req.params.id, organizationId: org(req).organizationId, kind: 'webhook' } }), 'Webhook trigger');
    const token = newToken('hook_');
    await prisma.scheduledTrigger.update({ where: { id: old.id }, data: { tokenHash: hashToken(token) } });
    await audit(req, 'trigger.rotated', 'trigger', old.id);
    return { webhookPath: hookUrl(token) };
  });

  app.post('/triggers/:id/fire', { onRequest: requirePermission('executions:write'), schema: { tags, summary: 'Fire a trigger now', params: idParams } }, async (req) => {
    const t = found(await prisma.scheduledTrigger.findFirst({ where: { id: req.params.id, organizationId: org(req).organizationId } }), 'Trigger');
    const r = await fireTrigger(t, `manual:${crypto.randomUUID()}`);
    if (r.error) throw new HttpError(409, 'refused', r.error);
    return r;
  });

  app.delete('/triggers/:id', { onRequest: write, schema: { tags, summary: 'Delete a trigger', params: idParams } }, async (req, reply) => {
    await prisma.scheduledTrigger.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'trigger.deleted', 'trigger', req.params.id);
    return reply.status(204).send();
  });

  app.post('/events', {
    onRequest: requirePermission('executions:write'),
    schema: {
      tags, summary: 'Report an event, such as a new database record. Every event trigger of that type fires once per idempotency key',
      body: z.object({ type: z.string().min(1).max(100), data: z.unknown().optional(), idempotencyKey: z.string().min(1).max(150) }),
    },
  }, async (req, reply) => {
    const triggers = await prisma.scheduledTrigger.findMany({ where: { organizationId: org(req).organizationId, kind: 'event', enabled: true, eventType: req.body.type } });
    const results = [];
    for (const t of triggers) results.push({ triggerId: t.id, ...(await fireTrigger(t, req.body.idempotencyKey, req.body.data ?? {})) });
    return reply.status(202).send({ matched: triggers.length, results });
  });

  // The address is the credential, so this route has no other sign-in.
  app.post('/hooks/:token', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute', keyGenerator: (req) => `hook:${hashToken((req.params as { token: string }).token)}` } }, bodyLimit: 256_000,
    schema: { tags, summary: 'Incoming webhook. Send an Idempotency-Key header to make retries safe', params: z.object({ token: z.string().max(100) }), body: z.unknown() },
  }, async (req, reply) => {
    const t = await prisma.scheduledTrigger.findUnique({ where: { tokenHash: hashToken(req.params.token) } });
    if (!t || !t.enabled) throw notFound('Webhook');
    const header = req.headers['idempotency-key'] ?? req.headers['x-github-delivery'];
    const key = (Array.isArray(header) ? header[0] : header) ?? crypto.randomUUID();
    const r = await fireTrigger(t, key, req.body ?? {});
    if (r.error) throw new HttpError(409, 'refused', r.error);
    return reply.status(202).send({ executionId: r.executionId, duplicate: !r.created });
  });
};
