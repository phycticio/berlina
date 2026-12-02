// Resource history: every 10 s Berlina samples each running container (one-shot stats through the socket proxy)
// and the Colima VM (/proc inside this container is the VM's), and keeps the samples in their own SQLite file.
//   10-second samples are kept 6 hours, 1-minute rollups 7 days, 15-minute rollups 90 days.
// Series are keyed by container NAME, so a container recreated by compose keeps its history.
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { listContainers, rawStats, type RawStats } from './docker.ts';

export const VM = '@vm'; // the series of the whole Colima VM
export const RESOLUTIONS = [10, 60, 900] as const;
export type Resolution = (typeof RESOLUTIONS)[number];
const KEEP_SECONDS: Record<Resolution, number> = { 10: 6 * 3600, 60: 7 * 86400, 900: 90 * 86400 };

/** One point of a series. Rates are per second. For the VM, `pids` is unused and `load1` is set. */
export interface Sample {
  cpu: number | null; // % of one CPU (200 = two full CPUs)
  mem: number; // bytes, page cache left out like `docker stats`
  memLimit: number; // the container's limit, or the VM's memory when it has none
  netRx: number | null;
  netTx: number | null;
  blkRead: number | null;
  blkWrite: number | null;
  pids: number | null;
  load1?: number | null;
}

export interface LatestStats extends Sample {
  id: string;
  name: string;
}

// ---------------------------------------------------------------- database

