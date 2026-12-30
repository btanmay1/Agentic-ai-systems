import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

export type Routes = FastifyPluginAsyncZod;

export const idParams = z.object({ id: z.uuid() });
export const pageQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), cursor: z.string().max(100).optional() });

/** Cuts a result of limit + 1 rows into a page. */
export function page<T>(rows: T[], limit: number, cursorOf: (row: T) => string): { data: T[]; nextCursor: string | null } {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  return { data, nextCursor: rows.length > limit && last ? cursorOf(last) : null };
}

/** For tables with a numeric ID. */
export const bigCursor = (cursor: string | undefined): bigint | undefined => (cursor && /^\d{1,18}$/.test(cursor) ? BigInt(cursor) : undefined);

