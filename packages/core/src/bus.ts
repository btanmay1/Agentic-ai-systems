import { config } from '@ap/config';
import { QUEUES, type LiveMessage } from '@ap/shared';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';

/** BullMQ workers block on Redis, so their connections must not give up on a command. */
export const newRedis = (): Redis => new Redis(config().REDIS_URL, { maxRetriesPerRequest: null });

let shared: Redis | undefined;
export const redis = (): Redis => (shared ??= newRedis());

const queues = new Map<string, Queue>();
export function queue(name: keyof typeof QUEUES): Queue {
  let q = queues.get(name);
  if (!q) queues.set(name, (q = new Queue(QUEUES[name], { connection: redis(), prefix: config().QUEUE_PREFIX })));
  return q;
}

/**
 * Signals that an execution can run. The database already says so, and the
 * reconciler repeats lost signals, so a Redis failure here is not an error.
 * The epoch in the job ID keeps repeats from piling up.
 */
export async function enqueueExecution(id: string, epoch: number, delayMs = 0): Promise<void> {
  await quietly(() => queue('executions').add('run', { id }, { jobId: `${id}-${epoch}`, delay: delayMs, removeOnComplete: true, removeOnFail: true }));
}

export async function enqueueDeployment(id: string): Promise<void> {
  await quietly(() => queue('deployments').add('reconcile', { id }, { removeOnComplete: true, removeOnFail: true }));
}

export async function enqueueWebhook(id: string): Promise<void> {
  await quietly(() =>
    queue('webhooks').add('deliver', { id }, { jobId: id, attempts: 6, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: true }),
  );
}

export const liveChannel = (organizationId: string): string => `${config().QUEUE_PREFIX}:live:${organizationId}`;

/** Tells open dashboards that something changed. */
export async function publish(organizationId: string, message: LiveMessage): Promise<void> {
  await quietly(() => redis().publish(liveChannel(organizationId), JSON.stringify(message)));
}

async function quietly(fn: () => Promise<unknown>): Promise<void> {
  if (shared && shared.status !== 'ready' && shared.status !== 'connecting' && shared.status !== 'wait' && shared.status !== 'connect') return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([fn(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Redis is slow')), 3_000); })]);
  } catch (err) {
    console.warn(JSON.stringify({ level: 40, msg: 'Redis signal lost; the reconciler will repeat it', err: String(err) }));
  } finally {
    clearTimeout(timer);
  }
}

export async function closeBus(): Promise<void> {
  await Promise.all([...queues.values()].map((q) => q.close()));
  queues.clear();
  shared?.disconnect();
  shared = undefined;
}
