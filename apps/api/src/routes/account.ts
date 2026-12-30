import { config, hashPassword, hashToken, newToken, verifyPassword } from '@ap/config';
import { prisma } from '@ap/database';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireUser, SESSION_COOKIE, SESSION_DAYS, setSession } from '../auth.ts';
import { conflict, HttpError } from '../errors.ts';
import type { Routes } from '../http.ts';

const email = z.email().max(254).transform((v) => v.toLowerCase());
const password = z.string().min(10, 'Use at least 10 characters').max(200);
const publicUser = (u: { id: string; email: string; name: string }) => ({ id: u.id, email: u.email, name: u.name });

async function startSession(reply: FastifyReply, userId: string): Promise<void> {
  const token = newToken();
  await prisma.session.deleteMany({ where: { userId, expiresAt: { lt: new Date() } } });
  await prisma.session.create({ data: { tokenHash: hashToken(token), userId, expiresAt: new Date(Date.now() + SESSION_DAYS * 86_400_000) } });
  setSession(reply, token);
}

// Checked when the email is unknown, so that both cases take the same time.
const dummyHash = hashPassword(newToken());

export const accountRoutes: Routes = async (app) => {
  const strict = { rateLimit: { max: config().AUTH_RATE_LIMIT_PER_MINUTE, timeWindow: '1 minute', keyGenerator: (req: { ip: string }) => req.ip } };

  app.get('/auth/options', { schema: { tags: ['account'], summary: 'How people can sign up' } }, async () => ({
    signupOpen: config().SIGNUP_MODE === 'open' || (await prisma.user.count()) === 0,
  }));

  app.post('/auth/register', {
    config: strict,
    schema: { tags: ['account'], summary: 'Register', body: z.object({ email, password, name: z.string().trim().min(1).max(100), inviteToken: z.string().optional() }) },
  }, async (req, reply) => {
    const { email, name, inviteToken } = req.body;
    const invite = inviteToken ? await prisma.invitation.findUnique({ where: { tokenHash: hashToken(inviteToken) } }) : null;
    const invited = invite && invite.email === email && invite.expiresAt > new Date();
    if (config().SIGNUP_MODE === 'invite' && !invited && (await prisma.user.count()) > 0) throw new HttpError(403, 'signup_closed', 'Sign-up is by invitation');
    if (await prisma.user.findUnique({ where: { email } })) throw conflict('That email is already registered');
    const user = await prisma.user.create({ data: { email, name, passwordHash: await hashPassword(req.body.password) } });
    await startSession(reply, user.id);
    return reply.status(201).send({ user: publicUser(user) });
  });

  app.post('/auth/login', { config: strict, schema: { tags: ['account'], summary: 'Sign in', body: z.object({ email, password: z.string().max(200) }) } }, async (req, reply) => {
    const user = await prisma.user.findUnique({ where: { email: req.body.email } });
    const ok = await verifyPassword(req.body.password, user?.passwordHash ?? (await dummyHash));
    if (!user || !ok) throw new HttpError(401, 'unauthorized', 'Wrong email or password');
    await startSession(reply, user.id);
    return { user: publicUser(user) };
  });

  app.post('/auth/logout', { schema: { tags: ['account'], summary: 'Sign out' } }, async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await prisma.session.deleteMany({ where: { tokenHash: hashToken(token) } });
    return reply.clearCookie(SESSION_COOKIE, { path: '/' }).status(204).send();
  });

  app.get('/me', { onRequest: requireUser, schema: { tags: ['account'], summary: 'The signed-in user and their organizations' } }, async (req) => {
    const memberships = await prisma.organizationMember.findMany({ where: { userId: req.user!.id }, include: { organization: true }, orderBy: { createdAt: 'asc' } });
    return { user: publicUser(req.user!), organizations: memberships.map((m) => ({ id: m.organization.id, name: m.organization.name, slug: m.organization.slug, role: m.role })) };
  });

  app.patch('/me', {
    onRequest: requireUser, config: strict,
    schema: { tags: ['account'], summary: 'Change your name or password', body: z.object({ name: z.string().trim().min(1).max(100).optional(), currentPassword: z.string().optional(), newPassword: password.optional() }) },
  }, async (req) => {
    const user = req.user!;
    const { name, currentPassword, newPassword } = req.body;
    if (newPassword) {
      if (!(await verifyPassword(currentPassword ?? '', user.passwordHash))) throw new HttpError(403, 'forbidden', 'The current password is wrong');
      // Other devices are signed out.
      await prisma.session.deleteMany({ where: { userId: user.id, tokenHash: { not: hashToken(req.cookies[SESSION_COOKIE]!) } } });
    }
    const updated = await prisma.user.update({ where: { id: user.id }, data: { ...(name ? { name } : {}), ...(newPassword ? { passwordHash: await hashPassword(newPassword) } : {}) } });
    return { user: publicUser(updated) };
  });

  app.post('/invitations/accept', { onRequest: requireUser, config: strict, schema: { tags: ['account'], summary: 'Join an organization', body: z.object({ token: z.string() }) } }, async (req) => {
    const invite = await prisma.invitation.findUnique({ where: { tokenHash: hashToken(req.body.token) } });
    if (!invite || invite.expiresAt < new Date() || invite.email !== req.user!.email) throw new HttpError(404, 'not_found', 'This invitation is not valid for your account');
    await prisma.$transaction([
      prisma.organizationMember.upsert({
        where: { organizationId_userId: { organizationId: invite.organizationId, userId: req.user!.id } }, update: {},
        create: { organizationId: invite.organizationId, userId: req.user!.id, role: invite.role },
      }),
      prisma.invitation.delete({ where: { id: invite.id } }),
    ]);
    return { organizationId: invite.organizationId };
  });
};
