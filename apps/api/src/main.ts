import { closeBus } from '@ap/core';
import { config } from '@ap/config';
import { prisma } from '@ap/database';
import { startTracing } from '@ap/observability';
import { buildApp } from './app.ts';

await startTracing('api');
const app = await buildApp();
await app.listen({ host: config().API_HOST, port: config().API_PORT });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    await app.close();
    await closeBus();
    await prisma.$disconnect();
    process.exit(0);
  });
}
