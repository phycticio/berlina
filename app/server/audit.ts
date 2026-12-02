import { db } from './db.ts';

export interface AuditEvent {
  actor?: string | null;
  ip?: string | null;
  action: string;
  target?: string | null;
  ok?: boolean;
  details?: Record<string, unknown>;
}

export interface AuditRow {
  id: number;
  at: string;
  actor: string | null;
  ip: string | null;
  action: string;
  target: string | null;
  ok: boolean;
  details: Record<string, unknown> | null;
}

export function audit(e: AuditEvent): void {
  db()
    .prepare('INSERT INTO audit (at, actor, ip, action, target, ok, details) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(
      new Date().toISOString(),
      e.actor ?? null,
      e.ip ?? null,
      e.action,
      e.target ?? null,
      e.ok === false ? 0 : 1,
      e.details ? JSON.stringify(e.details) : null,
    );
}

export function listAudit(limit: number, beforeId?: number): AuditRow[] {
  const rows = db()
    .prepare('SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?')
    .all(beforeId ?? Number.MAX_SAFE_INTEGER, limit) as unknown as Array<Omit<AuditRow, 'ok' | 'details'> & { ok: number; details: string | null }>;
  return rows.map((r) => ({ ...r, ok: r.ok === 1, details: r.details ? JSON.parse(r.details) : null }));
}
