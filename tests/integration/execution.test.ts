import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { agent, deploy, deployed, eventTypes, execute, finished, newOrg, status, until, type Client, type Json } from './client.ts';

let c: Client;
beforeAll(async () => { c = (await newOrg()).client; });

const containers = (deploymentId: string): string[] =>
  execFileSync('docker', ['ps', '-q', '--no-trunc', '--filter', `label=agent-platform.deployment=${deploymentId}`]).toString().trim().split('\n').filter(Boolean);
const toolCalls = async (id: string): Promise<Json[]> => (await c.get(`/executions/${id}/tool-calls`)).data;

describe('running agents in containers', () => {
  it('works through several steps, keeps files and records everything', async () => {
    const { agentId, deployment } = await deployed(c, {}, [{ name: 'python', requireApproval: false }, { name: 'file_write' }, { name: 'json_query' }]);
    expect(deployment.runtimes[0]).toMatchObject({ status: 'healthy', driver: 'docker' });
    const e = await finished(c, agentId, [
      'call: file_write {"path": "data.json", "content": "{\\"n\\": [1, 2, 3]}"}',
      'call: python {"code": "import json; print(sum(json.load(open(\'data.json\'))[\'n\']))"}',
      'call: json_query {"json": "{\\"a\\": {\\"b\\": 7}}", "path": "a.b"}',
      'say: The sum is 6',
    ].join('\n'));
    expect(e).toMatchObject({ output: '[Mock model] The sum is 6', steps: 4, toolCallCount: 3, attempt: 1, estimatedCostUsd: 0 });
    expect(e.inputTokens).toBeGreaterThan(0);
    expect((await toolCalls(e.id)).map((t) => [t.toolName, t.status, t.output])).toEqual([
      ['file_write', 'succeeded', 'Wrote 16 bytes to data.json'], ['python', 'succeeded', '6\n'], ['json_query', 'succeeded', '7'],
    ]);
    const types = await eventTypes(c, e.id);
    expect(types.slice(0, 5)).toEqual(['task.received', 'agent.initialized', 'model.request', 'model.response', 'tool.call']);
    expect(types.at(-1)).toBe('execution.succeeded');
    const [file] = (await c.get(`/executions/${e.id}/artifacts`)).data;
    expect(await c.get(`/executions/${e.id}/artifacts/${file.id}`)).toBe('{"n": [1, 2, 3]}');
    expect((await c.get(`/logs?executionId=${e.id}`)).data.length).toBeGreaterThanOrEqual(2);
  });

  it('isolates containers from the internet, the host and root', async () => {
    const { agentId, deployment } = await deployed(c, {}, [{ name: 'python', requireApproval: false }]);
    const probe = `
import os, socket, urllib.request
def attempt(name, fn):
    try: print(name, 'OPEN', fn())
    except Exception as e: print(name, 'blocked')
attempt('internet', lambda: socket.create_connection(('1.1.1.1', 443), 3))
attempt('dns', lambda: socket.gethostbyname('example.com'))
attempt('metadata', lambda: socket.create_connection(('169.254.169.254', 80), 3))
attempt('root-fs', lambda: open('/app/x', 'w'))
attempt('chroot', lambda: os.chroot('/tmp'))
attempt('setuid', lambda: os.setuid(0))
print('uid', os.getuid())
print('env', sorted(k for k in os.environ))`;
    const e = await finished(c, agentId, `call: python ${JSON.stringify({ code: probe })}\nsay: ok`);
    const out = (await toolCalls(e.id))[0].output as string;
    expect(out).not.toContain('OPEN');
    expect(out).toContain('uid 10001');
    expect(out).not.toMatch(/TOKEN|KEY|DATABASE/);
    const [info] = JSON.parse(execFileSync('docker', ['inspect', containers(deployment.id)[0]!]).toString());
    expect(info.HostConfig).toMatchObject({ ReadonlyRootfs: true, CapDrop: ['ALL'], Memory: 256 * 1024 * 1024, NanoCpus: 5e8, Privileged: false });
  });

  it('refuses tools the agent does not have and input that does not fit', async () => {
    const { agentId } = await deployed(c, {}, [{ name: 'json_query' }]);
    const e = await finished(c, agentId, 'call: python {"code": "print(1)"}\ncall: json_query {"wrong": 1}\nsay: done');
    expect((await toolCalls(e.id)).map((t) => [t.status, t.output])).toEqual([['failed', 'This agent has no tool named python'], ['failed', expect.stringContaining('required')]]);
  });
});

