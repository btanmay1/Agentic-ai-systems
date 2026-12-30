import { config, runtimeToken } from '@ap/config';
import { cancelExecution, emitWebhook, newRedis, publish, redis } from '@ap/core';
import { openCredential, prisma, type LogLevel, type Prisma } from '@ap/database';
import { ACTIVE_DEPLOYMENT, INCOMING_DEPLOYMENT, QUEUES } from '@ap/shared';
import { findBuiltin } from '@ap/tool-registry';
import { Worker } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { DockerDriver } from './drivers/docker.ts';
import type { RuntimeDriver } from './drivers/types.ts';
import { kick } from './executor.ts';
import { log } from './log.ts';

const include = {
  agent: true, runtimes: { where: { stoppedAt: null } },
  version: { include: { config: { include: { provider: { include: { credential: true } } } }, tools: { include: { tool: { include: { integration: { include: { credential: true } } } }, integration: { include: { credential: true } } } } } },
} satisfies Prisma.AgentDeploymentInclude;
type Deployment = Prisma.AgentDeploymentGetPayload<{ include: typeof include }>;
type Runtime = Deployment['runtimes'][number];

const METER_EVERY_MS = 300_000;

export class Provisioner {
  constructor(private readonly driver: RuntimeDriver = new DockerDriver()) {}

  private async note(d: { id: string }, level: LogLevel, message: string): Promise<void> {
    await prisma.deploymentLog.create({ data: { deploymentId: d.id, level, message: message.slice(0, 4_000) } });
  }

  private async setStatus(d: Deployment, from: string[], data: Prisma.AgentDeploymentUpdateManyMutationInput & { status: string }): Promise<boolean> {
    const { count } = await prisma.agentDeployment.updateMany({ where: { id: d.id, status: { in: from as never } }, data: data as never });
    if (count) await publish(d.organizationId, { type: 'deployment', id: d.id, agentId: d.agentId, status: data.status });
    return count > 0;
  }

  /** Moves one deployment towards the state that the database asks for. Safe to repeat. */
  async reconcile(id: string): Promise<void> {
    const key = `${config().QUEUE_PREFIX}:lock:deployment:${id}`;
    const owner = randomUUID();
    if (!(await redis().set(key, owner, 'PX', (config().RUNTIME_BOOT_SECONDS + 60) * 1000, 'NX'))) return;
    try {
      const d = await prisma.agentDeployment.findUnique({ where: { id }, include });
      if (!d) return;
      if ((INCOMING_DEPLOYMENT as readonly string[]).includes(d.status)) await this.bringUp(d);
      else if ((ACTIVE_DEPLOYMENT as readonly string[]).includes(d.status)) await this.maintain(d);
      else await this.tearDown(d);
    } finally {
      if ((await redis().get(key)) === owner) await redis().del(key);
    }
  }

  // ----------------------------------------------------------- deployment

  /** What would stop this version from working, checked before anything starts. */
  private problems(d: Deployment): string[] {
    const { config: cfg, tools } = d.version;
    if (!cfg) return ['The version has no configuration'];
    const out: string[] = [];
    const usable = (name: string, i: { credentialId: string | null; credential: { ciphertext: string } | null } | null) => {
      if (!i) return out.push(`${name} needs an integration. Connect one in Tools & Integrations and choose it in the agent`);
      try {
        openCredential(i.credential);
      } catch {
        out.push(`The credential for ${name} cannot be read. Enter it again`);
      }
      return 0;
    };
    if (cfg.provider) usable(`the model provider ${cfg.provider.name}`, cfg.provider);
    for (const { tool, integration } of tools) {
      if (!tool.organizationId && !findBuiltin(tool.name)) out.push(`${tool.name} is not installed on this server`);
      if (tool.integrationKind) usable(tool.name, integration);
      if (tool.organizationId) usable(tool.name, tool.integration);
      if (tool.name.startsWith('http_') && !cfg.allowedDomains.length) out.push(`${tool.name} has no allowed domains`);
      if (tool.name.startsWith('memory_') && !['long_term', 'vector'].includes(cfg.memoryMode)) out.push(`${tool.name} needs long-term or vector memory`);
    }
    return out;
  }

