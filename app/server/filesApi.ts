import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit.ts';
import { db } from './db.ts';
import { PolicyError, loadPolicy, setPolicyFolder } from './filePolicy.ts';
import { deletionStatus, listFolder, listTrash, queueDeletion, type DeletionJob, makeFolder, moveItems, readText, renameItem, restoreItem, trashItems, writeText } from './fileOps.ts';
import { FileError, cleanRel, getRoot, nameOf, openItem, policyNames, rootsFor, ruleKey, rulesFor } from './files.ts';
import { cancelJob, disposition, listJobs, prepareZip, sendFile, sendPreparedZip, startCopy } from './fileTransfer.ts';
import { clientIp, requireAdmin, requireRecentAuthForChanges } from './http.ts';
import { getPreview, versionOf } from './previews.ts';
import { registerTus } from './tus.ts';
import { listUsers } from './users.ts';

type Body = Record<string, unknown>;

/** Paths in query strings travel as base64url, so NPM's "block common exploits" filter never sees odd names. */
function queryPath(value: unknown): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw new FileError('That path is not valid.');
  return Buffer.from(value, 'base64url').toString('utf8');
}

/** Runs a file action, records it in the audit log, and turns FileError into a clean response. */
async function act<T>(req: FastifyRequest, reply: FastifyReply, action: string | null, target: string, details: Body, fn: () => Promise<T> | T) {
  try {
    const result = await fn();
    if (action) audit({ actor: req.user!.username, ip: clientIp(req), action, target, details: { ...details, ...(result && typeof result === 'object' ? (result as Body) : {}) } });
    return result;
  } catch (err) {
    const known = err instanceof FileError || err instanceof PolicyError;
    const code = (err as NodeJS.ErrnoException).code;
    const status = err instanceof FileError ? err.status : err instanceof PolicyError ? 400 : code === 'EROFS' ? 403 : code === 'ENOSPC' ? 507 : code === 'EACCES' || code === 'EPERM' ? 403 : null;
    if (action) audit({ actor: req.user!.username, ip: clientIp(req), action, target, ok: false, details: { ...details, error: (err as Error).message } });
    if (known || status) {
      const message = known ? (err as Error).message : code === 'EROFS' ? 'This drive is read-only.' : code === 'ENOSPC' ? 'The drive is full.' : 'The Mac refused access to that item.';
      return reply.code(status ?? 400).send({ error: message });
    }
    throw err;
  }
}

/** Audit line when a background deletion ends: how many went, and which failed. */
function finished(req: FastifyRequest) {
  const actor = req.user!.username;
  const ip = clientIp(req);
  return (job: DeletionJob) =>
    audit({
      actor,
      ip,
      action: 'file.delete-finished',
      target: '',
      ok: job.failed.length === 0,
      details: { deleted: job.done - job.failed.length, failed: job.failed, seconds: Math.round(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000) },
    });
}

