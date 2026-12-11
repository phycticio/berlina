import { renameSync, statSync, writeFileSync } from 'node:fs';
import { stringify } from 'yaml';
import { config } from './config.ts';
import { db } from './db.ts';
import { hashPassword, passwordProblem } from './passwords.ts';

/**
 * Every install has two groups: admins (everything, with 2FA) and family (the apps and folders they are given).
 * The others come from `groups` in berlina.yaml (BERLINA_GROUPS, a comma-separated list), usually one per app
 * (app-only groups: no drives, nothing else; combine them). Authelia's rules in berlina.yaml decide what each
 * group opens.
 */
export const CORE_GROUPS = ['admins', 'family'] as const;
export type Group = string;

const GROUP_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/** The groups people can be put in: the core ones, then berlina.yaml's, in that order. Read on each call. */
export function knownGroups(): Group[] {
  const extra = (process.env.BERLINA_GROUPS ?? '').split(',').map((g) => g.trim()).filter((g) => GROUP_NAME.test(g));
  return [...new Set<Group>([...CORE_GROUPS, ...extra])];
}

export interface User {
  username: string;
  displayName: string;
  email: string;
  groups: Group[];
  disabled: boolean;
  /** The person's name in Charlie's Elements policy.json, when it differs from the username. */
  elementsName: string | null;
  createdAt: string;
  updatedAt: string;
}

interface UserRow {
  username: string;
  display_name: string;
  email: string;
  groups_json: string;
  password_hash: string;
  disabled: number;
  elements_name: string | null;
  created_at: string;
  updated_at: string;
}

export class UserError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

const USERNAME = /^[a-z][a-z0-9._-]{1,31}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ELEMENTS_NAME = /^[a-z][a-z0-9_-]{0,31}$/; // the same rule as Charlie's policy.json

