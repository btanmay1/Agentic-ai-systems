import { BlockedAddressError, resolvePublic, signWebhook } from '@ap/config';
import nodemailer from 'nodemailer';
import pg from 'pg';
import { bodyOrThrow, guardedRequest } from './http.ts';
import { ToolError, type JsonSchema, type ToolAdapter, type ToolContext, type ToolDefinition } from './types.ts';

const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object', properties, required, additionalProperties: false,
});
const str = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'string', description, ...extra });
const textOut: JsonSchema = { type: 'string' };

const define = (d: Omit<ToolDefinition, 'outputSchema' | 'timeoutSeconds' | 'maxRetries' | 'integrationKind'> & Partial<ToolDefinition>): ToolDefinition => ({
  outputSchema: textOut, timeoutSeconds: 30, maxRetries: 0, integrationKind: null, ...d,
});

function integration(ctx: ToolContext) {
  if (!ctx.integration) throw new ToolError('This tool has no integration connected');
  return ctx.integration;
}

const pinned = async (host: string) => {
  try {
    return (await resolvePublic(host)).address;
  } catch (err) {
    throw new ToolError(err instanceof BlockedAddressError ? err.message : 'Could not resolve the host');
  }
};

/** Runs in the agent's container. The gateway checks and records the call, then hands it over. */
const inRuntime = (definition: ToolDefinition): ToolAdapter => ({
  definition,
  execute: async () => {
    throw new ToolError('This tool runs in the agent container');
  },
});