export function registerFilesApi(api: FastifyInstance): void {
  registerTus(api);

  api.get('/files/roots', async (req) => ({ roots: rootsFor(req.user!), isAdmin: req.user!.isAdmin }));

  api.get('/files/list', async (req, reply) => {
    const q = req.query as { root?: string; p?: string };
    return act(req, reply, null, '', {}, () => listFolder(req.user!, getRoot(q.root), queryPath(q.p)));
  });

  api.get('/files/download', async (req, reply) => {
    const q = req.query as { root?: string; p?: string; inline?: string };
    return act(req, reply, null, '', {}, () => sendFile(req, reply, req.user!, getRoot(q.root), queryPath(q.p), q.inline === '1'));
  });

  // Several chosen items as one zip: post the list, then download the returned URL (see prepareZip).
  api.post('/files/zip', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    return act(req, reply, null, '', {}, () => prepareZip(req.user!, getRoot(b.root), b.folder, b.names));
  });

  api.get('/files/zip/:id', async (req, reply) =>
    act(req, reply, null, '', {}, () => sendPreparedZip(req, reply, req.user!, getRoot, (req.params as { id: string }).id)),
  );

  // Photo copies (previews.ts): size=thumb (grid), web (viewer, and the light download with download=1) or info
  // (camera details). Anyone who can download the photo can have its copies. `v` is the file's size and time as
  // the listing showed them: while it matches, the browser may keep the copy for good.
  api.get('/files/preview', async (req, reply) => {
    const q = req.query as { root?: string; p?: string; size?: string; download?: string; v?: string };
    return act(req, reply, null, '', {}, async () => {
      const size = q.size === 'thumb' || q.size === 'web' || q.size === 'info' ? q.size : null;
      if (!size) throw new FileError('Ask for size=thumb, web or info.');
      if (q.download === '1' && size !== 'web') throw new FileError('Only the web copy can be downloaded.');
      const root = getRoot(q.root);
      const item = await openItem(req.user!, root, queryPath(q.p), 'read');
      const st = await stat(item.abs);
      // Stop waiting (and maybe skip the work) when the browser gives up, e.g. the folder was left.
      const gaveUp = new AbortController();
      reply.raw.on('close', () => reply.raw.writableEnded || gaveUp.abort());
      const preview = await getPreview(root, item, st, size === 'thumb' ? 0 : 1, gaveUp.signal);
      const version = versionOf(st);
      reply.header('Cache-Control', q.v === version ? 'private, max-age=31536000, immutable' : 'private, no-cache');
      if (size === 'info') return { ...preview.info, v: version };
      const etag = `"${preview.key.slice(0, 40)}-${size}"`;
      reply.header('ETag', etag).header('Content-Security-Policy', "default-src 'none'; sandbox");
      if (req.headers['if-none-match'] === etag) return reply.code(304).send();
      if (q.download === '1') {
        const stem = nameOf(item.abs).replace(/\.[^.]+$/, '');
        audit({ actor: req.user!.username, ip: clientIp(req), action: 'file.download-web', target: `${root.id}:${item.realRel}`, details: { size: preview.info.webBytes } });
        reply.header('Content-Disposition', disposition('attachment', `${stem} (web).jpg`));
      }
      const file = size === 'thumb' ? preview.thumb : preview.web;
      reply.header('Content-Type', size === 'thumb' ? 'image/webp' : 'image/jpeg').header('Content-Length', (await stat(file)).size);
      return reply.send(createReadStream(file));
    });
  });

  api.get('/files/text', async (req, reply) => {
    const q = req.query as { root?: string; p?: string };
    return act(req, reply, null, '', {}, () => readText(req.user!, getRoot(q.root), queryPath(q.p)));
  });

  api.put('/files/text', { bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    const isNew = b.baseMtime === null || b.baseMtime === undefined;
    return act(req, reply, isNew ? 'file.create' : 'file.edit', `${String(b.root)}:${String(b.path)}`, {}, () =>
      writeText(req.user!, getRoot(b.root), b.path, b.text, b.baseMtime),
    );
  });

  api.post('/files/mkdir', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    return act(req, reply, 'file.mkdir', `${String(b.root)}:${String(b.path)}`, { name: b.name }, () => makeFolder(req.user!, getRoot(b.root), b.path, b.name));
  });

  api.post('/files/rename', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    return act(req, reply, 'file.rename', `${String(b.root)}:${String(b.path)}`, { name: b.name }, () => renameItem(req.user!, getRoot(b.root), b.path, b.name));
  });

  // Copy or move. A move inside one drive is an instant rename; anything else is a background copy.
  api.post('/files/transfer', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    const items = Array.isArray(b.items) ? (b.items as Body[]) : [];
    const move = b.move === true;
    return act(req, reply, null, '', {}, async () => {
      const destRoot = getRoot(b.destRoot);
      const sources = items.map((i) => ({ root: getRoot(i.root), rel: i.path }));
      if (move && sources.length && sources.every((s) => s.root.id === destRoot.id)) {
        const result = await moveItems(req.user!, destRoot, sources.map((s) => s.rel), b.dest);
        audit({ actor: req.user!.username, ip: clientIp(req), action: 'file.move', target: `${destRoot.id}:${String(b.dest)}`, details: result });
        return { done: true, ...result };
      }
      return { done: false, job: await startCopy(req.user!, sources, destRoot, b.dest, move, clientIp(req)) };
    });
  });

  api.get('/files/jobs', async (req) => ({ jobs: listJobs(req.user!) }));

  api.post('/files/jobs/:id/cancel', async (req, reply) =>
    act(req, reply, null, '', {}, () => {
      cancelJob(req.user!, (req.params as { id: string }).id);
      return { ok: true };
    }),
  );

  api.post('/files/trash', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    return act(req, reply, 'file.trash', `${String(b.root)}`, {}, () => trashItems(req.user!, getRoot(b.root), b.paths));
  });

  api.get('/files/trash', async (req) => ({ items: listTrash(req.user!), deleting: req.user!.isAdmin ? deletionStatus() : null }));

  api.post('/files/trash/:id/restore', async (req, reply) => {
    const { id } = req.params as { id: string };
    return act(req, reply, 'file.restore', id, {}, () => restoreItem(req.user!, id));
  });

  // Admin only
  api.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);
    admin.addHook('preHandler', requireRecentAuthForChanges); // deleting for good, folder access

    admin.post('/files/trash/:id/delete', async (req, reply) => {
      const { id } = req.params as { id: string };
      const b = (req.body ?? {}) as Body;
      const item = listTrash(req.user!).find((i) => i.id === id);
      if (!item) return reply.code(404).send({ error: 'That item is not in the trash (any more).' });
      if (b.confirm !== item.name) return reply.code(400).send({ error: `Type the name, ${item.name}, to delete it for good.` });
      return act(req, reply, 'file.delete-forever', `${item.root}:${item.original}`, {}, () => ({ queued: queueDeletion(req.user!, [id], finished(req)) }));
    });

    // Answers at once; the deleting goes on in the background (GET /files/trash reports the progress).
    admin.post('/files/trash/empty', async (req, reply) => {
      const b = (req.body ?? {}) as Body;
      if (b.confirm !== 'empty trash') return reply.code(400).send({ error: 'Type "empty trash" to confirm.' });
      return act(req, reply, 'file.empty-trash', '', {}, () => ({
        queued: queueDeletion(
          req.user!,
          listTrash(req.user!).map((i) => i.id),
          finished(req),
        ),
      }));
    });

    // Sharing: who can see and who can change each folder.
    admin.get('/files/sharing', async (req, reply) =>
      act(req, reply, null, '', {}, () => {
        const root = getRoot((req.query as { root?: string }).root);
        const policy = root.usesPolicy ? loadPolicy() : null;
        const names = policyNames();
        return {
          root: root.id,
          usesPolicy: root.usesPolicy,
          writable: root.writable,
          rules: rulesFor(root)
            .map((r) => ({ path: r.path, read: [...r.read].sort(), write: [...r.write].sort(), otherNames: r.otherNames }))
            .sort((a, b) => a.path.localeCompare(b.path)),
          users: listUsers()
            .filter((u) => !u.disabled)
            .map((u) => ({ username: u.username, displayName: u.displayName, isAdmin: u.groups.includes('admins'), elementsName: names.get(u.username) ?? null })),
          policy: policy && { error: policy.error, names: policy.policy ? [...policy.policy.users.keys()] : [] },
        };
      }),
    );

    admin.put('/files/sharing', async (req, reply) => {
      const b = (req.body ?? {}) as Body;
      return act(req, reply, 'sharing.update', `${String(b.root)}:${String(b.path)}`, { read: b.read, write: b.write }, () =>
        setSharing(req.user!.username, b),
      );
    });
  });
}

