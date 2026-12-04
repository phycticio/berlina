import { createHash, randomBytes } from 'node:crypto';
import { config } from './config.ts';
import { db } from './db.ts';
import type { Group } from './users.ts';

export const SESSION_COOKIE = '__Host-berlina';

export interface SessionUser {
  sessionId: string;
  username: string;
  displayName: string;
  email: string;
  groups: Group[];
  csrf: string;
  amr: string[];
  /** When the person last proved who they are at the login service (OIDC auth_time), in ms. */
  authAt: number;
  isAdmin: boolean;
}

export interface SessionInfo {
  /** The first 16 characters of the stored hash: enough to name a session, useless as a cookie. */
  id: string;
  current: boolean;
  ip: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
  authAt: number;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Creates a session and returns the cookie value. Only its hash is stored. `authAt` is when the person
 * signed in at the login service, which can be long before this session when the login service
 * remembered them.
 */
export function createSession(username: string, amr: string[], ip: string, userAgent: string, authAt = Date.now()): string {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db()
    .prepare(
      'INSERT INTO sessions (id, username, csrf, amr, ip, user_agent, created_at, last_seen_at, expires_at, auth_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(sha256(token), username, randomBytes(24).toString('base64url'), JSON.stringify(amr), ip, userAgent.slice(0, 300), now, now, now + config.session.absoluteMs, Math.min(authAt, now));
  return token;
}

export function loadSession(token: string | undefined): SessionUser | undefined {
  if (!token || token.length > 100) return undefined;
  const id = sha256(token);
  const now = Date.now();
  const row = db()
    .prepare(
      `SELECT s.id, s.csrf, s.amr, s.last_seen_at, s.auth_at, s.created_at, u.username, u.display_name, u.email, u.groups_json
         FROM sessions s JOIN users u ON u.username = s.username
        WHERE s.id = ? AND s.expires_at > ? AND s.last_seen_at > ? AND u.disabled = 0`,
    )
    .get(id, now, now - config.session.idleMs) as
    | { id: string; csrf: string; amr: string; last_seen_at: number; auth_at: number | null; created_at: number; username: string; display_name: string; email: string; groups_json: string }
    | undefined;
  if (!row) return undefined;
  if (now - row.last_seen_at > 60_000) db().prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, id);
  const groups = JSON.parse(row.groups_json) as Group[];
  return {
    sessionId: row.id,
    username: row.username,
    displayName: row.display_name,
    email: row.email,
    groups,
    csrf: row.csrf,
    amr: JSON.parse(row.amr) as string[],
    authAt: row.auth_at ?? row.created_at,
    isAdmin: groups.includes('admins'),
  };
}

export function deleteSession(sessionId: string): void {
  db().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

/** The person's own open sessions, newest use first. */
export function listSessions(username: string, currentId: string): SessionInfo[] {
  const now = Date.now();
  const rows = db()
    .prepare(
      `SELECT id, ip, user_agent, created_at, last_seen_at, auth_at FROM sessions
        WHERE username = ? AND expires_at > ? AND last_seen_at > ? ORDER BY last_seen_at DESC`,
    )
    .all(username, now, now - config.session.idleMs) as {
    id: string;
    ip: string;
    user_agent: string;
    created_at: number;
    last_seen_at: number;
    auth_at: number | null;
  }[];
  return rows.map((r) => ({
    id: r.id.slice(0, 16),
    current: r.id === currentId,
    ip: r.ip,
    userAgent: r.user_agent,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    authAt: r.auth_at ?? r.created_at,
  }));
}

/** Ends one of the person's sessions by its short id. Returns false when there is no such session. */
export function endOwnSession(username: string, shortId: string): boolean {
  if (!/^[0-9a-f]{16}$/.test(shortId)) return false;
  return db().prepare("DELETE FROM sessions WHERE username = ? AND substr(id, 1, 16) = ?").run(username, shortId).changes > 0;
}

/** Ends every session of the person except the given one. Returns how many ended. */
export function endOtherSessions(username: string, keepId: string): number {
  return Number(db().prepare('DELETE FROM sessions WHERE username = ? AND id <> ?').run(username, keepId).changes);
}

export function cleanupExpired(): void {
  const now = Date.now();
  db().prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at <= ?').run(now, now - config.session.idleMs);
  db().prepare('DELETE FROM login_states WHERE expires_at <= ?').run(now);
}
