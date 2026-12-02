import { DetailedError, Upload } from 'tus-js-client';
import { getCsrf } from './api';

/**
 * Uploads in the background with the tus protocol, in 50 MB chunks (Cloudflare refuses bodies over 100 MB).
 * A dropped connection is retried for several minutes; an upload stopped by closing the tab resumes when the
 * same file is uploaded to the same folder again (tus-js-client remembers it in localStorage).
 */

export interface UploadItem {
  key: string;
  root: string;
  dir: string;
  rel: string;
  size: number;
  sent: number;
  state: 'queued' | 'uploading' | 'paused' | 'done' | 'failed' | 'cancelled';
  error: string | null;
  path: string | null;
  /** Bytes per second while uploading (smoothed), or null before it is known. */
  rate: number | null;
  /** When it ended (done or cancelled); it leaves the list FINISHED_SHOWN_MS later. */
  endedAt: number | null;
}

/** Everything added since the list was last empty, including uploads that already left it. */
export interface UploadSummary {
  files: number;
  done: number;
  failed: number;
  active: number;
  bytes: number;
  sent: number;
  /** Bytes per second, all uploads together. */
  rate: number;
}

const CHUNK = 50 * 1024 * 1024;
const PARALLEL = 2;
/** Finished uploads stay in the list this long, then go. */
export const FINISHED_SHOWN_MS = 5000;
interface Entry {
  item: UploadItem;
  file: File;
  upload: Upload | null;
  lastSent: number;
  lastAt: number;
}
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const finishedListeners = new Set<(item: UploadItem) => void>();
let snapshot: UploadItem[] = [];
// Uploads that already left the list, so the overall progress doesn't jump back when they go.
let gone = { files: 0, done: 0, bytes: 0 };
const EMPTY: UploadSummary = { files: 0, done: 0, failed: 0, active: 0, bytes: 0, sent: 0, rate: 0 };
let summary: UploadSummary = EMPTY;

function emit(): void {
  snapshot = [...entries.values()].map((e) => ({ ...e.item }));
  if (!snapshot.length) gone = { files: 0, done: 0, bytes: 0 };
  const counted = snapshot.filter((u) => u.state !== 'cancelled');
  summary = snapshot.length
    ? {
        files: gone.files + counted.length,
        done: gone.done + counted.filter((u) => u.state === 'done').length,
        failed: counted.filter((u) => u.state === 'failed').length,
        active: counted.filter((u) => u.state === 'uploading' || u.state === 'queued').length,
        bytes: gone.bytes + counted.reduce((n, u) => n + u.size, 0),
        sent: gone.bytes + counted.reduce((n, u) => n + (u.state === 'done' ? u.size : u.sent), 0),
        rate: counted.reduce((n, u) => n + (u.state === 'uploading' ? (u.rate ?? 0) : 0), 0),
      }
    : EMPTY;
  for (const l of listeners) l();
}

/** Removes a finished upload from the list a few seconds after it ended. */
function retire(key: string): void {
  window.setTimeout(() => {
    const e = entries.get(key);
    if (!e || (e.item.state !== 'done' && e.item.state !== 'cancelled')) return;
    entries.delete(key);
    if (e.item.state === 'done') gone = { files: gone.files + 1, done: gone.done + 1, bytes: gone.bytes + e.item.size };
    emit();
  }, FINISHED_SHOWN_MS);
}

export const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
export const getUploads = () => snapshot;
export const getUploadSummary = () => summary;
export const onUploadFinished = (l: (item: UploadItem) => void) => {
  finishedListeners.add(l);
  return () => void finishedListeners.delete(l);
};
export const uploadsActive = () => snapshot.some((u) => u.state === 'uploading' || u.state === 'queued');

/** Names macOS and Windows leave in folders, and Berlina would refuse anyway. */
const JUNK = /^(\.DS_Store|\._.*|Thumbs\.db|desktop\.ini|\.localized)$/i;

export function enqueue(root: string, dir: string, files: Array<{ file: File; rel: string }>): number {
  let added = 0;
  for (const { file, rel } of files) {
    if (JUNK.test(rel.split('/').pop() ?? '')) continue;
    const key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    entries.set(key, { file, upload: null, lastSent: 0, lastAt: 0, item: { key, root, dir, rel, size: file.size, sent: 0, state: 'queued', error: null, path: null, rate: null, endedAt: null } });
    added++;
  }
  emit();
  pump();
  return added;
}

