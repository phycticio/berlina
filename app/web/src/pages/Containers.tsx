import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { ConfirmDialog, usePoll, type ConfirmRequest } from '../components';
import { Link } from '../nav';
import { Sparkline } from '../charts';
import { bytes, percent, rate } from '../format';
import { LogsDialog } from './Logs';

export interface Container {
  id: string;
  name: string;
  project: string | null;
  service: string | null;
  image: string;
  imageId: string;
  created: number;
  state: string;
  status: string;
  health: 'healthy' | 'unhealthy' | 'starting' | null;
  ports: Array<{ ip: string | null; private: number; public: number | null; type: string }>;
  protection: 'self' | 'gateway' | null;
}

export interface Stats {
  cpuPercent: number | null;
  memory: number;
  memoryLimit: number;
  netRx: number | null;
  netTx: number | null;
  blkRead: number | null;
  blkWrite: number | null;
  pids: number | null;
}

export type Action = 'start' | 'stop' | 'restart';

export function problem(c: Container): boolean {
  return c.state !== 'running' || c.health === 'unhealthy' || c.health === 'starting';
}

export function stateBadge(c: Container) {
  if (c.state === 'running') {
    if (c.health === 'unhealthy') return <span className="badge bad">Unhealthy</span>;
    if (c.health === 'starting') return <span className="badge warn">Starting</span>;
    return <span className="badge ok">{c.health === 'healthy' ? 'Healthy' : 'Running'}</span>;
  }
  if (c.state === 'restarting') return <span className="badge bad">Restarting</span>;
  if (c.state === 'paused') return <span className="badge warn">Paused</span>;
  return <span className="badge">{c.state === 'exited' ? 'Stopped' : c.state}</span>;
}

/** "Up 3 hours (healthy)" -> "3 hours"; "Exited (0) 2 days ago" -> "exit 0 · 2 days ago" */
export function shortStatus(s: string): string {
  const up = /^Up (.+?)( \(.*\))?$/.exec(s);
  if (up) return up[1]!;
  const exited = /^Exited \((\d+)\) (.+)$/.exec(s);
  if (exited) return `exit ${exited[1]} · ${exited[2]}`;
  return s;
}

/** The confirmation for start/stop/restart, shared by the list and the container page. */
export function actionRequest(c: Container, action: Action, done: () => void): ConfirmRequest {
  const verb = { start: 'Start', stop: 'Stop', restart: 'Restart' }[action];
  const warning =
    c.protection === 'self'
      ? 'This is one of Berlina’s own containers: the page stops answering for a few seconds.'
      : c.protection === 'gateway'
        ? 'This is the proxy: every site, Berlina included, is offline for a few seconds.'
        : action === 'stop'
          ? 'It stays stopped until someone starts it again (a restart policy does not bring it back).'
          : '';
  return {
    title: `${verb} ${c.name}?`,
    message: [`${verb} the container ${c.name}${c.project ? ` (project ${c.project})` : ''}.`, warning].filter(Boolean).join(' '),
    confirmLabel: verb,
    danger: action !== 'start',
    typeToConfirm: c.protection && action === 'restart' ? c.name : undefined,
    run: async (typed) => {
      await api(`/api/docker/containers/${c.id}/${action}`, { method: 'POST', body: { confirmName: typed } });
      done();
    },
  };
}

type SortKey = 'name' | 'cpu' | 'mem' | 'net' | 'disk' | 'pids' | 'restarts';
const SORT_LABEL: Record<SortKey, string> = { name: 'Container', cpu: 'CPU', mem: 'Memory', net: 'Network', disk: 'Disk', pids: 'PIDs', restarts: '24 h' };

interface Sparks {
  t: number[];
  cpu: Record<string, Array<number | null>>;
  mem: Record<string, Array<number | null>>;
}
type Counts = Record<string, { starts: number; dies: number; crashes: number; ooms: number; unhealthy: number }>;

function stored<T extends string>(key: string, fallback: T): T {
  try {
    return (localStorage.getItem(key) as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}
function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* private window: just don't remember */
  }
}

