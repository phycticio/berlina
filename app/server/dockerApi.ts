import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit.ts';
import {
  CONTAINER_ID,
  IMAGE_ID,
  DockerError,
  containerAction,
  containerChanges,
  containerLogs,
  containerTop,
  diskUsage,
  addressPools,
  imageDetail,
  inspectCleaned,
  inspectContainer,
  listBinds,
  listNetworks,
  listVolumes,
  listContainers,
  logLevel,
  searchLogs,
  type LogQuery,
  listImages,
  pruneDanglingImages,
  removeImage,
  type ContainerAction,
} from './docker.ts';
import { lookup } from 'node:dns/promises';
import { eventCounts, queryEvents } from './events.ts';
import { clientIp } from './http.ts';
import { RESOLUTIONS, VM, collector, pickResolution, querySeries, sparklines, stacks, usageSummary, type Resolution } from './metrics.ts';

/**
 * Containers Berlina must not stop: its own (you would lose the page you are using) and the
 * proxy (every site, Berlina included, goes offline). Restarting them is allowed after typing the name.
 */
const SELF = new Set(['berlina_app', 'berlina_authelia', 'berlina_socket_proxy']);
const GATEWAY = new Set(['berlina_caddy', 'proxy_app']); // Berlina's Caddy, or Nginx Proxy Manager where it still runs

export type Protection = 'self' | 'gateway' | null;
export function protectionOf(name: string): Protection {
  return SELF.has(name) ? 'self' : GATEWAY.has(name) ? 'gateway' : null;
}

export function checkAction(name: string, action: ContainerAction, typedName: unknown): string | null {
  const p = protectionOf(name);
  if (!p) return null;
  if (action === 'stop') {
    return p === 'self'
      ? "Berlina can't stop its own containers: you would lose this page. Use ssh if you really need to."
      : "Berlina can't stop the proxy: every site, Berlina included, would go offline. Restart it instead, or use ssh.";
  }
  if (action === 'restart' && typedName !== name) return `Type the container name (${name}) to confirm.`;
  return null;
}

function sendDockerError(reply: FastifyReply, err: unknown) {
  if (err instanceof DockerError) return reply.code(err.status === 404 ? 404 : err.status >= 500 ? 502 : 409).send({ error: err.message });
  throw err;
}

/** Parses the log filters from a query string, or returns what's wrong with them. */
export function logQuery(q: Record<string, string | undefined>): LogQuery | string {
  const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));
  const since = num(q.since);
  const until = num(q.until);
  const tail = num(q.tail);
  if ([since, until, tail].some((v) => v !== undefined && (!Number.isFinite(v) || v < 0))) return 'Bad time range or line count.';
  if (since && until && until <= since) return 'The end of the range is before its start.';
  if (q.stream && q.stream !== 'stdout' && q.stream !== 'stderr') return 'Bad stream.';
  if (q.level && q.level !== 'warn' && q.level !== 'error') return 'Bad level.';
  return {
    since,
    until,
    tail: tail === undefined ? undefined : Math.min(Math.floor(tail), 100_000),
    text: q.q?.slice(0, 200) || undefined,
    stream: q.stream as LogQuery['stream'],
    minLevel: q.level as LogQuery['minLevel'],
  };
}

/** from/to in unix seconds, or a range back from now; at most 90 days. */
export function timeWindow(q: { range?: string; from?: string; to?: string }, nowSec = Math.floor(Date.now() / 1000)): { from: number; to: number } {
  const to = Math.min(Number(q.to) || nowSec, nowSec);
  const range = Math.min(Math.max(Number(q.range) || 3600, 60), 90 * 86400);
  const from = Math.max(Number(q.from) || to - range, nowSec - 90 * 86400);
  return { from: Math.min(from, to), to };
}

const MAX_STREAMS = 8;
let openStreams = 0;

