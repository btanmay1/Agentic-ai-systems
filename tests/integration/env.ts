/** Settings for the test stack. It has its own database, queue prefix, network and port. */
export const ADMIN_URL = process.env.TEST_ADMIN_URL ?? 'postgresql://platform:dev@localhost:5432/platform';
export const testEnv: Record<string, string> = {
  NODE_ENV: 'test', LOG_LEVEL: process.env.TEST_LOG ?? 'warn',
  DATABASE_URL: ADMIN_URL.replace(/\/[^/]+$/, '/platform_test'), REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379', QUEUE_PREFIX: 'aptest',
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), TOKEN_SECRET: 'test-secret-test-secret-test-secret-test',
  API_PORT: '4900', WORKER_PORT: '4901', WORKER_HOST: '0.0.0.0', PUBLIC_URL: 'http://localhost:4900',
  RUNTIME_NETWORK: 'agent-platform-test', LEASE_SECONDS: '6', IDLE_STOP_SECONDS: '4', AUTH_RATE_LIMIT_PER_MINUTE: '10000', RATE_LIMIT_PER_MINUTE: '100000',
  PRIVATE_HOST_ALLOWLIST: 'localhost',
};