export function Containers() {
  const [containers, setContainers] = useState<Container[] | null>(null);
  const [stats, setStats] = useState<Record<string, Stats>>({});
  const [vm, setVm] = useState<{ cpu: number | null; mem: number; memLimit: number; load1?: number | null } | null>(null);
  const [vmCpus, setVmCpus] = useState(0);
  const [sparks, setSparks] = useState<Sparks | null>(null);
  const [counts24, setCounts24] = useState<Counts>({});
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [grouped, setGrouped] = useState(() => stored('berlina.containers.view', 'projects') === 'projects');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>(() => {
    const [key, dir] = stored('berlina.containers.sort', 'name:asc').split(':') as [SortKey, string];
    return { key: key in SORT_LABEL ? key : 'name', desc: dir === 'desc' };
  });
  const [logs, setLogs] = useState<Container | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const load = useCallback(() => {
    api<{ containers: Container[] }>('/api/docker/containers')
      .then((r) => {
        setContainers(r.containers);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
    api<{ stats: Record<string, Stats>; vm: typeof vm; vmCpus: number }>('/api/docker/stats')
      .then((r) => {
        setStats(r.stats);
        setVm(r.vm);
        setVmCpus(r.vmCpus);
      })
      .catch(() => {});
  }, []);
  usePoll(load, 10_000);
  usePoll(() => {
    api<Sparks>('/api/docker/sparklines')
      .then(setSparks)
      .catch(() => {});
  }, 30_000);
  usePoll(() => {
    api<{ events: Counts }>('/api/docker/usage?range=86400')
      .then((r) => setCounts24(r.events))
      .catch(() => {});
  }, 60_000);

  const vmMemory = vm?.memLimit ?? 0;
  const noLimit = (s: Stats | undefined) => Boolean(s && vmMemory && s.memoryLimit >= vmMemory * 0.98);
  const crashes = (name: string) => {
    const e = counts24[name];
    return e ? e.ooms + e.crashes : 0;
  };

  const value = useCallback(
    (c: Container, key: SortKey): number | string => {
      const s = stats[c.id];
      switch (key) {
        case 'name':
          return c.name;
        case 'cpu':
          return s?.cpuPercent ?? -1;
        case 'mem':
          return s?.memory ?? -1;
        case 'net':
          return s ? (s.netRx ?? 0) + (s.netTx ?? 0) : -1;
        case 'disk':
          return s ? (s.blkRead ?? 0) + (s.blkWrite ?? 0) : -1;
        case 'pids':
          return s?.pids ?? -1;
        case 'restarts':
          return (counts24[c.name]?.starts ?? 0) + 100 * (counts24[c.name]?.ooms ?? 0);
      }
    },
    [stats, counts24],
  );

  const groups = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = (containers ?? []).filter(
      (c) => (!problemsOnly || problem(c)) && (!f || c.name.toLowerCase().includes(f) || c.image.toLowerCase().includes(f) || (c.project ?? '').includes(f)),
    );
    const cmp = (a: Container, b: Container) => {
      const va = value(a, sort.key);
      const vb = value(b, sort.key);
      const r = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number);
      return (sort.desc ? -r : r) || a.name.localeCompare(b.name);
    };
    if (!grouped) return [['', [...list].sort(cmp)] as [string, Container[]]];
    const map = new Map<string, Container[]>();
    for (const c of list) {
      const key = c.project ?? 'Standalone';
      map.set(key, [...(map.get(key) ?? []), c]);
    }
    const total = (cs: Container[]) => cs.reduce((sum, c) => sum + Math.max(0, Number(value(c, sort.key)) || 0), 0);
    return [...map.entries()]
      .map(([k, cs]) => [k, cs.sort(cmp)] as [string, Container[]])
      .sort(([a, ca], [b, cb]) =>
        sort.key === 'name'
          ? Number(cb.some(problem)) - Number(ca.some(problem)) || a.localeCompare(b) // problems first, then by name
          : (sort.desc ? total(cb) - total(ca) : total(ca) - total(cb)) || a.localeCompare(b),
      );
  }, [containers, filter, problemsOnly, grouped, sort, value]);

  const counts = useMemo(() => {
    const all = containers ?? [];
    const running = all.filter((c) => c.state === 'running');
    return {
      running: running.length,
      stopped: all.filter((c) => c.state === 'exited' || c.state === 'created' || c.state === 'dead').length,
      unhealthy: all.filter((c) => c.health === 'unhealthy' || c.state === 'restarting').length,
      noLimit: running.filter((c) => noLimit(stats[c.id])).length,
      crashed: all.filter((c) => crashes(c.name) > 0).length,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containers, stats, counts24, vmMemory]);

  const ask = (c: Container, action: Action) => setConfirm(actionRequest(c, action, load));
  const sortBy = (key: SortKey) => {
    const next = { key, desc: sort.key === key ? !sort.desc : key !== 'name' };
    setSort(next);
    store('berlina.containers.sort', `${next.key}:${next.desc ? 'desc' : 'asc'}`);
  };
  const Th = ({ k, num }: { k: SortKey; num?: boolean }) => (
    <th className={num ? 'num' : undefined} aria-sort={sort.key === k ? (sort.desc ? 'descending' : 'ascending') : undefined}>
      <button className="sort" onClick={() => sortBy(k)}>
        {SORT_LABEL[k]}
        {sort.key === k ? (sort.desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );

  return (
    <>
      <div className="title-row">
        <h1>Containers</h1>
        <button className="ghost" onClick={load}>
          Refresh
        </button>
      </div>
      <p className="muted lead">Everything running in Docker on the server. Updates every 10 seconds; the small lines are the last 15 minutes.</p>

      {containers && (
        <div className="stat-row">
          <div className="stat">
            <span className="stat-value">{counts.running}</span>
            <span className="stat-label">running · {counts.stopped} stopped</span>
          </div>
          <div className={counts.unhealthy ? 'stat bad' : 'stat'}>
            <span className="stat-value">{counts.unhealthy}</span>
            <span className="stat-label">unhealthy or restarting</span>
          </div>
          <div className={counts.crashed ? 'stat bad' : 'stat'}>
            <span className="stat-value">{counts.crashed}</span>
            <span className="stat-label">crashed or OOM in 24 h</span>
          </div>
          <Link to="/resources" className="stat stat-link">
            <span className="stat-value">{vm?.cpu != null && vmCpus ? `${Math.round(vm.cpu / vmCpus)}%` : '—'}</span>
            <span className="stat-label">VM CPU ({vmCpus || '?'} CPUs)</span>
          </Link>
          <Link to="/resources" className="stat stat-link">
            <span className="stat-value">{vm ? bytes(vm.mem) : '—'}</span>
            <span className="stat-label">VM memory of {bytes(vmMemory)}</span>
          </Link>
          <div className="stat">
            <span className="stat-value">{counts.noLimit}</span>
            <span className="stat-label">running without a memory limit</span>
          </div>
        </div>
      )}

      <div className="toolbar">
        <input className="search" placeholder="Filter by name, image or project" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter containers" />
        <div className="segmented" role="group" aria-label="View">
          {(
            [
              [true, 'By project'],
              [false, 'All'],
            ] as const
          ).map(([g, label]) => (
            <button
              key={label}
              className={grouped === g ? 'on' : undefined}
              aria-pressed={grouped === g}
              onClick={() => {
                setGrouped(g);
                store('berlina.containers.view', g ? 'projects' : 'flat');
              }}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="inline check">
          <input type="checkbox" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} /> Only problems
        </label>
      </div>

      {error && <p className="error">{error}</p>}
      {!containers && !error && <p className="muted">Loading…</p>}
      {containers && !groups.some(([, l]) => l.length) && <p className="muted">Nothing matches.</p>}

      {groups.map(([project, list]) => {
        const running = list.filter((c) => stats[c.id]);
        const cpu = running.reduce((sum, c) => sum + (stats[c.id]?.cpuPercent ?? 0), 0);
        const mem = running.reduce((sum, c) => sum + (stats[c.id]?.memory ?? 0), 0);
        return (
          <section key={project || 'all'} className="group">
            {grouped && (
              <h2 className="group-title">
                {project} <span className="muted">· {list.length}</span>
                {running.length > 0 && (
                  <span className="muted small group-total">
                    {' '}
                    · CPU {percent(cpu)} · {bytes(mem)}
                  </span>
                )}
              </h2>
            )}
            <div className="table-wrap">
              <table className="containers">
                <thead>
                  <tr>
                    <Th k="name" />
                    <th>State</th>
                    <Th k="cpu" num />
                    <Th k="mem" num />
                    <Th k="net" num />
                    <Th k="disk" num />
                    <Th k="pids" num />
                    <Th k="restarts" num />
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {list.map((c) => {
                    const s = stats[c.id];
                    const on = c.state === 'running' && s;
                    const e24 = counts24[c.name];
                    const crashed = crashes(c.name);
                    const limited = s && !noLimit(s);
                    return (
                      <tr key={c.id} className={problem(c) && c.state !== 'exited' ? 'warn-row' : c.state === 'exited' ? 'dim' : undefined}>
                        <td>
                          <Link to={`/containers/${encodeURIComponent(c.name)}`}>{c.name}</Link>
                          <div className="muted small mono ellipsis" title={c.image}>
                            {!grouped && c.project ? `${c.project} · ` : ''}
                            {c.image.length > 44 ? `${c.image.slice(0, 41)}…` : c.image}
                          </div>
                        </td>
                        <td>
                          {stateBadge(c)}
                          <div className="muted small nowrap">{shortStatus(c.status)}</div>
                        </td>
                        <td className="num">
                          {on ? (
                            <div className="metric-cell">
                              <Sparkline values={sparks?.cpu[c.name] ?? []} label={`CPU of ${c.name}, last 15 minutes`} width={64} height={20} />
                              <span>{percent(s.cpuPercent)}</span>
                            </div>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="num">
                          {on ? (
                            <div className="metric-cell">
                              <Sparkline values={sparks?.mem[c.name] ?? []} label={`Memory of ${c.name}, last 15 minutes`} width={64} height={20} />
                              <span>
                                {bytes(s.memory)}
                                <div className={limited && s.memory / s.memoryLimit > 0.9 ? 'small error' : 'muted small'}>
                                  {limited ? `${Math.round((s.memory / s.memoryLimit) * 100)}% of ${bytes(s.memoryLimit)}` : 'no limit'}
                                </div>
                              </span>
                            </div>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="num small nowrap">
                          {on ? (
                            <>
                              ↓ {rate(s.netRx)}
                              <div>↑ {rate(s.netTx)}</div>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="num small nowrap">
                          {on ? (
                            <>
                              R {rate(s.blkRead)}
                              <div>W {rate(s.blkWrite)}</div>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="num">{on ? (s.pids ?? '—') : '—'}</td>
                        <td className="num small nowrap">
                          {e24 && (e24.starts || crashed) ? (
                            <span className={crashed ? 'error' : undefined} title="Starts and crashes in the last 24 hours">
                              {e24.starts} start{e24.starts === 1 ? '' : 's'}
                              {crashed ? (
                                <div>
                                  {e24.crashes ? `${e24.crashes} crash${e24.crashes === 1 ? '' : 'es'}` : ''}
                                  {e24.crashes && e24.ooms ? ' · ' : ''}
                                  {e24.ooms ? `${e24.ooms} OOM` : ''}
                                </div>
                              ) : null}
                            </span>
                          ) : (
                            <span className="muted">—</span>
                          )}
                        </td>
                        <td className="actions">
                          <button className="ghost" onClick={() => setLogs(c)}>
                            Logs
                          </button>
                          {c.state === 'running' || c.state === 'restarting' ? (
                            <>
                              <button className="ghost" onClick={() => ask(c, 'restart')}>
                                Restart
                              </button>
                              {!c.protection && (
                                <button className="ghost" onClick={() => ask(c, 'stop')}>
                                  Stop
                                </button>
                              )}
                            </>
                          ) : (
                            <button className="ghost" onClick={() => ask(c, 'start')}>
                              Start
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}

      {logs && <LogsDialog id={logs.id} name={logs.name} onClose={() => setLogs(null)} />}
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
    </>
  );
}
