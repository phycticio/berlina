import { useEffect, useState } from 'react';
import { api, type AuditEvent } from '../api';

const PAGE = 100;
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });

function summary(d: Record<string, unknown> | null): string {
  if (!d) return '';
  return Object.entries(d)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

export function Activity() {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [more, setMore] = useState(true);
  const [error, setError] = useState('');

  function load(before?: number) {
    api<{ events: AuditEvent[] }>(`/api/audit?limit=${PAGE}${before ? `&before=${before}` : ''}`)
      .then((r) => {
        setEvents((prev) => (before ? [...prev, ...r.events] : r.events));
        setMore(r.events.length === PAGE);
      })
      .catch((e: Error) => setError(e.message));
  }
  useEffect(() => load(), []);

  return (
    <>
      <h1>Activity</h1>
      <p className="muted lead">Logins and every change made through Berlina, newest first.</p>
      {error && <p className="error">{error}</p>}
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>What</th>
              <th>Target</th>
              <th>Result</th>
              <th>Details</th>
              <th>IP</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <tr key={e.id}>
                <td className="nowrap">{when.format(new Date(e.at))}</td>
                <td>{e.actor ?? '—'}</td>
                <td className="mono">{e.action}</td>
                <td>{e.target ?? ''}</td>
                <td>{e.ok ? <span className="badge ok">OK</span> : <span className="badge bad">Failed</span>}</td>
                <td className="details">{summary(e.details)}</td>
                <td className="mono">{e.ip ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more && events.length > 0 && (
        <button className="ghost" onClick={() => load(events[events.length - 1]!.id)}>
          Show older
        </button>
      )}
    </>
  );
}
