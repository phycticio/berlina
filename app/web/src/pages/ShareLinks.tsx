import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../api';
import { ConfirmDialog, Dialog, type ConfirmRequest } from '../components';
import { joinPath, type Entry } from '../files';
import { ago, bytes } from '../format';
import { FileGlyph, FolderGlyph } from '../glyphs';
import { Link, go } from '../nav';

// Share links (server/shares.ts): a virtual folder of references to files and folders that anyone with the
// link (and its password, if it has one) can open and download until it ends. Made from a selection on the
// Files page; managed on the Share links page.

export interface ShareSummary {
  id: string;
  owner: string;
  ownerName: string;
  title: string;
  link: string;
  hasPassword: boolean;
  expiresAt: number;
  expired: boolean;
  createdAt: number;
  updatedAt: number;
  opens: number;
  downloads: number;
  lastOpenedAt: number | null;
  items: number;
  folders: number;
}

interface ShareItem {
  id: number;
  root: string;
  rootName: string;
  path: string;
  name: string;
  isDir: boolean;
  size: number | null;
  missing: boolean;
}

interface ShareDetail extends Omit<ShareSummary, 'items'> {
  message: string;
  ownerDisabled: boolean;
  canAdd: boolean;
  items: ShareItem[];
  emails: Array<{ email: string; sentBy: string; sentAt: number; ok: boolean; error: string | null }>;
  mail: boolean;
}

const DAY = 24 * 60 * 60 * 1000;
const PRESETS = [
  { label: '1 day', days: 1 },
  { label: '1 week', days: 7 },
  { label: '2 weeks', days: 14 },
  { label: '1 month', days: 30 },
  { label: '3 months', days: 90 },
];
const longDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });
const dateInput = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
/** The end of the chosen day, in the person's own time zone. */
const endOfDay = (value: string) => {
  const [y, m, d] = value.split('-').map(Number);
  return new Date(y!, m! - 1, d!, 23, 59).getTime();
};

/** A password that is easy to read out over the phone: three groups of four, no look-alike characters. */
export function suggestPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [chars.slice(0, 4), chars.slice(4, 8), chars.slice(8)].map((g) => g.join('')).join('-');
}

function useCopy(): [string, (text: string, what?: string) => void] {
  const [copied, setCopied] = useState('');
  const copy = (text: string, what = text) => {
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(what);
        window.setTimeout(() => setCopied((c) => (c === what ? '' : c)), 2000);
      },
      () => window.prompt('Copy this:', text),
    );
  };
  return [copied, copy];
}

function endsText(s: { expiresAt: number; expired: boolean }) {
  return s.expired ? `Ended ${ago(s.expiresAt)}` : `Until ${longDate.format(new Date(s.expiresAt))}`;
}

// ---------------------------------------------------------------- pieces shared by the dialog and the page

function LinkBox({ link, onNewLink }: { link: string; onNewLink?: () => void }) {
  const [copied, copy] = useCopy();
  return (
    <div className="share-linkbox">
      <input readOnly value={link} aria-label="Share link" onFocus={(e) => e.target.select()} className="mono" />
      <button type="button" onClick={() => copy(link)}>
        {copied ? 'Copied' : 'Copy link'}
      </button>
      <a className="button ghost" href={link} target="_blank" rel="noreferrer">
        Open
      </a>
      {onNewLink && (
        <button type="button" className="ghost" onClick={onNewLink}>
          New link…
        </button>
      )}
    </div>
  );
}

function PasswordField({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <div className="share-password">
      <input autoFocus={autoFocus} value={value} onChange={(e) => onChange(e.target.value)} autoComplete="new-password" spellCheck={false} className="mono" aria-label="Password for the link" placeholder="At least 8 characters" />
      <button type="button" className="ghost" onClick={() => onChange(suggestPassword())}>
        Suggest one
      </button>
    </div>
  );
}

