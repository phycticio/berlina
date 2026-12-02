import { useCallback, useEffect, useRef, useState } from 'react';
import { isRawPhoto, type PhotoEntry, type PhotoSource } from '../files';
import { bytes } from '../format';

/** Camera details from the server (server/previews.ts PhotoInfo). */
interface PhotoInfo {
  width: number | null;
  height: number | null;
  camera: string | null;
  lens: string | null;
  iso: number | null;
  shutter: number | null;
  aperture: number | null;
  focal: number | null;
  taken: string | null;
  source: 'image' | 'embedded' | 'developed';
  webWidth: number;
  webHeight: number;
  webBytes: number;
}

const shutterText = (s: number) => (s >= 1 ? `${Number(s.toFixed(1))} s` : `1/${Math.round(1 / s)} s`);
const extension = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toUpperCase() : 'file');

function takenText(taken: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(taken);
  if (!m) return taken;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(d);
}

/**
 * Full-screen photo viewer for one folder. Shows the server's web copy (never the original), with the
 * thumbnail as a placeholder while it loads, and the next and previous photos fetched ahead.
 * Keys: ← → to move, Home/End, I for details, Esc to close. Swipe on touch screens.
 */
export function PhotoViewer({ source, photos, start, onClose }: { source: PhotoSource; photos: PhotoEntry[]; start: number; onClose: () => void }) {
  const [index, setIndex] = useState(start);
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [slow, setSlow] = useState(false);
  const [info, setInfo] = useState<PhotoInfo | null>(null);
  const [showInfo, setShowInfo] = useState(() => {
    try {
      return localStorage.getItem('berlina.viewer.info') !== 'off';
    } catch {
      return true;
    }
  });
  const [menu, setMenu] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  const touch = useRef<{ x: number; y: number } | null>(null);

  const entry = photos[index]!;
  const web = source.preview(entry, 'web');
  const thumb = source.preview(entry, 'thumb');
  const original = source.original(entry);
  const ready = loaded === web;

  const clamp = useCallback((i: number) => Math.min(photos.length - 1, Math.max(0, i)), [photos.length]);
  const go = useCallback((to: number) => {
    setIndex(clamp(to));
    setMenu(false);
  }, [clamp]);
  const step = useCallback((d: 1 | -1) => {
    setIndex((i) => clamp(i + d));
    setMenu(false);
  }, [clamp]);

  // Details for the photo shown; a slow-copy notice when the server is still making it.
  useEffect(() => {
    setInfo(null);
    setFailed(null);
    setSlow(false);
    const ac = new AbortController();
    // Plain fetch, not api(): on a share link there is no session to go back to.
    fetch(source.preview(entry, 'info'), { signal: ac.signal, credentials: 'same-origin' })
      .then((r) => (r.ok ? (r.json() as Promise<PhotoInfo>) : null))
      .then((i) => i && setInfo(i))
      .catch(() => {});
    const timer = window.setTimeout(() => setSlow(true), 600);
    return () => {
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [source, entry]);

  // Fetch the neighbours' web copies once this one is in, so moving on feels instant.
  useEffect(() => {
    if (!ready) return;
    const ahead = [photos[index + 1], photos[index - 1]].filter((e): e is PhotoEntry => Boolean(e));
    const images = ahead.map((e) => {
      const img = new Image();
      img.decoding = 'async';
      img.src = source.preview(e, 'web');
      return img;
    });
    return () => images.forEach((img) => (img.src = ''));
  }, [ready, index, photos, source]);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        if (menu) setMenu(false);
        else onClose();
      } else if (e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'Home') go(0);
      else if (e.key === 'End') go(photos.length - 1);
      else if (e.key === 'i' || e.key === 'I') toggleInfo();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  function toggleInfo() {
    setShowInfo((v) => {
      try {
        localStorage.setItem('berlina.viewer.info', v ? 'off' : 'on');
      } catch {
        /* private window */
      }
      return !v;
    });
  }

  const settings = info && [info.aperture && `ƒ/${Number(info.aperture.toFixed(1))}`, info.shutter && shutterText(info.shutter), info.iso && `ISO ${info.iso}`, info.focal && `${Math.round(info.focal)} mm`].filter(Boolean).join(' · ');
  const webSize = info ? `${info.webWidth} × ${info.webHeight} · ${bytes(info.webBytes)}` : '≤ 2560 px · about 1 MB';

  return (
    <div
      className="viewer"
      role="dialog"
      aria-modal="true"
      aria-label={`${entry.name}, photo ${index + 1} of ${photos.length}`}
      ref={dialog}
      tabIndex={-1}
      onTouchStart={(e) => (touch.current = { x: e.touches[0]!.clientX, y: e.touches[0]!.clientY })}
      onTouchEnd={(e) => {
        const t = touch.current;
        touch.current = null;
        if (!t) return;
        const dx = e.changedTouches[0]!.clientX - t.x;
        const dy = e.changedTouches[0]!.clientY - t.y;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
      }}
    >
      <header className="viewer-bar">
        <div className="viewer-title">
          <strong className="ellipsis" title={entry.name}>
            {entry.name}
          </strong>
          <span className="viewer-count">
            {index + 1} / {photos.length}
          </span>
        </div>
        <div className="viewer-actions">
          <button className={showInfo ? 'viewer-btn on' : 'viewer-btn'} onClick={toggleInfo} aria-pressed={showInfo} title="Details (I)">
            Details
          </button>
          <div className="viewer-menu-wrap">
            <button className="viewer-btn" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((m) => !m)}>
              Download
            </button>
            {menu && (
              <div className="viewer-menu" role="menu">
                <a role="menuitem" href={source.preview(entry, 'web', true)} download onClick={() => setMenu(false)}>
                  <strong>Web JPEG</strong>
                  <span>{webSize}</span>
                </a>
                <a role="menuitem" href={original} download onClick={() => setMenu(false)}>
                  <strong>Original {extension(entry.name)}</strong>
                  <span>
                    {info?.width && info.height ? `${info.width} × ${info.height} · ` : ''}
                    {bytes(entry.size)}
                  </span>
                </a>
              </div>
            )}
          </div>
          <button className="viewer-btn icon" onClick={onClose} aria-label="Close (Esc)" title="Close (Esc)">
            ✕
          </button>
        </div>
      </header>

      <div className="viewer-stage" onMouseDown={() => setMenu(false)}>
        {!ready && !failed && <img className="viewer-placeholder" src={thumb} alt="" aria-hidden="true" />}
        {!failed && (
          <img
            key={web}
            className={ready ? 'viewer-photo in' : 'viewer-photo'}
            src={web}
            alt={entry.name}
            onLoad={() => setLoaded(web)}
            onError={() => setFailed(web)}
          />
        )}
        {!ready && !failed && slow && <p className="viewer-note">{isRawPhoto(entry.name) ? 'Reading the RAW file…' : 'Making a preview…'}</p>}
        {failed === web && (
          <div className="viewer-note">
            <p>Berlina could not make a preview of this photo.</p>
            <a className="button" href={original} download>
              Download the original ({bytes(entry.size)})
            </a>
          </div>
        )}
        <button className="viewer-nav prev" onClick={() => step(-1)} disabled={index === 0} aria-label="Previous photo (←)">
          ‹
        </button>
        <button className="viewer-nav next" onClick={() => step(1)} disabled={index === photos.length - 1} aria-label="Next photo (→)">
          ›
        </button>
      </div>

      {showInfo && (
        <footer className="viewer-info" aria-label="Photo details">
          {info ? (
            <>
              {(info.camera || info.lens) && (
                <span>
                  <strong>{info.camera ?? ''}</strong>
                  {info.lens && <span className="viewer-dim"> · {info.lens}</span>}
                </span>
              )}
              {settings && <span>{settings}</span>}
              {info.taken && <span className="viewer-dim">{takenText(info.taken)}</span>}
              <span className="viewer-dim">
                {info.width && info.height ? `${info.width} × ${info.height} · ` : ''}
                {bytes(entry.size)}
              </span>
            </>
          ) : (
            <span className="viewer-dim">{failed ? '' : 'Reading details…'}</span>
          )}
        </footer>
      )}
    </div>
  );
}