function toUser(r: UserRow): User {
  return {
    username: r.username,
    displayName: r.display_name,
    email: r.email,
    groups: JSON.parse(r.groups_json) as Group[],
    disabled: r.disabled === 1,
    elementsName: r.elements_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function cleanGroups(groups: unknown): Group[] {
  if (!Array.isArray(groups)) throw new UserError('Groups must be a list.');
  const out = [...new Set(groups)];
  const known = knownGroups();
  for (const g of out) if (!known.includes(g as Group)) throw new UserError(`Unknown group "${String(g)}".`);
  return out as Group[];
}

function cleanText(value: unknown, what: string, max: number): string {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw new UserError(`${what} is required.`);
  if (s.length > max) throw new UserError(`${what} is too long.`);
  return s;
}

function cleanEmail(value: unknown): string {
  const s = cleanText(value, 'Email', 254).toLowerCase();
  if (!EMAIL.test(s)) throw new UserError('That email address does not look right.');
  return s;
}

export function listUsers(): User[] {
  return (db().prepare('SELECT * FROM users ORDER BY username').all() as unknown as UserRow[]).map(toUser);
}

export function getUser(username: string): User | undefined {
  const row = db().prepare('SELECT * FROM users WHERE username = ?').get(username) as unknown as UserRow | undefined;
  return row ? toUser(row) : undefined;
}

export function getPasswordHash(username: string): string | undefined {
  const row = db().prepare('SELECT password_hash FROM users WHERE username = ?').get(username) as { password_hash: string } | undefined;
  return row?.password_hash;
}

function enabledAdminCount(): number {
  return listUsers().filter((u) => !u.disabled && u.groups.includes('admins')).length;
}

export async function createUser(input: {
  username: unknown;
  displayName: unknown;
  email: unknown;
  groups: unknown;
  password: unknown;
}): Promise<User> {
  const username = typeof input.username === 'string' ? input.username.trim().toLowerCase() : '';
  if (!USERNAME.test(username)) {
    throw new UserError('Usernames are 2-32 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter.');
  }
  if (getUser(username)) throw new UserError(`The username "${username}" is taken.`, 409);
  const displayName = cleanText(input.displayName, 'Name', 80);
  const email = cleanEmail(input.email);
  const groups = cleanGroups(input.groups);
  const password = typeof input.password === 'string' ? input.password : '';
  const problem = passwordProblem(password, username);
  if (problem) throw new UserError(problem);

  const now = new Date().toISOString();
  db()
    .prepare('INSERT INTO users (username, display_name, email, groups_json, password_hash, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
    .run(username, displayName, email, JSON.stringify(groups), await hashPassword(password), now, now);
  syncAutheliaUsers();
  return getUser(username)!;
}

export function updateUser(
  username: string,
  changes: { displayName?: unknown; email?: unknown; groups?: unknown; disabled?: unknown; elementsName?: unknown },
): User {
  const user = getUser(username);
  if (!user) throw new UserError('No such user.', 404);
  const next = { ...user };
  if (changes.displayName !== undefined) next.displayName = cleanText(changes.displayName, 'Name', 80);
  if (changes.email !== undefined) next.email = cleanEmail(changes.email);
  if (changes.groups !== undefined) next.groups = cleanGroups(changes.groups);
  if (changes.disabled !== undefined) {
    if (typeof changes.disabled !== 'boolean') throw new UserError('"disabled" must be true or false.');
    next.disabled = changes.disabled;
  }
  if (changes.elementsName !== undefined) {
    const name = typeof changes.elementsName === 'string' ? changes.elementsName.trim() : '';
    if (changes.elementsName !== null && name && !ELEMENTS_NAME.test(name)) {
      throw new UserError('The Charlie name is lowercase letters, digits, dash or underscore, starting with a letter.');
    }
    next.elementsName = name || null;
  }
  const wasActiveAdmin = !user.disabled && user.groups.includes('admins');
  const isActiveAdmin = !next.disabled && next.groups.includes('admins');
  if (wasActiveAdmin && !isActiveAdmin && enabledAdminCount() <= 1) {
    throw new UserError('This is the last active admin. Make someone else an admin first.', 409);
  }
  db()
    .prepare('UPDATE users SET display_name = ?, email = ?, groups_json = ?, disabled = ?, elements_name = ?, updated_at = ? WHERE username = ?')
    .run(next.displayName, next.email, JSON.stringify(next.groups), next.disabled ? 1 : 0, next.elementsName, new Date().toISOString(), username);
  if (next.disabled) revokeSessions(username);
  syncAutheliaUsers();
  return getUser(username)!;
}

export async function setPassword(username: string, password: unknown, keepSessionId?: string): Promise<void> {
  if (!getUser(username)) throw new UserError('No such user.', 404);
  const pw = typeof password === 'string' ? password : '';
  const problem = passwordProblem(pw, username);
  if (problem) throw new UserError(problem);
  db()
    .prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE username = ?')
    .run(await hashPassword(pw), new Date().toISOString(), username);
  revokeSessions(username, keepSessionId);
  syncAutheliaUsers();
}

/** Deletes a user for good (their sessions go with them). Disabling is usually the better choice. */
export function deleteUser(username: string): void {
  const user = getUser(username);
  if (!user) throw new UserError('No such user.', 404);
  if (!user.disabled && user.groups.includes('admins') && enabledAdminCount() <= 1) {
    throw new UserError('This is the last active admin. Make someone else an admin first.', 409);
  }
  db().prepare('DELETE FROM users WHERE username = ?').run(username);
  syncAutheliaUsers();
}

export function revokeSessions(username: string, keepSessionId?: string): void {
  db().prepare('DELETE FROM sessions WHERE username = ? AND id != ?').run(username, keepSessionId ?? '');
}

// Authelia skips a change to the users file that comes within half a second of its last reload, and doesn't look
// again (4.39: FileUserProvider.Reload's cooldown). A change that follows another that closely is written again
// once the cooldown is over, so the last one always counts.
const AUTHELIA_RELOAD_COOLDOWN_MS = 600;
const rewrites = new Map<string, NodeJS.Timeout>(); // by file

/**
 * Writes Authelia's users file from the database. Authelia watches the file and reloads it.
 * The file is replaced atomically, so Authelia never reads a half-written file.
 */
export function syncAutheliaUsers(path = config.autheliaUsersFile): void {
  let changedMsAgo = Infinity; // from the file, not this process: the command line writes it too
  try {
    changedMsAgo = Date.now() - statSync(path).mtimeMs;
  } catch {
    // no file yet
  }
  writeAutheliaUsers(path);
  if (changedMsAgo < AUTHELIA_RELOAD_COOLDOWN_MS && !rewrites.has(path)) {
    const timer = setTimeout(() => {
      rewrites.delete(path);
      try {
        writeAutheliaUsers(path);
      } catch (err) {
        console.error(`Could not write Authelia's users file again: ${(err as Error).message}`);
      }
    }, AUTHELIA_RELOAD_COOLDOWN_MS);
    rewrites.set(path, timer);
  }
}

function writeAutheliaUsers(path: string): void {
  const rows = db().prepare('SELECT * FROM users ORDER BY username').all() as unknown as UserRow[];
  const users: Record<string, unknown> = {};
  for (const r of rows) {
    users[r.username] = {
      disabled: r.disabled === 1,
      displayname: r.display_name,
      password: r.password_hash,
      email: r.email,
      groups: JSON.parse(r.groups_json),
    };
  }
  const body =
    '# Written by Berlina from its database. Changes made here are overwritten.\n' +
    stringify({ users }, { lineWidth: 0 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, body, { mode: 0o640 });
  renameSync(tmp, path);
}
