import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit.ts';
import { BookmarkError, bookmarkIcon, createBookmark, deleteBookmark, listBookmarks, normalizeUrl, pageInfo, updateBookmark } from './bookmarks.ts';
import { clientIp } from './http.ts';

type Body = Record<string, unknown>;
const ID = /^[A-Za-z0-9_-]{6,32}$/;

/** At most 30 page lookups a minute per person: the modal asks once per pasted URL. */
const PREVIEW_PER_MINUTE = 30;
const previews = new Map<string, number[]>();
function previewAllowed(username: string): boolean {
  const now = Date.now();
  const recent = (previews.get(username) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= PREVIEW_PER_MINUTE) return false;
  recent.push(now);
  previews.set(username, recent);
  return true;
}

/** Turns BookmarkError into a clean answer and audits changes (with the URL and title, never the icon). */
async function run<T extends { id: string; title: string; url: string }>(req: FastifyRequest, reply: FastifyReply, action: string, fn: () => Promise<T> | T) {
  const actor = req.user!.username;
  try {
    const result = await fn();
    audit({ actor, ip: clientIp(req), action, target: result.id, details: { title: result.title, url: result.url, ...('shared' in result ? { shared: result.shared } : {}) } });
    return result;
  } catch (err) {
    if (!(err instanceof BookmarkError)) throw err;
    audit({ actor, ip: clientIp(req), action, target: String((req.params as Body)?.id ?? ''), ok: false, details: { error: err.message } });
    return reply.code(err.status).send({ error: err.message });
  }
}

function checkId(id: string): string {
  if (!ID.test(id)) throw new BookmarkError('That bookmark does not exist.', 404);
  return id;
}

export function registerBookmarksApi(api: FastifyInstance): void {
  api.get('/bookmarks', async (req) => ({ bookmarks: listBookmarks(req.user!) }));

  // The modal's prefill: title and description from the page. Public addresses only (pageInfo.ts).
  api.post('/bookmarks/preview', async (req, reply) => {
    let url: string;
    try {
      url = normalizeUrl(((req.body ?? {}) as Body).url);
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
    if (!previewAllowed(req.user!.username)) return reply.code(429).send({ error: 'Too many lookups. Wait a minute.' });
    const info = await pageInfo(url);
    return { url, title: info.title, description: info.description, hasIcon: info.icon !== null };
  });

  api.post('/bookmarks', async (req, reply) => run(req, reply, 'bookmark.create', () => createBookmark(req.user!, (req.body ?? {}) as Body)));

  api.patch<{ Params: { id: string } }>('/bookmarks/:id', async (req, reply) =>
    run(req, reply, 'bookmark.update', () => updateBookmark(req.user!, checkId(req.params.id), (req.body ?? {}) as Body)),
  );

  api.delete<{ Params: { id: string } }>('/bookmarks/:id', async (req, reply) => run(req, reply, 'bookmark.delete', () => deleteBookmark(req.user!, checkId(req.params.id))));

  // The icon is a PNG Berlina made itself; the URL carries ?v=<iconVersion>, so it can be cached for good.
  api.get<{ Params: { id: string } }>('/bookmarks/:id/icon', async (req, reply) => {
    let icon: Buffer | null;
    try {
      icon = bookmarkIcon(req.user!, checkId(req.params.id));
    } catch (err) {
      if (!(err instanceof BookmarkError)) throw err;
      return reply.code(err.status).send({ error: err.message });
    }
    if (!icon) return reply.code(404).send({ error: 'This bookmark has no icon.' });
    return reply
      .header('Content-Type', 'image/png')
      .header('Cache-Control', 'private, max-age=31536000, immutable')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .send(icon);
  });
}
