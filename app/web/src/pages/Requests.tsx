import { useEffect, useState } from 'react';
import { api } from '../api';

// Install requests from Charlie's Market assistant (app/server/market.ts): a copy of each, emailed or not.
interface Lead {
  id: string;
  at: number;
  email: string;
  name: string;
  apps: string[];
  note: string;
  phone: string | null;
  sentTo: string | null;
  sent: 'sent' | 'failed' | 'not-set-up';
}

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function Requests() {
  const [data, setData] = useState<{ configured: boolean; leads: Lead[] } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    api<{ configured: boolean; leads: Lead[] }>('/api/leads')
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <>
      <h1>Requests</h1>
      <p className="muted lead">
        What people asked to have installed through Charlie’s Market assistant, newest first. Each one is emailed to the consultant when{' '}
        <span className="mono">modules.charlie.market.leads_to</span> is set.
      </p>
      {error && <p className="error">{error}</p>}
      {data && !data.configured && <p className="muted">Charlie’s Market assistant isn’t set up on this server.</p>}
      {data && data.configured && data.leads.length === 0 && <p className="muted">No requests yet.</p>}
      {data && data.leads.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Who</th>
                <th>Apps</th>
                <th>Note</th>
                <th>Email</th>
              </tr>
            </thead>
            <tbody>
              {data.leads.map((l) => (
                <tr key={l.id}>
                  <td className="nowrap">{when.format(new Date(l.at))}</td>
                  <td>
                    {l.name || l.email}
                    <div className="muted">
                      {l.email}
                      {l.phone ? ` · ${l.phone}` : ''}
                    </div>
                  </td>
                  <td>{l.apps.join(', ')}</td>
                  <td className="details">{l.note}</td>
                  <td>
                    {l.sent === 'sent' && <span className="badge ok">Sent to {l.sentTo}</span>}
                    {l.sent === 'failed' && <span className="badge bad">Not sent</span>}
                    {l.sent === 'not-set-up' && <span className="muted">Not emailed</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
