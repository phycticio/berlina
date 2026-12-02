import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { db } from './db.ts';
import {
  FileError,
  accessFor,
  allRoots,
  atLeast,
  checkName,
  cleanRel,
  exists,
  getRoot,
  joinRel,
  nameOf,
  openItem,
  parentOf,
  resolveExisting,
  rootReal,
  workDir,
  type Access,
  type Root,
  type Viewer,
} from './files.ts';

export interface Entry {
  name: string;
  type: 'dir' | 'file';
  size: number | null;
  mtime: number;
  access: Access;
  link?: boolean;
}

const MAX_ENTRIES = 20_000;

/** Lists a folder: only the entries the person may see, without hidden names or symlinks that leave the drive. */
export async function listFolder(viewer: Viewer, root: Root, relValue: unknown) {
  const item = await openItem(viewer, root, relValue, 'list');
  const st = await stat(item.abs);
  if (!st.isDirectory()) throw new FileError('That is a file, not a folder.');
  const base = await rootReal(root);
  const dirents = await readdir(item.abs, { withFileTypes: true });
  const entries: Entry[] = [];
  let truncated = false;
  const work = dirents.map((d) => async () => {
    const rel = joinRel(item.rel, d.name);
    const access = accessFor(viewer, root, rel, item.rules);
    if (access === 'none') return;
    try {
      let s = await lstat(join(item.abs, d.name));
      let link = false;
      if (s.isSymbolicLink()) {
        const real = await realpath(join(item.abs, d.name));
        if (real !== base && !real.startsWith(`${base}/`)) return;
        if (accessFor(viewer, root, relative(base, real), item.rules) === 'none') return;
        s = await stat(real);
        link = true;
      }
      if (!s.isDirectory() && !s.isFile()) return;
      entries.push({
        name: d.name,
        type: s.isDirectory() ? 'dir' : 'file',
        size: s.isDirectory() ? null : s.size,
        mtime: Math.round(s.mtimeMs),
        access,
        ...(link ? { link } : {}),
      });
    } catch {
      /* vanished or broken link */
    }
  });
  await runLimited(work, 32);
  if (entries.length > MAX_ENTRIES) {
    entries.length = MAX_ENTRIES;
    truncated = true;
  }
  return { root: root.id, path: item.rel, access: item.access, entries, truncated };
}

export async function runLimited(tasks: Array<() => Promise<void>>, limit: number): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) await tasks[next++]!();
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

// ---------------------------------------------------------------- text

export const MAX_TEXT = 2 * 1024 * 1024;

export async function readText(viewer: Viewer, root: Root, relValue: unknown) {
  const item = await openItem(viewer, root, relValue, 'read');
  const st = await stat(item.abs);
  if (!st.isFile()) throw new FileError('That is not a file.');
  if (st.size > MAX_TEXT) throw new FileError('This file is over 2 MB, too big to edit here. Download it instead.', 413);
  const buf = await readFile(item.abs);
  if (buf.includes(0)) throw new FileError('This does not look like a text file.', 415);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new FileError('This file is not UTF-8 text, so it cannot be edited here.', 415);
  }
  return { text, mtime: st.mtimeMs, size: st.size, writable: atLeast(item.access, 'write') };
}

/**
 * Saves a text file. With `baseMtime`, the file must not have changed since it was opened. Without it, a new
 * file is created and an existing one is never overwritten. Writes go to a temporary file first.
 */
