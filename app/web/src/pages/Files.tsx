import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { api, type Me } from '../api';
import { ConfirmDialog, usePoll, type ConfirmRequest } from '../components';
import { b64, collator, downloadUrl, folderPhotos, hasPreview, joinPath, kindOf, previewUrl, type Drive, type Entry, type Job, type Listing } from '../files';
import { ago, bytes, dateTime } from '../format';
import { refreshTransfers } from '../TransfersDrawer';
import { enqueue, onUploadFinished } from '../uploads';
import { FileGlyph, FolderGlyph, Thumb } from '../glyphs';
import { NameDialog, PreviewDialog, SharingDialog, TransferDialog, TrashDialog } from './FileDialogs';
import { PhotoViewer } from './PhotoViewer';
import { ShareDialog } from './ShareLinks';

type Sort = 'name' | 'size' | 'mtime';
type Modal =
  | { kind: 'preview'; entry: Entry }
  | { kind: 'photo'; start: number }
  | { kind: 'rename'; entry: Entry }
  | { kind: 'mkdir' }
  | { kind: 'newfile' }
  | { kind: 'transfer'; names: string[] }
  | { kind: 'trash' }
  | { kind: 'sharing' }
  | { kind: 'share-link'; entries: Entry[] }
  | null;

function readLocation(): { root: string; path: string } {
  const q = new URLSearchParams(window.location.search);
  return { root: q.get('root') ?? '', path: q.get('path') ?? '' };
}

function storedView(): 'list' | 'grid' {
  try {
    return localStorage.getItem('berlina.files.view') === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

/** Files from a drop: folders are walked, and each file keeps its path below the dropped folder. */
async function droppedFiles(e: DragEvent): Promise<Array<{ file: File; rel: string }>> {
  const out: Array<{ file: File; rel: string }> = [];
  const entries = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry?.()).filter((x): x is FileSystemEntry => Boolean(x));
  if (!entries.length) return [...e.dataTransfer.files].map((file) => ({ file, rel: file.name }));
  const walk = async (entry: FileSystemEntry): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
      out.push({ file, rel: entry.fullPath.replace(/^\/+/, '') });
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child);
      }
    }
  };
  for (const entry of entries) await walk(entry);
  return out;
}

