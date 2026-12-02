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
