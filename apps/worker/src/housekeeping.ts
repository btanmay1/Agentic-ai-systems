import { config, signWebhook } from '@ap/config';
import { advanceWorkflow, emitWebhook, enqueueExecution, enqueueWebhook, finishExecution, fireTrigger, newRedis, publish, recordEvent, requeueIfDecided } from '@ap/core';
import { openCredential, prisma, type Alert } from '@ap/database';
import { metrics } from '@ap/observability';
import { ALERT_CONDITIONS, nextRun, QUEUES, type AlertCondition } from '@ap/shared';
import { guardedRequest } from '@ap/tool-registry';
import { Worker } from 'bullmq';
import { log } from './log.ts';

/** Fires due schedules. Two workers may do this at once: the scheduled time is the idempotency key. */
export async function fireDueTriggers(now = new Date()): Promise<void> {
  const due = await prisma.scheduledTrigger.findMany({ where: { enabled: true, nextRunAt: { lte: now } }, take: 200, orderBy: { nextRunAt: 'asc' } });
  for (const t of due) {
    await fireTrigger(t, t.nextRunAt!.toISOString());
    // After downtime a schedule runs once, not once for every time it missed.
    const next = t.kind === 'cron' ? nextRun(t.cron!, t.timezone, now) : null;
    await prisma.scheduledTrigger.updateMany({ where: { id: t.id, nextRunAt: t.nextRunAt }, data: { nextRunAt: next, ...(next ? {} : { enabled: false }) } });
  }
}

/** Repairs what a crash or a lost signal left behind. */
export async function recover(now = new Date()): Promise<void> {
  const expired = await prisma.agentExecution.findMany({ where: { status: 'running', leasedUntil: { lt: now } }, include: { version: { include: { config: true } } }, take: 200 });
  for (const e of expired) {
    // Some extra attempts, because an interruption is rarely the agent's fault. Not endless: an agent may be what kills its container.
    if (e.attempt > (e.version.config?.maxRetries ?? 0) + 3) {
      await finishExecution(e.id, { status: 'failed', error: 'Interrupted too many times', errorCode: 'interrupted' }, e.epoch);
      continue;
    }
    const { count } = await prisma.agentExecution.updateMany({
      where: { id: e.id, epoch: e.epoch, status: 'running', leasedUntil: { lt: now } }, data: { status: 'queued', epoch: { increment: 1 }, leasedUntil: null, runtimeId: null, availableAt: now, attempt: { increment: 1 } },
    });
    if (count) await recordEvent(e, 'execution.recovered', 'The worker was lost. The execution continues from its saved state');
  }
  const queued = await prisma.agentExecution.findMany({ where: { status: 'queued', availableAt: { lte: now }, deployment: { status: { in: ['running', 'stopped'] } } }, orderBy: { queuedAt: 'asc' }, take: 500, select: { id: true, epoch: true } });
  for (const e of queued) await enqueueExecution(e.id, e.epoch);

  const waiting = await prisma.agentExecution.findMany({ where: { status: 'waiting_approval', toolCalls: { none: { status: 'pending_approval' } } }, take: 100 });
  for (const e of waiting) await requeueIfDecided(e);

  for (const r of await prisma.workflowRun.findMany({ where: { status: 'running' }, select: { id: true }, take: 500 })) await advanceWorkflow(r.id);

  const stale = await prisma.webhookDelivery.findMany({ where: { status: 'pending', createdAt: { lt: new Date(now.getTime() - 30_000), gt: new Date(now.getTime() - 86_400_000) } }, take: 200, select: { id: true } });
  for (const d of stale) await enqueueWebhook(d.id);
}

async function measure(a: Alert): Promise<number> {
  const since = new Date(Date.now() - a.windowMinutes * 60_000);
  const scope = { organizationId: a.organizationId, ...(a.agentId ? { agentId: a.agentId } : {}) };
  const tokens = async (from: Date, to = new Date()) => {
    const s = (await prisma.usageRecord.aggregate({ where: { ...scope, createdAt: { gte: from, lt: to } }, _sum: { inputTokens: true, outputTokens: true, cachedTokens: true } }))._sum;
    return (s.inputTokens ?? 0) + (s.outputTokens ?? 0) + (s.cachedTokens ?? 0);
  };
  switch (a.condition as AlertCondition) {
    case 'agent_failures':
      return prisma.agentExecution.count({ where: { ...scope, status: { in: ['failed', 'timed_out'] }, finishedAt: { gte: since } } });
    case 'execution_time':
      return ((await prisma.agentExecution.aggregate({ where: { ...scope, OR: [{ finishedAt: { gte: since } }, { status: 'running' }] }, _max: { activeMs: true } }))._max.activeMs ?? 0) / 1000;
    case 'tokens':
      return tokens(since);
    case 'retries':
      return prisma.executionEvent.count({ where: { type: { in: ['execution.retry', 'execution.recovered'] }, createdAt: { gte: since }, execution: scope } });
    case 'runtime_unavailable':
      return prisma.agentRuntime.count({ where: { deployment: scope, OR: [{ status: 'unhealthy' }, { failures: { gt: 0 }, stoppedAt: { gte: since } }] } });
    case 'abnormal_usage': {
      const before = await tokens(new Date(since.getTime() - 7 * 86_400_000), since);
      const usual = (before * a.windowMinutes) / (7 * 1440);
      return usual >= 100 ? (await tokens(since)) / usual : 0; // too little history to compare with
    }
  }
}

