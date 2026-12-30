import { isReferenced, isUniqueViolation, Prisma } from '@ap/database';
import { ExecutionRefused } from '@ap/core';
import type { FastifyInstance } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';

export class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string, readonly details?: unknown) {
    super(message);
  }
}
export const notFound = (what: string): HttpError => new HttpError(404, 'not_found', `${what} not found`);
export const badRequest = (message: string, details?: unknown): HttpError => new HttpError(400, 'invalid_request', message, details);
export const conflict = (message: string): HttpError => new HttpError(409, 'conflict', message);

export function found<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw notFound(what);
  return value;
}

export function registerErrors(app: FastifyInstance): void {
  app.setNotFoundHandler((_req, reply) => reply.status(404).send({ error: { code: 'not_found', message: 'No such endpoint' } }));
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const send = (status: number, code: string, message: string, details?: unknown) =>
      reply.status(status).send({ error: { code, message, ...(details === undefined ? {} : { details }) } });
    if (hasZodFastifySchemaValidationErrors(err)) {
      const issues = err.validation.map((v) => ({ path: v.instancePath.replace(/^\//, '').replaceAll('/', '.'), message: v.message ?? 'Invalid' }));
      return send(400, 'invalid_request', issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; '), issues);
    }
    if (err instanceof HttpError) return send(err.statusCode, err.code, err.message, err.details);
    if (err instanceof ExecutionRefused) return send(err.code === 'budget_exceeded' ? 402 : 409, err.code, err.message);
    if (isUniqueViolation(err)) return send(409, 'conflict', 'That name is already in use');
    if (isReferenced(err)) return send(409, 'in_use', 'This is still in use, so it cannot be deleted');
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') return send(404, 'not_found', 'Not found');
    if (err.statusCode && err.statusCode < 500) return send(err.statusCode, err.statusCode === 429 ? 'rate_limited' : 'invalid_request', err.message);
    req.log.error({ err }, 'request failed');
    return send(500, 'internal', 'Something went wrong on the server');
  });
}
