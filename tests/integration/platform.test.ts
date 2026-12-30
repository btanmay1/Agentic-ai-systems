import { describe, expect, it } from 'vitest';
import { agent, Client, newOrg, register, type Json } from './client.ts';

describe('accounts and organizations', () => {
  it('registers, signs out and signs in', async () => {
    const { client, email } = await register();
    expect((await client.get('/me')).user.email).toBe(email);
    await client.raw('POST', '/auth/logout');
    expect((await client.raw('GET', '/me')).status).toBe(401);
    expect((await new Client().raw('POST', '/auth/login', { email, password: 'wrong password' })).status).toBe(401);
    const back = await new Client().raw('POST', '/auth/login', { email, password: 'correct horse battery' });
    expect(back.status).toBe(200);
    expect(back.headers.get('set-cookie')).toMatch(/HttpOnly.*SameSite=Strict/);
  });

  it('rejects weak passwords, bad emails and taken emails', async () => {
    const { email } = await register();
    const c = new Client();
    expect((await c.raw('POST', '/auth/register', { email: 'x@example.com', name: 'X', password: 'short' })).body.error.message).toContain('10 characters');
    expect((await c.raw('POST', '/auth/register', { email: 'nope', name: 'X', password: 'long enough password' })).status).toBe(400);
    expect((await c.raw('POST', '/auth/register', { email, name: 'X', password: 'long enough password' })).status).toBe(409);
  });

  it('invites members and enforces each role', async () => {
    const { client: owner, orgId, userId: ownerId } = await newOrg();
    const join = async (role: string) => {
      const u = await register();
      const { url } = await owner.post('/invitations', { email: u.email, role });
      await u.client.post('/invitations/accept', { token: new URL(url).searchParams.get('token') });
      return { ...u, as: new Client({ ...u.client.headers, 'x-organization-id': orgId }) };
    };
    const viewer = await join('viewer');
    const developer = await join('developer');
    const admin = await join('admin');
    expect((await owner.get('/members')).data).toHaveLength(4);

    const create = (c: Client) => c.raw('POST', '/agents', agent()).then((r) => r.status);
    expect([await create(viewer.as), await create(developer.as)]).toEqual([403, 201]);
    expect((await developer.as.raw('POST', '/integrations', { kind: 'webhook', name: 'x', settings: { url: 'https://example.com' } })).status).toBe(403);
    expect((await admin.as.raw('POST', '/integrations', { kind: 'webhook', name: 'x', settings: { url: 'https://example.com' } })).status).toBe(201);
    expect((await admin.as.raw('PATCH', `/members/${ownerId}`, { role: 'viewer' })).status).toBe(403);
    expect((await admin.as.raw('POST', '/invitations', { email: 'a@example.com', role: 'owner' })).status).toBe(403);
    expect((await admin.as.raw('DELETE', '/organization', { confirmName: 'Acme' })).status).toBe(403);
    // The last owner cannot step down.
    expect((await owner.raw('PATCH', `/members/${ownerId}`, { role: 'admin' })).status).toBe(409);
    await owner.ok('DELETE', `/members/${developer.userId}`);
    expect((await developer.as.raw('GET', '/agents')).status).toBe(404);
  });

  it('lets an invitation work only for its email', async () => {
    const { client } = await newOrg();
    const { url } = await client.post('/invitations', { email: 'someone@example.com', role: 'admin' });
    const stranger = await register();
    expect((await stranger.client.raw('POST', '/invitations/accept', { token: new URL(url).searchParams.get('token') })).status).toBe(404);
  });
});

