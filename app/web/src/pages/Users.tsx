import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, type LoginServiceMessage, type Me, type User } from '../api';
import { Dialog } from '../components';
import { MusicPasswordShown, type MusicPassword } from './Account';


type Editing = { mode: 'new' } | { mode: 'edit'; user: User } | { mode: 'password'; user: User } | null;

export function Users({ me }: { me: Me }) {
  const [users, setUsers] = useState<User[] | null>(null);
  const [groups, setGroups] = useState<string[]>([]);
  const [musicGroups, setMusicGroups] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Editing>(null);
  const [music, setMusic] = useState<{ name: string; result: MusicPassword } | null>(null);

  const load = useCallback(() => {
    api<{ users: User[]; groups: string[]; musicGroups?: string[] }>('/api/users')
      .then((r) => {
        setUsers(r.users);
        setGroups(r.groups);
        setMusicGroups(r.musicGroups ?? []);
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  async function newMusicPassword(u: User) {
    if (!confirm(`Make a new music app password for ${u.displayName}? Their old one stops working in Cassette, Supersonic and other music apps.`)) return;
    try {
      const result = await api<MusicPassword>(`/api/users/${encodeURIComponent(u.username)}/music-password`, { method: 'POST' });
      setMusic({ name: u.displayName, result });
    } catch (e) {
      alert(`Music password failed: ${(e as Error).message}`);
    }
  }

  async function toggleDisabled(u: User) {
    const verb = u.disabled ? 'Enable' : 'Disable';
    if (!u.disabled && !confirm(`Disable ${u.displayName}? They are logged out of Berlina, and of the SSO apps within a minute.`)) return;
    try {
      await api(`/api/users/${encodeURIComponent(u.username)}`, { method: 'PATCH', body: { disabled: !u.disabled } });
      load();
    } catch (e) {
      alert(`${verb} failed: ${(e as Error).message}`);
    }
  }

  return (
    <>
      <div className="title-row">
        <h1>People</h1>
        <button onClick={() => setEditing({ mode: 'new' })}>Add person</button>
      </div>
      <p className="muted lead">Everyone here can log in to the apps that use Berlina's single sign-on. Admins must use a second factor.</p>
      {error && <p className="error">{error}</p>}
      {users && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Username</th>
                <th>Email</th>
                <th>Groups</th>
                <th>Status</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.username} className={u.disabled ? 'dim' : undefined}>
                  <td>{u.displayName}</td>
                  <td className="mono">{u.username}</td>
                  <td>{u.email}</td>
                  <td>{u.groups.join(', ') || '—'}</td>
                  <td>{u.disabled ? <span className="badge">Disabled</span> : <span className="badge ok">Active</span>}</td>
                  <td className="actions">
                    <button className="ghost" onClick={() => setEditing({ mode: 'edit', user: u })}>
                      Edit
                    </button>
                    <button className="ghost" onClick={() => setEditing({ mode: 'password', user: u })}>
                      Set password
                    </button>
                    {!u.disabled && u.groups.some((g) => musicGroups.includes(g)) && (
                      <button className="ghost" onClick={() => void newMusicPassword(u)}>
                        Music password
                      </button>
                    )}
                    {u.username !== me.username && (
                      <button className="ghost" onClick={() => toggleDisabled(u)}>
                        {u.disabled ? 'Enable' : 'Disable'}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <LoginCodePanel />
      {music && (
        <Dialog title={`Music app password for ${music.name}`} onClose={() => setMusic(null)}>
          <MusicPasswordShown result={music.result} forSomeoneElse />
        </Dialog>
      )}
      {editing && (
        <UserDialog
          editing={editing}
          groups={groups}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </>
  );
}

function UserDialog({ editing, groups, onClose, onSaved }: { editing: NonNullable<Editing>; groups: string[]; onClose: () => void; onSaved: () => void }) {
  const user = editing.mode === 'new' ? null : editing.user;
  const [username, setUsername] = useState(user?.username ?? '');
  const [displayName, setDisplayName] = useState(user?.displayName ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [chosen, setChosen] = useState<string[]>(user?.groups ?? ['family']);
  const [elementsName, setElementsName] = useState(user?.elementsName ?? '');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (editing.mode === 'new') {
        await api('/api/users', { method: 'POST', body: { username, displayName, email, groups: chosen, password } });
      } else if (editing.mode === 'edit') {
        await api(`/api/users/${encodeURIComponent(editing.user.username)}`, { method: 'PATCH', body: { displayName, email, groups: chosen, elementsName: elementsName.trim() || null } });
      } else {
        await api(`/api/users/${encodeURIComponent(editing.user.username)}/password`, { method: 'POST', body: { password } });
      }
      onSaved();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const title = editing.mode === 'new' ? 'Add person' : editing.mode === 'edit' ? `Edit ${editing.user.displayName}` : `New password for ${editing.user.displayName}`;
  const showProfile = editing.mode !== 'password';
  const showPassword = editing.mode !== 'edit';

  return (
    <div className="overlay" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="dialog form" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
        <h2>{title}</h2>
        {editing.mode === 'new' && (
          <label>
            Username
            <input required autoFocus pattern="[a-z][a-z0-9._\-]{1,31}" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} />
          </label>
        )}
        {showProfile && (
          <>
            <label>
              Name
              <input required autoFocus={editing.mode === 'edit'} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
            </label>
            <label>
              Email <span className="muted">(they can log in with it; no mail is sent)</span>
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <fieldset>
              <legend>Groups</legend>
              {groups.map((g) => (
                <label key={g} className="check">
                  <input
                    type="checkbox"
                    checked={chosen.includes(g)}
                    onChange={(e) => setChosen(e.target.checked ? [...chosen, g] : chosen.filter((x) => x !== g))}
                  />
                  {g}
                </label>
              ))}
            </fieldset>
            {editing.mode === 'edit' && (
              <label>
                Charlie name <span className="muted">(their name in Charlie's Elements policy.json; empty = same as the username)</span>
                <input value={elementsName} onChange={(e) => setElementsName(e.target.value)} placeholder={editing.user.username} spellCheck={false} autoComplete="off" />
              </label>
            )}
          </>
        )}
        {showPassword && (
          <label>
            Password <span className="muted">(at least 12 characters; share it with them privately)</span>
            <input type="password" autoComplete="new-password" required minLength={12} autoFocus={editing.mode === 'password'} value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}

function ago(seconds: number): string {
  if (seconds < 60) return `${seconds} s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}

/** Berlina sends no email: the login service's one-time codes are shown here for an admin to pass on. */
function LoginCodePanel() {
  const [message, setMessage] = useState<LoginServiceMessage | null | undefined>(undefined);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function show() {
    setBusy(true);
    setError('');
    try {
      setMessage((await api<{ message: LoginServiceMessage | null }>('/api/login-code')).message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card code-panel">
      <div className="title-row">
        <h2>Two-factor setup codes</h2>
        <button className="ghost" onClick={show} disabled={busy}>
          {busy ? 'Checking…' : message === undefined ? 'Show latest code' : 'Refresh'}
        </button>
      </div>
      <p className="muted">
        Berlina doesn't send email. When someone sets up a one-time code or a passkey, the login service asks them for a
        confirmation code. The latest one appears here. Check the name, then pass the code on in person or by message. Each
        view is recorded in Activity.
      </p>
      {error && <p className="error">{error}</p>}
      {message === null && <p className="muted">No code has been issued yet.</p>}
      {message && (
        <div className="code-box">
          <div>
            <strong>{message.recipientName}</strong> <span className="muted">{message.recipientEmail}</span>
            <div className="muted">
              {message.subject} · {ago(message.ageSeconds)}
            </div>
          </div>
          {message.code ? (
            <div className={message.probablyExpired ? 'code expired' : 'code'}>
              <span className="mono">{message.code}</span>
              {message.probablyExpired && <span className="badge">Probably expired: ask them to request a new one</span>}
            </div>
          ) : (
            <p className="muted">This message has no code.</p>
          )}
        </div>
      )}
    </section>
  );
}
