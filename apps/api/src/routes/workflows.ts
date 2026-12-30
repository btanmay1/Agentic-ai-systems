import { cancelWorkflow, startWorkflow } from '@ap/core';
import { prisma, type Db, type Prisma } from '@ap/database';
import { workflowGraphSchema, type WorkflowGraph } from '@ap/shared';
import { z } from 'zod';
import { audit, org, requirePermission } from '../auth.ts';
import { badRequest, conflict, found } from '../errors.ts';
import { idParams, type Routes } from '../http.ts';

const include = {
  nodes: { orderBy: { position: 'asc' }, include: { agent: { select: { id: true, name: true, icon: true, archivedAt: true } } } }, edges: true,
} satisfies Prisma.WorkflowInclude;
type Row = Prisma.WorkflowGetPayload<{ include: typeof include }>;

function view({ nodes, edges, organizationId: _, ...w }: Row) {
  const keys = new Map(nodes.map((n) => [n.id, n.key]));
  return {
    ...w, nodes: nodes.map((n) => ({ key: n.key, agentId: n.agentId, agentName: n.agent.name, inputTemplate: n.inputTemplate })),
    edges: edges.map((e) => ({ from: keys.get(e.fromNodeId)!, to: keys.get(e.toNodeId)! })),
  };
}

const body = z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(1_000).default(''), graph: workflowGraphSchema });

async function writeGraph(tx: Db, organizationId: string, workflowId: string, g: WorkflowGraph): Promise<void> {
  const agentIds = [...new Set(g.nodes.map((n) => n.agentId))];
  if ((await tx.agent.count({ where: { id: { in: agentIds }, organizationId, archivedAt: null } })) !== agentIds.length) throw badRequest('A step uses an agent that does not exist');
  await tx.workflowNode.deleteMany({ where: { workflowId } });
  const ids = new Map<string, string>();
  for (const [position, n] of g.nodes.entries()) ids.set(n.key, (await tx.workflowNode.create({ data: { workflowId, position, ...n } })).id);
  await tx.workflowEdge.createMany({ data: g.edges.map((e) => ({ workflowId, fromNodeId: ids.get(e.from)!, toNodeId: ids.get(e.to)! })) });
}

export const workflowRoutes: Routes = async (app) => {
  const tags = ['workflows'];
  const read = requirePermission('read');
  const write = requirePermission('workflows:write');

  app.get('/workflows', { onRequest: read, schema: { tags, summary: 'List workflows' } }, async (req) => ({
    data: (await prisma.workflow.findMany({ where: { organizationId: org(req).organizationId }, include, orderBy: { updatedAt: 'desc' } })).map(view),
  }));

  app.post('/workflows', { onRequest: write, schema: { tags, summary: 'Create a workflow', body } }, async (req, reply) => {
    const { organizationId } = org(req);
    const w = await prisma.$transaction(async (tx) => {
      const row = await tx.workflow.create({ data: { organizationId, name: req.body.name, description: req.body.description } });
      await writeGraph(tx, organizationId, row.id, req.body.graph);
      return tx.workflow.findUniqueOrThrow({ where: { id: row.id }, include });
    });
    await audit(req, 'workflow.created', 'workflow', w.id, { name: w.name });
    return reply.status(201).send(view(w));
  });

  app.get('/workflows/:id', { onRequest: read, schema: { tags, summary: 'Get a workflow', params: idParams } }, async (req) =>
    view(found(await prisma.workflow.findFirst({ where: { id: req.params.id, organizationId: org(req).organizationId }, include }), 'Workflow')));

  app.put('/workflows/:id', { onRequest: write, schema: { tags, summary: 'Change a workflow. Runs in progress keep the old steps', params: idParams, body } }, async (req) => {
    const { organizationId } = org(req);
    const w = await prisma.$transaction(async (tx) => {
      await tx.workflow.update({ where: { id: req.params.id, organizationId }, data: { name: req.body.name, description: req.body.description } });
      await writeGraph(tx, organizationId, req.params.id, req.body.graph);
      return tx.workflow.findUniqueOrThrow({ where: { id: req.params.id }, include });
    });
    await audit(req, 'workflow.updated', 'workflow', w.id);
    return view(w);
  });

  app.delete('/workflows/:id', { onRequest: write, schema: { tags, summary: 'Delete a workflow and its runs', params: idParams } }, async (req, reply) => {
    const { organizationId } = org(req);
    if (await prisma.workflowRun.count({ where: { workflowId: req.params.id, status: 'running', workflow: { organizationId } } })) throw conflict('Stop the runs in progress first');
    await prisma.workflow.delete({ where: { id: req.params.id, organizationId } });
    await audit(req, 'workflow.deleted', 'workflow', req.params.id);
    return reply.status(204).send();
  });

  const run = requirePermission('executions:write');
  const runInclude = { executions: { select: { id: true, workflowNodeId: true, status: true, output: true, error: true, queuedAt: true, finishedAt: true, estimatedCostUsd: true }, orderBy: { queuedAt: 'asc' } } } satisfies Prisma.WorkflowRunInclude;

  app.post('/workflows/:id/runs', { onRequest: run, schema: { tags, summary: 'Start a workflow', params: idParams, body: z.object({ input: z.string().trim().min(1).max(100_000) }) } }, async (req, reply) => {
    const { organizationId } = org(req);
    found(await prisma.workflow.findFirst({ where: { id: req.params.id, organizationId } }), 'Workflow');
    const id = await startWorkflow(organizationId, req.params.id, req.body.input);
    return reply.status(201).send(await prisma.workflowRun.findUnique({ where: { id }, include: runInclude }));
  });

  app.get('/workflows/:id/runs', { onRequest: read, schema: { tags, summary: 'List runs, newest first', params: idParams } }, async (req) => ({
    data: await prisma.workflowRun.findMany({ where: { workflowId: req.params.id, workflow: { organizationId: org(req).organizationId } }, include: runInclude, orderBy: { createdAt: 'desc' }, take: 50 }),
  }));

  app.get('/workflow-runs/:id', { onRequest: read, schema: { tags, summary: 'Get a run', params: idParams } }, async (req) =>
    found(await prisma.workflowRun.findFirst({ where: { id: req.params.id, workflow: { organizationId: org(req).organizationId } }, include: runInclude }), 'Run'));

  app.post('/workflow-runs/:id/cancel', { onRequest: run, schema: { tags, summary: 'Stop a run and its executions', params: idParams } }, async (req) => {
    if (!(await cancelWorkflow(org(req).organizationId, req.params.id))) throw conflict('This run is not in progress');
    await audit(req, 'workflow_run.cancelled', 'workflow_run', req.params.id);
    return prisma.workflowRun.findUnique({ where: { id: req.params.id }, include: runInclude });
  });
};
