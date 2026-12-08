import { randomBytes } from 'node:crypto';
import { db } from './db.ts';
import { EMPTY_INFO, fetchPageInfo, type PageFetcher, type PageInfo } from './pageInfo.ts';
import type { SessionUser } from './sessions.ts';

// Bookmarks (everyone): links a person keeps on the Bookmarks page, shown like the Apps launcher. Each is
// private to its owner unless shared with everyone. The owner changes their own; admins can also change or
// remove shared ones. Title, description and favicon can come from the page itself (pageInfo.ts).

export const LIMITS = { perUser: 500, title: 200, description: 500, url: 2048 };

export class BookmarkError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface Bookmark {
  id: string;
  title: string;
  url: string;
  description: string;
  owner: string;
  ownerName: string;
  shared: boolean;
  /** Changes when the icon may have changed: the icon URL carries it so browsers can cache it for good. */
  iconVersion: number | null;
  canEdit: boolean;
  createdAt: number;
  updatedAt: number;
}

interface Row {
  id: string;
  owner: string;
  owner_name: string | null;
  title: string;
  url: string;
  description: string;
  shared: number;
  has_icon: number;
  created_at: number;
  updated_at: number;
}

// ---- Page details, with a short cache so the modal's prefill and the save fetch once ----

let fetcher: PageFetcher = fetchPageInfo;
/** Tests swap the network fetch for a fake one. */
export function setPageFetcher(f: PageFetcher): void {
  fetcher = f;
  cache.clear();
}

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; info: Promise<PageInfo> }>();

export function pageInfo(url: string): Promise<PageInfo> {
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.at > CACHE_MS) cache.delete(k);
  const hit = cache.get(url);
  if (hit) return hit.info;
  const info = fetcher(url).catch(() => EMPTY_INFO);
  cache.set(url, { at: now, info });
  while (cache.size > 200) cache.delete(cache.keys().next().value!);
  return info;
}

// ---- Validation ----

/** http(s) only, so a bookmark can never be a javascript: link. A bare "example.com" becomes https://example.com/. */
export function normalizeUrl(input: unknown): string {
  if (typeof input !== 'string' || !input.trim()) throw new BookmarkError('Enter the URL.');
  let text = input.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = `https://${text.replace(/^\/+/, '')}`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new BookmarkError('That URL is not valid.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new BookmarkError('Only http and https links can be saved.');
  if (!url.hostname) throw new BookmarkError('That URL is not valid.');
  if (url.href.length > LIMITS.url) throw new BookmarkError(`URLs can be up to ${LIMITS.url} characters.`);
  return url.href;
}

function text(value: unknown, max: number, what: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new BookmarkError(`The ${what} is not valid.`);
  const t = value.replace(/\s+/g, ' ').trim();
  if (t.length > max) throw new BookmarkError(`The ${what} can be up to ${max} characters.`);
  return t;
}

// ---- Data ----

const SELECT = `SELECT b.id, b.owner, u.display_name AS owner_name, b.title, b.url, b.description, b.shared,
                       b.icon IS NOT NULL AS has_icon, b.created_at, b.updated_at
                  FROM bookmarks b LEFT JOIN users u ON u.username = b.owner`;

const canEdit = (user: SessionUser, row: { owner: string; shared: number }) => row.owner === user.username || (user.isAdmin && row.shared === 1);

function view(user: SessionUser, r: Row): Bookmark {
  return {
    id: r.id,
    title: r.title,
    url: r.url,
    description: r.description,
    owner: r.owner,
    ownerName: r.owner_name ?? r.owner,
    shared: r.shared === 1,
    iconVersion: r.has_icon ? r.updated_at : null,
    canEdit: canEdit(user, r),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** The person's own bookmarks and everyone's shared ones, A to Z. */
export function listBookmarks(user: SessionUser): Bookmark[] {
  const rows = db().prepare(`${SELECT} WHERE b.owner = ? OR b.shared = 1 ORDER BY b.title COLLATE NOCASE, b.created_at`).all(user.username) as unknown as Row[];
  return rows.map((r) => view(user, r));
}

function visible(user: SessionUser, id: string): Row {
  const row = db().prepare(`${SELECT} WHERE b.id = ?`).get(id) as unknown as Row | undefined;
  if (!row || (row.owner !== user.username && row.shared !== 1)) throw new BookmarkError('That bookmark does not exist.', 404);
  return row;
}

function editable(user: SessionUser, id: string): Row {
  const row = visible(user, id);
  if (!canEdit(user, row)) throw new BookmarkError('Only the person who added this bookmark can change it.', 403);
  return row;
}

export function bookmarkIcon(user: SessionUser, id: string): Buffer | null {
  visible(user, id);
  const row = db().prepare('SELECT icon FROM bookmarks WHERE id = ?').get(id) as { icon: Uint8Array | null };
  return row.icon ? Buffer.from(row.icon) : null;
}

/** What gets filled in from the page: an empty title and description, and the icon. */
async function fill(url: string, title: string, description: string): Promise<{ title: string; description: string; icon: Buffer | null }> {
  const info = await pageInfo(url);
  return { title: title || info.title || new URL(url).hostname, description: description || info.description, icon: info.icon };
}

export async function createBookmark(user: SessionUser, body: Record<string, unknown>): Promise<Bookmark> {
  const url = normalizeUrl(body.url);
  const given = { title: text(body.title, LIMITS.title, 'title'), description: text(body.description, LIMITS.description, 'description') };
  const count = (db().prepare('SELECT COUNT(*) AS n FROM bookmarks WHERE owner = ?').get(user.username) as { n: number }).n;
  if (count >= LIMITS.perUser) throw new BookmarkError(`You can keep up to ${LIMITS.perUser} bookmarks.`);
  const filled = await fill(url, given.title, given.description);
  const id = randomBytes(9).toString('base64url');
  const now = Date.now();
  db()
    .prepare('INSERT INTO bookmarks (id, owner, title, url, description, shared, icon, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, user.username, filled.title, url, filled.description, body.shared === true ? 1 : 0, filled.icon, now, now);
  return view(user, visible(user, id));
}

export async function updateBookmark(user: SessionUser, id: string, body: Record<string, unknown>): Promise<Bookmark> {
  const row = editable(user, id);
  const url = body.url === undefined ? row.url : normalizeUrl(body.url);
  const title = body.title === undefined ? row.title : text(body.title, LIMITS.title, 'title');
  const description = body.description === undefined ? row.description : text(body.description, LIMITS.description, 'description');
  const shared = typeof body.shared === 'boolean' ? body.shared : row.shared === 1;
  const now = Math.max(Date.now(), row.updated_at + 1);
  if (url !== row.url || !title) {
    // A new address gets a new icon (and fills an emptied title or description from the new page).
    const filled = await fill(url, title, description);
    db()
      .prepare('UPDATE bookmarks SET url = ?, title = ?, description = ?, shared = ?, icon = ?, updated_at = ? WHERE id = ?')
      .run(url, filled.title, filled.description, shared ? 1 : 0, url !== row.url ? filled.icon : (bookmarkIcon(user, id) ?? filled.icon), now, id);
  } else {
    db().prepare('UPDATE bookmarks SET title = ?, description = ?, shared = ?, updated_at = ? WHERE id = ?').run(title, description, shared ? 1 : 0, now, id);
  }
  return view(user, visible(user, id));
}

export function deleteBookmark(user: SessionUser, id: string): { id: string; title: string; url: string } {
  const row = editable(user, id);
  db().prepare('DELETE FROM bookmarks WHERE id = ?').run(id);
  return { id, title: row.title, url: row.url };
}
