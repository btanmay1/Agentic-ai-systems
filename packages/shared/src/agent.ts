import { z } from 'zod';

export const MOCK_MODEL = 'mock-1';

export const agentConfigSchema = z.object({
  instructions: z.string().trim().min(1, 'Instructions are required').max(50_000),
  objective: z.string().max(5_000).default(''),
  /** An llm integration. Null uses the built-in mock provider. */
  providerId: z.uuid().nullable().default(null),
  model: z.string().trim().min(1).max(200).default(MOCK_MODEL),
  temperature: z.number().min(0).max(2).nullable().default(null),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable().default(null),
  maxOutputTokens: z.number().int().min(256).max(128_000).default(16_000),
  contextWindowTokens: z.number().int().min(4_000).max(2_000_000).default(200_000),
  requireApproval: z.boolean().default(false),
  maxSteps: z.number().int().min(1).max(200).default(20),
  timeoutSeconds: z.number().int().min(10).max(86_400).default(600),
  maxRetries: z.number().int().min(0).max(10).default(2),
  retryBackoffSeconds: z.number().int().min(1).max(3_600).default(5),
  onToolError: z.enum(['continue', 'stop']).default('continue'),
  stopPhrases: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  memoryMode: z.enum(['none', 'short_term', 'long_term', 'vector']).default('short_term'),
  conversationHistory: z.number().int().min(0).max(50).default(5),
  memoryTtlDays: z.number().int().min(1).max(3_650).nullable().default(null),
  allowedDomains: z
    .array(z.string().trim().toLowerCase().regex(/^(\*|([a-z0-9-]+\.)*[a-z0-9-]+)$/, 'Use a domain such as api.example.com, or *'))
    .max(100)
    .default([]),
  environment: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'Use names like MY_VARIABLE'), z.string().max(5_000)).default({}),
  cpuLimit: z.number().min(0.1).max(8).default(0.5),
  memoryLimitMb: z.number().int().min(128).max(8_192).default(256),
  maxCostUsd: z.number().positive().max(10_000).nullable().default(1),
  maxTokens: z.number().int().positive().nullable().default(null),
});

export const agentToolSchema = z.object({
  name: z.string().min(1).max(64),
  requireApproval: z.boolean().optional(),
  integrationId: z.uuid().nullable().default(null),
});

export const agentDefinitionSchema = z.object({
  name: z.string().trim().min(1, 'A name is required').max(100),
  description: z.string().max(1_000).default(''),
  icon: z.string().max(40).default('bot'),
  category: z.string().trim().max(60).default('general'),
  tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  config: agentConfigSchema,
  tools: z.array(agentToolSchema).max(50).default([]),
});

export type AgentConfigInput = z.infer<typeof agentConfigSchema>;
export type AgentDefinition = z.infer<typeof agentDefinitionSchema>;

/** What the natural language builder proposes. Nothing here is saved until a person reviews it. */
export const proposalSchema = z.object({
  definition: agentDefinitionSchema,
  workflow: z.array(z.string()),
  permissions: z.array(z.object({ tool: z.string(), risk: z.string(), reason: z.string(), needsIntegration: z.string().nullable() })),
  trigger: z.object({ kind: z.enum(['manual', 'cron', 'webhook', 'event']), cron: z.string().nullable(), reason: z.string() }),
  warnings: z.array(z.string()),
  generatedBy: z.string(),
});
export type AgentProposal = z.infer<typeof proposalSchema>;
