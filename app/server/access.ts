// The proxy's access logs: who visits each site, what they ask for, and what the proxy answered.
// Berlina's Caddy writes one JSON file per site into its caddy_logs volume; with Nginx Proxy Manager, Berlina mounts
// only the `logs` folder of NPM's proxy_data volume. Both read-only (never a database or certificates).
// Every 30 s it reads what was added to each access log since last time; the first time, it also reads the gzipped
// weeks logrotate keeps. Lines are kept 14 days, per-minute counts 90 days, in /data/access.sqlite.
//
// Files and formats (NPM 2.x):
//   proxy-host-<id>_access.log        "proxy":    [time] cache upstream_status status - METHOD scheme host "uri" [Client ip] [Length n] [Gzip r] [Sent-to server] "ua" "referer"
//   redirection-host-<id>_access.log  "standard": [time] status - METHOD scheme host "uri" [Client ip] [Length n] [Gzip r] "ua" "referer"
//   default-host_access.log, fallback_access.log: nginx "combined"
// Caddy (scripts/config.mjs): caddy-<site>_access.log, one JSON object per line ("handled request"); it rolls a file
// over at 50 MB into caddy-<site>_access-<time>.log, gzipped a moment later.
// logrotate (weekly, `compress`, no delaycompress) renames access.log to access.log.1.gz and creates a new file, so
// the end of a file Berlina had half read is the start of the new .1.gz.
import { createReadStream, mkdirSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { createGunzip } from 'node:zlib';

const KEEP_LINES = 14 * 86400;
const KEEP_MINUTES = 90 * 86400;
export const SITE_KEY = /^((proxy|redirection|dead)-host-\d+|default-host|fallback|caddy-[a-z0-9-]+)$/;
const FILE = /^((?:proxy|redirection|dead)-host-\d+|default-host|fallback)_access\.log(?:\.(\d+)\.gz)?$/;
const CADDY_FILE = /^(caddy-[a-z0-9-]+)_access(?:-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}))?\.log(\.gz)?$/;

/** A file of the logs folder: its site, and for a rolled-over one how recent it is (bigger is newer) and whether it's gzipped. */
export function logFile(name: string): { site: string; rotated: null | { newer: number; gz: boolean } } | null {
  let m = FILE.exec(name);
  if (m) return { site: m[1]!, rotated: m[2] ? { newer: -Number(m[2]), gz: true } : null };
  m = CADDY_FILE.exec(name);
  if (!m || (!m[2] && m[3])) return null;
  if (!m[2]) return { site: m[1]!, rotated: null };
  const [d, t] = m[2].split('T') as [string, string];
  return { site: m[1]!, rotated: { newer: Date.parse(`${d}T${t.replace(/-/g, ':').replace(/:(\d{3})$/, '.$1')}Z`), gz: !!m[3] } };
}

export interface Request {
  t: number; // unix seconds
  site: string; // proxy-host-13…
  host: string; // the domain asked for
  method: string;
  path: string;
  status: number;
  bytes: number;
  ip: string;
  ua: string;
  referer: string;
  upstream: string | null; // where NPM sent it (a container name, host.docker.internal…)
  upstreamStatus: string | null;
  cache: string | null;
}

const MONTHS: Record<string, number> = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };

