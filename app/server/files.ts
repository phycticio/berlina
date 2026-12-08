import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { db } from './db.ts';
import { DEFAULT_HIDDEN, SYSTEM_NAMES, hiddenMatcher, loadPolicy } from './filePolicy.ts';

/**
 * The drives Berlina's file manager shows, and who may do what in them.
 *
 * Paths: every path the browser sends is relative to a drive, uses "/" and the names exactly as they were
 * listed. Each one is resolved with realpath and must stay inside its drive; access is checked on both the
 * requested path and the real one, so a symlink can't lead into a folder the person can't open.
 *
 * Access: admins can do everything (read-only drives stay read-only). Everyone else follows folder rules,
 * where the most specific rule above a path wins and a path outside every rule is closed. Folders above a
 * shared folder are listed by name only so it can be reached. On Elements, who can *see* a folder comes from
 * Charlie's policy.json, so one set of rules serves Charlie and Berlina; who can *change* things is kept in
 * Berlina. Names that look like secrets (policy.json's hidden lists) and macOS housekeeping files are hidden
 * from everyone, admins included.
 */

export class FileError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface Root {
  id: string;
  name: string;
  dir: string;
  writable: boolean;
  /** Elements: who can see what comes from Charlie's policy.json. */
  usesPolicy: boolean;
}

let rootsCache: { raw: string; roots: Array<Omit<Root, 'dir'>> } | null = null;

/**
 * The drives, in order, from BERLINA_DRIVES: a JSON list of {id, name, writable, usesPolicy} that
 * scripts/config.mjs writes from `drives` in berlina.yaml. Each drive is mounted at <BERLINA_FILES_DIR>/<id>.
 * A malformed list is an error (the request fails) rather than a silently different set of drives.
 */
function configuredRoots(): Array<Omit<Root, 'dir'>> {
  const raw = process.env.BERLINA_DRIVES ?? '[]';
  if (rootsCache?.raw === raw) return rootsCache.roots;
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error('BERLINA_DRIVES must be a JSON list');
  const seen = new Set<string>();
  const roots = list.map((d, i) => {
    const { id, name, writable, usesPolicy } = (d ?? {}) as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id) || seen.has(id)) throw new Error(`BERLINA_DRIVES[${i}]: bad or repeated id`);
    if (typeof name !== 'string' || !name) throw new Error(`BERLINA_DRIVES[${i}]: missing name`);
    seen.add(id);
    return { id, name, writable: writable === true, usesPolicy: usesPolicy === true };
  });
  rootsCache = { raw, roots };
  return roots;
}

export function filesDir(): string {
  return process.env.BERLINA_FILES_DIR ?? '/files';
}

export function allRoots(): Root[] {
  return configuredRoots().map((r) => ({ ...r, dir: join(filesDir(), r.id) }));
}

export function getRoot(id: unknown): Root {
  const root = allRoots().find((r) => r.id === id);
  if (!root) throw new FileError('No such drive.', 404);
  return root;
}

/**
 * Whether a drive's folder is really the drive, not the empty folder left when it isn't mounted. Berlina then
 * treats the drive as not connected rather than writing uploads onto the system disk.
 * - On a Mac (BERLINA_DRIVE_FS_TYPE), every drive is a virtiofs share (statfs reports FUSE, 0x65735546). If a
 *   drive was unplugged when Colima started, Docker binds an empty folder on the VM disk instead.
 * - On Linux (BERLINA_DRIVE_MARKER), the drive's top folder holds a marker file (`.berlina-drive`, made when the
 *   drive is added); an unmounted mount point is an empty folder without it. Names starting with .berlina- are
 *   hidden in the file manager.
 */
export function isRealDrive(dir: string): boolean {
  const fsType = process.env.BERLINA_DRIVE_FS_TYPE;
  const marker = process.env.BERLINA_DRIVE_MARKER;
  try {
    if (fsType && statfsSync(dir).type !== Number(fsType)) return false;
    if (marker && !statSync(join(dir, marker)).isFile()) return false;
    return true;
  } catch {
    return false;
  }
}

const spaceCache = new Map<string, { at: number; size: number; free: number }>();

/**
 * Size and free space in bytes, from `df`. Node's statfs multiplies the block counts by f_bsize, but the Mac's
 * virtiofs shares report a 1 MB f_bsize with 8 KB blocks (f_frsize), which made Movies look 128 times bigger.
 */
function diskSpace(dir: string): { size: number; free: number } {
  const hit = spaceCache.get(dir);
  if (hit && Date.now() - hit.at < 5000) return hit;
  let size: number;
  let free: number;
  try {
    const out = execFileSync('df', ['-k', '-P', dir], { encoding: 'utf8', timeout: 5000 });
    const m = /\s(\d+)\s+\d+\s+(\d+)\s+\d+%\s+\S.*$/.exec(out.trim().split('\n').pop() ?? '');
    if (!m) throw new Error('unexpected df output');
    size = Number(m[1]) * 1024;
    free = Number(m[2]) * 1024;
  } catch {
    const s = statfsSync(dir);
    size = s.blocks * s.bsize;
    free = s.bavail * s.bsize;
  }
  const value = { at: Date.now(), size, free };
  spaceCache.set(dir, value);
  return value;
}