export const BUILTIN_TOOLS: ToolAdapter[] = [
  {
    definition: define({
      name: 'web_search', title: 'Web search', category: 'web', risk: 'sensitive', location: 'gateway', maxRetries: 2, integrationKind: 'search_tavily',
      description: 'Search the web. Returns titles, URLs and extracts.',
      inputSchema: object({ query: str('What to search for'), max_results: { type: 'integer', minimum: 1, maximum: 10 } }, ['query']),
    }),
    async execute(input, ctx) {
      const { settings, secret } = integration(ctx);
      const res = await guardedRequest({
        method: 'POST', url: `${String(settings.baseUrl)}/search`, signal: ctx.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret ?? ''}` },
        body: JSON.stringify({ query: input.query, max_results: input.max_results ?? 5 }),
      });
      const data = JSON.parse(bodyOrThrow(res, true)) as { results?: { title: string; url: string; content: string }[] };
      return (data.results ?? []).map((r) => `${r.title}\n${r.url}\n${r.content}`).join('\n\n') || 'No results';
    },
  },
  {
    definition: define({
      name: 'http_get', title: 'HTTP read', category: 'web', risk: 'sensitive', location: 'gateway', maxRetries: 2,
      description: "Fetch a URL with GET. Only this agent's allowed domains work.",
      inputSchema: object({ url: str('The full URL'), headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra headers. {{secret:NAME}} inserts a secret of this agent' } }, ['url']),
    }),
    async execute(input, ctx) {
      const headers = Object.fromEntries(Object.entries((input.headers ?? {}) as Record<string, string>).map(([k, v]) => [k, ctx.fillSecrets(v)]));
      return bodyOrThrow(await guardedRequest({ method: 'GET', url: String(input.url), headers, signal: ctx.signal, allowedDomains: ctx.allowedDomains }), true);
    },
  },
  {
    definition: define({
      name: 'http_request', title: 'HTTP request', category: 'web', risk: 'dangerous', location: 'gateway',
      description: "Send a POST, PUT, PATCH or DELETE request. Only this agent's allowed domains work.",
      inputSchema: object({
        method: { type: 'string', enum: ['POST', 'PUT', 'PATCH', 'DELETE'] }, url: str('The full URL'), body: str('The request body'),
        headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra headers. {{secret:NAME}} inserts a secret of this agent' },
      }, ['method', 'url']),
    }),
    async execute(input, ctx) {
      const headers = Object.fromEntries(Object.entries((input.headers ?? {}) as Record<string, string>).map(([k, v]) => [k, ctx.fillSecrets(v)]));
      const res = await guardedRequest({
        method: String(input.method), url: String(input.url), headers, signal: ctx.signal, allowedDomains: ctx.allowedDomains,
        ...(input.body === undefined ? {} : { body: String(input.body) }),
      });
      return `HTTP ${res.status}\n${bodyOrThrow(res, false)}`;
    },
  },
  inRuntime(define({
    name: 'file_read', title: 'Read file', category: 'files', risk: 'safe', location: 'runtime',
    description: 'Read a text file from the workspace of this execution, or list the files when no path is given.',
    inputSchema: object({ path: str('A path relative to the workspace') }),
  })),
  inRuntime(define({
    name: 'file_write', title: 'Write file', category: 'files', risk: 'safe', location: 'runtime',
    description: 'Write a text file to the workspace. The file is saved as an artifact of this execution.',
    inputSchema: object({ path: str('A path relative to the workspace'), content: str('The whole content of the file') }, ['path', 'content']),
  })),
  inRuntime(define({
    name: 'json_query', title: 'JSON processing', category: 'data', risk: 'safe', location: 'runtime',
    description: 'Parse JSON and pick part of it with a path such as items[0].name or items[*].price.',
    inputSchema: object({ json: str('The JSON text'), path: str('The path. Empty returns everything, formatted') }, ['json']),
  })),
  inRuntime(define({
    name: 'python', title: 'Python code', category: 'code', risk: 'sensitive', location: 'runtime', timeoutSeconds: 60,
    description: 'Run Python 3 in an isolated sandbox without internet access. Files in the working directory are kept. Print what you want to see.',
    inputSchema: object({ code: str('The program') }, ['code']),
  })),
  {
    definition: define({
      name: 'database_query', title: 'Database query', category: 'data', risk: 'sensitive', location: 'gateway', integrationKind: 'postgres',
      description: 'Run one read-only SQL query on the connected PostgreSQL database. Returns up to 200 rows as JSON.',
      inputSchema: object({ sql: str('One SELECT statement') }, ['sql']),
    }),
    async execute(input, ctx) {
      const { settings, secret } = integration(ctx);
      const host = String(settings.host);
      const client = new pg.Client({
        host: await pinned(host), port: Number(settings.port), database: String(settings.database), user: String(settings.user), password: secret ?? '',
        ssl: settings.ssl ? { servername: host } : false, connectionTimeoutMillis: 10_000, statement_timeout: 20_000,
      });
      client.on('error', () => undefined);
      try {
        await client.connect();
        await client.query('BEGIN READ ONLY');
        // The extended protocol accepts one statement only, so the transaction cannot be ended from inside.
        const res = await client.query({ text: `SELECT * FROM (${String(input.sql).replace(/;\s*$/, '')}\n) AS q LIMIT 200`, values: [], queryMode: 'extended' } as pg.QueryConfig);
        return JSON.stringify(res.rows);
      } catch (err) {
        throw new ToolError(`The query failed: ${err instanceof Error ? err.message : 'unknown error'}`);
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  },
  {
    definition: define({
      name: 'send_email', title: 'Send email', category: 'communication', risk: 'dangerous', location: 'gateway', integrationKind: 'smtp',
      description: 'Send a plain-text email.',
      inputSchema: object({ to: { type: 'array', items: { type: 'string', format: 'email' }, minItems: 1, maxItems: 20 }, subject: str('The subject', { maxLength: 300 }), body: str('The text') }, ['to', 'subject', 'body']),
    }),
    async execute(input, ctx) {
      const { settings, secret } = integration(ctx);
      const host = String(settings.host);
      const transport = nodemailer.createTransport({
        host: await pinned(host), port: Number(settings.port), secure: Boolean(settings.secure), connectionTimeout: 10_000, socketTimeout: 20_000,
        tls: { servername: host }, requireTLS: Boolean(settings.user) && !settings.secure,
        ...(settings.user ? { auth: { user: String(settings.user), pass: secret ?? '' } } : {}),
      });
      try {
        const sent = await transport.sendMail({ from: String(settings.from), to: input.to as string[], subject: String(input.subject), text: String(input.body), disableFileAccess: true, disableUrlAccess: true });
        return `Accepted for ${sent.accepted.length} recipient(s). Message ID ${sent.messageId}`;
      } catch {
        throw new ToolError('The mail server did not accept the message');
      } finally {
        transport.close();
      }
    },
  },
  {
    definition: define({
      name: 'call_webhook', title: 'Call webhook', category: 'communication', risk: 'dangerous', location: 'gateway', integrationKind: 'webhook',
      description: 'Post a JSON object to the connected webhook URL.',
      inputSchema: object({ payload: { type: 'object', description: 'The JSON to send' } }, ['payload']),
    }),
    async execute(input, ctx) {
      const { settings, secret } = integration(ctx);
      const body = JSON.stringify(input.payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const res = await guardedRequest({
        method: 'POST', url: String(settings.url), body, signal: ctx.signal,
        headers: { 'content-type': 'application/json', ...(secret ? { 'x-webhook-timestamp': ts, 'x-webhook-signature': signWebhook(secret, ts, body) } : {}) },
      });
      return `HTTP ${res.status}\n${bodyOrThrow(res, false)}`;
    },
  },
  {
    definition: define({
      name: 'memory_search', title: 'Search memory', category: 'memory', risk: 'safe', location: 'gateway',
      description: 'Search what this agent saved earlier, and the shared memory it has access to.',
      inputSchema: object({ query: str('What to look for'), limit: { type: 'integer', minimum: 1, maximum: 20 } }, ['query']),
    }),
    async execute(input, ctx) {
      if (!ctx.memory) throw new ToolError('Long-term memory is off for this agent');
      const found = await ctx.memory.search(String(input.query), Number(input.limit ?? 5));
      return found.map((m) => `- ${m.shared ? `[${m.shared}] ` : ''}${m.content}`).join('\n') || 'Nothing found';
    },
  },
  {
    definition: define({
      name: 'memory_save', title: 'Save to memory', category: 'memory', risk: 'safe', location: 'gateway',
      description: 'Save something for later executions of this agent, or to a shared memory space that it may write to.',
      inputSchema: object({ content: str('What to remember', { maxLength: 8000 }), topic: str('A short label'), space: str('The name of a shared space. Leave out for private memory') }, ['content']),
    }),
    async execute(input, ctx) {
      if (!ctx.memory) throw new ToolError('Long-term memory is off for this agent');
      await ctx.memory.save(String(input.content), input.topic ? { topic: input.topic } : {}, input.space ? String(input.space) : null);
      return 'Saved';
    },
  },
];

const builtins = new Map(BUILTIN_TOOLS.map((t) => [t.definition.name, t]));

/** Calls a user-defined API. `{name}` in the URL path is filled from the input; the rest goes in the query or body. */
export const customApiExecute: ToolAdapter['execute'] = async (input, ctx) => {
  const { settings, secret } = integration(ctx);
  const method = String(ctx.config.method);
  const rest = { ...input };
  const path = String(ctx.config.path).replace(/\{(\w+)\}/g, (_, k: string) => {
    const v = rest[k];
    delete rest[k];
    if (v === undefined || v === null || /^\.{1,2}$/.test(String(v))) throw new ToolError(`Missing or invalid value for ${k}`);
    return encodeURIComponent(String(v));
  });
  const url = new URL(String(settings.baseUrl) + path);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (secret && settings.auth === 'bearer') headers.authorization = `Bearer ${secret}`;
  if (secret && settings.auth === 'basic') headers.authorization = `Basic ${Buffer.from(secret).toString('base64')}`;
  if (secret && settings.auth === 'header') headers[String(settings.headerName)] = secret;
  let body: string | undefined;
  if (method === 'GET') {
    for (const [k, v] of Object.entries(rest)) url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  } else {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(rest);
  }
  const res = await guardedRequest({ method, url: url.toString(), headers, signal: ctx.signal, ...(body === undefined ? {} : { body }) });
  return bodyOrThrow(res, method === 'GET');
};

export const findBuiltin = (name: string): ToolAdapter | undefined => builtins.get(name);
