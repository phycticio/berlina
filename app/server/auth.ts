import type { FastifyInstance, FastifyReply } from 'fastify';
import * as oidc from 'openid-client';
import { audit } from './audit.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { clientIp, messagePage, userAgent } from './http.ts';
import { SESSION_COOKIE, createSession, deleteSession, loadSession } from './sessions.ts';
import { getUser } from './users.ts';

const LOGIN_COOKIE = '__Host-berlina-login';
const LOGIN_TTL_MS = 10 * 60 * 1000;

let discovered: Promise<oidc.Configuration> | undefined;
function oidcConfig(): Promise<oidc.Configuration> {
  discovered ??= oidc
    .discovery(new URL(config.oidc.issuer), config.oidc.clientId, undefined, oidc.ClientSecretBasic(config.oidc.clientSecret()))
    .catch((err: unknown) => {
      discovered = undefined; // retry on the next login
      throw err;
    });
  return discovered;
}

/** Only same-site paths are allowed as the page to return to after login. */
export function safeNext(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || value.startsWith('/auth/')) return '/';
  return value.slice(0, 500);
}

/**
 * What the authorization request adds when the person must prove it's them again (?reauth=1).
 * prompt=login only, never max_age=0: Authelia 4.39 treats max_age=0 as "always sign in again", even right
 * after the person did, so the confirm page asked forever (fixed 2026-12-17). prompt=login asks only until the
 * person signs in after the request; the callback still checks auth_time itself.
 */
export function reauthParams(reauth: boolean): Record<string, string> {
  return reauth ? { prompt: 'login' } : {};
}

/** Marks the page to return to, so the web app can say the identity check worked. */
function withConfirmed(next: string): string {
  return next + (next.includes('?') ? '&' : '?') + 'confirmed=1';
}

const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } as const;

/**
 * Sends the session cookie again with the full lifetime, so a browser keeps it as long as the session lasts
 * (the server decides when it ends). Called when the web app loads.
 */
export function renewSessionCookie(reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: config.session.cookieMaxAgeS });
}

export function registerAuth(app: FastifyInstance): void {
  // ?reauth=1: the person is signed in but must prove it again (an admin before a risky action, see
  // requireRecentAuth). The login service is told to ask again even if it remembers them.
  app.get('/auth/login', async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const next = safeNext(query.next);
    const reauth = query.reauth === '1';
    if (!reauth && loadSession(req.cookies[SESSION_COOKIE])) return reply.redirect(next);
    let cfg: oidc.Configuration;
    try {
      cfg = await oidcConfig();
    } catch (err) {
      req.log.error({ err }, 'OIDC discovery failed');
      return reply.code(503).type('text/html').send(messagePage('Login is unavailable', 'Berlina cannot reach the login service right now.'));
    }
    const verifier = oidc.randomPKCECodeVerifier();
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    db()
      .prepare('INSERT INTO login_states (state, verifier, nonce, next, expires_at, reauth) VALUES (?, ?, ?, ?, ?, ?)')
      .run(state, verifier, nonce, next, Date.now() + LOGIN_TTL_MS, reauth ? 1 : 0);
    reply.setCookie(LOGIN_COOKIE, state, { ...cookieOptions, maxAge: LOGIN_TTL_MS / 1000 });
    const url = oidc.buildAuthorizationUrl(cfg, {
      redirect_uri: config.oidc.redirectUri,
      scope: 'openid profile email groups',
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
      ...reauthParams(reauth),
    });
    return reply.redirect(url.href);
  });

  app.get('/auth/callback', async (req, reply) => {
    const ip = clientIp(req);
    const query = req.query as Record<string, unknown>;
    const state = typeof query.state === 'string' ? query.state : '';
    const cookieState = req.cookies[LOGIN_COOKIE];
    reply.clearCookie(LOGIN_COOKIE, { path: '/' });
    const fail = (status: number, title: string, message: string, reason: string) => {
      audit({ ip, action: 'login', ok: false, details: { reason } });
      return reply.code(status).type('text/html').send(messagePage(title, message));
    };

    if (!state || state !== cookieState) {
      return fail(400, 'Login expired', 'The login took too long or was started in another tab.', 'state mismatch');
    }
    const row = db().prepare('DELETE FROM login_states WHERE state = ? RETURNING verifier, nonce, next, expires_at, reauth').get(state) as
      | { verifier: string; nonce: string; next: string; expires_at: number; reauth: number }
      | undefined;
    if (!row || row.expires_at < Date.now()) {
      return fail(400, 'Login expired', 'The login took too long. Start again.', 'state unknown or expired');
    }

    let username: string;
    let amr: string[];
    let authAt: number;
    try {
      const cfg = await oidcConfig();
      const tokens = await oidc.authorizationCodeGrant(cfg, new URL(req.url, config.publicUrl), {
        pkceCodeVerifier: row.verifier,
        expectedState: state,
        expectedNonce: row.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims()!;
      const info = await oidc.fetchUserInfo(cfg, tokens.access_token, claims.sub);
      username = String(info.preferred_username ?? '').toLowerCase();
      amr = Array.isArray(claims.amr) ? claims.amr.map(String) : [];
      authAt = typeof claims.auth_time === 'number' ? claims.auth_time * 1000 : Date.now();
    } catch (err) {
      req.log.warn({ err }, 'OIDC callback failed');
      const denied = err instanceof oidc.AuthorizationResponseError && err.error === 'access_denied';
      return fail(
        denied ? 403 : 502,
        denied ? 'Access denied' : 'Login failed',
        denied ? 'The login service did not allow this login.' : 'The login could not be completed. Try again.',
        err instanceof Error ? err.message : 'unknown error',
      );
    }

    const user = username ? getUser(username) : undefined;
    if (!user || user.disabled) {
      return fail(403, 'No access', 'This account cannot use Berlina.', `unknown or disabled user "${username}"`);
    }
    if (row.reauth) {
      // The login service must really have asked again: its auth_time is after this login started.
      const startedAt = row.expires_at - LOGIN_TTL_MS;
      if (authAt < startedAt - 60_000) {
        return fail(403, 'Not confirmed', 'The login service did not ask for your login again. Try again.', 'reauth without a new sign-in');
      }
      const old = loadSession(req.cookies[SESSION_COOKIE]);
      if (old) deleteSession(old.sessionId); // the new session replaces it
    }
    const token = createSession(user.username, amr, ip, userAgent(req), authAt);
    audit({ actor: user.username, ip, action: row.reauth ? 'login.confirm' : 'login', details: { amr } });
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: config.session.cookieMaxAgeS });
    return reply.redirect(row.reauth ? withConfirmed(row.next) : row.next);
  });

  // Ends Berlina's session; the web app then sends the browser to Authelia's logout page,
  // which ends the SSO session for every app.
  app.post('/auth/logout', async (req, reply) => {
    const user = loadSession(req.cookies[SESSION_COOKIE]);
    if (user) {
      if (req.headers['x-berlina-csrf'] !== user.csrf) return reply.code(403).send({ error: 'Missing or wrong CSRF token.' });
      deleteSession(user.sessionId);
      audit({ actor: user.username, ip: clientIp(req), action: 'logout' });
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { redirect: config.oidc.logoutUrl };
  });
}