export function openMetricsDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS samples (
      res       INTEGER NOT NULL,   -- 10, 60 or 900 seconds
      name      TEXT    NOT NULL,   -- container name, or '@vm'
      t         INTEGER NOT NULL,   -- unix seconds, start of the bucket
      cpu       REAL,               -- average
      cpu_max   REAL,
      mem       INTEGER,            -- average
      mem_max   INTEGER,
      mem_limit INTEGER,
      net_rx    REAL,
      net_tx    REAL,
      blk_read  REAL,
      blk_write REAL,
      pids      INTEGER,            -- max
      load1     REAL,
      PRIMARY KEY (res, name, t)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS samples_res_t ON samples(res, t);`);
  return db;
}

/** Turns raw samples into 1-minute rows, and 1-minute rows into 15-minute rows, for every bucket that is complete. */
export function rollup(db: DatabaseSync, nowSec: number): void {
  for (const [from, to] of [
    [10, 60],
    [60, 900],
  ] as const) {
    const last = (db.prepare('SELECT max(t) AS t FROM samples WHERE res = ?').get(to) as { t: number | null }).t;
    const first = (db.prepare('SELECT min(t) AS t FROM samples WHERE res = ?').get(from) as { t: number | null }).t;
    if (first == null) continue;
    const start = last == null ? Math.floor(first / to) * to : last + to;
    const end = Math.floor(nowSec / to) * to; // only buckets that have ended
    if (end <= start) continue;
    // `to` is one of our constants, written into the SQL: node:sqlite binds numbers as REAL, and t / 60.0 would not
    // group by minute.
    db.prepare(
      `INSERT OR IGNORE INTO samples (res, name, t, cpu, cpu_max, mem, mem_max, mem_limit, net_rx, net_tx, blk_read, blk_write, pids, load1)
       SELECT ${to}, name, (t / ${to}) * ${to}, avg(cpu), max(cpu_max), CAST(avg(mem) AS INTEGER), max(mem_max), max(mem_limit),
              avg(net_rx), avg(net_tx), avg(blk_read), avg(blk_write), max(pids), avg(load1)
       FROM samples WHERE res = ${from} AND t >= ? AND t < ? GROUP BY name, t / ${to}`,
    ).run(start, end);
  }
}

export function prune(db: DatabaseSync, nowSec: number): void {
  for (const res of RESOLUTIONS) db.prepare('DELETE FROM samples WHERE res = ? AND t < ?').run(res, nowSec - KEEP_SECONDS[res]);
}

export interface Series {
  t: number[];
  cpu: Array<number | null>;
  cpuMax: Array<number | null>;
  mem: Array<number | null>;
  memMax: Array<number | null>;
  memLimit: Array<number | null>;
  netRx: Array<number | null>;
  netTx: Array<number | null>;
  blkRead: Array<number | null>;
  blkWrite: Array<number | null>;
  pids: Array<number | null>;
  load1: Array<number | null>;
}

/** The finest resolution that still covers the range with a sensible number of points. */
export function pickResolution(rangeSec: number): Resolution {
  if (rangeSec <= 3 * 3600) return 10;
  if (rangeSec <= 2 * 86400) return 60;
  return 900;
}

interface Row {
  name: string;
  t: number;
  cpu: number | null;
  cpu_max: number | null;
  mem: number | null;
  mem_max: number | null;
  mem_limit: number | null;
  net_rx: number | null;
  net_tx: number | null;
  blk_read: number | null;
  blk_write: number | null;
  pids: number | null;
  load1: number | null;
}

export function querySeries(db: DatabaseSync, names: string[], from: number, to: number, res: Resolution): Record<string, Series> {
  const out: Record<string, Series> = {};
  const stmt = db.prepare('SELECT * FROM samples WHERE res = ? AND name = ? AND t >= ? AND t <= ? ORDER BY t');
  for (const name of names) {
    const s: Series = { t: [], cpu: [], cpuMax: [], mem: [], memMax: [], memLimit: [], netRx: [], netTx: [], blkRead: [], blkWrite: [], pids: [], load1: [] };
    for (const r of stmt.all(res, name, from, to) as unknown as Row[]) {
      s.t.push(r.t);
      s.cpu.push(r.cpu);
      s.cpuMax.push(r.cpu_max);
      s.mem.push(r.mem);
      s.memMax.push(r.mem_max);
      s.memLimit.push(r.mem_limit);
      s.netRx.push(r.net_rx);
      s.netTx.push(r.net_tx);
      s.blkRead.push(r.blk_read);
      s.blkWrite.push(r.blk_write);
      s.pids.push(r.pids);
      s.load1.push(r.load1);
    }
    out[name] = s;
  }
  return out;
}

export interface Usage {
  name: string;
  cpuAvg: number | null;
  cpuMax: number | null;
  memAvg: number | null;
  memMax: number | null;
  memLimit: number | null;
  netRx: number | null; // average rate over the range
  netTx: number | null;
  blkRead: number | null;
  blkWrite: number | null;
  pidsMax: number | null;
}

/** Average and peak use of every container (not the VM) over a range: the "top consumers". */
export function usageSummary(db: DatabaseSync, from: number, to: number, res: Resolution): Usage[] {
  return db
    .prepare(
      `SELECT name, avg(cpu) AS cpuAvg, max(cpu_max) AS cpuMax, avg(mem) AS memAvg, max(mem_max) AS memMax, max(mem_limit) AS memLimit,
              avg(net_rx) AS netRx, avg(net_tx) AS netTx, avg(blk_read) AS blkRead, avg(blk_write) AS blkWrite, max(pids) AS pidsMax
       FROM samples WHERE res = ? AND t >= ? AND t <= ? AND name <> ? GROUP BY name`,
    )
    .all(res, from, to, VM) as unknown as Usage[];
}

// ---------------------------------------------------------------- sampling

interface Counters {
  at: number; // ms
  cpu: number;
  system: number;
  rx: number;
  tx: number;
  read: number;
  write: number;
}

const rate = (now: number, before: number | undefined, seconds: number) =>
  before === undefined || now < before || seconds <= 0 ? null : (now - before) / seconds;

function blkio(s: RawStats, op: 'read' | 'write'): number {
  return (s.blkio_stats?.io_service_bytes_recursive ?? []).filter((e) => e.op.toLowerCase() === op).reduce((sum, e) => sum + e.value, 0);
}

/** Turns one raw stats answer into a sample, using the previous counters of the same container for rates. */
export function toSample(s: RawStats, prev: Counters | undefined, atMs: number): { sample: Sample; counters: Counters } {
  const nets = Object.values(s.networks ?? {});
  const counters: Counters = {
    at: atMs,
    cpu: s.cpu_stats.cpu_usage.total_usage,
    system: s.cpu_stats.system_cpu_usage ?? 0,
    rx: nets.reduce((sum, n) => sum + n.rx_bytes, 0),
    tx: nets.reduce((sum, n) => sum + n.tx_bytes, 0),
    read: blkio(s, 'read'),
    write: blkio(s, 'write'),
  };
  const dt = prev ? (atMs - prev.at) / 1000 : 0;
  let cpu: number | null = null;
  if (prev && counters.system > prev.system && counters.cpu >= prev.cpu) {
    cpu = ((counters.cpu - prev.cpu) / (counters.system - prev.system)) * (s.cpu_stats.online_cpus ?? 1) * 100;
  }
  const usage = s.memory_stats.usage ?? 0;
  const inactive = s.memory_stats.stats?.inactive_file ?? 0;
  return {
    counters,
    sample: {
      cpu,
      mem: Math.max(0, usage - inactive),
      memLimit: s.memory_stats.limit ?? 0,
      netRx: rate(counters.rx, prev?.rx, dt),
      netTx: rate(counters.tx, prev?.tx, dt),
      blkRead: rate(counters.read, prev?.read, dt),
      blkWrite: rate(counters.write, prev?.write, dt),
      pids: s.pids_stats?.current ?? null,
    },
  };
}

interface VmCounters {
  busy: number;
  total: number;
}

/** The VM's CPU, memory and load, from /proc (not namespaced in this container). */
export function readVm(procDir: string, prev: VmCounters | undefined): { sample: Sample; counters: VmCounters; cpus: number } {
  const stat = readFileSync(`${procDir}/stat`, 'utf8');
  const fields = (/^cpu\s+(.+)$/m.exec(stat)?.[1] ?? '').trim().split(/\s+/).map(Number);
  // user nice system idle iowait irq softirq steal (guest time is already inside user)
  const total = fields.slice(0, 8).reduce((a, b) => a + (b || 0), 0);
  const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
  const cpus = (stat.match(/^cpu\d+ /gm) ?? []).length || 1;
  const counters = { busy: total - idle, total };
  const cpu = prev && total > prev.total ? ((counters.busy - prev.busy) / (total - prev.total)) * cpus * 100 : null;
  const meminfo = readFileSync(`${procDir}/meminfo`, 'utf8');
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(meminfo)?.[1] ?? 0) * 1024;
  const memTotal = kb('MemTotal');
  const load1 = Number(readFileSync(`${procDir}/loadavg`, 'utf8').split(' ')[0]);
  return {
    counters,
    cpus,
    sample: { cpu, mem: Math.max(0, memTotal - kb('MemAvailable')), memLimit: memTotal, netRx: null, netTx: null, blkRead: null, blkWrite: null, pids: null, load1 },
  };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

export interface CollectorOptions {
  dbPath: string;
  procDir: string;
  intervalMs?: number;
  log?: { warn: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
}

/** Samples, stores, rolls up and prunes. One per process. */
export class Collector {
  readonly db: DatabaseSync;
  private insert: StatementSync;
  private counters = new Map<string, Counters>(); // by container id
  private vmCounters: VmCounters | undefined;
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private lastMaintenance = 0;
  latest: { at: number; vm: Sample | null; vmCpus: number; containers: Record<string, LatestStats> } = { at: 0, vm: null, vmCpus: 0, containers: {} };
  lastSweepMs = 0;

  private opts: CollectorOptions;

  constructor(opts: CollectorOptions) {
    this.opts = opts;
    this.db = openMetricsDb(opts.dbPath);
    this.insert = this.db.prepare(
      `INSERT OR REPLACE INTO samples (res, name, t, cpu, cpu_max, mem, mem_max, mem_limit, net_rx, net_tx, blk_read, blk_write, pids, load1)
       VALUES (10, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  start(): void {
    const interval = this.opts.intervalMs ?? 10_000;
    const tick = () => {
      // Aligned to the interval, so every container's sample lands in the same bucket.
      this.timer = setTimeout(tick, interval - (Date.now() % interval));
      this.timer.unref();
      if (this.running) return; // the previous sweep is still going: skip this one
      this.running = true;
      this.sweep()
        .catch((err: Error) => this.opts.log?.error({ err }, 'metrics sweep failed'))
        .finally(() => {
          this.running = false;
        });
    };
    this.timer = setTimeout(tick, interval - (Date.now() % interval));
    this.timer.unref();
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  async sweep(): Promise<void> {
    const started = Date.now();
    const t = Math.floor(started / 10_000) * 10;
    const running = (await listContainers()).filter((c) => c.state === 'running');
    const results = await mapLimit(running, 8, async (c) => {
      const raw = await rawStats(c.id).catch(() => null);
      if (!raw || !raw.cpu_stats) return null;
      const atMs = Date.now();
      const { sample, counters } = toSample(raw, this.counters.get(c.id), atMs);
      this.counters.set(c.id, counters);
      return { id: c.id, name: c.name, ...sample } satisfies LatestStats;
    });
    let vm: Sample | null = null;
    let vmCpus = 0;
    try {
      const r = readVm(this.opts.procDir, this.vmCounters);
      this.vmCounters = r.counters;
      vm = r.sample;
      vmCpus = r.cpus;
    } catch (err) {
      this.opts.log?.warn({ err }, 'cannot read the VM totals from /proc');
    }

    const containers: Record<string, LatestStats> = {};
    this.db.exec('BEGIN');
    try {
      for (const s of results) {
        if (!s) continue;
        containers[s.id] = s;
        // The first sample of a container has no CPU or rates yet; storing it would draw a false gap or zero.
        if (s.cpu == null) continue;
        this.insert.run(s.name, t, s.cpu, s.cpu, s.mem, s.mem, s.memLimit, s.netRx, s.netTx, s.blkRead, s.blkWrite, s.pids, null);
      }
      if (vm && vm.cpu != null) this.insert.run(VM, t, vm.cpu, vm.cpu, vm.mem, vm.mem, vm.memLimit, null, null, null, null, null, vm.load1 ?? null);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const id of this.counters.keys()) if (!(id in containers)) this.counters.delete(id);
    this.latest = { at: Date.now(), vm, vmCpus, containers };

    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec - this.lastMaintenance >= 60) {
      this.lastMaintenance = nowSec;
      rollup(this.db, nowSec);
      prune(this.db, nowSec);
    }
    this.lastSweepMs = Date.now() - started;
    if (this.lastSweepMs > 8000) this.opts.log?.warn({ ms: this.lastSweepMs, containers: running.length }, 'metrics sweep is slow');
  }
}

let shared: Collector | undefined;
export function setCollector(c: Collector): void {
  shared = c;
}
export function collector(): Collector | undefined {
  return shared;
}

// ---------------------------------------------------------------- whole-server views

const round1 = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);