export function Files({ me }: { me: Me }) {
  const [drives, setDrives] = useState<Drive[] | null>(null);
  const [loc, setLoc] = useState(readLocation);
  const [listing, setListing] = useState<Listing | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ by: Sort; desc: boolean }>({ by: 'name', desc: false });
  const [filter, setFilter] = useState('');
  const [view, setView] = useState<'list' | 'grid'>(storedView);
  const [modal, setModal] = useState<Modal>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [dragging, setDragging] = useState(false);
  const [jobs, setJobs] = useState<Job[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const drive = drives?.find((d) => d.id === loc.root) ?? null;
  const root = drive?.id ?? '';
  const path = drive ? loc.path : '';
  const photoSource = useMemo(() => folderPhotos(root, path), [root, path]);

  const go = useCallback((rootId: string, p: string) => {
    window.history.pushState(null, '', `/files?root=${encodeURIComponent(rootId)}${p ? `&path=${encodeURIComponent(p)}` : ''}`);
    setLoc({ root: rootId, path: p });
  }, []);

  useEffect(() => {
    const onPop = () => setLoc(readLocation());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const loadDrives = useCallback(() => {
    api<{ roots: Drive[] }>('/api/files/roots')
      .then((r) => setDrives(r.roots))
      .catch((e: Error) => setError(e.message));
  }, []);
  useEffect(loadDrives, [loadDrives]);

  // Without a drive in the address, open the first one.
  useEffect(() => {
    if (drives?.length && !drives.some((d) => d.id === loc.root)) {
      window.history.replaceState(null, '', `/files?root=${drives[0]!.id}`);
      setLoc({ root: drives[0]!.id, path: '' });
    }
  }, [drives, loc.root]);

  const load = useCallback(() => {
    if (!root) return;
    api<Listing>(`/api/files/list?root=${root}&p=${b64(path)}`)
      .then((l) => {
        setListing(l);
        setError('');
      })
      .catch((e: Error) => {
        setListing(null);
        setError(e.message);
      });
  }, [root, path]);

  useEffect(() => {
    setListing(null);
    setSelected(new Set());
    setFilter('');
    load();
  }, [load]);

  // Reload when an upload into this folder (or below it) finishes.
  useEffect(
    () =>
      onUploadFinished((u) => {
        if (u.root === root) load();
        loadDrives();
      }),
    [root, path, load, loadDrives],
  );

  const loadJobs = useCallback(() => {
    api<{ jobs: Job[] }>('/api/files/jobs')
      .then((r) => {
        setJobs((before) => {
          if (before.some((b) => b.state === 'running' && r.jobs.find((j) => j.id === b.id)?.state !== 'running')) {
            load();
            loadDrives();
          }
          return r.jobs;
        });
      })
      .catch(() => {});
  }, [load, loadDrives]);
  const running = jobs.some((j) => j.state === 'running');
  usePoll(loadJobs, running ? 2000 : 30_000);

  // Right after moving to another folder the old listing is still in state for one render: never combine its
  // names with the new path (that asked the server for thumbnails that don't exist).
  const current = listing && listing.root === root && listing.path === path.replace(/^\/+|\/+$/g, '') ? listing : null;

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = (current?.entries ?? []).filter((e) => !f || e.name.toLowerCase().includes(f));
    const dir = sort.desc ? -1 : 1;
    return list.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
      const by = sort.by === 'size' ? (a.size ?? 0) - (b.size ?? 0) : sort.by === 'mtime' ? a.mtime - b.mtime : 0;
      return (by || collator.compare(a.name, b.name)) * dir;
    });
  }, [current, filter, sort]);

  // Photos in the order shown: the viewer moves through these.
  const photos = useMemo(() => shown.filter(hasPreview), [shown]);

  const canWrite = listing?.access === 'write';
  const chosen = shown.filter((e) => selected.has(e.name));
  const chosenWritable = chosen.length > 0 && chosen.every((e) => e.access === 'write');
  const parts = path ? path.split('/') : [];

  const flash = (message: string) => {
    setNotice(message);
    window.setTimeout(() => setNotice((n) => (n === message ? '' : n)), 6000);
  };

  function startUploads(files: Array<{ file: File; rel: string }>) {
    if (!canWrite) {
      setError("You can't add files to this folder.");
      return;
    }
    const n = enqueue(root, path, files);
    if (n) flash(`Uploading ${n} file${n === 1 ? '' : 's'}…`);
  }

  function openEntry(e: Entry) {
    if (e.type === 'dir') go(root, joinPath(path, e.name));
    else if (hasPreview(e)) setModal({ kind: 'photo', start: Math.max(0, photos.indexOf(e)) });
    else setModal({ kind: 'preview', entry: e });
  }

  function toggle(name: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(name);
    else next.delete(name);
    setSelected(next);
  }

  const chosenReadable = chosen.length > 0 && chosen.every((e) => e.access === 'read' || e.access === 'write');

  // Several items: the list goes in a POST (it can be too long for a URL), then the browser downloads the zip.
  async function zipChosen() {
    const names = chosen.map((e) => e.name);
    try {
      setError('');
      const { url } = await api<{ url: string }>('/api/files/zip', { method: 'POST', body: { root, folder: path, names } });
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      document.body.append(a);
      a.click();
      a.remove();
      flash(`Downloading ${names.length} items as one zip…`);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  function trashChosen() {
    const names = chosen.map((e) => e.name);
    setConfirm({
      title: names.length === 1 ? `Delete "${names[0]}"` : `Delete ${names.length} items`,
      message: `${names.length === 1 ? 'It goes' : 'They go'} to the trash, where ${names.length === 1 ? 'it' : 'they'} can be restored for 30 days.`,
      confirmLabel: 'Move to trash',
      danger: true,
      run: async () => {
        await api('/api/files/trash', { method: 'POST', body: { root, paths: names.map((n) => joinPath(path, n)) } });
        setSelected(new Set());
        flash(`Moved ${names.length === 1 ? `"${names[0]}"` : `${names.length} items`} to the trash.`);
        load();
      },
    });
  }

  const sortBy = (by: Sort) => setSort((s) => ({ by, desc: s.by === by ? !s.desc : by !== 'name' }));
  const arrow = (by: Sort) => (sort.by === by ? (sort.desc ? ' ↓' : ' ↑') : '');

  if (drives && !drives.length) {
    return (
      <>
        <h1>Files</h1>
        <p className="muted">Nothing is shared with you yet. Ask an admin to share a folder.</p>
      </>
    );
  }

  return (
    <div
      className={dragging ? 'files dragging' : 'files'}
      onDragOver={(e) => {
        if (!canWrite || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={(e) => {
        if (!canWrite) return;
        e.preventDefault();
        setDragging(false);
        void droppedFiles(e).then(startUploads, (err: Error) => setError(err.message));
      }}
    >
      <div className="title-row">
        <h1>Files</h1>
        <div className="row-gap">
          <button className="ghost" onClick={() => setModal({ kind: 'trash' })}>
            Trash
          </button>
          {me.isAdmin && drive && (
            <button className="ghost" onClick={() => setModal({ kind: 'sharing' })}>
              Sharing
            </button>
          )}
        </div>
      </div>

      {drives && (
        <div className="drive-tabs" role="tablist" aria-label="Drives">
          {drives.map((d) => (
            <button key={d.id} role="tab" aria-selected={d.id === root} className={d.id === root ? 'drive-tab on' : 'drive-tab'} onClick={() => go(d.id, '')}>
              <strong>{d.name}</strong>
              <span className="small muted">
                {!d.connected ? 'not connected' : d.free != null ? `${bytes(d.free)} free` : ''}
                {d.connected && !d.writable && ' · read-only'}
              </span>
            </button>
          ))}
        </div>
      )}

      <nav className="crumbs" aria-label="Folder">
        <button className="link" onClick={() => go(root, '')}>
          {drive?.name ?? '…'}
        </button>
        {parts.map((part, i) => (
          <span key={i}>
            <span className="muted"> / </span>
            <button className="link" onClick={() => go(root, parts.slice(0, i + 1).join('/'))} aria-current={i === parts.length - 1 ? 'page' : undefined}>
              {part}
            </button>
          </span>
        ))}
        {listing && listing.access !== 'write' && <span className="badge">{listing.access === 'list' ? 'names only' : 'read-only'}</span>}
      </nav>

      <div className="toolbar">
        {canWrite && (
          <>
            <button onClick={() => fileInput.current?.click()}>Upload files</button>
            <button className="ghost" onClick={() => folderInput.current?.click()}>
              Upload folder
            </button>
            <button className="ghost" onClick={() => setModal({ kind: 'mkdir' })}>
              New folder
            </button>
            <button className="ghost" onClick={() => setModal({ kind: 'newfile' })}>
              New text file
            </button>
          </>
        )}
        <input className="search" type="search" placeholder="Filter this folder" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter this folder" />
        <div className="segmented" role="group" aria-label="View">
          {(['list', 'grid'] as const).map((v) => (
            <button
              key={v}
              className={view === v ? 'on' : undefined}
              onClick={() => {
                setView(v);
                try {
                  localStorage.setItem('berlina.files.view', v);
                } catch {
                  /* private window */
                }
              }}
            >
              {v === 'list' ? 'List' : 'Grid'}
            </button>
          ))}
        </div>
        <button className="ghost" onClick={load}>
          Refresh
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            startUploads([...(e.target.files ?? [])].map((file) => ({ file, rel: file.name })));
            e.target.value = '';
          }}
        />
        <input
          ref={folderInput}
          type="file"
          multiple
          hidden
          {...({ webkitdirectory: '' } as object)}
          onChange={(e) => {
            startUploads([...(e.target.files ?? [])].map((file) => ({ file, rel: file.webkitRelativePath || file.name })));
            e.target.value = '';
          }}
        />
      </div>

      {chosen.length > 0 && (
        <div className="selection-bar" role="region" aria-label="Selected items">
          <span>
            <strong>{chosen.length}</strong> selected
          </span>
          {chosen.length === 1 && (
            <a className="button ghost" href={downloadUrl(root, joinPath(path, chosen[0]!.name))} download>
              {chosen[0]!.type === 'dir' ? 'Download as zip' : 'Download'}
            </a>
          )}
          {chosen.length > 1 && chosenReadable && (
            <button className="ghost" onClick={() => void zipChosen()}>
              Download as zip
            </button>
          )}
          {chosen.length === 1 && chosenWritable && (
            <button className="ghost" onClick={() => setModal({ kind: 'rename', entry: chosen[0]! })}>
              Rename
            </button>
          )}
          {listing?.access !== 'list' && (
            <button className="ghost" onClick={() => setModal({ kind: 'transfer', names: chosen.map((e) => e.name) })}>
              Copy or move
            </button>
          )}
          {chosenReadable && (
            <button className="ghost" onClick={() => setModal({ kind: 'share-link', entries: chosen })}>
              Share link
            </button>
          )}
          {chosenWritable && (
            <button className="ghost danger-text" onClick={trashChosen}>
              Delete
            </button>
          )}
          <button className="link small" onClick={() => setSelected(new Set())}>
            Clear
          </button>
        </div>
      )}

      {notice && <p className="success">{notice}</p>}
      {error && <p className="error">{error}</p>}
      {!listing && !error && <p className="muted">Loading…</p>}
      {listing?.truncated && <p className="muted small">This folder is very large; only the first 20,000 items are shown.</p>}

      {current && view === 'list' && (
        <div className="table-wrap">
          <table className="files-table">
            <thead>
              <tr>
                <th className="check">
                  <input
                    type="checkbox"
                    aria-label="Select all"
                    checked={shown.length > 0 && chosen.length === shown.length}
                    onChange={(e) => setSelected(e.target.checked ? new Set(shown.map((x) => x.name)) : new Set())}
                  />
                </th>
                <th>
                  <button className="link" onClick={() => sortBy('name')}>
                    Name{arrow('name')}
                  </button>
                </th>
                <th className="num">
                  <button className="link" onClick={() => sortBy('size')}>
                    Size{arrow('size')}
                  </button>
                </th>
                <th className="when">
                  <button className="link" onClick={() => sortBy('mtime')}>
                    Changed{arrow('mtime')}
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((e) => (
                <tr key={e.name} className={selected.has(e.name) ? 'picked' : undefined}>
                  <td className="check">
                    <input type="checkbox" aria-label={`Select ${e.name}`} checked={selected.has(e.name)} onChange={(ev) => toggle(e.name, ev.target.checked)} />
                  </td>
                  <td>
                    <button className="link name-cell" onClick={() => openEntry(e)} title={e.name}>
                      {e.type === 'dir' ? <FolderGlyph /> : <FileGlyph />}
                      <span className="ellipsis">{e.name}</span>
                      {e.link && <span className="muted small">↪</span>}
                    </button>
                  </td>
                  <td className="num small nowrap">{e.type === 'dir' ? '' : bytes(e.size)}</td>
                  <td className="when small nowrap muted" title={dateTime.format(e.mtime)}>
                    {ago(e.mtime)}
                  </td>
                </tr>
              ))}
              {!shown.length && (
                <tr>
                  <td colSpan={4} className="muted">
                    {filter ? 'Nothing here matches the filter.' : canWrite ? 'This folder is empty. Drop files here to upload them.' : 'This folder is empty.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {current && view === 'grid' && (
        <div className="file-grid">
          {shown.map((e) => {
            const kind = kindOf(e);
            return (
              <div key={e.name} className={selected.has(e.name) ? 'file-tile picked' : 'file-tile'}>
                <input type="checkbox" aria-label={`Select ${e.name}`} checked={selected.has(e.name)} onChange={(ev) => toggle(e.name, ev.target.checked)} />
                <button className="tile-open" onClick={() => openEntry(e)} title={e.name}>
                  <span className="tile-art">
                    {hasPreview(e) ? (
                      <Thumb src={previewUrl(root, joinPath(path, e.name), e, 'thumb')} />
                    ) : kind === 'image' && (e.size ?? 0) < 15 * 1024 * 1024 ? (
                      <img src={downloadUrl(root, joinPath(path, e.name), true)} alt="" loading="lazy" />
                    ) : e.type === 'dir' ? (
                      <FolderGlyph />
                    ) : (
                      <FileGlyph />
                    )}
                  </span>
                  <span className="tile-name">{e.name}</span>
                  <span className="muted small">{e.type === 'dir' ? 'folder' : bytes(e.size)}</span>
                </button>
              </div>
            );
          })}
          {!shown.length && <p className="muted">{filter ? 'Nothing here matches the filter.' : 'This folder is empty.'}</p>}
        </div>
      )}


      {modal?.kind === 'photo' && photos.length > 0 && (
        <PhotoViewer source={photoSource} photos={photos} start={Math.min(modal.start, photos.length - 1)} onClose={() => setModal(null)} />
      )}
      {modal?.kind === 'preview' && (
        <PreviewDialog root={root} path={joinPath(path, modal.entry.name)} entry={modal.entry} onClose={() => setModal(null)} onSaved={load} />
      )}
      {modal?.kind === 'rename' && (
        <NameDialog
          title={`Rename "${modal.entry.name}"`}
          label="New name"
          initial={modal.entry.name}
          action="Rename"
          onClose={() => setModal(null)}
          run={async (name) => {
            await api('/api/files/rename', { method: 'POST', body: { root, path: joinPath(path, modal.entry.name), name } });
            setSelected(new Set());
            load();
          }}
        />
      )}
      {modal?.kind === 'mkdir' && (
        <NameDialog
          title="New folder"
          label="Name"
          initial=""
          action="Create"
          onClose={() => setModal(null)}
          run={async (name) => {
            await api('/api/files/mkdir', { method: 'POST', body: { root, path, name } });
            load();
          }}
        />
      )}
      {modal?.kind === 'newfile' && (
        <NameDialog
          title="New text file"
          label="Name"
          initial="notes.txt"
          action="Create"
          onClose={() => setModal(null)}
          run={async (name) => {
            await api('/api/files/text', { method: 'PUT', body: { root, path: joinPath(path, name), text: '' } });
            load();
            setModal({ kind: 'preview', entry: { name, type: 'file', size: 0, mtime: Date.now(), access: 'write' } });
          }}
        />
      )}
      {modal?.kind === 'transfer' && (
        <TransferDialog
          drives={drives ?? []}
          from={{ root, path }}
          items={modal.names.map((n) => joinPath(path, n))}
          onClose={() => setModal(null)}
          onDone={(message) => {
            flash(message);
            setSelected(new Set());
            load();
            loadJobs();
            refreshTransfers();
          }}
        />
      )}
      {modal?.kind === 'trash' && <TrashDialog drives={drives ?? []} isAdmin={me.isAdmin} onClose={() => setModal(null)} onChanged={load} />}
      {modal?.kind === 'sharing' && drive && <SharingDialog drive={drive} path={path} onClose={() => setModal(null)} />}
      {modal?.kind === 'share-link' && <ShareDialog root={root} folder={path} entries={modal.entries} onClose={() => setModal(null)} />}
      {confirm && <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />}
    </div>
  );
}

