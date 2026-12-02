// Docker, through berlina_socket_proxy. The proxy only lets through the paths listed in compose.yaml
// (version-pinned to /v1.47, full 64-hex ids), so anything not used here is refused there too.
import { HIDDEN, redactArgs, redactText, safeLabels } from './redact.ts';

const API = '/v1.47';
const base = () => (process.env.BERLINA_DOCKER_URL ?? 'http://socket-proxy:2375').replace(/\/+$/, '');

export const CONTAINER_ID = /^[a-f0-9]{64}$/;
export const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;

export class DockerError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function dockerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${base()}${API}${path}`, init);
  } catch (err) {
    if ((err as Error).name === 'AbortError') throw err;
    throw new DockerError('Docker is not reachable (berlina_socket_proxy).', 503);
  }
  if (!res.ok && res.status !== 304) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new DockerError(body.message ?? `Docker answered ${res.status}.`, res.status);
  }
  return res;
}

/** A long-lived streaming answer (events). */
export async function dockerStream(path: string, signal: AbortSignal): Promise<AsyncIterable<Uint8Array>> {
  const res = await dockerFetch(path, { signal });
  if (!res.body) throw new DockerError('Docker returned no stream.', 502);
  return res.body as unknown as AsyncIterable<Uint8Array>;
}

async function dockerJson<T>(path: string, init?: RequestInit): Promise<T> {
  return (await dockerFetch(path, init)).json() as Promise<T>;
}

// ---------------------------------------------------------------- containers

interface RawContainer {
  Id: string;
  Names: string[];
  Image: string;
  ImageID: string;
  Created: number;
  State: string;
  Status: string;
  Ports: Array<{ IP?: string; PrivatePort: number; PublicPort?: number; Type: string }>;
  Labels: Record<string, string>;
  Mounts?: Array<{ Type: string; Name?: string; Source: string; Destination: string; RW: boolean }>;
}

export interface ContainerSummary {
  id: string;
  name: string;
  project: string | null;
  service: string | null;
  image: string;
  imageId: string;
  created: number;
  state: string; // running, exited, restarting, paused, created, dead
  status: string; // Docker's text, e.g. "Up 3 hours (healthy)"
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  ports: Array<{ ip: string | null; private: number; public: number | null; type: string }>;
  mounts: Array<{ type: string; name: string | null; source: string; destination: string; rw: boolean }>;
}

function healthFromStatus(status: string): ContainerSummary['health'] {
  if (status.includes('(unhealthy)')) return 'unhealthy';
  if (status.includes('(healthy)')) return 'healthy';
  if (status.includes('(health: starting)')) return 'starting';
  return null;
}

export async function listContainers(): Promise<ContainerSummary[]> {
  const raw = await dockerJson<RawContainer[]>('/containers/json?all=1');
  return raw
    .map((c) => {
      // Docker lists a port once per address family; keep one of each.
      const seen = new Set<string>();
      const ports = c.Ports.filter((p) => {
        const key = `${p.PrivatePort}/${p.Type}/${p.PublicPort ?? ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).map((p) => ({ ip: p.IP && p.IP !== '::' ? p.IP : null, private: p.PrivatePort, public: p.PublicPort ?? null, type: p.Type }));
      return {
        id: c.Id,
        name: (c.Names[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
        project: c.Labels['com.docker.compose.project'] ?? null,
        service: c.Labels['com.docker.compose.service'] ?? null,
        image: c.Image,
        imageId: c.ImageID,
        created: c.Created,
        state: c.State,
        status: c.Status,
        health: healthFromStatus(c.Status),
        ports,
        mounts: (c.Mounts ?? []).map((m) => ({ type: m.Type, name: m.Name ?? null, source: m.Source, destination: m.Destination, rw: m.RW })),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

interface RawInspect {
  Id: string;
  Name: string;
  Created: string;
  RestartCount: number;
  Image: string;
  Path?: string;
  Args?: string[];
  State: {
    Status: string;
    StartedAt: string;
    FinishedAt: string;
    ExitCode: number;
    OOMKilled: boolean;
    Error: string;
    Pid?: number;
    Health?: { Status: string; FailingStreak: number; Log?: Array<{ Start: string; ExitCode: number; Output: string }> };
  };
  HostConfig: {
    RestartPolicy?: { Name: string; MaximumRetryCount: number };
    Memory: number;
    MemoryReservation?: number;
    MemorySwap?: number;
    NanoCpus: number;
    CpuShares?: number;
    CpuQuota?: number;
    CpuPeriod?: number;
    CpusetCpus?: string;
    PidsLimit?: number | null;
    ShmSize?: number;
    OomKillDisable?: boolean | null;
    Ulimits?: Array<{ Name: string; Soft: number; Hard: number }> | null;
    ReadonlyRootfs: boolean;
    Privileged?: boolean;
    CapAdd?: string[] | null;
    CapDrop?: string[] | null;
    SecurityOpt?: string[] | null;
    NetworkMode?: string;
    PidMode?: string;
    IpcMode?: string;
    UsernsMode?: string;
    Devices?: unknown[] | null;
    LogConfig?: { Type: string; Config?: Record<string, string> };
    Init?: boolean | null;
  };
  Config: {
    Image: string;
    Tty: boolean;
    User?: string;
    WorkingDir?: string;
    Cmd?: string[] | null;
    Entrypoint?: string[] | null;
    StopSignal?: string;
    StopTimeout?: number;
    ExposedPorts?: Record<string, unknown> | null;
    Labels: Record<string, string>;
    Healthcheck?: { Test?: string[]; Interval?: number; Timeout?: number; Retries?: number; StartPeriod?: number };
  };
  Mounts: Array<{ Type: string; Name?: string; Source: string; Destination: string; RW: boolean }>;
  NetworkSettings: {
    Networks: Record<string, { IPAddress: string; Gateway?: string; MacAddress?: string; Aliases?: string[] | null }>;
    Ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null>;
  };
}

export interface ContainerDetail {
  id: string;
  name: string;
  image: string;
  imageId: string;
  created: string;
  restartCount: number;
  restartPolicy: string;
  restartMaxRetries: number;
  tty: boolean;
  state: {
    status: string;
    startedAt: string;
    finishedAt: string;
    exitCode: number;
    oomKilled: boolean;
    error: string;
    health: { status: string; failingStreak: number; lastChecks: Array<{ at: string; exitCode: number; output: string }> } | null;
  };
  limits: { memory: number; cpus: number; readOnlyRoot: boolean };
  resources: {
    memory: number; // 0 = no limit
    memoryReservation: number;
    memorySwap: number; // -1 = unlimited swap, 0 = default (twice the memory limit)
    cpus: number; // --cpus; 0 = no limit
    cpuShares: number; // 0 = default (1024)
    cpuQuota: number;
    cpuPeriod: number;
    cpuset: string;
    pidsLimit: number | null; // null or <= 0 = no limit
    shmSize: number;
    oomKillDisable: boolean;
    ulimits: Array<{ name: string; soft: number; hard: number }>;
  };
  security: {
    privileged: boolean;
    readOnlyRoot: boolean;
    user: string; // '' = the image's user, often root
    capAdd: string[];
    capDrop: string[];
    securityOpt: string[];
    networkMode: string;
    pidMode: string;
    ipcMode: string;
    usernsMode: string;
    devices: number;
    init: boolean;
  };
  config: {
    command: string[]; // entrypoint + cmd, secrets hidden
    workingDir: string;
    healthcheck: { test: string[]; interval: number; timeout: number; retries: number; startPeriod: number } | null;
    exposedPorts: string[];
    stopSignal: string;
    stopTimeout: number | null;
    log: { driver: string; options: Record<string, string> };
  };
  compose: { project: string | null; service: string | null; workingDir: string | null; configFiles: string | null };
  mounts: Array<{ type: string; source: string; destination: string; rw: boolean }>;
  networks: Array<{ name: string; ip: string; gateway: string; aliases: string[] }>;
  ports: Array<{ container: string; hostIp: string; hostPort: string }>;
}

/**
 * Container details WITHOUT environment variables or labels other than compose/OCI ones, and with secrets hidden in
 * command lines: those often hold passwords and tokens.
 */
export async function inspectContainer(id: string): Promise<ContainerDetail> {
  const c = await dockerJson<RawInspect>(`/containers/${id}/json`);
  const h = c.State.Health;
  const L = c.Config.Labels ?? {};
  const H = c.HostConfig;
  const hc = c.Config.Healthcheck;
  return {
    id: c.Id,
    name: c.Name.replace(/^\//, ''),
    image: c.Config.Image,
    imageId: c.Image,
    created: c.Created,
    restartCount: c.RestartCount,
    restartPolicy: H.RestartPolicy?.Name || 'no',
    restartMaxRetries: H.RestartPolicy?.MaximumRetryCount ?? 0,
    tty: c.Config.Tty,
    state: {
      status: c.State.Status,
      startedAt: c.State.StartedAt,
      finishedAt: c.State.FinishedAt,
      exitCode: c.State.ExitCode,
      oomKilled: c.State.OOMKilled,
      error: c.State.Error,
      health: h
        ? {
            status: h.Status,
            failingStreak: h.FailingStreak,
            lastChecks: (h.Log ?? []).slice(-5).map((l) => ({ at: l.Start, exitCode: l.ExitCode, output: redactText(l.Output.slice(0, 500)) })),
          }
        : null,
    },
    limits: { memory: H.Memory, cpus: H.NanoCpus / 1e9, readOnlyRoot: H.ReadonlyRootfs },
    resources: {
      memory: H.Memory,
      memoryReservation: H.MemoryReservation ?? 0,
      memorySwap: H.MemorySwap ?? 0,
      cpus: H.NanoCpus / 1e9 || (H.CpuQuota && H.CpuPeriod ? H.CpuQuota / H.CpuPeriod : 0),
      cpuShares: H.CpuShares ?? 0,
      cpuQuota: H.CpuQuota ?? 0,
      cpuPeriod: H.CpuPeriod ?? 0,
      cpuset: H.CpusetCpus ?? '',
      pidsLimit: H.PidsLimit && H.PidsLimit > 0 ? H.PidsLimit : null,
      shmSize: H.ShmSize ?? 0,
      oomKillDisable: Boolean(H.OomKillDisable),
      ulimits: (H.Ulimits ?? []).map((u) => ({ name: u.Name, soft: u.Soft, hard: u.Hard })),
    },
    security: {
      privileged: Boolean(H.Privileged),
      readOnlyRoot: H.ReadonlyRootfs,
      user: c.Config.User ?? '',
      capAdd: H.CapAdd ?? [],
      capDrop: H.CapDrop ?? [],
      securityOpt: (H.SecurityOpt ?? []).map(redactText),
      networkMode: H.NetworkMode ?? '',
      pidMode: H.PidMode ?? '',
      ipcMode: H.IpcMode ?? '',
      usernsMode: H.UsernsMode ?? '',
      devices: (H.Devices ?? []).length,
      init: Boolean(H.Init),
    },
    config: {
      command: redactArgs([...(c.Config.Entrypoint ?? []), ...(c.Config.Cmd ?? [])]),
      workingDir: c.Config.WorkingDir ?? '',
      healthcheck:
        hc?.Test && hc.Test[0] !== 'NONE'
          ? { test: redactArgs(hc.Test), interval: hc.Interval ?? 0, timeout: hc.Timeout ?? 0, retries: hc.Retries ?? 0, startPeriod: hc.StartPeriod ?? 0 }
          : null,
      exposedPorts: Object.keys(c.Config.ExposedPorts ?? {}),
      stopSignal: c.Config.StopSignal ?? '',
      stopTimeout: c.Config.StopTimeout ?? null,
      log: {
        driver: H.LogConfig?.Type ?? '',
        options: Object.fromEntries(Object.entries(H.LogConfig?.Config ?? {}).map(([k, v]) => [k, /^(max-size|max-file|compress|mode|tag)$/.test(k) ? v : HIDDEN])),
      },
    },
    compose: {
      project: L['com.docker.compose.project'] ?? null,
      service: L['com.docker.compose.service'] ?? null,
      workingDir: L['com.docker.compose.project.working_dir'] ?? null,
      configFiles: L['com.docker.compose.project.config_files'] ?? null,
    },
    mounts: c.Mounts.map((m) => ({ type: m.Type, source: m.Type === 'volume' ? (m.Name ?? m.Source) : m.Source, destination: m.Destination, rw: m.RW })),
    networks: Object.entries(c.NetworkSettings.Networks ?? {}).map(([name, n]) => ({ name, ip: n.IPAddress, gateway: n.Gateway ?? '', aliases: n.Aliases ?? [] })),
    ports: Object.entries(c.NetworkSettings.Ports ?? {}).flatMap(([container, binds]) =>
      binds?.length ? binds.map((b) => ({ container, hostIp: b.HostIp, hostPort: b.HostPort })) : [{ container, hostIp: '', hostPort: '' }],
    ),
  };
}

/**
 * Docker's full inspect answer, cleaned for the Inspect tab: no environment, only compose/OCI labels, secrets hidden in
 * command lines and health check output, log driver options hidden.
 */
export async function inspectCleaned(id: string): Promise<Record<string, unknown>> {
  const c = await dockerJson<Record<string, any>>(`/containers/${id}/json`);
  return cleanInspect(c);
}

// Docker's inspect JSON is loosely typed; this only deletes and rewrites known fields.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function cleanInspect(c: Record<string, any>): Record<string, unknown> {
  const out = structuredClone(c);
  if (out.Config) {
    delete out.Config.Env;
    out.Config.Cmd = out.Config.Cmd && redactArgs(out.Config.Cmd);
    out.Config.Entrypoint = out.Config.Entrypoint && redactArgs(out.Config.Entrypoint);
    out.Config.Shell = out.Config.Shell && redactArgs(out.Config.Shell);
    out.Config.OnBuild = out.Config.OnBuild && redactArgs(out.Config.OnBuild);
    out.Config.Labels = safeLabels(out.Config.Labels);
    if (out.Config.Healthcheck?.Test) out.Config.Healthcheck.Test = redactArgs(out.Config.Healthcheck.Test);
  }
  if (out.Path) out.Path = redactText(out.Path);
  if (out.Args) out.Args = redactArgs(out.Args);
  if (out.State?.Health?.Log) {
    for (const l of out.State.Health.Log) l.Output = redactText(String(l.Output ?? ''));
  }
  if (out.HostConfig?.LogConfig?.Config) {
    const cfg = out.HostConfig.LogConfig.Config as Record<string, string>;
    for (const k of Object.keys(cfg)) if (!/^(max-size|max-file|compress|mode|tag)$/.test(k)) cfg[k] = HIDDEN;
  }
  if (out.HostConfig?.SecurityOpt) out.HostConfig.SecurityOpt = out.HostConfig.SecurityOpt.map(redactText);
  if (out.HostConfig?.Binds) out.HostConfig.Binds = out.HostConfig.Binds.map(redactText);
  return out;
}

export interface ProcessList {
  titles: string[];
  processes: string[][];
}

/** `docker top` with useful columns; the command column has its secrets hidden. */
export async function containerTop(id: string): Promise<ProcessList> {
  let r: { Titles: string[]; Processes: string[][] | null };
  try {
    r = await dockerJson(`/containers/${id}/top?ps_args=${encodeURIComponent('-o pid,ppid,user,pcpu,pmem,rss,etime,args')}`);
  } catch (err) {
    if (err instanceof DockerError && err.status === 409) throw err; // not running
    r = await dockerJson(`/containers/${id}/top`); // ps in the VM doesn't know those columns
  }
  const cmd = r.Titles.findIndex((t) => /^(COMMAND|CMD)$/.test(t));
  return {
    titles: r.Titles,
    processes: (r.Processes ?? []).map((p) => p.map((v, i) => (i === cmd ? redactText(v) : v))),
  };
}

export interface FsChanges {
  total: number;
  added: number;
  changed: number;
  deleted: number;
  items: Array<{ path: string; kind: 'changed' | 'added' | 'deleted' }>; // at most 3000
}

/** Files added, changed or deleted in the container's writable layer since it was created from the image. */
export async function containerChanges(id: string): Promise<FsChanges> {
  const r = (await dockerJson<Array<{ Path: string; Kind: number }> | null>(`/containers/${id}/changes`)) ?? [];
  const kinds = ['changed', 'added', 'deleted'] as const;
  return {
    total: r.length,
    changed: r.filter((c) => c.Kind === 0).length,
    added: r.filter((c) => c.Kind === 1).length,
    deleted: r.filter((c) => c.Kind === 2).length,
    items: r.slice(0, 3000).map((c) => ({ path: c.Path, kind: kinds[c.Kind] ?? 'changed' })),
  };
}

export type ContainerAction = 'start' | 'stop' | 'restart';

export async function containerAction(id: string, action: ContainerAction): Promise<void> {
  const query = action === 'start' ? '' : '?t=15';
  await dockerFetch(`/containers/${id}/${action}${query}`, { method: 'POST' });
}

// ---------------------------------------------------------------- stats

export interface RawStats {
  cpu_stats: { cpu_usage: { total_usage: number }; system_cpu_usage?: number; online_cpus?: number };
  memory_stats: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes: number; tx_bytes: number }>;
  blkio_stats?: { io_service_bytes_recursive?: Array<{ op: string; value: number }> | null };
  pids_stats?: { current?: number; limit?: number };
}

/** One-shot stats: instant, but without a previous CPU sample (metrics.ts keeps the previous counters). */
export async function rawStats(id: string): Promise<RawStats> {
  return dockerJson<RawStats>(`/containers/${id}/stats?stream=false&one-shot=true`);
}

// ---------------------------------------------------------------- logs

export interface LogLine {
  t: string | null; // RFC 3339 timestamp from Docker
  stream: 'stdout' | 'stderr';
  text: string;
}

const MAX_LINE = 4000;

function toLine(raw: string, stream: LogLine['stream']): LogLine {
  // With timestamps=1 every line starts with "2026-11-26T12:00:00.123456789Z ".
  const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/s.exec(raw);
  const text = (m ? m[2]! : raw).replace(/\r$/, '');
  return { t: m ? m[1]! : null, stream, text: text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)} …` : text };
}

/**
 * Turns Docker's log stream into lines. Without a TTY, Docker multiplexes stdout and stderr in
 * frames: 1 byte stream type, 3 bytes padding, 4 bytes big-endian length, then the payload.
 */
export async function* decodeLogs(chunks: AsyncIterable<Uint8Array>, tty: boolean): AsyncGenerator<LogLine> {
  const decoder = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const partial = { stdout: '', stderr: '' };
  let buf = Buffer.alloc(0);

  function* emit(stream: LogLine['stream'], bytes: Uint8Array, final = false): Generator<LogLine> {
    partial[stream] += decoder[stream].decode(bytes, { stream: !final });
    const lines = partial[stream].split('\n');
    partial[stream] = lines.pop() ?? '';
    for (const l of lines) yield toLine(l, stream);
    if (final && partial[stream]) {
      yield toLine(partial[stream], stream);
      partial[stream] = '';
    }
  }

  for await (const chunk of chunks) {
    if (tty) {
      yield* emit('stdout', chunk);
      continue;
    }
    buf = buf.length ? Buffer.concat([buf, chunk]) : Buffer.from(chunk);
    while (buf.length >= 8) {
      const size = buf.readUInt32BE(4);
      if (buf.length < 8 + size) break;
      const stream = buf[0] === 2 ? 'stderr' : 'stdout';
      yield* emit(stream, buf.subarray(8, 8 + size));
      buf = buf.subarray(8 + size);
    }
  }
  yield* emit('stdout', new Uint8Array(), true);
  yield* emit('stderr', new Uint8Array(), true);
}

export async function containerLogs(
  id: string,
  opts: { tail?: number | 'all'; follow?: boolean; since?: number; until?: number; stdout?: boolean; stderr?: boolean; signal?: AbortSignal },
): Promise<AsyncGenerator<LogLine>> {
  const { tty } = await inspectContainer(id);
  const q = new URLSearchParams({
    stdout: opts.stdout === false ? '0' : '1',
    stderr: opts.stderr === false ? '0' : '1',
    timestamps: '1',
    tail: String(opts.tail ?? 300),
  });
  if (opts.follow) q.set('follow', '1');
  if (opts.since) q.set('since', String(opts.since));
  if (opts.until) q.set('until', String(opts.until));
  const res = await dockerFetch(`/containers/${id}/logs?${q}`, { signal: opts.signal });
  if (!res.body) throw new DockerError('Docker returned no log stream.', 502);
  return decodeLogs(res.body as unknown as AsyncIterable<Uint8Array>, tty);
}

export type LogLevel = 'error' | 'warn' | 'info' | 'debug';
const LEVEL_WORDS: Record<string, LogLevel> = {
  fatal: 'error', panic: 'error', crit: 'error', critical: 'error', emerg: 'error', alert: 'error', error: 'error', err: 'error', e: 'error',
  warn: 'warn', warning: 'warn', w: 'warn',
  info: 'info', notice: 'info', i: 'info', log: 'info',
  debug: 'debug', trace: 'debug', verbose: 'debug', d: 'debug',
};
const PINO: Record<string, LogLevel> = { '10': 'debug', '20': 'debug', '30': 'info', '40': 'warn', '50': 'error', '60': 'error' };

/**
 * A log line's level, guessed: a structured field first (pino "level":50, logfmt level=warn, [ERROR], "E1127 ..."),
 * then words like error/warning anywhere. null when nothing says.
 */
export function logLevel(text: string): LogLevel | null {
  const field =
    /"(?:level|severity|lvl)"\s*:\s*"?([A-Za-z]+|\d{2})"?/.exec(text)?.[1] ??
    /\b(?:level|severity|lvl)=["']?([A-Za-z]+)/i.exec(text)?.[1] ??
    /^\S*\s*\[?\b(FATAL|PANIC|CRIT(?:ICAL)?|ERROR|ERR|WARN(?:ING)?|INFO|NOTICE|DEBUG|TRACE)\b\]?/.exec(text)?.[1] ??
    /^([EWID])\d{4} /.exec(text)?.[1];
  if (field) {
    const level = PINO[field] ?? LEVEL_WORDS[field.toLowerCase()];
    if (level) return level;
  }
  if (/\b(fatal|panic|error|errors?:|exception|traceback|critical|uncaught|unhandled)\b/i.test(text) && !/\b(0|no) errors?\b/i.test(text)) return 'error';
  if (/\b(warn|warning|deprecated)\b/i.test(text)) return 'warn';
  return null;
}

const RANK: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

export interface LogQuery {
  since?: number;
  until?: number;
  tail?: number; // last N lines; with since/until and no tail, the whole range
  text?: string; // plain, case-insensitive (regex filtering happens in the browser, so a bad pattern can't hang the server)
  stream?: 'stdout' | 'stderr';
  minLevel?: 'warn' | 'error';
}

/** Lines that match, keeping the last `limit`; counts how many matched in all. */
export async function searchLogs(id: string, q: LogQuery, limit: number, signal?: AbortSignal) {
  const ranged = Boolean(q.since || q.until);
  const lines = await containerLogs(id, {
    tail: q.tail ?? (ranged ? 'all' : 300),
    since: q.since,
    until: q.until,
    stdout: q.stream !== 'stderr',
    stderr: q.stream !== 'stdout',
    signal,
  });
  const needle = q.text?.toLowerCase();
  const out: Array<LogLine & { level: LogLevel | null }> = [];
  let matched = 0;
  let scanned = 0;
  for await (const l of lines) {
    scanned++;
    if (needle && !l.text.toLowerCase().includes(needle)) continue;
    const level = logLevel(l.text);
    if (q.minLevel && (!level || RANK[level] < RANK[q.minLevel])) continue;
    matched++;
    out.push({ ...l, level });
    if (out.length >= limit * 2) out.splice(0, out.length - limit); // trim in batches; shift() per line is O(n)
  }
  const kept = out.slice(-limit);
  return { lines: kept, matched, scanned, truncated: matched > kept.length };
}

// ---------------------------------------------------------------- images and disk

interface RawImage {
  Id: string;
  RepoTags: string[] | null;
  RepoDigests: string[] | null;
  Created: number;
  Size: number;
}

export interface ImageSummary {
  id: string;
  tags: string[];
  created: number;
  size: number;
  dangling: boolean;
  usedBy: string[]; // container names, running or not
}

export async function listImages(): Promise<ImageSummary[]> {
  const [images, containers] = await Promise.all([dockerJson<RawImage[]>('/images/json'), listContainers()]);
  return images
    .map((i) => {
      const tags = (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>');
      return {
        id: i.Id,
        tags,
        created: i.Created,
        size: i.Size,
        dangling: tags.length === 0,
        usedBy: containers.filter((c) => c.imageId === i.Id).map((c) => c.name),
      };
    })
    .sort((a, b) => b.size - a.size);
}

/** Removes an image that no container uses. No force: Docker refuses anything still in use. */
export async function removeImage(id: string): Promise<void> {
  await dockerFetch(`/images/${id}`, { method: 'DELETE' });
}

/** Removes dangling images only (untagged leftovers of rebuilds), never tagged ones. */
export async function pruneDanglingImages(): Promise<{ deleted: number; reclaimed: number }> {
  const filters = encodeURIComponent(JSON.stringify({ dangling: ['true'] }));
  const r = await dockerJson<{ ImagesDeleted: Array<{ Deleted?: string }> | null; SpaceReclaimed: number }>(`/images/prune?filters=${filters}`, { method: 'POST' });
  return { deleted: (r.ImagesDeleted ?? []).filter((d) => d.Deleted).length, reclaimed: r.SpaceReclaimed };
}

interface RawDf {
  Images: Array<{ Size: number; Containers: number }>;
  Containers: Array<{ SizeRw?: number }>;
  Volumes: Array<{ UsageData?: { Size: number; RefCount: number } }>;
  BuildCache: Array<{ Size: number; InUse: boolean }> | null;
}

export interface DiskUsage {
  images: { count: number; size: number; unused: number };
  containers: { count: number; writable: number };
  volumes: { count: number; size: number; unused: number };
  buildCache: { size: number; reclaimable: number };
}

let dfCache: { at: number; df: DiskUsage } | null = null;

/** `docker system df`. Sizing volumes is slow, so the answer is kept for 5 minutes. */
export async function diskUsage(fresh = false): Promise<{ at: number; df: DiskUsage }> {
  if (!fresh && dfCache && Date.now() - dfCache.at < 5 * 60 * 1000) return dfCache;
  const r = await dockerJson<RawDf>('/system/df');
  const vol = r.Volumes ?? [];
  const bc = r.BuildCache ?? [];
  const df: DiskUsage = {
    images: {
      count: r.Images.length,
      size: r.Images.reduce((s, i) => s + i.Size, 0),
      unused: r.Images.filter((i) => i.Containers === 0).reduce((s, i) => s + i.Size, 0),
    },
    containers: { count: r.Containers.length, writable: r.Containers.reduce((s, c) => s + (c.SizeRw ?? 0), 0) },
    volumes: {
      count: vol.length,
      size: vol.reduce((s, v) => s + Math.max(0, v.UsageData?.Size ?? 0), 0),
      unused: vol.filter((v) => v.UsageData?.RefCount === 0).reduce((s, v) => s + Math.max(0, v.UsageData?.Size ?? 0), 0),
    },
    buildCache: { size: bc.reduce((s, b) => s + b.Size, 0), reclaimable: bc.filter((b) => !b.InUse).reduce((s, b) => s + b.Size, 0) },
  };
  dfCache = { at: Date.now(), df };
  return dfCache;
}

// ---------------------------------------------------------------- networks

interface RawNetwork {
  Id: string;
  Name: string;
  Created: string;
  Scope: string;
  Driver: string;
  Internal: boolean;
  Attachable: boolean;
  IPAM: { Config?: Array<{ Subnet?: string; Gateway?: string }> | null };
  Labels?: Record<string, string> | null;
  Containers?: Record<string, { Name: string; IPv4Address: string; MacAddress: string }> | null;
}

export interface NetworkInfo {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  created: string;
  subnets: Array<{ subnet: string; gateway: string | null }>;
  project: string | null;
  containers: Array<{ name: string; ip: string }>;
}

let netCache: { at: number; networks: NetworkInfo[] } | null = null;

/** Every network with its subnets and attached containers (one inspect per network, so cached for 30 s). */
export async function listNetworks(fresh = false): Promise<NetworkInfo[]> {
  if (!fresh && netCache && Date.now() - netCache.at < 30_000) return netCache.networks;
  const list = await dockerJson<RawNetwork[]>('/networks');
  const full = await Promise.all(list.map((n) => dockerJson<RawNetwork>(`/networks/${n.Id}`).catch(() => n)));
  const networks = full
    .map((n) => ({
      id: n.Id,
      name: n.Name,
      driver: n.Driver,
      scope: n.Scope,
      internal: n.Internal,
      created: n.Created,
      subnets: (n.IPAM.Config ?? []).filter((c) => c.Subnet).map((c) => ({ subnet: c.Subnet!, gateway: c.Gateway ?? null })),
      project: n.Labels?.['com.docker.compose.project'] ?? null,
      containers: Object.values(n.Containers ?? {})
        .map((c) => ({ name: c.Name, ip: c.IPv4Address.replace(/\/\d+$/, '') }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  netCache = { at: Date.now(), networks };
  return networks;
}

const ipToInt = (ip: string) => ip.split('.').reduce((n, o) => n * 256 + Number(o), 0);
function cidr(c: string): { start: number; end: number } | null {
  const m = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(c);
  if (!m) return null;
  const bits = Number(m[2]);
  const size = 2 ** (32 - bits);
  const start = Math.floor(ipToInt(m[1]!) / size) * size;
  return { start, end: start + size - 1 };
}
const overlaps = (a: string, b: string) => {
  const x = cidr(a);
  const y = cidr(b);
  return Boolean(x && y && x.start <= y.end && y.start <= x.end);
};

/**
 * Docker's default address pools (no default-address-pools in the daemon config): 172.17-31.0.0/16 and
 * 192.168.0.0/16 in /20 pieces. A network created without a subnet takes the first free piece; a piece that
 * overlaps a network the VM already uses (192.168.5.0/24, Colima's host network) is skipped.
 */
export function addressPools(networks: NetworkInfo[], vmNetworks: string[]) {
  const slots: string[] = [];
  for (let b = 17; b <= 31; b++) slots.push(`172.${b}.0.0/16`);
  for (let c = 0; c < 256; c += 16) slots.push(`192.168.${c}.0/20`);
  const rows = slots.map((slot) => {
    const users = networks.filter((n) => n.subnets.some((s) => overlaps(s.subnet, slot))).map((n) => n.name);
    const blocked = vmNetworks.filter((v) => overlaps(v, slot));
    return { slot, usedBy: users, blockedBy: users.length ? [] : blocked };
  });
  return {
    slots: rows,
    total: rows.length,
    used: rows.filter((r) => r.usedBy.length).length,
    free: rows.filter((r) => !r.usedBy.length && !r.blockedBy.length).length,
    outside: networks.filter((n) => n.subnets.length && !n.subnets.some((s) => slots.some((slot) => overlaps(s.subnet, slot)))).map((n) => ({ name: n.name, subnets: n.subnets.map((s) => s.subnet) })),
  };
}

// ---------------------------------------------------------------- volumes

interface RawVolume {
  Name: string;
  Driver: string;
  CreatedAt?: string;
  Labels?: Record<string, string> | null;
  Scope: string;
  UsageData?: { Size: number; RefCount: number } | null;
}

export interface VolumeInfo {
  name: string;
  driver: string;
  created: string | null;
  project: string | null;
  size: number | null; // null: Docker didn't size it
  usedBy: Array<{ container: string; destination: string; rw: boolean; running: boolean }>;
}

let volCache: { at: number; volumes: VolumeInfo[] } | null = null;

/** Volumes with their size (system/df, slow, so kept 5 minutes) and the containers that mount them. */
export async function listVolumes(fresh = false): Promise<{ at: number; volumes: VolumeInfo[] }> {
  const containers = await listContainers();
  if (fresh || !volCache || Date.now() - volCache.at > 5 * 60 * 1000) {
    const df = await dockerJson<{ Volumes: RawVolume[] | null }>('/system/df?type=volume');
    volCache = {
      at: Date.now(),
      volumes: (df.Volumes ?? []).map((v) => ({
        name: v.Name,
        driver: v.Driver,
        created: v.CreatedAt ?? null,
        project: v.Labels?.['com.docker.compose.project'] ?? null,
        size: v.UsageData && v.UsageData.Size >= 0 ? v.UsageData.Size : null,
        usedBy: [],
      })),
    };
  }
  // Who mounts what is cheap and changes often: always from the current container list.
  const volumes = volCache.volumes.map((v) => ({
    ...v,
    usedBy: containers.flatMap((c) =>
      c.mounts.filter((m) => m.type === 'volume' && m.name === v.name).map((m) => ({ container: c.name, destination: m.destination, rw: m.rw, running: c.state === 'running' })),
    ),
  }));
  return { at: volCache.at, volumes: volumes.sort((a, b) => (b.size ?? -1) - (a.size ?? -1)) };
}

/** Folders of the Mac/VM mounted into containers (bind mounts), grouped by folder. */
export async function listBinds(): Promise<Array<{ source: string; usedBy: Array<{ container: string; destination: string; rw: boolean }> }>> {
  const map = new Map<string, Array<{ container: string; destination: string; rw: boolean }>>();
  for (const c of await listContainers()) {
    for (const m of c.mounts) {
      if (m.type !== 'bind') continue;
      map.set(m.source, [...(map.get(m.source) ?? []), { container: c.name, destination: m.destination, rw: m.rw }]);
    }
  }
  return [...map.entries()].map(([source, usedBy]) => ({ source, usedBy })).sort((a, b) => a.source.localeCompare(b.source));
}

// ---------------------------------------------------------------- image details

export interface ImageDetail {
  id: string;
  tags: string[];
  digests: string[];
  created: string;
  size: number;
  architecture: string;
  os: string;
  user: string;
  workingDir: string;
  command: string[];
  exposedPorts: string[];
  labels: Record<string, string>;
  layers: Array<{ created: number; createdBy: string; size: number; comment: string }>;
}

/** An image's facts and layer history, without its environment and with secrets in build steps hidden. */
export async function imageDetail(id: string): Promise<ImageDetail> {
  const [i, history] = await Promise.all([
    dockerJson<{
      Id: string;
      RepoTags?: string[] | null;
      RepoDigests?: string[] | null;
      Created: string;
      Size: number;
      Architecture: string;
      Os: string;
      Config?: { User?: string; WorkingDir?: string; Entrypoint?: string[] | null; Cmd?: string[] | null; ExposedPorts?: Record<string, unknown> | null; Labels?: Record<string, string> | null };
    }>(`/images/${id}/json`),
    dockerJson<Array<{ Created: number; CreatedBy: string; Size: number; Comment: string }>>(`/images/${id}/history`),
  ]);
  return {
    id: i.Id,
    tags: i.RepoTags ?? [],
    digests: i.RepoDigests ?? [],
    created: i.Created,
    size: i.Size,
    architecture: i.Architecture,
    os: i.Os,
    user: i.Config?.User ?? '',
    workingDir: i.Config?.WorkingDir ?? '',
    command: redactArgs([...(i.Config?.Entrypoint ?? []), ...(i.Config?.Cmd ?? [])]),
    exposedPorts: Object.keys(i.Config?.ExposedPorts ?? {}),
    labels: safeLabels(i.Config?.Labels),
    // Build steps can carry secrets in ENV or ARG values: hide them like command lines.
    layers: history.map((h) => ({
      created: h.Created,
      createdBy: redactText(h.CreatedBy.replace(/^\/bin\/sh -c #\(nop\)\s*/, '').replace(/^\/bin\/sh -c /, 'RUN ')),
      size: h.Size,
      comment: h.Comment,
    })),
  };
}
