import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { api, type Me } from '../api';
import { ConfirmDialog, Menu, usePoll, type ConfirmRequest, type MenuItem } from '../components';
import { b64, collator, downloadUrl, folderPhotos, hasPreview, joinPath, kindOf, previewUrl, type Drive, type Entry, type Job, type Listing } from '../files';
import { ago, bytes, dateTime } from '../format';
import { refreshTransfers } from '../TransfersDrawer';
import { enqueue, onUploadFinished } from '../uploads';
import { CloseGlyph, DownloadGlyph, FileGlyph, FolderGlyph, GridGlyph, LinkGlyph, ListGlyph, MoreGlyph, RefreshGlyph, Thumb } from '../glyphs';
import { NameDialog, PreviewDialog, SharingDialog, TransferDialog, TrashDialog } from './FileDialogs';
import { PhotoViewer } from './PhotoViewer';
import { ShareDialog } from './ShareLinks';

type Sort = 'name' | 'size' | 'mtime';

/** Zips above this size are confirmed before they start. */
const BIG_ZIP = 2 * 1024 ** 3;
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

/** Phones and tablets: tap targets get big, and choosing items is a mode (like the Photos and Files apps). */
function useTouch(): boolean {
  const query = '(pointer: coarse), (max-width: 640px)';
  const [touch, setTouch] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const m = window.matchMedia?.(query);
    if (!m) return;
    const on = () => setTouch(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return touch;
}

/**
 * Press and hold on a touch screen (half a second, without moving) starts choosing items. The tap that ends
 * the press is swallowed so the item doesn't also open.
 */
function useLongPress(onLong: (name: string) => void) {
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const clear = () => {
    if (timer.current != null) window.clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  };
  return {
    /** True once, right after a long press: the click that follows it should do nothing. */
    swallow: () => {
      const f = fired.current;
      fired.current = false;
      return f;
    },
    bind: (name: string) => ({
      onPointerDown: (e: ReactPointerEvent) => {
        if (e.pointerType === 'mouse' || (e.target as Element).closest('.pick-hit')) return;
        fired.current = false;
        start.current = { x: e.clientX, y: e.clientY };
        timer.current = window.setTimeout(() => {
          fired.current = true;
          clear();
          navigator.vibrate?.(15);
          onLong(name);
        }, 500);
      },
      onPointerMove: (e: ReactPointerEvent) => {
        if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) clear();
      },
      onPointerUp: clear,
      onPointerCancel: clear,
      onContextMenu: (e: ReactMouseEvent) => {
        if (timer.current != null || fired.current) e.preventDefault();
      },
    }),
  };
}

/** Is the pointer in a text field (where keys type rather than act on the list)? */
const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) && !(el as HTMLInputElement).classList.contains('pick');

/** The item (row or tile) under a point, by its data-index. */
function indexAt(x: number, y: number): number | null {
  const el = document.elementFromPoint(x, y)?.closest('[data-index]');
  return el ? Number(el.getAttribute('data-index')) : null;
}

/** The next click is part of a drag that already did its work: swallow it (also stops a label ticking its box). */
function swallowNextClick() {
  const stop = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('click', stop, { capture: true, once: true });
  window.setTimeout(() => window.removeEventListener('click', stop, { capture: true }), 600);
}

type Drag =
  | { mode: 'paint'; anchor: number; last: number; on: boolean; base: Set<string>; x: number; y: number; touch: boolean }
  | { mode: 'band'; sx: number; sy: number; x: number; y: number; base: Set<string>; moved: boolean; additive: boolean };

/**
 * Drag to choose several items, on every device (added 2026-12-04):
 * - from a check (mouse, or finger while choosing): every item passed takes the state the first one got. It is a
 *   range from where the drag started, so going back puts items back as they were;
 * - with a mouse from empty space (or a row's size/date): a box; what it touches is chosen (with ⌘/Ctrl/Shift
 *   added to what was chosen). A click there without dragging chooses just that row, or clears.
 * Near the top or bottom edge the page scrolls by itself.
 */
