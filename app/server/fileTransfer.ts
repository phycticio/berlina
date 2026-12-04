import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, rmdir, stat, unlink, utimes } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ZipFile } from 'yazl';
import { audit } from './audit.ts';
import { clientIp } from './http.ts';
import { FileError, keepFree, accessFor, exists, freeSpace, joinRel, nameOf, openItem, workDir, type Root, type Rule, type Viewer } from './files.ts';

// ---------------------------------------------------------------- walking a folder

interface WalkFile {
  abs: string;
  rel: string; // below the walked folder
  size: number;
  mtime: Date;
}

/**
 * Everything in a folder that the person may read, without hidden names. Symlinks are skipped, so nothing
 * outside the folder is ever included. A budget stops the walk early: when the download it is for was
 * abandoned, or when it grows past what one zip should hold.
 */
export async function walk(viewer: Viewer, root: Root, rules: Rule[], abs: string, realRel: string, below = '', out = { files: [] as WalkFile[], dirs: [] as string[] }, budget?: ZipBudget) {
  out.dirs.push(below);
  for (const d of await readdir(abs, { withFileTypes: true })) {
    budget?.check();
    const childRel = joinRel(realRel, d.name);
    const access = accessFor(viewer, root, childRel, rules);
    if (access === 'none') continue;
    const childAbs = join(abs, d.name);
    const childBelow = joinRel(below, d.name);
    if (d.isDirectory()) await walk(viewer, root, rules, childAbs, childRel, childBelow, out, budget);
    else if (d.isFile() && access !== 'list') {
      const st = await lstat(childAbs);
      budget?.take(st.size);
      out.files.push({ abs: childAbs, rel: childBelow, size: st.size, mtime: st.mtime });
    }
  }
  return out;
}

/** The most one zip may hold. A whole drive as one zip (116,608 files, 3.9 TB on 2026-12-03) is never useful. */
const zipMaxFiles = () => Number(process.env.BERLINA_ZIP_MAX_FILES) || 20_000;
const zipMaxBytes = () => Number(process.env.BERLINA_ZIP_MAX_BYTES) || 100 * 1024 ** 3;

export class ZipBudget {
  files = 0;
  bytes = 0;
  readonly signal: AbortSignal | undefined;
  constructor(signal?: AbortSignal) {
    this.signal = signal;
  }
  check() {
    if (this.signal?.aborted) throw new FileError('The download was cancelled.', 499);
  }
  take(size: number) {
    this.check();
    this.files += 1;
    this.bytes += size;
    if (this.files > zipMaxFiles() || this.bytes > zipMaxBytes()) {
      throw new FileError(
        `That is too much for one zip (the limit is ${zipMaxFiles().toLocaleString('en')} files or ${Math.round(zipMaxBytes() / 1024 ** 3)} GB). Open the folder and download smaller parts.`,
        413,
      );
    }
  }
}

// ---------------------------------------------------------------- download

const TYPES: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.nfo': 'text/plain; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt; charset=utf-8', '.lrc': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.json': 'application/json', '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.html': 'text/html', '.htm': 'text/html', '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.heic': 'image/heic', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.zip': 'application/zip',
};

/** Types the browser may show inline. Anything that can run script (HTML, SVG, XML) is always a download. */
const INLINE = /^(image\/(jpeg|png|gif|webp|avif|bmp)|video\/(mp4|quicktime|webm)|audio\/|application\/pdf|text\/(plain|vtt|csv))/;

export const contentType = (name: string) => TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';

