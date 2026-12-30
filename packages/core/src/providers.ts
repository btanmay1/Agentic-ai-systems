import { openCredential, prisma } from '@ap/database';
import { createProvider, type ModelProvider } from '@ap/providers';

/** The model provider of an integration in this organization. Null gives the mock. */
export async function loadProvider(organizationId: string, integrationId: string | null): Promise<{ provider: ModelProvider; secret: string | null }> {
  if (!integrationId) return { provider: createProvider(null), secret: null };
  const row = await prisma.integration.findFirst({ where: { id: integrationId, organizationId }, include: { credential: true } });
  if (!row) throw new Error('The model provider of this agent no longer exists');
  const secret = openCredential(row.credential);
  return { provider: createProvider({ kind: row.kind, settings: row.settings as Record<string, unknown>, secret }), secret };
}
