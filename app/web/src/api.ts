export interface Me {
  username: string;
  displayName: string;
  email: string;
  groups: string[];
  isAdmin: boolean;
  amr: string[];
  csrf: string;
  accountUrl: string;
}

export interface HomeApp {
  id: string;
  name: string;
  url: string;
  description: string;
  sso: boolean;
  sameTab?: boolean;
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
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new ApiError(data.error ?? `Request failed (${res.status}).`, res.status);
  return data as T;
}

export async function logout(): Promise<void> {
  const { redirect } = await api<{ redirect: string }>('/auth/logout', { method: 'POST' });
  window.location.href = redirect;
}
