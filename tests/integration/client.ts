import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { testEnv } from './env.ts';

export const BASE = `http://localhost:${testEnv.API_PORT}/api/v1`;

// Test code reads whatever a response has.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export class Client {
  constructor(readonly headers: Record<string, string> = {}) {}

  async raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Json; headers: Headers }> {
    const res = await fetch(BASE + path, {
      method, headers: { ...this.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: text && res.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : text };
  }

  async ok(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Json> {
    const r = await this.raw(method, path, body, headers);
    if (r.status >= 300) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  }

  get = (path: string) => this.ok('GET', path);
  post = (path: string, body: unknown = {}, headers?: Record<string, string>) => this.ok('POST', path, body, headers);
}

export async function register(name = 'Test User'): Promise<{ client: Client; email: string; userId: string }> {
  const email = `${randomUUID()}@example.com`;
  const r = await new Client().raw('POST', '/auth/register', { email, name, password: 'correct horse battery' });
  if (r.status !== 201) throw new Error(JSON.stringify(r.body));
  return { client: new Client({ cookie: r.headers.get('set-cookie')!.split(';')[0]! }), email, userId: r.body.user.id };
}

/** A new user who owns a new organization. */
export async function newOrg(): Promise<{ client: Client; orgId: string; email: string; userId: string; user: Client }> {
  const u = await register();
  const org = await u.client.post('/organizations', { name: 'Acme' });
  return { ...u, user: u.client, orgId: org.id, client: new Client({ ...u.client.headers, 'x-organization-id': org.id }) };
}

export async function until<T>(what: string, fn: () => Promise<T | false | null | undefined>, seconds = 40): Promise<T> {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export const agent = (config: Json = {}, tools: Json[] = [], name = `Agent ${randomUUID().slice(0, 8)}`): Json => ({ name, tools, config: { instructions: 'Do the task.', ...config } });

export async function deploy(c: Client, agentId: string, options: Json = {}): Promise<Json> {
  const d = await c.post(`/agents/${agentId}/deployments`, options);
  return until(`deployment ${d.id}`, async () => {
    const now = await c.get(`/deployments/${d.id}`);
    if (now.status === 'failed') throw new Error(`Deployment failed: ${now.statusReason} ${JSON.stringify((await c.get(`/deployments/${d.id}/logs`)).data.map((l: Json) => l.message))}`);
    return now.status === 'running' && now;
  });
}

export async function deployed(c: Client, config: Json = {}, tools: Json[] = [], options: Json = {}): Promise<{ agentId: string; deployment: Json }> {
  const a = await c.post('/agents', agent(config, tools));
  return { agentId: a.id, deployment: await deploy(c, a.id, options) };
}

export const status = (c: Client, id: string, wanted: string | string[], seconds?: number): Promise<Json> =>
  until(`execution ${id} to be ${wanted}`, async () => {
    const e = await c.get(`/executions/${id}`);
    const list = [wanted].flat();
    if (!list.includes(e.status) && e.finishedAt) throw new Error(`Execution ended as ${e.status}: ${e.errorCode} ${e.error}`);
    return list.includes(e.status) && e;
  }, seconds);

export const execute = async (c: Client, agentId: string, input: string, extra: Json = {}): Promise<Json> => c.post(`/agents/${agentId}/executions`, { input, ...extra });
export const finished = async (c: Client, agentId: string, input: string, wanted: string | string[] = 'succeeded', extra: Json = {}): Promise<Json> => status(c, (await execute(c, agentId, input, extra)).id, wanted);
export const eventTypes = async (c: Client, id: string): Promise<string[]> => (await c.get(`/executions/${id}/events`)).data.map((e: Json) => e.type);
