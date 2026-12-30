import { loadProvider, searchMemory, saveMemory } from '@ap/core';
import { openCredential, prisma, versionInclude, type Prisma } from '@ap/database';
import type { ModelProvider } from '@ap/providers';
import type { ToolContext } from '@ap/tool-registry';

export const executionInclude = {
  agent: { include: { secrets: { include: { credential: true } } } },
  version: { include: { ...versionInclude, tools: { include: { tool: { include: { integration: { include: { credential: true } } } }, integration: { include: { credential: true } } }, orderBy: { tool: { name: 'asc' } } } } },
  deployment: true,
} satisfies Prisma.AgentExecutionInclude;

export type LoadedExecution = Prisma.AgentExecutionGetPayload<{ include: typeof executionInclude }>;
export type GrantedTool = LoadedExecution['version']['tools'][number];

/** Everything the gateway needs to act for one execution. Secrets never leave the gateway. */
export class ExecutionContext {
  /** Every secret value this agent can touch, to keep them out of traces and answers. */
  readonly secrets: string[];
  private readonly named: Map<string, string>;

  private constructor(readonly execution: LoadedExecution, readonly provider: ModelProvider, providerSecret: string | null) {
    this.named = new Map(execution.agent.secrets.map((s) => [s.name, openCredential(s.credential)!]));
    this.secrets = [
      ...this.named.values(), ...(providerSecret ? [providerSecret] : []),
      ...execution.version.tools.flatMap((t) => [openCredential(t.integration?.credential), openCredential(t.tool.integration?.credential)].filter((s): s is string => s !== null)),
    ];
  }

  static async load(executionId: string): Promise<ExecutionContext> {
    const e = await prisma.agentExecution.findUniqueOrThrow({ where: { id: executionId }, include: executionInclude });
    const { provider, secret } = await loadProvider(e.organizationId, e.version.config!.providerId);
    return new ExecutionContext(e, provider, secret);
  }

  get config() {
    return this.execution.version.config!;
  }

  get usesLongTermMemory(): boolean {
    return this.config.memoryMode === 'long_term' || this.config.memoryMode === 'vector';
  }

  grant(toolName: string): GrantedTool | undefined {
    return this.execution.version.tools.find((t) => t.tool.name === toolName);
  }

  toolContext(grant: GrantedTool, signal: AbortSignal): ToolContext {
    const { organizationId, agentId, id } = this.execution;
    const source = grant.tool.integration ?? grant.integration;
    return {
      signal, allowedDomains: this.config.allowedDomains, config: grant.tool.config as Record<string, unknown>,
      integration: source ? { settings: source.settings as Record<string, unknown>, secret: openCredential(source.credential) } : null,
      fillSecrets: (text) => text.replace(/\{\{\s*secret:([A-Z0-9_]+)\s*\}\}/g, (_, name: string) => {
        const value = this.named.get(name);
        if (value === undefined) throw new Error(`There is no secret named ${name}`);
        return value;
      }),
      memory: this.usesLongTermMemory
        ? {
            search: (query, limit) => searchMemory({ organizationId, agentId, query, limit, mode: this.config.memoryMode }),
            save: async (content, metadata, spaceName) => {
              let spaceId: string | null = null;
              if (spaceName) {
                const g = await prisma.memorySpaceGrant.findFirst({ where: { agentId, canWrite: true, space: { name: spaceName, organizationId } } });
                if (!g) throw new Error(`This agent may not write to a shared space named ${spaceName}`);
                spaceId = g.spaceId;
              }
              await saveMemory({ organizationId, agentId, spaceId, source: 'agent', content, metadata: { ...metadata, executionId: id } });
            },
          }
        : null,
    };
  }
}
