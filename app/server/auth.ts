import type { FastifyInstance } from 'fastify';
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

const cookieOptions = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } as const;

export function registerAuth(app: FastifyInstance): void {
  app.get('/auth/login', async (req, reply) => {
    const next = safeNext((req.query as Record<string, unknown>).next);
    if (loadSession(req.cookies[SESSION_COOKIE])) return reply.redirect(next);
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
      .prepare('INSERT INTO login_states (state, verifier, nonce, next, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(state, verifier, nonce, next, Date.now() + LOGIN_TTL_MS);
    reply.setCookie(LOGIN_COOKIE, state, { ...cookieOptions, maxAge: LOGIN_TTL_MS / 1000 });
    const url = oidc.buildAuthorizationUrl(cfg, {
      redirect_uri: config.oidc.redirectUri,
      scope: 'openid profile email groups',
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state,
      nonce,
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
    const row = db().prepare('DELETE FROM login_states WHERE state = ? RETURNING verifier, nonce, next, expires_at').get(state) as
      | { verifier: string; nonce: string; next: string; expires_at: number }
      | undefined;
    if (!row || row.expires_at < Date.now()) {
      return fail(400, 'Login expired', 'The login took too long. Start again.', 'state unknown or expired');
    }

    let username: string;
    let amr: string[];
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
    const token = createSession(user.username, amr, ip, userAgent(req));
    audit({ actor: user.username, ip, action: 'login', details: { amr } });
    reply.setCookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: config.session.absoluteMs / 1000 });
    return reply.redirect(row.next);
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
