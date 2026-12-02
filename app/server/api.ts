import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { appsFor } from './apps.ts';
import { audit, listAudit } from './audit.ts';
import { config } from './config.ts';
import { registerAccessApi } from './accessApi.ts';
import { registerDockerApi } from './dockerApi.ts';
import { registerFilesApi } from './filesApi.ts';
import { registerSharesApi } from './sharesApi.ts';
import { hostView } from './host.ts';
import { clientIp, requireAdmin, requireSession } from './http.ts';
import { latestMessage } from './notifications.ts';
import { verifyPassword } from './passwords.ts';
import { GROUPS, UserError, createUser, getPasswordHash, getUser, listUsers, setPassword, updateUser } from './users.ts';

type Body = Record<string, unknown>;

/** Runs a user change, records it in the audit log, and turns UserError into a clean response. */
async function change<T>(req: FastifyRequest, reply: FastifyReply, action: string, target: string, details: Body, fn: () => Promise<T> | T) {
  try {
    const result = await fn();
    audit({ actor: req.user!.username, ip: clientIp(req), action, target, details });
    return result;
  } catch (err) {
    if (err instanceof UserError) {
      audit({ actor: req.user!.username, ip: clientIp(req), action, target, ok: false, details: { ...details, error: err.message } });
      return reply.code(err.status).send({ error: err.message });
    }
    throw err;
  }
}

export function registerApi(app: FastifyInstance): void {
  app.register(
    async (api) => {
      api.addHook('preHandler', requireSession);

      api.get('/me', async (req) => {
        const u = req.user!;
        return {
          username: u.username,
          displayName: u.displayName,
          email: u.email,
          groups: u.groups,
          isAdmin: u.isAdmin,
          amr: u.amr,
          csrf: u.csrf,
          accountUrl: config.oidc.accountUrl,
        };
      });

      api.get('/apps', async (req) => ({ apps: appsFor(req.user!.groups) }));

      registerFilesApi(api);
      registerSharesApi(api);

      api.post('/me/password', async (req, reply) => {
        const body = (req.body ?? {}) as Body;
        const u = req.user!;
        const hash = getPasswordHash(u.username);
        if (typeof body.current !== 'string' || !hash || !(await verifyPassword(body.current, hash))) {
          audit({ actor: u.username, ip: clientIp(req), action: 'password.change', target: u.username, ok: false, details: { error: 'wrong current password' } });
          return reply.code(400).send({ error: 'The current password is not right.' });
        }
        return change(req, reply, 'password.change', u.username, {}, async () => {
          await setPassword(u.username, body.next, u.sessionId);
          return { ok: true };
        });
      });

      // Admin only
      api.register(async (admin) => {
        admin.addHook('preHandler', requireAdmin);

        registerDockerApi(admin);
        registerAccessApi(admin);

        admin.get('/host', async () => hostView());

        admin.get('/users', async () => ({ users: listUsers(), groups: GROUPS }));

        admin.post('/users', async (req, reply) => {
          const b = (req.body ?? {}) as Body;
          return change(req, reply, 'user.create', String(b.username ?? ''), { groups: b.groups }, () =>
            createUser({ username: b.username, displayName: b.displayName, email: b.email, groups: b.groups, password: b.password }),
          );
        });

        admin.patch('/users/:username', async (req, reply) => {
          const { username } = req.params as { username: string };
          const b = (req.body ?? {}) as Body;
          const changes = { displayName: b.displayName, email: b.email, groups: b.groups, disabled: b.disabled, elementsName: b.elementsName };
          const before = getUser(username);
          return change(req, reply, 'user.update', username, { before: before && { groups: before.groups, disabled: before.disabled }, changes: { ...changes } }, () =>
            updateUser(username, changes),
          );
        });

        admin.post('/users/:username/password', async (req, reply) => {
          const { username } = req.params as { username: string };
          const b = (req.body ?? {}) as Body;
          return change(req, reply, 'password.reset', username, {}, async () => {
            await setPassword(username, b.password, username === req.user!.username ? req.user!.sessionId : undefined);
            return { ok: true };
          });
        });

        // The latest message from the login service, usually a one-time code for setting up
        // two-factor. Reading it is recorded, because the code lets someone add a second factor.
        admin.get('/login-code', async (req) => {
          const message = latestMessage();
          audit({ actor: req.user!.username, ip: clientIp(req), action: 'login-code.view', target: message?.recipientEmail ?? null, details: { found: Boolean(message?.code) } });
          return { message };
        });

        admin.get('/audit', async (req) => {
          const q = req.query as { before?: string; limit?: string };
          const limit = Math.min(Math.max(Number(q.limit) || 100, 1), 500);
          const before = q.before ? Number(q.before) : undefined;
          return { events: listAudit(limit, Number.isFinite(before) ? before : undefined) };
        });
      });
    },
    { prefix: '/api' },
  );
}