function useDragSelect(names: () => string[], selected: () => Set<string>, setSelected: (s: Set<string>) => void, onStart: () => void) {
  const drag = useRef<Drag | null>(null);
  const anchor = useRef<number | null>(null);
  const [band, setBand] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const raf = useRef<number | null>(null);

  const paintTo = (d: Extract<Drag, { mode: 'paint' }>, i: number) => {
    const list = names();
    const next = new Set(d.base);
    for (let k = Math.min(d.anchor, i); k <= Math.max(d.anchor, i); k++) {
      const n = list[k];
      if (n === undefined) continue;
      if (d.on) next.add(n);
      else next.delete(n);
    }
    setSelected(next);
  };

  const bandUpdate = (d: Extract<Drag, { mode: 'band' }>) => {
    const left = Math.min(d.sx, d.x + window.scrollX);
    const top = Math.min(d.sy, d.y + window.scrollY);
    const right = Math.max(d.sx, d.x + window.scrollX);
    const bottom = Math.max(d.sy, d.y + window.scrollY);
    setBand({ x: left - window.scrollX, y: top - window.scrollY, w: right - left, h: bottom - top });
    const list = names();
    const next = new Set(d.additive ? d.base : []);
    for (const el of document.querySelectorAll('[data-index]')) {
      const r = el.getBoundingClientRect();
      const t = r.top + window.scrollY;
      const l = r.left + window.scrollX;
      if (l < right && l + r.width > left && t < bottom && t + r.height > top) {
        const n = list[Number(el.getAttribute('data-index'))];
        if (n !== undefined) next.add(n);
      }
    }
    setSelected(next);
  };

  const follow = () => {
    const d = drag.current;
    if (!d) return;
    if (d.mode === 'paint') {
      const i = indexAt(d.x, d.y);
      if (i != null && i !== d.last) {
        d.last = i;
        if (d.touch) navigator.vibrate?.(5);
        paintTo(d, i);
      }
    } else if (d.moved) bandUpdate(d);
  };

  // Scrolls while the pointer is near the top or bottom (above the bottom sheet on phones).
  const autoScroll = () => {
    raf.current = null;
    const d = drag.current;
    if (!d) return;
    const sheet = document.querySelector('.selection-bar.sheet');
    const bottomEdge = (sheet ? sheet.getBoundingClientRect().top : window.innerHeight) - 56;
    const topEdge = 56;
    const speed = d.y < topEdge ? -Math.min(24, (topEdge - d.y) / 2) : d.y > bottomEdge ? Math.min(24, (d.y - bottomEdge) / 2) : 0;
    if (!speed) return;
    window.scrollBy(0, speed);
    follow();
    raf.current = requestAnimationFrame(autoScroll);
  };

  useEffect(() => {
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      d.x = e.clientX;
      d.y = e.clientY;
      if (d.mode === 'band' && !d.moved) {
        if (Math.hypot(e.clientX + window.scrollX - d.sx, e.clientY + window.scrollY - d.sy) < 6) return;
        d.moved = true;
      }
      follow();
      if (raf.current == null) raf.current = requestAnimationFrame(autoScroll);
    };
    const up = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      drag.current = null;
      if (raf.current != null) cancelAnimationFrame(raf.current);
      raf.current = null;
      setBand(null);
      // The click that ends a paint would make the check's label tick its box again: swallow it. Armed here, at
      // the end, so a long press (the click comes late) is covered too.
      if (d.mode === 'paint') swallowNextClick();
      if (d.mode === 'band') {
        if (d.moved) swallowNextClick();
        else if (e.type === 'pointerup') {
          // A plain click on a row's empty part chooses that row (⌘/Ctrl adds or removes it); elsewhere it clears.
          const i = indexAt(e.clientX, e.clientY);
          const n = i == null ? undefined : names()[i];
          if (n === undefined) {
            if (!d.additive) setSelected(new Set());
          } else if (e.metaKey || e.ctrlKey) {
            const next = new Set(d.base);
            if (next.has(n)) next.delete(n);
            else next.add(n);
            setSelected(next);
            anchor.current = i;
          } else if (e.shiftKey && anchor.current != null) {
            const list = names();
            const next = new Set(d.base);
            for (let k = Math.min(anchor.current, i!); k <= Math.max(anchor.current, i!); k++) next.add(list[k]!);
            setSelected(next);
          } else {
            setSelected(new Set([n]));
            anchor.current = i;
          }
        }
      }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    band,
    anchor,
    /** On an item's check: start painting (or, with Shift, choose the range from the last one). */
    onCheckDown: (i: number) => (e: ReactPointerEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      e.preventDefault();
      onStart();
      const list = names();
      const base = new Set(selected());
      if (e.shiftKey && anchor.current != null) {
        for (let k = Math.min(anchor.current, i); k <= Math.max(anchor.current, i); k++) base.add(list[k]!);
        setSelected(base);
        swallowNextClick();
        return;
      }
      anchor.current = i;
      const d: Drag = { mode: 'paint', anchor: i, last: i, on: !base.has(list[i]!), base, x: e.clientX, y: e.clientY, touch: e.pointerType !== 'mouse' };
      drag.current = d;
      paintTo(d, i);
    },
    /** On the list's background (mouse only): start a box. Buttons, links and checks keep their own behaviour. */
    onBackgroundDown: (e: ReactPointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0) return;
      if ((e.target as Element).closest('button, a, input, label, select, textarea, [role="menu"]')) return;
      e.preventDefault(); // no text selection while drawing the box
      (document.activeElement as HTMLElement | null)?.blur?.(); // so the keyboard shortcuts work afterwards
      const additive = e.metaKey || e.ctrlKey || e.shiftKey;
      drag.current = { mode: 'band', sx: e.clientX + window.scrollX, sy: e.clientY + window.scrollY, x: e.clientX, y: e.clientY, base: new Set(selected()), moved: false, additive };
    },
  };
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
  const [picking, setPicking] = useState(false);
  const [preparing, setPreparing] = useState(false);
  /** The item the keyboard is on (↑/↓, Space, Enter), by its place in the list shown. */
  const [cursor, setCursor] = useState<number | null>(null);
  const touch = useTouch();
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
    setPicking(false);
    setFilter('');
    setCursor(null);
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
  // On a touch screen, choosing is a mode: rows show big round checks, and a tap chooses instead of opening.
  const choosing = touch && (picking || chosen.length > 0);
  const endChoosing = () => {
    setSelected(new Set());
    setPicking(false);
  };
  const press = useLongPress((name) => {
    setPicking(true);
    setSelected((s) => new Set(s).add(name));
  });
  const chosenWritable = chosen.length > 0 && chosen.every((e) => e.access === 'write');
  const shownRef = useRef(shown);
  shownRef.current = shown;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const drag = useDragSelect(
    () => shownRef.current.map((e) => e.name),
    () => selectedRef.current,
    setSelected,
    () => touch && setPicking(true),
  );
  const chosenSize = chosen.reduce((sum, e) => sum + (e.type === 'dir' ? 0 : (e.size ?? 0)), 0);
  const chosenDirs = chosen.some((e) => e.type === 'dir');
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

  function openEntry(e: Entry, ev?: ReactMouseEvent) {
    if (press.swallow()) return;
    if (choosing) {
      toggle(e.name, !selected.has(e.name));
      return;
    }
    // Like Finder: ⌘/Ctrl-click adds or removes an item, Shift-click chooses the range from the last one.
    const i = shown.indexOf(e);
    if (ev && (ev.metaKey || ev.ctrlKey)) {
      toggle(e.name, !selected.has(e.name));
      drag.anchor.current = i;
      return;
    }
    if (ev?.shiftKey && drag.anchor.current != null) {
      const next = new Set(selected);
      for (let k = Math.min(drag.anchor.current, i); k <= Math.max(drag.anchor.current, i); k++) next.add(shown[k]!.name);
      setSelected(next);
      return;
    }
    if (e.type === 'dir') go(root, joinPath(path, e.name));
    else if (hasPreview(e)) setModal({ kind: 'photo', start: Math.max(0, photos.indexOf(e)) });
    else setModal({ kind: 'preview', entry: e });
  }

  function toggle(name: string, on: boolean) {
    setSelected((before) => {
      const next = new Set(before);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  }


  // Folders and several items: the list goes in a POST (it can be too long for a URL). The server walks it
  // first and refuses a selection that is too big for one zip, so the error shows here instead of as a broken
  // download. Then the browser downloads the zip. A big zip is confirmed first: on a phone it fills the storage.
  async function zipEntries(entries: Entry[]) {
    const names = entries.map((e) => e.name);
    try {
      setError('');
      setPreparing(true);
      const r = await api<{ url: string; files: number; size: number }>('/api/files/zip', { method: 'POST', body: { root, folder: path, names } });
      const what = `${r.files.toLocaleString()} file${r.files === 1 ? '' : 's'} (${bytes(r.size)})`;
      const start = () => {
        const a = document.createElement('a');
        a.href = r.url;
        a.download = '';
        document.body.append(a);
        a.click();
        a.remove();
        flash(`Downloading ${what} as one zip…`);
      };
      if (r.size > BIG_ZIP) {
        setConfirm({
          title: 'Download a big zip?',
          message: `This zip holds ${what}. It can take a long time and needs that much free space on this device.`,
          confirmLabel: 'Download',
          run: async () => start(),
        });
      } else start();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPreparing(false);
    }
  }

  function trashEntries(entries: Entry[]) {
    const names = entries.map((e) => e.name);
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

  /** The actions for some items: the selection bar uses them for what's chosen, a row's buttons for that row. */
  function actionsFor(entries: Entry[]): Actions {
    const one = entries.length === 1 ? entries[0]! : null;
    const readable = entries.length > 0 && entries.every((e) => e.access === 'read' || e.access === 'write');
    const writable = entries.length > 0 && entries.every((e) => e.access === 'write');
    return {
      download: one && one.type !== 'dir' ? { href: downloadUrl(root, joinPath(path, one.name)) } : null,
      zip: readable && (entries.length > 1 || one?.type === 'dir') ? () => void zipEntries(entries) : null,
      share: readable ? () => setModal({ kind: 'share-link', entries }) : null,
      transfer: listing?.access !== 'list' ? () => setModal({ kind: 'transfer', names: entries.map((e) => e.name) }) : null,
      rename: one && writable ? () => setModal({ kind: 'rename', entry: one }) : null,
      trash: writable ? () => trashEntries(entries) : null,
    };
  }

  // The keyboard, when no dialog is open and nobody is typing: ↑/↓ (and ←/→ in the grid) move, Shift extends the
  // choice, Space chooses, Enter opens, ⌘/Ctrl+A chooses everything, Esc clears, Delete moves to the trash.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (modal || confirm || typing(e.target) || !current || !shown.length) return;
    if (document.querySelector('[role="menu"], .overlay')) return;
    const count = shown.length;
    const at = cursor ?? -1;
    let step = 0;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      let cols = 1;
      if (view === 'grid') {
        const tiles = [...document.querySelectorAll('.file-tile')];
        const top = tiles[0]?.getBoundingClientRect().top;
        cols = Math.max(1, tiles.filter((t) => t.getBoundingClientRect().top === top).length);
      }
      step = e.key === 'ArrowDown' ? cols : -cols;
    } else if (view === 'grid' && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) step = e.key === 'ArrowRight' ? 1 : -1;
    if (step) {
      e.preventDefault();
      const next = at < 0 ? (step > 0 ? 0 : count - 1) : Math.min(count - 1, Math.max(0, at + step));
      setCursor(next);
      if (e.shiftKey) {
        const from = drag.anchor.current ?? (at < 0 ? next : at);
        drag.anchor.current = from;
        const sel = new Set<string>();
        for (let k = Math.min(from, next); k <= Math.max(from, next); k++) sel.add(shown[k]!.name);
        setSelected(sel);
      } else drag.anchor.current = next;
      document.querySelector(`[data-index="${next}"]`)?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const item = at >= 0 ? shown[at] : undefined;
    if (e.key === ' ' && item) {
      e.preventDefault();
      toggle(item.name, !selected.has(item.name));
      drag.anchor.current = at;
    } else if (e.key === 'Enter' && item) {
      e.preventDefault();
      openEntry(item);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSelected(new Set(shown.map((x) => x.name)));
    } else if (e.key === 'Escape' && (selected.size || cursor != null)) {
      setSelected(new Set());
      setCursor(null);
    } else if ((e.key === 'Delete' || (e.key === 'Backspace' && (e.metaKey || e.ctrlKey))) && chosenWritable) {
      e.preventDefault();
      trashEntries(chosen);
    }
  };
  useEffect(() => {
    const on = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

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
      className={['files', dragging && 'dragging', choosing && 'has-sheet'].filter(Boolean).join(' ')}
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
          <span key={i} className="crumb">
            <span className="crumb-sep" aria-hidden="true">
              ›
            </span>
            <button className="link" onClick={() => go(root, parts.slice(0, i + 1).join('/'))} aria-current={i === parts.length - 1 ? 'page' : undefined}>
              {part}
            </button>
          </span>
        ))}
        {listing && listing.access !== 'write' && <span className="badge">{listing.access === 'list' ? 'names only' : 'read-only'}</span>}
      </nav>

      {!touch && chosen.length > 0 ? (
        // Desktop: while something is chosen, its actions take the toolbar's place (same height, so the list stays put).
        <div className="selection-bar inline" role="region" aria-label="Selected items">
          <button className="ghost icon-btn" aria-label="Clear the selection (Esc)" title="Clear (Esc)" onClick={endChoosing}>
            <CloseGlyph />
          </button>
          <span className="selection-count">
            <strong>{chosen.length}</strong> selected
            {chosenSize > 0 && <span className="muted"> · {bytes(chosenSize)}{chosenDirs ? ' + folders' : ''}</span>}
          </span>
          <SelectionActions a={actionsFor(chosen)} preparing={preparing} />
        </div>
      ) : (
        <div className="toolbar">
          {canWrite &&
            (touch ? (
              <button onClick={() => fileInput.current?.click()}>Upload</button>
            ) : (
              <Menu
                className="primary"
                label={<>Upload <span aria-hidden="true">▾</span></>}
                items={[
                  { label: 'Files…', onSelect: () => fileInput.current?.click() },
                  { label: 'A folder…', onSelect: () => folderInput.current?.click() },
                ]}
              />
            ))}
          {canWrite && (
            <Menu
              className="ghost"
              label={<>New <span aria-hidden="true">▾</span></>}
              items={[
                { label: 'Folder', onSelect: () => setModal({ kind: 'mkdir' }) },
                { label: 'Text file', onSelect: () => setModal({ kind: 'newfile' }) },
              ]}
            />
          )}
          <input className="search" type="search" placeholder="Filter this folder" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter this folder" />
          {touch && current && shown.length > 0 && !choosing && (
            <button className="ghost" onClick={() => setPicking(true)}>
              Select
            </button>
          )}
          <button className="ghost icon-btn" onClick={load} aria-label="Refresh" title="Refresh">
            <RefreshGlyph />
          </button>
          <div className="segmented" role="group" aria-label="View">
            {(['list', 'grid'] as const).map((v) => (
              <button
                key={v}
                className={view === v ? 'on' : undefined}
                aria-pressed={view === v}
                aria-label={v === 'list' ? 'List' : 'Grid'}
                title={v === 'list' ? 'List' : 'Grid'}
                onClick={() => {
                  setView(v);
                  setCursor(null);
                  try {
                    localStorage.setItem('berlina.files.view', v);
                  } catch {
                    /* private window */
                  }
                }}
              >
                {v === 'list' ? <ListGlyph /> : <GridGlyph />}
              </button>
            ))}
          </div>
        </div>
      )}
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

      {touch && (chosen.length > 0 || choosing) && (
        <div className="selection-bar sheet" role="region" aria-label="Selected items">
          <div className="selection-head">
            <span>
              <strong>{chosen.length}</strong> selected
            </span>
            <button className="link" onClick={() => setSelected(chosen.length === shown.length ? new Set() : new Set(shown.map((x) => x.name)))}>
              {chosen.length === shown.length && shown.length > 0 ? 'Select none' : 'Select all'}
            </button>
            <button className="link done" onClick={endChoosing}>
              Done
            </button>
          </div>
          {chosen.length > 0 && <SelectionActions a={actionsFor(chosen)} preparing={preparing} />}
          {chosen.length === 0 && <p className="muted small selection-hint">Tap items to choose them, or slide a finger down the circles.</p>}
        </div>
      )}

      {notice && <p className="success">{notice}</p>}
      {error && <p className="error">{error}</p>}
      {!listing && !error && <p className="muted">Loading…</p>}
      {listing?.truncated && <p className="muted small">This folder is very large; only the first 20,000 items are shown.</p>}

      <div className="files-body" onPointerDown={drag.onBackgroundDown}>
        {current && view === 'list' && (
          <div className="table-wrap">
            <table className={['files-table', choosing && 'choosing', chosen.length > 0 && 'has-chosen'].filter(Boolean).join(' ')}>
              <thead>
                <tr>
                  <th className="check">
                    <input
                      className="pick"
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
                  <th className="row-actions" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {shown.map((e, i) => {
                  const a = touch ? null : actionsFor([e]);
                  return (
                    <tr
                      key={e.name}
                      data-index={i}
                      className={[selected.has(e.name) && 'picked', cursor === i && 'cursor'].filter(Boolean).join(' ') || undefined}
                      onDoubleClick={(ev) => !touch && !(ev.target as Element).closest('button, a, input, label') && openEntry(e)}
                      {...press.bind(e.name)}
                    >
                      <td className="check">
                        <label className="pick-hit" onPointerDown={drag.onCheckDown(i)}>
                          <input className="pick" type="checkbox" aria-label={`Select ${e.name}`} checked={selected.has(e.name)} onChange={(ev) => toggle(e.name, ev.target.checked)} />
                        </label>
                      </td>
                      <td className="name-td">
                        <button className="link name-cell" onClick={(ev) => openEntry(e, ev)} title={e.name} aria-pressed={choosing ? selected.has(e.name) : undefined}>
                          {e.type === 'dir' ? <FolderGlyph /> : <FileGlyph />}
                          <span className="ellipsis">{e.name}</span>
                          {e.link && <span className="muted small">↪</span>}
                        </button>
                      </td>
                      <td className="num small nowrap">
                        {e.type === 'dir' ? '' : bytes(e.size)}
                        <span className="when-inline muted">{ago(e.mtime)}</span>
                      </td>
                      <td className="when small nowrap muted" title={dateTime.format(e.mtime)}>
                        {ago(e.mtime)}
                      </td>
                      <td className="row-actions">{a && <RowActions name={e.name} a={a} />}</td>
                    </tr>
                  );
                })}
                {!shown.length && (
                  <tr>
                    <td colSpan={5} className="muted">
                      {filter ? 'Nothing here matches the filter.' : canWrite ? 'This folder is empty. Drop files here to upload them.' : 'This folder is empty.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {current && view === 'grid' && (
          <div className={['file-grid', choosing && 'choosing', chosen.length > 0 && 'has-chosen'].filter(Boolean).join(' ')}>
            {shown.map((e, i) => {
              const kind = kindOf(e);
              return (
                <div
                  key={e.name}
                  data-index={i}
                  className={['file-tile', selected.has(e.name) && 'picked', cursor === i && 'cursor'].filter(Boolean).join(' ')}
                  {...press.bind(e.name)}
                >
                  <label className="pick-hit" onPointerDown={drag.onCheckDown(i)}>
                    <input className="pick" type="checkbox" aria-label={`Select ${e.name}`} checked={selected.has(e.name)} onChange={(ev) => toggle(e.name, ev.target.checked)} />
                  </label>
                  <button className="tile-open" onClick={(ev) => openEntry(e, ev)} title={e.name} aria-pressed={choosing ? selected.has(e.name) : undefined}>
                    <span className="tile-art">
                      {hasPreview(e) ? (
                        <Thumb src={previewUrl(root, joinPath(path, e.name), e, 'thumb')} />
                      ) : kind === 'image' && (e.size ?? 0) < 15 * 1024 * 1024 ? (
                        <img src={downloadUrl(root, joinPath(path, e.name), true)} alt="" loading="lazy" draggable={false} />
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
      </div>
      {drag.band && <div className="select-band" style={{ left: drag.band.x, top: drag.band.y, width: drag.band.w, height: drag.band.h }} aria-hidden="true" />}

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


/** What can be done with some items; null = not allowed or not possible for them. */
interface Actions {
  download: { href: string } | null;
  zip: (() => void) | null;
  share: (() => void) | null;
  transfer: (() => void) | null;
  rename: (() => void) | null;
  trash: (() => void) | null;
}

/** The buttons for what's chosen: in the desktop bar, and in the sheet on phones. */
function SelectionActions({ a, preparing }: { a: Actions; preparing: boolean }) {
  return (
    <div className="selection-actions">
      {a.download && (
        <a className="button ghost" href={a.download.href} download>
          Download
        </a>
      )}
      {a.zip && (
        <button className="ghost" disabled={preparing} onClick={a.zip}>
          {preparing ? 'Preparing zip…' : 'Download as zip'}
        </button>
      )}
      {a.share && (
        <button className="ghost" onClick={a.share}>
          Share link
        </button>
      )}
      {a.transfer && (
        <button className="ghost" onClick={a.transfer}>
          Copy or move
        </button>
      )}
      {a.rename && (
        <button className="ghost" onClick={a.rename}>
          Rename
        </button>
      )}
      {a.trash && (
        <button className="ghost danger-text" onClick={a.trash}>
          Delete
        </button>
      )}
    </div>
  );
}

/** A row's own quick actions on desktop: download, share, and the rest in a menu. Shown on hover or focus. */
function RowActions({ name, a }: { name: string; a: Actions }) {
  const more: MenuItem[] = [
    ...(a.rename ? [{ label: 'Rename', onSelect: a.rename }] : []),
    ...(a.transfer ? [{ label: 'Copy or move', onSelect: a.transfer }] : []),
    ...(a.trash ? [{ label: 'Delete', onSelect: a.trash, danger: true }] : []),
  ];
  return (
    <div className="row-actions-inner">
      {a.download ? (
        <a className="button ghost icon-btn" href={a.download.href} download aria-label={`Download ${name}`} title="Download">
          <DownloadGlyph />
        </a>
      ) : (
        a.zip && (
          <button className="ghost icon-btn" onClick={a.zip} aria-label={`Download ${name} as a zip`} title="Download as zip">
            <DownloadGlyph />
          </button>
        )
      )}
      {a.share && (
        <button className="ghost icon-btn" onClick={a.share} aria-label={`Share link for ${name}`} title="Share link">
          <LinkGlyph />
        </button>
      )}
      {more.length > 0 && <Menu className="ghost icon-btn" ariaLabel={`More for ${name}`} label={<MoreGlyph />} items={more} align="end" />}
    </div>
  );
}
