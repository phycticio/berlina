import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { FileGlyph, FolderGlyph } from '../glyphs';
import { api } from '../api';
import { ConfirmDialog, Dialog, usePoll, type ConfirmRequest } from '../components';
import { b64, baseName, collator, downloadUrl, joinPath, kindOf, parentPath, type Drive, type Entry, type Listing, type DeletionJob, type TrashItem } from '../files';
import { ago, bytes, dateTime, duration } from '../format';

// ---------------------------------------------------------------- preview and editor

interface TextFile {
  text: string;
  mtime: number;
  size: number;
  writable: boolean;
}

/** Shows a file: pictures, video, audio and PDFs in the browser; text in an editor (up to 2 MB). */
export function PreviewDialog({ root, path, entry, onClose, onSaved }: { root: string; path: string; entry: Entry; onClose: () => void; onSaved: () => void }) {
  const kind = kindOf(entry);
  const url = downloadUrl(root, path, true);
  const [file, setFile] = useState<TextFile | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState('');
  const asText = kind === 'text' || (kind === 'other' && (entry.size ?? 0) <= 2 * 1024 * 1024);
  const dirty = file !== null && text !== file.text;

  useEffect(() => {
    if (!asText) return;
    api<TextFile>(`/api/files/text?root=${root}&p=${b64(path)}`)
      .then((f) => {
        setFile(f);
        setText(f.text);
      })
      .catch((e: Error) => setError(kind === 'text' ? e.message : ''));
  }, [root, path, asText, kind]);

  const save = useCallback(async () => {
    if (!file || !dirty) return;
    setBusy(true);
    setError('');
    try {
      await api('/api/files/text', { method: 'PUT', body: { root, path, text, baseMtime: file.mtime } });
      const fresh = await api<TextFile>(`/api/files/text?root=${root}&p=${b64(path)}`);
      setFile(fresh);
      setText(fresh.text);
      setSaved('Saved.');
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [file, dirty, root, path, text, onSaved]);

  const close = useCallback(() => {
    if (dirty && !window.confirm('Close without saving your changes?')) return;
    onClose();
  }, [dirty, onClose]);

  return (
    <Dialog title={entry.name} wide onClose={close}>
      <div className="preview">
        {kind === 'image' && <img src={url} alt={entry.name} />}
        {kind === 'video' && <video src={url} controls preload="metadata" />}
        {kind === 'audio' && <audio src={url} controls preload="metadata" />}
        {kind === 'pdf' && <iframe src={url} title={entry.name} />}
        {asText && file && (
          <textarea
            className="editor"
            value={text}
            readOnly={!file.writable}
            spellCheck={false}
            onChange={(e) => {
              setText(e.target.value);
              setSaved('');
            }}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 's') {
                e.preventDefault();
                void save();
              }
            }}
            aria-label={`Contents of ${entry.name}`}
          />
        )}
        {!['image', 'video', 'audio', 'pdf'].includes(kind) && !file && !error && asText && <p className="muted">Loading…</p>}
        {!['image', 'video', 'audio', 'pdf'].includes(kind) && !file && (!asText || error) && (
          <p className="muted">{error || 'Berlina cannot show this kind of file. Download it to open it on your computer.'}</p>
        )}
      </div>
      {file && error && <p className="error">{error}</p>}
      <div className="dialog-actions">
        <span className="muted small grow">
          {bytes(entry.size)} · changed {ago(entry.mtime)}
          {file && !file.writable && ' · read-only'}
          {saved && <span className="success"> · {saved}</span>}
        </span>
        <a className="button ghost" href={downloadUrl(root, path)} download>
          Download
        </a>
        {file?.writable && (
          <button onClick={() => void save()} disabled={!dirty || busy}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        )}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------- a name (rename, new folder, new text file)

export function NameDialog({ title, label, initial, action, onClose, run }: { title: string; label: string; initial: string; action: string; onClose: () => void; run: (name: string) => Promise<void> }) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await run(name);
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <Dialog title={title} onClose={onClose}>
      <form className="form" onSubmit={submit}>
        <label>
          {label}
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            onFocus={(e) => {
              const dot = initial.lastIndexOf('.');
              e.target.setSelectionRange(0, dot > 0 ? dot : initial.length);
            }}
            spellCheck={false}
            autoComplete="off"
          />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy || !name.trim() || name === initial}>
            {busy ? 'Working…' : action}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------- copy or move

