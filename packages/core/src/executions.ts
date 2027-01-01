import { budgetProblem, isUniqueViolation, openCredential, Prisma, prisma, type AgentExecution, type Db, type LogLevel } from '@ap/database';
import { metrics } from '@ap/observability';
import { ACTIVE_DEPLOYMENT, FINISHED, INCOMING_DEPLOYMENT, redact, redactText } from '@ap/shared';
import { enqueueExecution, publish } from './bus.ts';
import { saveMemory } from './memory.ts';
import { emitWebhook } from './webhooks.ts';
import { advanceWorkflow } from './workflows.ts';

export class ExecutionRefused extends Error {
  constructor(readonly code: 'not_deployed' | 'paused' | 'budget_exceeded', message: string) {
    super(message);
  }
}

export interface NewExecution {
  organizationId: string;
  agentId: string;
  input: string;
  source: 'manual' | 'api' | 'schedule' | 'webhook' | 'event' | 'workflow';
  idempotencyKey?: string | null | undefined;
  conversationId?: string | null | undefined;
  triggerId?: string | undefined;
  workflowRunId?: string | undefined;
  workflowNodeId?: string | undefined;
}

/** The deployment that new work goes to: the one in service, or else the one on its way. */
export async function currentDeployment(db: Db, organizationId: string, agentId: string) {
  const found = await db.agentDeployment.findMany({
    where: { organizationId, agentId, status: { in: [...ACTIVE_DEPLOYMENT, ...INCOMING_DEPLOYMENT] }, agent: { archivedAt: null } },
  });
  return found.find((d) => d.status === 'running' || d.status === 'paused') ?? found[0] ?? null;
}

/** Creates an execution, or returns the existing one when the idempotency key was used before. */
export async function createExecution(n: NewExecution): Promise<{ execution: AgentExecution; created: boolean }> {
  const existing = async () =>
    n.idempotencyKey ? prisma.agentExecution.findUnique({ where: { organizationId_idempotencyKey: { organizationId: n.organizationId, idempotencyKey: n.idempotencyKey } } }) : null;
  const before = await existing();
  if (before) return { execution: before, created: false };

  const deployment = await currentDeployment(prisma, n.organizationId, n.agentId);
  if (!deployment) throw new ExecutionRefused('not_deployed', 'This agent is not deployed');
  if (deployment.status === 'paused') throw new ExecutionRefused('paused', 'This agent is paused');
  const problem = await budgetProblem(prisma, n.organizationId, n.agentId);
  if (problem) throw new ExecutionRefused('budget_exceeded', problem);

  // A task can contain one of the agent's own secrets. The timeline must not.
  const stored = await prisma.agentSecret.findMany({ where: { agentId: n.agentId }, include: { credential: true } });
  const secrets = stored.map((s) => openCredential(s.credential)!);
  let execution: AgentExecution;
  try {
    execution = await prisma.agentExecution.create({
      data: {
        organizationId: n.organizationId, agentId: n.agentId, versionId: deployment.versionId, deploymentId: deployment.id, input: n.input, source: n.source,
        idempotencyKey: n.idempotencyKey ?? null, conversationId: n.conversationId ?? null, triggerId: n.triggerId ?? null,
        workflowRunId: n.workflowRunId ?? null, workflowNodeId: n.workflowNodeId ?? null,
        events: { create: { type: 'task.received', title: 'Task received', data: { source: n.source, input: redactText(n.input, secrets).slice(0, 2_000) } } },
      },
    });
  } catch (err) {
    const raced = isUniqueViolation(err) ? await existing() : null;
    if (raced) return { execution: raced, created: false };
    throw err;
  }
  await enqueueExecution(execution.id, execution.epoch);
  await publish(n.organizationId, { type: 'execution', id: execution.id, agentId: n.agentId, status: 'queued' });
  return { execution, created: true };
}

type Owner = Pick<AgentExecution, 'id' | 'organizationId' | 'agentId'>;

export async function recordEvent(
  e: Owner, type: string, title: string, data: Record<string, unknown> = {}, opts: { durationMs?: number; secrets?: readonly string[] } = {},
): Promise<void> {
  await prisma.executionEvent.create({
    data: { executionId: e.id, type, title: redactText(title, opts.secrets), data: redact(data, opts.secrets) as Prisma.InputJsonObject, durationMs: opts.durationMs ?? null },
  });
  await publish(e.organizationId, { type: 'execution_event', id: e.id, agentId: e.agentId });
}