describe('approvals', () => {
  it('waits for a person, then continues from the saved state', async () => {
    const { agentId } = await deployed(c, {}, [{ name: 'python' }, { name: 'file_write' }]);
    const { id } = await execute(c, agentId, 'call: file_write {"path": "a.txt", "content": "before"}\ncall: python {"code": "print(open(\'a.txt\').read())"}\nsay: done');
    await status(c, id, 'waiting_approval');
    const [pending] = (await c.get('/approvals')).data.filter((a: Json) => a.executionId === id);
    expect(pending).toMatchObject({ toolName: 'python', status: 'pending_approval' });
    await c.post(`/executions/${id}/tool-calls/${pending.callId}/decision`, { approve: true });
    const e = await status(c, id, 'succeeded');
    // The first step was not repeated.
    expect(e).toMatchObject({ steps: 3, attempt: 1 });
    expect((await toolCalls(id)).map((t) => t.output)).toEqual(['Wrote 6 bytes to a.txt', 'before\n']);
    expect((await c.raw('POST', `/executions/${id}/tool-calls/${pending.callId}/decision`, { approve: true })).status).toBe(409);
  });

  it('tells the agent when a person refuses', async () => {
    const { agentId } = await deployed(c, { requireApproval: true }, [{ name: 'json_query' }]);
    const { id } = await execute(c, agentId, 'call: json_query {"json": "1"}');
    await status(c, id, 'waiting_approval');
    await c.post(`/executions/${id}/tool-calls/call_1/decision`, { approve: false, note: 'Not today' });
    const e = await status(c, id, 'succeeded');
    expect(e.output).toContain('A person refused this call. Their note: Not today');
    expect((await toolCalls(id))[0]).toMatchObject({ status: 'denied', decidedBy: 'Test User' });
  });
});

describe('limits, retries and stopping', () => {
  it('stops at the step, time and token limits', async () => {
    const loop = 'loop:\ncall: json_query {"json": "1"}';
    const tools = [{ name: 'json_query' }];
    const [steps, time, tokens] = await Promise.all([deployed(c, { maxSteps: 3 }, tools), deployed(c, { timeoutSeconds: 10, maxSteps: 200 }, tools), deployed(c, { maxTokens: 300, maxSteps: 200 }, tools)]);
    const [a, b, d] = await Promise.all([finished(c, steps.agentId, loop, 'failed'), finished(c, time.agentId, 'wait: 60', 'timed_out'), finished(c, tokens.agentId, loop, 'failed')]);
    expect(a).toMatchObject({ errorCode: 'max_steps', steps: 3 });
    expect(b.errorCode).toBe('timeout');
    expect(d.errorCode).toBe('max_tokens');
  });

  it('retries what may work later, and nothing else', async () => {
    const { agentId } = await deployed(c, { maxRetries: 2, retryBackoffSeconds: 1 });
    const e = await finished(c, agentId, `fail-once:\nsay: recovered ${Math.random()}`);
    expect(e).toMatchObject({ attempt: 2, status: 'succeeded' });
    expect(await eventTypes(c, e.id)).toContain('execution.retry');
    expect(await finished(c, agentId, 'fail:', 'failed')).toMatchObject({ attempt: 1, errorCode: 'model_error' });
  });

  it('cancels at once', async () => {
    const { agentId } = await deployed(c);
    const { id } = await execute(c, agentId, 'wait: 60');
    await status(c, id, 'running');
    expect((await c.post(`/executions/${id}/cancel`)).status).toBe('cancelled');
    expect((await c.raw('POST', `/executions/${id}/cancel`)).status).toBe(409);
    // The place on the replica is free again.
    await Promise.all([finished(c, agentId, 'say: a'), finished(c, agentId, 'say: b')]);
  });

  it('stops at a failed tool when told to, and at a stop phrase', async () => {
    const [a, b] = await Promise.all([deployed(c, { onToolError: 'stop' }, [{ name: 'json_query' }]), deployed(c, { stopPhrases: ['Calling json_query'] }, [{ name: 'json_query' }])]);
    expect(await finished(c, a.agentId, 'call: json_query {"json": "{"}', 'failed')).toMatchObject({ errorCode: 'tool_failed' });
    expect(await finished(c, b.agentId, 'call: json_query {"json": "1"}')).toMatchObject({ steps: 1, toolCallCount: 0 });
  });

  it('runs once per idempotency key', async () => {
    const { agentId } = await deployed(c);
    const send = () => c.raw('POST', `/agents/${agentId}/executions`, { input: 'say: once' }, { 'idempotency-key': 'order-1' });
    const all = await Promise.all([send(), send(), send(), send()]);
    expect(new Set(all.map((r) => r.body.id)).size).toBe(1);
    expect(all.filter((r) => r.status === 201)).toHaveLength(1);
  });
});