function pump(): void {
  let active = [...entries.values()].filter((e) => e.item.state === 'uploading').length;
  for (const e of entries.values()) {
    if (active >= PARALLEL) break;
    if (e.item.state === 'queued') {
      start(e);
      active++;
    }
  }
}

function errorText(err: Error | DetailedError): string {
  const res = err instanceof DetailedError ? err.originalResponse : null;
  if (res) {
    try {
      const body = JSON.parse(res.getBody()) as { error?: string };
      if (body.error) return body.error;
    } catch {
      /* not JSON */
    }
    if (res.getStatus() === 401) return 'You were logged out. Log in again and add the file again to resume.';
    return `The server answered ${res.getStatus()}.`;
  }
  return 'The connection failed. Add the file again to resume where it stopped.';
}

function start(e: Entry): void {
  const { item, file } = e;
  item.state = 'uploading';
  item.error = null;
  item.rate = null;
  e.lastAt = 0;
  if (e.upload) {
    emit();
    e.upload.start();
    return;
  }
  const upload = new Upload(file, {
      endpoint: '/api/files/tus',
      chunkSize: CHUNK,
      retryDelays: [0, 1000, 3000, 5000, 10000, 20000, 30000, 60000, 60000, 60000, 60000],
      metadata: { root: item.root, dir: item.dir, filename: file.name, relativePath: item.rel },
      headers: { 'x-berlina-csrf': getCsrf() },
      storeFingerprintForResuming: true,
      removeFingerprintOnSuccess: true,
      fingerprint: (f: File) => Promise.resolve(['berlina', item.root, item.dir, item.rel, f.size, f.lastModified].join('/')),
      onProgress(sent) {
        item.sent = sent;
        // Speed over at least a second, smoothed, so the "time left" doesn't jitter.
        const now = Date.now();
        if (!e.lastAt || sent < e.lastSent) {
          e.lastAt = now;
          e.lastSent = sent;
        } else if (now - e.lastAt >= 1000) {
          const instant = ((sent - e.lastSent) * 1000) / (now - e.lastAt);
          item.rate = item.rate === null ? instant : item.rate * 0.7 + instant * 0.3;
          e.lastAt = now;
          e.lastSent = sent;
        }
        emit();
      },
      onSuccess({ lastResponse }) {
        item.state = 'done';
        item.sent = item.size;
        item.rate = null;
        item.endedAt = Date.now();
        retire(item.key);
        const path = lastResponse.getHeader('Berlina-Path');
        item.path = path ? decodeURIComponent(path) : null;
        emit();
        for (const l of finishedListeners) l({ ...item });
        pump();
      },
      onError(err) {
        item.state = 'failed';
        item.error = errorText(err);
        item.rate = null;
        emit();
        pump();
      },
    });
  e.upload = upload;
  emit();
  upload
    .findPreviousUploads()
    .then((previous) => {
      if (previous[0]) upload.resumeFromPreviousUpload(previous[0]);
      upload.start();
    })
    .catch(() => upload.start());
}

export function pause(key: string): void {
  const e = entries.get(key);
  if (!e || e.item.state !== 'uploading') return;
  void e.upload?.abort(false);
  e.item.state = 'paused';
  e.item.rate = null;
  emit();
  pump();
}

export function resume(key: string): void {
  const e = entries.get(key);
  if (!e || !['paused', 'failed'].includes(e.item.state)) return;
  e.item.state = 'queued'; // start() reuses the same Upload, which asks the server for its offset
  emit();
  pump();
}

export function cancel(key: string): void {
  const e = entries.get(key);
  if (!e) return;
  if (e.item.state === 'done' || e.item.state === 'cancelled') return;
  if (e.upload) void e.upload.abort(true).catch(() => {});
  e.item.state = 'cancelled';
  e.item.rate = null;
  e.item.endedAt = Date.now();
  retire(key);
  emit();
  pump();
}

/** Cancels every upload that hasn't finished. */
export function cancelAll(): void {
  for (const [key, e] of entries) if (e.item.state !== 'done' && e.item.state !== 'cancelled') cancel(key);
}

export function clearFinished(): void {
  for (const [key, e] of entries) if (['done', 'cancelled'].includes(e.item.state)) entries.delete(key);
  emit();
}

window.addEventListener('beforeunload', (ev) => {
  if (uploadsActive()) ev.preventDefault();
});
