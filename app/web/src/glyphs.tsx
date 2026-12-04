import { useEffect, useState } from 'react';

// File and folder icons, shared by the Files page and the share link page.

export const FolderGlyph = () => (
  <svg className="glyph folder" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l2 2h8.8A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z" fill="currentColor" />
  </svg>
);

export const FileGlyph = () => (
  <svg className="glyph file" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
    <path d="M6.5 3h7l4.5 4.5v12A1.5 1.5 0 0 1 16.5 21h-10A1.5 1.5 0 0 1 5 19.5v-15A1.5 1.5 0 0 1 6.5 3z" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path d="M13.5 3v4.5H18" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
);

/** A photo's small copy in a grid; the plain file icon if the server can't make one. */
export function Thumb({ src }: { src: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  if (failed) return <FileGlyph />;
  return <img src={src} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

// Small line icons for buttons (Files toolbar and row actions). 2026-12-04
const Icon = ({ d, size = 18 }: { d: string; size?: number }) => (
  <svg className="icon-glyph" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <path d={d} />
  </svg>
);
export const DownloadGlyph = () => <Icon d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" />;
export const LinkGlyph = () => <Icon d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1" />;
export const MoreGlyph = () => (
  <svg className="icon-glyph" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="currentColor">
    <circle cx="5.5" cy="12" r="1.7" />
    <circle cx="12" cy="12" r="1.7" />
    <circle cx="18.5" cy="12" r="1.7" />
  </svg>
);
export const RefreshGlyph = () => <Icon d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3M19.5 4.5v4h-4" />;
export const CloseGlyph = () => <Icon d="M6 6l12 12M18 6 6 18" />;
export const ChevronGlyph = () => <Icon d="m7 10 5 5 5-5" size={16} />;
export const ListGlyph = () => <Icon d="M8 6.5h12M8 12h12M8 17.5h12M4 6.5h.01M4 12h.01M4 17.5h.01" />;
export const GridGlyph = () => <Icon d="M4.5 4.5h6v6h-6zM13.5 4.5h6v6h-6zM4.5 13.5h6v6h-6zM13.5 13.5h6v6h-6z" />;
