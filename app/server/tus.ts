import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit.ts';
import { db } from './db.ts';
import { FileError, keepFree, accessFor, allRoots, checkName, cleanRel, exists, freeSpace, getRoot, joinRel, openItem, workDir, type Root } from './files.ts';
import { clientIp } from './http.ts';

/**
 * Resumable uploads with the tus 1.0 protocol (core + creation + termination), as used by tus-js-client.
 * Cloudflare refuses request bodies over 100 MB, so the browser sends 50 MB chunks; after a dropped
 * connection it asks for the offset (HEAD) and carries on from there.
 *
 * A file being uploaded lives in <drive>/.berlina-uploads/<id> and is renamed into place when complete, so
 * nobody sees half a file. The offset is simply the size of that file. Uploads untouched for 7 days are removed.
 */

const TUS_VERSION = '1.0.0';
const MAX_CHUNK = 64 * 1024 * 1024; // NPM allows 64 MB bodies; the browser sends 50 MB
const MAX_LENGTH = 4 * 1024 ** 4;
const STALE_MS = 7 * 86400_000;

interface UploadRow {
  id: string;
  username: string;
  root: string;
  dir: string;
  rel: string;
  length: number;
  created_at: number;
  updated_at: number;
}

const busy = new Set<string>();

function metadata(header: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof header !== 'string') return out;
  for (const pair of header.split(',')) {
    const [key, value] = pair.trim().split(' ');
    if (key) out[key] = value ? Buffer.from(value, 'base64').toString('utf8') : '';
  }
  return out;
}

const partPath = async (root: Root, id: string) => join(await workDir(root, '.berlina-uploads'), `tus-${id}`);

async function offsetOf(root: Root, id: string): Promise<number> {
  try {
    return (await stat(await partPath(root, id))).size;
  } catch {
    return 0;
  }
}

/** Bytes still to come for uploads in progress on a drive, so two big uploads can't fill it together. */
async function pendingBytes(root: Root): Promise<number> {
  const rows = db().prepare('SELECT id, length FROM uploads WHERE root = ?').all(root.id) as Array<{ id: string; length: number }>;
  let n = 0;
  for (const r of rows) n += r.length - (await offsetOf(root, r.id));
  return n;
}

function uploadFor(req: FastifyRequest): UploadRow {
  const { id } = req.params as { id: string };
  const row = /^[a-f0-9]{32}$/.test(id) ? (db().prepare('SELECT * FROM uploads WHERE id = ?').get(id) as UploadRow | undefined) : undefined;
  if (!row || row.username !== req.user!.username) throw new FileError('No such upload. Start it again.', 404);
  return row;
}

const tusHeaders = (reply: FastifyReply) => reply.header('Tus-Resumable', TUS_VERSION).header('Cache-Control', 'no-store');

function fail(reply: FastifyReply, err: unknown) {
  tusHeaders(reply);
  if (err instanceof FileError) return reply.code(err.status).send({ error: err.message });
  throw err;
}

/** Moves a complete upload into place. A name taken in the meantime gets " (2)", " (3)"… */
async function finish(row: UploadRow, root: Root, viewer: { username: string; isAdmin: boolean }, ip: string): Promise<string> {
  const dir = await openItem(viewer, root, row.dir, 'write');
  const parts = row.rel.split('/');
  const name = parts.pop()!;
  let abs = dir.abs;
  let rel = dir.realRel;
  for (const folder of parts) {
    abs = join(abs, folder);
    rel = joinRel(rel, folder);
    await mkdir(abs).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EEXIST') throw err;
    });
  }
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let finalName = name;
  for (let n = 2; await exists(join(abs, finalName)); n++) finalName = `${stem} (${n})${ext}`;
  await rename(await partPath(root, row.id), join(abs, finalName));
  db().prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
  const path = joinRel(rel, finalName);
  audit({ actor: row.username, ip, action: 'file.upload', target: `${root.id}:${path}`, details: { size: row.length } });
  return path;
}