function EndsField({ value, onChange }: { value: number; onChange: (t: number) => void }) {
  const preset = PRESETS.find((p) => Math.abs(value - (Date.now() + p.days * DAY)) < 60 * 60 * 1000);
  return (
    <div className="share-ends">
      <div className="segmented" role="group" aria-label="Quick choices">
        {PRESETS.map((p) => (
          <button type="button" key={p.days} className={preset === p ? 'on' : undefined} onClick={() => onChange(Date.now() + p.days * DAY)}>
            {p.label}
          </button>
        ))}
      </div>
      <input
        type="date"
        aria-label="Last day"
        value={dateInput(value)}
        min={dateInput(Date.now())}
        max={dateInput(Date.now() + 365 * DAY)}
        onChange={(e) => e.target.value && onChange(endOfDay(e.target.value))}
      />
    </div>
  );
}

/** Sends the link by email. The password is never in the email. */
function EmailForm({ share, onSent }: { share: { id: string; hasPassword: boolean }; onSent?: () => void }) {
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: string; bad: string } | null>(null);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setResult(null);
    try {
      const r = await api<{ sent: number; results: Array<{ email: string; ok: boolean; error?: string }> }>(`/api/shares/${share.id}/email`, { method: 'POST', body: { to } });
      const bad = r.results.filter((x) => !x.ok);
      setResult({ ok: r.sent ? `Sent to ${r.results.filter((x) => x.ok).map((x) => x.email).join(', ')}.` : '', bad: bad.map((x) => `${x.email}: ${x.error}`).join(' · ') });
      if (!bad.length) setTo('');
      onSent?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="form" onSubmit={submit}>
      <label>
        Email the link to
        <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="ana@example.com, leo@example.com" autoComplete="off" spellCheck={false} inputMode="email" />
      </label>
      <p className="muted small">
        Each person gets their own email from Berlina, with your message. Replies go to you.
        {share.hasPassword && ' The password is not in the email: give it to them another way.'}
      </p>
      {result?.ok && <p className="success">{result.ok}</p>}
      {result?.bad && <p className="error">Not sent: {result.bad}</p>}
      {error && <p className="error">{error}</p>}
      <div className="dialog-actions">
        <button type="submit" disabled={busy || !to.trim()}>
          {busy ? 'Sending…' : 'Send'}
        </button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- Files → Share link

/** Puts the selected files and folders in a new share link, or adds them to one of the person's links. */
export function ShareDialog({ root, folder, entries, onClose }: { root: string; folder: string; entries: Entry[]; onClose: () => void }) {
  const [mine, setMine] = useState<ShareSummary[] | null>(null);
  const [target, setTarget] = useState<string>('new');
  const [title, setTitle] = useState(entries.length === 1 ? entries[0]!.name : folder ? folder.slice(folder.lastIndexOf('/') + 1) : '');
  const [message, setMessage] = useState('');
  const [expiresAt, setExpiresAt] = useState(Date.now() + 7 * DAY);
  const [protect, setProtect] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ share: ShareDetail; password: string; added?: string } | null>(null);
  const [copied, copy] = useCopy();

  useEffect(() => {
    api<{ shares: ShareSummary[] }>('/api/shares')
      .then((r) => setMine(r.shares.filter((s) => !s.expired)))
      .catch(() => setMine([]));
  }, []);

  const items = entries.map((e) => ({ root, path: joinPath(folder, e.name) }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      let id = target;
      let added: string | undefined;
      if (target === 'new') {
        id = (await api<{ id: string }>('/api/shares', { method: 'POST', body: { title, message, expiresAt, password: protect ? password : null, items } })).id;
      } else {
        const r = await api<{ added: number; already: number }>(`/api/shares/${target}/items`, { method: 'POST', body: { items } });
        added = `${r.added} added${r.already ? `, ${r.already} already in the link` : ''}.`;
      }
      setDone({ share: await api<ShareDetail>(`/api/shares/${id}`), password: target === 'new' && protect ? password : '', added });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    const s = done.share;
    return (
      <Dialog title={done.added ? `Added to “${s.title}”` : 'Your share link is ready'} onClose={onClose}>
        <div className="form">
          {done.added && <p className="success">{done.added}</p>}
          <LinkBox link={s.link} />
          <p className="muted small">
            {s.items.length} {s.items.length === 1 ? 'item' : 'items'} · {endsText(s)}
            {s.hasPassword ? ' · password protected' : ' · anyone with the link can open it'}
          </p>
          {done.password && (
            <div className="share-pw-reminder">
              <span>
                Password: <strong className="mono">{done.password}</strong>
              </span>
              <button type="button" className="ghost" onClick={() => copy(done.password, 'pw')}>
                {copied === 'pw' ? 'Copied' : 'Copy'}
              </button>
              <p className="muted small">Berlina keeps only a scrambled form of it and can’t show it again. Give it to people separately from the link.</p>
            </div>
          )}
          {s.mail ? <EmailForm share={s} /> : <p className="muted small">Email isn’t set up on this Berlina, so copy the link instead.</p>}
          <div className="dialog-actions">
            <a
              className="button ghost"
              href={`/shares/${s.id}`}
              onClick={(e) => {
                onClose();
                go(e, `/shares/${s.id}`);
              }}
            >
              Manage the link
            </a>
            <button type="button" onClick={onClose}>
              Done
            </button>
          </div>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog title={`Share ${entries.length === 1 ? `“${entries[0]!.name}”` : `${entries.length} items`}`} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <p className="muted small">
          The link holds references, not copies: people see the files as they are now, and only while you can see them yourself.
        </p>
        {mine && mine.length > 0 && (
          <label>
            Put {entries.length === 1 ? 'it' : 'them'} in
            <select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="new">A new link</option>
              {mine.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title} ({s.items} {s.items === 1 ? 'item' : 'items'}, {endsText(s).toLowerCase()})
                  </option>
                ))}
            </select>
          </label>
        )}
        {target === 'new' && (
          <>
            <label>
              Name
              <input autoFocus value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="e.g. Wedding photos for Ana" />
            </label>
            <label>
              Message <span className="muted small">(optional, shown on the page and in emails)</span>
              <textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={2000} />
            </label>
            <fieldset className="plain">
              <legend>Works until</legend>
              <EndsField value={expiresAt} onChange={setExpiresAt} />
              <p className="muted small">The link stops working at the end of {longDate.format(new Date(expiresAt))}.</p>
            </fieldset>
            <label className="check">
              <input
                type="checkbox"
                checked={protect}
                onChange={(e) => {
                  setProtect(e.target.checked);
                  if (e.target.checked && !password) setPassword(suggestPassword());
                }}
              />
              Protect with a password
            </label>
            {protect && <PasswordField value={password} onChange={setPassword} />}
          </>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy || (target === 'new' && (!title.trim() || (protect && password.length < 8)))}>
            {busy ? 'Working…' : target === 'new' ? 'Make the link' : 'Add to the link'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- Share links page

export function ShareLinks({ isAdmin }: { isAdmin: boolean }) {
  const [all, setAll] = useState(false);
  const [shares, setShares] = useState<ShareSummary[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ shares: ShareSummary[] }>(`/api/shares${all ? '?all=1' : ''}`)
      .then((r) => setShares(r.shares))
      .catch((e: Error) => setError(e.message));
  }, [all]);

  const active = shares?.filter((s) => !s.expired) ?? [];
  const ended = shares?.filter((s) => s.expired) ?? [];

  const table = (list: ShareSummary[]) => (
    <div className="table-wrap">
      <table className="share-table">
        <thead>
          <tr>
            <th>Name</th>
            {all && <th>By</th>}
            <th>Holds</th>
            <th>Works</th>
            <th className="num">Opened</th>
            <th className="num">Downloads</th>
          </tr>
        </thead>
        <tbody>
          {list.map((s) => (
            <tr key={s.id}>
              <td>
                <Link to={`/shares/${s.id}`}>{s.title}</Link>
                {s.hasPassword && <span className="badge">password</span>}
              </td>
              {all && <td>{s.ownerName}</td>}
              <td className="muted">
                {s.items} {s.items === 1 ? 'item' : 'items'}
              </td>
              <td className={s.expired ? 'muted' : undefined}>{endsText(s)}</td>
              <td className="num">{s.opens ? `${s.opens} · ${ago(s.lastOpenedAt!)}` : 'not yet'}</td>
              <td className="num">{s.downloads}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="share-page">
      <div className="title-row">
        <h1>Share links</h1>
        {isAdmin && (
          <label className="check-row">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            Everyone’s links
          </label>
        )}
      </div>
      <p className="muted">
        To share, select files or folders on the <Link to="/files">Files</Link> page and choose <strong>Share link</strong>. People with the link need no account. A link ends on its date, and shows only
        what you can still see yourself.
      </p>
      {error && <p className="error">{error}</p>}
      {!shares && !error && <p className="muted">Loading…</p>}
      {shares && shares.length === 0 && <p className="muted">No share links yet.</p>}
      {active.length > 0 && table(active)}
      {ended.length > 0 && (
        <>
          <h2>Ended</h2>
          <p className="muted small">Ended links can be given a new date for 30 days, then Berlina removes them.</p>
          {table(ended)}
        </>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card share-section">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function ShareLinkPage({ id }: { id: string }) {
  const [share, setShare] = useState<ShareDetail | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [expiresAt, setExpiresAt] = useState(0);
  const [newPassword, setNewPassword] = useState<string | null>(null);
  const [shownPassword, setShownPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    (reset = false) =>
      api<ShareDetail>(`/api/shares/${encodeURIComponent(id)}`)
        .then((s) => {
          setShare(s);
          if (reset) {
            setTitle(s.title);
            setMessage(s.message);
            setExpiresAt(s.expiresAt);
          }
        })
        .catch((e: Error) => setError(e.message)),
    [id],
  );
  useEffect(() => void load(true), [load]);

  async function change(body: Record<string, unknown>, done: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api(`/api/shares/${id}`, { method: 'PATCH', body });
      await load(true);
      setNotice(done);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (!share) return <div className="share-page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</div>;
  const dirty = title !== share.title || message !== share.message || expiresAt !== share.expiresAt;

  return (
    <div className="share-page">
      <p>
        <Link to="/shares">← Share links</Link>
      </p>
      <div className="title-row">
        <h1>{share.title}</h1>
        <span className={share.expired ? 'badge' : 'badge ok'}>{share.expired ? 'ended' : 'active'}</span>
      </div>
      <p className="muted">
        {endsText(share)} · {share.hasPassword ? 'password protected' : 'no password'} · opened {share.opens} {share.opens === 1 ? 'time' : 'times'}
        {share.lastOpenedAt ? ` (last ${ago(share.lastOpenedAt)})` : ''} · {share.downloads} {share.downloads === 1 ? 'download' : 'downloads'}
        {share.owner && ` · made by ${share.ownerName} ${ago(share.createdAt)}`}
      </p>
      {share.ownerDisabled && <p className="error">{share.ownerName}’s account is disabled, so this link shows nothing.</p>}
      {notice && <p className="success">{notice}</p>}
      {error && <p className="error">{error}</p>}

      <Section title="Link">
        <LinkBox
          link={share.link}
          onNewLink={() =>
            setConfirm({
              title: 'Make a new link?',
              message: 'The current link stops working at once, for everyone. Use this if the link reached someone it shouldn’t have. Send the new link to the people who should keep access.',
              confirmLabel: 'Make a new link',
              danger: true,
              run: async () => {
                await api(`/api/shares/${id}/new-link`, { method: 'POST' });
                await load();
                setNotice('New link made. The old one no longer works.');
              },
            })
          }
        />
        {share.expired && <p className="muted small">This link has ended. Choose a new date below to open it again.</p>}
      </Section>

      <Section title={`What it holds (${share.items.length})`}>
        {share.items.length === 0 ? (
          <p className="muted">Nothing yet.</p>
        ) : (
          <ul className="share-items">
            {share.items.map((i) => (
              <li key={i.id} className={i.missing ? 'missing' : undefined}>
                {i.isDir ? <FolderGlyph /> : <FileGlyph />}
                <span className="share-item-text">
                  <span className="ellipsis">{i.name}</span>
                  <span className="muted small ellipsis">
                    {i.rootName} / {i.path.includes('/') ? i.path.slice(0, i.path.lastIndexOf('/')) : ''}
                    {i.missing ? ' · no longer there, or you can’t see it any more: not shown' : i.isDir ? ' · folder, as it is now' : ` · ${bytes(i.size)}`}
                  </span>
                </span>
                {!i.missing && (
                  <a className="button ghost small" href={`/files?root=${encodeURIComponent(i.root)}&path=${encodeURIComponent(i.isDir ? i.path : i.path.includes('/') ? i.path.slice(0, i.path.lastIndexOf('/')) : '')}`}>
                    Show in Files
                  </a>
                )}
                <button
                  className="ghost small"
                  aria-label={`Remove ${i.name} from the link`}
                  onClick={() =>
                    api(`/api/shares/${id}/items/${i.id}`, { method: 'DELETE' }).then(
                      () => load(),
                      (e: Error) => setError(e.message),
                    )
                  }
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        {share.canAdd && <p className="muted small">To add more, select them on the Files page and choose Share link, then this link.</p>}
      </Section>

      <Section title="Settings">
        <form
          className="form"
          onSubmit={(e) => {
            e.preventDefault();
            void change({ title, message, expiresAt }, 'Saved.');
          }}
        >
          <label>
            Name
            <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
          </label>
          <label>
            Message <span className="muted small">(shown on the page and in emails)</span>
            <textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={2000} />
          </label>
          <fieldset className="plain">
            <legend>Works until</legend>
            <EndsField value={expiresAt} onChange={setExpiresAt} />
            <p className="muted small">The link stops working at the end of {longDate.format(new Date(expiresAt))}.</p>
          </fieldset>
          <div className="dialog-actions">
            <button type="submit" disabled={busy || !dirty || !title.trim()}>
              Save
            </button>
          </div>
        </form>
      </Section>

      <Section title="Password">
        <p className="muted">
          {share.hasPassword ? 'People need a password to open this link. Berlina can’t show it; set a new one if it’s lost.' : 'Anyone with the link can open it.'}
          {' '}A new password asks everyone for it again.
        </p>
        {shownPassword && (
          <div className="share-pw-reminder">
            <span>
              New password: <strong className="mono">{shownPassword}</strong>
            </span>
            <p className="muted small">Copy it now; Berlina can’t show it again.</p>
          </div>
        )}
        {newPassword === null ? (
          <div className="row-gap">
            <button className="ghost" onClick={() => setNewPassword(suggestPassword())}>
              {share.hasPassword ? 'Set a new password' : 'Add a password'}
            </button>
            {share.hasPassword && (
              <button className="ghost danger-text" disabled={busy} onClick={() => void change({ password: null }, 'Password removed: anyone with the link can open it now.').then(() => setShownPassword(''))}>
                Remove the password
              </button>
            )}
          </div>
        ) : (
          <form
            className="form"
            onSubmit={(e) => {
              e.preventDefault();
              const pw = newPassword;
              void change({ password: pw }, 'Password set.').then(() => {
                setShownPassword(pw);
                setNewPassword(null);
              });
            }}
          >
            <PasswordField value={newPassword} onChange={setNewPassword} autoFocus />
            <div className="dialog-actions">
              <button type="button" className="ghost" onClick={() => setNewPassword(null)}>
                Cancel
              </button>
              <button type="submit" disabled={busy || newPassword.length < 8}>
                Set password
              </button>
            </div>
          </form>
        )}
      </Section>

      <Section title="Email">
        {share.expired ? (
          <p className="muted">Give the link a new date before emailing it.</p>
        ) : share.mail ? (
          <EmailForm share={share} onSent={() => void load()} />
        ) : (
          <p className="muted">Email isn’t set up on this Berlina.</p>
        )}
        {share.emails.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Sent to</th>
                  <th>When</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {share.emails.map((e, n) => (
                  <tr key={n}>
                    <td>{e.email}</td>
                    <td className="muted">{ago(e.sentAt)}</td>
                    <td className={e.ok ? 'muted' : 'error'}>{e.ok ? 'sent' : `failed: ${e.error ?? ''}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section title="Delete">
        <p className="muted">The link stops working at once. The files themselves stay where they are.</p>
        <button
          className="ghost danger-text"
          onClick={() =>
            setConfirm({
              title: `Delete “${share.title}”?`,
              message: 'The link stops working for everyone. The files are not touched.',
              confirmLabel: 'Delete the link',
              danger: true,
              run: async () => {
                await api(`/api/shares/${id}`, { method: 'DELETE' });
                window.history.pushState(null, '', '/shares');
                window.dispatchEvent(new PopStateEvent('popstate'));
              },
            })
          }
        >
          Delete the link
        </button>
      </Section>

      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
    </div>
  );
}
