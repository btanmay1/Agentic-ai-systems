/** A small client for the platform's HTTP API. Works in Node 22+ and in browsers. */

export type ExecutionStatus = 'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out';

export interface Execution {
  id: string;
  agentId: string;
  status: ExecutionStatus;
  input: string;
  output: string | null;
  error: string | null;
  errorCode: string | null;
  steps: number;
  attempt: number;
  inputTokens: number;
  outputTokens: number;
  toolCallCount: number;
  estimatedCostUsd: number;
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface ExecutionEvent {
  id: string;
  type: string;
  title: string;
  data: Record<string, unknown>;
  durationMs: number | null;
  createdAt: string;
}

export interface Agent {
  id: string;
  name: string;
  description: string;
}

export interface ClientOptions {
  /** For example https://agents.example.com */
  baseUrl: string;
  /** An API key from API & Developers. Keep it on a server. */
  apiKey: string;
  fetch?: typeof fetch;
}

export interface RunOptions {
  /** Makes it safe to send the same task again: it runs once. */
  idempotencyKey?: string;
  conversationId?: string;
}

export class AgentPlatformError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const FINISHED: readonly ExecutionStatus[] = ['succeeded', 'failed', 'cancelled', 'timed_out'];

export class AgentPlatform {
  constructor(private readonly options: ClientOptions) {}

  /** Calls any endpoint. The path starts after /api/v1. */
  async request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await (this.options.fetch ?? fetch)(`${this.options.baseUrl.replace(/\/+$/, '')}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${this.options.apiKey}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // A proxy can answer with something else than JSON.
    }
    if (!res.ok) {
      const e = (data as { error?: { code?: string; message?: string } } | undefined)?.error;
      throw new AgentPlatformError(res.status, e?.code ?? 'http_error', e?.message ?? `HTTP ${res.status}`);
    }
    return data as T;
  }

  async listAgents(): Promise<Agent[]> {
    return (await this.request<{ data: Agent[] }>('GET', '/agents?limit=100')).data;
  }

  /** Queues a task and returns at once. */
  run(agentId: string, input: string, options: RunOptions = {}): Promise<Execution> {
    return this.request('POST', `/agents/${agentId}/executions`, { input, ...(options.conversationId ? { conversationId: options.conversationId } : {}) }, options.idempotencyKey ? { 'idempotency-key': options.idempotencyKey } : {});
  }

  getExecution(id: string): Promise<Execution> {
    return this.request('GET', `/executions/${id}`);
  }

  async getEvents(id: string): Promise<ExecutionEvent[]> {
    return (await this.request<{ data: ExecutionEvent[] }>('GET', `/executions/${id}/events`)).data;
  }

  cancel(id: string): Promise<Execution> {
    return this.request('POST', `/executions/${id}/cancel`);
  }

  /** Waits for the end. Also returns when a person must approve something. */
  async wait(id: string, options: { timeoutMs?: number; intervalMs?: number } = {}): Promise<Execution> {
    const end = Date.now() + (options.timeoutMs ?? 600_000);
    for (;;) {
      const e = await this.getExecution(id);
      if (FINISHED.includes(e.status) || e.status === 'waiting_approval') return e;
      if (Date.now() > end) throw new AgentPlatformError(0, 'timeout', `Execution ${id} is still ${e.status}`);
      await new Promise((r) => setTimeout(r, options.intervalMs ?? 1_000));
    }
  }

  async runAndWait(agentId: string, input: string, options: RunOptions & { timeoutMs?: number } = {}): Promise<Execution> {
    return this.wait((await this.run(agentId, input, options)).id, options);
  }

  /** Reports an event. Triggers of that type start their agents once per idempotency key. */
  sendEvent(type: string, data: unknown, idempotencyKey: string): Promise<{ matched: number }> {
    return this.request('POST', '/events', { type, data, idempotencyKey });
  }
}
