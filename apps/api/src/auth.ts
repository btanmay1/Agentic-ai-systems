import { config, hashToken } from '@ap/config';
import { prisma, type Prisma, type User } from '@ap/database';
import { can, type Permission, type Role } from '@ap/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { HttpError } from './errors.ts';

export interface OrgContext {
  organizationId: string;
  role: Role;
  actor: { type: 'user' | 'api_key'; id: string; name: string };
}

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
    org: OrgContext | null;
  }
}

export const SESSION_COOKIE = 'ap_session';
export const SESSION_DAYS = 14;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const unauthorized = () => new HttpError(401, 'unauthorized', 'Sign in, or send an API key as a Bearer token');

export function setSession(reply: FastifyReply, token: string): void {
  // SameSite=Strict keeps other sites from using the session.
  void reply.setCookie(SESSION_COOKIE, token, { path: '/', httpOnly: true, sameSite: 'strict', secure: config().COOKIE_SECURE, maxAge: SESSION_DAYS * 86_400 });
}

async function sessionUser(req: FastifyRequest): Promise<User | null> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) return null;
  const s = await prisma.session.findUnique({ where: { tokenHash: hashToken(token) }, include: { user: true } });
  return s && s.expiresAt > new Date() ? s.user : null;
}

/** For routes about the signed-in person. API keys do not work here. */
export async function requireUser(req: FastifyRequest): Promise<void> {
  req.user = await sessionUser(req);
  if (!req.user) throw unauthorized();
}

/** Finds the organization and role of a request, from an API key or from a session. */
export async function resolveOrg(req: FastifyRequest, requestedOrg: string | undefined): Promise<OrgContext> {
  const header = req.headers.authorization;
  if (header) {
    const key = /^Bearer (apk_\S+)$/.exec(header)?.[1];
    const row = key ? await prisma.apiKey.findUnique({ where: { keyHash: hashToken(key) } }) : null;
    if (!row || row.revokedAt) throw unauthorized();
    if (requestedOrg && requestedOrg !== row.organizationId) throw new HttpError(403, 'forbidden', 'This API key belongs to another organization');
    if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) await prisma.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } });
    return { organizationId: row.organizationId, role: row.role, actor: { type: 'api_key', id: row.id, name: row.name } };
  }
  req.user = await sessionUser(req);
  if (!req.user) throw unauthorized();
  if (!requestedOrg || !UUID.test(requestedOrg)) throw new HttpError(400, 'invalid_request', 'Send the X-Organization-Id header');
  const member = await prisma.organizationMember.findUnique({ where: { organizationId_userId: { organizationId: requestedOrg, userId: req.user.id } } });
  // The same answer as for an organization that does not exist.
  if (!member) throw new HttpError(404, 'not_found', 'Organization not found');
  return { organizationId: requestedOrg, role: member.role, actor: { type: 'user', id: req.user.id, name: req.user.name } };
}

export const requirePermission = (permission: Permission) => async (req: FastifyRequest): Promise<void> => {
  const id = req.headers['x-organization-id'];
  req.org = await resolveOrg(req, Array.isArray(id) ? id[0] : id);
  if (!can(req.org.role, permission)) throw new HttpError(403, 'forbidden', `The ${req.org.role} role cannot do this`);
};

export const org = (req: FastifyRequest): OrgContext => req.org!;

export async function audit(req: FastifyRequest, action: string, targetType: string, targetId: string, detail: Prisma.InputJsonObject = {}): Promise<void> {
  const { organizationId, actor } = org(req);
  await prisma.auditLog.create({ data: { organizationId, actorType: actor.type, actorId: actor.id, actorName: actor.name, action, targetType, targetId, detail } });
}
