import { createHash, randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { listFolder } from './fileOps.ts';
import { FileError, cleanRel, getRoot, joinRel, nameOf, openItem, ruleKey, type Root, type Viewer } from './files.ts';
import { escapeHtml } from './http.ts';
import { isEmail, mailer } from './mail.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import { getUser } from './users.ts';

// Share links: a virtual folder holding references to files and folders (never copies). Anyone with the link
// (and its password, if it has one) can see and download those items until the link expires. Every request is
// checked against the owner's own access at that moment, so a link never shows more than its owner can see:
// if the owner loses access to a folder, is disabled or deleted, the link loses it too.

export const LIMITS = {
  items: 500, // per link
  addAtOnce: 200,
  title: 120,
  message: 2000,
  maxDays: 365,
  minPassword: 8,
  recipientsAtOnce: 20,
  emailsPerDay: 100, // per person, so a mistake can't burn the Brevo quota (300 a day on the free plan)
  unlockHours: 12, // how long a browser stays unlocked after the password
  keepExpiredDays: 30, // an expired link can be extended for this long, then it is removed
};

const DAY = 24 * 60 * 60 * 1000;
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const newToken = () => randomBytes(16).toString('base64url'); // 128 bits, 22 characters
export const TOKEN = /^[A-Za-z0-9_-]{22}$/;
const notFound = () => new FileError('That file or folder is not in this link.', 404);

export class ShareError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

interface ShareRow {
  id: string;
  token: string;
  owner: string;
  title: string;
  message: string;
  password_hash: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
  opens: number;
  downloads: number;
  last_opened_at: number | null;
}

interface ItemRow {
  id: number;
  share_id: string;
  root: string;
  path: string;
  is_dir: number;
  added_at: number;
}

export const linkFor = (token: string) => `${config.publicUrl}/s/${token}`;

const getRow = (id: string) => db().prepare('SELECT * FROM shares WHERE id = ?').get(id) as ShareRow | undefined;
const itemRows = (shareId: string) => db().prepare('SELECT * FROM share_items WHERE share_id = ? ORDER BY id').all(shareId) as unknown as ItemRow[];

/** The owner as a viewer, or null when the owner is disabled (the link then shows nothing). */
function ownerViewer(username: string): Viewer | null {
  const u = getUser(username);
  if (!u || u.disabled) return null;
  return { username: u.username, isAdmin: u.groups.includes('admins'), groups: u.groups };
}

/** The owner manages a link; admins can look at, change and delete anyone's, but only the owner adds items. */
function manageable(viewer: Viewer, id: unknown): ShareRow {
  const row = typeof id === 'string' ? getRow(id) : undefined;
  if (!row || (row.owner !== viewer.username && !viewer.isAdmin)) throw new ShareError('That share link does not exist (any more).', 404);
  return row;
}

// ---------------------------------------------------------------- checks

function cleanTitle(value: unknown): string {
  const t = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
  if (!t) throw new ShareError('Give the link a name.');
  if (t.length > LIMITS.title) throw new ShareError(`Keep the name under ${LIMITS.title} characters.`);
  return t;
}

function cleanMessage(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new ShareError('The message must be text.');
  const m = value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim();
  if (m.length > LIMITS.message) throw new ShareError(`Keep the message under ${LIMITS.message} characters.`);
  return m;
}

function cleanExpiry(value: unknown, now = Date.now()): number {
  const t = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(t)) throw new ShareError('Choose when the link stops working.');
  if (t < now + 5 * 60 * 1000) throw new ShareError('The link must work for at least a few minutes.');
  if (t > now + LIMITS.maxDays * DAY) throw new ShareError(`A link can work for at most ${LIMITS.maxDays} days.`);
  return Math.round(t);
}

async function cleanPassword(value: unknown): Promise<string | null> {
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new ShareError('The password must be text.');
  if (value.length < LIMITS.minPassword) throw new ShareError(`Use at least ${LIMITS.minPassword} characters for the password.`);
  if (value.length > 256) throw new ShareError('Use at most 256 characters for the password.');
  return hashPassword(value);
}

// ---------------------------------------------------------------- what the owner sees

export interface ShareItemView {
  id: number;
  root: string;
  rootName: string;
  path: string;
  name: string;
  isDir: boolean;
  size: number | null;
  mtime: number;
  /** The item was moved, deleted or the owner lost access to it: the link no longer shows it. */
  missing: boolean;
}