/** Free space in bytes, or null when the drive isn't there. */
export function freeSpace(root: Root): { size: number; free: number } | null {
  try {
    if (!statSync(root.dir).isDirectory() || !isRealDrive(root.dir)) return null;
    const { size, free } = diskSpace(root.dir);
    return { size, free };
  } catch {
    return null;
  }
}

/** Uploads and copies must leave this much free on the drive (20 GB; tests lower it). */
export const keepFree = () => Number(process.env.BERLINA_KEEP_FREE_BYTES ?? 20 * 1024 ** 3);

// ---------------------------------------------------------------- names and paths

const encoder = new TextEncoder();

/** A relative path from the browser: "/"-separated names, no "." or "..", no empty names. "" is the drive. */
export function cleanRel(value: unknown): string {
  if (typeof value !== 'string') throw new FileError('A path is required.');
  if (value.includes('\0')) throw new FileError('That path is not valid.');
  const trimmed = value.replace(/^\/+|\/+$/g, '');
  if (!trimmed) return '';
  const parts = trimmed.split('/');
  for (const p of parts) {
    if (!p || p === '.' || p === '..' || encoder.encode(p).length > 255) throw new FileError('That path is not valid.');
  }
  return parts.join('/');
}

const hiddenSystem = hiddenMatcher(SYSTEM_NAMES);

export function isHidden(rel: string): boolean {
  if (!rel) return false;
  if (hiddenSystem(rel)) return true;
  const { policy } = loadPolicy();
  return hiddenMatcher(policy?.hidden ?? DEFAULT_HIDDEN)(rel);
}

/** Checks a new file or folder name. Names Berlina would hide are refused, or the item would vanish. */
export function checkName(value: unknown): string {
  const name = typeof value === 'string' ? value : '';
  if (!name.trim()) throw new FileError('A name is required.');
  if (name === '.' || name === '..' || name.includes('/') || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new FileError('Names cannot contain "/" or control characters, and cannot be "." or "..".');
  }
  if (encoder.encode(name).length > 255) throw new FileError('That name is too long.');
  if (name !== name.trim()) throw new FileError('Names cannot start or end with a space.');
  if (isHidden(name)) throw new FileError(`Berlina hides names like "${name}" (system files and names that look like passwords or keys). Pick another name.`);
  return name;
}

export const parentOf = (rel: string) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
export const nameOf = (rel: string) => rel.slice(rel.lastIndexOf('/') + 1);
export const joinRel = (a: string, b: string) => (a ? (b ? `${a}/${b}` : a) : b);

const rootReals = new Map<string, string>();
export async function rootReal(root: Root): Promise<string> {
  if (!isRealDrive(root.dir)) throw new FileError(`${root.name} is not connected right now.`, 503);
  let real = rootReals.get(root.dir);
  if (!real) {
    try {
      real = await realpath(root.dir);
    } catch {
      throw new FileError(`${root.name} is not connected right now.`, 503);
    }
    rootReals.set(root.dir, real);
  }
  return real;
}

/** The real path of an existing item, which must stay inside its drive. */
export async function resolveExisting(root: Root, rel: string): Promise<{ abs: string; realRel: string }> {
  const base = await rootReal(root);
  let abs: string;
  try {
    abs = await realpath(join(base, rel));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    throw new FileError(code === 'ENOENT' || code === 'ENOTDIR' ? 'That file or folder does not exist (any more).' : 'That path cannot be opened.', 404);
  }
  if (abs !== base && !abs.startsWith(`${base}/`)) throw new FileError('That path leads outside the drive.', 403);
  return { abs, realRel: relative(base, abs) };
}

export async function exists(abs: string): Promise<boolean> {
  try {
    await lstat(abs);
    return true;
  } catch {
    return false;
  }
}

/** Berlina's working folder on a drive (uploads in progress, copies, edits), with ignore files for the media scanners. */
export async function workDir(root: Root, name: '.berlina-uploads' | '.berlina-trash'): Promise<string> {
  const dir = join(await rootReal(root), name);
  mkdirSync(dir, { recursive: true });
  for (const f of ['.ignore', '.ndignore']) {
    try {
      writeFileSync(join(dir, f), '', { flag: 'wx' }); // Jellyfin and Navidrome skip folders holding these
    } catch {
      /* already there */
    }
  }
  return dir;
}

// ---------------------------------------------------------------- access

export type Access = 'none' | 'list' | 'read' | 'write';
const RANK: Record<Access, number> = { none: 0, list: 1, read: 2, write: 3 };
export const atLeast = (a: Access, b: Access) => RANK[a] >= RANK[b];
const lower = (a: Access, b: Access) => (RANK[a] <= RANK[b] ? a : b);