/**
 * Sets who can see (read) and who can change (write) one folder. "*" means everyone. Changing implies seeing.
 * On Elements, seeing is written to Charlie's policy.json (names nobody in Berlina is linked to are kept).
 */
export function setSharing(actor: string, b: Body) {
  const root = getRoot(b.root);
  const path = cleanRel(b.path);
  const users = new Set(listUsers().map((u) => u.username));
  const subjects = (v: unknown) => {
    if (!Array.isArray(v)) throw new FileError('"read" and "write" must be lists.');
    for (const s of v) if (s !== '*' && !users.has(s as string)) throw new FileError(`Unknown person "${String(s)}".`);
    return [...new Set(v as string[])];
  };
  const write = subjects(b.write);
  const read = [...new Set([...subjects(b.read), ...write])];
  if (write.length && !root.writable) throw new FileError(`${root.name} is read-only in Berlina; people can only be given read access.`);

  if (root.usesPolicy && !path) {
    // Charlie only shares named folders, so "can see" can't cover the whole Elements drive. "Can change" can:
    // it lives in Berlina only, and lets people change anything, including top-level folders made later.
    if (read.some((u) => !write.includes(u))) {
      throw new FileError("On the whole Elements drive only \"can change\" can be set (Charlie shares named folders only). Share a folder to let someone just see it.");
    }
  } else if (root.usesPolicy) {
    const names = policyNames();
    const missing = read.filter((u) => u !== '*' && !names.has(u));
    if (missing.length) throw new FileError(`Link ${missing.join(', ')} to a Charlie name on the People page first: Elements sharing lives in Charlie's policy.json.`);
    const keep = rulesFor(root).find((r) => r.key === ruleKey(path))?.otherNames.filter((n) => n !== '*') ?? [];
    const policyList = read.includes('*') ? ['*'] : [...new Set([...read.map((u) => names.get(u)!), ...keep])];
    setPolicyFolder(path, policyList);
  }

  const now = new Date().toISOString();
  const tx = db();
  tx.exec('BEGIN');
  try {
    tx.prepare('DELETE FROM folder_rules WHERE root = ? AND path = ?').run(root.id, path);
    const insert = tx.prepare('INSERT INTO folder_rules (root, path, subject, access, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    for (const s of write) insert.run(root.id, path, s, 'write', actor, now);
    if (!root.usesPolicy) for (const s of read.filter((x) => !write.includes(x))) insert.run(root.id, path, s, 'read', actor, now);
    tx.exec('COMMIT');
  } catch (err) {
    tx.exec('ROLLBACK');
    throw err;
  }
  return { root: root.id, path, read, write };
}
