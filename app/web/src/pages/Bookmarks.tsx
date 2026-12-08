import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type Bookmark, type Me } from '../api';
import { Dialog } from '../components';

// Bookmarks (server/bookmarks.ts): links each person keeps, shown like the Apps launcher. Private unless
// shared with everyone. The server reads the page's title, description and favicon (public sites only).

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Roughly what the server accepts, so the prefill doesn't fire on half-typed text. */
const looksLikeUrl = (text: string) => /^(https?:\/\/)?[^\s/]+\.[^\s/]{2,}(\/\S*)?$/i.test(text.trim());

export function Bookmarks({ me }: { me: Me }) {
  const [list, setList] = useState<Bookmark[] | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Bookmark | 'new' | null>(null);

  const load = useCallback(() => {
    api<{ bookmarks: Bookmark[] }>('/api/bookmarks')
      .then((r) => {
        setList(r.bookmarks);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const mine = list?.filter((b) => b.owner === me.username) ?? [];
  const others = list?.filter((b) => b.owner !== me.username) ?? [];

  const grid = (items: Bookmark[], showOwner: boolean) => (
    <ul className="app-grid bookmark-grid">
      {items.map((b) => (
        <li key={b.id}>
          <a className="app-card" href={b.url} target="_blank" rel="noopener noreferrer">
            <span className={b.iconVersion ? 'app-mark favicon' : 'app-mark'} aria-hidden="true">
              {b.iconVersion ? <img src={`/api/bookmarks/${b.id}/icon?v=${b.iconVersion}`} alt="" width={32} height={32} loading="lazy" /> : b.title.charAt(0).toUpperCase()}
            </span>
            <span className="app-body">
              <span className="app-name">{b.title}</span>
              {b.description && <span className="app-desc">{b.description}</span>}
              <span className="app-meta">
                <span className="host">{hostOf(b.url)}</span>
                {showOwner ? <span className="badge">{b.ownerName}</span> : b.shared && <span className="badge ok">Shared</span>}
              </span>
            </span>
          </a>
          {b.canEdit && (
            <button className="ghost icon bookmark-edit" aria-label={`Edit ${b.title}`} title="Edit" onClick={() => setEditing(b)}>
              ⋯
            </button>
          )}
        </li>
      ))}
    </ul>
  );

  return (
    <>
      <div className="title-row">
        <h1>Bookmarks</h1>
        <button onClick={() => setEditing('new')}>Add bookmark</button>
      </div>
      <p className="muted lead">Your links in one place. Only you see a bookmark unless you share it with everyone.</p>
      {error && <p className="error">{error}</p>}
      {!list && !error && <p className="muted">Loading…</p>}
      {list && list.length === 0 && (
        <div className="empty-bookmarks">
          <p className="muted">No bookmarks yet.</p>
          <button onClick={() => setEditing('new')}>Add your first bookmark</button>
        </div>
      )}
      {mine.length > 0 && (
        <>
          {others.length > 0 && <h2>Yours</h2>}
          {grid(mine, false)}
        </>
      )}
      {others.length > 0 && (
        <>
          <h2>Shared by others</h2>
          {grid(others, true)}
        </>
      )}
      {editing && (
        <BookmarkDialog
          bookmark={editing === 'new' ? null : editing}
          me={me}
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

type Lookup = { state: 'idle' } | { state: 'busy' } | { state: 'done'; found: boolean } | { state: 'blocked' };

function BookmarkDialog({ bookmark, me, onClose, onSaved }: { bookmark: Bookmark | null; me: Me; onClose: () => void; onSaved: () => void }) {
  const [url, setUrl] = useState(bookmark?.url ?? '');
  const [title, setTitle] = useState(bookmark?.title ?? '');
  const [description, setDescription] = useState(bookmark?.description ?? '');
  const [shared, setShared] = useState(bookmark?.shared ?? false);
  const [lookup, setLookup] = useState<Lookup>({ state: 'idle' });
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState('');
  // What the last prefill wrote: a field still holding it may be replaced when the URL changes again.
  const filled = useRef({ title: '', description: '' });
  const seq = useRef(0);
  const asked = useRef(bookmark?.url ?? '');

  const prefill = useCallback(async (text: string) => {
    if (!looksLikeUrl(text) || text.trim() === asked.current) return;
    asked.current = text.trim();
    const n = ++seq.current;
    setLookup({ state: 'busy' });
    try {
      const r = await api<{ title: string; description: string }>('/api/bookmarks/preview', { method: 'POST', body: { url: text.trim() } });
      if (n !== seq.current) return;
      const before = filled.current;
      if (r.title) setTitle((t) => (t === '' || t === before.title ? r.title : t));
      if (r.description) setDescription((d) => (d === '' || d === before.description ? r.description : d));
      filled.current = { title: r.title, description: r.description };
      setLookup({ state: 'done', found: Boolean(r.title || r.description) });
    } catch {
      if (n === seq.current) setLookup({ state: 'blocked' });
    }
  }, [bookmark?.url]);

  // Look the page up once typing pauses (and at once when the field loses focus).
  useEffect(() => {
    const t = setTimeout(() => void prefill(url), 700);
    return () => clearTimeout(t);
  }, [url, prefill]);

  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const body = { url: url.trim(), title, description, shared };
      if (bookmark) await api(`/api/bookmarks/${bookmark.id}`, { method: 'PATCH', body });
      else await api('/api/bookmarks', { method: 'POST', body });
      onSaved();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError('');
    try {
      await api(`/api/bookmarks/${bookmark!.id}`, { method: 'DELETE' });
      onSaved();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  if (bookmark && confirmDelete) {
    return (
      <Dialog title="Delete bookmark" onClose={onClose}>
        <div className="form">
          <p>
            Delete <strong>{bookmark.title}</strong>?{bookmark.shared && ' It is shared, so it goes away for everyone.'}
          </p>
          {error && <p className="error">{error}</p>}
          <div className="dialog-actions">
            <button type="button" className="ghost" onClick={() => setConfirmDelete(false)}>
              Cancel
            </button>
            <button type="button" className="danger" disabled={busy} autoFocus onClick={() => void remove()}>
              {busy ? 'Deleting…' : 'Delete'}
            </button>
          </div>
        </div>
      </Dialog>
    );
  }

  const hint =
    lookup.state === 'busy'
      ? 'Reading the page…'
      : lookup.state === 'done'
        ? lookup.found
          ? 'Filled in from the page. Change anything you like.'
          : 'Berlina couldn’t read a title or description (it only reads public websites). Type your own.'
        : lookup.state === 'blocked'
          ? 'Couldn’t look this page up. Type the details yourself.'
          : 'Paste a link: the title, description and icon come from the page.';

  return (
    <Dialog title={bookmark ? 'Edit bookmark' : 'Add bookmark'} onClose={onClose}>
      <form className="form bookmark-form" onSubmit={save}>
        <label>
          URL
          <input
            autoFocus={!bookmark}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onBlur={() => void prefill(url)}
            placeholder="https://example.com"
            inputMode="url"
            autoComplete="url"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={2048}
            required
          />
          <span className={lookup.state === 'busy' ? 'field-hint busy' : 'field-hint'} aria-live="polite">
            {hint}
          </span>
        </label>
        <label>
          Title
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="From the page if left empty" />
        </label>
        <label>
          Description
          <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} placeholder="From the page’s SEO description if left empty" />
        </label>
        <label className="check">
          <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
          Share with everyone in Berlina
        </label>
        {bookmark && bookmark.owner !== me.username && <p className="muted">Added by {bookmark.ownerName}.</p>}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          {bookmark && (
            <button type="button" className="ghost danger-text bookmark-delete" onClick={() => setConfirmDelete(true)}>
              Delete
            </button>
          )}
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy || !url.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