/** Picks a destination folder on any drive the person can write to, then copies or moves there. */
export function TransferDialog({ drives, from, items, onClose, onDone }: { drives: Drive[]; from: { root: string; path: string }; items: string[]; onClose: () => void; onDone: (message: string) => void }) {
  const targets = drives.filter((d) => d.connected && d.writable && d.access !== 'none');
  const [root, setRoot] = useState(targets.some((d) => d.id === from.root) ? from.root : (targets[0]?.id ?? ''));
  const [path, setPath] = useState(targets.some((d) => d.id === from.root) ? from.path : '');
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!root) return;
    setListing(null);
    api<Listing>(`/api/files/list?root=${root}&p=${b64(path)}`)
      .then((l) => {
        setListing(l);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, [root, path]);

  const sameFolder = root === from.root && path === from.path;
  const canWrite = listing?.access === 'write';
  const folders = (listing?.entries ?? []).filter((e) => e.type === 'dir').sort((a, b) => collator.compare(a.name, b.name));
  const parts = path ? path.split('/') : [];

  async function go(move: boolean) {
    setBusy(true);
    setError('');
    try {
      const res = await api<{ done: boolean; moved?: unknown[] }>('/api/files/transfer', {
        method: 'POST',
        body: { items: items.map((p) => ({ root: from.root, path: p })), destRoot: root, dest: path, move },
      });
      onDone(res.done ? `Moved ${items.length === 1 ? `"${baseName(items[0]!)}"` : `${items.length} items`}.` : `${move ? 'Moving' : 'Copying'} in the background; progress is shown below.`);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  if (!targets.length) {
    return (
      <Dialog title="Copy or move" onClose={onClose}>
        <p className="muted">You can't write anywhere yet. An admin can give you a folder to change.</p>
      </Dialog>
    );
  }

  return (
    <Dialog title={`Copy or move ${items.length === 1 ? `"${baseName(items[0]!)}"` : `${items.length} items`}`} onClose={onClose}>
      <div className="picker">
        <div className="segmented" role="group" aria-label="Drive">
          {targets.map((d) => (
            <button
              key={d.id}
              className={d.id === root ? 'on' : undefined}
              onClick={() => {
                setRoot(d.id);
                setPath('');
              }}
            >
              {d.name}
            </button>
          ))}
        </div>
        <nav className="crumbs small" aria-label="Destination folder">
          <button className="link" onClick={() => setPath('')}>
            {targets.find((d) => d.id === root)?.name}
          </button>
          {parts.map((part, i) => (
            <span key={i}>
              {' / '}
              <button className="link" onClick={() => setPath(parts.slice(0, i + 1).join('/'))}>
                {part}
              </button>
            </span>
          ))}
        </nav>
        <ul className="folder-list">
          {path && (
            <li>
              <button className="link muted" onClick={() => setPath(parentPath(path))}>
                ↑ Up
              </button>
            </li>
          )}
          {!listing && !error && <li className="muted small">Loading…</li>}
          {listing && !folders.length && <li className="muted small">No folders here.</li>}
          {folders.map((f) => {
            const p = joinPath(path, f.name);
            const inside = from.root === root && items.some((i) => p === i || p.startsWith(`${i}/`));
            return (
              <li key={f.name}>
                <button className="link" disabled={inside} onClick={() => setPath(p)}>
                  <FolderGlyph /> {f.name}
                </button>
              </li>
            );
          })}
        </ul>
      </div>
      {error && <p className="error">{error}</p>}
      {listing && !canWrite && <p className="muted small">You can't add anything to this folder.</p>}
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="ghost" disabled={busy || !canWrite || sameFolder} onClick={() => void go(false)}>
          Copy here
        </button>
        <button disabled={busy || !canWrite || sameFolder} onClick={() => void go(true)}>
          Move here
        </button>
      </div>
    </Dialog>
  );
}

export { FileGlyph, FolderGlyph } from '../glyphs';

// ---------------------------------------------------------------- trash

export function TrashDialog({ drives, isAdmin, onClose, onChanged }: { drives: Drive[]; isAdmin: boolean; onClose: () => void; onChanged: () => void }) {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [job, setJob] = useState<DeletionJob | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const driveName = (id: string) => drives.find((d) => d.id === id)?.name ?? id;

  const load = useCallback(() => {
    api<{ items: TrashItem[]; deleting: DeletionJob | null }>('/api/files/trash')
      .then((r) => {
        setItems(r.items);
        setJob(r.deleting);
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  // While something is being deleted for good, follow it every 2 s.
  const running = Boolean(job && !job.finishedAt);
  usePoll(load, running ? 2000 : 60_000);
  const busy = (id: string) => running && (job!.current?.id === id || job!.queue.includes(id));

  async function restore(item: TrashItem) {
    try {
      await api(`/api/files/trash/${item.id}/restore`, { method: 'POST', body: {} });
      load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <Dialog title="Trash" wide onClose={onClose}>
      <p className="muted small">
        Deleted items stay here for 30 days, then they are removed for good. {isAdmin ? 'You see what everyone deleted.' : 'You see what you deleted.'}
      </p>
      {error && <p className="error">{error}</p>}
      {job && (
        <div className={job.failed.length ? 'alerts bad' : 'alerts'} role="status">
          {running ? (
            <>
              <p>
                <strong>
                  Deleting for good: {job.done} of {job.total}
                </strong>
                {job.current && (
                  <>
                    {' '}
                    · now <span className="mono">{job.current.name}</span>
                  </>
                )}{' '}
                · {duration((Date.now() - job.startedAt) / 1000)}
              </p>
              <div className="usage-bar">
                <span className="usage-fill" style={{ width: `${job.total ? (job.done / job.total) * 100 : 0}%` }} />
              </div>
              <p className="muted small">Big folders with many small files take minutes. It carries on if you close this window.</p>
            </>
          ) : (
            <p>
              <strong>
                Deleted {job.done - job.failed.length} item{job.done - job.failed.length === 1 ? '' : 's'} for good
              </strong>{' '}
              in {duration(((job.finishedAt ?? Date.now()) - job.startedAt) / 1000)}.
              {job.failed.map((f) => (
                <span key={f.name} className="error">
                  {' '}
                  {f.name}: {f.error}.
                </span>
              ))}
            </p>
          )}
        </div>
      )}
      {items && !items.length && <p className="muted">The trash is empty.</p>}
      {items && items.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Was in</th>
                <th>Deleted</th>
                <th className="actions" />
              </tr>
            </thead>
            <tbody>
              {items.map((i) => (
                <tr key={i.id}>
                  <td>
                    <span className="name-cell">
                      {i.isDir ? <FolderGlyph /> : <FileGlyph />} <span className="ellipsis">{i.name}</span>
                    </span>
                    <span className="muted small">{i.isDir ? 'folder' : bytes(i.size)}</span>
                  </td>
                  <td className="small">
                    {driveName(i.root)} / {parentPath(i.original) || '—'}
                  </td>
                  <td className="small nowrap">
                    {ago(i.deletedAt)}
                    {isAdmin && ` by ${i.deletedBy}`}
                    <br />
                    <span className="muted">gone {dateTime.format(i.purgeAt)}</span>
                  </td>
                  <td className="actions nowrap">
                    {busy(i.id) ? (
                      <span className="muted small">{job!.current?.id === i.id ? 'deleting…' : 'waiting to be deleted'}</span>
                    ) : (
                      <button className="ghost" onClick={() => void restore(i)}>
                        Restore
                      </button>
                    )}
                    {isAdmin && !busy(i.id) && (
                      <button
                        className="ghost"
                        onClick={() =>
                          setConfirm({
                            title: 'Delete for good',
                            message: `"${i.name}" will be deleted for good. This cannot be undone.`,
                            confirmLabel: 'Delete for good',
                            danger: true,
                            typeToConfirm: i.name,
                            run: async (typed) => {
                              await api(`/api/files/trash/${i.id}/delete`, { method: 'POST', body: { confirm: typed } });
                              load();
                            },
                          })
                        }
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {isAdmin && items && items.some((i) => !busy(i.id)) && (
        <div className="dialog-actions">
          <button
            className="danger"
            onClick={() =>
              setConfirm({
                title: 'Empty the trash',
                message: `All ${items.length} items in the trash, from every drive and person, will be deleted for good. Big folders take a while; you can follow it here.`,
                confirmLabel: 'Empty trash',
                danger: true,
                typeToConfirm: 'empty trash',
                run: async (typed) => {
                  await api('/api/files/trash/empty', { method: 'POST', body: { confirm: typed } });
                  load();
                },
              })
            }
          >
            Empty trash…
          </button>
        </div>
      )}
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
    </Dialog>
  );
}

// ---------------------------------------------------------------- sharing (admins)

interface Sharing {
  root: string;
  usesPolicy: boolean;
  writable: boolean;
  rules: Array<{ path: string; read: string[]; write: string[]; otherNames: string[] }>;
  users: Array<{ username: string; displayName: string; isAdmin: boolean; elementsName: string | null }>;
  policy: { error: string | null; names: string[] } | null;
}

export function SharingDialog({ drive, path, onClose }: { drive: Drive; path: string; onClose: () => void }) {
  const [data, setData] = useState<Sharing | null>(null);
  const [editing, setEditing] = useState(path);
  const [read, setRead] = useState<Set<string>>(new Set());
  const [write, setWrite] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api<Sharing>(`/api/files/sharing?root=${drive.id}`)
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, [drive.id]);
  useEffect(load, [load]);

  useEffect(() => {
    if (!data) return;
    const key = editing.normalize('NFC').toLowerCase();
    const rule = data.rules.find((r) => r.path.normalize('NFC').toLowerCase() === key);
    setWrite(new Set(rule?.write ?? []));
    setRead(new Set([...(rule?.read ?? []), ...(rule?.write ?? [])]));
  }, [data, editing]);

  const toggle = (set: Set<string>, setter: (s: Set<string>) => void, who: string, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(who);
    else next.delete(who);
    setter(next);
  };

  async function save() {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const body = { root: drive.id, path: editing, read: wholeElements ? [...write] : [...read], write: [...write] };
      await api('/api/files/sharing', { method: 'PUT', body });
      setNotice(data?.usesPolicy ? "Saved, and written to Charlie's policy.json (Charlie picks it up within seconds)." : 'Saved.');
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const wholeElements = Boolean(data?.usesPolicy && !editing);
  const who = [{ username: '*', displayName: 'Everyone (admins and family)', isAdmin: false, elementsName: '*' }, ...(data?.users ?? [])];
  const label = (p: string) => (p ? p : `the whole drive`);

  return (
    <Dialog title={`Sharing on ${drive.name}`} wide onClose={onClose}>
      <p className="muted small">
        Admins can open everything. Everyone else sees only what is shared with them; the most specific folder rule wins, and folders above a shared folder show only its name.
        {data?.usesPolicy && " On Elements, who can see a folder is Charlie's policy.json, so Charlie's Elements agent follows the same rules. Who can change things is kept in Berlina."}
      </p>
      {data?.policy?.error && <p className="error">{data.policy.error}</p>}
      {error && <p className="error">{error}</p>}
      {data && (
        <>
          <div className="share-edit card">
            <h3>
              {editing ? <span className="mono">{editing}</span> : 'The whole drive'}
              {editing !== path && (
                <button className="link small" onClick={() => setEditing(path)}>
                  {' '}
                  (back to this folder)
                </button>
              )}
            </h3>
            {wholeElements && (
              <p className="muted small">
                Charlie only shares named folders, so for the whole Elements drive you can only choose who <strong>can change</strong> everything (kept in Berlina, and it also covers top-level folders made later). They still need each folder shared to see it in Charlie.
              </p>
            )}
            {(
              <table>
                <thead>
                  <tr>
                    <th>Person</th>
                    {!wholeElements && <th>Can see</th>}
                    {data.writable && <th>Can change</th>}
                  </tr>
                </thead>
                <tbody>
                  {who.map((u) => {
                    const noName = data.usesPolicy && !wholeElements && u.username !== '*' && !u.elementsName;
                    return (
                      <tr key={u.username}>
                        <td>
                          {u.displayName}
                          {u.isAdmin && <span className="muted small"> · admin, sees everything in Berlina</span>}
                          {noName && <span className="muted small"> · needs a Charlie name (People page)</span>}
                          {data.usesPolicy && u.elementsName && u.username !== '*' && <span className="muted small"> · Charlie: {u.elementsName}</span>}
                        </td>
                        {!wholeElements && <td>
                          <input
                            type="checkbox"
                            aria-label={`${u.displayName} can see`}
                            checked={read.has(u.username) || write.has(u.username)}
                            disabled={write.has(u.username) || noName}
                            onChange={(e) => toggle(read, setRead, u.username, e.target.checked)}
                          />
                        </td>}
                        {data.writable && (
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`${u.displayName} can change`}
                              checked={write.has(u.username)}
                              disabled={noName}
                              onChange={(e) => toggle(write, setWrite, u.username, e.target.checked)}
                            />
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            {notice && <p className="success small">{notice}</p>}
            {(
              <div className="dialog-actions">
                <button onClick={() => void save()} disabled={busy}>
                  {busy ? 'Saving…' : `Save for ${label(editing)}`}
                </button>
              </div>
            )}
          </div>

          <h3>All rules on {drive.name}</h3>
          {!data.rules.length && <p className="muted small">Nothing is shared on this drive yet: only admins can open it.</p>}
          {data.rules.length > 0 && (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Folder</th>
                    <th>Can see</th>
                    <th>Can change</th>
                  </tr>
                </thead>
                <tbody>
                  {data.rules.map((r) => {
                    const name = (u: string) => (u === '*' ? 'everyone' : (data.users.find((x) => x.username === u)?.displayName ?? u));
                    const seeing = [...new Set([...r.read, ...r.write])].map(name);
                    return (
                      <tr key={r.path}>
                        <td>
                          <button className="link" onClick={() => setEditing(r.path)}>
                            {label(r.path)}
                          </button>
                        </td>
                        <td className="small">
                          {seeing.join(', ') || <span className="muted">nobody</span>}
                          {r.otherNames.length > 0 && <span className="muted"> · in Charlie only: {r.otherNames.join(', ')}</span>}
                        </td>
                        <td className="small">{r.write.map(name).join(', ') || <span className="muted">—</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </Dialog>
  );
}
