import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit.ts';
import { FileError, nameOf } from './files.ts';
import { disposition, sendItem, sendZip, type Downloader } from './fileTransfer.ts';
import { clientIp } from './http.ts';
import { getPreview, versionOf } from './previews.ts';
import {
  ShareError,
  addToShare,
  allShared,
  countDownload,
  createShare,
  deleteShare,
  emailShare,
  linkState,
  listShared,
  listShares,
  newLink,
  openShared,
  openedShare,
  removeFromShare,
  shareDetail,
  unlock,
  updateShare,
  type OpenShare,
} from './shares.ts';

type Body = Record<string, unknown>;

function queryPath(value: unknown): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) throw new FileError('That path is not valid.');
  return Buffer.from(value, 'base64url').toString('utf8');
}

/** Turns ShareError and FileError into clean answers; audits the owner's changes. */
async function run<T>(req: FastifyRequest, reply: FastifyReply, action: string | null, fn: () => Promise<T> | T) {
  try {
    const result = await fn();
    if (action) {
      const r = result as Body;
      audit({ actor: req.user?.username ?? null, ip: clientIp(req), action, target: typeof r?.id === 'string' ? r.id : null, details: r });
    }
    return result;
  } catch (err) {
    if (err instanceof ShareError || err instanceof FileError) {
      if (action && req.user) audit({ actor: req.user.username, ip: clientIp(req), action, target: String((req.params as Body)?.id ?? ''), ok: false, details: { error: err.message } });
      return reply.code(err.status).send({ error: err.message });
    }
    throw err;
  }
}

/** The signed-in person's share links (Files → Share links). */
export function registerSharesApi(api: FastifyInstance): void {
  api.get('/shares', async (req) => ({ shares: listShares(req.user!, (req.query as Body).all === '1') }));

  api.post('/shares', async (req, reply) => run(req, reply, 'share.create', () => createShare(req.user!, (req.body ?? {}) as Body)));

  api.get('/shares/:id', async (req, reply) => run(req, reply, null, () => shareDetail(req.user!, (req.params as Body).id)));

  api.patch('/shares/:id', async (req, reply) => run(req, reply, 'share.update', () => updateShare(req.user!, (req.params as Body).id, (req.body ?? {}) as Body)));

  api.post('/shares/:id/items', async (req, reply) => run(req, reply, 'share.add', () => addToShare(req.user!, (req.params as Body).id, ((req.body ?? {}) as Body).items)));

  api.delete('/shares/:id/items/:item', async (req, reply) => {
    const p = req.params as Body;
    return run(req, reply, 'share.remove-item', () => removeFromShare(req.user!, p.id, p.item));
  });

  api.post('/shares/:id/new-link', async (req, reply) => run(req, reply, 'share.new-link', () => newLink(req.user!, (req.params as Body).id)));

  // Audited inside emailShare (with how many addresses failed).
  api.post('/shares/:id/email', async (req, reply) => run(req, reply, null, () => emailShare(req.user!, (req.params as Body).id, (req.body ?? {}) as Body, clientIp(req))));

  api.delete('/shares/:id', async (req, reply) => run(req, reply, 'share.delete', () => deleteShare(req.user!, (req.params as Body).id)));
}

// ---------------------------------------------------------------- the link itself, without an account

/** Search engines and other sites never get these pages. */
function privateHeaders(reply: FastifyReply) {
  reply.header('X-Robots-Tag', 'noindex, nofollow').header('Referrer-Policy', 'no-referrer');
}

/** The link must be open (not ended, and unlocked when it has a password); otherwise 404/410/401. */
function openOrRefuse(req: FastifyRequest, reply: FastifyReply): OpenShare | null {
  const s = linkState((req.params as Body).token, req);
  privateHeaders(reply);
  if (s.state === 'open') return s.share;
  const [code, error] = s.state === 'locked' ? [401, 'This link needs its password.'] : s.state === 'expired' ? [410, 'This link has ended.'] : [404, 'This link does not exist.'];
  void reply.code(code).send({ error, state: s.state });
  return null;
}