describe('agents', () => {
  it('versions every edit and refuses edits of an old version', async () => {
    const { client } = await newOrg();
    const a = await client.post('/agents', agent({ maxSteps: 5 }, [{ name: 'python' }, { name: 'json_query' }]));
    const { definition } = await client.get(`/agents/${a.id}`);
    // Sensitive tools ask a person unless told otherwise.
    expect(definition.tools).toEqual([{ name: 'json_query', requireApproval: false, integrationId: null }, { name: 'python', requireApproval: true, integrationId: null }]);
    await client.ok('PUT', `/agents/${a.id}`, { ...definition, config: { ...definition.config, maxSteps: 9 }, baseVersion: 1, note: 'More steps' });
    expect((await client.raw('PUT', `/agents/${a.id}`, { ...definition, baseVersion: 1 })).status).toBe(409);
    const versions = (await client.get(`/agents/${a.id}/versions`)).data;
    expect(versions.map((v: Json) => [v.version, v.definition.config.maxSteps])).toEqual([[2, 9], [1, 5]]);
  });

  it('checks tools, providers and names', async () => {
    const { client } = await newOrg();
    const message = async (body: Json) => (await client.raw('POST', '/agents', body)).body.error.message as string;
    expect(await message(agent({}, [{ name: 'rm_rf' }]))).toContain('no tool named rm_rf');
    expect(await message(agent({ model: 'gpt-x' }))).toContain('Connect a model provider');
    expect(await message({ ...agent(), name: '' })).toContain('name');
    expect(await message(agent({ allowedDomains: ['http://x/'] }))).toContain('domain');
  });

  it('lets only admins remove the approval of a dangerous tool', async () => {
    const { client } = await newOrg();
    const { key } = await client.post('/api-keys', { name: 'dev', role: 'developer' });
    const dev = new Client({ authorization: `Bearer ${key}` });
    const body = agent({}, [{ name: 'http_request', requireApproval: false }]);
    expect((await dev.raw('POST', '/agents', body)).status).toBe(403);
    expect((await client.raw('POST', '/agents', body)).status).toBe(201);
  });

  it('proposes an agent without saving it or lowering approvals', async () => {
    const { client } = await newOrg();
    const p = await client.post('/agents/propose', { description: 'Create an agent that monitors incoming customer support emails, categorizes them, drafts responses and requests human approval before sending.' });
    expect(p.generatedBy).toContain('mock');
    expect(p.definition.tools).toContainEqual({ name: 'send_email', requireApproval: true, integrationId: null });
    expect(p.trigger.kind).toBe('webhook');
    expect((await client.get('/agents')).data).toHaveLength(0);
    expect((await client.raw('POST', '/agents', p.definition)).status).toBe(201);
  });

  it('saves and reuses templates', async () => {
    const { client } = await newOrg();
    await client.post('/templates', { name: 'Base', definition: agent({ maxSteps: 3 }) });
    const [t] = (await client.get('/templates')).data;
    const a = await client.post('/agents', { ...t.definition, name: 'From template' });
    expect((await client.get(`/agents/${a.id}`)).definition.config.maxSteps).toBe(3);
  });
});

describe('integrations and secrets', () => {
  it('never returns a secret and keeps it when the address stays the same', async () => {
    const { client } = await newOrg();
    const secret = 'tvly-very-secret-value';
    const i = await client.post('/integrations', { kind: 'search_tavily', name: 'Search', secret });
    expect(i.hasSecret).toBe(true);
    const renamed = await client.raw('PUT', `/integrations/${i.id}`, { name: 'Search 2', settings: i.settings });
    expect(renamed.status).toBe(200);
    // Otherwise anyone with edit rights could have the secret sent to themselves.
    expect((await client.raw('PUT', `/integrations/${i.id}`, { name: 'Search 2', settings: { baseUrl: 'https://evil.example' } })).status).toBe(400);
    const everything = JSON.stringify([i, renamed.body, await client.get('/integrations'), await client.get('/audit-logs')]);
    expect(everything).not.toContain(secret);
  });

  it('checks custom tools', async () => {
    const { client } = await newOrg();
    const { id: integrationId } = await client.post('/integrations', { kind: 'http_api', name: 'CRM', settings: { baseUrl: 'https://crm.example.com' }, secret: 'abcd1234' });
    const tool = { name: 'get_customer', title: 'Get customer', description: 'x', method: 'GET', path: '/customers/{id}', integrationId, inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } };
    expect((await client.post('/tools', tool)).risk).toBe('sensitive');
    expect((await client.raw('POST', '/tools', { ...tool, name: 'other', path: '/x/{nope}' })).status).toBe(400);
    expect((await client.raw('POST', '/tools', { ...tool, name: 'python' })).status).toBe(409);
    expect((await client.raw('POST', '/tools', { ...tool, name: 'bad', inputSchema: { type: 'string' } })).status).toBe(400);
    expect((await client.raw('DELETE', `/integrations/${integrationId}`)).status).toBe(409);
  });
});