/** Recent CPU and memory of every container on one time grid, for the sparklines in the list. */
export function sparklines(db: DatabaseSync, from: number, to: number): { t: number[]; cpu: Record<string, Array<number | null>>; mem: Record<string, Array<number | null>> } {
  const rows = db
    .prepare('SELECT name, t, cpu, mem FROM samples WHERE res = 10 AND t >= ? AND t <= ? AND name <> ? ORDER BY t')
    .all(from, to, VM) as unknown as Array<{ name: string; t: number; cpu: number | null; mem: number | null }>;
  const t = [...new Set(rows.map((r) => r.t))].sort((a, b) => a - b);
  const index = new Map(t.map((x, i) => [x, i]));
  const cpu: Record<string, Array<number | null>> = {};
  const mem: Record<string, Array<number | null>> = {};
  for (const r of rows) {
    const i = index.get(r.t)!;
    (cpu[r.name] ??= new Array(t.length).fill(null))[i] = round1(r.cpu);
    (mem[r.name] ??= new Array(t.length).fill(null))[i] = r.mem;
  }
  return { t, cpu, mem };
}

export interface StackSeries {
  name: string; // a container, or 'Other'
  values: number[];
  members?: number; // for 'Other': how many containers it adds up
}

/**
 * CPU and memory of the whole server split by container: the `top` biggest (by average over the range) each get
 * their own band, the rest add up into "Other". Missing samples count as 0 so the bands stack.
 */
