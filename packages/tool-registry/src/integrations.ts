import { z } from 'zod';

const host = z.string().trim().min(1).max(253);
const httpUrl = z.url({ protocol: /^https?$/ }).transform((u) => u.replace(/\/+$/, ''));

export interface IntegrationKind {
  title: string;
  description: string;
  category: 'model' | 'tool';
  settings: z.ZodType<Record<string, unknown>>;
  /** What the secret is called, or null when there is none. */
  secret: string | null;
  secretRequired: boolean;
}

export const INTEGRATION_KINDS: Record<string, IntegrationKind> = {
  llm_anthropic: {
    title: 'Anthropic', description: 'Claude models through the Anthropic API', category: 'model',
    settings: z.object({ baseUrl: httpUrl.optional(), models: z.array(z.string()).default(['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-fable-5-2']) }),
    secret: 'API key', secretRequired: true,
  },
  llm_openai: {
    title: 'OpenAI-compatible', description: 'OpenAI, or any server with the same chat completions API', category: 'model',
    settings: z.object({
      baseUrl: httpUrl.default('https://api.openai.com/v1'),
      models: z.array(z.string()).default([]),
      embeddingModel: z.string().optional(),
      tokenParameter: z.enum(['max_completion_tokens', 'max_tokens']).default('max_completion_tokens'),
    }),
    secret: 'API key', secretRequired: false,
  },
  search_tavily: {
    title: 'Tavily search', description: 'Web search results', category: 'tool',
    settings: z.object({ baseUrl: httpUrl.default('https://api.tavily.com') }), secret: 'API key', secretRequired: true,
  },
  smtp: {
    title: 'Email (SMTP)', description: 'Send email through any SMTP server', category: 'tool',
    settings: z.object({ host, port: z.number().int().min(1).max(65535).default(587), secure: z.boolean().default(false), user: z.string().default(''), from: z.string().min(3) }),
    secret: 'Password', secretRequired: false,
  },
  postgres: {
    title: 'PostgreSQL database', description: 'Read-only queries. Use a database user that can only read what agents may see', category: 'tool',
    settings: z.object({ host, port: z.number().int().min(1).max(65535).default(5432), database: z.string().min(1), user: z.string().min(1), ssl: z.boolean().default(true) }),
    secret: 'Password', secretRequired: true,
  },
  webhook: {
    title: 'Outgoing webhook', description: 'Post JSON to one fixed URL, signed when a secret is set', category: 'tool',
    settings: z.object({ url: httpUrl }), secret: 'Signing secret', secretRequired: false,
  },
  http_api: {
    title: 'HTTP API credentials', description: 'Credentials for custom API tools', category: 'tool',
    settings: z.object({ baseUrl: httpUrl, auth: z.enum(['bearer', 'header', 'basic', 'none']).default('bearer'), headerName: z.string().regex(/^[A-Za-z0-9-]+$/).default('X-API-Key') }),
    secret: 'Token, key or user:password', secretRequired: false,
  },
};
