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
  isAdmin: boolean;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Creates a session and returns the cookie value. Only its hash is stored. */
export function createSession(username: string, amr: string[], ip: string, userAgent: string): string {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  db()
    .prepare('INSERT INTO sessions (id, username, csrf, amr, ip, user_agent, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(sha256(token), username, randomBytes(24).toString('base64url'), JSON.stringify(amr), ip, userAgent.slice(0, 300), now, now, now + config.session.absoluteMs);
  return token;
}

export function loadSession(token: string | undefined): SessionUser | undefined {
  if (!token || token.length > 100) return undefined;
  const id = sha256(token);
  const now = Date.now();
  const row = db()
    .prepare(
      `SELECT s.id, s.csrf, s.amr, s.last_seen_at, u.username, u.display_name, u.email, u.groups_json
         FROM sessions s JOIN users u ON u.username = s.username
        WHERE s.id = ? AND s.expires_at > ? AND s.last_seen_at > ? AND u.disabled = 0`,
    )
    .get(id, now, now - config.session.idleMs) as
    | { id: string; csrf: string; amr: string; last_seen_at: number; username: string; display_name: string; email: string; groups_json: string }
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
    isAdmin: groups.includes('admins'),
  };
}

export function deleteSession(sessionId: string): void {
  db().prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
}

export function cleanupExpired(): void {
  const now = Date.now();
  db().prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_seen_at <= ?').run(now, now - config.session.idleMs);
  db().prepare('DELETE FROM login_states WHERE expires_at <= ?').run(now);
}
