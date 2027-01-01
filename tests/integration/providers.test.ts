import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deployed, finished, newOrg, status, until, type Client, type Json } from './client.ts';
import { anthropicStream, startMail, Stub } from './stubs.ts';

let c: Client;
const open: { stop(): void }[] = [];
beforeAll(async () => { c = (await newOrg()).client; });
afterAll(() => open.forEach((s) => s.stop()));
const stub = async (answer?: ConstructorParameters<typeof Stub>[0]) => { const s = await new Stub(answer).start(); open.push(s); return s; };
const connect = async (kind: string, settings: Json, secret?: string): Promise<string> => (await c.post('/integrations', { kind, name: `${kind} ${Math.random()}`, settings, ...(secret ? { secret } : {}) })).id;
const calls = async (id: string): Promise<Json[]> => (await c.get(`/executions/${id}/tool-calls`)).data;
const KEY = 'sk-ant-test-0123456789abcdefghij';

describe('model providers', () => {
  it('runs an agent on the Anthropic API, and replays its blocks unchanged', async () => {
    const thinking = { type: 'thinking', signature: 'sig-1' };
    const api = await stub((r) => (r.json.messages.length === 1
      ? anthropicStream([thinking, { type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'toolu_1', name: 'json_query', input: { json: '[1,2]', path: '[1]' } }], 'tool_use')
      : anthropicStream([{ type: 'text', text: `The answer is ${r.json.messages[2].content[0].content}. My key is ${KEY}` }], 'end_turn')));
    const providerId = await connect('llm_anthropic', { baseUrl: api.url }, KEY);
    const { agentId } = await deployed(c, { providerId, model: 'claude-opus-5-6', effort: 'high' }, [{ name: 'json_query' }]);
    const e = await finished(c, agentId, 'Read the second number');
    // The key is not only absent from logs: it is also taken out of what the model writes.
    expect(e.output).toBe('The answer is 2. My key is [redacted]');
    const [first, second] = api.received;
    expect(first!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(first!.headers['anthropic-beta']).toContain('server-side-fallback-2026-07-01');
    expect(first!.json).toMatchObject({ model: 'claude-opus-5-6', stream: true, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, fallbacks: 'default' });
    expect(first!.json).not.toHaveProperty('temperature');
    expect(second!.json.messages[1].content[0]).toMatchObject(thinking);
    expect(second!.json.messages[1].content[2]).toMatchObject({ id: 'toolu_1', input: { json: '[1,2]', path: '[1]' } });
    // (110 input at $4, 50 cached at $0.20, 20 output at $20) twice. Cache writes cost $5.
    expect(e.estimatedCostUsd).toBeCloseTo((2 * (100 * 4 + 10 * 5 + 50 * 0.2 + 20 * 20)) / 1e6, 9);
    expect(JSON.stringify(await c.get(`/executions/${e.id}/events`))).not.toContain('sig-1');
  });

  it('reports a refusal, a cut-off answer and a rejected key', async () => {
    const answers: Json = {
      refuse: anthropicStream([], 'refusal'), cut: anthropicStream([{ type: 'text', text: 'half' }], 'max_tokens'),
      key: { status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } } },
    };
    const api = await stub((r) => answers[r.json.messages[0].content]);
    const { agentId } = await deployed(c, { providerId: await connect('llm_anthropic', { baseUrl: api.url }, KEY), model: 'claude-opus-5-6' });
    const [a, b, d] = await Promise.all(['refuse', 'cut', 'key'].map((t) => finished(c, agentId, t, 'failed')));
    expect([a.errorCode, b.errorCode, d.errorCode]).toEqual(['refusal', 'output_truncated', 'model_error']);
    expect(d.error).toBe('Anthropic rejected the API key');
  });

  it('runs an agent on an OpenAI-compatible server, with its embeddings', async () => {
    const api = await stub((r) => {
      if (r.url === '/v1/embeddings') return { body: { object: 'list', model: 'embed-x', data: r.json.input.map((t: string, index: number) => ({ object: 'embedding', index, embedding: t.includes('tea') ? [1, 0, 0] : [0, 1, 0] })), usage: { prompt_tokens: 1, total_tokens: 1 } } };
      const message = r.json.messages.at(-1).role === 'tool' ? { role: 'assistant', content: `Got ${r.json.messages.at(-1).content}` } : { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'memory_search', arguments: '{"query":"tea?"}' } }] };
      return { body: { id: 'x', object: 'chat.completion', created: 1, model: 'local-model', choices: [{ index: 0, message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } };
    });
    const providerId = await connect('llm_openai', { baseUrl: `${api.url}/v1`, embeddingModel: 'embed-x' }, 'local-key-123456');
    const { agentId } = await deployed(c, { providerId, model: 'local-model', memoryMode: 'vector', temperature: 0.3 }, [{ name: 'memory_search' }]);
    for (const content of ['likes green tea', 'drives a red car']) await c.post('/memories', { agentId, content });
    const e = await finished(c, agentId, 'What does the customer drink?');
    expect(e.output).toBe('Got - likes green tea');
    expect(api.received.find((r) => r.url.endsWith('completions'))!.json).toMatchObject({ temperature: 0.3, max_completion_tokens: 16000 });
    // No price is known for this model, so the cost is unknown and not zero.
    expect((await c.get(`/costs?agentId=${agentId}`)).byModel[0]).toMatchObject({ model: 'local-model', calls: 2, unpriced: 2 });
  });
});