export async function recordLog(e: Owner, level: LogLevel, message: string, secrets: readonly string[] = []): Promise<void> {
  await prisma.executionLog.create({
    data: { organizationId: e.organizationId, agentId: e.agentId, executionId: e.id, level, message: redactText(message, secrets).slice(0, 10_000) },
  });
  await publish(e.organizationId, { type: 'log', id: e.id, agentId: e.agentId });
}

export interface Outcome {
  status: 'succeeded' | 'failed' | 'cancelled' | 'timed_out';
  output?: string | null;
  error?: string | null;
  errorCode?: string | null;
}

const TITLES = { succeeded: 'Execution completed', failed: 'Execution failed', cancelled: 'Execution cancelled', timed_out: 'Execution timed out' } as const;

/**
 * Ends an execution once. Pass the epoch when acting under a lease: a caller
 * whose lease was taken over changes nothing. Returns false when it was too late.
 */
export async function finishExecution(id: string, outcome: Outcome, epoch?: number, secrets: readonly string[] = []): Promise<boolean> {
  const error = outcome.error ? redactText(outcome.error, secrets).slice(0, 4_000) : null;
  const { count } = await prisma.agentExecution.updateMany({
    where: { id, status: { notIn: [...FINISHED] }, ...(epoch === undefined ? {} : { epoch }) },
    data: {
      status: outcome.status, output: outcome.output ? redactText(outcome.output, secrets) : null, error, errorCode: outcome.errorCode ?? null,
      finishedAt: new Date(), leasedUntil: null, runtimeId: null, epoch: { increment: 1 },
    },
  });
  if (!count) return false;
  await prisma.toolCall.updateMany({ where: { executionId: id, status: { in: ['pending_approval', 'approved', 'running'] } }, data: { status: 'failed', output: 'The execution ended first', finishedAt: new Date() } });
  const e = await prisma.agentExecution.findUniqueOrThrow({ where: { id }, include: { version: { include: { config: true } } } });
  await recordEvent(e, `execution.${e.status}`, TITLES[outcome.status], { ...(error ? { error } : {}), ...(e.output ? { output: e.output.slice(0, 4_000) } : {}) });
  await recordLog(e, outcome.status === 'succeeded' ? 'info' : outcome.status === 'cancelled' ? 'warn' : 'error', error ? `${TITLES[outcome.status]}: ${error}` : TITLES[outcome.status]);
  metrics.executions.inc({ status: e.status });
  metrics.executionDuration.observe(e.activeMs / 1000);
  if (e.triggerId) await prisma.scheduledTrigger.updateMany({ where: { id: e.triggerId }, data: { lastError: e.status === 'succeeded' ? null : error } });
  const mode = e.version.config?.memoryMode;
  if (e.status === 'succeeded' && e.output && (mode === 'long_term' || mode === 'vector')) {
    await saveMemory({ organizationId: e.organizationId, agentId: e.agentId, source: 'outcome', content: `Task: ${redactText(e.input, secrets).slice(0, 1_000)}\nOutcome: ${e.output.slice(0, 3_000)}`, metadata: { executionId: e.id } }).catch((err: unknown) =>
      recordLog(e, 'warn', `The outcome was not saved to memory: ${err instanceof Error ? err.message : 'unknown error'}`));
  }
  await emitWebhook(e.organizationId, `execution.${outcome.status}`, { executionId: e.id, agentId: e.agentId, status: e.status, output: e.output, error });
  await publish(e.organizationId, { type: 'execution', id: e.id, agentId: e.agentId, status: e.status });
  if (e.workflowRunId) await advanceWorkflow(e.workflowRunId);
  return true;
}

/** Stops an execution. A running one is told at once, and is cut off if it does not react. */
export async function cancelExecution(e: AgentExecution): Promise<void> {
  // Finishing raises the epoch, so the container's next gateway call is refused and the worker lets go.
  if (await finishExecution(e.id, { status: 'cancelled', error: 'Stopped by a user', errorCode: 'cancelled' })) {
    await prisma.agentExecution.update({ where: { id: e.id }, data: { cancelRequested: true } });
  }
}

/** Puts an execution back in the queue once no approval is pending. */
export async function requeueIfDecided(e: Owner): Promise<void> {
  if (await prisma.toolCall.count({ where: { executionId: e.id, status: 'pending_approval' } })) return;
  const { count } = await prisma.agentExecution.updateMany({ where: { id: e.id, status: 'waiting_approval' }, data: { status: 'queued', availableAt: new Date() } });
  if (!count) return;
  const { epoch } = await prisma.agentExecution.findUniqueOrThrow({ where: { id: e.id }, select: { epoch: true } });
  await enqueueExecution(e.id, epoch);
  await publish(e.organizationId, { type: 'execution', id: e.id, agentId: e.agentId, status: 'queued' });
}
