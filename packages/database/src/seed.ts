import { BUILTIN_TOOLS } from '@ap/tool-registry';
import { MOCK_MODEL } from '@ap/shared';
import { prisma, type Prisma } from './index.ts';

/** USD per million tokens. Defaults only: each organization can set its own in Cost & Usage. */
const PRICES: [model: string, input: number, output: number, cached: number, cacheWrite: number][] = [
  [MOCK_MODEL, 0, 0, 0, 0],
  ['claude-opus-5-6', 4, 20, 0.2, 5],
  ['claude-opus-5-5', 4, 20, 0.2, 5],
  ['claude-opus-4-8', 5, 25, 0.5, 6.25],
  ['claude-sonnet-5-6', 2, 10, 0.1, 2.5],
  ['claude-sonnet-5-5', 2, 10, 0.1, 2.5],
  ['claude-sonnet-5', 2, 10, 0.2, 2.5],
  ['claude-haiku-5-5', 0.1, 0.5, 0.01, 0.125],
  ['claude-fable-5-2', 8, 40, 0.2, 10],
];

/** Adds the built-in tools and default prices. Safe to run on every deployment. */
export async function seed(): Promise<void> {
  for (const { definition: d } of BUILTIN_TOOLS) {
    const data = { ...d, inputSchema: d.inputSchema as Prisma.InputJsonObject, outputSchema: d.outputSchema as Prisma.InputJsonObject };
    const existing = await prisma.tool.findFirst({ where: { organizationId: null, name: d.name } });
    if (existing) await prisma.tool.update({ where: { id: existing.id }, data });
    else await prisma.tool.create({ data });
  }
  for (const [model, inputPerMTok, outputPerMTok, cachedPerMTok, cacheWritePerMTok] of PRICES) {
    if (!(await prisma.modelPrice.findFirst({ where: { organizationId: null, model } }))) {
      await prisma.modelPrice.create({ data: { model, inputPerMTok, outputPerMTok, cachedPerMTok, cacheWritePerMTok } });
    }
  }
}

if (process.argv[1] === import.meta.filename) {
  await seed();
  await prisma.$disconnect();
}
