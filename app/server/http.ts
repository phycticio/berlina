import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.ts';
import { SESSION_COOKIE, loadSession, type SessionUser } from './sessions.ts';

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

/** Cloudflare sets CF-Connecting-IP; NPM passes it through. Used for the audit log only. */
export function clientIp(req: FastifyRequest): string {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf;
  const real = req.headers['x-real-ip'];
  return typeof real === 'string' && real ? real : req.ip;
}

export function userAgent(req: FastifyRequest): string {
  return String(req.headers['user-agent'] ?? '');
}

/** Requires a session; on writes also requires the session's CSRF token in a header. */
export async function requireSession(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = loadSession(req.cookies[SESSION_COOKIE]);
  if (!user) {
    await reply.code(401).send({ error: 'Not logged in.' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-berlina-csrf'] !== user.csrf) {
    await reply.code(403).send({ error: 'Missing or wrong CSRF token. Reload the page.' });
    return;
  }
  req.user = user;
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (!req.user?.isAdmin) await reply.code(403).send({ error: 'Only admins can do this.' });
}

/**
 * Risky admin actions (changes to containers, images, people, folder access, deleting for good, and
 * reading a login code) need a real sign-in within the last 12 hours. Sessions themselves last much
 * longer, so after that the web app sends the admin to confirm with Face ID, a passkey or a code
 * (/auth/login?reauth=1) and back. Answers 403 with `reauth: true`.
 */
export async function requireRecentAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const user = req.user;
  if (!user?.isAdmin) return;
  if (Date.now() - user.authAt <= config.session.stepUpMs) return;
  await reply.code(403).send({ error: 'Confirm it’s you first. You’ll come back to this page.', reauth: true });
}

/** requireRecentAuth for every change in a scope (GET and HEAD stay free). */
export async function requireRecentAuthForChanges(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  await requireRecentAuth(req, reply);
}

const ESC: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ESC[c]!);

/** A small standalone page for login errors, shown before the web app can load. */
export function messagePage(title: string, message: string, link = { href: '/auth/login', text: 'Try again' }): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Berlina</title><style>
:root{color-scheme:light dark;--bg:#f6f5f2;--fg:#1d1c1a;--muted:#6b6862;--card:#fff;--line:#e3e0da;--accent:#2f5d50}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ecebe8;--muted:#a19e97;--card:#1d1c1a;--line:#2e2d2a;--accent:#7fb8a6}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;padding:16px}
main{max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px}
h1{font-size:20px;margin:0 0 8px}p{color:var(--muted);margin:0 0 20px}a{color:var(--accent);font-weight:600}
</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><a href="${escapeHtml(link.href)}">${escapeHtml(link.text)}</a></main></body></html>`;
}