export function disposition(kind: 'inline' | 'attachment', name: string): string {
  const ascii = name.normalize('NFC').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name.normalize('NFC'))}`;
}

/** One "bytes=" range, or null for the whole file; "invalid" when it can't be satisfied. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'invalid' {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null; // several ranges or junk: send everything
  let start: number;
  let end: number;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!suffix) return 'invalid';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

/** Who a download is logged as: the signed-in person, or a share link (shares.ts) acting for its owner. */
export interface Downloader {
  actor: string;
  /** Extra audit details, e.g. the share link. */
  details?: Record<string, unknown>;
  /** Called once for each whole download (not for later ranges of the same file). */
  counted?: () => void;
}

export type OpenedItem = Awaited<ReturnType<typeof openItem>>;

export async function sendFile(req: FastifyRequest, reply: FastifyReply, viewer: Viewer, root: Root, relValue: unknown, inline: boolean) {
  const item = await openItem(viewer, root, relValue, 'read');
  return sendItem(req, reply, viewer, root, item, inline, { actor: viewer.username });
}

/** Sends an item already opened (and access-checked): a file with ranges, or a folder as a zip. */
export async function sendItem(req: FastifyRequest, reply: FastifyReply, viewer: Viewer, root: Root, item: OpenedItem, inline: boolean, who: Downloader) {
  const st = await stat(item.abs);
  if (st.isDirectory()) {
    const folder = item.realRel ? nameOf(item.realRel) : root.name;
    return sendZip(req, reply, folder, [{ viewer, root, item, as: folder }], who);
  }
  if (!st.isFile()) throw new FileError('That is not a file.');
  const name = nameOf(item.abs);
  const type = contentType(name);
  const asInline = inline && INLINE.test(type);
  const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
  const ifRange = req.headers['if-range'];
  let range = parseRange(req.headers.range, st.size);
  if (ifRange && ifRange !== etag && ifRange !== st.mtime.toUTCString()) range = null;
  if (range === 'invalid') {
    return reply.code(416).header('Content-Range', `bytes */${st.size}`).send({ error: 'That range is not in the file.' });
  }
  if (!range || range.start === 0) {
    if (!asInline) {
      audit({ actor: who.actor, ip: clientIp(req), action: 'file.download', target: `${root.id}:${item.realRel}`, details: { size: st.size, ...who.details } });
      who.counted?.();
    }
  }
  reply
    .header('Accept-Ranges', 'bytes')
    .header('ETag', etag)
    .header('Last-Modified', st.mtime.toUTCString())
    .header('Cache-Control', 'private, no-cache')
    .header('Content-Type', asInline ? type : type.startsWith('text/') ? type : 'application/octet-stream')
    .header('Content-Disposition', disposition(asInline ? 'inline' : 'attachment', name))
    // A file is never a page of Berlina: no scripts, and only the PDF viewer may draw it.
    .header('Content-Security-Policy', type === 'application/pdf' && asInline ? "default-src 'none'; frame-ancestors 'self'" : "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'; sandbox");
  if (range) {
    reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${st.size}`).header('Content-Length', range.end - range.start + 1);
    return reply.send(createReadStream(item.abs, { start: range.start, end: range.end }));
  }
  reply.header('Content-Length', st.size);
  return reply.send(createReadStream(item.abs));
}

/** One file or folder going into a zip, under the name `as`. */
export interface ZipPart {
  viewer: Viewer;
  root: Root;
  item: OpenedItem;
  as: string;
}

/** Walks every part as a zip would, so a selection that is too big is refused before anything is sent. */
async function zipContents(parts: ZipPart[], budget: ZipBudget) {
  const out: Array<{ part: ZipPart; isDir: boolean; files: WalkFile[]; dirs: string[] }> = [];
  for (const p of parts) {
    const st = await stat(p.item.abs);
    if (st.isDirectory()) out.push({ part: p, isDir: true, ...(await walk(p.viewer, p.root, p.item.rules, p.item.abs, p.item.realRel, '', undefined, budget)) });
    else if (st.isFile()) {
      budget.take(st.size);
      out.push({ part: p, isDir: false, files: [{ abs: p.item.abs, rel: '', size: st.size, mtime: st.mtime }], dirs: [] });
    }
  }
  return out;
}

