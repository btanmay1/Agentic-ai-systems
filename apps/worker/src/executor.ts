import { config, runtimeToken, signExecutionToken } from '@ap/config';
import { currentDeployment, enqueueDeployment, enqueueExecution, finishExecution, newRedis, publish, recordEvent, recordLog, requeueIfDecided, emitWebhook } from '@ap/core';
import { prisma, type AgentRuntime } from '@ap/database';
import { metrics, withSpan } from '@ap/observability';
import { QUEUES } from '@ap/shared';
import { Worker } from 'bullmq';
import { Agent, fetch } from 'undici';
import { z } from 'zod';
import { ExecutionContext } from './context.ts';
import { log } from './log.ts';

// A run lasts as long as the agent works, so only the lease and the time limit end it.
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0, connect: { timeout: 5_000 } });

const outcomeSchema = z.object({
  status: z.enum(['completed', 'waiting', 'paused', 'lost', 'failed']), code: z.string().max(100).default('runtime_error'), error: z.string().default(''), retryable: z.boolean().default(false),
});
type RunOutcome = z.infer<typeof outcomeSchema>;

/** Signals the oldest queued executions of a deployment, as many as could start now. */
export async function kick(deploymentId: string): Promise<void> {
  const d = await prisma.agentDeployment.findUnique({ where: { id: deploymentId } });
  if (d?.status !== 'running') return;
  const next = await prisma.agentExecution.findMany({
    where: { deploymentId, status: 'queued', availableAt: { lte: new Date() } }, orderBy: { queuedAt: 'asc' }, take: d.maxReplicas * d.concurrency, select: { id: true, epoch: true },
  });
  for (const e of next) await enqueueExecution(e.id, e.epoch);
}

/** Takes the lease and a free place on a healthy replica. Null when that is not possible now. */
async function lease(id: string): Promise<{ runtime: AgentRuntime; epoch: number; resumed: boolean } | null> {
  const got = await prisma.$transaction(async (tx) => {
    const e = await tx.agentExecution.findUnique({ where: { id } });
    if (!e || e.status !== 'queued' || e.availableAt > new Date()) return null;
    // The row lock makes concurrent workers count places one after another.
    const [d] = await tx.$queryRaw<{ id: string; status: string; concurrency: number; replace_before: Date | null }[]>`SELECT id, status::text, concurrency, replace_before FROM agent_deployments WHERE id = ${e.deploymentId}::uuid FOR UPDATE`;
    if (d?.status !== 'running') return { moved: !d || !['paused', 'validating', 'deploying'].includes(d.status) };
    const runtimes = await tx.agentRuntime.findMany({ where: { deploymentId: d.id, status: 'healthy', address: { not: null }, ...(d.replace_before ? { createdAt: { gte: d.replace_before } } : {}) } });
    const busy = await tx.agentExecution.groupBy({ by: ['runtimeId'], where: { deploymentId: d.id, status: 'running' }, _count: true });
    const load = (r: AgentRuntime) => busy.find((b) => b.runtimeId === r.id)?._count ?? 0;
    const runtime = runtimes.filter((r) => load(r) < d.concurrency).sort((a, b) => load(a) - load(b))[0];
    if (!runtime) return { noCapacity: d.id };
    const { count } = await tx.agentExecution.updateMany({
      where: { id, status: 'queued', epoch: e.epoch },
      data: { status: 'running', epoch: { increment: 1 }, leasedUntil: new Date(Date.now() + config().LEASE_SECONDS * 1000), runtimeId: runtime.id, startedAt: e.startedAt ?? new Date(), attempt: Math.max(e.attempt, 1) },
    });
    if (count) await tx.agentRuntime.update({ where: { id: runtime.id }, data: { idleSince: null } });
    return count ? { runtime, epoch: e.epoch + 1, resumed: e.startedAt !== null } : null;
  });
  if (!got) return null;
  if ('runtime' in got) return got as { runtime: AgentRuntime; epoch: number; resumed: boolean };
  if ('noCapacity' in got && got.noCapacity) await enqueueDeployment(got.noCapacity); // lets it scale up
  if ('moved' in got && got.moved) {
    // The deployment was replaced while this waited, for example for an approval.
    const e = await prisma.agentExecution.findUniqueOrThrow({ where: { id } });
    const d = await currentDeployment(prisma, e.organizationId, e.agentId);
    if (d && d.id !== e.deploymentId) {
      await prisma.agentExecution.updateMany({ where: { id, status: 'queued' }, data: { deploymentId: d.id } });
      await kick(d.id);
    }
  }
  return null;
}

