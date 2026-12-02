import type { FastifyInstance } from 'fastify';
import { SITE_KEY, accessIndexer, errorLogTail, listRequests, requestSeries, siteSummaries, topValues, type RequestFilter, type TopBy } from './access.ts';
import { config } from './config.ts';
import { timeWindow } from './dockerApi.ts';

const TOPS: TopBy[] = ['path', 'ip', 'ua', 'referer', 'status', 'host'];

/** Filters shared by every query; null when one of them is malformed. */
function filterFrom(q: Record<string, string | undefined>): RequestFilter | null {
  const window = timeWindow({ range: q.range ?? '86400', from: q.from, to: q.to });
  if (q.site && !SITE_KEY.test(q.site)) return null;
  if (q.status && !/^([1-5]xx|\d{3})$/.test(q.status)) return null;
  if (q.method && !/^[A-Za-z]{3,10}$/.test(q.method)) return null;
  if (q.ip && !/^[0-9a-fA-F:.]{2,45}$/.test(q.ip)) return null;
  if (q.upstream && !/^[\w.-]{1,128}$/.test(q.upstream)) return null;
  return { ...window, site: q.site || null, status: q.status, ip: q.ip, path: q.path?.slice(0, 200) || undefined, method: q.method, upstream: q.upstream };
}

/** NPM access logs (admins only). */
export function registerAccessApi(admin: FastifyInstance): void {
  const indexer = () => accessIndexer();

  admin.get('/access/sites', async (req, reply) => {
    const i = indexer();
    if (!i) return reply.code(503).send({ error: 'Access logs are not being read.' });
    const f = filterFrom(req.query as Record<string, string>);
    if (!f) return reply.code(400).send({ error: 'Bad filter.' });
    return { from: f.from, to: f.to, sites: siteSummaries(i.db, f.from, f.to), indexer: i.lastRun };
  });

  admin.get('/access/series', async (req, reply) => {
    const i = indexer();
    if (!i) return reply.code(503).send({ error: 'Access logs are not being read.' });
    const f = filterFrom(req.query as Record<string, string>);
    if (!f) return reply.code(400).send({ error: 'Bad filter.' });
    return { from: f.from, to: f.to, ...requestSeries(i.db, f.site ?? null, f.from, f.to) };
  });

  admin.get('/access/top', async (req, reply) => {
    const i = indexer();
    if (!i) return reply.code(503).send({ error: 'Access logs are not being read.' });
    const q = req.query as Record<string, string>;
    const f = filterFrom(q);
    if (!f) return reply.code(400).send({ error: 'Bad filter.' });
    const by = (q.by ?? 'path').split(',').filter((b): b is TopBy => TOPS.includes(b as TopBy));
    return { from: f.from, to: f.to, top: Object.fromEntries(by.map((b) => [b, topValues(i.db, f, b, Math.min(Number(q.limit) || 15, 100))])) };
  });

  admin.get('/access/requests', async (req, reply) => {
    const i = indexer();
    if (!i) return reply.code(503).send({ error: 'Access logs are not being read.' });
    const q = req.query as Record<string, string>;
    const f = filterFrom(q);
    if (!f) return reply.code(400).send({ error: 'Bad filter.' });
    return { from: f.from, to: f.to, ...listRequests(i.db, f, Math.min(Number(q.limit) || 300, 2000)) };
  });

  admin.get('/access/errors', async (req, reply) => {
    const q = req.query as { site?: string; lines?: string };
    if (!q.site || !SITE_KEY.test(q.site)) return reply.code(400).send({ error: 'Bad site.' });
    return { lines: await errorLogTail(config.npmLogsDir, q.site, Number(q.lines) || 300) };
  });
}