export function registerTus(api: FastifyInstance): void {
  // The body of a PATCH is read by the handler as a stream, not parsed.
  api.addContentTypeParser('application/offset+octet-stream', (_req, _payload, done) => done(null, undefined));

  api.post('/files/tus', async (req, reply) => {
    try {
      const viewer = req.user!;
      const length = Number(req.headers['upload-length']);
      if (!Number.isSafeInteger(length) || length < 0 || length > MAX_LENGTH) throw new FileError('The upload needs a valid Upload-Length.');
      const meta = metadata(req.headers['upload-metadata']);
      const root = getRoot(meta.root);
      const dirRel = cleanRel(meta.dir ?? '');
      const rel = cleanRel(meta.relativePath || meta.filename || '');
      if (!rel) throw new FileError('The file needs a name.');
      for (const part of rel.split('/')) checkName(part);
      const dir = await openItem(viewer, root, dirRel, 'write');
      const target = joinRel(dir.realRel, rel);
      if (accessFor(viewer, root, target) !== 'write') throw new FileError('You cannot upload there.', 403);
      if (await exists(join(dir.abs, rel))) throw new FileError(`"${rel}" already exists here. Rename or delete it first.`, 409);
      const space = freeSpace(root);
      const pending = await pendingBytes(root);
      if (!space || space.free - pending - length < keepFree()) {
        throw new FileError(
          `Not enough room on ${root.name}: ${(length / 1024 ** 3).toFixed(1)} GB would leave less than the 20 GB Berlina keeps free (${((space?.free ?? 0) / 1024 ** 3).toFixed(1)} GB free${pending ? `, ${(pending / 1024 ** 3).toFixed(1)} GB promised to other uploads` : ''}).`,
          507,
        );
      }
      const id = randomBytes(16).toString('hex');
      await writeFile(await partPath(root, id), '', { flag: 'wx', mode: 0o644 });
      const now = Date.now();
      db()
        .prepare('INSERT INTO uploads (id, username, root, dir, rel, length, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, viewer.username, root.id, dir.realRel, rel, length, now, now);
      if (length === 0) {
        const path = await finish({ id, username: viewer.username, root: root.id, dir: dir.realRel, rel, length, created_at: now, updated_at: now }, root, viewer, clientIp(req));
        reply.header('Berlina-Path', encodeURIComponent(path));
      }
      return tusHeaders(reply).code(201).header('Location', `/api/files/tus/${id}`).header('Upload-Offset', 0).send();
    } catch (err) {
      return fail(reply, err);
    }
  });

  api.head('/files/tus/:id', async (req, reply) => {
    try {
      const row = uploadFor(req);
      const offset = await offsetOf(getRoot(row.root), row.id);
      return tusHeaders(reply).code(200).header('Upload-Offset', offset).header('Upload-Length', row.length).send();
    } catch (err) {
      if (err instanceof FileError) return tusHeaders(reply).code(err.status).send();
      throw err;
    }
  });

  api.patch('/files/tus/:id', async (req, reply) => {
    let row: UploadRow;
    try {
      row = uploadFor(req);
      if (req.headers['content-type'] !== 'application/offset+octet-stream') throw new FileError('Wrong content type.', 415);
      if (busy.has(row.id)) throw new FileError('This upload is already receiving data.', 423);
    } catch (err) {
      return fail(reply, err);
    }
    busy.add(row.id);
    try {
      const root = getRoot(row.root);
      const offset = await offsetOf(root, row.id);
      if (Number(req.headers['upload-offset']) !== offset) throw new FileError('The offset does not match; ask for it again.', 409);
      const room = Math.min(row.length - offset, MAX_CHUNK);
      let received = 0;
      const limit = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          received += chunk.length;
          if (received > room) cb(new FileError('More data than the upload is long.', 413));
          else cb(null, chunk);
        },
      });
      try {
        await pipeline(req.raw, limit, createWriteStream(await partPath(root, row.id), { flags: 'a' }));
      } catch (err) {
        if (err instanceof FileError) throw err;
        // The connection dropped: keep what arrived; the browser will ask for the offset and resume.
      }
      const now = Date.now();
      db().prepare('UPDATE uploads SET updated_at = ? WHERE id = ?').run(now, row.id);
      const newOffset = await offsetOf(root, row.id);
      if (newOffset === row.length) {
        const path = await finish(row, root, req.user!, clientIp(req));
        reply.header('Berlina-Path', encodeURIComponent(path));
      }
      return tusHeaders(reply).code(204).header('Upload-Offset', newOffset).send();
    } catch (err) {
      return fail(reply, err);
    } finally {
      busy.delete(row.id);
    }
  });

  api.delete('/files/tus/:id', async (req, reply) => {
    try {
      const row = uploadFor(req);
      await rm(await partPath(getRoot(row.root), row.id), { force: true });
      db().prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
      return tusHeaders(reply).code(204).send();
    } catch (err) {
      return fail(reply, err);
    }
  });
}

/** Removes uploads nobody touched for 7 days, and partial files without a record. */
export async function cleanStaleUploads(now = Date.now()): Promise<void> {
  const stale = db().prepare('SELECT id, root FROM uploads WHERE updated_at < ?').all(now - STALE_MS) as Array<{ id: string; root: string }>;
  for (const r of stale) {
    try {
      await rm(await partPath(getRoot(r.root), r.id), { force: true });
      db().prepare('DELETE FROM uploads WHERE id = ?').run(r.id);
    } catch {
      /* drive missing: later */
    }
  }
  const known = new Set((db().prepare('SELECT id FROM uploads').all() as Array<{ id: string }>).map((r) => r.id));
  for (const root of allRoots().filter((r) => r.writable)) {
    try {
      const dir = await workDir(root, '.berlina-uploads');
      for (const name of await readdir(dir)) {
        const m = /^tus-([a-f0-9]{32})$/.exec(name);
        if (m && !known.has(m[1]!)) {
          const st = await stat(join(dir, name));
          if (now - st.mtimeMs > 3600_000) await rm(join(dir, name), { force: true });
        }
      }
    } catch {
      /* drive missing */
    }
  }
}
