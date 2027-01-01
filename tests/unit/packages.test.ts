import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

process.env.DATABASE_URL ??= 'postgresql://x:x@localhost/x';
process.env.REDIS_URL ??= 'redis://localhost';
process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.TOKEN_SECRET = 'unit-test-secret-unit-test-secret-unit';
process.env.PUBLIC_URL ??= 'http://localhost';
const { decrypt, encrypt, hashPassword, isPublicAddress, resolvePublic, signExecutionToken, verifyExecutionToken, verifyPassword } = await import('../../packages/config/src/index.ts');
const { agentConfigSchema, can, canAssign, graphProblem, nextRun, readyNodes, redact, redactText, renderTemplate } = await import('../../packages/shared/src/index.ts');
const { domainAllowed, inputProblem, schemaProblem } = await import('../../packages/tool-registry/src/index.ts');
const { localEmbedding } = await import('../../packages/providers/src/index.ts');

describe('crypto', () => {
  it('encrypts with a new nonce each time and notices changes', () => {
    const a = encrypt('secret');
    expect(encrypt('secret')).not.toBe(a);
    expect(decrypt(a)).toBe('secret');
    const bad = Buffer.from(a, 'base64');
    bad[bad.length - 1]! ^= 1;
    expect(() => decrypt(bad.toString('base64'))).toThrow('could not be decrypted');
  });
  it('hashes passwords with a salt', async () => {
    const h = await hashPassword('pw');
    expect(h).not.toBe(await hashPassword('pw'));
    expect([await verifyPassword('pw', h), await verifyPassword('no', h), await verifyPassword('pw', '')]).toEqual([true, false, false]);
  });
  it('accepts only its own unexpired execution tokens', () => {
    const t = signExecutionToken('e1', 3, 60);
    expect(verifyExecutionToken(t)).toMatchObject({ executionId: 'e1', epoch: 3 });
    const [, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ executionId: 'e2', epoch: 3, exp: Date.now() + 1e6 })).toString('base64url');
    expect(verifyExecutionToken(`${forged}.${sig}`)).toBeNull();
    expect(verifyExecutionToken(signExecutionToken('e1', 3, -1))).toBeNull();
    for (const junk of ['', '.', 'a.b.c']) expect(verifyExecutionToken(junk)).toBeNull();
  });
});

describe('network guard', () => {
  it.each(['10.0.0.1', '127.0.0.1', '169.254.169.254', '172.16.5.5', '192.168.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', 'x'])('blocks %s', (ip) => expect(isPublicAddress(ip)).toBe(false));
  it.each(['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111'])('allows %s', (ip) => expect(isPublicAddress(ip)).toBe(true));
  it('blocks names that resolve to this machine', async () => { await expect(resolvePublic('localhost')).rejects.toThrow('private address'); });
  it('matches domains and their subdomains only', () => {
    const allowed = ['example.com'];
    expect(['example.com', 'api.example.com', 'badexample.com', 'example.com.evil.net'].map((h) => domainAllowed(h, allowed))).toEqual([true, true, false, false]);
  });
});

describe('redaction', () => {
  it('removes known secrets, secret fields and secret-looking text', () => {
    expect(redactText('the pin is 9876-abc', ['9876-abc'])).toBe('the pin is [redacted]');
    expect(redact({ password: 'x', apiKey: 'y', nested: [{ authorization: 'z' }], tokens: 5, note: 'Bearer abcdefghijklmnop' })).toEqual({ password: '[redacted]', apiKey: '[redacted]', nested: [{ authorization: '[redacted]' }], tokens: 5, note: '[redacted]' });
    expect(redactText('ordinary text about a password policy')).toBe('ordinary text about a password policy');
  });
});

describe('roles', () => {
  it('ranks permissions', () => {
    expect([can('viewer', 'read'), can('viewer', 'agents:write'), can('developer', 'integrations:write'), can('admin', 'organization:delete'), can('owner', 'organization:delete')]).toEqual([true, false, false, false, true]);
    expect([canAssign('admin', 'owner'), canAssign('admin', 'admin'), canAssign('developer', 'viewer')]).toEqual([false, true, false]);
  });
});

describe('workflow graphs', () => {
  const n = (key: string, inputTemplate = '{{input}}') => ({ key, inputTemplate });
  it('finds loops, unknown steps and outputs that are not ready', () => {
    expect(graphProblem({ nodes: [n('a'), n('b')], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] })).toContain('loop');
    expect(graphProblem({ nodes: [n('a')], edges: [{ from: 'a', to: 'z' }] })).toContain('Unknown');
    expect(graphProblem({ nodes: [n('a'), n('b', '{{nodes.a.output}}')], edges: [] })).toContain('does not run before');
    expect(graphProblem({ nodes: [n('a'), n('a')], edges: [] })).toContain('unique');
  });
  it('starts a joining step only when all its inputs are there', () => {
    const g = { nodes: [n('a'), n('b'), n('c')], edges: [{ from: 'a', to: 'c' }, { from: 'b', to: 'c' }] };
    expect(readyNodes(g, new Set(), new Set())).toEqual(['a', 'b']);
    expect(readyNodes(g, new Set(['a', 'b']), new Set(['a']))).toEqual([]);
    expect(readyNodes(g, new Set(['a', 'b']), new Set(['a', 'b']))).toEqual(['c']);
  });
  it('does not expand templates inside outputs', () => expect(renderTemplate('{{input}} {{nodes.a.output}}', 'x', { a: '{{input}}' })).toBe('x {{input}}'));
});

describe('schedules, schemas and embeddings', () => {
  it('computes the next run in a time zone, also over a clock change', () => {
    expect(nextRun('0 9 * * *', 'America/New_York', new Date('2026-03-07T15:00:00Z')).toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(() => nextRun('* * * * * *', 'UTC')).toThrow('five fields');
  });
  it('checks tool input', () => {
    const s = { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false };
    expect(inputProblem(s, { n: 1 })).toBeNull();
    expect(inputProblem(s, { n: 'x' })).toBeTruthy();
    expect(inputProblem(s, { n: 1, extra: true })).toBeTruthy();
    expect(schemaProblem({ type: 'nonsense' })).toBeTruthy();
  });
  it('gives new agents safe limits', () => expect(agentConfigSchema.parse({ instructions: 'x' })).toMatchObject({ allowedDomains: [], maxCostUsd: 1, maxSteps: 20, timeoutSeconds: 600 }));
  it('places similar text closer together', () => {
    const cos = (a: string, b: string) => localEmbedding(a).reduce((t, x, i) => t + x * localEmbedding(b)[i]!, 0);
    expect(cos('customer invoices in euros', 'an invoice for the customer')).toBeGreaterThan(cos('customer invoices in euros', 'penguins swim fast'));
  });
});