describe('deployments', () => {
  it('pauses at a step boundary and resumes', async () => {
    const { agentId, deployment } = await deployed(c, {}, [{ name: 'json_query' }]);
    const { id } = await execute(c, agentId, 'wait: 1\ncall: json_query {"json": "1"}\ncall: json_query {"json": "2"}\ncall: json_query {"json": "3"}\nsay: done');
    await until('the first step', async () => (await c.get(`/executions/${id}`)).steps >= 1);
    await c.post(`/deployments/${deployment.id}/pause`);
    await status(c, id, 'queued');
    expect((await c.raw('POST', `/agents/${agentId}/executions`, { input: 'x' })).body.error.code).toBe('paused');
    await sleep(6_000); // longer than a recovery round
    expect((await c.get(`/executions/${id}`)).status).toBe('queued');
    await c.post(`/deployments/${deployment.id}/resume`);
    expect(await status(c, id, 'succeeded')).toMatchObject({ steps: 4, attempt: 1 });
  });

  it('replaces a version without downtime, and rolls back', async () => {
    const a = await c.post('/agents', agent({ maxSteps: 3 }));
    const first = await deploy(c, a.id);
    const { id: slow } = await execute(c, a.id, 'wait: 6\nsay: finished on the old version');
    await status(c, slow, 'running');
    const { definition } = await c.get(`/agents/${a.id}`);
    await c.ok('PUT', `/agents/${a.id}`, { ...definition, config: { ...definition.config, maxSteps: 7 } });
    const second = await deploy(c, a.id);
    expect((await c.get(`/deployments/${first.id}`)).status).toBe('stopped');
    expect(await status(c, slow, 'succeeded')).toMatchObject({ version: { version: 1 }, attempt: 1 });
    expect((await finished(c, a.id, 'say: new')).version.version).toBe(2);
    await until('the old container to go', async () => containers(first.id).length === 0);
    const back = await c.post(`/deployments/${second.id}/rollback`);
    await until('the rollback', async () => (await c.get(`/deployments/${back.id}`)).status === 'running');
    expect((await finished(c, a.id, 'say: old')).version.version).toBe(1);
  });

  it('keeps the current version in service when a new one is not valid', async () => {
    const a = await c.post('/agents', agent());
    const good = await deploy(c, a.id);
    await c.ok('PUT', `/agents/${a.id}`, { ...agent({}, [{ name: 'send_email' }, { name: 'http_get' }]), name: a.name });
    const bad = await c.post(`/agents/${a.id}/deployments`, {});
    const failed = await until('the failure', async () => { const d = await c.get(`/deployments/${bad.id}`); return d.status === 'failed' && d; });
    expect(failed.statusReason).toContain('http_get has no allowed domains');
    expect(failed.statusReason).toContain('send_email needs an integration');
    expect((await c.get(`/deployments/${good.id}`)).status).toBe('running');
    await finished(c, a.id, 'say: still here');
  });

  it('replaces a container that dies and finishes the work it was doing', async () => {
    const { agentId, deployment } = await deployed(c, { retryBackoffSeconds: 1 }, [{ name: 'file_write' }, { name: 'file_read' }]);
    const { id } = await execute(c, agentId, 'wait: 1.5\ncall: file_write {"path": "kept.txt", "content": "kept"}\ncall: file_read {"path": "kept.txt"}\nsay: survived');
    await until('the file', async () => (await toolCalls(id))[0]?.status === 'succeeded');
    execFileSync('docker', ['kill', containers(deployment.id)[0]!], { stdio: 'pipe' });
    const e = await status(c, id, 'succeeded', 50);
    expect(e.attempt).toBeGreaterThan(1);
    const calls = await toolCalls(id);
    expect(calls.map((t) => [t.toolName, t.attempts])).toEqual([['file_write', 1], ['file_read', expect.any(Number)]]);
    expect(calls[1].output).toBe('kept');
  });

  it('scales with the workload and down to zero', async () => {
    const { agentId, deployment } = await deployed(c, {}, [], { minReplicas: 0, maxReplicas: 3, concurrency: 1 });
    const runs = await Promise.all([1, 2, 3, 4].map((n) => execute(c, agentId, `wait: 8\nsay: ${n}`)));
    await until('three containers', async () => containers(deployment.id).length === 3);
    await Promise.all(runs.map((r) => status(c, r.id, 'succeeded', 50)));
    await until('no containers', async () => containers(deployment.id).length === 0);
    await finished(c, agentId, 'say: awake again');
  });

  it('restarts, stops, starts and terminates', async () => {
    const { agentId, deployment } = await deployed(c);
    const [before] = containers(deployment.id);
    await c.post(`/deployments/${deployment.id}/restart`);
    await until('a new container', async () => { const now = containers(deployment.id); return now.length === 1 && now[0] !== before; });
    await finished(c, agentId, 'say: hi');
    await c.post(`/deployments/${deployment.id}/stop`);
    await until('removal', async () => containers(deployment.id).length === 0);
    expect((await c.raw('POST', `/agents/${agentId}/executions`, { input: 'x' })).body.error.code).toBe('not_deployed');
    await c.post(`/deployments/${deployment.id}/start`);
    await until('the start', async () => (await c.get(`/deployments/${deployment.id}`)).status === 'running');
    const { id } = await execute(c, agentId, 'wait: 60');
    await status(c, id, 'running');
    await c.post(`/deployments/${deployment.id}/terminate`);
    await status(c, id, 'cancelled');
    await until('removal', async () => containers(deployment.id).length === 0);
    expect((await c.raw('POST', `/deployments/${deployment.id}/start`)).status).toBe(409);
  });
});