export async function writeText(viewer: Viewer, root: Root, relValue: unknown, text: unknown, baseMtime: unknown) {
  if (typeof text !== 'string') throw new FileError('The text is missing.');
  const data = Buffer.from(text, 'utf8');
  if (data.length > MAX_TEXT) throw new FileError('Text files edited here can be at most 2 MB.', 413);
  if (baseMtime === null || baseMtime === undefined) {
    const rel = cleanRel(relValue);
    const name = checkName(nameOf(rel));
    const parent = await openItem(viewer, root, parentOf(rel), 'write');
    const abs = join(parent.abs, name);
    try {
      await writeFile(abs, data, { flag: 'wx', mode: 0o644 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new FileError(`"${name}" already exists here.`, 409);
      throw err;
    }
    return { rel: joinRel(parent.rel, name), created: true, size: data.length };
  }
  const item = await openItem(viewer, root, relValue, 'write');
  const st = await stat(item.abs);
  if (!st.isFile()) throw new FileError('That is not a file.');
  if (typeof baseMtime !== 'number' || Math.abs(st.mtimeMs - baseMtime) > 1) {
    throw new FileError('The file changed since you opened it. Copy your text, reopen the file, and apply your changes again.', 409);
  }
  const tmp = join(await workDir(root, '.berlina-uploads'), `edit-${randomBytes(8).toString('hex')}`);
  try {
    await writeFile(tmp, data, { mode: st.mode & 0o777 });
    await chmod(tmp, st.mode & 0o777);
    await rename(tmp, item.abs);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return { rel: item.rel, created: false, size: data.length };
}

// ---------------------------------------------------------------- folders, rename, move

export async function makeFolder(viewer: Viewer, root: Root, parentValue: unknown, nameValue: unknown) {
  const name = checkName(nameValue);
  const parent = await openItem(viewer, root, parentValue, 'write');
  try {
    await mkdir(join(parent.abs, name));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new FileError(`"${name}" already exists here.`, 409);
    throw err;
  }
  return { rel: joinRel(parent.rel, name) };
}

/** Same inode: a rename that only changes upper/lower case on a case-insensitive drive. */
async function sameItem(a: string, b: string): Promise<boolean> {
  try {
    const [x, y] = await Promise.all([lstat(a), lstat(b)]);
    return x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

export async function renameItem(viewer: Viewer, root: Root, relValue: unknown, nameValue: unknown) {
  const name = checkName(nameValue);
  const item = await openItem(viewer, root, relValue, 'write');
  if (!item.realRel) throw new FileError('The drive itself cannot be renamed.');
  const parentRel = parentOf(item.realRel);
  if (accessFor(viewer, root, joinRel(parentRel, name)) !== 'write') throw new FileError('You cannot use that name here.', 403);
  const target = join(parentOf(item.abs) || '/', name);
  if ((await exists(target)) && !(await sameItem(item.abs, target))) throw new FileError(`"${name}" already exists here.`, 409);
  await rename(item.abs, target);
  return { from: item.realRel, rel: joinRel(parentRel, name) };
}

/** Moves items to another folder on the same drive (instant; nothing is copied). */
export async function moveItems(viewer: Viewer, root: Root, relValues: unknown, destValue: unknown) {
  if (!Array.isArray(relValues) || !relValues.length || relValues.length > 1000) throw new FileError('Choose what to move.');
  const dest = await openItem(viewer, root, destValue, 'write');
  if (!(await stat(dest.abs)).isDirectory()) throw new FileError('The destination is not a folder.');
  const items = [];
  for (const v of relValues) {
    const item = await openItem(viewer, root, v, 'write');
    if (!item.realRel) throw new FileError('The drive itself cannot be moved.');
    if (dest.abs === item.abs || dest.abs.startsWith(`${item.abs}/`)) throw new FileError(`"${nameOf(item.rel)}" cannot be moved into itself.`);
    const target = join(dest.abs, nameOf(item.abs));
    if (parentOf(item.abs) === dest.abs) throw new FileError(`"${nameOf(item.rel)}" is already in that folder.`);
    if (await exists(target)) throw new FileError(`"${nameOf(item.abs)}" already exists in the destination.`, 409);
    if (accessFor(viewer, root, joinRel(dest.realRel, nameOf(item.abs))) !== 'write') throw new FileError('You cannot move items there.', 403);
    items.push({ item, target });
  }
  const moved = [];
  for (const { item, target } of items) {
    await rename(item.abs, target);
    moved.push({ from: item.realRel, to: joinRel(dest.realRel, nameOf(item.abs)) });
  }
  return { moved };
}

// ---------------------------------------------------------------- trash

export const TRASH_DAYS = 30;

interface TrashRow {
  id: string;
  root: string;
  original: string;
  is_dir: number;
  size: number | null;
  deleted_by: string;
  deleted_at: number;
}

const trashPath = async (root: Root, id: string) => join(await workDir(root, '.berlina-trash'), id);

/** Moves items to the drive's .berlina-trash folder. They can be restored for 30 days. */
export async function trashItems(viewer: Viewer, root: Root, relValues: unknown) {
  if (!Array.isArray(relValues) || !relValues.length || relValues.length > 1000) throw new FileError('Choose what to delete.');
  const items = [];
  for (const v of relValues) {
    const item = await openItem(viewer, root, v, 'write');
    if (!item.realRel) throw new FileError('The drive itself cannot be deleted.');
    items.push(item);
  }
  const done = [];
  for (const item of items) {
    const st = await lstat(item.abs);
    const id = randomBytes(8).toString('hex');
    const holder = await trashPath(root, id);
    await mkdir(holder);
    try {
      await rename(item.abs, join(holder, nameOf(item.abs)));
    } catch (err) {
      await rmdir(holder).catch(() => {});
      throw err;
    }
    db()
      .prepare('INSERT INTO trash (id, root, original, is_dir, size, deleted_by, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, root.id, item.realRel, st.isDirectory() ? 1 : 0, st.isDirectory() ? null : st.size, viewer.username, Date.now());
    done.push({ id, path: item.realRel });
  }
  return { trashed: done };
}

function trashRow(viewer: Viewer, id: unknown): TrashRow {
  const row = db().prepare('SELECT * FROM trash WHERE id = ?').get(String(id)) as TrashRow | undefined;
  if (!row || (!viewer.isAdmin && row.deleted_by !== viewer.username)) throw new FileError('That item is not in the trash (any more).', 404);
  return row;
}

/** Admins see the whole trash; everyone else sees what they deleted themselves. */
export function listTrash(viewer: Viewer) {
  const rows = (viewer.isAdmin
    ? db().prepare('SELECT * FROM trash ORDER BY deleted_at DESC').all()
    : db().prepare('SELECT * FROM trash WHERE deleted_by = ? ORDER BY deleted_at DESC').all(viewer.username)) as unknown as TrashRow[];
  return rows.map((r) => ({
    id: r.id,
    root: r.root,
    original: r.original,
    name: nameOf(r.original),
    isDir: r.is_dir === 1,
    size: r.size,
    deletedBy: r.deleted_by,
    deletedAt: r.deleted_at,
    purgeAt: r.deleted_at + TRASH_DAYS * 86400_000,
  }));
}

/** Puts an item back where it was; if that name is taken now, it comes back as "name (restored)". */
export async function restoreItem(viewer: Viewer, idValue: unknown) {
  const row = trashRow(viewer, idValue);
  if (isBeingDeleted(row.id)) throw new FileError('It is being deleted for good right now.', 409);
  const root = getRoot(row.root);
  const parentRel = parentOf(row.original);
  if (accessFor(viewer, root, row.original) !== 'write') throw new FileError('You cannot write in the folder this came from any more.', 403);
  const base = await rootReal(root);
  const parentAbs = join(base, parentRel);
  await mkdir(parentAbs, { recursive: true });
  const real = await resolveExisting(root, parentRel);
  const name = nameOf(row.original);
  const holder = await trashPath(root, row.id);
  let target = join(real.abs, name);
  for (let n = 1; await exists(target); n++) {
    const dot = row.is_dir ? -1 : name.lastIndexOf('.');
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
    target = join(real.abs, `${stem} (restored${n > 1 ? ` ${n}` : ''})${ext}`);
  }
  await rename(join(holder, name), target);
  await rm(holder, { recursive: true, force: true });
  db().prepare('DELETE FROM trash WHERE id = ?').run(row.id);
  return { root: root.id, path: relative(base, target) };
}

/**
 * `rm -rf` in a child process. Deleting a big folder over virtiofs takes minutes; done with fs.rm it fills Node's
 * four libuv threads, and every other file read, upload and DNS lookup in Berlina waits behind it (2026-11-27:
 * emptying a trash with whole TV series and a Mac backup stalled the page and the Docker metrics).
 */
export function removeTree(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('rm', ['-rf', '--', path], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 2000) stderr += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve();
      const err = new Error(stderr.trim().split('\n')[0] || `rm exited with ${code}`) as NodeJS.ErrnoException;
      err.code = /read-only/i.test(stderr) ? 'EROFS' : /permission|not permitted/i.test(stderr) ? 'EACCES' : undefined;
      reject(err);
    });
  });
}

/** Deletes a trashed item for good. Admins only (the route checks), with a typed confirmation. */
export async function deleteForever(viewer: Viewer, idValue: unknown) {
  const row = trashRow(viewer, idValue);
  const root = getRoot(row.root);
  await removeTree(await trashPath(root, row.id));
  db().prepare('DELETE FROM trash WHERE id = ?').run(row.id);
  return { root: root.id, path: row.original };
}

// Deleting for good runs in the background, one item at a time: a folder with a Mac backup can take many minutes,
// longer than Cloudflare waits for an answer. The trash dialog shows the progress.
export interface DeletionJob {
  by: string;
  startedAt: number;
  finishedAt: number | null;
  total: number;
  done: number;
  current: { id: string; name: string } | null;
  queue: string[]; // ids still to delete
  failed: Array<{ name: string; error: string }>;
}

let deletion: DeletionJob | null = null;

export function deletionStatus(): DeletionJob | null {
  // A finished job is still reported for a minute, so the dialog can say how it went.
  if (deletion?.finishedAt && Date.now() - deletion.finishedAt > 60_000) deletion = null;
  return deletion;
}

/** Queues trashed items for deletion; starts the worker if it isn't running. Returns how many were added. */
export function queueDeletion(viewer: Viewer, ids: string[], onFinished: (job: DeletionJob) => void): number {
  for (const id of ids) trashRow(viewer, id); // every id must exist and be visible to this person
  if (!deletion || deletion.finishedAt) {
    deletion = { by: viewer.username, startedAt: Date.now(), finishedAt: null, total: 0, done: 0, current: null, queue: [], failed: [] };
  }
  const job = deletion;
  const fresh = ids.filter((id) => !job.queue.includes(id) && job.current?.id !== id);
  job.queue.push(...fresh);
  job.total += fresh.length;
  if (!job.current) {
    void (async () => {
      while (job.queue.length) {
        const id = job.queue.shift()!;
        const row = db().prepare('SELECT original FROM trash WHERE id = ?').get(id) as { original: string } | undefined;
        if (!row) {
          job.done++;
          continue;
        }
        job.current = { id, name: nameOf(row.original) };
        try {
          await deleteForever(viewer, id);
        } catch (err) {
          job.failed.push({ name: job.current.name, error: (err as Error).message });
        }
        job.done++;
      }
      job.current = null;
      job.finishedAt = Date.now();
      onFinished(job);
    })();
  }
  return fresh.length;
}

export function isBeingDeleted(id: string): boolean {
  return Boolean(deletion && !deletion.finishedAt && (deletion.current?.id === id || deletion.queue.includes(id)));
}

/** Deletes trash older than 30 days, and anything left behind by interrupted copies or edits. */
export async function purgeTrash(now = Date.now()): Promise<number> {
  const old = db().prepare('SELECT * FROM trash WHERE deleted_at < ?').all(now - TRASH_DAYS * 86400_000) as unknown as TrashRow[];
  for (const row of old) {
    try {
      const root = getRoot(row.root);
      if (isBeingDeleted(row.id)) continue;
      await removeTree(await trashPath(root, row.id));
      db().prepare('DELETE FROM trash WHERE id = ?').run(row.id);
    } catch {
      /* drive not connected: try again later */
    }
  }
  return old.length;
}

/** Removes temporary copies and edits older than a day (from a restart in the middle of one). */
export async function cleanWorkDirs(now = Date.now()): Promise<void> {
  for (const root of allRoots().filter((r) => r.writable)) {
    let dir: string;
    try {
      dir = join(await rootReal(root), '.berlina-uploads');
      for (const name of await readdir(dir)) {
        if (!/^(copy|edit)-/.test(name)) continue;
        const st = await lstat(join(dir, name));
        if (now - st.mtimeMs > 86400_000) await rm(join(dir, name), { recursive: true, force: true });
      }
    } catch {
      /* drive missing, or no work folder yet */
    }
  }
}

