import { useCallback, useState } from 'react';
import { api } from '../api';
import { usePoll } from '../components';
import { ago, bytes } from '../format';

interface Volume {
  name: string;
  mount: string;
  kind: 'internal' | 'external';
  bus: string | null;
  filesystem: string | null;
  device: string | null;
  media: string | null;
  smart: string | null;
  size: number;
  used: number;
  free: number;
  used_percent: number | null;
  in_colima: string | null;
  writable?: boolean | null;
}

interface HostView {
  platform?: 'macos' | 'linux';
  status: {
    platform?: 'macos' | 'linux';
    generated_at: string;
    host: {
      name: string;
      model: string | null;
      macos: string | null;
      os?: string | null;
      cpus: number;
      uptime_seconds: number | null;
      load: number[];
      memory: { total: number; free_percent: number | null };
      swap: { total: number | null; used: number | null };
    };
    battery: { percent: number | null; state: string | null; on_ac_power: boolean | null; cycle_count: number | null; health: string | null; max_capacity_percent: number | null } | null;
    volumes: Volume[];
    missing_volumes: string[];
    colima: { status: string; cpus: number; memory: number; disk: number } | null;
    jellyfin: { updated_at: string; app_running: boolean; health: string; version: string; server_uptime: string; server_memory_mb: number } | null;
    jobs: Array<{ label: string; pid: number | null; last_exit: number | null }>;
    errors: string[];
  } | null;
  ageSeconds: number | null;
  stale: boolean;
  vmDisk: { size: number; used: number; free: number } | null;
  alerts: Array<{ level: 'bad' | 'warn'; text: string }>;
}

