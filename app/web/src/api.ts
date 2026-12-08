export interface Me {
  username: string;
  displayName: string;
  email: string;
  groups: string[];
  isAdmin: boolean;
  amr: string[];
  /** When this person last signed in at the login service (ms). Admins confirm again after stepUpMs. */
  authAt: number;
  stepUpMs: number;
  csrf: string;
  accountUrl: string;
}

/** Did this login use a passkey (Face ID, fingerprint, security key)? Authelia's amr says so. */
export const usedPasskey = (amr: string[]) => amr.some((m) => m === 'hwk' || m === 'swk' || m === 'pop');

/** Sends the person to the login service to prove it's them again, then back to this page. */
export function confirmIdentity(): void {
  window.location.href = `/auth/login?reauth=1&next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
}

export interface HomeApp {
  id: string;
  name: string;
  url: string;
  description: string;
  sso: boolean;
  sameTab?: boolean;
}

export interface Bookmark {
  id: string;
  title: string;
  url: string;
  description: string;
  owner: string;
  ownerName: string;
  shared: boolean;
  /** Null when the site had no icon Berlina could read: the card shows a letter. */
  iconVersion: number | null;
  canEdit: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface User {
  username: string;
  displayName: string;
  email: string;
  groups: string[];
  disabled: boolean;
  elementsName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AuditEvent {
  id: number;
  at: string;
  actor: string | null;
  ip: string | null;
  action: string;
  target: string | null;
  ok: boolean;
  details: Record<string, unknown> | null;
}

export interface LoginServiceMessage {
  writtenAt: string;
  ageSeconds: number;
  recipientName: string;
  recipientEmail: string;
  subject: string;
  code: string | null;
  probablyExpired: boolean;
}

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

let csrf = '';
export function setCsrf(token: string): void {
  csrf = token;
}
export const getCsrf = () => csrf;

export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers['x-berlina-csrf'] = csrf;
  const res = await fetch(path, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    credentials: 'same-origin',
    signal: options.signal,
  });
  if (res.status === 401) {
    window.location.href = `/auth/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    throw new ApiError('Not logged in.', 401);
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string; reauth?: boolean };
  if (res.status === 403 && data.reauth) {
    // A risky admin action after 12 hours: confirm with Face ID, a passkey or a code, then come back.
    confirmIdentity();
    throw new ApiError(data.error ?? 'Confirm it’s you first.', 403);
  }
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status}).`, res.status);
  return data as T;
}

export async function logout(): Promise<void> {
  const { redirect } = await api<{ redirect: string }>('/auth/logout', { method: 'POST' });
  window.location.href = redirect;
}
