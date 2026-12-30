import { Prisma, prisma } from '@ap/database';
import type { WebhookEvent } from '@ap/shared';
import { enqueueWebhook } from './bus.ts';

/** Stores one delivery per subscription, then signals the worker to send it. */
export async function emitWebhook(organizationId: string, event: WebhookEvent, payload: Record<string, unknown>): Promise<void> {
  const subs = await prisma.webhookSubscription.findMany({ where: { organizationId, enabled: true, events: { has: event } }, select: { id: true } });
  for (const s of subs) {
    const d = await prisma.webhookDelivery.create({ data: { subscriptionId: s.id, event, payload: payload as Prisma.InputJsonObject } });
    await enqueueWebhook(d.id);
  }
}