  private async bringUp(d: Deployment): Promise<void> {
    if (d.status === 'validating') {
      const problems = this.problems(d);
      for (const p of problems) await this.note(d, 'error', p);
      if (problems.length) return this.fail(d, problems.join('. '));
      await this.note(d, 'info', `Configuration is valid: model ${d.version.config!.model}, ${d.version.tools.length} tool(s)`);
      if (!(await this.setStatus(d, ['validating'], { status: 'deploying' }))) return;
    }
    // One replica proves that the version starts, even when it later scales to zero.
    const wanted = Math.max(1, d.minReplicas);
    let healthy = 0;
    for (const r of d.runtimes) if (r.status === 'healthy') healthy++;
    const fresh = await Promise.all(Array.from({ length: Math.max(0, wanted - healthy) }, () => this.provision(d)));
    if (fresh.some((ok) => !ok)) return this.fail(d, 'A container did not become healthy. See the deployment logs');

    const replaced = await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT status::text FROM agent_deployments WHERE id = ${d.id}::uuid FOR UPDATE`;
      if (locked?.status !== 'deploying') return null; // stopped by a user meanwhile
      const old = await tx.agentDeployment.findFirst({ where: { agentId: d.agentId, status: { in: [...ACTIVE_DEPLOYMENT] } } });
      if (old) {
        await tx.agentDeployment.update({ where: { id: old.id }, data: { status: 'stopped', statusReason: 'Replaced by a newer deployment', supersededById: d.id } });
        await tx.agentExecution.updateMany({ where: { deploymentId: old.id, status: { in: ['queued', 'waiting_approval'] } }, data: { deploymentId: d.id } });
      }
      const now = new Date();
      await tx.agentDeployment.update({ where: { id: d.id }, data: { status: 'running', statusReason: null, supersededById: null, deployedAt: now, lastHealthAt: now } });
      return { oldId: old?.id ?? null };
    });
    if (!replaced) return;
    await this.note(d, 'info', `Version ${d.version.version} is in service`);
    await publish(d.organizationId, { type: 'deployment', id: d.id, agentId: d.agentId, status: 'running' });
    await emitWebhook(d.organizationId, 'deployment.running', { deploymentId: d.id, agentId: d.agentId, version: d.version.version });
    await kick(d.id);
    if (replaced.oldId) await this.reconcile(replaced.oldId);
  }

  private async fail(d: Deployment, reason: string): Promise<void> {
    if (!(await this.setStatus(d, [...INCOMING_DEPLOYMENT, ...ACTIVE_DEPLOYMENT], { status: 'failed', statusReason: reason.slice(0, 1_000) }))) return;
    await this.note(d, 'error', 'Deployment failed');
    await prisma.notification.create({ data: { organizationId: d.organizationId, severity: 'error', title: `Deployment of ${d.agent.name} failed`, body: reason.slice(0, 1_000), link: `/deployments/${d.id}` } });
    await emitWebhook(d.organizationId, 'deployment.failed', { deploymentId: d.id, agentId: d.agentId, reason });
    for (const r of await prisma.agentRuntime.findMany({ where: { deploymentId: d.id, stoppedAt: null } })) await this.remove(d, r);
  }

  /** Starts one replica and waits until it is healthy. */
  private async provision(d: Deployment): Promise<boolean> {
    const cfg = d.version.config!;
    const r = await prisma.agentRuntime.create({ data: { deploymentId: d.id, driver: this.driver.name } });
    try {
      const externalId = await this.driver.provision({ runtimeId: r.id, deploymentId: d.id, token: runtimeToken(r.id), cpuLimit: cfg.cpuLimit, memoryLimitMb: cfg.memoryLimitMb, concurrency: d.concurrency });
      await prisma.agentRuntime.update({ where: { id: r.id }, data: { externalId } });
      await this.note(d, 'info', `Started container ${externalId.slice(0, 12)} with ${cfg.cpuLimit} CPU and ${cfg.memoryLimitMb} MB`);
      const end = Date.now() + config().RUNTIME_BOOT_SECONDS * 1000;
      while (Date.now() < end) {
        const s = await this.driver.inspect(externalId);
        if (s.state === 'healthy' && s.address) {
          const now = new Date();
          await prisma.agentRuntime.update({ where: { id: r.id }, data: { status: 'healthy', address: s.address, lastHealthAt: now, idleSince: now, memoryMb: s.memoryMb, cpuSeconds: s.cpuSeconds } });
          await this.note(d, 'info', `Container ${externalId.slice(0, 12)} is healthy`);
          await publish(d.organizationId, { type: 'runtime', id: r.id, agentId: d.agentId, status: 'healthy' });
          return true;
        }
        if (s.state === 'gone' || s.state === 'unhealthy') throw new Error(`The container stopped while starting. Its last output: ${s.detail || 'none'}`);
        await sleep(300);
      }
      throw new Error(`The container was not healthy after ${config().RUNTIME_BOOT_SECONDS} seconds`);
    } catch (err) {
      await this.note(d, 'error', err instanceof Error ? err.message : 'The container could not be started');
      await this.remove(d, await prisma.agentRuntime.update({ where: { id: r.id }, data: { failures: 1 } }));
      return false;
    }
  }

  private async remove(d: { id: string; agentId: string; organizationId: string }, r: Runtime): Promise<void> {
    await this.meter(d, r, true);
    if (r.externalId) await this.driver.remove(r.externalId);
    await prisma.agentRuntime.update({ where: { id: r.id }, data: { status: 'stopped', stoppedAt: new Date(), address: null } });
    await publish(d.organizationId, { type: 'runtime', id: r.id, agentId: d.agentId, status: 'stopped' });
  }

  /** Records container time, CPU and memory as usage, every few minutes and at the end. */
  private async meter(d: { agentId: string; organizationId: string }, r: Runtime, force = false): Promise<void> {
    const now = new Date();
    const ms = now.getTime() - r.meteredAt.getTime();
    if (!force && ms < METER_EVERY_MS) return;
    await prisma.agentRuntime.update({ where: { id: r.id }, data: { meteredAt: now, meteredCpu: r.cpuSeconds } });
    await prisma.usageRecord.create({ data: { organizationId: d.organizationId, agentId: d.agentId, kind: 'runtime', durationMs: Math.min(ms, 2_000_000_000), cpuSeconds: Math.max(0, r.cpuSeconds - r.meteredCpu), memoryMbSeconds: (r.memoryMb * ms) / 1000 } });
  }

  // ---------------------------------------------------------- maintenance

  /** Checks health, replaces failed replicas, and follows the workload. */
  private async maintain(d: Deployment): Promise<void> {
    const alive: Runtime[] = [];
    for (const r of d.runtimes) {
      const s = r.externalId ? await this.driver.inspect(r.externalId) : null;
      if (s?.state === 'healthy' && s.address) {
        const now = new Date();
        const seconds = r.lastHealthAt ? (now.getTime() - r.lastHealthAt.getTime()) / 1000 : 0;
        const cpuPercent = seconds > 1 ? Math.max(0, ((s.cpuSeconds - r.cpuSeconds) / seconds) * 100) : r.cpuPercent;
        const updated = await prisma.agentRuntime.update({ where: { id: r.id }, data: { status: 'healthy', address: s.address, lastHealthAt: now, cpuSeconds: s.cpuSeconds, memoryMb: s.memoryMb, cpuPercent } });
        await this.meter(d, updated);
        alive.push(updated);
      } else if (s?.state === 'starting' && Date.now() - r.createdAt.getTime() < config().RUNTIME_BOOT_SECONDS * 1000) {
        alive.push(r);
      } else {
        await this.note(d, 'error', `Container ${r.externalId?.slice(0, 12) ?? r.id} is ${s?.state === 'unhealthy' ? 'unhealthy' : 'gone'} and will be replaced. ${s?.detail ?? ''}`.trim());
        await this.remove(d, await prisma.agentRuntime.update({ where: { id: r.id }, data: { failures: 1 } }));
      }
    }
    if (alive.length) await prisma.agentDeployment.update({ where: { id: d.id }, data: { lastHealthAt: new Date() } });

    const recent = await prisma.agentRuntime.findMany({ where: { deploymentId: d.id }, orderBy: { createdAt: 'desc' }, take: 3 });
    if (!alive.length && recent.length === 3 && recent.every((r) => r.failures > 0 && !r.lastHealthAt)) return this.fail(d, 'Three containers in a row did not start');

    const busy = new Map((await prisma.agentExecution.groupBy({ by: ['runtimeId'], where: { deploymentId: d.id, status: 'running' }, _count: true })).map((b) => [b.runtimeId, b._count]));
    const queued = d.status === 'running' ? await prisma.agentExecution.count({ where: { deploymentId: d.id, status: 'queued', availableAt: { lte: new Date() } } }) : 0;
    const running = [...busy.values()].reduce((a, b) => a + b, 0);
    const current = alive.filter((r) => !d.replaceBefore || r.createdAt >= d.replaceBefore);
    const wanted = Math.min(d.maxReplicas, Math.max(d.minReplicas, Math.ceil((running + queued) / d.concurrency)));

    if (current.length < wanted) {
      await this.note(d, 'info', `Scaling from ${current.length} to ${wanted} container(s) for ${running} running and ${queued} queued execution(s)`);
      await Promise.all(Array.from({ length: wanted - current.length }, () => this.provision(d)));
      await kick(d.id);
    }
    const idleMs = (r: Runtime) => (busy.get(r.id) || !r.idleSince ? 0 : Date.now() - r.idleSince.getTime());
    const outdated = alive.filter((r) => !current.includes(r));
    for (const r of outdated) {
      const overdue = Date.now() - d.replaceBefore!.getTime() > 60_000;
      if (!busy.get(r.id) || overdue) {
        await this.remove(d, r);
        await this.note(d, 'info', `Removed container ${r.externalId?.slice(0, 12)} after a restart`);
      }
    }
    let extra = current.length - Math.max(wanted, d.minReplicas);
    for (const r of [...current].sort((a, b) => idleMs(b) - idleMs(a))) {
      if (extra <= 0 || idleMs(r) < config().IDLE_STOP_SECONDS * 1000) break;
      // Taken out of service first, so that no execution is placed on it meanwhile.
      const { count } = await prisma.agentRuntime.updateMany({ where: { id: r.id, idleSince: r.idleSince }, data: { status: 'stopped' } });
      if (!count) continue;
      await this.remove(d, r);
      await this.note(d, 'info', `Removed idle container ${r.externalId?.slice(0, 12)}`);
      extra--;
    }
  }

  private async tearDown(d: Deployment): Promise<void> {
    if (d.status === 'terminated') {
      for (const e of await prisma.agentExecution.findMany({ where: { deploymentId: d.id, finishedAt: null } })) await cancelExecution(e);
    }
    for (const r of d.runtimes) {
      // A replaced deployment lets its running executions finish.
      if (d.supersededById && (await prisma.agentExecution.count({ where: { runtimeId: r.id, status: 'running' } }))) continue;
      await this.remove(d, r);
      await this.note(d, 'info', `Removed container ${r.externalId?.slice(0, 12) ?? r.id}`);
    }
  }

  /** Visits every deployment that is in service or still has containers, and removes strays. */
  async sweep(): Promise<void> {
    const ids = await prisma.agentDeployment.findMany({ where: { OR: [{ status: { in: [...ACTIVE_DEPLOYMENT, ...INCOMING_DEPLOYMENT] } }, { runtimes: { some: { stoppedAt: null } } }] }, select: { id: true } });
    for (let i = 0; i < ids.length; i += 20) {
      await Promise.all(ids.slice(i, i + 20).map(({ id }) => this.reconcile(id).catch((err: unknown) => log.error({ err, deploymentId: id }, 'reconcile failed'))));
    }
    const listed = await this.driver.list();
    const live = new Set((await prisma.agentRuntime.findMany({ where: { id: { in: listed.map((l) => l.runtimeId) }, stoppedAt: null }, select: { id: true } })).map((r) => r.id));
    for (const c of listed) if (!live.has(c.runtimeId)) await this.driver.remove(c.externalId);
  }
}

export function startProvisioner(): { stop(): Promise<void> } {
  const p = new Provisioner();
  const worker = new Worker<{ id: string }>(QUEUES.deployments, async (job) => p.reconcile(job.data.id), { connection: newRedis(), prefix: config().QUEUE_PREFIX, concurrency: 10, lockDuration: 180_000 });
  worker.on('error', (err) => log.warn({ err: err.message }, 'deployment queue'));
  worker.on('failed', (job, err) => log.error({ err, deploymentId: job?.data.id }, 'deployment job failed'));
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      await p.sweep().catch((err: unknown) => log.error({ err }, 'sweep failed'));
      for (let i = 0; i < 10 && !stopped; i++) await sleep(500);
    }
  })();
  return { async stop() { stopped = true; await worker.close(); await loop; } };
}
