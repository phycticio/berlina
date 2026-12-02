import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { b64, collator, hasPreview, joinPath, type PhotoEntry, type PhotoSource } from '../files';
import { bytes } from '../format';
import { FileGlyph, FolderGlyph, Thumb } from '../glyphs';
import { PhotoViewer } from '../pages/PhotoViewer';

// What someone with a share link sees: the items the link holds, photo previews, and downloads.
// Everything comes from /api/public/share/<token>/…; nothing here needs (or uses) a Berlina account.

interface Item extends PhotoEntry {
  id?: number; // top level only: the item's id in the link
}

type Top =
  | { state: 'loading' }
  | { state: 'gone' }
  | { state: 'expired'; ownerName: string }
  | { state: 'locked'; ownerName: string }
  | { state: 'open'; title: string; message: string; ownerName: string; expiresAt: number; entries: Item[] }
  | { state: 'error'; message: string };

/** Where in the link: the top, or a folder item (`i`) and a path inside it (`p`). */
interface Place {
  i: number | null;
  p: string;
}

const token = window.location.pathname.split('/')[2] ?? '';
const API = `/api/public/share/${encodeURIComponent(token)}`;
const until = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' });

function readPlace(): Place {
  const q = new URLSearchParams(window.location.search);
  const i = Number(q.get('i'));
  return Number.isInteger(i) && i > 0 ? { i, p: q.get('p') ?? '' } : { i: null, p: '' };
}

function placeUrl(pl: Place): string {
  if (pl.i === null) return window.location.pathname;
  return `${window.location.pathname}?i=${pl.i}${pl.p ? `&p=${encodeURIComponent(pl.p)}` : ''}`;
}

const sortEntries = (list: Item[]) => [...list].sort((a, b) => (a.type === b.type ? collator.compare(a.name, b.name) : a.type === 'dir' ? -1 : 1));

