import { config, hashToken, newToken } from '@ap/config';
import { enqueueDeployment } from '@ap/core';
import { prisma } from '@ap/database';
import { ACTIVE_DEPLOYMENT, can, canAssign, INCOMING_DEPLOYMENT, ROLES } from '@ap/shared';
import { z } from 'zod';
import { audit, org, requirePermission, requireUser } from '../auth.ts';
import { conflict, found, HttpError } from '../errors.ts';
import { page, pageQuery, type Routes } from '../http.ts';

const name = z.string().trim().min(1).max(100);
const role = z.enum(ROLES);
const slugify = (s: string) => `${s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'org'}-${newToken().slice(0, 6).toLowerCase().replace(/[^a-z0-9]/g, '0')}`;

export const organizationRoutes: Routes = async (app) => {
  const tags = ['organization'];

  app.post('/organizations', { onRequest: requireUser, schema: { tags, summary: 'Create an organization', body: z.object({ name }) } }, async (req, reply) => {
    const o = await prisma.organization.create({ data: { name: req.body.name, slug: slugify(req.body.name), members: { create: { userId: req.user!.id, role: 'owner' } } } });
    return reply.status(201).send({ id: o.id, name: o.name, slug: o.slug, role: 'owner' });
  });

  app.get('/organization', { onRequest: requirePermission('read'), schema: { tags, summary: 'The current organization' } }, async (req) => {
    const o = await prisma.organization.findUniqueOrThrow({ where: { id: org(req).organizationId } });
    return { id: o.id, name: o.name, slug: o.slug, createdAt: o.createdAt, role: org(req).role };
  });

  app.patch('/organization', { onRequest: requirePermission('organization:write'), schema: { tags, summary: 'Rename the organization', body: z.object({ name }) } }, async (req) => {
    const o = await prisma.organization.update({ where: { id: org(req).organizationId }, data: { name: req.body.name } });
    await audit(req, 'organization.updated', 'organization', o.id, { name: o.name });
    return { id: o.id, name: o.name, slug: o.slug };
  });

  app.delete('/organization', { onRequest: requirePermission('organization:delete'), schema: { tags, summary: 'Delete the organization and everything in it', body: z.object({ confirmName: z.string() }) } }, async (req, reply) => {
    const { organizationId } = org(req);
    const o = await prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
    if (req.body.confirmName !== o.name) throw new HttpError(400, 'invalid_request', 'Type the exact name of the organization to delete it');
    if (await prisma.agentDeployment.count({ where: { organizationId, status: { in: [...ACTIVE_DEPLOYMENT, ...INCOMING_DEPLOYMENT] } } })) throw conflict('Terminate all deployments first');
    const left = await prisma.agentRuntime.findFirst({ where: { stoppedAt: null, deployment: { organizationId } } });
    if (left) {
      await enqueueDeployment(left.deploymentId);
      throw conflict('Containers are still shutting down. Try again in a moment');
    }
    // Versions refer to tools and integrations that refuse deletion while in use, so agents go first.
    await prisma.$transaction([prisma.agent.deleteMany({ where: { organizationId } }), prisma.tool.deleteMany({ where: { organizationId } }), prisma.organization.delete({ where: { id: organizationId } })]);
    return reply.status(204).send();
  });

  app.get('/members', { onRequest: requirePermission('read'), schema: { tags, summary: 'List members and invitations' } }, async (req) => {
    const { organizationId, role } = org(req);
    const members = await prisma.organizationMember.findMany({ where: { organizationId }, include: { user: true }, orderBy: { createdAt: 'asc' } });
    const invitations = can(role, 'members:write') ? await prisma.invitation.findMany({ where: { organizationId }, select: { id: true, email: true, role: true, expiresAt: true } }) : [];
    return { data: members.map((m) => ({ userId: m.userId, name: m.user.name, email: m.user.email, role: m.role, joinedAt: m.createdAt })), invitations };
  });

  app.post('/invitations', { onRequest: requirePermission('members:write'), schema: { tags, summary: 'Invite someone', body: z.object({ email: z.email().transform((v) => v.toLowerCase()), role }) } }, async (req, reply) => {
    const { organizationId, role: mine } = org(req);
    if (!canAssign(mine, req.body.role)) throw new HttpError(403, 'forbidden', 'You cannot give someone a higher role than your own');
    if (await prisma.organizationMember.findFirst({ where: { organizationId, user: { email: req.body.email } } })) throw conflict('That person is already a member');
    const token = newToken('inv_');
    const data = { tokenHash: hashToken(token), role: req.body.role, expiresAt: new Date(Date.now() + 7 * 86_400_000) };
    const invite = await prisma.invitation.upsert({ where: { organizationId_email: { organizationId, email: req.body.email } }, update: data, create: { ...data, organizationId, email: req.body.email } });
    await audit(req, 'member.invited', 'invitation', invite.id, { email: invite.email, role: invite.role });
    // The platform sends no email of its own. The admin passes the link on.
    return reply.status(201).send({ id: invite.id, email: invite.email, role: invite.role, url: `${config().PUBLIC_URL}/invite?token=${token}`, expiresAt: invite.expiresAt });
  });

  app.delete('/invitations/:id', { onRequest: requirePermission('members:write'), schema: { tags, summary: 'Withdraw an invitation', params: z.object({ id: z.uuid() }) } }, async (req, reply) => {
    await prisma.invitation.delete({ where: { id: req.params.id, organizationId: org(req).organizationId } });
    await audit(req, 'member.invitation_withdrawn', 'invitation', req.params.id);
    return reply.status(204).send();
  });

  const memberParams = z.object({ userId: z.uuid() });
  /** Checks that the caller may change this member and that an owner remains. */
  const changeMember = async (organizationId: string, mine: (typeof ROLES)[number], userId: string, next: (typeof ROLES)[number] | null, apply: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>) =>
    prisma.$transaction(async (tx) => {
      // Locks the organization, so that two owners cannot demote each other at once.
      await tx.$queryRaw`SELECT id FROM organizations WHERE id = ${organizationId}::uuid FOR UPDATE`;
      const member = found(await tx.organizationMember.findUnique({ where: { organizationId_userId: { organizationId, userId } } }), 'Member');
      if (!canAssign(mine, member.role) || (next && !canAssign(mine, next))) throw new HttpError(403, 'forbidden', 'Your role cannot make this change');
      if (member.role === 'owner' && next !== 'owner' && (await tx.organizationMember.count({ where: { organizationId, role: 'owner' } })) === 1) throw conflict('An organization needs at least one owner');
      await apply(tx);
    });

  app.patch('/members/:userId', { onRequest: requirePermission('members:write'), schema: { tags, summary: 'Change a role', params: memberParams, body: z.object({ role }) } }, async (req) => {
    const { organizationId, role: mine } = org(req);
    const key = { organizationId_userId: { organizationId, userId: req.params.userId } };
    await changeMember(organizationId, mine, req.params.userId, req.body.role, (tx) => tx.organizationMember.update({ where: key, data: { role: req.body.role } }));
    await audit(req, 'member.role_changed', 'user', req.params.userId, { role: req.body.role });
    return { userId: req.params.userId, role: req.body.role };
  });

  app.delete('/members/:userId', { onRequest: requirePermission('members:write'), schema: { tags, summary: 'Remove a member', params: memberParams } }, async (req, reply) => {
    const { organizationId, role: mine } = org(req);
    const key = { organizationId_userId: { organizationId, userId: req.params.userId } };
    await changeMember(organizationId, mine, req.params.userId, null, (tx) => tx.organizationMember.delete({ where: key }));
    await audit(req, 'member.removed', 'user', req.params.userId);
    return reply.status(204).send();
  });

  app.get('/audit-logs', { onRequest: requirePermission('audit:read'), schema: { tags, summary: 'List audit entries', querystring: pageQuery } }, async (req) => {
    const { limit, cursor } = req.query;
    const rows = await prisma.auditLog.findMany({ where: { organizationId: org(req).organizationId, ...(cursor ? { createdAt: { lt: new Date(cursor) } } : {}) }, orderBy: { createdAt: 'desc' }, take: limit + 1 });
    return page(rows, limit, (r) => r.createdAt.toISOString());
  });
};
