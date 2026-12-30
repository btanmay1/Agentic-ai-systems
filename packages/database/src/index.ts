import { decrypt, encrypt } from '@ap/config';
import { Prisma, PrismaClient } from '@prisma/client';

export * from '@prisma/client';

export const prisma = new PrismaClient();

/** A client or a transaction. Helpers take this, so that callers choose the scope. */
export type Db = PrismaClient | Prisma.TransactionClient;

export async function saveCredential(db: Db, organizationId: string, secret: string): Promise<string> {
  return (await db.encryptedCredential.create({ data: { organizationId, ciphertext: encrypt(secret) } })).id;
}

export const openCredential = (c: { ciphertext: string } | null | undefined): string | null => (c ? decrypt(c.ciphertext) : null);

export const isUniqueViolation = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
export const isReferenced = (err: unknown): boolean => err instanceof Prisma.PrismaClientKnownRequestError && (err.code === 'P2003' || err.code === 'P2014');

export * from './agents.ts';
export * from './usage.ts';