export function SharePage() {
  const [top, setTop] = useState<Top>({ state: 'loading' });
  const [place, setPlace] = useState<Place>(readPlace);
  const [inside, setInside] = useState<{ key: string; entries: Item[]; truncated: boolean } | null>(null);
  const [error, setError] = useState('');
  const [photo, setPhoto] = useState<number | null>(null);

  const loadTop = useCallback(async () => {
    try {
      const res = await fetch(API, { credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (res.status === 404) setTop({ state: 'gone' });
      else if (res.status === 410) setTop({ state: 'expired', ownerName: String(data.ownerName ?? '') });
      else if (!res.ok) setTop({ state: 'error', message: String(data.error ?? `Something went wrong (${res.status}).`) });
      else setTop(data as Top);
    } catch {
      setTop({ state: 'error', message: 'Berlina could not be reached. Check your connection and reload.' });
    }
  }, []);
  useEffect(() => void loadTop(), [loadTop]);

  useEffect(() => {
    const onPop = () => {
      setPlace(readPlace());
      setPhoto(null);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const go = (pl: Place) => {
    window.history.pushState(null, '', placeUrl(pl));
    setPlace(pl);
    setPhoto(null);
    setError('');
    window.scrollTo(0, 0);
  };

  // A folder inside the link.
  const key = `${place.i}|${place.p}`;
  useEffect(() => {
    if (top.state !== 'open' || place.i === null) return;
    const ac = new AbortController();
    fetch(`${API}/list?i=${place.i}&p=${b64(place.p)}`, { signal: ac.signal, credentials: 'same-origin' })
      .then(async (res) => {
        const data = (await res.json().catch(() => ({}))) as { entries?: Item[]; truncated?: boolean; error?: string };
        if (res.status === 401 || res.status === 410) return void loadTop();
        if (!res.ok) throw new Error(data.error ?? `Something went wrong (${res.status}).`);
        setInside({ key, entries: sortEntries(data.entries ?? []), truncated: Boolean(data.truncated) });
      })
      .catch((e: Error) => e.name !== 'AbortError' && setError(e.message));
    return () => ac.abort();
  }, [top.state, place.i, place.p, key, loadTop]);

  const open = top.state === 'open' ? top : null;
  const atTop = place.i === null;
  const entries = useMemo(() => (atTop ? (open ? sortEntries(open.entries) : []) : inside?.key === key ? inside.entries : null), [atTop, open, inside, key]);
  const folderItem = !atTop ? open?.entries.find((e) => e.id === place.i) : undefined;

  /** The item id and path of an entry here, for its URLs. */
  const where = useCallback((e: Item) => (atTop ? { i: e.id!, p: '' } : { i: place.i!, p: joinPath(place.p, e.name) }), [atTop, place.i, place.p]);
  const fileUrl = (e: Item, inline = false) => {
    const w = where(e);
    return `${API}/download?i=${w.i}${w.p ? `&p=${b64(w.p)}` : ''}${inline ? '&inline=1' : ''}`;
  };
  const photos = useMemo(() => (entries ?? []).filter(hasPreview), [entries]);
  const source = useMemo<PhotoSource>(
    () => ({
      preview: (e, size, download) => {
        const w = where(e as Item);
        const v = `${(e.size ?? 0).toString(36)}-${e.mtime.toString(36)}`;
        return `${API}/preview?i=${w.i}${w.p ? `&p=${b64(w.p)}` : ''}&size=${size}&v=${v}${download ? '&download=1' : ''}`;
      },
      original: (e) => {
        const w = where(e as Item);
        return `${API}/download?i=${w.i}${w.p ? `&p=${b64(w.p)}` : ''}`;
      },
    }),
    [where],
  );

  if (top.state === 'loading') return <Frame><p className="muted">Loading…</p></Frame>;
  if (top.state === 'gone')
    return (
      <Frame>
        <Notice title="This link doesn’t work">It may have been removed, or replaced by a new link. Ask the person who sent it to you.</Notice>
      </Frame>
    );
  if (top.state === 'expired')
    return (
      <Frame>
        <Notice title="This link has ended">{top.ownerName ? `Ask ${top.ownerName} to send you a new one.` : 'Ask the person who sent it for a new one.'}</Notice>
      </Frame>
    );
  if (top.state === 'error')
    return (
      <Frame>
        <Notice title="Something went wrong">{top.message}</Notice>
      </Frame>
    );
  if (top.state === 'locked')
    return (
      <Frame>
        <Unlock ownerName={top.ownerName} onOpen={loadTop} />
      </Frame>
    );

  const crumbs = place.p ? place.p.split('/') : [];
  const fileCount = open!.entries.filter((e) => e.type === 'file').length;
  const folderCount = open!.entries.length - fileCount;

  return (
    <Frame>
      <section className="share-head">
        <p className="share-kicker">{open!.ownerName} shared with you</p>
        <h1>{open!.title}</h1>
        <p className="muted">
          {[fileCount && `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`, folderCount && `${folderCount} ${folderCount === 1 ? 'folder' : 'folders'}`].filter(Boolean).join(' and ') || 'Nothing here yet'}
          {' · '}available until {until.format(new Date(open!.expiresAt))}
        </p>
        {open!.message && <p className="share-message">{open!.message}</p>}
        {open!.entries.length > 0 && (
          <div className="row-gap">
            <a className="button" href={`${API}/zip`} download>
              Download everything
            </a>
            <span className="muted small">One zip file with everything in this link.</span>
          </div>
        )}
      </section>

      {!atTop && (
        <nav className="crumbs" aria-label="Folder">
          <button className="link" onClick={() => go({ i: null, p: '' })}>
            {open!.title}
          </button>
          <span>
            <span className="muted"> / </span>
            <button className="link" onClick={() => go({ i: place.i, p: '' })} aria-current={crumbs.length === 0 ? 'page' : undefined}>
              {folderItem?.name ?? 'Folder'}
            </button>
          </span>
          {crumbs.map((part, n) => (
            <span key={n}>
              <span className="muted"> / </span>
              <button className="link" onClick={() => go({ i: place.i, p: crumbs.slice(0, n + 1).join('/') })} aria-current={n === crumbs.length - 1 ? 'page' : undefined}>
                {part}
              </button>
            </span>
          ))}
          <a className="button ghost share-folder-zip" href={`${API}/download?i=${place.i}${place.p ? `&p=${b64(place.p)}` : ''}`} download>
            Download this folder
          </a>
        </nav>
      )}

      {error && <p className="error">{error}</p>}
      {!entries && !error && <p className="muted">Loading…</p>}
      {inside?.truncated && !atTop && <p className="muted small">This folder is very large; only the first 20,000 items are shown.</p>}

      {entries && (
        <div className="file-grid share-grid">
          {entries.map((e) => (
            <div key={`${e.id ?? ''}|${e.name}`} className="file-tile">
              {e.type === 'dir' ? (
                <button className="tile-open" onClick={() => go(atTop ? { i: e.id!, p: '' } : { i: place.i, p: joinPath(place.p, e.name) })} title={e.name}>
                  <span className="tile-art">
                    <FolderGlyph />
                  </span>
                  <span className="tile-name">{e.name}</span>
                  <span className="muted small">folder</span>
                </button>
              ) : hasPreview(e) ? (
                <button className="tile-open" onClick={() => setPhoto(photos.indexOf(e))} title={e.name}>
                  <span className="tile-art">
                    <Thumb src={source.preview(e, 'thumb')} />
                  </span>
                  <span className="tile-name">{e.name}</span>
                  <span className="muted small">{bytes(e.size)}</span>
                </button>
              ) : (
                <a className="tile-open" href={fileUrl(e)} download title={`Download ${e.name}`}>
                  <span className="tile-art">
                    <FileGlyph />
                  </span>
                  <span className="tile-name">{e.name}</span>
                  <span className="muted small">{bytes(e.size)} · download</span>
                </a>
              )}
            </div>
          ))}
          {!entries.length && <p className="muted">{atTop ? 'This link holds nothing (any more).' : 'This folder is empty.'}</p>}
        </div>
      )}

      {photo !== null && photos.length > 0 && <PhotoViewer source={source} photos={photos} start={Math.min(photo, photos.length - 1)} onClose={() => setPhoto(null)} />}
    </Frame>
  );
}

function Frame({ children }: { children: ReactNode }) {
  return (
    <div className="share-shell">
      <header className="share-top">
        <span className="brand">
          <img src="/favicon.svg" alt="" width={24} height={24} />
          Berlina
        </span>
      </header>
      <main className="share-main">{children}</main>
      <footer className="share-foot muted small">Shared privately through Berlina. Please don’t pass this link on without asking.</footer>
    </div>
  );
}

function Notice({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="share-card">
      <h1>{title}</h1>
      <p className="muted">{children}</p>
    </section>
  );
}

function Unlock({ ownerName, onOpen }: { ownerName: string; onOpen: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`${API}/unlock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }), credentials: 'same-origin' });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error ?? `Something went wrong (${res.status}).`);
      onOpen();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <section className="share-card">
      <h1>These files have a password</h1>
      <p className="muted">{ownerName ? `${ownerName} shared them with you. Ask ${ownerName} for the password if you don’t have it.` : 'Ask the person who sent the link for the password.'}</p>
      <form className="form" onSubmit={submit}>
        <label>
          Password
          <input type="password" autoFocus autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="submit" disabled={busy || !password}>
            {busy ? 'Checking…' : 'Open'}
          </button>
        </div>
      </form>
    </section>
  );
}
