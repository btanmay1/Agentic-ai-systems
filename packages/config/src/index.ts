import { z } from 'zod';

export * from './crypto.ts';
export * from './network.ts';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');
const list = z.string().transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  /** Prefix for queue names and channels, so that two installations can share one Redis. */
  QUEUE_PREFIX: z.string().default('ap'),
  /** 32 random bytes in base64. Encrypts credentials at rest. */
  ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes in base64'),
  /** The old key during a rotation. Values it encrypted stay readable. */
  ENCRYPTION_KEY_PREVIOUS: z.string().optional(),
  /** Signs execution tokens and derives runtime tokens. */
  TOKEN_SECRET: z.string().min(32),

  API_PORT: z.coerce.number().default(4000),
  API_HOST: z.string().default('127.0.0.1'),
  PUBLIC_URL: z.string().default('http://localhost:5173'),
  COOKIE_SECURE: bool.default(false),
  /** Set when a trusted reverse proxy sits in front, so rate limits see real client addresses. */
  TRUST_PROXY: bool.default(false),
  /** open: anyone can register. invite: only the first user, then invited people. */
  SIGNUP_MODE: z.enum(['open', 'invite']).default('open'),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().default(600),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().default(10),

  WORKER_ROLES: list.default(['executor', 'gateway', 'provisioner']),
  WORKER_PORT: z.coerce.number().default(4100),
  WORKER_HOST: z.string().default('127.0.0.1'),
  EXECUTOR_CONCURRENCY: z.coerce.number().default(20),
  LEASE_SECONDS: z.coerce.number().default(30),

  /** The gateway's address as an agent container sees it. By default, this host's address on the agent network. */
  GATEWAY_URL: z.string().optional(),
  DOCKER_SOCKET: z.string().default('/var/run/docker.sock'),
  RUNTIME_IMAGE: z.string().default('agent-platform-runtime:latest'),
  RUNTIME_NETWORK: z.string().default('agent-platform-agents'),
  /** For example runsc, to run agent containers under gVisor. */
  RUNTIME_DOCKER_RUNTIME: z.string().optional(),
  RUNTIME_BOOT_SECONDS: z.coerce.number().default(60),
  IDLE_STOP_SECONDS: z.coerce.number().default(120),

  /** Host names that may resolve to private addresses, such as a local model server. */
  PRIVATE_HOST_ALLOWLIST: list.default([]),
});

export type Config = z.infer<typeof schema>;

let cached: Config | undefined;

export function config(): Config {
  if (!cached) {
    // An empty value in an env file means "not set".
    const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== ''));
    const parsed = schema.safeParse(env);
    if (!parsed.success) {
      const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
      throw new Error(`Invalid configuration:\n${problems}\nSee .env.example.`);
    }
    cached = parsed.data;
  }
  return cached;
}