export function registerDockerApi(admin: FastifyInstance): void {
  admin.get('/docker/containers', async (_req, reply) => {
    try {
      const containers = await listContainers();
      return { at: Date.now(), containers: containers.map((c) => ({ ...c, protection: protectionOf(c.name) })) };
    } catch (err) {
      return sendDockerError(reply, err);
    }
  });

  // The latest sample of every running container, from the collector (no extra Docker calls).
  // cpuPercent/memory/memoryLimit keep the names the pages used before the collector.
  admin.get('/docker/stats', async () => {
    const c = collector();
    if (!c) return { at: 0, vm: null, vmCpus: 0, stats: {} };
    const { at, vm, vmCpus, containers } = c.latest;
    const stats = Object.fromEntries(Object.entries(containers).map(([id, s]) => [id, { ...s, cpuPercent: s.cpu, memory: s.mem, memoryLimit: s.memLimit }]));
    return { at, vm, vmCpus, sweepMs: c.lastSweepMs, stats };
  });

  // History. names: container names (comma separated) or '@vm'; range in seconds back from now (or from/to).
  admin.get('/docker/metrics', async (req, reply) => {
    const c = collector();
    if (!c) return reply.code(503).send({ error: 'Metrics are not being collected.' });
    const q = req.query as { names?: string; range?: string; from?: string; to?: string; res?: string };
    const names = (q.names ?? '').split(',').filter((n) => n === VM || /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(n)).slice(0, 50);
    if (!names.length) return reply.code(400).send({ error: 'Give at least one container name.' });
    const window = timeWindow(q);
    const res = RESOLUTIONS.includes(Number(q.res) as Resolution) ? (Number(q.res) as Resolution) : pickResolution(window.to - window.from);
    return { ...window, res, series: querySeries(c.db, names, window.from, window.to, res) };
  });

  // Average and peak use of every container over a range (top consumers), plus restart/OOM counts.
  admin.get('/docker/usage', async (req, reply) => {
    const c = collector();
    if (!c) return reply.code(503).send({ error: 'Metrics are not being collected.' });
    const window = timeWindow(req.query as { range?: string; from?: string; to?: string });
    const res = pickResolution(window.to - window.from);
    return { ...window, res, usage: usageSummary(c.db, window.from, window.to, res), events: eventCounts(c.db, window.from) };
  });

  // The last 15 minutes of CPU and memory of every container (the list's sparklines).
  admin.get('/docker/sparklines', async (_req, reply) => {
    const c = collector();
    if (!c) return reply.code(503).send({ error: 'Metrics are not being collected.' });
    const to = Math.floor(Date.now() / 1000);
    return sparklines(c.db, to - 900, to);
  });

  // The whole server over a range: the VM's own series, and CPU and memory split by container.
  admin.get('/docker/resources', async (req, reply) => {
    const c = collector();
    if (!c) return reply.code(503).send({ error: 'Metrics are not being collected.' });
    const window = timeWindow(req.query as { range?: string; from?: string; to?: string });
    const res = pickResolution(window.to - window.from);
    return {
      ...window,
      res,
      vm: querySeries(c.db, [VM], window.from, window.to, res)[VM],
      vmCpus: c.latest.vmCpus,
      stacks: stacks(c.db, window.from, window.to, res),
      usage: usageSummary(c.db, window.from, window.to, res),
      events: eventCounts(c.db, window.from),
    };
  });

  admin.get('/docker/events', async (req, reply) => {
    const c = collector();
    if (!c) return reply.code(503).send({ error: 'Events are not being recorded.' });
    const q = req.query as { name?: string; range?: string; from?: string; to?: string; limit?: string; actions?: string };
    const window = timeWindow({ range: q.range ?? String(7 * 86400), from: q.from, to: q.to });
    return {
      ...window,
      events: queryEvents(c.db, {
        name: q.name || undefined,
        since: window.from,
        until: window.to,
        limit: Number(q.limit) || 500,
        actions: q.actions ? q.actions.split(',') : undefined,
      }),
    };
  });

  admin.get('/docker/containers/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!CONTAINER_ID.test(id)) return reply.code(400).send({ error: 'Bad container id.' });
    try {
      const detail = await inspectContainer(id);
      return { ...detail, protection: protectionOf(detail.name) };
    } catch (err) {
      return sendDockerError(reply, err);
    }
  });

  // Read-only views of one container (PLAN-containers.md step 2).
  const readView = (path: string, fn: (id: string) => Promise<unknown>) =>
    admin.get(`/docker/containers/:id/${path}`, async (req, reply) => {
      const { id } = req.params as { id: string };
      if (!CONTAINER_ID.test(id)) return reply.code(400).send({ error: 'Bad container id.' });
      try {
        return await fn(id);
      } catch (err) {
        return sendDockerError(reply, err);
      }
    });
  readView('inspect', inspectCleaned);
  readView('top', containerTop);
  readView('changes', containerChanges);

  admin.post('/docker/containers/:id/:action', async (req, reply) => {
    const { id, action } = req.params as { id: string; action: string };
    if (!CONTAINER_ID.test(id)) return reply.code(400).send({ error: 'Bad container id.' });
    if (action !== 'start' && action !== 'stop' && action !== 'restart') return reply.code(404).send({ error: 'Unknown action.' });
    const body = (req.body ?? {}) as { confirmName?: unknown };
    let name = id.slice(0, 12);
    try {
      name = (await inspectContainer(id)).name;
      const refusal = checkAction(name, action, body.confirmName);
      if (refusal) {
        audit({ actor: req.user!.username, ip: clientIp(req), action: `container.${action}`, target: name, ok: false, details: { error: refusal } });
        return reply.code(409).send({ error: refusal });
      }
      await containerAction(id, action);
      audit({ actor: req.user!.username, ip: clientIp(req), action: `container.${action}`, target: name });
      return { ok: true };
    } catch (err) {
      audit({ actor: req.user!.username, ip: clientIp(req), action: `container.${action}`, target: name, ok: false, details: { error: (err as Error).message } });
      return sendDockerError(reply, err);
    }
  });

  // Logs: the last N lines, or a time range; optional plain-text, stream and level filters. Keeps the last `limit`.
  admin.get('/docker/containers/:id/logs', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!CONTAINER_ID.test(id)) return reply.code(400).send({ error: 'Bad container id.' });
    const query = logQuery(req.query as Record<string, string | undefined>);
    if (typeof query === 'string') return reply.code(400).send({ error: query });
    const limit = Math.min(Math.max(Number((req.query as { limit?: string }).limit) || 5000, 1), 20_000);
    const abort = new AbortController();
    req.raw.on('close', () => abort.abort()); // the person gave up: stop reading Docker's logs
    try {
      return await searchLogs(id, query, limit, abort.signal);
    } catch (err) {
      if ((err as Error).name === 'AbortError') return reply.code(499).send({ error: 'Cancelled.' });
      return sendDockerError(reply, err);
    }
  });

  // The same query as a text file, every matching line, streamed (no limit).
  admin.get('/docker/containers/:id/logs/download', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!CONTAINER_ID.test(id)) return reply.code(400).send({ error: 'Bad container id.' });
    const query = logQuery(req.query as Record<string, string | undefined>);
    if (typeof query === 'string') return reply.code(400).send({ error: query });
    const abort = new AbortController();
    let name = id.slice(0, 12);
    let lines: AsyncGenerator<import('./docker.ts').LogLine>;
    try {
      name = (await inspectContainer(id)).name;
      lines = await containerLogs(id, {
        tail: query.tail ?? 'all',
        since: query.since,
        until: query.until,
        stdout: query.stream !== 'stderr',
        stderr: query.stream !== 'stdout',
        signal: abort.signal,
      });
    } catch (err) {
      return sendDockerError(reply, err);
    }
    reply.hijack();
    const res = reply.raw;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]/g, '_')}-${stamp}.log"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    req.raw.on('close', () => abort.abort());
    const needle = query.text?.toLowerCase();
    try {
      for await (const l of lines) {
        if (needle && !l.text.toLowerCase().includes(needle)) continue;
        if (query.minLevel) {
          const level = logLevel(l.text);
          if (!level || (query.minLevel === 'error' ? level !== 'error' : level !== 'error' && level !== 'warn')) continue;
        }
        if (!res.write(`${l.t ?? ''} ${l.stream === 'stderr' ? '[stderr] ' : ''}${l.text}\n`)) await new Promise((r) => res.once('drain', r));
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') res.write(`\n[Berlina: the download stopped: ${(err as Error).message}]\n`);
    } finally {
      res.end();
    }
  });

  // Live logs as server-sent events. Starts after the lines the page already has (since = now).
  admin.get('/docker/containers/:id/logs/stream', async (req: FastifyRequest, reply) => {
    const { id } = req.params as { id: string };
    if (!CONTAINER_ID.test(id)) return reply.code(400).send({ error: 'Bad container id.' });
    if (openStreams >= MAX_STREAMS) return reply.code(429).send({ error: 'Too many live log views are open. Close one and try again.' });
    const abort = new AbortController();
    let lines: AsyncGenerator<import('./docker.ts').LogLine>;
    try {
      lines = await containerLogs(id, { tail: 0, follow: true, since: Math.floor(Date.now() / 1000), signal: abort.signal });
    } catch (err) {
      return sendDockerError(reply, err);
    }
    openStreams++;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
      'Content-Security-Policy': "default-src 'none'",
    });
    res.write(': connected\n\n');
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000); // keeps Cloudflare and NPM from closing it
    const close = () => {
      clearInterval(ping);
      abort.abort();
    };
    req.raw.on('close', close);
    try {
      for await (const line of lines) res.write(`data: ${JSON.stringify({ ...line, level: logLevel(line.text) })}\n\n`);
      res.write('event: end\ndata: {}\n\n'); // the container stopped
    } catch (err) {
      if ((err as Error).name !== 'AbortError') res.write(`event: failure\ndata: ${JSON.stringify({ error: (err as Error).message })}\n\n`);
    } finally {
      openStreams--;
      close();
      res.end();
    }
  });

  // Networks, and how full Docker's automatic address pools are (they ran out on 2026-11-27).
  admin.get('/docker/networks', async (req, reply) => {
    try {
      const networks = await listNetworks((req.query as { fresh?: string }).fresh === '1');
      // Colima's own network: where host.docker.internal lives (a /24). Docker skips pool pieces that overlap it.
      const host = await lookup('host.docker.internal', { family: 4 }).catch(() => null);
      const vmNetworks = host ? [`${host.address.split('.').slice(0, 3).join('.')}.0/24`] : [];
      return { at: Date.now(), networks, pools: addressPools(networks, vmNetworks), vmNetworks };
    } catch (err) {
      return sendDockerError(reply, err);
    }
  });

  admin.get('/docker/volumes', async (req, reply) => {
    try {
      const [v, binds] = await Promise.all([listVolumes((req.query as { fresh?: string }).fresh === '1'), listBinds()]);
      return { ...v, binds };
    } catch (err) {
      return sendDockerError(reply, err);
    }
  });

  admin.get('/docker/images/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!IMAGE_ID.test(id)) return reply.code(400).send({ error: 'Bad image id.' });
    try {
      return await imageDetail(id);
    } catch (err) {
      return sendDockerError(reply, err);
    }
  });

  admin.get('/docker/images', async (_req, reply) => {
    try {
      return { at: Date.now(), images: await listImages() };
    } catch (err) {
      return sendDockerError(reply, err);
    }
  });

  admin.get('/docker/df', async (req, reply) => {
    try {
      return await diskUsage((req.query as { fresh?: string }).fresh === '1');
    } catch (err) {
      return sendDockerError(reply, err);
    }
  });

  admin.delete('/docker/images/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!IMAGE_ID.test(id)) return reply.code(400).send({ error: 'Bad image id.' });
    const image = (await listImages().catch(() => [])).find((i) => i.id === id);
    const target = image?.tags[0] ?? id.slice(7, 19);
    if (image && image.usedBy.length) {
      return reply.code(409).send({ error: `In use by ${image.usedBy.join(', ')}. Remove those containers first.` });
    }
    try {
      await removeImage(id);
      audit({ actor: req.user!.username, ip: clientIp(req), action: 'image.remove', target, details: { id, size: image?.size } });
      return { ok: true };
    } catch (err) {
      audit({ actor: req.user!.username, ip: clientIp(req), action: 'image.remove', target, ok: false, details: { error: (err as Error).message } });
      return sendDockerError(reply, err);
    }
  });

  admin.post('/docker/images/prune-dangling', async (req, reply) => {
    try {
      const result = await pruneDanglingImages();
      audit({ actor: req.user!.username, ip: clientIp(req), action: 'image.prune', details: result });
      return result;
    } catch (err) {
      audit({ actor: req.user!.username, ip: clientIp(req), action: 'image.prune', ok: false, details: { error: (err as Error).message } });
      return sendDockerError(reply, err);
    }
  });
}