/** "27/Nov/2026:17:38:10 +0000" -> unix seconds */
export function parseTime(s: string): number | null {
  const m = /^(\d{2})\/(\w{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(s);
  if (!m || MONTHS[m[2]!] === undefined) return null;
  const utc = Date.UTC(Number(m[3]), MONTHS[m[2]!]!, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) / 1000;
  const offset = (Number(m[8]) * 60 + Number(m[9])) * 60 * (m[7] === '+' ? 1 : -1);
  return utc - offset;
}

const Q = '"((?:[^"\\\\]|\\\\.)*)"'; // a quoted field; nginx escapes quotes inside as \x22
const PROXY = new RegExp(
  `^\\[([^\\]]+)\\] (\\S+) (\\S+(?:, \\S+)*) (\\d{3}) - (\\S+) (\\S+) (\\S+) ${Q} \\[Client ([^\\]]+)\\] \\[Length (\\d+)\\] \\[Gzip [^\\]]*\\] \\[Sent-to ([^\\]]*)\\] ${Q} ${Q}`,
);
const STANDARD = new RegExp(`^\\[([^\\]]+)\\] (\\d{3}) - (\\S+) (\\S+) (\\S+) ${Q} \\[Client ([^\\]]+)\\] \\[Length (\\d+)\\] \\[Gzip [^\\]]*\\] ${Q} ${Q}`);
// The request field can be garbage (TLS handshakes sent to port 80, "MGLNDD_IP_80" probes): take it whole.
const COMBINED = new RegExp(`^(\\S+) \\S+ \\S+ \\[([^\\]]+)\\] ${Q} (\\d{3}) (\\d+|-) ${Q} ${Q}`);

const unescape = (s: string) => s.replace(/\\x([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
const dash = (s: string | undefined) => (s === undefined || s === '-' ? null : s);

const first = (h: unknown): string => (Array.isArray(h) && typeof h[0] === 'string' ? h[0] : '');

/** A Caddy access log line (JSON) -> a request. */
function parseCaddyLine(line: string, site: string): Request | null {
  let o: { ts?: unknown; status?: unknown; size?: unknown; request?: Record<string, unknown> };
  try {
    o = JSON.parse(line) as typeof o;
  } catch {
    return null;
  }
  const rq = o.request;
  if (typeof o.ts !== 'number' || typeof o.status !== 'number' || !rq || typeof rq !== 'object') return null;
  const headers = (rq.headers ?? {}) as Record<string, unknown>;
  return {
    t: Math.floor(o.ts),
    site,
    cache: null,
    upstreamStatus: null,
    status: o.status,
    method: typeof rq.method === 'string' ? rq.method : '-',
    host: typeof rq.host === 'string' ? rq.host : '',
    path: typeof rq.uri === 'string' ? rq.uri : '',
    // client_ip is the visitor behind a trusted proxy (Cloudflare); remote_ip the address that connected.
    ip: typeof rq.client_ip === 'string' && rq.client_ip ? rq.client_ip : typeof rq.remote_ip === 'string' ? rq.remote_ip : '',
    bytes: typeof o.size === 'number' ? o.size : 0,
    ua: first(headers['User-Agent']),
    referer: first(headers['Referer']),
    upstream: null,
  };
}

/** One log line -> a request, or null for lines it doesn't recognise. */
export function parseLine(line: string, site: string): Request | null {
  if (line.startsWith('{')) return parseCaddyLine(line, site);
  let m = PROXY.exec(line);
  if (m) {
    const t = parseTime(m[1]!);
    if (t == null) return null;
    return {
      t,
      site,
      cache: dash(m[2]),
      upstreamStatus: dash(m[3]),
      status: Number(m[4]),
      method: m[5]!,
      host: m[7]!,
      path: unescape(m[8]!),
      ip: m[9]!,
      bytes: Number(m[10]),
      upstream: dash(m[11]) ?? null,
      ua: unescape(m[12]!),
      referer: unescape(m[13]!),
    };
  }
  m = STANDARD.exec(line);
  if (m) {
    const t = parseTime(m[1]!);
    if (t == null) return null;
    return { t, site, cache: null, upstreamStatus: null, status: Number(m[2]), method: m[3]!, host: m[5]!, path: unescape(m[6]!), ip: m[7]!, bytes: Number(m[8]), upstream: null, ua: unescape(m[9]!), referer: unescape(m[10]!) };
  }
  m = COMBINED.exec(line);
  if (m) {
    const t = parseTime(m[2]!);
    if (t == null) return null;
    const req = /^([A-Z]{3,10}) (\S+)/.exec(m[3]!);
    return {
      t,
      site,
      cache: null,
      upstreamStatus: null,
      status: Number(m[4]),
      method: req ? req[1]! : '-',
      host: '',
      path: req ? unescape(req[2]!) : unescape(m[3]!).replace(/[^\x20-\x7e]/g, '?').slice(0, 200),
      ip: m[1]!,
      bytes: m[5] === '-' ? 0 : Number(m[5]),
      upstream: null,
      ua: unescape(m[7]!),
      referer: unescape(m[6]!),
    };
  }
  return null;
}

// ---------------------------------------------------------------- database

export function openAccessDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS requests (
      t INTEGER NOT NULL, site TEXT NOT NULL, host TEXT, method TEXT, path TEXT, status INTEGER, bytes INTEGER,
      ip TEXT, ua TEXT, referer TEXT, upstream TEXT, upstream_status TEXT, cache TEXT
    );
    CREATE INDEX IF NOT EXISTS requests_site_t ON requests(site, t);
    CREATE INDEX IF NOT EXISTS requests_t ON requests(t);
    CREATE TABLE IF NOT EXISTS minutes (
      site TEXT NOT NULL, t INTEGER NOT NULL,
      s2 INTEGER NOT NULL DEFAULT 0, s3 INTEGER NOT NULL DEFAULT 0, s4 INTEGER NOT NULL DEFAULT 0, s5 INTEGER NOT NULL DEFAULT 0,
      other INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (site, t)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS minutes_t ON minutes(t);
    CREATE TABLE IF NOT EXISTS sites (
      site TEXT PRIMARY KEY, hosts TEXT NOT NULL DEFAULT '[]', upstream TEXT, last_seen INTEGER
    );
    CREATE TABLE IF NOT EXISTS files (
      site TEXT PRIMARY KEY, inode INTEGER NOT NULL, offset INTEGER NOT NULL
    );`);
  return db;
}

class Writer {
  private insert: StatementSync;
  private minute: StatementSync;
  private pending: Request[] = [];
  private seen = new Map<string, { hosts: Set<string>; upstream: string | null; last: number }>();
  private db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.insert = db.prepare(
      `INSERT INTO requests (t, site, host, method, path, status, bytes, ip, ua, referer, upstream, upstream_status, cache)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.minute = db.prepare(
      `INSERT INTO minutes (site, t, s2, s3, s4, s5, other, bytes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (site, t) DO UPDATE SET s2 = s2 + excluded.s2, s3 = s3 + excluded.s3, s4 = s4 + excluded.s4,
         s5 = s5 + excluded.s5, other = other + excluded.other, bytes = bytes + excluded.bytes`,
    );
  }

  add(r: Request): void {
    this.pending.push(r);
    const s = this.seen.get(r.site) ?? { hosts: new Set<string>(), upstream: null, last: 0 };
    if (r.host) s.hosts.add(r.host);
    if (r.upstream) s.upstream = r.upstream;
    s.last = Math.max(s.last, r.t);
    this.seen.set(r.site, s);
  }

  get size(): number {
    return this.pending.length;
  }

  flush(nowSec: number): void {
    if (!this.pending.length && !this.seen.size) return;
    const minutes = new Map<string, number[]>();
    for (const r of this.pending) {
      const key = `${r.site}\n${Math.floor(r.t / 60) * 60}`;
      const m = minutes.get(key) ?? [0, 0, 0, 0, 0, 0];
      const cls = Math.floor(r.status / 100);
      m[cls >= 2 && cls <= 5 ? cls - 2 : 4]!++;
      m[5]! += r.bytes;
      minutes.set(key, m);
    }
    this.db.exec('BEGIN');
    try {
      for (const r of this.pending) {
        if (r.t < nowSec - KEEP_LINES) continue;
        this.insert.run(r.t, r.site, r.host, r.method, r.path.slice(0, 2000), r.status, r.bytes, r.ip, r.ua.slice(0, 500), r.referer.slice(0, 500), r.upstream, r.upstreamStatus, r.cache);
      }
      for (const [key, m] of minutes) {
        const [site, t] = key.split('\n') as [string, string];
        if (Number(t) < nowSec - KEEP_MINUTES) continue;
        this.minute.run(site, Number(t), m[0]!, m[1]!, m[2]!, m[3]!, m[4]!, m[5]!);
      }
      for (const [site, s] of this.seen) {
        const row = this.db.prepare('SELECT hosts FROM sites WHERE site = ?').get(site) as { hosts: string } | undefined;
        const hosts = [...new Set([...(row ? (JSON.parse(row.hosts) as string[]) : []), ...s.hosts])].slice(0, 20);
        this.db
          .prepare(
            `INSERT INTO sites (site, hosts, upstream, last_seen) VALUES (?, ?, ?, ?)
             ON CONFLICT (site) DO UPDATE SET hosts = excluded.hosts, upstream = coalesce(excluded.upstream, upstream), last_seen = max(coalesce(last_seen, 0), excluded.last_seen)`,
          )
          .run(site, JSON.stringify(hosts), s.upstream, s.last);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    this.pending = [];
    this.seen.clear();
  }
}

// ---------------------------------------------------------------- reading the files

async function readLines(path: string, gz: boolean, skipBytes: number, onLine: (line: string) => Promise<void> | void): Promise<number> {
  // For plain files we start at the offset; for .gz files we skip the first bytes of the decompressed text.
  const raw = createReadStream(path, gz ? {} : { start: skipBytes });
  let source: NodeJS.ReadableStream = raw;
  let consumed = gz ? 0 : skipBytes;
  if (gz) {
    const gunzip = createGunzip();
    raw.pipe(gunzip);
    source = gunzip;
  }
  let skip = gz ? skipBytes : 0;
  // Count bytes ourselves so the offset we store is exact, including a last line without its newline (not read yet).
  const rl = createInterface({ input: source, crlfDelay: Infinity });
  for await (const line of rl) {
    const len = Buffer.byteLength(line) + 1;
    if (skip > 0) {
      skip -= len;
      consumed += len;
      continue;
    }
    consumed += len;
    await onLine(line);
  }
  return consumed;
}

export interface IndexerOptions {
  dir: string;
  dbPath: string;
  log?: { warn: (obj: object, msg: string) => void; info: (obj: object, msg: string) => void };
}

export class AccessIndexer {
  readonly db: DatabaseSync;
  private writer: Writer;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  lastRun = { at: 0, ms: 0, lines: 0, error: null as string | null };
  private opts: IndexerOptions;

  constructor(opts: IndexerOptions) {
    this.opts = opts;
    this.db = openAccessDb(opts.dbPath);
    this.writer = new Writer(this.db);
  }

  start(intervalMs = 30_000): void {
    const tick = () => {
      if (this.running) return;
      this.running = true;
      this.run()
        .catch((err: Error) => {
          this.lastRun.error = err.message;
          this.opts.log?.warn({ err: err.message }, 'access log indexing failed');
        })
        .finally(() => {
          this.running = false;
        });
    };
    tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** One pass over every access log. */
  async run(nowSec = Math.floor(Date.now() / 1000)): Promise<number> {
    const started = Date.now();
    let names: string[];
    try {
      names = await readdir(this.opts.dir);
    } catch (err) {
      throw new Error(`cannot read the proxy's logs folder (${(err as Error).message})`);
    }
    const sites = new Map<string, { live: boolean; rotated: Array<{ name: string; newer: number; gz: boolean }> }>();
    for (const n of names) {
      const f = logFile(n);
      if (!f) continue;
      const e = sites.get(f.site) ?? { live: false, rotated: [] };
      if (f.rotated) e.rotated.push({ name: n, ...f.rotated });
      else e.live = true;
      sites.set(f.site, e);
    }
    let lines = 0;
    const onLine = async (site: string, line: string) => {
      const r = parseLine(line, site);
      if (!r) return;
      this.writer.add(r);
      lines++;
      if (this.writer.size >= 5000) {
        this.writer.flush(nowSec);
        await new Promise((res) => setImmediate(res)); // let requests in between batches
      }
    };
    for (const [site, e] of sites) {
      if (!e.live) continue;
      const livePath = join(this.opts.dir, `${site}_access.log`);
      const st = await stat(livePath).catch(() => null);
      if (!st) continue;
      const known = this.db.prepare('SELECT inode, offset FROM files WHERE site = ?').get(site) as { inode: number; offset: number } | undefined;
      let offset = 0;
      e.rotated.sort((a, b) => a.newer - b.newer); // oldest first
      if (!known) {
        // First time: the kept weeks, oldest first, then the live file.
        for (const r of e.rotated) await readLines(join(this.opts.dir, r.name), r.gz, 0, (l) => onLine(site, l));
      } else if (known.inode !== st.ino || st.size < known.offset) {
        // Rotated since last time: finish the old file from the newest rolled-over one (NPM's .1.gz), then the new
        // one from the start.
        const last = e.rotated.at(-1);
        if (last) await readLines(join(this.opts.dir, last.name), last.gz, known.offset, (l) => onLine(site, l));
      } else {
        offset = known.offset;
      }
      if (st.size > offset) {
        // Read only whole lines: stop at the last newline so a line being written isn't cut in two.
        const end = await lastNewline(livePath, offset, st.size);
        if (end > offset) {
          const stream = createReadStream(livePath, { start: offset, end: end - 1 });
          const rl = createInterface({ input: stream, crlfDelay: Infinity });
          for await (const line of rl) await onLine(site, line);
          offset = end;
        }
      }
      this.writer.flush(nowSec);
      this.db.prepare('INSERT INTO files (site, inode, offset) VALUES (?, ?, ?) ON CONFLICT (site) DO UPDATE SET inode = excluded.inode, offset = excluded.offset').run(site, st.ino, offset);
    }
    this.writer.flush(nowSec);
    this.prune(nowSec);
    this.lastRun = { at: Date.now(), ms: Date.now() - started, lines, error: null };
    if (lines > 20_000) this.opts.log?.info({ lines, ms: this.lastRun.ms }, 'access logs indexed');
    return lines;
  }

  private lastPrune = 0;
  prune(nowSec: number): void {
    if (nowSec - this.lastPrune < 3600) return;
    this.lastPrune = nowSec;
    this.db.prepare('DELETE FROM requests WHERE t < ?').run(nowSec - KEEP_LINES);
    this.db.prepare('DELETE FROM minutes WHERE t < ?').run(nowSec - KEEP_MINUTES);
  }
}

/** The position just after the last newline between start and size (0 if none). */
async function lastNewline(path: string, start: number, size: number): Promise<number> {
  const fh = await open(path, 'r');
  try {
    const chunk = 64 * 1024;
    for (let pos = size; pos > start; pos -= chunk) {
      const from = Math.max(start, pos - chunk);
      const buf = Buffer.alloc(pos - from);
      await fh.read(buf, 0, buf.length, from);
      const i = buf.lastIndexOf(0x0a);
      if (i >= 0) return from + i + 1;
    }
    return start;
  } finally {
    await fh.close();
  }
}

// ---------------------------------------------------------------- queries

export interface SiteSummary {
  site: string;
  hosts: string[];
  upstream: string | null;
  lastSeen: number | null;
  requests: number;
  s2: number;
  s3: number;
  s4: number;
  s5: number;
  bytes: number;
}

export function siteSummaries(db: DatabaseSync, from: number, to: number): SiteSummary[] {
  const rows = db
    .prepare(
      `SELECT s.site, s.hosts, s.upstream, s.last_seen AS lastSeen,
              coalesce(sum(m.s2 + m.s3 + m.s4 + m.s5 + m.other), 0) AS requests,
              coalesce(sum(m.s2), 0) AS s2, coalesce(sum(m.s3), 0) AS s3, coalesce(sum(m.s4), 0) AS s4, coalesce(sum(m.s5), 0) AS s5,
              coalesce(sum(m.bytes), 0) AS bytes
       FROM sites s LEFT JOIN minutes m ON m.site = s.site AND m.t >= ? AND m.t <= ?
       GROUP BY s.site ORDER BY requests DESC`,
    )
    .all(from, to) as unknown as Array<Omit<SiteSummary, 'hosts'> & { hosts: string }>;
  return rows.map((r) => ({ ...r, hosts: JSON.parse(r.hosts) as string[] }));
}

/** Requests per bucket by status class, for one site or all; buckets sized so there are at most ~360. */
export function requestSeries(db: DatabaseSync, site: string | null, from: number, to: number) {
  const steps = [60, 300, 900, 3600, 3 * 3600, 6 * 3600];
  const step = steps.find((s) => (to - from) / s <= 360) ?? 86400;
  const rows = db
    .prepare(
      `SELECT (t / ${step}) * ${step} AS b, sum(s2) s2, sum(s3) s3, sum(s4) s4, sum(s5) s5, sum(other) other, sum(bytes) bytes
       FROM minutes WHERE t >= ? AND t <= ? ${site ? 'AND site = ?' : ''} GROUP BY b ORDER BY b`,
    )
    .all(...(site ? [from, to, site] : [from, to])) as unknown as Array<{ b: number; s2: number; s3: number; s4: number; s5: number; other: number; bytes: number }>;
  // Every bucket, including empty ones (zero requests is a value, not a gap).
  const out = { step, t: [] as number[], s2: [] as number[], s3: [] as number[], s4: [] as number[], s5: [] as number[], bytes: [] as number[] };
  const byT = new Map(rows.map((r) => [r.b, r]));
  for (let b = Math.floor(from / step) * step; b <= to; b += step) {
    const r = byT.get(b);
    out.t.push(b);
    out.s2.push(r?.s2 ?? 0);
    out.s3.push(r?.s3 ?? 0);
    out.s4.push((r?.s4 ?? 0) + (r?.other ?? 0));
    out.s5.push(r?.s5 ?? 0);
    out.bytes.push(r?.bytes ?? 0);
  }
  return out;
}

export type TopBy = 'path' | 'ip' | 'ua' | 'referer' | 'status' | 'host';
const TOP_COLUMN: Record<TopBy, string> = { path: 'path', ip: 'ip', ua: 'ua', referer: 'referer', status: 'status', host: 'host' };

export interface RequestFilter {
  site?: string | null;
  from: number;
  to: number;
  status?: string; // 2xx … 5xx, or an exact code
  ip?: string;
  path?: string; // substring
  method?: string;
  upstream?: string;
}

function where(f: RequestFilter): { sql: string; args: Array<string | number> } {
  const parts = ['t >= ?', 't <= ?'];
  const args: Array<string | number> = [f.from, f.to];
  if (f.site) {
    parts.push('site = ?');
    args.push(f.site);
  }
  if (f.status) {
    const cls = /^([1-5])xx$/.exec(f.status);
    if (cls) {
      parts.push('status >= ? AND status < ?');
      args.push(Number(cls[1]) * 100, Number(cls[1]) * 100 + 100);
    } else if (/^\d{3}$/.test(f.status)) {
      parts.push('status = ?');
      args.push(Number(f.status));
    }
  }
  if (f.ip) {
    parts.push('ip = ?');
    args.push(f.ip);
  }
  if (f.path) {
    parts.push("instr(lower(path), lower(?)) > 0");
    args.push(f.path);
  }
  if (f.method) {
    parts.push('method = ?');
    args.push(f.method.toUpperCase());
  }
  if (f.upstream) {
    parts.push('upstream = ?');
    args.push(f.upstream);
  }
  return { sql: parts.join(' AND '), args };
}

export function topValues(db: DatabaseSync, f: RequestFilter, by: TopBy, limit = 15): Array<{ value: string; count: number; errors: number }> {
  const w = where(f);
  const col = TOP_COLUMN[by];
  return db
    .prepare(`SELECT ${col} AS value, count(*) AS count, sum(status >= 400) AS errors FROM requests WHERE ${w.sql} GROUP BY ${col} ORDER BY count DESC LIMIT ?`)
    .all(...w.args, limit)
    .map((r) => ({ ...(r as { value: string | number; count: number; errors: number }), value: String((r as { value: unknown }).value ?? '') }));
}

export function listRequests(db: DatabaseSync, f: RequestFilter, limit = 300) {
  const w = where(f);
  const rows = db
    .prepare(
      `SELECT t, site, host, method, path, status, bytes, ip, ua, referer, upstream, upstream_status AS upstreamStatus, cache
       FROM requests WHERE ${w.sql} ORDER BY t DESC LIMIT ?`,
    )
    .all(...w.args, limit);
  const total = (db.prepare(`SELECT count(*) AS n FROM requests WHERE ${w.sql}`).get(...w.args) as { n: number }).n;
  return { requests: rows, total };
}

/** The last lines of a site's NPM error log (nginx's own complaints: upstream down, timeouts, forbidden…). */
export async function errorLogTail(dir: string, site: string, lines: number): Promise<string[]> {
  if (!SITE_KEY.test(site)) return [];
  const path = join(dir, `${site}_error.log`);
  const st = await stat(path).catch(() => null);
  if (!st) return [];
  const want = Math.min(lines, 2000);
  const fh = await open(path, 'r');
  try {
    const size = Math.min(st.size, 2 * 1024 * 1024);
    const buf = Buffer.alloc(size);
    await fh.read(buf, 0, size, st.size - size);
    const all = buf.toString('utf8').split('\n').filter(Boolean);
    return (st.size > size ? all.slice(1) : all).slice(-want);
  } finally {
    await fh.close();
  }
}

let shared: AccessIndexer | undefined;
export function setAccessIndexer(i: AccessIndexer): void {
  shared = i;
}
export function accessIndexer(): AccessIndexer | undefined {
  return shared;
}
