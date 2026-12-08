import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { appsFor } from './apps.ts';
import { audit, listAudit } from './audit.ts';
import { config } from './config.ts';
import { registerAccessApi } from './accessApi.ts';
import { registerBookmarksApi } from './bookmarksApi.ts';
import { registerDockerApi } from './dockerApi.ts';
import { registerFilesApi } from './filesApi.ts';
import { registerSharesApi } from './sharesApi.ts';
import { hostView } from './host.ts';
import { renewSessionCookie } from './auth.ts';
import { SESSION_COOKIE, endOtherSessions, endOwnSession, listSessions } from './sessions.ts';
import { clientIp, requireAdmin, requireRecentAuth, requireRecentAuthForChanges, requireSession } from './http.ts';
import { MusicError, canUseMusic, musicGroups, lockMusicPassword, musicConfigured, musicServer, setMusicPassword } from './music.ts';
import { latestMessage } from './notifications.ts';
import { verifyPassword } from './passwords.ts';
import { knownGroups, UserError, createUser, getPasswordHash, getUser, listUsers, setPassword, updateUser } from './users.ts';

type Body = Record<string, unknown>;

/** Makes and sets a new music app password for `person`; shown once in the answer, never stored or logged. */
async function newMusicPassword(req: FastifyRequest, reply: FastifyReply, person: { username: string; displayName: string; email: string }) {
  const actor = req.user!.username;
  try {
    const password = await setMusicPassword(person);
    audit({ actor, ip: clientIp(req), action: 'music.password-new', target: person.username });
    return { username: person.username, server: musicServer(), password };
  } catch (err) {
    if (!(err instanceof MusicError)) throw err;
    audit({ actor, ip: clientIp(req), action: 'music.password-new', target: person.username, ok: false, details: { error: err.message } });
    return reply.code(err.status).send({ error: err.message });
  }
}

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

      api.get('/me', async (req, reply) => {
        const u = req.user!;
        renewSessionCookie(reply, req.cookies[SESSION_COOKIE]!);
        return {
          username: u.username,
          displayName: u.displayName,
          email: u.email,
          groups: u.groups,
          isAdmin: u.isAdmin,
          amr: u.amr,
          authAt: u.authAt,
          stepUpMs: config.session.stepUpMs,
          csrf: u.csrf,
          accountUrl: config.oidc.accountUrl,
        };
      });

      api.get('/apps', async (req) => ({ apps: appsFor(req.user!.groups) }));

      registerFilesApi(api);
      registerSharesApi(api);
      registerBookmarksApi(api);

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

      // Music app passwords (Account → Music apps; server/music.ts)
      api.get('/me/music', async (req) => {
        const u = req.user!;
        return { available: canUseMusic(u.groups), configured: musicConfigured(), server: musicServer(), username: u.username };
      });

      api.post('/me/music-password', async (req, reply) => {
        const u = req.user!;
        if (!canUseMusic(u.groups)) return reply.code(403).send({ error: 'Your account has no music access.' });
        return newMusicPassword(req, reply, u);
      });

      // The person's own sessions (Account page)
      api.get('/me/sessions', async (req) => ({ sessions: listSessions(req.user!.username, req.user!.sessionId) }));

      api.delete('/me/sessions/:id', async (req, reply) => {
        const { id } = req.params as { id: string };
        const u = req.user!;
        if (u.sessionId.startsWith(id)) return reply.code(400).send({ error: 'Use Log out to end this session.' });
        if (!endOwnSession(u.username, id)) return reply.code(404).send({ error: 'That session has already ended.' });
        audit({ actor: u.username, ip: clientIp(req), action: 'session.end', target: id });
        return { ok: true };
      });

      api.post('/me/sessions/end-others', async (req) => {
        const u = req.user!;
        const ended = endOtherSessions(u.username, u.sessionId);
        audit({ actor: u.username, ip: clientIp(req), action: 'session.end-others', details: { ended } });
        return { ended };
      });

      // Admin only
      api.register(async (admin) => {
        admin.addHook('preHandler', requireAdmin);
        admin.addHook('preHandler', requireRecentAuthForChanges); // containers, images, people, app access

        registerDockerApi(admin);
        registerAccessApi(admin);

        admin.get('/host', async () => hostView());

        admin.get('/users', async () => ({ users: listUsers(), groups: knownGroups(), musicGroups: musicGroups() }));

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
          const result = await change(req, reply, 'user.update', username, { before: before && { groups: before.groups, disabled: before.disabled }, changes: { ...changes } }, () =>
            updateUser(username, changes),
          );
          // Disabled: their music app password stops working too (best effort; Navidrome may be down).
          if (changes.disabled === true && before && !before.disabled && reply.statusCode < 300) {
            lockMusicPassword(username)
              .then((locked) => locked && audit({ actor: req.user!.username, ip: clientIp(req), action: 'music.password-lock', target: username }))
              .catch((err: unknown) =>
                audit({ actor: req.user!.username, ip: clientIp(req), action: 'music.password-lock', target: username, ok: false, details: { error: (err as Error).message } }),
              );
          }
          return result;
        });

        admin.post('/users/:username/music-password', async (req, reply) => {
          const { username } = req.params as { username: string };
          const person = getUser(username);
          if (!person || person.disabled) return reply.code(404).send({ error: 'No such person, or they are disabled.' });
          if (!canUseMusic(person.groups)) return reply.code(400).send({ error: 'This person has no music access.' });
          return newMusicPassword(req, reply, person);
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
        admin.get('/login-code', { preHandler: requireRecentAuth }, async (req) => {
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
