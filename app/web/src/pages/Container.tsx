// One container, everything Berlina can read about it: /containers/<name>.
// Keyed by NAME: compose gives a recreated container a new id, but its history (metrics, events) stays.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api';
import { TimeChart, withGaps, type ChartSeries, type Marker } from '../charts';
import { ConfirmDialog, usePoll, type ConfirmRequest } from '../components';
import { ago, bytes, dateTime, duration, exitMeaning, nsToSeconds, percent, rate, shortDateTime } from '../format';
import { Link } from '../nav';
import { actionRequest, shortStatus, stateBadge, type Action, type Container, type Stats } from './Containers';
import { LogsView } from './Logs';
import { ContainerAccess } from './Sites';

interface Detail {
  id: string;
  name: string;
  image: string;
  imageId: string;
  created: string;
  restartCount: number;
  restartPolicy: string;
  restartMaxRetries: number;
  state: {
    status: string;
    startedAt: string;
    finishedAt: string;
    exitCode: number;
    oomKilled: boolean;
    error: string;
    health: { status: string; failingStreak: number; lastChecks: Array<{ at: string; exitCode: number; output: string }> } | null;
  };
  resources: {
    memory: number;
    memoryReservation: number;
    memorySwap: number;
    cpus: number;
    cpuShares: number;
    cpuset: string;
    pidsLimit: number | null;
    shmSize: number;
    oomKillDisable: boolean;
    ulimits: Array<{ name: string; soft: number; hard: number }>;
  };
  security: {
    privileged: boolean;
    readOnlyRoot: boolean;
    user: string;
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
    command: string[];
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
  protection: 'self' | 'gateway' | null;
}

interface StatsAnswer {
  at: number;
  vm: { memLimit: number } | null;
  vmCpus: number;
  stats: Record<string, Stats>;
}

export interface DockerEvent {
  t: number;
  name: string;
  action: string;
  exitCode: number | null;
  signal: string | null;
  health: string | null;
}

const TABS = ['overview', 'metrics', 'logs', 'access', 'processes', 'events', 'changes', 'inspect'] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = {
  overview: 'Overview',
  metrics: 'Metrics',
  logs: 'Logs',
  access: 'Access',
  processes: 'Processes',
  events: 'Events',
  changes: 'Files changed',
  inspect: 'Inspect',
};
const ZERO_DATE = '0001-01-01T00:00:00Z';

function useTab(): [Tab, (t: Tab) => void] {
  const read = () => {
    const t = new URLSearchParams(window.location.search).get('tab') as Tab | null;
    return t && TABS.includes(t) ? t : 'overview';
  };
  const [tab, setTab] = useState<Tab>(read);
  useEffect(() => {
    const onPop = () => setTab(read());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  return [
    tab,
    (t) => {
      const url = new URL(window.location.href);
      if (t === 'overview') url.searchParams.delete('tab');
      else url.searchParams.set('tab', t);
      window.history.replaceState(null, '', url);
      setTab(t);
    },
  ];
}

export function eventText(e: DockerEvent): { text: string; bad: boolean } {
  switch (e.action) {
    case 'die':
      return { text: `stopped · exit ${e.exitCode ?? '?'}${e.exitCode != null ? ` (${exitMeaning(e.exitCode)})` : ''}`, bad: (e.exitCode ?? 0) !== 0 && e.exitCode !== 143 };
    case 'oom':
      return { text: 'out of memory (OOM kill)', bad: true };
    case 'kill':
      return { text: `sent signal ${e.signal ?? ''}`.trim(), bad: false };
    case 'health_status':
      return { text: `health: ${e.health ?? '?'}`, bad: e.health === 'unhealthy' };
    case 'start':
      return { text: 'started', bad: false };
    case 'stop':
      return { text: 'stop requested', bad: false };
    case 'restart':
      return { text: 'restarted', bad: false };
    case 'create':
      return { text: 'created (new container)', bad: false };
    case 'destroy':
      return { text: 'removed', bad: false };
    default:
      return { text: e.action, bad: false };
  }
}

export function ContainerPage({ name }: { name: string }) {
  const [tab, setTab] = useTab();
  const [list, setList] = useState<Container[] | null>(null);
  const [statsAnswer, setStatsAnswer] = useState<StatsAnswer | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [logsAt, setLogsAt] = useState<number | undefined>(() => Number(new URLSearchParams(window.location.search).get('at')) || undefined);
  const openLogsAt = (t: number) => {
    setLogsAt(t);
    setTab('logs');
  };

  const c = list?.find((x) => x.name === name) ?? null;
  const load = useCallback(() => {
    api<{ containers: Container[] }>('/api/docker/containers')
      .then((r) => {
        setList(r.containers);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
    api<StatsAnswer>('/api/docker/stats')
      .then(setStatsAnswer)
      .catch(() => {});
  }, []);
  usePoll(load, 10_000);

  const id = c?.id;
  const loadDetail = useCallback(() => {
    if (!id) return;
    api<Detail>(`/api/docker/containers/${id}`)
      .then(setDetail)
      .catch((e: Error) => setError(e.message));
  }, [id]);
  useEffect(loadDetail, [loadDetail]);
  usePoll(loadDetail, 15_000);

  const s = c ? statsAnswer?.stats[c.id] : undefined;
  const vmMemory = statsAnswer?.vm?.memLimit ?? 0;
  const ask = (action: Action) => c && setConfirm(actionRequest(c, action, load));
  const gone = list !== null && !c;
  const tabs = gone ? (['metrics', 'events'] as Tab[]) : [...TABS];
  const current: Tab = tabs.includes(tab) ? tab : tabs[0]!;

  return (
    <>
      <Link to="/containers" className="back">
        ← Containers
      </Link>
      <div className="page-head">
        <h1>{name}</h1>
        {c && stateBadge(c)}
        {c && <span className="muted small">{shortStatus(c.status)}</span>}
        {c && (
          <div className="actions">
            {c.state === 'running' || c.state === 'restarting' ? (
              <>
                <button className="ghost" onClick={() => ask('restart')}>
                  Restart
                </button>
                {!c.protection && (
                  <button className="ghost" onClick={() => ask('stop')}>
                    Stop
                  </button>
                )}
              </>
            ) : (
              <button className="ghost" onClick={() => ask('start')}>
                Start
              </button>
            )}
          </div>
        )}
      </div>
      {c && (
        <p className="muted small mono">
          {c.project ? `${c.project} / ${c.service} · ` : ''}
          {c.image}
        </p>
      )}
      {gone && <p className="muted">This container doesn’t exist any more (removed, or recreated under another name). Its history is still here.</p>}
      {error && <p className="error">{error}</p>}

      <div className="tabs" role="tablist">
        {tabs.map((t) => (
          <button key={t} role="tab" aria-selected={t === current} onClick={() => setTab(t)}>
            {TAB_LABEL[t]}
          </button>
        ))}
      </div>

      {current === 'overview' && c && <Overview c={c} d={detail} s={s} vmMemory={vmMemory} vmCpus={statsAnswer?.vmCpus ?? 0} openTab={setTab} />}
      {current === 'metrics' && <Metrics name={name} detail={detail} vmMemory={vmMemory} vmCpus={statsAnswer?.vmCpus ?? 0} onPick={c ? openLogsAt : undefined} />}
      {current === 'logs' && c && <LogsView id={c.id} around={logsAt} />}
      {current === 'access' && <ContainerAccess name={name} />}
      {current === 'processes' && c && <Processes c={c} />}
      {current === 'events' && <Events name={name} onLogs={c ? openLogsAt : undefined} />}
      {current === 'changes' && c && <Changes id={c.id} />}
      {current === 'inspect' && c && <Inspect id={c.id} name={c.name} />}
      {list === null && !error && <p className="muted">Loading…</p>}
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
    </>
  );
}

// ---------------------------------------------------------------- overview

function Meter({ used, total, label }: { used: number; total: number; label: ReactNode }) {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  return (
    <div className="usage">
      <div className="usage-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <span className={pct >= 90 ? 'usage-fill bad' : pct >= 75 ? 'usage-fill warn' : 'usage-fill'} style={{ width: `${pct}%` }} />
      </div>
      <div className="usage-text">{label}</div>
    </div>
  );
}

function Fact({ k, children }: { k: string; children: ReactNode }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </>
  );
}

function Overview({ c, d, s, vmMemory, vmCpus, openTab }: { c: Container; d: Detail | null; s?: Stats; vmMemory: number; vmCpus: number; openTab: (t: Tab) => void }) {
  const [restarts, setRestarts] = useState<DockerEvent[] | null>(null);
  useEffect(() => {
    api<{ events: DockerEvent[] }>(`/api/docker/events?name=${encodeURIComponent(c.name)}&range=86400&actions=start,die,oom`)
      .then((r) => setRestarts(r.events))
      .catch(() => setRestarts(null));
  }, [c.name, c.status]);

  if (!d) return <p className="muted">Loading…</p>;
  const running = d.state.status === 'running';
  const memLimit = d.resources.memory || vmMemory;
  const cpuCap = d.resources.cpus || vmCpus;
  const starts = restarts?.filter((e) => e.action === 'start').length ?? 0;
  const badDies = restarts?.filter((e) => (e.action === 'die' && e.exitCode !== 0 && e.exitCode !== 143) || e.action === 'oom').length ?? 0;

  return (
    <>
      {running && (
        <div className="stat-row">
          <button className="stat stat-link" onClick={() => openTab('metrics')}>
            <span className="stat-value">{percent(s?.cpuPercent)}</span>
            <span className="stat-label">
              CPU {d.resources.cpus ? `· limit ${d.resources.cpus} CPU` : `· of one CPU (the VM has ${vmCpus || '?'})`}
            </span>
          </button>
          <button className={s && d.resources.memory && s.memory / d.resources.memory > 0.9 ? 'stat stat-link bad' : 'stat stat-link'} onClick={() => openTab('metrics')}>
            <span className="stat-value">{bytes(s?.memory)}</span>
            <span className="stat-label">memory {d.resources.memory ? `of ${bytes(d.resources.memory)} limit` : '· no limit'}</span>
          </button>
          <button className="stat stat-link" onClick={() => openTab('metrics')}>
            <span className="stat-value">{rate(s?.netRx)}</span>
            <span className="stat-label">network in · out {rate(s?.netTx)}</span>
          </button>
          <button className="stat stat-link" onClick={() => openTab('metrics')}>
            <span className="stat-value">{rate(s?.blkRead)}</span>
            <span className="stat-label">disk read · write {rate(s?.blkWrite)}</span>
          </button>
          <button className="stat stat-link" onClick={() => openTab('processes')}>
            <span className="stat-value">{s?.pids ?? '—'}</span>
            <span className="stat-label">processes {d.resources.pidsLimit ? `of ${d.resources.pidsLimit}` : ''}</span>
          </button>
          <button className={badDies ? 'stat stat-link bad' : 'stat stat-link'} onClick={() => openTab('events')}>
            <span className="stat-value">{starts}</span>
            <span className="stat-label">
              starts in 24 h{badDies ? ` · ${badDies} crash${badDies > 1 ? 'es' : ''}` : ''} · {d.restartCount} automatic restarts
            </span>
          </button>
        </div>
      )}

      <div className="card-grid">
        <section className="card">
          <h3>State</h3>
          <dl className="facts">
            <Fact k="Status">
              {d.state.status}
              {d.state.health && ` · health ${d.state.health.status}${d.state.health.failingStreak ? ` (${d.state.health.failingStreak} failed checks in a row)` : ''}`}
            </Fact>
            {running ? (
              <Fact k="Started">
                {dateTime.format(new Date(d.state.startedAt))} ({ago(Date.parse(d.state.startedAt))})
              </Fact>
            ) : (
              d.state.finishedAt !== ZERO_DATE && (
                <Fact k="Stopped">
                  {dateTime.format(new Date(d.state.finishedAt))} · exit {d.state.exitCode} ({exitMeaning(d.state.exitCode)})
                  {d.state.oomKilled && <strong className="error"> · killed for using too much memory</strong>}
                </Fact>
              )
            )}
            {d.state.error && (
              <Fact k="Error">
                <span className="error">{d.state.error}</span>
              </Fact>
            )}
            <Fact k="Restart policy">
              {d.restartPolicy}
              {d.restartPolicy === 'on-failure' && d.restartMaxRetries ? ` (up to ${d.restartMaxRetries})` : ''} · restarted {d.restartCount} times by Docker
            </Fact>
            <Fact k="Created">{dateTime.format(new Date(d.created))}</Fact>
            <Fact k="Image">
              <span className="mono small">{d.image}</span> <span className="muted small mono">{d.imageId.slice(7, 19)}</span>
            </Fact>
            {d.compose.project && (
              <Fact k="Compose">
                <span className="mono small">
                  {d.compose.project} / {d.compose.service}
                </span>
                {d.compose.workingDir && <div className="mono small muted">{d.compose.workingDir}</div>}
              </Fact>
            )}
          </dl>
        </section>

        <section className="card">
          <h3>Resources</h3>
          {running && s && (
            <div className="meters">
              <Meter
                used={s.memory}
                total={memLimit}
                label={
                  <>
                    <strong>{bytes(s.memory)}</strong> of {bytes(memLimit)} {d.resources.memory ? 'limit' : '(no limit: the whole VM)'}
                  </>
                }
              />
              <Meter
                used={s.cpuPercent ?? 0}
                total={cpuCap * 100}
                label={
                  <>
                    <strong>{percent(s.cpuPercent)}</strong> CPU of {cpuCap * 100}% {d.resources.cpus ? 'limit' : `(no limit: ${vmCpus} CPUs)`}
                  </>
                }
              />
              {d.resources.pidsLimit && s.pids != null && (
                <Meter
                  used={s.pids}
                  total={d.resources.pidsLimit}
                  label={
                    <>
                      <strong>{s.pids}</strong> of {d.resources.pidsLimit} processes
                    </>
                  }
                />
              )}
            </div>
          )}
          <dl className="facts">
            <Fact k="Memory limit">{d.resources.memory ? bytes(d.resources.memory) : <span className="muted">none</span>}</Fact>
            {d.resources.memoryReservation > 0 && <Fact k="Reservation">{bytes(d.resources.memoryReservation)}</Fact>}
            {d.resources.memory > 0 && (
              <Fact k="Swap">{d.resources.memorySwap === -1 ? 'unlimited' : d.resources.memorySwap > 0 ? bytes(d.resources.memorySwap - d.resources.memory) : `default (${bytes(d.resources.memory)})`}</Fact>
            )}
            <Fact k="CPU limit">{d.resources.cpus ? `${d.resources.cpus} CPU` : <span className="muted">none</span>}</Fact>
            {d.resources.cpuShares > 0 && d.resources.cpuShares !== 1024 && <Fact k="CPU weight">{d.resources.cpuShares} (default 1024)</Fact>}
            {d.resources.cpuset && <Fact k="CPU set">{d.resources.cpuset}</Fact>}
            <Fact k="Process limit">{d.resources.pidsLimit ?? <span className="muted">none</span>}</Fact>
            {d.resources.shmSize > 0 && <Fact k="Shared memory">{bytes(d.resources.shmSize)}</Fact>}
            {d.resources.oomKillDisable && <Fact k="OOM killer">disabled</Fact>}
            {d.resources.ulimits.length > 0 && (
              <Fact k="Ulimits">
                <span className="mono small">{d.resources.ulimits.map((u) => `${u.name}=${u.soft}:${u.hard}`).join(' ')}</span>
              </Fact>
            )}
          </dl>
        </section>

        <section className="card">
          <h3>Security</h3>
          <dl className="facts">
            <Fact k="Privileged">{d.security.privileged ? <span className="badge bad">yes</span> : 'no'}</Fact>
            <Fact k="User">{d.security.user || <span className="muted">image default (often root)</span>}</Fact>
            <Fact k="Root filesystem">{d.security.readOnlyRoot ? 'read-only' : 'writable'}</Fact>
            <Fact k="Capabilities">
              <div className="chips">
                {d.security.capDrop.map((x) => (
                  <span key={`d${x}`} className="chip">
                    −{x}
                  </span>
                ))}
                {d.security.capAdd.map((x) => (
                  <span key={`a${x}`} className="chip">
                    +{x}
                  </span>
                ))}
                {!d.security.capDrop.length && !d.security.capAdd.length && <span className="muted">Docker defaults</span>}
              </div>
            </Fact>
            {d.security.securityOpt.length > 0 && (
              <Fact k="Options">
                <span className="mono small">{d.security.securityOpt.join(', ')}</span>
              </Fact>
            )}
            <Fact k="Network mode">{d.security.networkMode || 'default'}</Fact>
            {d.security.pidMode && <Fact k="PID namespace">{d.security.pidMode}</Fact>}
            {d.security.ipcMode && d.security.ipcMode !== 'private' && d.security.ipcMode !== 'shareable' && <Fact k="IPC">{d.security.ipcMode}</Fact>}
            {d.security.devices > 0 && <Fact k="Devices">{d.security.devices}</Fact>}
            {d.security.init && <Fact k="Init">yes</Fact>}
          </dl>
        </section>

        <section className="card">
          <h3>How it runs</h3>
          <dl className="facts">
            <Fact k="Command">
              <span className="mono small">{d.config.command.join(' ') || '—'}</span>
            </Fact>
            {d.config.workingDir && (
              <Fact k="Working dir">
                <span className="mono small">{d.config.workingDir}</span>
              </Fact>
            )}
            <Fact k="Health check">
              {d.config.healthcheck ? (
                <>
                  <span className="mono small">{d.config.healthcheck.test.slice(1).join(' ')}</span>
                  <div className="muted small">
                    every {duration(nsToSeconds(d.config.healthcheck.interval || 30e9))}, timeout {duration(nsToSeconds(d.config.healthcheck.timeout || 30e9))},{' '}
                    {d.config.healthcheck.retries || 3} retries
                  </div>
                </>
              ) : (
                <span className="muted">none</span>
              )}
            </Fact>
            <Fact k="Logs">
              {d.config.log.driver}
              {Object.keys(d.config.log.options).length ? (
                <span className="muted small"> · {Object.entries(d.config.log.options).map(([k, v]) => `${k}=${v}`).join(', ')}</span>
              ) : d.config.log.driver === 'json-file' ? (
                <span className="muted small"> · no size limit</span>
              ) : null}
            </Fact>
            {(d.config.stopSignal || d.config.stopTimeout != null) && (
              <Fact k="Stop">
                {d.config.stopSignal || 'SIGTERM'}
                {d.config.stopTimeout != null && `, ${d.config.stopTimeout} s grace`}
              </Fact>
            )}
          </dl>
          <p className="muted small">Environment variables are not shown: they often contain passwords. Secrets in commands are hidden.</p>
        </section>
      </div>

      {d.state.health?.lastChecks.length ? (
        <section className="card">
          <h3>Last health checks</h3>
          <ul className="checks">
            {d.state.health.lastChecks
              .slice()
              .reverse()
              .map((ch, i) => (
                <li key={i}>
                  <span className={ch.exitCode === 0 ? 'badge ok' : 'badge bad'}>{ch.exitCode === 0 ? 'pass' : `exit ${ch.exitCode}`}</span>{' '}
                  <span className="muted small">{dateTime.format(new Date(ch.at))}</span>
                  {ch.output.trim() && <pre className="check-output">{ch.output.trim()}</pre>}
                </li>
              ))}
          </ul>
        </section>
      ) : null}

      <section className="card">
        <h3>Ports and networks</h3>
        {d.ports.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Container port</th>
                  <th>Published on</th>
                </tr>
              </thead>
              <tbody>
                {d.ports.map((p, i) => (
                  <tr key={i}>
                    <td className="mono small">{p.container}</td>
                    <td className="mono small">
                      {p.hostPort ? `${p.hostIp === '0.0.0.0' || p.hostIp === '' ? 'all addresses' : p.hostIp === '::' ? 'all addresses (IPv6)' : p.hostIp}:${p.hostPort}` : <span className="muted">not published</span>}
                      {p.hostIp === '127.0.0.1' && <span className="muted"> (this machine only)</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Network</th>
                <th>IP</th>
                <th>Names other containers use</th>
              </tr>
            </thead>
            <tbody>
              {d.networks.map((n) => (
                <tr key={n.name}>
                  <td className="mono small">{n.name}</td>
                  <td className="mono small">{n.ip || '—'}</td>
                  <td className="mono small">{n.aliases.filter((a) => !/^[a-f0-9]{12}$/.test(a)).join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h3>Mounts</h3>
        {d.mounts.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Inside the container</th>
                  <th>From</th>
                  <th>Access</th>
                </tr>
              </thead>
              <tbody>
                {d.mounts.map((m) => (
                  <tr key={m.destination}>
                    <td className="mono small">{m.destination}</td>
                    <td className="mono small">
                      {m.source} <span className="muted">({m.type})</span>
                    </td>
                    <td>{m.rw ? 'read-write' : 'read-only'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">None.</p>
        )}
      </section>
    </>
  );
}

// ---------------------------------------------------------------- metrics

interface SeriesData {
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

export const RANGES: Array<[number, string]> = [
  [900, '15 min'],
  [3600, '1 h'],
  [6 * 3600, '6 h'],
  [86400, '24 h'],
  [7 * 86400, '7 d'],
  [30 * 86400, '30 d'],
  [90 * 86400, '90 d'],
];

export function RangePicker({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <div className="segmented" role="group" aria-label="Time range">
      {RANGES.map(([v, label]) => (
        <button key={v} className={v === value ? 'on' : undefined} aria-pressed={v === value} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function stats(values: Array<number | null>, peaks?: Array<number | null>) {
  const nums = values.filter((v): v is number => v != null);
  const peakNums = (peaks ?? values).filter((v): v is number => v != null);
  if (!nums.length) return null;
  return { avg: nums.reduce((a, b) => a + b, 0) / nums.length, max: Math.max(...peakNums), last: nums[nums.length - 1]! };
}

function Summary({ values, peaks, format }: { values: Array<number | null>; peaks?: Array<number | null>; format: (v: number) => string }) {
  const st = stats(values, peaks);
  if (!st) return null;
  return (
    <>
      <span>
        now <strong>{format(st.last)}</strong>
      </span>
      <span>
        average <strong>{format(st.avg)}</strong>
      </span>
      <span>
        peak <strong>{format(st.max)}</strong>
      </span>
    </>
  );
}

const pct = (v: number) => (v < 10 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`);
const rateShort = (v: number) => `${bytes(v)}/s`;
const count = (v: number) => String(Math.round(v));

/** Columns -> CSV text, one row per sample. */
function toCsv(data: SeriesData): string {
  const head = 'time,cpu_percent,cpu_peak_percent,memory_bytes,memory_peak_bytes,memory_limit_bytes,net_rx_Bps,net_tx_Bps,disk_read_Bps,disk_write_Bps,pids';
  const rows = data.t.map((t, i) =>
    [new Date(t * 1000).toISOString(), data.cpu[i], data.cpuMax[i], data.mem[i], data.memMax[i], data.memLimit[i], data.netRx[i], data.netTx[i], data.blkRead[i], data.blkWrite[i], data.pids[i]]
      .map((v) => (v == null ? '' : typeof v === 'number' ? String(Math.round(v * 100) / 100) : v))
      .join(','),
  );
  return [head, ...rows].join('\n');
}

function Metrics({ name, detail, vmMemory, vmCpus, onPick }: { name: string; detail: Detail | null; vmMemory: number; vmCpus: number; onPick?: (t: number) => void }) {
  const [range, setRange] = useState(3600);
  const [answer, setAnswer] = useState<{ from: number; to: number; res: number; series: Record<string, SeriesData> } | null>(null);
  const [events, setEvents] = useState<DockerEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([
      api<{ from: number; to: number; res: number; series: Record<string, SeriesData> }>(`/api/docker/metrics?names=${encodeURIComponent(name)}&range=${range}`),
      api<{ events: DockerEvent[] }>(`/api/docker/events?name=${encodeURIComponent(name)}&range=${range}&actions=start,die,oom,health_status`),
    ])
      .then(([m, e]) => {
        setAnswer(m);
        setEvents(e.events);
        setError('');
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [name, range]);
  usePoll(load, range <= 6 * 3600 ? 10_000 : 60_000);

  const raw = answer?.series[name];
  const data = useMemo(() => {
    if (!raw || !answer) return null;
    const keys = ['cpu', 'cpuMax', 'mem', 'memMax', 'memLimit', 'netRx', 'netTx', 'blkRead', 'blkWrite', 'pids'] as const;
    const g = withGaps(raw.t, keys.map((k) => raw[k]), answer.res);
    const out = { t: g.t } as SeriesData;
    keys.forEach((k, i) => (out[k] = g.columns[i]!));
    return out;
  }, [raw, answer]);

  const markers: Marker[] = useMemo(
    () =>
      events
        .filter((e) => e.action !== 'health_status' || e.health === 'unhealthy')
        .map((e) => {
          const { text, bad } = eventText(e);
          return { t: e.t, label: `${shortDateTime.format(new Date(e.t * 1000))} · ${text}`, bad };
        }),
    [events],
  );

  if (error) return <p className="error">{error}</p>;
  const from = answer?.from ?? 0;
  const to = answer?.to ?? 0;
  const rolled = (answer?.res ?? 10) > 10;
  const memLimit = detail?.resources.memory ?? 0;
  const cpuLimit = detail?.resources.cpus ?? 0;
  const resLabel = answer ? (answer.res === 10 ? 'every 10 s' : answer.res === 60 ? '1-minute averages' : '15-minute averages') : '';

  function download() {
    if (!data) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([toCsv(data)], { type: 'text/csv' }));
    a.download = `${name}-metrics-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  return (
    <>
      <div className="toolbar">
        <RangePicker value={range} onChange={setRange} />
        <span className="muted small">
          {resLabel}
          {rolled && ' · the faint line is the peak'} · dotted lines mark starts, stops and crashes{onPick && ' · click a chart to see the logs at that time'}
        </span>
        <button className="ghost" onClick={download} disabled={!data?.t.length}>
          Download CSV
        </button>
      </div>
      {!answer && <p className="muted">Loading…</p>}
      {data && (
        <div className="chart-grid">
          <TimeChart
            title="CPU"
            subtitle={cpuLimit ? `% of one CPU · limit ${cpuLimit} CPU` : `% of one CPU · the VM has ${vmCpus || '?'}`}
            t={data.t}
            from={from}
            to={to}
            format={pct}
            markers={markers}
            loading={loading}
            onPick={onPick}
            series={([
              { label: 'CPU', values: data.cpu },
              ...(rolled ? [{ label: 'peak', values: data.cpuMax, kind: 'peak' as const }] : []),
              ...(cpuLimit ? [{ label: 'limit', values: data.t.map(() => cpuLimit * 100), kind: 'limit' as const }] : []),
            ] as ChartSeries[])}
            summary={<Summary values={data.cpu} peaks={rolled ? data.cpuMax : undefined} format={pct} />}
          />
          <TimeChart
            title="Memory"
            subtitle={memLimit ? `limit ${bytes(memLimit)}` : `no limit · the VM has ${bytes(vmMemory)}`}
            t={data.t}
            from={from}
            to={to}
            format={bytes}
            markers={markers}
            loading={loading}
            onPick={onPick}
            series={([
              { label: 'memory', values: data.mem },
              ...(rolled ? [{ label: 'peak', values: data.memMax, kind: 'peak' as const }] : []),
              ...(memLimit ? [{ label: 'limit', values: data.memLimit, kind: 'limit' as const }] : []),
            ] as ChartSeries[])}
            summary={<Summary values={data.mem} peaks={rolled ? data.memMax : undefined} format={bytes} />}
          />
          <TimeChart
            title="Network"
            subtitle="bytes per second"
            t={data.t}
            from={from}
            to={to}
            format={rateShort}
            markers={markers}
            loading={loading}
            onPick={onPick}
            series={[
              { label: 'received', values: data.netRx, slot: 1 },
              { label: 'sent', values: data.netTx, slot: 2 },
            ]}
            summary={
              <>
                <span>
                  received avg <strong>{rate(stats(data.netRx)?.avg)}</strong>
                </span>
                <span>
                  sent avg <strong>{rate(stats(data.netTx)?.avg)}</strong>
                </span>
              </>
            }
          />
          <TimeChart
            title="Disk I/O"
            subtitle="bytes per second"
            t={data.t}
            from={from}
            to={to}
            format={rateShort}
            markers={markers}
            loading={loading}
            onPick={onPick}
            series={[
              { label: 'read', values: data.blkRead, slot: 1 },
              { label: 'written', values: data.blkWrite, slot: 2 },
            ]}
            summary={
              <>
                <span>
                  read avg <strong>{rate(stats(data.blkRead)?.avg)}</strong>
                </span>
                <span>
                  written avg <strong>{rate(stats(data.blkWrite)?.avg)}</strong>
                </span>
              </>
            }
          />
          <TimeChart
            title="Processes"
            subtitle={detail?.resources.pidsLimit ? `limit ${detail.resources.pidsLimit}` : 'PIDs'}
            t={data.t}
            from={from}
            to={to}
            format={count}
            markers={markers}
            loading={loading}
            onPick={onPick}
            series={[{ label: 'processes', values: data.pids }]}
            summary={<Summary values={data.pids} format={count} />}
          />
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- processes

function Processes({ c }: { c: Container }) {
  const [top, setTop] = useState<{ titles: string[]; processes: string[][] } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    if (c.state !== 'running') return;
    api<{ titles: string[]; processes: string[][] }>(`/api/docker/containers/${c.id}/top`)
      .then((r) => {
        setTop(r);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, [c.id, c.state]);
  usePoll(load, 5000);
  if (c.state !== 'running') return <p className="muted">The container isn’t running.</p>;
  if (error) return <p className="error">{error}</p>;
  if (!top) return <p className="muted">Loading…</p>;
  const cpuCol = top.titles.indexOf('%CPU');
  const rows = cpuCol >= 0 ? [...top.processes].sort((a, b) => Number(b[cpuCol]) - Number(a[cpuCol])) : top.processes;
  const rssCol = top.titles.indexOf('RSS');
  return (
    <>
      <p className="muted small">
        {top.processes.length} processes · refreshed every 5 s · PIDs are the VM’s · %CPU is the average since each process started · secrets in commands are hidden
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {top.titles.map((t) => (
                <th key={t} className={/^(%CPU|%MEM|RSS|PID|PPID)$/.test(t) ? 'num' : undefined}>
                  {t === 'RSS' ? 'Memory' : t === 'ELAPSED' ? 'Running for' : t}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((p, i) => (
              <tr key={i}>
                {p.map((v, j) => (
                  <td key={j} className={j === rssCol || /^(%CPU|%MEM|PID|PPID)$/.test(top.titles[j]!) ? 'num small' : top.titles[j] === 'COMMAND' || top.titles[j] === 'CMD' ? 'mono small' : 'small'}>
                    {j === rssCol ? bytes(Number(v) * 1024) : v}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- events

function Events({ name, onLogs }: { name: string; onLogs?: (t: number) => void }) {
  const [range, setRange] = useState(7 * 86400);
  const [events, setEvents] = useState<DockerEvent[] | null>(null);
  const [error, setError] = useState('');
  const [healthToo, setHealthToo] = useState(true);
  const load = useCallback(() => {
    api<{ events: DockerEvent[] }>(`/api/docker/events?name=${encodeURIComponent(name)}&range=${range}&limit=2000`)
      .then((r) => {
        setEvents(r.events);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, [name, range]);
  usePoll(load, 15_000);
  const shown = (events ?? []).filter((e) => healthToo || e.action !== 'health_status');
  return (
    <>
      <div className="toolbar">
        <RangePicker value={range} onChange={setRange} />
        <label className="inline check">
          <input type="checkbox" checked={healthToo} onChange={(e) => setHealthToo(e.target.checked)} /> Health changes
        </label>
      </div>
      <p className="muted small">Recorded by Berlina (Docker itself forgets them), kept 90 days. History starts on 27 Nov 2026.</p>
      {error && <p className="error">{error}</p>}
      {events && !shown.length && <p className="muted">Nothing happened in this range.</p>}
      {shown.length > 0 && (
        <div className="table-wrap">
          <table className="event-list">
            <thead>
              <tr>
                <th>When</th>
                <th>What</th>
                <th aria-label="Logs" />
              </tr>
            </thead>
            <tbody>
              {shown.map((e, i) => {
                const { text, bad } = eventText(e);
                return (
                  <tr key={i}>
                    <td className="small nowrap">
                      {dateTime.format(new Date(e.t * 1000))} <span className="muted">· {ago(e.t * 1000)}</span>
                    </td>
                    <td className={bad ? 'error' : undefined}>{text}</td>
                    <td className="actions">
                      {onLogs && (
                        <button className="ghost" onClick={() => onLogs(e.t)}>
                          Logs then
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- filesystem changes

function Changes({ id }: { id: string }) {
  const [r, setR] = useState<{ total: number; added: number; changed: number; deleted: number; items: Array<{ path: string; kind: 'added' | 'changed' | 'deleted' }> } | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const load = useCallback(() => {
    setError('');
    api<typeof r>(`/api/docker/containers/${id}/changes`)
      .then(setR)
      .catch((e: Error) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);
  const f = filter.trim().toLowerCase();
  const items = (r?.items ?? []).filter((i) => !f || i.path.toLowerCase().includes(f));
  return (
    <>
      <p className="muted small">
        Files written inside the container since it was created from its image. Data in volumes and mounted folders doesn’t count here. A long list
        often means the container keeps data it would lose when recreated.
      </p>
      {error && <p className="error">{error}</p>}
      {!r && !error && <p className="muted">Loading…</p>}
      {r && (
        <>
          <div className="toolbar">
            <input className="search" placeholder="Filter paths" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter paths" />
            <span className="small">
              <span className="kind-added">{r.added} added</span> · <span className="kind-changed">{r.changed} changed</span> ·{' '}
              <span className="kind-deleted">{r.deleted} deleted</span>
            </span>
            <button className="ghost" onClick={load}>
              Refresh
            </button>
          </div>
          {r.total > r.items.length && <p className="muted small">Showing the first {r.items.length} of {r.total}.</p>}
          <pre className="json">
            {items.map((i) => `${i.kind === 'added' ? 'A' : i.kind === 'deleted' ? 'D' : 'C'}  ${i.path}`).join('\n') || 'No changes.'}
          </pre>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- inspect

function Inspect({ id, name }: { id: string; name: string }) {
  const [json, setJson] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    api<unknown>(`/api/docker/containers/${id}/inspect`)
      .then((r) => setJson(JSON.stringify(r, null, 2)))
      .catch((e: Error) => setError(e.message));
  }, [id]);
  return (
    <>
      <div className="toolbar">
        <span className="muted small">Docker’s inspect answer without environment variables, app labels or secrets in commands.</span>
        <button
          className="ghost"
          disabled={!json}
          onClick={() =>
            navigator.clipboard.writeText(json).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            })
          }
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button
          className="ghost"
          disabled={!json}
          onClick={() => {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
            a.download = `${name}-inspect.json`;
            a.click();
            URL.revokeObjectURL(a.href);
          }}
        >
          Download
        </button>
      </div>
      {error && <p className="error">{error}</p>}
      {!json && !error && <p className="muted">Loading…</p>}
      {json && <pre className="json">{json}</pre>}
    </>
  );
}

