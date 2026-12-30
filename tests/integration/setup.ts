import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { ADMIN_URL, testEnv } from './env.ts';

const children: ChildProcess[] = [];

async function healthy(url: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (await fetch(url).then((r) => r.ok).catch(() => false)) return;
    await sleep(200);
  }
  throw new Error(`${url} did not come up`);
}

/** Starts the real API and worker as separate processes, against real PostgreSQL, Redis and Docker. */
export async function setup(): Promise<void> {
  const admin = new pg.Client(ADMIN_URL);
  await admin.connect();
  await admin.query('DROP DATABASE IF EXISTS platform_test WITH (FORCE)');
  await admin.query('CREATE DATABASE platform_test');
  await admin.end();
  const env = { ...process.env, ...testEnv };
  execFileSync('pnpm', ['db:migrate'], { env, stdio: 'pipe' });
  execFileSync('npx', ['tsx', 'packages/database/src/seed.ts'], { env, stdio: 'pipe' });
  for (const app of ['api', 'worker']) children.push(spawn(process.execPath, ['--import', 'tsx', `apps/${app}/src/main.ts`], { env, stdio: 'inherit' }));
  await healthy(`http://localhost:${testEnv.API_PORT}/readyz`);
  await healthy(`http://localhost:${testEnv.WORKER_PORT}/healthz`);
}

export async function teardown(): Promise<void> {
  for (const c of children) c.kill('SIGTERM');
  await Promise.all(children.map((c) => new Promise((r) => (c.exitCode === null ? c.once('exit', r) : r(null)))));
  const ids = execFileSync('docker', ['ps', '-aq', '--filter', 'label=agent-platform.installation=aptest']).toString().trim();
  if (ids) execFileSync('docker', ['rm', '-f', ...ids.split('\n')], { stdio: 'pipe' });
}
