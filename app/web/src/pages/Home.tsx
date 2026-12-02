import { useEffect, useState } from 'react';
import { api, type HomeApp, type Me } from '../api';

export function Home({ me }: { me: Me }) {
  const [apps, setApps] = useState<HomeApp[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ apps: HomeApp[] }>('/api/apps')
      .then((r) => setApps(r.apps))
      .catch((e: Error) => setError(e.message));
  }, []);

  return (
    <>
      <h1>Hi, {me.displayName.split(' ')[0]}</h1>
      <p className="muted lead">Your home apps. The ones marked “own login” move to Berlina's single sign-on one by one.</p>
      {error && <p className="error">{error}</p>}
      {!apps && !error && <p className="muted">Loading…</p>}
      <ul className="app-grid">
        {apps?.map((a) => (
          <li key={a.id}>
            <a className="app-card" href={a.url} {...(a.sameTab ? {} : { target: '_blank', rel: 'noopener noreferrer' })}>
              <span className="app-mark" aria-hidden="true">
                {a.name.charAt(0)}
              </span>
              <span className="app-body">
                <span className="app-name">{a.name}</span>
                <span className="app-desc">{a.description}</span>
                <span className="app-meta">
                  <span className="host">{new URL(a.url).host}</span>
                  <span className={a.sso ? 'badge ok' : 'badge'}>{a.sso ? 'SSO' : 'Own login'}</span>
                </span>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </>
  );
}
