import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { api } from './api';
import { usePoll } from './components';
import { baseName, type Job } from './files';
import { bytes } from './format';
import { FINISHED_SHOWN_MS, cancel, cancelAll, getUploadSummary, getUploads, pause, resume, subscribe, type UploadItem } from './uploads';

/**
 * Uploads (and copies between folders) in a drawer at the bottom right of every page.
 * Closed: one card with the overall progress. Open: a sidebar on the right with a row per file, its progress,
 * and buttons to pause, resume or cancel it. Finished items stay FINISHED_SHOWN_MS, then leave the list.
 */

/** Ask the drawer to look for copy jobs now (the Files page calls it after starting one). */
export const refreshTransfers = () => window.dispatchEvent(new Event('berlina:transfers'));

const MAX_ROWS = 300;
const driveName = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);

function timeLeft(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s left`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min left`;
  const h = Math.floor(seconds / 3600);
  return `${h} h ${Math.round((seconds % 3600) / 60)} min left`;
}

const pct = (a: number, b: number) => (b > 0 ? Math.min(100, (a / b) * 100) : 0);

function Bar({ value, state, label }: { value: number; state?: 'bad' | 'done' | 'paused'; label: string }) {
  return (
    <div className={`tbar${state ? ` ${state}` : ''}`} role="progressbar" aria-label={label} aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${value}%` }} />
    </div>
  );
}

function storedOpen(): boolean {
  try {
    return localStorage.getItem('berlina.transfers.open') === '1';
  } catch {
    return false;
  }
}

export function TransfersDrawer() {
  const uploads = useSyncExternalStore(subscribe, getUploads);
  const summary = useSyncExternalStore(subscribe, getUploadSummary);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [open, setOpenState] = useState(storedOpen);
  const [, tick] = useState(0);
  const firstSeenEnded = useRef(new Map<string, number>());
  const dismissed = useRef(new Set<string>());
  const panel = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>(null);

  const setOpen = useCallback((v: boolean) => {
    setOpenState(v);
    try {
      localStorage.setItem('berlina.transfers.open', v ? '1' : '0');
    } catch {
      /* private window */
    }
  }, []);

  const loadJobs = useCallback(() => {
    api<{ jobs: Job[] }>('/api/files/jobs')
      .then((r) => setJobs(r.jobs))
      .catch(() => {});
  }, []);
  const copying = jobs.some((j) => j.state === 'running');
  usePoll(loadJobs, copying ? 2000 : 20_000);
  useEffect(() => {
    window.addEventListener('berlina:transfers', loadJobs);
    return () => window.removeEventListener('berlina:transfers', loadJobs);
  }, [loadJobs]);

  // Copies: running ones, failed ones until dismissed (or 10 min), finished ones for a few seconds.
  const now = Date.now();
  for (const j of jobs) {
    if (j.state !== 'running' && !firstSeenEnded.current.has(j.id)) {
      // Already long over when this page first saw it: don't show it at all.
      const old = j.finishedAt !== null && now - j.finishedAt > FINISHED_SHOWN_MS;
      firstSeenEnded.current.set(j.id, old ? 0 : now);
    }
  }
  const shownJobs = jobs.filter((j) => {
    if (j.state === 'running') return true;
    if (dismissed.current.has(j.id)) return false;
    if (j.state === 'failed') return j.finishedAt !== null && now - j.finishedAt < 10 * 60_000;
    const seen = firstSeenEnded.current.get(j.id) ?? 0;
    return seen > 0 && now - seen < FINISHED_SHOWN_MS;
  });

  // Re-render while something finished is waiting to leave the list.
  const leaving = shownJobs.some((j) => j.state === 'done' || j.state === 'cancelled');
  useEffect(() => {
    if (!leaving) return;
    const id = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(id);
  }, [leaving]);

  const runningJobs = shownJobs.filter((j) => j.state === 'running');
  const totalBytes = summary.bytes + runningJobs.reduce((n, j) => n + j.bytesTotal, 0);
  const doneBytes = summary.sent + runningJobs.reduce((n, j) => n + j.bytesDone, 0);
  const overall = pct(doneBytes, totalBytes);
  const visible = uploads.length > 0 || shownJobs.length > 0;

  useEffect(() => {
    if (!open || !visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.overlay, .viewer')) {
        setOpen(false);
        opener.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, visible, setOpen]);

  useEffect(() => {
    if (open && visible) panel.current?.focus();
  }, [open, visible]);

  if (!visible) return null;

  const active = summary.active > 0 || copying;
  const left = summary.rate > 0 ? timeLeft((summary.bytes - summary.sent) / summary.rate) : '';
  const title = summary.files
    ? summary.active
      ? `Uploading ${summary.done + 1 > summary.files ? summary.files : summary.done + 1} of ${summary.files}`
      : summary.failed
        ? `${summary.failed} upload${summary.failed === 1 ? '' : 's'} failed`
        : `${summary.files === 1 ? 'Upload' : `All ${summary.files} uploads`} done`
    : copying
      ? `Copying ${runningJobs.length === 1 ? '1 item' : `${runningJobs.length} items`}`
      : 'Copies finished';
  const detail = [
    totalBytes > 0 && `${Math.round(overall)}%`,
    totalBytes > 0 && `${bytes(doneBytes)} of ${bytes(totalBytes)}`,
    summary.rate > 0 && `${bytes(summary.rate)}/s`,
    left,
    summary.files > 0 && copying && `${runningJobs.length} cop${runningJobs.length === 1 ? 'y' : 'ies'}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const overallState = !active ? (summary.failed ? 'bad' : 'done') : undefined;

  if (!open) {
    return (
      <button ref={opener} className="tdrawer-card" onClick={() => setOpen(true)} aria-expanded={false} aria-controls="transfers-panel" aria-label={`${title}. ${detail}. Show the list`}>
        <span className="tdrawer-card-head">
          <span className={summary.failed ? 'tdrawer-dot bad' : active ? 'tdrawer-dot busy' : 'tdrawer-dot done'} aria-hidden="true" />
          <strong>{title}</strong>
          <span className="tdrawer-chevron" aria-hidden="true">
            ‹
          </span>
        </span>
        <span className="tdrawer-detail">{detail}</span>
        <Bar value={overall} state={overallState} label="Overall progress" />
      </button>
    );
  }

  const rows = uploads.slice(0, MAX_ROWS);
  const hidden = uploads.length - rows.length;
  return (
    <aside id="transfers-panel" className="tdrawer-panel" aria-label="Uploads and copies" ref={panel} tabIndex={-1}>
      <header className="tdrawer-head">
        <div className="tdrawer-title">
          <h2>{title}</h2>
          <button
            className="ghost icon"
            onClick={() => {
              setOpen(false);
              window.setTimeout(() => opener.current?.focus(), 0);
            }}
            aria-label="Hide the list"
            title="Hide (Esc)"
          >
            ›
          </button>
        </div>
        <p className="tdrawer-detail">{detail || ' '}</p>
        <Bar value={overall} state={overallState} label="Overall progress" />
        {summary.active > 1 && (
          <button
            className="link small tdrawer-cancel-all"
            onClick={() => {
              if (window.confirm(`Cancel all ${summary.active} uploads that haven't finished?`)) cancelAll();
            }}
          >
            Cancel all uploads
          </button>
        )}
      </header>
      <ul className="tdrawer-list">
        {shownJobs.map((j) => (
          <JobRow
            key={j.id}
            job={j}
            onCancel={() => void api(`/api/files/jobs/${j.id}/cancel`, { method: 'POST', body: {} }).then(loadJobs)}
            onDismiss={() => {
              dismissed.current.add(j.id);
              tick((n) => n + 1);
            }}
          />
        ))}
        {rows.map((u) => (
          <UploadRow key={u.key} u={u} />
        ))}
        {hidden > 0 && <li className="tdrawer-more muted small">and {hidden.toLocaleString()} more waiting</li>}
      </ul>
    </aside>
  );
}

function UploadRow({ u }: { u: UploadItem }) {
  const name = baseName(u.rel);
  const folder = [driveName(u.root), u.dir, u.rel.includes('/') ? u.rel.slice(0, u.rel.lastIndexOf('/')) : ''].filter(Boolean).join(' / ');
  const p = u.state === 'done' ? 100 : pct(u.sent, u.size);
  const info =
    u.state === 'uploading'
      ? [`${Math.round(p)}%`, `${bytes(u.sent)} of ${bytes(u.size)}`, u.rate ? `${bytes(u.rate)}/s` : '', u.rate ? timeLeft((u.size - u.sent) / u.rate) : ''].filter(Boolean).join(' · ')
      : u.state === 'queued'
        ? `Waiting · ${bytes(u.size)}`
        : u.state === 'paused'
          ? `Paused at ${Math.round(p)}% · ${bytes(u.sent)} of ${bytes(u.size)}`
          : u.state === 'done'
            ? `Done · ${bytes(u.size)}`
            : u.state === 'cancelled'
              ? 'Cancelled'
              : (u.error ?? 'Failed');
  return (
    <li className={`tdrawer-row ${u.state}`}>
      <div className="tdrawer-row-head">
        <span className="tdrawer-name" title={u.rel}>
          {u.state === 'done' && (
            <span className="tdrawer-check" aria-hidden="true">
              ✓{' '}
            </span>
          )}
          {name}
        </span>
        <span className="tdrawer-actions">
          {u.state === 'uploading' && (
            <button className="ghost icon" onClick={() => pause(u.key)} aria-label={`Pause ${name}`} title="Pause">
              ❚❚
            </button>
          )}
          {(u.state === 'paused' || u.state === 'failed') && (
            <button className="ghost icon" onClick={() => resume(u.key)} aria-label={`Resume ${name}`} title="Resume">
              ▶
            </button>
          )}
          {u.state !== 'done' && u.state !== 'cancelled' && (
            <button className="ghost icon" onClick={() => cancel(u.key)} aria-label={`Cancel the upload of ${name}`} title="Cancel upload">
              ✕
            </button>
          )}
        </span>
      </div>
      <div className="tdrawer-where" title={folder}>
        to {folder}
      </div>
      <Bar value={p} state={u.state === 'failed' ? 'bad' : u.state === 'done' ? 'done' : u.state === 'paused' ? 'paused' : undefined} label={`${name} progress`} />
      <div className={u.state === 'failed' ? 'tdrawer-info error' : 'tdrawer-info'}>{info}</div>
    </li>
  );
}

function JobRow({ job: j, onCancel, onDismiss }: { job: Job; onCancel: () => void; onDismiss: () => void }) {
  const what = j.from.length === 1 ? baseName(j.from[0]!.split(':').slice(1).join(':')) : `${j.from.length} items`;
  const [rootId, ...rest] = j.to.split(':');
  const to = [driveName(rootId ?? ''), rest.join(':')].filter(Boolean).join(' / ');
  const p = j.state === 'done' ? 100 : pct(j.bytesDone, j.bytesTotal);
  const info =
    j.state === 'running'
      ? `${Math.round(p)}% · ${bytes(j.bytesDone)} of ${bytes(j.bytesTotal)} · ${j.filesDone} of ${j.filesTotal} files`
      : j.state === 'done'
        ? `Done · ${bytes(j.bytesTotal)}`
        : j.state === 'cancelled'
          ? 'Stopped'
          : (j.error ?? 'Failed');
  return (
    <li className={`tdrawer-row ${j.state === 'running' ? 'uploading' : j.state}`}>
      <div className="tdrawer-row-head">
        <span className="tdrawer-name" title={what}>
          {j.kind === 'move' ? 'Moving' : 'Copying'} {what}
        </span>
        <span className="tdrawer-actions">
          {j.state === 'running' && (
            <button className="ghost icon" onClick={onCancel} aria-label={`Stop ${j.kind === 'move' ? 'moving' : 'copying'} ${what}`} title="Stop">
              ✕
            </button>
          )}
          {j.state === 'failed' && (
            <button className="ghost icon" onClick={onDismiss} aria-label="Dismiss" title="Dismiss">
              ✕
            </button>
          )}
        </span>
      </div>
      <div className="tdrawer-where" title={to}>
        to {to}
      </div>
      <Bar value={p} state={j.state === 'failed' ? 'bad' : j.state === 'done' ? 'done' : undefined} label={`${what} progress`} />
      <div className={j.state === 'failed' ? 'tdrawer-info error' : 'tdrawer-info'}>{info}</div>
    </li>
  );
}
