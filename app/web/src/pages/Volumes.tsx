// Docker volumes (size, who mounts them, unused ones) and the Server folders mounted into containers.
import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePoll } from '../components';
import { ago, bytes } from '../format';
import { Link } from '../nav';

interface Volume {
  name: string;
  driver: string;
  created: string | null;
  project: string | null;
  size: number | null;
  usedBy: Array<{ container: string; destination: string; rw: boolean; running: boolean }>;
}
interface Bind {
  source: string;
  usedBy: Array<{ container: string; destination: string; rw: boolean }>;
}

export function Volumes() {
  const [data, setData] = useState<{ at: number; volumes: Volume[]; binds: Bind[] } | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [unusedOnly, setUnusedOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const load = useCallback((fresh = false) => {
    setBusy(true);
    api<{ at: number; volumes: Volume[]; binds: Bind[] }>(`/api/docker/volumes${fresh ? '?fresh=1' : ''}`)
      .then((r) => {
        setData(r);
        setError('');
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  }, []);
  usePoll(load, 60_000);

  const f = filter.trim().toLowerCase();
  const volumes = useMemo(
    () =>
      (data?.volumes ?? []).filter(
        (v) => (!unusedOnly || !v.usedBy.length) && (!f || v.name.toLowerCase().includes(f) || (v.project ?? '').includes(f) || v.usedBy.some((u) => u.container.includes(f))),
      ),
    [data, f, unusedOnly],
  );
  const binds = useMemo(() => (data?.binds ?? []).filter((b) => !f || b.source.toLowerCase().includes(f) || b.usedBy.some((u) => u.container.includes(f))), [data, f]);
  const all = data?.volumes ?? [];
  const total = all.reduce((s, v) => s + (v.size ?? 0), 0);
  const unused = all.filter((v) => !v.usedBy.length);
  const unusedSize = unused.reduce((s, v) => s + (v.size ?? 0), 0);

  return (
    <>
      <div className="title-row">
        <h1>Volumes</h1>
        <button className="ghost" onClick={() => load(true)} disabled={busy}>
          {busy ? 'Measuring…' : 'Measure again'}
        </button>
      </div>
      <p className="muted lead">
        Where containers keep their data: Docker volumes (on Docker's disk) and folders of the server mounted into them. Sizes are measured every 5 minutes
        {data ? ` (last ${ago(data.at)})` : ''}.
      </p>
      {error && <p className="error">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && (
        <>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-value">{all.length}</span>
              <span className="stat-label">volumes · {bytes(total)}</span>
            </div>
            <button className={unusedOnly ? 'stat stat-link on' : 'stat stat-link'} onClick={() => setUnusedOnly((u) => !u)}>
              <span className="stat-value">{unused.length}</span>
              <span className="stat-label">not mounted by any container · {bytes(unusedSize)}</span>
            </button>
            <div className="stat">
              <span className="stat-value">{data.binds.length}</span>
              <span className="stat-label">Server folders mounted into containers</span>
            </div>
          </div>
          <div className="toolbar">
            <input className="search" placeholder="Filter by volume, project, container or folder" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter volumes" />
            <label className="inline check">
              <input type="checkbox" checked={unusedOnly} onChange={(e) => setUnusedOnly(e.target.checked)} /> Only unused
            </label>
          </div>

          <h2 className="section-title">Docker volumes</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Volume</th>
                  <th className="num">Size</th>
                  <th>Mounted by</th>
                </tr>
              </thead>
              <tbody>
                {volumes.map((v) => (
                  <tr key={v.name} className={v.usedBy.length ? undefined : 'dim'}>
                    <td>
                      <span className="mono small">{v.name}</span>
                      <div className="muted small">
                        {v.project ? `project ${v.project}` : v.driver}
                        {v.created && ` · created ${ago(Date.parse(v.created))}`}
                      </div>
                    </td>
                    <td className="num">{v.size == null ? <span className="muted">—</span> : bytes(v.size)}</td>
                    <td className="small">
                      {v.usedBy.length ? (
                        v.usedBy.map((u) => (
                          <div key={u.container + u.destination}>
                            <Link to={`/containers/${encodeURIComponent(u.container)}`}>{u.container}</Link>{' '}
                            <span className="mono muted">
                              {u.destination}
                              {u.rw ? '' : ' (read-only)'}
                            </span>
                            {!u.running && <span className="muted"> · stopped</span>}
                          </div>
                        ))
                      ) : (
                        <span className="muted">nothing: probably left over from a removed project</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {!unusedOnly && (
            <>
              <h2 className="section-title">Server folders mounted into containers</h2>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Folder</th>
                      <th>Mounted by</th>
                    </tr>
                  </thead>
                  <tbody>
                    {binds.map((b) => (
                      <tr key={b.source}>
                        <td className="mono small">{b.source}</td>
                        <td className="small">
                          {b.usedBy.map((u) => (
                            <div key={u.container + u.destination}>
                              <Link to={`/containers/${encodeURIComponent(u.container)}`}>{u.container}</Link>{' '}
                              <span className="mono muted">
                                {u.destination}
                                {u.rw ? '' : ' (read-only)'}
                              </span>
                            </div>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <p className="muted small">Berlina only shows volumes; it can’t create or remove them.</p>
        </>
      )}
    </>
  );
}