describe('tenant isolation', () => {
  it('hides every resource from another organization', async () => {
    const { client: a } = await newOrg();
    const { client: b, orgId: orgB } = await newOrg();
    const agentA = await a.post('/agents', agent({ memoryMode: 'long_term' }));
    const integration = await a.post('/integrations', { kind: 'http_api', name: 'I', settings: { baseUrl: 'https://x.example' } });
    const tool = await a.post('/tools', { name: 'their_tool', title: 'T', description: 'd', method: 'GET', path: '/', integrationId: integration.id, inputSchema: { type: 'object' } });
    const template = await a.post('/templates', { name: 'T', definition: agent() });
    const memory = await a.post('/memories', { agentId: agentA.id, content: 'private fact' });
    const space = await a.post('/memory-spaces', { name: 'S' });
    const trigger = await a.post('/triggers', { agentId: agentA.id, kind: 'event', eventType: 'x', name: 'T', input: 'go' });
    const workflow = await a.post('/workflows', { name: 'W', graph: { nodes: [{ key: 'one', agentId: agentA.id }], edges: [] } });
    const alert = await a.post('/alerts', { name: 'A', condition: 'tokens', threshold: 1 });
    const budget = await a.ok('PUT', '/budgets', { metric: 'tokens', period: 'day', amount: 1000 });
    const hook = await a.post('/webhook-subscriptions', { url: 'https://x.example', events: ['alert.fired'] });
    const key = await a.post('/api-keys', { name: 'k' });
    const deployment = await a.post(`/agents/${agentA.id}/deployments`, {});

    const attempts: [string, string, Json?][] = [
      ['GET', `/agents/${agentA.id}`], ['PUT', `/agents/${agentA.id}`, agent()], ['DELETE', `/agents/${agentA.id}`], ['GET', `/agents/${agentA.id}/versions`],
      ['GET', `/agents/${agentA.id}/secrets`], ['PUT', `/agents/${agentA.id}/secrets/X`, { value: 'abcd' }], ['POST', `/agents/${agentA.id}/deployments`, {}],
      ['POST', `/agents/${agentA.id}/executions`, { input: 'x' }], ['POST', `/agents/${agentA.id}/memories/search`, { query: 'fact' }],
      ['GET', `/deployments/${deployment.id}`], ['GET', `/deployments/${deployment.id}/logs`], ['POST', `/deployments/${deployment.id}/terminate`], ['POST', `/deployments/${deployment.id}/rollback`],
      ['DELETE', `/integrations/${integration.id}`], ['PUT', `/integrations/${integration.id}`, { name: 'x' }], ['DELETE', `/tools/${tool.id}`], ['DELETE', `/templates/${template.id}`],
      ['DELETE', `/memories/${memory.id}`], ['POST', '/memories', { agentId: agentA.id, content: 'x' }], ['DELETE', `/memory-spaces/${space.id}`], ['PUT', `/memory-spaces/${space.id}/grants/${agentA.id}`, { canWrite: true }],
      ['DELETE', `/triggers/${trigger.id}`], ['POST', `/triggers/${trigger.id}/fire`], ['POST', '/triggers', { agentId: agentA.id, kind: 'webhook', name: 'x', input: 'x' }],
      ['GET', `/workflows/${workflow.id}`], ['POST', `/workflows/${workflow.id}/runs`, { input: 'x' }], ['DELETE', `/workflows/${workflow.id}`],
      ['DELETE', `/alerts/${alert.id}`], ['DELETE', `/budgets/${budget.id}`], ['DELETE', `/webhook-subscriptions/${hook.id}`], ['DELETE', `/api-keys/${key.id}`],
      ['PUT', '/budgets', { agentId: agentA.id, metric: 'tokens', period: 'day', amount: 1 }],
    ];
    for (const [method, path, body] of attempts) expect([method, path, (await b.raw(method, path, body)).status]).toEqual([method, path, 404]);

    for (const list of ['/agents', '/deployments', '/executions', '/integrations', '/templates', '/memories', '/memory-spaces', '/triggers', '/workflows', '/alerts', '/budgets', '/webhook-subscriptions', '/api-keys', '/logs', '/approvals', '/notifications']) {
      expect([list, (await b.get(list)).data]).toEqual([list, []]);
    }
    expect((await b.get('/tools')).data.map((t: Json) => t.name)).not.toContain('their_tool');
    // Borrowing another organization's parts in a new agent does not work either.
    expect((await b.raw('POST', '/agents', agent({}, [{ name: 'their_tool' }]))).status).toBe(400);
    expect((await b.raw('POST', '/agents', agent({ providerId: integration.id }))).status).toBe(400);
    expect((await b.raw('POST', '/workflows', { name: 'W', graph: { nodes: [{ key: 'one', agentId: agentA.id }], edges: [] } })).status).toBe(400);
    // Neither a session nor a key opens an organization it does not belong to.
    expect((await a.raw('GET', '/agents', undefined, { 'x-organization-id': orgB })).status).toBe(404);
    expect((await new Client({ authorization: `Bearer ${key.key}` }).raw('GET', '/agents', undefined, { 'x-organization-id': orgB })).status).toBe(403);
  });

  it('stops revoked and made-up keys', async () => {
    const { client } = await newOrg();
    const k = await client.post('/api-keys', { name: 'k', role: 'viewer' });
    const c = new Client({ authorization: `Bearer ${k.key}` });
    expect((await c.raw('GET', '/agents')).status).toBe(200);
    expect((await c.raw('POST', '/agents', agent())).status).toBe(403);
    await client.ok('DELETE', `/api-keys/${k.id}`);
    expect((await c.raw('GET', '/agents')).status).toBe(401);
    expect((await new Client({ authorization: 'Bearer apk_made_up' }).raw('GET', '/agents')).status).toBe(401);
    expect((await new Client().raw('GET', '/agents')).status).toBe(401);
  });
});