function summary(row: ShareRow, now = Date.now()) {
  const count = db().prepare('SELECT COUNT(*) AS n, SUM(is_dir) AS dirs FROM share_items WHERE share_id = ?').get(row.id) as { n: number; dirs: number | null };
  return {
    id: row.id,
    owner: row.owner,
    ownerName: getUser(row.owner)?.displayName ?? row.owner,
    title: row.title,
    link: linkFor(row.token),
    hasPassword: row.password_hash !== null,
    expiresAt: row.expires_at,
    expired: row.expires_at <= now,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    opens: row.opens,
    downloads: row.downloads,
    lastOpenedAt: row.last_opened_at,
    items: count.n,
    folders: count.dirs ?? 0,
  };
}

async function itemView(owner: Viewer | null, r: ItemRow): Promise<ShareItemView> {
  const root = (() => {
    try {
      return getRoot(r.root);
    } catch {
      return null;
    }
  })();
  const view: ShareItemView = { id: r.id, root: r.root, rootName: root?.name ?? r.root, path: r.path, name: nameOf(r.path), isDir: r.is_dir === 1, size: null, mtime: 0, missing: true };
  if (!owner || !root) return view;
  try {
    const item = await openItem(owner, root, r.path, 'read');
    const st = await stat(item.abs);
    return { ...view, isDir: st.isDirectory(), size: st.isFile() ? st.size : null, mtime: Math.round(st.mtimeMs), missing: false };
  } catch {
    return view;
  }
}

export function listShares(viewer: Viewer, all: boolean) {
  const rows = (
    all && viewer.isAdmin
      ? db().prepare('SELECT * FROM shares ORDER BY created_at DESC').all()
      : db().prepare('SELECT * FROM shares WHERE owner = ? ORDER BY created_at DESC').all(viewer.username)
  ) as unknown as ShareRow[];
  const now = Date.now();
  return rows.map((r) => summary(r, now));
}

export async function shareDetail(viewer: Viewer, id: unknown) {
  const row = manageable(viewer, id);
  const owner = ownerViewer(row.owner);
  const items = await Promise.all(itemRows(row.id).map((r) => itemView(owner, r)));
  const emails = db()
    .prepare('SELECT email, sent_by AS sentBy, sent_at AS sentAt, ok, error FROM share_emails WHERE share_id = ? ORDER BY id DESC LIMIT 100')
    .all(row.id) as Array<{ email: string; sentBy: string; sentAt: number; ok: number; error: string | null }>;
  return {
    ...summary(row),
    message: row.message,
    ownerDisabled: owner === null,
    canAdd: row.owner === viewer.username,
    items,
    emails: emails.map((e) => ({ ...e, ok: e.ok === 1 })),
    mail: mailer() !== null,
  };
}

// ---------------------------------------------------------------- owner's changes

/** Checks that the owner may read each item, and returns what to store. A whole drive can't be shared. */
async function checkItems(owner: Viewer, value: unknown) {
  if (!Array.isArray(value) || value.length === 0) throw new ShareError('Choose at least one file or folder.');
  if (value.length > LIMITS.addAtOnce) throw new ShareError(`Add at most ${LIMITS.addAtOnce} items at once.`);
  const out: Array<{ root: string; path: string; isDir: boolean }> = [];
  for (const v of value as Array<Record<string, unknown>>) {
    const root = getRoot(v?.root);
    const item = await openItem(owner, root, v?.path, 'read');
    if (!item.realRel) throw new ShareError('A whole drive can’t be shared. Choose folders or files on it.');
    const st = await stat(item.abs);
    if (!st.isDirectory() && !st.isFile()) throw new ShareError(`${nameOf(item.realRel)} is not a file or folder.`);
    out.push({ root: root.id, path: item.realRel, isDir: st.isDirectory() });
  }
  return out;
}

function insertItems(shareId: string, items: Array<{ root: string; path: string; isDir: boolean }>, now: number): number {
  const existing = (db().prepare('SELECT COUNT(*) AS n FROM share_items WHERE share_id = ?').get(shareId) as { n: number }).n;
  const insert = db().prepare('INSERT OR IGNORE INTO share_items (share_id, root, path, is_dir, added_at) VALUES (?, ?, ?, ?, ?)');
  let added = 0;
  for (const i of items) added += Number(insert.run(shareId, i.root, i.path, i.isDir ? 1 : 0, now).changes);
  if (existing + added > LIMITS.items) throw new ShareError(`A link can hold at most ${LIMITS.items} items. Share a folder instead of its files.`);
  return added;
}

