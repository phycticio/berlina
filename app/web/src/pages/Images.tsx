import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { ConfirmDialog, Dialog, usePoll, type ConfirmRequest } from '../components';
import { ago, bytes, dateTime } from '../format';
import { Link } from '../nav';

interface Image {
  id: string;
  tags: string[];
  created: number;
  size: number;
  dangling: boolean;
  usedBy: string[];
}

interface DiskUsage {
  images: { count: number; size: number; unused: number };
  containers: { count: number; writable: number };
  volumes: { count: number; size: number; unused: number };
  buildCache: { size: number; reclaimable: number };
}

type Show = 'all' | 'unused' | 'dangling';

export function Images() {
  const [images, setImages] = useState<Image[] | null>(null);
  const [df, setDf] = useState<{ at: number; df: DiskUsage } | null>(null);
  const [error, setError] = useState('');
  const [show, setShow] = useState<Show>('all');
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [details, setDetails] = useState<Image | null>(null);
  const [notice, setNotice] = useState('');

  const load = useCallback((freshDf = false) => {
    api<{ images: Image[] }>('/api/docker/images')
      .then((r) => {
        setImages(r.images);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
    api<{ at: number; df: DiskUsage }>(`/api/docker/df${freshDf ? '?fresh=1' : ''}`)
      .then(setDf)
      .catch(() => {});
  }, []);
  usePoll(load, 60_000);

  const dangling = useMemo(() => (images ?? []).filter((i) => i.dangling && !i.usedBy.length), [images]);
  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (images ?? []).filter(
      (i) =>
        (show === 'all' || (show === 'unused' && !i.usedBy.length) || (show === 'dangling' && i.dangling)) &&
        (!f || i.tags.some((t) => t.toLowerCase().includes(f)) || i.id.includes(f) || i.usedBy.some((n) => n.includes(f))),
    );
  }, [images, show, filter]);

  function askRemove(i: Image) {
    const label = i.tags[0] ?? `untagged ${i.id.slice(7, 19)}`;
    setConfirm({
      title: 'Remove image?',
      message: `Remove ${label} (${bytes(i.size)}). No container uses it. If something needs it later, it has to be pulled or built again.`,
      confirmLabel: 'Remove',
      danger: true,
      run: async () => {
        await api(`/api/docker/images/${i.id}`, { method: 'DELETE' });
        setNotice(`Removed ${label}.`);
        load(true);
      },
    });
  }

  function askPrune() {
    const total = dangling.reduce((s, i) => s + i.size, 0);
    setConfirm({
      title: 'Clean up dangling images?',
      message: `Remove ${dangling.length} untagged images left over from rebuilds and updates, about ${bytes(total)}. Tagged images are never touched.`,
      confirmLabel: 'Clean up',
      danger: true,
      run: async () => {
        const r = await api<{ deleted: number; reclaimed: number }>('/api/docker/images/prune-dangling', { method: 'POST' });
        setNotice(`Removed ${r.deleted} images and freed ${bytes(r.reclaimed)}.`);
        load(true);
      },
    });
  }

  return (
    <>
      <div className="title-row">
        <h1>Images</h1>
        <button className="ghost" onClick={() => load(true)}>
          Refresh
        </button>
      </div>
      <p className="muted lead">Docker images on the server and the disk they use inside the Colima VM.</p>

      {df && (
        <div className="stat-row">
          <div className="stat">
            <span className="stat-value">{bytes(df.df.images.size)}</span>
            <span className="stat-label">
              {df.df.images.count} images · {bytes(df.df.images.unused)} unused
            </span>
          </div>
          <div className="stat">
            <span className="stat-value">{bytes(df.df.volumes.size)}</span>
            <span className="stat-label">
              {df.df.volumes.count} volumes · {bytes(df.df.volumes.unused)} in unused ones
            </span>
          </div>
          <div className="stat">
            <span className="stat-value">{bytes(df.df.containers.writable)}</span>
            <span className="stat-label">written inside {df.df.containers.count} containers</span>
          </div>
          <div className="stat">
            <span className="stat-value">{bytes(df.df.buildCache.size)}</span>
            <span className="stat-label">build cache · {bytes(df.df.buildCache.reclaimable)} reclaimable</span>
          </div>
        </div>
      )}
      {df && <p className="muted small">Disk use measured {ago(df.at)}.</p>}

      <div className="toolbar">
        <input className="search" placeholder="Filter by tag, id or container" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter images" />
        <div className="segmented" role="group" aria-label="Show">
          {(['all', 'unused', 'dangling'] as const).map((s) => (
            <button key={s} className={show === s ? 'on' : ''} onClick={() => setShow(s)} aria-pressed={show === s}>
              {s === 'all' ? 'All' : s === 'unused' ? 'Unused' : 'Dangling'}
            </button>
          ))}
        </div>
        <button onClick={askPrune} disabled={!dangling.length}>
          Clean up {dangling.length || ''} dangling
        </button>
      </div>

      {notice && <p className="success">{notice}</p>}
      {error && <p className="error">{error}</p>}
      {!images && !error && <p className="muted">Loading…</p>}

      {images && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Image</th>
                <th className="num">Size</th>
                <th>Created</th>
                <th>Used by</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => (
                <tr key={i.id} className={i.usedBy.length ? undefined : 'dim'}>
                  <td>
                    {i.tags.length ? (
                      i.tags.map((t) => (
                        <div key={t} className="mono small">
                          {t}
                        </div>
                      ))
                    ) : (
                      <span className="badge">untagged</span>
                    )}
                    <div className="muted small mono">{i.id.slice(7, 19)}</div>
                  </td>
                  <td className="num">{bytes(i.size)}</td>
                  <td className="small nowrap">{ago(i.created * 1000)}</td>
                  <td className="small">
                    {i.usedBy.length ? (
                      i.usedBy.map((n, k) => (
                        <span key={n}>
                          {k > 0 && ', '}
                          <Link to={`/containers/${encodeURIComponent(n)}`}>{n}</Link>
                        </span>
                      ))
                    ) : (
                      <span className="muted">nothing</span>
                    )}
                  </td>
                  <td className="actions">
                    <button className="ghost" onClick={() => setDetails(i)}>
                      Layers
                    </button>
                    {!i.usedBy.length && (
                      <button className="ghost" onClick={() => askRemove(i)}>
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
      {details && <ImageDialog image={details} onClose={() => setDetails(null)} />}
    </>
  );
}

interface ImageDetail {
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

/** What an image is made of: its build steps (newest first) and how much each one added. */
function ImageDialog({ image, onClose }: { image: Image; onClose: () => void }) {
  const [d, setD] = useState<ImageDetail | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<ImageDetail>(`/api/docker/images/${image.id}`)
      .then(setD)
      .catch((e: Error) => setError(e.message));
  }, [image.id]);
  const biggest = d ? Math.max(...d.layers.map((l) => l.size), 1) : 1;
  return (
    <Dialog title={image.tags[0] ?? image.id.slice(7, 19)} wide onClose={onClose}>
      {error && <p className="error">{error}</p>}
      {!d && !error && <p className="muted">Loading…</p>}
      {d && (
        <div className="detail">
          <dl className="facts">
            <dt>Size</dt>
            <dd>
              {bytes(d.size)} · {d.layers.filter((l) => l.size > 0).length} layers with content
            </dd>
            <dt>Built</dt>
            <dd>{dateTime.format(new Date(d.created))}</dd>
            <dt>Platform</dt>
            <dd>
              {d.os}/{d.architecture}
            </dd>
            <dt>Runs</dt>
            <dd className="mono small">{d.command.join(' ') || '—'}</dd>
            <dt>User</dt>
            <dd>{d.user || <span className="muted">root (not set)</span>}</dd>
            {d.workingDir && (
              <>
                <dt>Working dir</dt>
                <dd className="mono small">{d.workingDir}</dd>
              </>
            )}
            {d.exposedPorts.length > 0 && (
              <>
                <dt>Ports</dt>
                <dd className="mono small">{d.exposedPorts.join(', ')}</dd>
              </>
            )}
            {Object.keys(d.labels).length > 0 && (
              <>
                <dt>Labels</dt>
                <dd className="mono small">
                  {Object.entries(d.labels).map(([k, v]) => (
                    <div key={k}>
                      {k.replace(/^org\.opencontainers\.image\./, '')}: {v}
                    </div>
                  ))}
                </dd>
              </>
            )}
            {d.digests.length > 0 && (
              <>
                <dt>Digest</dt>
                <dd className="mono small ellipsis">{d.digests[0]}</dd>
              </>
            )}
          </dl>
          <h3>Build steps</h3>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th className="num">Added</th>
                  <th>Step</th>
                </tr>
              </thead>
              <tbody>
                {d.layers.map((l, k) => (
                  <tr key={k} className={l.size ? undefined : 'dim'}>
                    <td className="num nowrap small">
                      {l.size ? bytes(l.size) : '—'}
                      {l.size > 0 && (
                        <div className="usage-bar layer-bar">
                          <span className="usage-fill" style={{ width: `${(l.size / biggest) * 100}%` }} />
                        </div>
                      )}
                    </td>
                    <td className="mono small layer-step">{l.createdBy}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">Newest step first. Secrets in build steps are hidden; the image’s environment variables are not shown.</p>
        </div>
      )}
    </Dialog>
  );
}
