import type { AgentDefinition } from '@ap/shared';
import type { Prisma } from '@prisma/client';
import type { Db } from './index.ts';

export const versionInclude = {
  config: true,
  tools: { include: { tool: true }, orderBy: { tool: { name: 'asc' } } },
} satisfies Prisma.AgentVersionInclude;

export type FullVersion = Prisma.AgentVersionGetPayload<{ include: typeof versionInclude }>;

/** Rebuilds the editable definition from its rows. */
export function toDefinition(agent: { name: string; description: string; icon: string; category: string; tags: string[] }, version: FullVersion): AgentDefinition {
  const { versionId: _, ...config } = version.config!;
  return {
    name: agent.name, description: agent.description, icon: agent.icon, category: agent.category, tags: agent.tags,
    config: config as unknown as AgentDefinition['config'],
    tools: version.tools.map((t) => ({ name: t.tool.name, requireApproval: t.requireApproval, integrationId: t.integrationId })),
  };
}

/** Tools an organization can use: the built-in ones and its own. */
export const visibleTools = (organizationId: string): Prisma.ToolWhereInput => ({ OR: [{ organizationId: null }, { organizationId }] });

export async function insertVersion(
  db: Db, agentId: string, version: number, definition: AgentDefinition, toolIds: ReadonlyMap<string, string>, createdBy: string, note: string,
): Promise<string> {
  const row = await db.agentVersion.create({
    data: {
      agentId, version, note, createdBy,
      config: { create: definition.config as Prisma.AgentConfigUncheckedCreateWithoutVersionInput },
      tools: { create: definition.tools.map((t) => ({ toolId: toolIds.get(t.name)!, requireApproval: t.requireApproval ?? true, integrationId: t.integrationId })) },
    },
  });
  return row.id;
}
