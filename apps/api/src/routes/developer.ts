import { hashToken, newToken } from '@ap/config';
import { enqueueWebhook } from '@ap/core';
import { prisma, saveCredential } from '@ap/database';
import { canAssign, ROLES, WEBHOOK_EVENTS } from '@ap/shared';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { found, HttpError } from '../errors.ts';
import { idParams, type Routes } from '../http.ts';

export const developerRoutes: Routes = async (app) => {
  const tags = ['developers'];
  const keys = requirePermission('apikeys:write');
  const hooks = requirePermission('webhooks:write');

  app.get('/api-keys', { onRequest: keys, schema: { tags, summary: 'List API keys' } }, async (req) => ({
    data: await prisma.apiKey.findMany({ where: { organizationId: org(req).organizationId }, select: { id: true, name: true, role: true, prefix: true, lastUsedAt: true, revokedAt: true, createdAt: true }, orderBy: { createdAt: 'desc' } }),
  }));

  app.post('/api-keys', { onRequest: keys, schema: { tags, summary: 'Create an API key. It is shown once', body: z.object({ name: z.string().trim().min(1).max(100), role: z.enum(ROLES).default('developer') }) } }, async (req, reply) => {
    const ctx = org(req);
    if (!canAssign(ctx.role, req.body.role)) throw new HttpError(403, 'forbidden', 'A key cannot have a higher role than yours');
    const key = newToken('apk_');
    const row = await prisma.apiKey.create({ data: { organizationId: ctx.organizationId, createdById: ctx.actor.id, name: req.body.name, role: req.body.role, prefix: key.slice(0, 10), keyHash: hashToken(key) } });
    await audit(req, 'api_key.created', 'api_key', row.id, { name: row.name, role: row.role });
    return reply.status(201).send({ id: row.id, name: row.name, role: row.role, prefix: row.prefix, key });
  });

  app.delete('/api-keys/:id', { onRequest: keys, schema: { tags, summary: 'Revoke an API key', params: idParams } }, async (req, reply) => {
    const { count } = await prisma.apiKey.updateMany({ where: { id: req.params.id, organizationId: org(req).organizationId, revokedAt: null }, data: { revokedAt: new Date() } });
    found(count || null, 'API key');
    await audit(req, 'api_key.revoked', 'api_key', req.params.id);
    return reply.status(204).send();
  });

  app.get('/webhook-subscriptions', { onRequest: hooks, schema: { tags, summary: 'List outgoing webhooks with recent deliveries' } }, async (req) => ({
    events: WEBHOOK_EVENTS,
    data: await prisma.webhookSubscription.findMany({
      where: { organizationId: org(req).organizationId }, orderBy: { createdAt: 'desc' },
      select: { id: true, url: true, events: true, enabled: true, createdAt: true, deliveries: { orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, event: true, status: true, attempts: true, responseCode: true, error: true, createdAt: true } } },
    }),
  }));

  app.post('/webhook-subscriptions', { onRequest: hooks, schema: { tags, summary: 'Subscribe a URL to events. The signing secret is shown once', body: z.object({ url: z.url({ protocol: /^https?$/ }), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1) }) } }, async (req, reply) => {
    const { organizationId } = org(req);
    const secret = newToken('whsec_');
    const s = await prisma.$transaction(async (tx) => tx.webhookSubscription.create({ data: { organizationId, url: req.body.url, events: req.body.events, credentialId: await saveCredential(tx, organizationId, secret) } }));
    await audit(req, 'webhook.created', 'webhook', s.id, { url: s.url });
    return reply.status(201).send({ id: s.id, url: s.url, events: s.events, secret });
  });

  app.patch('/webhook-subscriptions/:id', { onRequest: hooks, schema: { tags, summary: 'Turn a webhook on or off', params: idParams, body: z.object({ enabled: z.boolean() }) } }, async (req) => {
    const s = await prisma.webhookSubscription.update({ where: { id: req.params.id, organizationId: org(req).organizationId }, data: req.body, select: { id: true, url: true, events: true, enabled: true } });
    await audit(req, 'webhook.updated', 'webhook', s.id, { enabled: s.enabled });
    return s;
  });

  app.post('/webhook-subscriptions/:id/test', { onRequest: hooks, schema: { tags, summary: 'Send a test event', params: idParams } }, async (req, reply) => {
    const s = found(await prisma.webhookSubscription.findFirst({ where: { id: req.params.id, organizationId: org(req).organizationId } }), 'Webhook');
    const d = await prisma.webhookDelivery.create({ data: { subscriptionId: s.id, event: 'test', payload: { message: 'This is a test event' } } });
    await enqueueWebhook(d.id);
    return reply.status(202).send({ deliveryId: d.id });
  });

  app.delete('/webhook-subscriptions/:id', { onRequest: hooks, schema: { tags, summary: 'Delete a webhook', params: idParams } }, async (req, reply) => {
    const s = found(await prisma.webhookSubscription.findFirst({ where: { id: req.params.id, organizationId: org(req).organizationId } }), 'Webhook');
    await prisma.encryptedCredential.delete({ where: { id: s.credentialId } }); // removes the subscription too
    await audit(req, 'webhook.deleted', 'webhook', s.id);
    return reply.status(204).send();
  });
};
