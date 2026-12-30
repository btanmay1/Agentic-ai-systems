import { z } from 'zod';

export const workflowGraphSchema = z
  .object({
    nodes: z
      .array(
        z.object({
          key: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Use lowercase letters, digits and _'),
          agentId: z.uuid(),
          inputTemplate: z.string().min(1).max(20_000).default('{{input}}'),
        }),
      )
      .min(1)
      .max(50),
    edges: z.array(z.object({ from: z.string(), to: z.string() })).max(500),
  })
  .superRefine((g, ctx) => {
    const problem = graphProblem(g);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });
export type WorkflowGraph = z.infer<typeof workflowGraphSchema>;

type Graph = { nodes: { key: string; inputTemplate: string }[]; edges: { from: string; to: string }[] };

const REFERENCE = /\{\{\s*nodes\.([a-z0-9_]+)\.output\s*\}\}/g;

/** Everything that must finish before a node starts. */
export function ancestors(key: string, edges: Graph['edges']): Set<string> {
  const seen = new Set<string>();
  const stack = [key];
  for (let k = stack.pop(); k !== undefined; k = stack.pop()) {
    for (const e of edges) if (e.to === k && !seen.has(e.from)) stack.push((seen.add(e.from), e.from));
  }
  return seen;
}

export function graphProblem(g: Graph): string | null {
  const keys = new Set(g.nodes.map((n) => n.key));
  if (keys.size !== g.nodes.length) return 'Step names must be unique';
  for (const e of g.edges) if (!keys.has(e.from) || !keys.has(e.to)) return `Unknown step in connection ${e.from} to ${e.to}`;
  if (new Set(g.edges.map((e) => `${e.from}>${e.to}`)).size !== g.edges.length) return 'A connection is listed twice';
  for (const n of g.nodes) {
    const before = ancestors(n.key, g.edges);
    if (before.has(n.key)) return 'Steps cannot form a loop';
    for (const m of n.inputTemplate.matchAll(REFERENCE)) {
      if (!before.has(m[1]!)) return `Step "${n.key}" uses the output of "${m[1]}", which does not run before it`;
    }
  }
  return null;
}

/** Steps that have not started and whose dependencies have all finished. */
export function readyNodes(g: Graph, started: ReadonlySet<string>, done: ReadonlySet<string>): string[] {
  return g.nodes
    .filter((n) => !started.has(n.key) && g.edges.every((e) => e.to !== n.key || done.has(e.from)))
    .map((n) => n.key);
}

export function renderTemplate(template: string, input: string, outputs: Readonly<Record<string, string>>): string {
  // One pass, so that text inside an output is never treated as a template.
  return template.replace(/\{\{\s*(input|nodes\.([a-z0-9_]+)\.output)\s*\}\}/g, (_, _all, key?: string) => (key ? (outputs[key] ?? '') : input));
}
