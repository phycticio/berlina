import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import { registerApi } from './api.ts';
import { registerMarket } from './market.ts';
import { registerAuth } from './auth.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { followEvents, pruneEvents } from './events.ts';
import { Collector, setCollector } from './metrics.ts';
import { AccessIndexer, setAccessIndexer } from './access.ts';
import { cleanWorkDirs, purgeTrash } from './fileOps.ts';
import { sweepPreviews } from './previews.ts';
import { sweepShares } from './shares.ts';
import { registerPublicShares } from './sharesApi.ts';
import { cleanStaleUploads } from './tus.ts';
import { SESSION_COOKIE, cleanupExpired, loadSession } from './sessions.ts';
import { syncAutheliaUsers } from './users.ts';

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export async function buildServer() {
  const app = Fastify({
    logger: { level: process.env.BERLINA_LOG_LEVEL ?? 'info' },
    // No request logs: the callback URL carries a one-time code, and the audit log records what matters.
    logController: new LogController({ disableRequestLogging: true }),
    trustProxy: true,
    bodyLimit: 1_000_000,
  });

  await app.register(cookie);

  app.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', CSP); // files set a stricter one
    reply.header('X-Content-Type-Options', 'nosniff');
    if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'same-origin'); // share links send no-referrer
    // HSTS is set by NPM (hsts_enabled on the proxy host).
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
    return payload;
  });

  app.get('/healthz', async () => {
    db().prepare('SELECT 1').get();
    return { ok: true };
  });

  registerAuth(app);
  registerApi(app);
  registerPublicShares(app); // share links: no account, so outside /api's session check
  registerMarket(app); // Charlie's market agent (MCP, its own token) and the requests it sent

  await app.register(fastifyStatic, {
    root: config.webRoot,
    index: false,
    wildcard: true,
    cacheControl: false, // our setHeaders decides; otherwise send() overwrites it with "public, max-age=0"
    setHeaders(reply, path) {
      // Vite puts a content hash in every asset name, so they can be cached for good.
      reply.header('Cache-Control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });

  // Every page of the web app is index.html. Without a session, go straight to login.
  // `/` needs its own route: otherwise @fastify/static treats it as a directory and answers 403.
  const servePage = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!loadSession(req.cookies[SESSION_COOKIE])) {
      return reply.redirect(`/auth/login?next=${encodeURIComponent(req.url)}`);
    }
    return reply.header('Cache-Control', 'no-cache').sendFile('index.html');
  };
  app.get('/', servePage);
  app.setNotFoundHandler(async (req, reply) => {
    const isPage = req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/auth/');
    if (!isPage) return reply.code(404).send({ error: 'Not found.' });
    return servePage(req, reply);
  });

  return app;
}

if (import.meta.main) {
  const app = await buildServer();
  syncAutheliaUsers(); // Authelia needs the file to exist before it starts
  setInterval(cleanupExpired, 10 * 60 * 1000).unref();
  const housekeeping = () =>
    Promise.all([purgeTrash(), cleanWorkDirs(), cleanStaleUploads(), sweepPreviews(), Promise.resolve().then(() => sweepShares())]).catch((err: Error) => app.log.error({ err }, 'file housekeeping failed'));
  void housekeeping();
  setInterval(housekeeping, 60 * 60 * 1000).unref();
  // Resource history and Docker events (PLAN-containers.md step 1).
  const metrics = new Collector({ dbPath: config.metricsDbPath, procDir: config.procDir, log: app.log });
  setCollector(metrics);
  metrics.start();
  const stopEvents = followEvents(metrics.db, app.log);
  setInterval(() => pruneEvents(metrics.db, Math.floor(Date.now() / 1000)), 60 * 60 * 1000).unref();
  // NPM access logs (PLAN-containers.md step 6).
  const access = new AccessIndexer({ dir: config.npmLogsDir, dbPath: config.accessDbPath, log: app.log });
  setAccessIndexer(access);
  access.start();
  await app.listen({ host: '0.0.0.0', port: config.port });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
      metrics.stop();
      access.stop();
      stopEvents();
      app.close().finally(() => process.exit(0));
    });
  }
}
