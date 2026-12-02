// Container history: Docker keeps only its last ~256 events in memory, so Berlina listens to the event stream and
// keeps the lifecycle events (start, die, OOM, health changes…) for 90 days in metrics.sqlite.
// Only a few attributes are stored: labels can hold secrets, and exec events carry command lines, so neither is kept.
import type { DatabaseSync } from 'node:sqlite';
import { dockerStream } from './docker.ts';

export const ACTIONS = ['create', 'start', 'restart', 'die', 'kill', 'oom', 'stop', 'pause', 'unpause', 'destroy', 'health_status'] as const;
const KEEP_SECONDS = 90 * 86400;

export interface ContainerEvent {
  t: number; // unix seconds
  name: string;
  project: string | null;
  service: string | null;
  image: string | null;
  action: string; // one of ACTIONS
  exitCode: number | null; // die
  signal: string | null; // kill
  health: string | null; // health_status: healthy | unhealthy | starting
}

export function initEventsTable(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS events (
      time_nano INTEGER NOT NULL,
      t         INTEGER NOT NULL,
      name      TEXT NOT NULL,
      project   TEXT,
      service   TEXT,
      image     TEXT,
      action    TEXT NOT NULL,
      exit_code INTEGER,
      signal    TEXT,
      health    TEXT,
      PRIMARY KEY (time_nano, name, action)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS events_name_t ON events(name, t);
    CREATE INDEX IF NOT EXISTS events_t ON events(t);`);
}

interface RawEvent {
  Type: string;
  Action: string;
  Actor: { ID: string; Attributes?: Record<string, string> };
  time: number;
  timeNano: number;
}

/** Picks the stored fields out of a Docker event, or null for events Berlina doesn't keep. */
export function fromRaw(e: RawEvent): (ContainerEvent & { timeNano: number }) | null {
  if (e.Type !== 'container') return null;
  const [base, rest] = e.Action.split(/:\s*/, 2) as [string, string | undefined];
  if (!(ACTIONS as readonly string[]).includes(base)) return null; // exec_create/exec_start carry command lines
  const a = e.Actor.Attributes ?? {};
  if (!a.name) return null;
  const exit = a.exitCode !== undefined ? Number(a.exitCode) : NaN;
  return {
    timeNano: e.timeNano,
    t: e.time,
    name: a.name,
    project: a['com.docker.compose.project'] ?? null,
    service: a['com.docker.compose.service'] ?? null,
    image: a.image ?? null,
    action: base,
    exitCode: base === 'die' && Number.isFinite(exit) ? exit : null,
    signal: base === 'kill' ? (a.signal ?? null) : null,
    health: base === 'health_status' ? (rest ?? a.health_status ?? null) : null,
  };
}

export function storeEvent(db: DatabaseSync, e: ContainerEvent & { timeNano: number }): void {
  db.prepare(
    `INSERT OR IGNORE INTO events (time_nano, t, name, project, service, image, action, exit_code, signal, health)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(e.timeNano, e.t, e.name, e.project, e.service, e.image, e.action, e.exitCode, e.signal, e.health);
}

export function pruneEvents(db: DatabaseSync, nowSec: number): void {
  db.prepare('DELETE FROM events WHERE t < ?').run(nowSec - KEEP_SECONDS);
}

export function queryEvents(db: DatabaseSync, opts: { name?: string; since?: number; until?: number; limit?: number; actions?: string[] }): ContainerEvent[] {
  const where = ['t >= ?', 't <= ?'];
  const args: Array<string | number> = [opts.since ?? 0, opts.until ?? 2 ** 31];
  if (opts.name) {
    where.push('name = ?');
    args.push(opts.name);
  }
  if (opts.actions?.length) {
    where.push(`action IN (${opts.actions.map(() => '?').join(',')})`);
    args.push(...opts.actions);
  }
  const rows = db
    .prepare(
      `SELECT t, name, project, service, image, action, exit_code AS exitCode, signal, health FROM events
       WHERE ${where.join(' AND ')} ORDER BY time_nano DESC LIMIT ?`,
    )
    .all(...args, Math.min(opts.limit ?? 500, 5000));
  return rows as unknown as ContainerEvent[];
}

/** Restarts, deaths and OOM kills per container since a time: the "restarted in the last 24 h" flags. */
export interface EventCounts {
  starts: number;
  dies: number;
  crashes: number; // stopped with an error: exit code other than 0 and 143 (SIGTERM, a normal stop)
  ooms: number;
  unhealthy: number;
}

export function eventCounts(db: DatabaseSync, since: number): Record<string, EventCounts> {
  const out: Record<string, EventCounts> = {};
  const rows = db
    .prepare(
      `SELECT name,
              sum(action = 'start') AS starts, sum(action = 'die') AS dies, sum(action = 'oom') AS ooms,
              sum(action = 'die' AND exit_code NOT IN (0, 143)) AS crashes,
              sum(action = 'health_status' AND health = 'unhealthy') AS unhealthy
       FROM events WHERE t >= ? GROUP BY name`,
    )
    .all(since) as unknown as Array<EventCounts & { name: string }>;
  for (const r of rows) out[r.name] = { starts: r.starts, dies: r.dies, crashes: r.crashes, ooms: r.ooms, unhealthy: r.unhealthy };
  return out;
}

/**
 * Follows Docker's event stream forever, reconnecting with a back-off. After a reconnect it asks again from the
 * last stored event, so nothing in between is lost (duplicates are ignored by the primary key).
 */
export function followEvents(db: DatabaseSync, log?: { warn: (obj: object, msg: string) => void }): () => void {
  initEventsTable(db);
  const abort = new AbortController();
  let delay = 1000;
  const filters = JSON.stringify({ type: ['container'], event: [...ACTIONS] });
  const loop = async () => {
    while (!abort.signal.aborted) {
      const last = (db.prepare('SELECT max(t) AS t FROM events').get() as { t: number | null }).t;
      const since = last ?? Math.floor(Date.now() / 1000) - 86400;
      try {
        const body = await dockerStream(`/events?since=${since}&filters=${encodeURIComponent(filters)}`, abort.signal);
        delay = 1000;
        let buf = '';
        const decoder = new TextDecoder();
        for await (const chunk of body) {
          buf += decoder.decode(chunk, { stream: true });
          let nl: number;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const e = fromRaw(JSON.parse(line) as RawEvent);
              if (e) storeEvent(db, e);
            } catch (err) {
              log?.warn({ err }, 'bad Docker event');
            }
          }
        }
      } catch (err) {
        if (abort.signal.aborted) return;
        // fetch ends a response that sends nothing for 5 minutes ("terminated"); with no events that's normal.
        if ((err as Error).message !== 'terminated') log?.warn({ err: (err as Error).message }, 'Docker event stream failed; reconnecting');
      }
      await new Promise((r) => setTimeout(r, delay).unref());
      delay = Math.min(delay * 2, 60_000);
    }
  };
  void loop();
  return () => abort.abort();
}