export async function evaluateAlerts(): Promise<void> {
  for (const a of await prisma.alert.findMany({ where: { enabled: true } })) {
    // Fires at most once per window.
    if (a.lastFiredAt && Date.now() - a.lastFiredAt.getTime() < a.windowMinutes * 60_000) continue;
    const value = await measure(a);
    if (value < a.threshold) continue;
    const { count } = await prisma.alert.updateMany({ where: { id: a.id, lastFiredAt: a.lastFiredAt }, data: { lastFiredAt: new Date() } });
    if (!count) continue;
    const { label, unit } = ALERT_CONDITIONS[a.condition as AlertCondition];
    const body = `${label}: ${Math.round(value * 10) / 10} ${unit} in the last ${a.windowMinutes} minutes. The limit is ${a.threshold}.`;
    const n = await prisma.notification.create({ data: { organizationId: a.organizationId, alertId: a.id, severity: 'warn', title: a.name, body, link: a.agentId ? `/agents/${a.agentId}` : '/monitoring' } });
    await publish(a.organizationId, { type: 'notification', id: n.id });
    await emitWebhook(a.organizationId, 'alert.fired', { alertId: a.id, name: a.name, condition: a.condition, value, threshold: a.threshold });
  }
}

export async function deliverWebhook(id: string, lastAttempt: boolean): Promise<void> {
  const d = await prisma.webhookDelivery.findUnique({ where: { id }, include: { subscription: { include: { credential: true } } } });
  if (!d || d.status !== 'pending') return;
  const body = JSON.stringify({ id: d.id, event: d.event, createdAt: d.createdAt, data: d.payload });
  const timestamp = String(Math.floor(Date.now() / 1000));
  let responseCode: number | null = null;
  let error: string | null = null;
  try {
    const res = await guardedRequest({
      method: 'POST', url: d.subscription.url, body, signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', 'x-webhook-id': d.id, 'x-webhook-timestamp': timestamp, 'x-webhook-signature': signWebhook(openCredential(d.subscription.credential)!, timestamp, body) },
    });
    responseCode = res.status;
    if (res.status >= 300) error = `HTTP ${res.status}`;
  } catch (err) {
    error = err instanceof Error ? err.message : 'The request failed';
  }
  await prisma.webhookDelivery.update({ where: { id }, data: { attempts: { increment: 1 }, responseCode, error, ...(error ? (lastAttempt ? { status: 'failed' } : {}) : { status: 'delivered', deliveredAt: new Date() }) } });
  if (error) throw new Error(error); // BullMQ tries again later
}

async function purge(): Promise<void> {
  const now = new Date();
  await prisma.agentMemory.deleteMany({ where: { expiresAt: { lt: now } } });
  await prisma.session.deleteMany({ where: { expiresAt: { lt: now } } });
  await prisma.invitation.deleteMany({ where: { expiresAt: { lt: now } } });
}

async function gauges(): Promise<void> {
  const open = new Map((await prisma.agentExecution.groupBy({ by: ['status'], where: { finishedAt: null }, _count: true })).map((r) => [r.status as string, r._count]));
  for (const s of ['queued', 'running', 'waiting_approval']) metrics.queueDepth.set({ status: s }, open.get(s) ?? 0);
  const rt = new Map((await prisma.agentRuntime.groupBy({ by: ['status'], where: { stoppedAt: null }, _count: true })).map((r) => [r.status as string, r._count]));
  for (const s of ['provisioning', 'healthy', 'unhealthy']) metrics.runtimes.set({ status: s }, rt.get(s) ?? 0);
}

export function startHousekeeping(): { stop(): Promise<void> } {
  const running = new Set<Promise<void>>();
  const every = (ms: number, name: string, fn: () => Promise<void>) => {
    let busy = false;
    return setInterval(() => {
      if (busy) return;
      busy = true;
      const p = fn().catch((err: unknown) => log.error({ err }, `${name} failed`)).finally(() => { busy = false; running.delete(p); });
      running.add(p);
    }, ms);
  };
  const timers = [every(1_000, 'triggers', () => fireDueTriggers()), every(5_000, 'recovery', () => recover()), every(10_000, 'alerts', evaluateAlerts), every(5_000, 'gauges', gauges), every(600_000, 'purge', purge)];
  const worker = new Worker<{ id: string }>(QUEUES.webhooks, async (job) => deliverWebhook(job.data.id, job.attemptsMade + 1 >= (job.opts.attempts ?? 1)), { connection: newRedis(), prefix: config().QUEUE_PREFIX, concurrency: 20 });
  worker.on('error', (err) => log.warn({ err: err.message }, 'webhook queue'));
  return { async stop() { timers.forEach(clearInterval); await Promise.all(running); await worker.close(); } };
}