async function callRuntime(runtime: AgentRuntime, id: string, token: string, signal: AbortSignal): Promise<RunOutcome> {
  try {
    const res = await fetch(`${runtime.address}/v1/executions/${id}/run`, {
      method: 'POST', dispatcher, signal, headers: { authorization: `Bearer ${runtimeToken(runtime.id)}`, 'content-type': 'application/json' }, body: JSON.stringify({ token }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return outcomeSchema.parse(await res.json());
  } catch (err) {
    if (signal.aborted) return { status: 'lost', code: 'stopped', error: '', retryable: false };
    log.warn({ err, runtimeId: runtime.id, executionId: id }, 'runtime call failed');
    return { status: 'failed', code: 'runtime_lost', error: 'The agent container stopped responding', retryable: true };
  }
}

export async function runExecution(id: string): Promise<void> {
  const leased = await lease(id);
  if (!leased) return;
  const { runtime, epoch, resumed } = leased;
  let ctx: ExecutionContext;
  try {
    ctx = await ExecutionContext.load(id);
  } catch (err) {
    await finishExecution(id, { status: 'failed', error: err instanceof Error ? err.message : 'The agent could not be loaded', errorCode: 'configuration' }, epoch);
    return;
  }
  const { execution: e, config: cfg } = ctx;
  await recordEvent(e, resumed ? 'execution.resumed' : 'agent.initialized', resumed ? 'Continued from the saved state' : 'Agent initialized', {
    version: e.version.version, model: cfg.model, provider: ctx.provider.name, tools: e.version.tools.map((t) => t.tool.name), runtimeId: runtime.id, attempt: e.attempt,
  });
  await recordLog(e, 'info', resumed ? `Continued on runtime ${runtime.id}` : `Started on runtime ${runtime.id} with ${cfg.model}`);
  await publish(e.organizationId, { type: 'execution', id, agentId: e.agentId, status: 'running' });

  const stop = new AbortController();
  let last = Date.now();
  let activeMs = e.activeMs;
  let timedOut = false;
  /** Adds the time worked so far and extends the lease. False when the lease is gone. */
  const beat = async (): Promise<boolean> => {
    const now = Date.now();
    const delta = now - last;
    last = now;
    activeMs += delta;
    const { count } = await prisma.agentExecution.updateMany({ where: { id, epoch, status: 'running' }, data: { leasedUntil: new Date(now + config().LEASE_SECONDS * 1000), activeMs: { increment: delta } } });
    return count > 0;
  };
  let beating = false;
  const timer = setInterval(() => {
    if (beating) return;
    beating = true;
    beat()
      .then((held) => {
        timedOut = held && activeMs > cfg.timeoutSeconds * 1000;
        if (!held || timedOut) stop.abort();
      })
      .catch((err: unknown) => log.warn({ err, executionId: id }, 'lease renewal failed'))
      .finally(() => (beating = false));
  }, 1_000);

  let outcome: RunOutcome;
  try {
    outcome = await withSpan('execution.run', { 'execution.id': id, 'agent.id': e.agentId, 'organization.id': e.organizationId }, () =>
      callRuntime(runtime, id, signExecutionToken(id, epoch, cfg.timeoutSeconds + 3_600), stop.signal));
  } finally {
    clearInterval(timer);
  }
  const held = await beat();
  try {
    if (timedOut) await finishExecution(id, { status: 'timed_out', error: `Stopped after ${cfg.timeoutSeconds} seconds of work`, errorCode: 'timeout' }, epoch);
    else if (held) await settle(ctx, epoch, outcome);
  } finally {
    await prisma.agentRuntime.updateMany({ where: { id: runtime.id, status: 'healthy' }, data: { idleSince: new Date() } });
    if (outcome.code === 'runtime_lost') await enqueueDeployment(e.deploymentId);
    await kick(e.deploymentId);
  }
}

async function settle(ctx: ExecutionContext, epoch: number, outcome: RunOutcome): Promise<void> {
  const { execution: e, config: cfg, secrets } = ctx;
  const release = async (status: 'waiting_approval' | 'queued', availableAt = new Date(), retry = false) => {
    const { count } = await prisma.agentExecution.updateMany({ where: { id: e.id, epoch, status: 'running' }, data: { status, leasedUntil: null, runtimeId: null, availableAt, ...(retry ? { attempt: { increment: 1 } } : {}) } });
    if (count) await publish(e.organizationId, { type: 'execution', id: e.id, agentId: e.agentId, status });
    return count > 0;
  };
  switch (outcome.status) {
    case 'completed': {
      // Read from the database: the container's word is not enough.
      const last = await prisma.executionMessage.findFirst({ where: { executionId: e.id }, orderBy: { seq: 'desc' } });
      const content = last?.content as { text?: string; toolCalls?: unknown[] } | undefined;
      if (last?.role === 'assistant' && !content?.toolCalls?.length) await finishExecution(e.id, { status: 'succeeded', output: content?.text ?? '' }, epoch, secrets);
      else await finishExecution(e.id, { status: 'failed', error: 'The runtime stopped before the agent was done', errorCode: 'runtime_error' }, epoch);
      return;
    }
    case 'waiting': {
      const pending = await prisma.toolCall.findMany({ where: { executionId: e.id, status: 'pending_approval' } });
      if (!(await release('waiting_approval'))) return;
      for (const c of pending) await recordEvent(e, 'approval.requested', `Waiting for approval of ${c.toolName}`, { callId: c.callId, tool: c.toolName, input: c.input }, { secrets });
      if (pending.length) {
        await prisma.notification.create({ data: { organizationId: e.organizationId, severity: 'info', title: `${e.agent.name} needs approval`, body: pending.map((c) => c.toolName).join(', '), link: `/executions/${e.id}` } });
        await publish(e.organizationId, { type: 'notification', id: e.id });
        await emitWebhook(e.organizationId, 'execution.approval_requested', { executionId: e.id, agentId: e.agentId, tools: pending.map((c) => c.toolName) });
      }
      await requeueIfDecided(e); // someone may already have decided
      return;
    }
    case 'paused':
      if (await release('queued')) await recordEvent(e, 'execution.paused', 'Paused at a step boundary');
      return;
    case 'lost':
      return;
    case 'failed': {
      const current = await prisma.agentExecution.findUniqueOrThrow({ where: { id: e.id } });
      if (!outcome.retryable || current.attempt > cfg.maxRetries) {
        await finishExecution(e.id, { status: 'failed', error: outcome.error || 'The execution failed', errorCode: outcome.code }, epoch, secrets);
        return;
      }
      const delay = Math.min(cfg.retryBackoffSeconds * 2 ** (current.attempt - 1), 3_600) * 1000;
      if (!(await release('queued', new Date(Date.now() + delay), true))) return;
      metrics.retries.inc();
      await recordEvent(e, 'execution.retry', `Trying again in ${delay / 1000} s`, { attempt: current.attempt + 1, of: cfg.maxRetries + 1, error: outcome.error }, { secrets });
      await recordLog(e, 'warn', `Attempt ${current.attempt} failed: ${outcome.error}`, secrets);
      await enqueueExecution(e.id, epoch, delay + 50);
    }
  }
}

export function startExecutor(): Worker {
  const worker = new Worker<{ id: string }>(QUEUES.executions, async (job) => runExecution(job.data.id), {
    connection: newRedis(), prefix: config().QUEUE_PREFIX, concurrency: config().EXECUTOR_CONCURRENCY, lockDuration: 60_000,
  });
  worker.on('error', (err) => log.warn({ err: err.message }, 'execution queue'));
  worker.on('failed', (job, err) => log.error({ err, executionId: job?.data.id }, 'execution job failed'));
  return worker;
}
