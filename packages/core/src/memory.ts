import { Prisma, prisma, versionInclude } from '@ap/database';
import { LOCAL_EMBEDDING_MODEL, localEmbedding } from '@ap/providers';
import { randomUUID } from 'node:crypto';
import { currentDeployment } from './executions.ts';
import { loadProvider } from './providers.ts';

export interface MemoryHit {
  id: string;
  content: string;
  score: number | null;
  shared: string | null;
}

const vectorText = (v: readonly number[]): string => `[${v.join(',')}]`;

/** The memory settings of the version in service, or else of the newest version. */
async function memoryConfig(organizationId: string, agentId: string) {
  const deployment = await currentDeployment(prisma, organizationId, agentId);
  const version = deployment
    ? await prisma.agentVersion.findUnique({ where: { id: deployment.versionId }, include: versionInclude })
    : await prisma.agentVersion.findFirst({ where: { agentId, agent: { organizationId } }, orderBy: { version: 'desc' }, include: versionInclude });
  return version?.config ?? null;
}

async function embed(organizationId: string, providerId: string | null, text: string): Promise<{ model: string; vector: number[] }> {
  if (providerId) {
    const { provider } = await loadProvider(organizationId, providerId);
    const result = await provider.embed([text.slice(0, 20_000)], AbortSignal.timeout(20_000));
    if (result?.vectors[0]) return { model: result.model, vector: result.vectors[0] };
  }
  return { model: LOCAL_EMBEDDING_MODEL, vector: localEmbedding(text) };
}

export interface NewMemory {
  organizationId: string;
  agentId?: string | null;
  spaceId?: string | null;
  source: 'agent' | 'user' | 'outcome';
  content: string;
  metadata?: Record<string, unknown>;
  expiresAt?: Date | null;
}

export async function saveMemory(m: NewMemory): Promise<string> {
  const cfg = m.agentId ? await memoryConfig(m.organizationId, m.agentId) : null;
  // Shared spaces always use the local model, because their agents can have different providers.
  const { model, vector } = await embed(m.organizationId, m.spaceId ? null : (cfg?.providerId ?? null), m.content);
  const expiresAt = m.expiresAt !== undefined ? m.expiresAt : cfg?.memoryTtlDays ? new Date(Date.now() + cfg.memoryTtlDays * 86_400_000) : null;
  const id = randomUUID();
  await prisma.$transaction([
    prisma.agentMemory.create({
      data: {
        id, organizationId: m.organizationId, agentId: m.spaceId ? null : (m.agentId ?? null), spaceId: m.spaceId ?? null,
        source: m.source, content: m.content, metadata: (m.metadata ?? {}) as Prisma.InputJsonObject, expiresAt,
      },
    }),
    prisma.$executeRaw`INSERT INTO memory_embeddings(memory_id, model, embedding) VALUES (${id}::uuid, ${model}, ${vectorText(vector)}::vector)`,
  ]);
  return id;
}

/** Recomputes embeddings, for example after an agent's provider changed. */
export async function reindexMemories(organizationId: string, agentId: string): Promise<number> {
  const cfg = await memoryConfig(organizationId, agentId);
  const all = await prisma.agentMemory.findMany({ where: { organizationId, agentId }, select: { id: true, content: true } });
  for (const m of all) {
    const { model, vector } = await embed(organizationId, cfg?.providerId ?? null, m.content);
    await prisma.$executeRaw`INSERT INTO memory_embeddings(memory_id, model, embedding) VALUES (${m.id}::uuid, ${model}, ${vectorText(vector)}::vector)
      ON CONFLICT (memory_id) DO UPDATE SET model = EXCLUDED.model, embedding = EXCLUDED.embedding, created_at = now()`;
  }
  return all.length;
}

const minScore = 0.1;

/** Searches an agent's own memory and the shared spaces that it was granted. */
export async function searchMemory(q: { organizationId: string; agentId: string; query: string; limit: number; mode: string; topic?: string | undefined }): Promise<MemoryHit[]> {
  const topic = q.topic ? Prisma.sql`AND m.metadata->>'topic' = ${q.topic}` : Prisma.empty;
  const scope = (shared: boolean) =>
    shared
      ? Prisma.sql`m.space_id IN (SELECT g.space_id FROM memory_space_grants g WHERE g.agent_id = ${q.agentId}::uuid)`
      : Prisma.sql`m.agent_id = ${q.agentId}::uuid`;
  const alive = Prisma.sql`m.organization_id = ${q.organizationId}::uuid AND (m.expires_at IS NULL OR m.expires_at > now()) ${topic}`;

  if (q.mode !== 'vector' || !q.query.trim()) {
    const terms = (q.query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 30).join(' | ');
    const match = terms ? Prisma.sql`AND to_tsvector('simple', m.content) @@ to_tsquery('simple', ${terms})` : Prisma.empty;
    const order = terms ? Prisma.sql`ts_rank(to_tsvector('simple', m.content), to_tsquery('simple', ${terms})) DESC,` : Prisma.empty;
    return prisma.$queryRaw<MemoryHit[]>`
      SELECT m.id, m.content, NULL::float8 AS score, s.name AS shared
      FROM agent_memories m LEFT JOIN memory_spaces s ON s.id = m.space_id
      WHERE ${alive} AND (${scope(false)} OR ${scope(true)}) ${match} ORDER BY ${order} m.created_at DESC LIMIT ${q.limit}`;
  }

  const cfg = await memoryConfig(q.organizationId, q.agentId);
  const own = await embed(q.organizationId, cfg?.providerId ?? null, q.query);
  const shared = own.model === LOCAL_EMBEDDING_MODEL ? own : { model: LOCAL_EMBEDDING_MODEL, vector: localEmbedding(q.query) };
  const search = (e: { model: string; vector: number[] }, isShared: boolean) => prisma.$queryRaw<MemoryHit[]>`
    SELECT m.id, m.content, 1 - (e.embedding <=> ${vectorText(e.vector)}::vector) AS score, s.name AS shared
    FROM agent_memories m JOIN memory_embeddings e ON e.memory_id = m.id LEFT JOIN memory_spaces s ON s.id = m.space_id
    WHERE ${alive} AND e.model = ${e.model} AND ${scope(isShared)} ORDER BY score DESC LIMIT ${q.limit}`;
  const hits = [...(await search(own, false)), ...(await search(shared, true))];
  return hits.filter((h) => (h.score ?? 0) >= minScore).sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, q.limit);
}