/**
 * Files and folders as one zip named `<name>.zip`, streamed as it is made. Files are stored, not compressed
 * (media doesn't shrink). Two parts with the same name get " (2)", " (3)"…
 *
 * When the person gives up (cancels, closes the tab), everything stops: the walk, and the file being read.
 * Each file is opened only when its turn comes, with the size the walk saw: no stat storm on the drive.
 */
export async function sendZip(req: FastifyRequest, reply: FastifyReply, name: string, parts: ZipPart[], who: Downloader) {
  const gaveUp = new AbortController();
  reply.raw.on('close', () => reply.raw.writableFinished || gaveUp.abort());
  const contents = await zipContents(parts, new ZipBudget(gaveUp.signal));

  const zip = new ZipFile();
  let reading: ReadStream | null = null;
  const stop = () => {
    reading?.destroy();
    reading = null;
  };
  gaveUp.signal.addEventListener('abort', stop, { once: true });
  zip.on('error', (err: Error) => {
    req.log.warn({ err: err.message, zip: name }, 'zip stopped');
    stop();
    reply.raw.destroy();
  });

  const used = new Set<string>();
  const unique = (n: string) => {
    let out = n;
    for (let i = 2; used.has(out.toLowerCase()); i++) out = n.replace(/(\.[^./]+)?$/, ` (${i})$1`);
    used.add(out.toLowerCase());
    return out;
  };
  let count = 0;
  let total = 0;
  const add = (f: WalkFile, entry: string) => {
    try {
      zip.addReadStreamLazy(entry, { compress: false, mtime: f.mtime, size: f.size }, (cb) => {
        if (gaveUp.signal.aborted) return;
        reading = createReadStream(f.abs);
        cb(null, reading);
      });
      count += 1;
      total += f.size;
    } catch {
      /* a name zip can't hold */
    }
  };
  for (const c of contents) {
    const top = unique(c.part.as);
    if (c.isDir) {
      for (const d of c.dirs) zip.addEmptyDirectory(d ? `${top}/${d}` : top);
      for (const f of c.files) add(f, `${top}/${f.rel}`);
    } else {
      for (const f of c.files) add(f, top);
    }
  }
  const target = parts.length === 1 ? `${parts[0]!.root.id}:${parts[0]!.item.realRel}` : `${parts.length} items`;
  audit({ actor: who.actor, ip: clientIp(req), action: 'file.download-zip', target, details: { files: count, size: total, ...who.details } });
  who.counted?.();
  zip.end();
  zip.outputStream.on('error', () => reply.raw.destroy());
  reply
    .header('Content-Type', 'application/zip')
    .header('Content-Disposition', disposition('attachment', `${name}.zip`))
    .header('Content-Security-Policy', "default-src 'none'; sandbox");
  return reply.send(zip.outputStream);
}

// ---------------------------------------------------------------- copy jobs