const downloader = (share: OpenShare): Downloader => ({ actor: `share:${share.row.id}`, details: { share: share.row.id, owner: share.row.owner }, counted: () => countDownload(share.row.id) });

/** Routes outside /api's session check: the share page and its API. Every answer is for this link only. */
export function registerPublicShares(app: FastifyInstance): void {
  // The page. It is the same for every link; the browser asks the API what the link holds.
  app.get('/s/:token', async (_req, reply) => {
    privateHeaders(reply);
    return reply.header('Cache-Control', 'no-cache').sendFile('share.html');
  });

  app.register(
    async (pub) => {
      pub.get('/:token', async (req, reply) => {
        const s = linkState((req.params as Body).token, req);
        privateHeaders(reply);
        if (s.state === 'gone') return reply.code(404).send({ state: 'gone' });
        if (s.state === 'expired') return reply.code(410).send({ state: 'expired', ownerName: s.ownerName });
        if (s.state === 'locked') return { state: 'locked', ownerName: s.ownerName };
        return run(req, reply, null, () => openedShare(s.share));
      });

      // Same-origin JSON only: a form on another site can't send application/json without CORS.
      pub.post('/:token/unlock', async (req, reply) => {
        const s = linkState((req.params as Body).token, req);
        privateHeaders(reply);
        if (s.state === 'gone') return reply.code(404).send({ error: 'This link does not exist.' });
        if (s.state === 'expired') return reply.code(410).send({ error: 'This link has ended.' });
        if (s.state === 'open' && s.share.row.password_hash === null) return { ok: true };
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return reply.code(415).send({ error: 'Send JSON.' });
        return run(req, reply, null, () => unlock(s.share, ((req.body ?? {}) as Body).password, reply, clientIp(req)));
      });

      pub.get('/:token/list', async (req, reply) => {
        const share = openOrRefuse(req, reply);
        if (!share) return reply;
        const q = req.query as Body;
        return run(req, reply, null, () => listShared(share, q.i, queryPath(q.p)));
      });

      pub.get('/:token/download', async (req, reply) => {
        const share = openOrRefuse(req, reply);
        if (!share) return reply;
        const q = req.query as Body;
        return run(req, reply, null, async () => {
          const { root, item } = await openShared(share, q.i, queryPath(q.p));
          return sendItem(req, reply, share.owner, root, item, q.inline === '1', downloader(share));
        });
      });

      pub.get('/:token/zip', async (req, reply) => {
        const share = openOrRefuse(req, reply);
        if (!share) return reply;
        return run(req, reply, null, async () => {
          const parts = await allShared(share);
          if (!parts.length) throw new FileError('This link holds nothing to download.', 404);
          const name = share.row.title.replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_').slice(0, 100) || 'Shared files';
          return sendZip(req, reply, name, parts, downloader(share));
        });
      });

      pub.get('/:token/preview', async (req, reply) => {
        const share = openOrRefuse(req, reply);
        if (!share) return reply;
        const q = req.query as Body;
        return run(req, reply, null, async () => {
          const size = q.size === 'thumb' || q.size === 'web' || q.size === 'info' ? q.size : null;
          if (!size) throw new FileError('Ask for size=thumb, web or info.');
          if (q.download === '1' && size !== 'web') throw new FileError('Only the web copy can be downloaded.');
          const { root, item } = await openShared(share, q.i, queryPath(q.p));
          const st = await stat(item.abs);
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
            const who = downloader(share);
            audit({ actor: who.actor, ip: clientIp(req), action: 'file.download-web', target: `${root.id}:${item.realRel}`, details: { size: preview.info.webBytes, ...who.details } });
            who.counted?.();
            reply.header('Content-Disposition', disposition('attachment', `${nameOf(item.abs).replace(/\.[^.]+$/, '')} (web).jpg`));
          }
          const file = size === 'thumb' ? preview.thumb : preview.web;
          reply.header('Content-Type', size === 'thumb' ? 'image/webp' : 'image/jpeg').header('Content-Length', (await stat(file)).size);
          return reply.send(createReadStream(file));
        });
      });
    },
    { prefix: '/api/public/share' },
  );
}