function duration(s: number | null | undefined): string {
  if (s == null) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

function Usage({ used, size, label }: { used: number; size: number; label: string }) {
  const pct = size ? (used / size) * 100 : 0;
  const level = pct >= 95 ? 'bad' : pct >= 90 ? 'warn' : 'ok';
  return (
    <div className="usage">
      <div className="usage-bar" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
        <span className={`usage-fill ${level}`} style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <div className="usage-text">
        <strong>{Math.round(pct)}%</strong> used · {bytes(size - used)} free of {bytes(size)}
      </div>
    </div>
  );
}

const COLIMA_ACCESS: Record<string, string> = { rw: 'Docker: read-write', ro: 'Docker: read-only', 'home only': 'Docker: home folder only' };

export function Server() {
  const [view, setView] = useState<HostView | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    api<HostView>('/api/host')
      .then((v) => {
        setView(v);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  usePoll(load, 30_000);

  const s = view?.status;
  const mac = (s?.platform ?? view?.platform) !== 'linux';
  const machine = mac ? 'Mac' : 'server';
  return (
    <>
      <div className="title-row">
        <h1>Server</h1>
        <button className="ghost" onClick={load}>
          Refresh
        </button>
      </div>
      <p className="muted lead">
        Drives and the {machine} itself{s ? `, as of ${ago(Date.parse(s.generated_at))}` : ''}. A job on the {machine} checks every 5 minutes.
      </p>
      {error && <p className="error">{error}</p>}
      {!view && !error && <p className="muted">Loading…</p>}

      {view && (
        <section className={`alerts ${view.alerts.some((a) => a.level === 'bad') ? 'bad' : view.alerts.length ? 'warn' : 'ok'}`} aria-label="Alerts">
          {view.alerts.length ? (
            <ul>
              {view.alerts.map((a, i) => (
                <li key={i}>
                  <span className={`badge ${a.level}`}>{a.level === 'bad' ? 'Problem' : 'Check'}</span> {a.text}
                </li>
              ))}
            </ul>
          ) : (
            <p>
              <span className="badge ok">All good</span> Every drive is mounted, nothing is nearly full, and every job ran cleanly.
            </p>
          )}
        </section>
      )}

      {s && (
        <>
          <h2 className="section-title">Drives</h2>
          <div className="drive-grid">
            {s.volumes.map((v) => (
              <article key={v.mount} className="card drive">
                <div className="drive-head">
                  <h3>{v.name}</h3>
                  <span className="muted small">{v.kind === 'internal' ? 'Internal' : v.bus ?? 'External'}</span>
                </div>
                <Usage used={v.used} size={v.size} label={`${v.name} usage`} />
                <dl className="facts small">
                  <dt>Drive</dt>
                  <dd>{v.media ?? '—'}</dd>
                  <dt>Format</dt>
                  <dd>{v.filesystem ?? '—'}</dd>
                  <dt>Health</dt>
                  <dd>{v.smart === 'Verified' ? 'SMART verified' : v.smart === 'Not Supported' ? (mac ? 'Not reported over USB' : 'Not reported by the drive') : (v.smart ?? '—')}</dd>
                  <dt>Access</dt>
                  <dd>
                    {mac
                      ? v.in_colima
                        ? COLIMA_ACCESS[v.in_colima] ?? v.in_colima
                        : 'Not visible to Docker'
                      : v.writable === false
                        ? 'Read-only'
                        : 'Read and write'}
                  </dd>
                </dl>
              </article>
            ))}
            {s.missing_volumes.map((name) => (
              <article key={name} className="card drive missing">
                <div className="drive-head">
                  <h3>{name}</h3>
                  <span className="badge bad">Not mounted</span>
                </div>
                <p className="muted small">Expected but not connected. After a restart this drive sometimes needs to be replugged.</p>
              </article>
            ))}
          </div>

          <div className="host-grid">
            <article className="card">
              <h2>{s.host.name}</h2>
              <dl className="facts small">
                <dt>{mac ? 'macOS' : 'System'}</dt>
                <dd>
                  {mac ? s.host.macos : s.host.os ?? '—'} {s.host.model && <span className="muted">· {s.host.model}</span>}
                </dd>
                <dt>Up for</dt>
                <dd>{duration(s.host.uptime_seconds)}</dd>
                <dt>Load</dt>
                <dd>
                  {s.host.load.map((l) => l.toFixed(2)).join(' · ')} <span className="muted">({s.host.cpus} cores; 1, 5, 15 min)</span>
                </dd>
                <dt>Memory</dt>
                <dd>
                  {bytes(s.host.memory.total)}
                  {s.host.memory.free_percent != null && `, ${s.host.memory.free_percent}% free`}
                </dd>
                <dt>Swap</dt>
                <dd>{s.host.swap.used ? `${bytes(s.host.swap.used)} used` : 'none in use'}</dd>
                {s.battery && (
                  <>
                    <dt>Power</dt>
                    <dd>
                      {s.battery.on_ac_power ? 'Charger connected' : <span className="error">On battery</span>} · {s.battery.percent}%
                    </dd>
                    <dt>Battery</dt>
                    <dd>
                      {s.battery.health ?? '—'}, {s.battery.max_capacity_percent ?? '—'}% of original capacity, {s.battery.cycle_count ?? '—'} cycles
                    </dd>
                  </>
                )}
              </dl>
            </article>

            <article className="card">
              <h2>{mac ? 'Docker (Colima)' : 'Docker'}</h2>
              <dl className="facts small">
                <dt>Status</dt>
                <dd>{mac ? (s.colima ? s.colima.status : 'unknown') : 'Running'}</dd>
                {mac && s.colima && (
                  <>
                    <dt>VM size</dt>
                    <dd>
                      {s.colima.cpus} CPUs · {bytes(s.colima.memory)} memory
                    </dd>
                  </>
                )}
              </dl>
              {view.vmDisk && (
                <>
                  <h3>{mac ? 'VM disk' : 'Disk'}</h3>
                  <Usage used={view.vmDisk.used} size={view.vmDisk.size} label={mac ? 'Colima VM disk usage' : "Docker's disk usage"} />
                </>
              )}
            </article>

            {s.jellyfin && (
            <article className="card">
              <h2>Jellyfin</h2>
              {s.jellyfin ? (
                <dl className="facts small">
                  <dt>App</dt>
                  <dd>{s.jellyfin.app_running ? <span className="badge ok">Running</span> : <span className="badge bad">Not running</span>}</dd>
                  <dt>Health</dt>
                  <dd>{s.jellyfin.health}</dd>
                  <dt>Version</dt>
                  <dd>{s.jellyfin.version}</dd>
                  <dt>Up for</dt>
                  <dd>{s.jellyfin.server_uptime || '—'}</dd>
                  <dt>Memory</dt>
                  <dd>{s.jellyfin.server_memory_mb} MB</dd>
                  <dt>Checked</dt>
                  <dd>{ago(Date.parse(s.jellyfin.updated_at))}</dd>
                </dl>
              ) : (
                <p className="muted small">No status from Charlie's Jellyfin job.</p>
              )}
            </article>
            )}
          </div>

          <h2 className="section-title">Background jobs on the {machine}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Now</th>
                  <th>Last run</th>
                </tr>
              </thead>
              <tbody>
                {s.jobs.map((j) => (
                  <tr key={j.label} className={j.last_exit && !j.pid ? 'warn-row' : undefined}>
                    <td className="mono small">{j.label}</td>
                    <td>{j.pid ? <span className="badge ok">Running</span> : <span className="muted small">idle</span>}</td>
                    <td>{j.last_exit ? <span className="badge bad">exit {j.last_exit}</span> : <span className="muted small">ok</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {s.errors.length > 0 && (
            <p className="muted small">
              The status job had trouble reading: {s.errors.join('; ')}
            </p>
          )}
        </>
      )}
    </>
  );
}