export interface Job {
  id: string;
  username: string;
  kind: 'copy' | 'move';
  from: string[];
  to: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

const jobs = new Map<string, Job & { cancel: AbortController }>();

export function listJobs(viewer: Viewer): Job[] {
  const cutoff = Date.now() - 3600_000;
  for (const [id, j] of jobs) if (j.finishedAt && j.finishedAt < cutoff) jobs.delete(id);
  return [...jobs.values()]
    .filter((j) => viewer.isAdmin || j.username === viewer.username)
    .map(({ cancel: _c, ...j }) => j)
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function cancelJob(viewer: Viewer, id: string): void {
  const job = jobs.get(id);
  if (!job || (!viewer.isAdmin && job.username !== viewer.username)) throw new FileError('No such copy.', 404);
  job.cancel.abort();
}

/**
 * Copies (or moves) items to a folder, on the same drive or another one, in the background. Each item is
 * copied into the destination drive's work folder and renamed into place only when it is complete, so a
 * half-copied item never shows up. A move deletes only the files it copied, then the folders left empty, so
 * anything the person could not see stays where it was.
 */
export async function startCopy(
  viewer: Viewer,
  sources: Array<{ root: Root; rel: unknown }>,
  destRoot: Root,
  destValue: unknown,
  move: boolean,
  ip: string,
): Promise<Job> {
  if (!sources.length || sources.length > 1000) throw new FileError('Choose what to copy.');
  const dest = await openItem(viewer, destRoot, destValue, 'write');
  if (!(await stat(dest.abs)).isDirectory()) throw new FileError('The destination is not a folder.');
  const plan = [];
  let bytesTotal = 0;
  let filesTotal = 0;
  const names = new Set<string>();
  for (const s of sources) {
    const item = await openItem(viewer, s.root, s.rel, move ? 'write' : 'read');
    if (!item.realRel) throw new FileError('A whole drive cannot be copied; open it and choose its folders.');
    const name = nameOf(item.abs);
    if (s.root.id === destRoot.id && (dest.abs === item.abs || dest.abs.startsWith(`${item.abs}/`))) {
      throw new FileError(`"${name}" cannot be copied into itself.`);
    }
    if (names.has(name.normalize('NFC').toLowerCase())) throw new FileError(`Two of the items are called "${name}".`);
    names.add(name.normalize('NFC').toLowerCase());
    if (await exists(join(dest.abs, name))) throw new FileError(`"${name}" already exists in the destination.`, 409);
    if (accessFor(viewer, destRoot, joinRel(dest.realRel, name)) !== 'write') throw new FileError('You cannot copy items there.', 403);
    const st = await lstat(item.abs);
    const tree = st.isDirectory()
      ? await walk(viewer, s.root, item.rules, item.abs, item.realRel)
      : { files: [{ abs: item.abs, rel: '', size: st.size, mtime: st.mtime }], dirs: [] as string[] };
    bytesTotal += tree.files.reduce((n, f) => n + f.size, 0);
    filesTotal += tree.files.length;
    plan.push({ root: s.root, item, name, isDir: st.isDirectory(), tree });
  }
  const sameDrive = sources.every((s) => s.root.id === destRoot.id);
  if (!(move && sameDrive)) {
    const space = freeSpace(destRoot);
    if (!space || space.free - bytesTotal < keepFree()) {
      throw new FileError(`Not enough room on ${destRoot.name}: this needs ${gb(bytesTotal)} and Berlina keeps at least 20 GB free (${gb(space?.free ?? 0)} free now).`, 507);
    }
  }
  const id = randomBytes(8).toString('hex');
  const job: Job & { cancel: AbortController } = {
    id, username: viewer.username, kind: move ? 'move' : 'copy',
    from: plan.map((p) => `${p.root.id}:${p.item.realRel}`), to: `${destRoot.id}:${dest.realRel}`,
    state: 'running', bytesDone: 0, bytesTotal, filesDone: 0, filesTotal, error: null, startedAt: Date.now(), finishedAt: null,
    cancel: new AbortController(),
  };
  jobs.set(id, job);
  audit({ actor: viewer.username, ip, action: `file.${job.kind}`, target: job.to, details: { from: job.from, files: filesTotal, size: bytesTotal } });

  const work = await workDir(destRoot, '.berlina-uploads');
  (async () => {
    for (const [n, p] of plan.entries()) {
      const tmp = join(work, `copy-${id}-${n}`);
      try {
        if (p.isDir) {
          for (const d of p.tree.dirs) await mkdir(join(tmp, d), { recursive: true });
          for (const f of p.tree.files) await copyOne(f, join(tmp, f.rel), job);
        } else {
          await copyOne(p.tree.files[0]!, tmp, job);
        }
        const target = join(dest.abs, p.name);
        if (await exists(target)) throw new FileError(`"${p.name}" appeared in the destination while copying.`, 409);
        await rename(tmp, target);
      } catch (err) {
        await rm(tmp, { recursive: true, force: true });
        throw err;
      }
      if (move) {
        for (const f of p.tree.files) await unlink(f.abs).catch(() => {});
        for (const d of [...p.tree.dirs].reverse()) await rmdir(join(p.item.abs, d)).catch(() => {});
      }
    }
  })().then(
    () => finish(job, 'done', null, ip),
    (err: Error) => finish(job, job.cancel.signal.aborted ? 'cancelled' : 'failed', job.cancel.signal.aborted ? null : err.message, ip),
  );
  const { cancel: _c, ...visible } = job;
  return visible;
}

function finish(job: Job, state: Job['state'], error: string | null, ip: string) {
  job.state = state;
  job.error = error;
  job.finishedAt = Date.now();
  audit({ actor: job.username, ip, action: `file.${job.kind}-${state}`, target: job.to, ok: state === 'done', details: { from: job.from, files: job.filesDone, size: job.bytesDone, error } });
}

async function copyOne(f: WalkFile, to: string, job: Job & { cancel: AbortController }) {
  const count = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      job.bytesDone += chunk.length;
      cb(null, chunk);
    },
  });
  await pipeline(createReadStream(f.abs), count, createWriteStream(to, { flags: 'wx', mode: 0o644 }), { signal: job.cancel.signal });
  await utimes(to, f.mtime, f.mtime).catch(() => {});
  job.filesDone++;
}