describe('tools that reach outside services', () => {
  it('searches, reads allowed sites with a secret, and queries a database', async () => {
    const search = await stub((r) => ({ body: { results: [{ title: r.json.query, url: 'https://example.com', content: 'An extract' }] } }));
    const site = await stub((r) => (r.url === '/redirect' ? { status: 302, headers: { location: 'http://127.0.0.2/' }, body: '' } : { body: `seen ${r.headers['x-key']}` }));
    const { agentId } = await deployed(c, { allowedDomains: ['localhost'] }, [
      { name: 'web_search', integrationId: await connect('search_tavily', { baseUrl: search.url }, 'tvly-123456') }, { name: 'http_get' },
      { name: 'database_query', integrationId: await connect('postgres', { host: 'localhost', database: 'platform_test', user: 'platform', ssl: false }, 'dev') },
    ].map((t) => ({ ...t, requireApproval: false })));
    await c.ok('PUT', `/agents/${agentId}/secrets/SITE_KEY`, { value: 'very-secret-value' });
    const e = await finished(c, agentId, [
      'call: web_search {"query": "agents"}', `call: http_get {"url": "${site.url}/", "headers": {"x-key": "{{secret:SITE_KEY}}"}}`,
      `call: http_get {"url": "${site.url}/redirect"}`, 'call: http_get {"url": "http://169.254.169.254/latest"}',
      'call: database_query {"sql": "SELECT 1 + 1 AS two"}', 'call: database_query {"sql": "SELECT 1) q; DELETE FROM users; SELECT * FROM (SELECT 2"}', 'say: done',
    ].join('\n'));
    const out = (await calls(e.id)).map((t) => t.output);
    expect(out[0]).toBe('agents\nhttps://example.com\nAn extract');
    expect(site.received[0]!.headers['x-key']).toBe('very-secret-value');
    expect(out[1]).toBe('seen [redacted]');
    expect(out[2]).toContain("127.0.0.2 is not in this agent's allowed domains");
    expect(out[3]).toContain('not in this agent');
    expect(out[4]).toBe('[{"two":2}]');
    expect(out[5]).toContain('cannot insert multiple commands');
  });

  it('blocks private addresses even with every domain allowed', async () => {
    const { agentId } = await deployed(c, { allowedDomains: ['*'] }, [{ name: 'http_get', requireApproval: false }]);
    const urls = ['http://169.254.169.254/', 'http://127.0.0.1:4901/healthz', 'http://[::1]/', 'http://2130706433/', 'file:///etc/passwd'];
    const e = await finished(c, agentId, [...urls.map((url) => `call: http_get ${JSON.stringify({ url })}`), 'say: x'].join('\n'));
    const rows = await calls(e.id);
    expect(rows.map((t) => t.status)).toEqual(urls.map(() => 'failed'));
    for (const t of rows) expect(t.output).toMatch(/private address|Only plain http/);
  });

  it('sends email, calls a signed webhook and a custom API after approval', async () => {
    const [mail, hook, api] = [await startMail(), await stub(), await stub((r) => ({ body: { path: r.url, sent: r.json ?? null } }))];
    open.push(mail);
    const apiId = await connect('http_api', { baseUrl: api.url, auth: 'bearer' }, 'crm-token-123');
    const schema = { type: 'object', properties: { id: { type: 'string' }, note: { type: 'string' } }, required: ['id'] };
    const name = `crm_update_${Date.now()}`;
    await c.post('/tools', { name, title: 'Update CRM', description: 'Update a customer', method: 'POST', path: '/customers/{id}/notes', integrationId: apiId, inputSchema: schema });
    const tools = [
      { name: 'send_email', integrationId: await connect('smtp', { host: 'localhost', port: mail.port, from: 'agent@example.com' }) },
      { name: 'call_webhook', integrationId: await connect('webhook', { url: `${hook.url}/in` }, 'hook-secret') }, { name },
    ];
    const { agentId } = await deployed(c, {}, tools);
    const { id } = await c.post(`/agents/${agentId}/executions`, { input: `call: send_email {"to": ["a@example.com"], "subject": "Hello", "body": "Hi there"}\ncall: call_webhook {"payload": {"a": 1}}\ncall: ${name} {"id": "a/b", "note": "x"}\nsay: done` });
    for (let i = 1; i <= 3; i++) {
      // Dangerous tools wait for a person even though the agent did not ask for it.
      const now = await status(c, id, 'waiting_approval');
      expect(now.status).toBe('waiting_approval');
      const waiting = (await calls(id)).find((t) => t.status === 'pending_approval');
      await c.post(`/executions/${id}/tool-calls/${waiting.callId}/decision`, { approve: true });
      if (i < 3) await until('the next approval', async () => (await calls(id)).filter((t) => t.status === 'pending_approval' && t.callId !== waiting.callId).length === 1);
    }
    await status(c, id, 'succeeded');
    expect(mail.messages[0]).toMatch(/To: a@example.com[\s\S]*Subject: Hello[\s\S]*Hi there/);
    expect(hook.received[0]!.headers['x-webhook-signature']).toMatch(/^[0-9a-f]{64}$/);
    expect(api.received[0]).toMatchObject({ url: '/customers/a%2Fb/notes', json: { note: 'x' }, headers: { authorization: 'Bearer crm-token-123' } });
  });
});
