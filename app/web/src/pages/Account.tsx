import { useEffect, useState, type FormEvent } from 'react';
import { api, usedPasskey, type Me } from '../api';
import { ago } from '../format';

interface SessionInfo {
  id: string;
  current: boolean;
  ip: string;
  userAgent: string;
  createdAt: number;
  lastSeenAt: number;
}

/** "iPhone · Safari", "Mac · Chrome", … from a user agent; good enough to tell your devices apart. */
export function deviceName(ua: string): string {
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua)
      ? 'iPad'
      : /Android/.test(ua)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Unknown device';
  const app = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\/|FxiOS/.test(ua)
      ? 'Firefox'
      : /Chrome\/|CriOS/.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /Mobile\//.test(ua) // the iOS home-screen app has no "Safari/" in its user agent
            ? 'home-screen app'
            : '';
  return app ? `${device} · ${app}` : device;
}

/** How this login was made, in words. */
function loginMethod(amr: string[]): string {
  if (usedPasskey(amr)) return 'passkey (Face ID, fingerprint or security key)';
  if (amr.includes('otp')) return 'password and one-time code';
  return 'password';
}

function Sessions() {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () =>
    api<{ sessions: SessionInfo[] }>('/api/me/sessions')
      .then((r) => setSessions(r.sessions))
      .catch((e: Error) => setError(e.message));
  useEffect(() => {
    void load();
  }, []);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError('');
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const others = sessions?.filter((x) => !x.current).length ?? 0;
  return (
    <section className="card">
      <h2>Where you’re signed in</h2>
      <p className="muted">
        You stay signed in on each device until you log out, as long as you use Berlina at least once every 90 days. End a
        session here if you lost a device or used someone else’s.
      </p>
      {error && <p className="error">{error}</p>}
      {!sessions ? (
        <p className="muted">Loading…</p>
      ) : (
        <ul className="session-list">
          {sessions.map((x) => (
            <li key={x.id}>
              <div>
                <strong>{deviceName(x.userAgent)}</strong>
                {x.current && <span className="badge ok">This device</span>}
                <div className="muted small">
                  {x.current ? 'Now' : `Last used ${ago(x.lastSeenAt)}`} · signed in {ago(x.createdAt)} · {x.ip}
                </div>
              </div>
              {!x.current && (
                <button className="ghost" disabled={busy} onClick={() => void run(() => api(`/api/me/sessions/${x.id}`, { method: 'DELETE' }))}>
                  End
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {others > 0 && (
        <button className="ghost danger-text" disabled={busy} onClick={() => void run(() => api('/api/me/sessions/end-others', { method: 'POST' }))}>
          Log out everywhere else ({others})
        </button>
      )}
    </section>
  );
}

export interface MusicPassword {
  username: string;
  server: string;
  password: string;
}

/** The new music app password, shown once, with what to type where. Used here and on the People page. */
export function MusicPasswordShown({ result, forSomeoneElse }: { result: MusicPassword; forSomeoneElse?: boolean }) {
  const [copied, setCopied] = useState('');
  const copy = (what: string, text: string) =>
    navigator.clipboard.writeText(text).then(
      () => setCopied(what),
      () => setCopied(''),
    );
  return (
    <div className="music-password">
      <p>
        {forSomeoneElse ? 'Give these to them privately. ' : ''}This password is shown only now. Any older music app password
        stopped working.
      </p>
      <dl className="facts">
        <dt>Server</dt>
        <dd className="mono">{result.server}</dd>
        <dt>Username</dt>
        <dd className="mono">{result.username}</dd>
        <dt>Password</dt>
        <dd>
          <code className="secret">{result.password}</code>
          <button className="ghost small" onClick={() => void copy('password', result.password)}>
            {copied === 'password' ? 'Copied' : 'Copy'}
          </button>
        </dd>
      </dl>
    </div>
  );
}

function MusicApps() {
  const [info, setInfo] = useState<{ available: boolean; configured: boolean; server: string; username: string } | null>(null);
  const [result, setResult] = useState<MusicPassword | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ available: boolean; configured: boolean; server: string; username: string }>('/api/me/music')
      .then(setInfo)
      .catch(() => setInfo(null));
  }, []);
  if (!info?.available) return null;
  async function make() {
    if (!confirm('Make a new music app password? The old one stops working, so apps signed in with it must sign in again.')) return;
    setBusy(true);
    setError('');
    try {
      setResult(await api<MusicPassword>('/api/me/music-password', { method: 'POST' }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="card" id="music">
      <h2>Music apps</h2>
      <p className="muted">
        Apps like Cassette (iPhone) or Supersonic (computer) play your music from Navidrome. They can’t use this login, so
        they get a password of their own. In the app, add a <strong>Navidrome</strong> or <strong>Subsonic</strong> server
        with these details:
      </p>
      {result ? (
        <MusicPasswordShown result={result} />
      ) : (
        <dl className="facts">
          <dt>Server</dt>
          <dd className="mono">{info.server}</dd>
          <dt>Username</dt>
          <dd className="mono">{info.username}</dd>
          <dt>Password</dt>
          <dd className="muted">Make one below. If you already have one that works, keep using it.</dd>
        </dl>
      )}
      {error && <p className="error">{error}</p>}
      {!info.configured ? (
        <p className="muted">This isn’t set up on the server yet. Ask an admin.</p>
      ) : (
        !result && (
          <button disabled={busy} onClick={() => void make()}>
            {busy ? 'Making…' : 'Make a new music app password'}
          </button>
        )
      )}
    </section>
  );
}

function Passkeys({ me }: { me: Me }) {
  const has = usedPasskey(me.amr);
  return (
    <section className="card" id="passkey">
      <h2>Face ID and fingerprint</h2>
      {has ? (
        <p className="success">You signed in with a passkey. Next time, tap “Sign in with a passkey” again.</p>
      ) : (
        <p className="muted">
          A passkey lets you sign in with Face ID, your fingerprint or your computer’s password, with no password to type.
          It also counts as the second step admins need. Set it up once on each phone or computer:
        </p>
      )}
      <ol className="steps">
        <li>Open the login settings with the button below.</li>
        <li>
          Add a passkey: it’s under two-factor, and may be called <em>WebAuthn</em>.
        </li>
        <li>The login service emails you a code to make sure it’s you. Type it in. (Admins also see the code on the People page.)</li>
        <li>Your phone asks for Face ID or your fingerprint. That’s it.</li>
      </ol>
      <p className="muted">Next time, on the sign-in page, tap “Sign in with a passkey”.</p>
      <a className="button" href={me.accountUrl} target="_blank" rel="noopener noreferrer">
        Open login settings
      </a>
    </section>
  );
}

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
          <dd>{loginMethod(me.amr)}</dd>
        </dl>
      </section>

      <Passkeys me={me} />
      <MusicApps />
      <Sessions />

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
