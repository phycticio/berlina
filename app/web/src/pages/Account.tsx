import { useState, type FormEvent } from 'react';
import { api, type Me } from '../api';

export function Account({ me }: { me: Me }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next !== confirm) {
      setStatus({ ok: false, text: 'The new passwords do not match.' });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      await api('/api/me/password', { method: 'POST', body: { current, next } });
      setCurrent('');
      setNext('');
      setConfirm('');
      setStatus({ ok: true, text: 'Password changed. Other Berlina sessions were logged out.' });
    } catch (err) {
      setStatus({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Account</h1>
      <section className="card">
        <dl className="facts">
          <dt>Username</dt>
          <dd>{me.username}</dd>
          <dt>Email</dt>
          <dd>{me.email}</dd>
          <dt>Groups</dt>
          <dd>{me.groups.join(', ') || '—'}</dd>
          <dt>This login</dt>
          <dd>{me.amr.length ? me.amr.join(', ') : 'password'}</dd>
        </dl>
      </section>

      <section className="card">
        <h2>Two-factor and passkeys</h2>
        <p className="muted">
          One-time codes and passkeys are set up on the login service. Admins need one to log in to Berlina. The login
          service asks for a confirmation code first. No email is sent, so ask an admin for it: they see it on the People page.
        </p>
        <a className="button" href={me.accountUrl} target="_blank" rel="noopener noreferrer">
          Open login settings
        </a>
      </section>

      <section className="card">
        <h2>Change password</h2>
        <p className="muted">This is the password for every app that logs in through Berlina.</p>
        <form className="form" onSubmit={submit}>
          <label>
            Current password
            <input type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} />
          </label>
          <label>
            New password <span className="muted">(at least 12 characters)</span>
            <input type="password" autoComplete="new-password" required minLength={12} value={next} onChange={(e) => setNext(e.target.value)} />
          </label>
          <label>
            New password again
            <input type="password" autoComplete="new-password" required minLength={12} value={confirm} onChange={(e) => setConfirm(e.target.value)} />
          </label>
          {status && <p className={status.ok ? 'success' : 'error'}>{status.text}</p>}
          <button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Change password'}
          </button>
        </form>
      </section>
    </>
  );
}
