// Shared types and helpers for the Files page and its dialogs.

export interface Drive {
  id: string;
  name: string;
  writable: boolean;
  access: Access;
  connected: boolean;
  size: number | null;
  free: number | null;
}

export type Access = 'none' | 'list' | 'read' | 'write';

export interface Entry {
  name: string;
  type: 'dir' | 'file';
  size: number | null;
  mtime: number;
  access: Access;
  link?: boolean;
}

export interface Listing {
  root: string;
  path: string;
  access: Access;
  entries: Entry[];
  truncated: boolean;
}

export interface Job {
  id: string;
  username: string;
  kind: 'copy' | 'move';
  from: string[];
  to: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  bytesDone: number;
  bytesTotal: number;
  filesDone: number;
  filesTotal: number;
  error: string | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface TrashItem {
  id: string;
  root: string;
  original: string;
  name: string;
  isDir: boolean;
  size: number | null;
  deletedBy: string;
  deletedAt: number;
  purgeAt: number;
}

/** A background "delete for good" (admins only). */
export interface DeletionJob {
  by: string;
  startedAt: number;
  finishedAt: number | null;
  total: number;
  done: number;
  current: { id: string; name: string } | null;
  queue: string[];
  failed: Array<{ name: string; error: string }>;
}

/** Paths travel as base64url in query strings (see the server's filesApi.ts). */
export function b64(path: string): string {
  const bytes = new TextEncoder().encode(path);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const joinPath = (a: string, b: string) => (a ? (b ? `${a}/${b}` : a) : b);
export const parentPath = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
export const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

export function downloadUrl(root: string, path: string, inline = false): string {
  return `/api/files/download?root=${encodeURIComponent(root)}&p=${b64(path)}${inline ? '&inline=1' : ''}`;
}

/** Photos the server makes small copies of (server/previews.ts): Sony ARW and Fuji RAF RAWs, and common images. */
const PHOTO_EXT = ['jpg', 'jpeg', 'png', 'webp', 'avif', 'tif', 'tiff', 'arw', 'raf'];
const RAW_EXT = ['arw', 'raf'];
const extOf = (name: string) => (name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '');
export const hasPreview = (e: { name: string; type: string }) => e.type === 'file' && PHOTO_EXT.includes(extOf(e.name));
export const isRawPhoto = (name: string) => RAW_EXT.includes(extOf(name));

/**
 * A photo's small copy: "thumb" (grid, ~30 KB), "web" (viewer, ≤2560 px JPEG) or "info" (camera details).
 * `v` ties the URL to the file's size and time, so the browser keeps the copy until the photo changes.
 */
export function previewUrl(root: string, path: string, entry: { size: number | null; mtime: number }, size: 'thumb' | 'web' | 'info', download = false): string {
  const v = `${(entry.size ?? 0).toString(36)}-${entry.mtime.toString(36)}`;
  return `/api/files/preview?root=${encodeURIComponent(root)}&p=${b64(path)}&size=${size}&v=${v}${download ? '&download=1' : ''}`;
}

/** Where the photo viewer gets a photo's copies and original: a folder on a drive, or a share link. */
export interface PhotoSource {
  preview(e: PhotoEntry, size: 'thumb' | 'web' | 'info', download?: boolean): string;
  original(e: PhotoEntry): string;
}
export type PhotoEntry = Pick<Entry, 'name' | 'type' | 'size' | 'mtime'>;

export function folderPhotos(root: string, folder: string): PhotoSource {
  return {
    preview: (e, size, download) => previewUrl(root, joinPath(folder, e.name), e, size, download),
    original: (e) => downloadUrl(root, joinPath(folder, e.name)),
  };
}

export type Kind = 'folder' | 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'other';

const EXT: Array<[Kind, string[]]> = [
  ['image', ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'tif', 'tiff', 'arw', 'raf']],
  ['video', ['mp4', 'm4v', 'mov', 'webm']],
  ['audio', ['mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg', 'opus']],
  ['pdf', ['pdf']],
  ['text', ['txt', 'md', 'nfo', 'srt', 'vtt', 'lrc', 'log', 'csv', 'json', 'yml', 'yaml', 'xml', 'ini', 'conf', 'cfg', 'toml', 'sh', 'zsh', 'py', 'js', 'ts', 'css', 'html', 'htm', 'm3u', 'm3u8', 'cue', 'sub', 'ass', 'ssa', 'env', 'properties', 'tsv']],
];

export function kindOf(e: { name: string; type: string }): Kind {
  if (e.type === 'dir') return 'folder';
  const ext = e.name.includes('.') ? e.name.slice(e.name.lastIndexOf('.') + 1).toLowerCase() : '';
  for (const [kind, exts] of EXT) if (exts.includes(ext)) return kind;
  return 'other';
}

/** Folders first, then names as people sort them ("Episode 2" before "Episode 10"). */
export const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