export function stacks(db: DatabaseSync, from: number, to: number, res: Resolution, top = 7): { t: number[]; cpu: StackSeries[]; mem: StackSeries[] } {
  const rows = db
    .prepare('SELECT name, t, cpu, mem FROM samples WHERE res = ? AND t >= ? AND t <= ? AND name <> ?')
    .all(res, from, to, VM) as unknown as Array<{ name: string; t: number; cpu: number | null; mem: number | null }>;
  const t = [...new Set(rows.map((r) => r.t))].sort((a, b) => a - b);
  const index = new Map(t.map((x, i) => [x, i]));
  const build = (key: 'cpu' | 'mem'): StackSeries[] => {
    const per = new Map<string, number[]>();
    const sums = new Map<string, number>();
    for (const r of rows) {
      const v = r[key] ?? 0;
      let arr = per.get(r.name);
      if (!arr) per.set(r.name, (arr = new Array(t.length).fill(0)));
      arr[index.get(r.t)!] = key === 'cpu' ? round1(v)! : v;
      sums.set(r.name, (sums.get(r.name) ?? 0) + v);
    }
    const ranked = [...sums.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    const out: StackSeries[] = ranked.slice(0, top).map((name) => ({ name, values: per.get(name)! }));
    const rest = ranked.slice(top);
    if (rest.length) {
      const other = new Array(t.length).fill(0);
      for (const name of rest) per.get(name)!.forEach((v, i) => (other[i] += v));
      out.push({ name: 'Other', values: key === 'cpu' ? other.map((v) => round1(v)!) : other, members: rest.length });
    }
    return out;
  };
  return { t, cpu: build('cpu'), mem: build('mem') };
}
