import { Prisma, prisma } from '@ap/database';
import { isFinished, readyNodes, renderTemplate } from '@ap/shared';
import { publish } from './bus.ts';
import { cancelExecution, createExecution, ExecutionRefused } from './executions.ts';

interface Snapshot {
  nodes: { id: string; key: string; agentId: string; inputTemplate: string }[];
  edges: { from: string; to: string }[];
}

export async function startWorkflow(organizationId: string, workflowId: string, input: string): Promise<string> {
  const w = await prisma.workflow.findFirstOrThrow({ where: { id: workflowId, organizationId }, include: { nodes: { orderBy: { position: 'asc' } }, edges: true } });
  const keyOf = new Map(w.nodes.map((n) => [n.id, n.key]));
  const graph: Snapshot = {
    nodes: w.nodes.map((n) => ({ id: n.id, key: n.key, agentId: n.agentId, inputTemplate: n.inputTemplate })),
    edges: w.edges.map((e) => ({ from: keyOf.get(e.fromNodeId)!, to: keyOf.get(e.toNodeId)! })),
  };
  const run = await prisma.workflowRun.create({ data: { workflowId, input, graph: graph as unknown as Prisma.InputJsonObject } });
  await advanceWorkflow(run.id);
  return run.id;
}

/**
 * Starts every step that is ready, and ends the run when nothing is left.
 * Safe to call at any time: the idempotency key lets each step start once.
 */
export async function advanceWorkflow(runId: string): Promise<void> {
  const run = await prisma.workflowRun.findUnique({ where: { id: runId }, include: { executions: true, workflow: true } });
  if (!run || isFinished(run.status)) return;
  const graph = run.graph as unknown as Snapshot;
  const { organizationId } = run.workflow;
  const byKey = new Map(graph.nodes.flatMap((n) => run.executions.filter((e) => e.workflowNodeId === n.id).map((e) => [n.key, e] as const)));
  const outputs = Object.fromEntries([...byKey].map(([k, e]) => [k, e.output ?? '']));

  const failed = [...byKey].find(([, e]) => isFinished(e.status) && e.status !== 'succeeded');
  let error = failed ? `Step "${failed[0]}" ${failed[1].status === 'cancelled' ? 'was stopped' : 'failed'}: ${failed[1].error ?? ''}` : null;
  const done = new Set([...byKey].filter(([, e]) => e.status === 'succeeded').map(([k]) => k));

  if (!error) {
    for (const key of readyNodes(graph, new Set(byKey.keys()), done)) {
      const node = graph.nodes.find((n) => n.key === key)!;
      try {
        await createExecution({
          organizationId, agentId: node.agentId, input: renderTemplate(node.inputTemplate, run.input, outputs), source: 'workflow',
          idempotencyKey: `workflow:${run.id}:${key}`, workflowRunId: run.id, workflowNodeId: node.id,
        });
      } catch (err) {
        if (!(err instanceof ExecutionRefused)) throw err;
        error = `Step "${key}" could not start: ${err.message}`;
        break;
      }
    }
  }
  if (error || done.size === graph.nodes.length) {
    const last = graph.nodes.filter((n) => !graph.edges.some((e) => e.from === n.key));
    const output = error ? null : last.length === 1 ? outputs[last[0]!.key]! : last.map((n) => `## ${n.key}\n${outputs[n.key]}`).join('\n\n');
    const { count } = await prisma.workflowRun.updateMany({
      where: { id: run.id, status: 'running' }, data: { status: failed?.[1].status === 'cancelled' ? 'cancelled' : error ? 'failed' : 'succeeded', error, output, finishedAt: new Date() },
    });
    // A failed step ends the run, so parallel steps are stopped too.
    if (count && error) for (const e of await prisma.agentExecution.findMany({ where: { workflowRunId: run.id, finishedAt: null } })) await cancelExecution(e);
  }
  await publish(organizationId, { type: 'workflow_run', id: run.id });
}

export async function cancelWorkflow(organizationId: string, runId: string): Promise<boolean> {
  const { count } = await prisma.workflowRun.updateMany({
    where: { id: runId, status: 'running', workflow: { organizationId } }, data: { status: 'cancelled', error: 'Stopped by a user', finishedAt: new Date() },
  });
  if (!count) return false;
  for (const e of await prisma.agentExecution.findMany({ where: { workflowRunId: runId, finishedAt: null } })) await cancelExecution(e);
  return true;
}