const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

// ---------------------------------------------------------------- several items as one zip

/**
 * A chosen set of items can be too long for a URL (a whole folder of photos), so the web app first posts the
 * list here and gets a short-lived ticket, then downloads `/api/files/zip/<ticket>` like any other file. The
 * ticket only works for the same person; access is checked when it is made and again when it is used.
 */
interface ZipTicket {
  username: string;
  root: string;
  folder: string;
  names: string[];
  expires: number;
}

const TICKET_MS = 10 * 60 * 1000;
export const MAX_ZIP_ITEMS = 10_000;
const tickets = new Map<string, ZipTicket>();

function selection(viewer: Viewer, root: Root, folder: string, names: string[]) {
  return Promise.all(names.map(async (n) => ({ viewer, root, item: await openItem(viewer, root, joinRel(folder, n), 'read'), as: n })));
}

function cleanNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new FileError('Choose something to download.');
  if (value.length > MAX_ZIP_ITEMS) throw new FileError(`A zip can hold at most ${MAX_ZIP_ITEMS.toLocaleString('en')} chosen items. Choose their folder instead.`);
  const names = [...new Set(value.map((n) => (typeof n === 'string' ? n : '')))];
  for (const n of names) if (!n || n === '.' || n === '..' || n.includes('/') || n.includes('\0')) throw new FileError('That name is not valid.');
  return names;
}

export async function prepareZip(viewer: Viewer, root: Root, folderValue: unknown, namesValue: unknown) {
  const folder = (await openItem(viewer, root, folderValue ?? '', 'list')).rel;
  const names = cleanNames(namesValue);
  const budget = new ZipBudget();
  await zipContents(await selection(viewer, root, folder, names), budget);
  const now = Date.now();
  for (const [id, t] of tickets) if (t.expires < now) tickets.delete(id);
  const id = randomBytes(18).toString('base64url');
  tickets.set(id, { username: viewer.username, root: root.id, folder, names, expires: now + TICKET_MS });
  return { url: `/api/files/zip/${id}`, items: names.length, files: budget.files, size: budget.bytes };
}

export async function sendPreparedZip(req: FastifyRequest, reply: FastifyReply, viewer: Viewer, roots: (id: string) => Root, id: string) {
  const t = tickets.get(id);
  if (!t || t.expires < Date.now() || t.username !== viewer.username) throw new FileError('This download link has expired. Choose the items again.', 404);
  const root = roots(t.root);
  const parts = await selection(viewer, root, t.folder, t.names);
  const name = parts.length === 1 ? parts[0]!.as.replace(/\.[^.]+$/, '') || parts[0]!.as : t.folder ? nameOf(t.folder) : root.name;
  return sendZip(req, reply, name, parts, { actor: viewer.username, details: { root: root.id, folder: t.folder } });
}
