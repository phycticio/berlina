// Music app passwords (added 2026-12-04). Navidrome's web UI is behind Berlina's login, but Subsonic apps
// (Cassette, Supersonic, …) send a username and password with every request and can't do that login. So each
// person can make a password just for those apps here; Berlina sets it in Navidrome through Navidrome's own
// API, signed in as the Navidrome admin account "berlina" (scripts/navidrome-app-passwords.sh).
// The password is shown once to the person and never stored or logged by Berlina.
import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Group } from './users.ts';

/**
 * Who may use Navidrome: the same groups Authelia lets into its web UI (`music.groups` in berlina.yaml,
 * BERLINA_MUSIC_GROUPS, comma-separated). Nobody when it isn't set.
 */
export const musicGroups = (): Group[] => (process.env.BERLINA_MUSIC_GROUPS ?? '').split(',').map((g) => g.trim()).filter(Boolean);
export const canUseMusic = (groups: readonly string[]) => {
  const allowed = musicGroups();
  return groups.some((g) => allowed.includes(g));
};

export class MusicError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

const settings = () => ({
  url: (process.env.BERLINA_NAVIDROME_URL ?? '').replace(/\/+$/, ''),
  publicUrl: process.env.BERLINA_NAVIDROME_PUBLIC_URL ?? '',
  user: process.env.BERLINA_NAVIDROME_ADMIN_USER ?? 'berlina',
  passwordFile: process.env.BERLINA_NAVIDROME_ADMIN_PASSWORD_FILE ?? '',
});

function adminPassword(): string | null {
  const { passwordFile } = settings();
  if (!passwordFile) return null;
  try {
    return readFileSync(passwordFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** Whether Berlina can set music app passwords at all (Navidrome is configured and the admin password is there). */
export function musicConfigured(): boolean {
  return Boolean(settings().url && adminPassword());
}

export function musicServer(): string {
  return settings().publicUrl;
}

/**
 * A password that is easy to type on a phone: five groups of four lower-case letters and digits, without the
 * ones that look alike (0/o, 1/l/i). About 100 bits.
 */
export function newMusicPassword(): string {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const group = () => Array.from({ length: 4 }, () => chars[randomInt(chars.length)]).join('');
  return Array.from({ length: 5 }, group).join('-');
}

let token: string | null = null;

async function call(method: string, path: string, body?: unknown, retry = true): Promise<unknown> {
  const { url } = settings();
  if (!token) token = await login();
  let res: Response;
  try {
    res = await fetch(`${url}${path}`, {
      method,
      headers: { 'x-nd-authorization': `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new MusicError('Navidrome is not answering right now. Try again in a few minutes.');
  }
  if (res.status === 401 && retry) {
    token = null; // Navidrome's tokens expire; sign in again once
    return call(method, path, body, false);
  }
  if (!res.ok) throw new MusicError(`Navidrome refused the change (HTTP ${res.status}).`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function login(): Promise<string> {
  const { url, user } = settings();
  const password = adminPassword();
  if (!url || !password) throw new MusicError('Music app passwords are not set up on this server yet.', 503);
  let res: Response;
  try {
    res = await fetch(`${url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: user, password }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new MusicError('Navidrome is not answering right now. Try again in a few minutes.');
  }
  const data = (await res.json().catch(() => ({}))) as { token?: string; isAdmin?: boolean };
  if (!res.ok || !data.token || !data.isAdmin) throw new MusicError('Berlina could not sign in to Navidrome to change the password.', 503);
  return data.token;
}

interface NavidromeUser {
  id: string;
  userName: string;
  name: string;
  email: string;
  isAdmin: boolean;
  [key: string]: unknown;
}

async function findUser(username: string): Promise<NavidromeUser | undefined> {
  const users = (await call('GET', '/api/user?_start=0&_end=1000')) as NavidromeUser[];
  return users.find((u) => u.userName.toLowerCase() === username.toLowerCase());
}

/**
 * Sets a new random password for the person's Navidrome account (creating the account if Navidrome doesn't
 * have one yet) and returns it. Navidrome's account name is the Berlina username.
 */
export async function setMusicPassword(person: { username: string; displayName: string; email: string }): Promise<string> {
  const password = newMusicPassword();
  const user = await findUser(person.username);
  if (user) {
    // Navidrome's update takes the whole account; send it back as it is, plus the new password.
    await call('PUT', `/api/user/${encodeURIComponent(user.id)}`, { ...user, password });
  } else {
    await call('POST', '/api/user', { userName: person.username, name: person.displayName, email: person.email, isAdmin: false, password });
  }
  return password;
}

/** Replaces the person's Navidrome password with one nobody knows, so their phone apps stop working. */
export async function lockMusicPassword(username: string): Promise<boolean> {
  if (!musicConfigured()) return false;
  const user = await findUser(username);
  if (!user) return false;
  await call('PUT', `/api/user/${encodeURIComponent(user.id)}`, { ...user, password: newMusicPassword() + newMusicPassword() });
  return true;
}

/** For tests: forget the Navidrome session. */
export function resetMusicSession(): void {
  token = null;
}