function inTransaction<T>(fn: () => T): T {
  db().exec('BEGIN');
  try {
    const out = fn();
    db().exec('COMMIT');
    return out;
  } catch (err) {
    db().exec('ROLLBACK');
    throw err;
  }
}

export async function createShare(viewer: Viewer, b: Record<string, unknown>) {
  const title = cleanTitle(b.title);
  const message = cleanMessage(b.message);
  const expiresAt = cleanExpiry(b.expiresAt);
  const items = await checkItems(viewer, b.items);
  const hash = await cleanPassword(b.password ?? null);
  const id = randomBytes(6).toString('base64url');
  const now = Date.now();
  inTransaction(() => {
    db()
      .prepare('INSERT INTO shares (id, token, owner, title, message, password_hash, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, newToken(), viewer.username, title, message, hash, expiresAt, now, now);
    insertItems(id, items, now);
  });
  return { id, items: items.length, password: hash !== null, expiresAt };
}

export async function addToShare(viewer: Viewer, id: unknown, value: unknown) {
  const row = manageable(viewer, id);
  if (row.owner !== viewer.username) throw new ShareError('Only the person who made the link can add to it.', 403);
  const items = await checkItems(viewer, value);
  const added = inTransaction(() => {
    const n = insertItems(row.id, items, Date.now());
    db().prepare('UPDATE shares SET updated_at = ? WHERE id = ?').run(Date.now(), row.id);
    return n;
  });
  return { id: row.id, added, already: items.length - added };
}

export function removeFromShare(viewer: Viewer, id: unknown, itemId: unknown) {
  const row = manageable(viewer, id);
  const changes = db().prepare('DELETE FROM share_items WHERE share_id = ? AND id = ?').run(row.id, Number(itemId)).changes;
  if (!changes) throw new ShareError('That item is not in the link (any more).', 404);
  db().prepare('UPDATE shares SET updated_at = ? WHERE id = ?').run(Date.now(), row.id);
  return { id: row.id };
}

/** Changes the name, message, end date or password. `password`: a string sets it, null removes it, absent keeps it. */
export async function updateShare(viewer: Viewer, id: unknown, b: Record<string, unknown>) {
  const row = manageable(viewer, id);
  const title = b.title === undefined ? row.title : cleanTitle(b.title);
  const message = b.message === undefined ? row.message : cleanMessage(b.message);
  const expiresAt = b.expiresAt === undefined ? row.expires_at : cleanExpiry(b.expiresAt);
  const passwordChanged = b.password !== undefined;
  const hash = passwordChanged ? await cleanPassword(b.password) : row.password_hash;
  inTransaction(() => {
    db().prepare('UPDATE shares SET title = ?, message = ?, expires_at = ?, password_hash = ?, updated_at = ? WHERE id = ?').run(title, message, expiresAt, hash, Date.now(), row.id);
    // A new or removed password signs out every browser that gave the old one.
    if (passwordChanged) db().prepare('DELETE FROM share_unlocks WHERE share_id = ?').run(row.id);
  });
  return { id: row.id, changed: Object.keys(b).filter((k) => ['title', 'message', 'expiresAt', 'password'].includes(k)) };
}

/** A new secret for the link: the old link stops working at once. */
export function newLink(viewer: Viewer, id: unknown) {
  const row = manageable(viewer, id);
  inTransaction(() => {
    db().prepare('UPDATE shares SET token = ?, updated_at = ? WHERE id = ?').run(newToken(), Date.now(), row.id);
    db().prepare('DELETE FROM share_unlocks WHERE share_id = ?').run(row.id);
  });
  return { id: row.id };
}

export function deleteShare(viewer: Viewer, id: unknown) {
  const row = manageable(viewer, id);
  db().prepare('DELETE FROM shares WHERE id = ?').run(row.id);
  return { id: row.id, title: row.title, owner: row.owner };
}

/** Removes links that ended more than 30 days ago, and old unlocks. Hourly housekeeping. */
export function sweepShares(now = Date.now()) {
  db().prepare('DELETE FROM share_unlocks WHERE expires_at <= ?').run(now);
  const gone = db().prepare('DELETE FROM shares WHERE expires_at <= ?').run(now - LIMITS.keepExpiredDays * DAY).changes;
  for (const [key, f] of failures) if (f.until <= now && f.first + 60 * 60 * 1000 <= now) failures.delete(key);
  return { removed: Number(gone) };
}

// ---------------------------------------------------------------- email

const fmtDate = (t: number) => new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(new Date(t));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function shareEmail(o: { from: string; title: string; message: string; link: string; expiresAt: number; files: number; folders: number; password: boolean }) {
  const holds = [o.files && plural(o.files, 'file'), o.folders && plural(o.folders, 'folder')].filter(Boolean).join(' and ') || 'nothing yet';
  const until = fmtDate(o.expiresAt);
  const lock = o.password ? `It is protected by a password. ${o.from} will give it to you separately.` : '';
  const subject = `${o.from} shared “${o.title}” with you`;
  const text = [
    `${o.from} shared “${o.title}” with you.`,
    o.message && `\n${o.message}\n`,
    `Open it: ${o.link}`,
    `It holds ${holds}. The link works until ${until}.`,
    lock,
    '\nSent by Berlina, on behalf of ' + o.from + '. Reply to this email to answer them.',
  ]
    .filter(Boolean)
    .join('\n');
  const e = escapeHtml;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(subject)}</title></head>
<body style="margin:0;padding:0;background:#e5e5e5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e5e5e5;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;font-family:'Open Sans',Arial,sans-serif;color:#14213d;">
<tr><td style="padding:28px 28px 8px;font:700 13px/1.4 Montserrat,Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;color:#14213d;">Berlina</td></tr>
<tr><td style="padding:0 28px;"><h1 style="margin:0 0 12px;font:700 22px/1.3 Montserrat,Arial,sans-serif;color:#000000;">${e(o.from)} shared “${e(o.title)}” with you</h1></td></tr>
${o.message ? `<tr><td style="padding:0 28px 8px;"><p style="margin:0;padding:14px 16px;background:#f4f4f4;border-radius:12px;font-size:15px;line-height:1.5;color:#000000;white-space:pre-wrap;">${e(o.message)}</p></td></tr>` : ''}
<tr><td style="padding:16px 28px;"><a href="${e(o.link)}" style="display:inline-block;padding:13px 22px;background:#fca311;color:#000000;font:700 15px/1 Montserrat,Arial,sans-serif;text-decoration:none;border-radius:999px;">Open the shared files</a></td></tr>
<tr><td style="padding:0 28px 6px;font-size:14px;line-height:1.5;color:#14213d;">It holds ${e(holds)}. The link works until <strong>${e(until)}</strong>.</td></tr>
${lock ? `<tr><td style="padding:0 28px 6px;font-size:14px;line-height:1.5;color:#14213d;">${e(lock)}</td></tr>` : ''}
<tr><td style="padding:10px 28px 0;font-size:12px;line-height:1.5;color:#3d4659;word-break:break-all;">If the button doesn’t work, copy this address into your browser:<br>${e(o.link)}</td></tr>
<tr><td style="padding:18px 28px 28px;font-size:12px;line-height:1.5;color:#3d4659;">Sent by Berlina on behalf of ${e(o.from)}. Reply to this email to answer them.</td></tr>
</table></td></tr></table></body></html>`;
  return { subject, text, html };
}

/** Emails the link to each address on its own (nobody sees the other addresses). The password is never sent. */
export async function emailShare(viewer: Viewer, id: unknown, b: Record<string, unknown>, ip: string) {
  const row = manageable(viewer, id);
  const send = mailer();
  if (!send) throw new ShareError('Email is not set up on this Berlina.', 503);
  if (row.expires_at <= Date.now()) throw new ShareError('This link has ended. Give it a later end date first.');
  const raw = Array.isArray(b.to) ? b.to : typeof b.to === 'string' ? b.to.split(/[\s,;]+/) : [];
  const to = [...new Set(raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
  if (!to.length) throw new ShareError('Add at least one email address.');
  if (to.length > LIMITS.recipientsAtOnce) throw new ShareError(`Send to at most ${LIMITS.recipientsAtOnce} addresses at once.`);
  const bad = to.filter((t) => !isEmail(t));
  if (bad.length) throw new ShareError(`${bad.join(', ')} ${bad.length === 1 ? 'is not an email address' : 'are not email addresses'}.`);
  const today = (db().prepare('SELECT COUNT(*) AS n FROM share_emails WHERE sent_by = ? AND sent_at > ?').get(viewer.username, Date.now() - DAY) as { n: number }).n;
  if (today + to.length > LIMITS.emailsPerDay) throw new ShareError(`You can send ${LIMITS.emailsPerDay} share emails a day; ${Math.max(0, LIMITS.emailsPerDay - today)} left today.`, 429);

  const s = summary(row);
  const owner = getUser(row.owner);
  const from = owner?.displayName || row.owner;
  const mail = shareEmail({ from, title: row.title, message: b.note === undefined ? row.message : cleanMessage(b.note), link: s.link, expiresAt: row.expires_at, files: s.items - s.folders, folders: s.folders, password: s.hasPassword });
  const replyTo = owner?.email && isEmail(owner.email) ? { name: from, address: owner.email } : undefined;
  const log = db().prepare('INSERT INTO share_emails (share_id, email, sent_by, sent_at, ok, error) VALUES (?, ?, ?, ?, ?, ?)');
  const results: Array<{ email: string; ok: boolean; error?: string }> = [];
  for (const address of to) {
    try {
      await send({ to: address, fromName: `${from} via Berlina`, replyTo, ...mail });
      log.run(row.id, address, viewer.username, Date.now(), 1, null);
      results.push({ email: address, ok: true });
    } catch (err) {
      const error = (err as Error).message.slice(0, 300);
      log.run(row.id, address, viewer.username, Date.now(), 0, error);
      results.push({ email: address, ok: false, error });
    }
  }
  audit({ actor: viewer.username, ip, action: 'share.email', target: row.id, ok: results.every((r) => r.ok), details: { to, failed: results.filter((r) => !r.ok).length } });
  return { sent: results.filter((r) => r.ok).length, results };
}

// ---------------------------------------------------------------- opening a link (no account)

export interface OpenShare {
  row: ShareRow;
  owner: Viewer;
}

export type LinkState = { state: 'gone' } | { state: 'expired'; ownerName: string } | { state: 'locked'; ownerName: string; share: OpenShare } | { state: 'open'; share: OpenShare };

const unlockCookie = (id: string) => `__Host-bshare-${id}`;

/** What a visitor with this link may do now. A disabled owner makes the link look gone. */
export function linkState(token: unknown, req: FastifyRequest, now = Date.now()): LinkState {
  if (typeof token !== 'string' || !TOKEN.test(token)) return { state: 'gone' };
  const row = db().prepare('SELECT * FROM shares WHERE token = ?').get(token) as ShareRow | undefined;
  if (!row) return { state: 'gone' };
  const owner = ownerViewer(row.owner);
  if (!owner) return { state: 'gone' };
  const ownerName = getUser(row.owner)?.displayName ?? row.owner;
  if (row.expires_at <= now) return { state: 'expired', ownerName };
  const share = { row, owner };
  if (row.password_hash === null) return { state: 'open', share };
  const cookie = req.cookies[unlockCookie(row.id)];
  const ok = cookie && cookie.length < 100 && db().prepare('SELECT 1 FROM share_unlocks WHERE id = ? AND share_id = ? AND expires_at > ?').get(sha256(cookie), row.id, now);
  return ok ? { state: 'open', share } : { state: 'locked', ownerName, share };
}

// Wrong passwords: 5 from one address lock that address out for 15 minutes; 50 in an hour from anywhere lock
// the link for an hour. Each guess also costs an argon2 hash, so guessing is slow anyway.
const failures = new Map<string, { count: number; first: number; until: number }>();
const PER_IP = { tries: 5, lockMs: 15 * 60 * 1000 };
const PER_LINK = { tries: 50, windowMs: 60 * 60 * 1000 };

function blockedFor(key: string, now: number): number {
  const f = failures.get(key);
  return f && f.until > now ? f.until - now : 0;
}

function fail(key: string, now: number, tries: number, windowMs: number, lockMs: number): void {
  const f = failures.get(key);
  if (!f || f.first + windowMs <= now) failures.set(key, { count: 1, first: now, until: 0 });
  else if (++f.count >= tries) f.until = now + lockMs;
}

export async function unlock(share: OpenShare, password: unknown, reply: FastifyReply, ip: string, now = Date.now()) {
  const { row } = share;
  const ipKey = `${row.id}|${ip}`;
  const linkKey = row.id;
  const wait = Math.max(blockedFor(ipKey, now), blockedFor(linkKey, now));
  if (wait) {
    reply.header('Retry-After', Math.ceil(wait / 1000));
    throw new ShareError(`Too many wrong passwords. Try again in ${Math.ceil(wait / 60000)} minutes.`, 429);
  }
  const ok = typeof password === 'string' && password.length <= 256 && row.password_hash !== null && (await verifyPassword(password, row.password_hash));
  if (!ok) {
    fail(ipKey, now, PER_IP.tries, PER_IP.lockMs, PER_IP.lockMs);
    fail(linkKey, now, PER_LINK.tries, PER_LINK.windowMs, PER_LINK.windowMs);
    audit({ actor: `share:${row.id}`, ip, action: 'share.unlock', target: row.id, ok: false });
    throw new ShareError('That password is not right.', 403);
  }
  failures.delete(ipKey);
  const value = randomBytes(24).toString('base64url');
  const expiresAt = Math.min(row.expires_at, now + LIMITS.unlockHours * 60 * 60 * 1000);
  db().prepare('INSERT INTO share_unlocks (id, share_id, expires_at) VALUES (?, ?, ?)').run(sha256(value), row.id, expiresAt);
  reply.setCookie(unlockCookie(row.id), value, { path: '/', httpOnly: true, secure: true, sameSite: 'lax', maxAge: Math.floor((expiresAt - now) / 1000) });
  audit({ actor: `share:${row.id}`, ip, action: 'share.unlock', target: row.id });
  return { ok: true };
}

/** The top of an open link: its items as a listing (missing ones left out). Counts as one opening. */
export async function openedShare({ row, owner }: OpenShare) {
  const now = Date.now();
  db().prepare('UPDATE shares SET opens = opens + 1, last_opened_at = ? WHERE id = ?').run(now, row.id);
  const items = (await Promise.all(itemRows(row.id).map((r) => itemView(owner, r)))).filter((i) => !i.missing);
  const entries = items.map((i) => ({ id: i.id, name: i.name, type: i.isDir ? ('dir' as const) : ('file' as const), size: i.size, mtime: i.mtime }));
  return {
    state: 'open' as const,
    title: row.title,
    message: row.message,
    ownerName: getUser(row.owner)?.displayName ?? row.owner,
    expiresAt: row.expires_at,
    entries,
  };
}

/**
 * Opens item `itemId` of a link, or `sub` inside it when the item is a folder, as the owner. The result must
 * stay inside the shared item, also after following symlinks; anything else looks like it doesn't exist.
 */
export async function openShared({ row, owner }: OpenShare, itemId: unknown, sub: string): Promise<{ root: Root; item: Awaited<ReturnType<typeof openItem>>; name: string }> {
  const r = db().prepare('SELECT * FROM share_items WHERE share_id = ? AND id = ?').get(row.id, Number(itemId)) as ItemRow | undefined;
  if (!r) throw notFound();
  const root = getRoot(r.root);
  const base = await openItem(owner, root, r.path, 'read').catch(() => {
    throw notFound();
  });
  const below = cleanRel(sub);
  if (!below) return { root, item: base, name: nameOf(base.realRel) };
  if (!(await stat(base.abs)).isDirectory()) throw notFound();
  const item = await openItem(owner, root, joinRel(base.realRel, below), 'read').catch(() => {
    throw notFound();
  });
  const top = ruleKey(base.realRel);
  const key = ruleKey(item.realRel);
  if (key !== top && !key.startsWith(`${top}/`)) throw notFound();
  return { root, item, name: nameOf(item.realRel) };
}

/** A folder inside a link. Symlinks and names-only folders are left out, so nothing outside the item shows. */
export async function listShared(share: OpenShare, itemId: unknown, sub: string) {
  const { root, item } = await openShared(share, itemId, sub);
  if (!(await stat(item.abs)).isDirectory()) throw new FileError('That is a file, not a folder.');
  const listing = await listFolder(share.owner, root, item.realRel);
  return {
    entries: listing.entries.filter((e) => !e.link && e.access !== 'list').map(({ name, type, size, mtime }) => ({ name, type, size, mtime })),
    truncated: listing.truncated,
  };
}

export function countDownload(id: string): void {
  db().prepare('UPDATE shares SET downloads = downloads + 1 WHERE id = ?').run(id);
}

/** Every item of a link, for "Download everything". */
export async function allShared(share: OpenShare) {
  const parts = [];
  for (const r of itemRows(share.row.id)) {
    try {
      const root = getRoot(r.root);
      const item = await openItem(share.owner, root, r.path, 'read');
      parts.push({ viewer: share.owner, root, item, as: nameOf(item.realRel) });
    } catch {
      /* moved, deleted or no longer the owner's to share */
    }
  }
  return parts;
}