export interface Viewer {
  username: string;
  isAdmin: boolean;
  /** Without groups (tests, jobs), "everyone" rules apply. */
  groups?: readonly string[];
}

/** "Everyone" in a folder rule means the household: admins and family. App-only groups (charlie, jellyfin, navidrome) never get it. */
const inEveryone = (v: Viewer) => !v.groups || v.groups.some((g) => g === 'admins' || g === 'family');

export interface Rule {
  path: string;
  /** NFC, lower case: the drives are case-insensitive, so the rules must be too. */
  key: string;
  read: Set<string>;
  write: Set<string>;
  /** Policy names in policy.json that no Berlina user is linked to (kept when Berlina edits the folder). */
  otherNames: string[];
}

export const ruleKey = (rel: string) => rel.normalize('NFC').toLowerCase();

/** Each Berlina user's name in policy.json: the one set on the People page, or the username if policy.json has it. */
export function policyNames(): Map<string, string> {
  const { policy } = loadPolicy();
  const rows = db().prepare('SELECT username, elements_name FROM users').all() as Array<{ username: string; elements_name: string | null }>;
  const out = new Map<string, string>();
  for (const r of rows) {
    const name = r.elements_name ?? (policy?.users.has(r.username) ? r.username : null);
    if (name) out.set(r.username, name);
  }
  return out;
}

export function rulesFor(root: Root): Rule[] {
  const rules = new Map<string, Rule>();
  const get = (path: string) => {
    const key = ruleKey(path);
    let r = rules.get(key);
    if (!r) rules.set(key, (r = { path, key, read: new Set(), write: new Set(), otherNames: [] }));
    return r;
  };
  const rows = db().prepare('SELECT path, subject, access FROM folder_rules WHERE root = ?').all(root.id) as Array<{ path: string; subject: string; access: string }>;
  for (const row of rows) {
    if (root.usesPolicy && row.access === 'read') continue; // on Elements, reading comes from policy.json
    get(row.path)[row.access === 'write' ? 'write' : 'read'].add(row.subject);
  }
  if (root.usesPolicy) {
    const { policy } = loadPolicy();
    const byName = new Map<string, string>();
    for (const [username, name] of policyNames()) byName.set(name, username);
    for (const [path, names] of policy?.folders ?? []) {
      const r = get(path);
      r.path = path;
      for (const n of names) {
        const username = n === '*' ? '*' : byName.get(n);
        if (username) r.read.add(username);
        else r.otherNames.push(n);
      }
    }
  }
  return [...rules.values()].sort((a, b) => b.key.length - a.key.length);
}

function ruleAccess(viewer: Viewer, root: Root, rules: Rule[], rel: string): Access {
  const key = ruleKey(rel);
  const has = (s: Set<string>) => (s.has('*') && inEveryone(viewer)) || s.has(viewer.username);
  const rule = rules.find((r) => r.key === '' || key === r.key || key.startsWith(`${r.key}/`));
  if (rule && has(rule.write)) return root.writable ? 'write' : 'read';
  if (rule && has(rule.read)) return 'read';
  const below = key ? `${key}/` : '';
  if (rules.some((r) => r.key !== key && r.key.startsWith(below) && (has(r.read) || has(r.write)))) return 'list';
  return 'none';
}

/** What `viewer` may do with the item at `rel` (a lexical path; see `accessReal` for existing items). */
export function accessFor(viewer: Viewer, root: Root, rel: string, rules?: Rule[]): Access {
  if (isHidden(rel)) return 'none';
  if (viewer.isAdmin) return root.writable ? 'write' : 'read';
  return ruleAccess(viewer, root, rules ?? rulesFor(root), rel);
}

/** Resolves an existing item and checks that the person has at least `need` on both its path and its real path. */
export async function openItem(viewer: Viewer, root: Root, relValue: unknown, need: Access) {
  const rel = cleanRel(relValue);
  const rules = viewer.isAdmin ? [] : rulesFor(root);
  const asked = accessFor(viewer, root, rel, rules);
  if (asked === 'none') throw new FileError('That file or folder does not exist (any more).', 404);
  const { abs, realRel } = await resolveExisting(root, rel);
  const access = realRel === rel ? asked : lower(asked, accessFor(viewer, root, realRel, rules));
  if (access === 'none') throw new FileError('That file or folder does not exist (any more).', 404);
  if (!atLeast(access, need)) {
    throw new FileError(need === 'write' ? (root.writable ? 'You can look at this folder but not change it.' : `${root.name} is read-only in Berlina.`) : 'You can only see the names in this folder.', 403);
  }
  return { rel, abs, realRel, access, rules };
}

/** The drives a person can open at all, with free space. */
export function rootsFor(viewer: Viewer) {
  return allRoots()
    .filter((root) => existsSync(root.dir))
    .map((root) => {
      const access = accessFor(viewer, root, '');
      const space = freeSpace(root);
      return { id: root.id, name: root.name, writable: root.writable, access, connected: space !== null, size: space?.size ?? null, free: space?.free ?? null };
    })
    .filter((r) => r.access !== 'none');
}
