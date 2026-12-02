import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { FileError, isRealDrive, type Root } from './files.ts';

/**
 * Small copies of photos, so browsing a folder of 20 MB JPEGs and RAW files doesn't read every original.
 *
 * Each photo gets two copies, made together the first time either is asked for (the original is read once):
 *   - "web": a JPEG of at most 2560 px, about 1 MB, shown in the viewer and offered as the light download;
 *   - "thumb": a WebP of at most 480 px, about 30 KB, for the grid.
 * plus a small JSON with the camera details. Sony ARW and Fuji RAF use the JPEG the camera stored inside the RAW
 * (exiftool); when that is too small (older Sony bodies store 1616 px) the RAW is developed at half size
 * (LibRaw's dcraw_emu). Copies carry no metadata, so no GPS location leaves with a web download.
 *
 * The cache lives outside the drives (BERLINA_PREVIEW_DIR: previews.dir in berlina.yaml, a hidden folder on a fast drive). A copy is named
 * after the drive, the path, the size and the modification time of its original, so an edited photo simply gets
 * a new copy and the old one ages out: the least recently used copies are removed once the cache passes its cap.
 *
 * Making copies is gentle on the drives: one photo is read at a time per drive (spinning disks slow down badly
 * with parallel reads), while up to three are processed at once; the photo open in the viewer goes first, and a
 * thumbnail nobody waits for any more (the folder was left) is skipped.
 */

sharp.cache(false);
sharp.concurrency(2);

/** Bump when the copies change (size, quality, method): every copy is then made again, as it is needed. */
export const PREVIEW_VERSION = 1;
const WEB_EDGE = 2560;
const THUMB_EDGE = 480;
/** A JPEG inside a RAW with a shorter long edge than this is too small for the web copy; the RAW is developed. */
const MIN_EMBEDDED_EDGE = 2000;

const RAW = new Set(['.arw', '.raf']);
const IMAGES = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.tif', '.tiff']);

const ext = (name: string) => extname(name).toLowerCase();
export const isRaw = (name: string) => RAW.has(ext(name));
export const hasPreview = (name: string) => RAW.has(ext(name)) || IMAGES.has(ext(name));

/** What the browser sends back as `v`, to know its preview URL still matches the file. */
export const versionOf = (st: Pick<Stats, 'size' | 'mtimeMs'>) => `${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}`;

export interface PhotoInfo {
  /** The photo's own size, upright. */
  width: number | null;
  height: number | null;
  camera: string | null;
  lens: string | null;
  iso: number | null;
  /** Seconds. */
  shutter: number | null;
  aperture: number | null;
  /** Millimetres. */
  focal: number | null;
  /** As the camera wrote it: "2026-11-30 18:04:12", in the camera's own time. */
  taken: string | null;
  /** Where the web copy came from. */
  source: 'image' | 'embedded' | 'developed';
  webWidth: number;
  webHeight: number;
  webBytes: number;
}

export interface Preview {
  key: string;
  web: string;
  thumb: string;
  info: PhotoInfo;
}

// ---------------------------------------------------------------- cache

function cacheBase(): string {
  const dir = process.env.BERLINA_PREVIEW_DIR;
  // The cache is on a drive: when that is unplugged Docker binds an empty folder on the VM disk instead.
  if (!dir || !isRealDrive(dir)) throw new FileError('Previews are not available right now: the drive that holds them is not connected.', 503);
  return dir;
}

const capBytes = () => Number(process.env.BERLINA_PREVIEW_CACHE_BYTES ?? 50 * 1024 ** 3);

function keyFor(root: Root, realRel: string, st: Pick<Stats, 'size' | 'mtimeMs'>): string {
  return createHash('sha256').update(`${PREVIEW_VERSION}\0${root.id}\0${realRel}\0${st.size}\0${Math.round(st.mtimeMs)}`).digest('hex');
}

function pathsFor(base: string, key: string) {
  const dir = join(base, key.slice(0, 2));
  return { dir, web: join(dir, `${key}.jpg`), thumb: join(dir, `${key}.webp`), info: join(dir, `${key}.json`), fail: join(dir, `${key}.fail`) };
}

/** Writes next to the target first, then renames, so a half-written copy is never served. */
async function writeAtomic(path: string, data: Buffer | string) {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

/** The cached copies, or null. Marks them used (at most once a day, so browsing doesn't turn into writes). */
async function cached(key: string, p: ReturnType<typeof pathsFor>): Promise<Preview | null> {
  let st: Stats;
  try {
    st = await stat(p.info);
  } catch {
    try {
      const fail = JSON.parse(await readFile(p.fail, 'utf8')) as { error: string };
      throw new FileError(`Berlina could not make a preview of this photo (${fail.error}).`, 422);
    } catch (err) {
      if (err instanceof FileError) throw err;
      return null;
    }
  }
  const info = JSON.parse(await readFile(p.info, 'utf8')) as PhotoInfo;
  if (Date.now() - st.mtimeMs > 86400_000) {
    const now = new Date();
    await Promise.all([p.info, p.web, p.thumb].map((f) => utimes(f, now, now).catch(() => {})));
  }
  return { key, web: p.web, thumb: p.thumb, info };
}

// ---------------------------------------------------------------- queue

/** 1: someone has the photo open in the viewer. 0: a grid thumbnail. */
export type Priority = 0 | 1;

interface Task {
  key: string;
  priority: Priority;
  /** One per request waiting for it; a request without a signal never gives up. */
  signals: Array<AbortSignal | undefined>;
  promise: Promise<Preview>;
}

const abandoned = (t: Task) => t.signals.every((s) => s?.aborted);
const gone = () => new FileError('Nobody is waiting for this preview any more.', 499);

/**
 * A limited number of places. Waiting tasks get in by priority, then in order of arrival. A gate that drops
 * abandoned tasks skips work nobody waits for any more.
 */
class Gate {
  private active = 0;
  private waiting: Array<{ task: Task; go: () => void; stop: (err: Error) => void }> = [];
  private size: number;
  private dropAbandoned: boolean;
  constructor(size: number, dropAbandoned: boolean) {
    this.size = size;
    this.dropAbandoned = dropAbandoned;
  }

  enter(task: Task): Promise<void> {
    if (this.active < this.size && !this.waiting.length) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((go, stop) => {
      this.waiting.push({ task, go, stop });
      this.next();
    });
  }

  leave() {
    this.active--;
    this.next();
  }

  prune() {
    if (!this.dropAbandoned) return;
    for (let i = this.waiting.length - 1; i >= 0; i--) if (abandoned(this.waiting[i]!.task)) this.waiting.splice(i, 1)[0]!.stop(gone());
  }

  get queued() {
    return this.waiting.length;
  }

  private next() {
    this.prune();
    while (this.active < this.size && this.waiting.length) {
      let best = 0;
      for (let i = 1; i < this.waiting.length; i++) if (this.waiting[i]!.task.priority > this.waiting[best]!.task.priority) best = i;
      const [w] = this.waiting.splice(best, 1);
      this.active++;
      w!.go();
    }
  }
}

/**
 * Reading a photo holds its drive, one photo at a time (a spinning disk slows down badly with parallel reads).
 * Making the copies is CPU work and runs for several photos at once: on the server's 4 cores, 3 photos at a
 * time make a folder about 3 times faster than one by one. Work nobody waits for is dropped before it reads the
 * drive; once a photo is read, its copies are always finished (the next visit gets them).
 */
const driveGates = new Map<string, Gate>();
const driveGate = (drive: string) => driveGates.get(drive) ?? driveGates.set(drive, new Gate(1, true)).get(drive)!;
const workers = () => Math.max(1, Number(process.env.BERLINA_PREVIEW_WORKERS ?? 3));
let cpuGate: Gate | null = null;
const cpu = () => (cpuGate ??= new Gate(workers(), false));
const inflight = new Map<string, Task>();

function pruneAll() {
  for (const g of driveGates.values()) g.prune();
}

/** Copies waiting or being made. */
export const queueLength = () => inflight.size;

/**
 * The cached copies of a photo, made first if needed. `item` must come from openItem (access already checked).
 * Rejects with FileError 422 when the photo can't be read (that answer is cached too, until the file changes).
 */
export async function getPreview(root: Root, item: { abs: string; realRel: string }, st: Stats, priority: Priority, signal?: AbortSignal): Promise<Preview> {
  if (!st.isFile() || !hasPreview(item.abs)) throw new FileError('Berlina makes previews of photos only.', 415);
  const base = cacheBase();
  const key = keyFor(root, item.realRel, st);
  const p = pathsFor(base, key);
  const hit = await cached(key, p);
  if (hit) return hit;

  signal?.addEventListener('abort', pruneAll, { once: true });
  const existing = inflight.get(key);
  if (existing) {
    existing.signals.push(signal);
    if (priority > existing.priority) existing.priority = priority;
    return existing.promise;
  }
  const task = { key, priority, signals: [signal] } as Task;
  task.promise = (async () => {
    try {
      return await makeAndStore(task, root.id, item.abs, p);
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, task);
  return task.promise;
}

async function makeAndStore(task: Task, drive: string, abs: string, p: ReturnType<typeof pathsFor>): Promise<Preview> {
  const gate = driveGate(drive);
  await gate.enter(task);
  let source: Source;
  try {
    if (abandoned(task)) throw gone();
    // Made in the meantime (by an earlier request for the same photo, or another process)?
    const again = await cached(task.key, p);
    if (again) return again;
    source = await readSource(abs);
  } catch (err) {
    throw await failed(err, p);
  } finally {
    gate.leave();
  }
  await cpu().enter(task);
  try {
    const made = await render(source);
    await mkdir(p.dir, { recursive: true });
    await writeAtomic(p.thumb, made.thumb);
    await writeAtomic(p.web, made.web);
    await writeAtomic(p.info, JSON.stringify(made.info));
    return { key: task.key, web: p.web, thumb: p.thumb, info: made.info };
  } catch (err) {
    throw await failed(err, p);
  } finally {
    cpu().leave();
    await source.cleanup();
  }
}

/** Remembers a photo that can't be read (until it changes), and turns the error into a FileError. */
async function failed(err: unknown, p: ReturnType<typeof pathsFor>): Promise<Error> {
  if (err instanceof FileError) return err;
  const message = (err as Error).message.split('\n')[0]!.slice(0, 200);
  // A file that vanished or a drive that went away is not the photo's fault: try again next time.
  const code = (err as NodeJS.ErrnoException).code;
  if (code !== 'ENOENT' && code !== 'EIO' && code !== 'ENXIO') {
    await mkdir(p.dir, { recursive: true }).catch(() => {});
    await writeAtomic(p.fail, JSON.stringify({ error: message, at: Date.now() })).catch(() => {});
  }
  return new FileError(`Berlina could not make a preview of this photo (${message}).`, 422);
}

// ---------------------------------------------------------------- making the copies

const exec = promisify(execFile);
const EXIFTOOL = () => process.env.BERLINA_EXIFTOOL ?? 'exiftool';
const DCRAW = () => process.env.BERLINA_DCRAW ?? 'dcraw_emu';

/** EXIF orientation -> clockwise degrees. Cameras only write 1, 3, 6 and 8. */
const ANGLE: Record<number, number> = { 3: 180, 6: 90, 8: 270 };

interface Exif {
  Make?: string;
  Model?: string;
  LensModel?: string;
  Lens?: string;
  ISO?: number;
  ExposureTime?: number;
  FNumber?: number;
  FocalLength?: number;
  DateTimeOriginal?: string;
  CreateDate?: string;
  Orientation?: number;
  ImageSize?: string;
}

const EXIF_TAGS = ['-j', '-n', '-Make', '-Model', '-LensModel', '-Lens', '-ISO', '-ExposureTime', '-FNumber', '-FocalLength', '-DateTimeOriginal', '-CreateDate', '-Orientation', '-ImageSize'];

/**
 * Camera details from exiftool, from a file (it reads only the header) or from a photo already in memory
 * (piped in, so the drive isn't read again). Missing details are fine.
 */
async function readExif(from: string | Buffer): Promise<Exif> {
  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(EXIFTOOL(), [...EXIF_TAGS, typeof from === 'string' ? from : '-'], { timeout: 30_000, maxBuffer: 1024 * 1024 }, (err, out) =>
        err ? reject(err) : resolve(out),
      );
      if (typeof from !== 'string') {
        child.stdin?.on('error', () => {}); // exiftool stops reading once it has the header
        child.stdin?.end(from);
      } else child.stdin?.end();
    });
    return ((JSON.parse(stdout) as Exif[])[0] ?? {}) as Exif;
  } catch {
    return {};
  }
}

/** The biggest JPEG stored inside a RAW, with its size, or null. */
async function embeddedJpeg(abs: string, tmp: string): Promise<{ data: Buffer; edge: number; width: number; height: number; oriented: boolean } | null> {
  try {
    await exec(EXIFTOOL(), ['-b', '-W', join(tmp, '%t.%s'), '-JpgFromRaw', '-PreviewImage', abs], { timeout: 60_000, maxBuffer: 1024 * 1024 });
  } catch {
    return null;
  }
  let best: { data: Buffer; edge: number; width: number; height: number; oriented: boolean } | null = null;
  for (const name of await readdir(tmp)) {
    const data = await readFile(join(tmp, name));
    try {
      const m = await sharp(data).metadata();
      if (m.format !== 'jpeg' || !m.width || !m.height) continue;
      const edge = Math.max(m.width, m.height);
      if (!best || edge > best.edge) best = { data, edge, width: m.width, height: m.height, oriented: (m.orientation ?? 1) !== 1 };
    } catch {
      /* not an image */
    }
  }
  return best;
}

/** Develops a RAW at half size with the camera's white balance (LibRaw), upright, as an 8-bit sRGB TIFF. */
async function develop(abs: string, tmp: string): Promise<Buffer> {
  const out = join(tmp, 'developed.tiff');
  await exec(DCRAW(), ['-h', '-w', '-g', '2.4', '12.92', '-T', '-Z', out, abs], { timeout: 120_000, maxBuffer: 1024 * 1024 });
  return readFile(out);
}

/**
 * A developed RAW looks flatter and darker than the camera's own JPEG (the camera adds its tone curve). When the
 * camera stored a small JPEG, each colour channel's brightness and contrast are matched to it, so the copy looks
 * as shot. Returns per-channel `linear` factors, or null.
 */
async function matchTo(reference: Buffer, developed: Buffer): Promise<{ a: number[]; b: number[] } | null> {
  try {
    const stats = async (input: Buffer) => (await sharp(input).resize(400, 400, { fit: 'inside' }).removeAlpha().toColourspace('srgb').stats()).channels.slice(0, 3);
    const [ref, dev] = await Promise.all([stats(reference), stats(developed)]);
    if (ref.length < 3 || dev.length < 3) return null;
    const a = ref.map((r, i) => Math.min(2.5, Math.max(0.5, dev[i]!.stdev > 1 ? r.stdev / dev[i]!.stdev : 1)));
    const b = ref.map((r, i) => Math.min(120, Math.max(-80, r.mean - a[i]! * dev[i]!.mean)));
    return { a, b };
  } catch {
    return null;
  }
}

const clean = (s: unknown) => (typeof s === 'string' && s.trim() && s.trim() !== '----' ? s.trim() : null);
const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null);

function cameraName(e: Exif): string | null {
  const make = clean(e.Make);
  const model = clean(e.Model);
  if (!model) return make;
  if (!make || model.toLowerCase().startsWith(make.split(' ')[0]!.toLowerCase())) return model;
  const shortMake = make.replace(/\s+(CORPORATION|Corporation|CORP\.?|Co\.,? ?Ltd\.?|IMAGING.*)$/, '');
  return `${shortMake} ${model}`;
}

function takenAt(e: Exif): string | null {
  const raw = clean(e.DateTimeOriginal) ?? clean(e.CreateDate);
  const m = raw && /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(raw);
  return m && m[1] !== '0000' ? `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}:${m[6]}` : null;
}

/** Photos up to this size are read into memory whole, in one go, while their drive is held. */
const MAX_IN_MEMORY = 256 * 1024 * 1024;

/** What the drive step hands to the CPU step. */
interface Source {
  input: string | Buffer;
  source: PhotoInfo['source'];
  /** RAWs: read from the file during the drive step. Other photos: read from `input` during the CPU step. */
  exif: Exif | null;
  /** Clockwise degrees, or null to use the image's own EXIF orientation. */
  angle: number | null;
  /** Developed RAWs: the camera's small JPEG, to match the look to. */
  reference: Buffer | null;
  fullJpeg: { width: number; height: number } | null;
  cleanup: () => Promise<void>;
}

/** The drive step: everything that reads the original file. */
async function readSource(abs: string): Promise<Source> {
  if (!isRaw(abs)) {
    const size = (await stat(abs)).size;
    const input = size <= MAX_IN_MEMORY ? await readFile(abs) : abs;
    return { input, source: 'image', exif: null, angle: null, reference: null, fullJpeg: null, cleanup: async () => {} };
  }
  const tmp = await mkdtemp(join(tmpdir(), 'berlina-preview-'));
  const cleanup = () => rm(tmp, { recursive: true, force: true });
  try {
    const exif = await readExif(abs);
    const jpeg = await embeddedJpeg(abs, tmp);
    if (jpeg && jpeg.edge >= MIN_EMBEDDED_EDGE) {
      // Sony's embedded JPEGs carry no orientation of their own: the RAW's says which way is up.
      const angle = jpeg.oriented ? null : (ANGLE[exif.Orientation ?? 1] ?? 0);
      return { input: jpeg.data, source: 'embedded', exif, angle, reference: null, fullJpeg: jpeg, cleanup };
    }
    return { input: await develop(abs, tmp), source: 'developed', exif, angle: null, reference: jpeg?.data ?? null, fullJpeg: null, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** The CPU step: the copies and the details, from what the drive step read. */
async function render(src: Source): Promise<{ web: Buffer; thumb: Buffer; info: PhotoInfo }> {
  const { input, source, angle, fullJpeg } = src;
  const [exif, tone] = await Promise.all([src.exif ?? readExif(input), src.reference && Buffer.isBuffer(input) ? matchTo(src.reference, input) : null]);

  let width: number | null = null;
  let height: number | null = null;
  if (source === 'image') {
    const m = await sharp(input, { limitInputPixels: 400_000_000 }).metadata();
    width = m.autoOrient?.width ?? m.width ?? null;
    height = m.autoOrient?.height ?? m.height ?? null;
  } else {
    let size: string[] | null = /^(\d+)\D+(\d+)$/.exec(String(exif.ImageSize ?? '').trim());
    // A full-size JPEG inside the RAW (a7R V) gives the photo's real size: the RAW's own counts the sensor's
    // masked edges too (9728x6656 instead of 9504x6336). A smaller one (Fuji's 4416 px) says nothing about it.
    if (fullJpeg && (!size || Math.max(fullJpeg.width, fullJpeg.height) >= 0.9 * Math.max(Number(size[1]), Number(size[2])))) {
      size = ['', String(fullJpeg.width), String(fullJpeg.height)];
    }
    if (size) {
      const sideways = [5, 6, 7, 8].includes(exif.Orientation ?? 1);
      width = Number(sideways ? size[2] : size[1]);
      height = Number(sideways ? size[1] : size[2]);
    }
  }

  let img = sharp(input, { limitInputPixels: 400_000_000, failOn: 'error' }).timeout({ seconds: 90 });
  img = angle === null ? img.autoOrient() : img.rotate(angle);
  if (tone) img = img.linear(tone.a, tone.b);
  const web = await img
    .resize(WEB_EDGE, WEB_EDGE, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 82, progressive: true })
    .toBuffer({ resolveWithObject: true });
  const thumb = await sharp(web.data).resize(THUMB_EDGE, THUMB_EDGE, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 72 }).toBuffer();

  const info: PhotoInfo = {
    width: width ?? web.info.width,
    height: height ?? web.info.height,
    camera: cameraName(exif),
    lens: clean(exif.LensModel) ?? clean(exif.Lens),
    iso: num(exif.ISO),
    shutter: num(exif.ExposureTime),
    aperture: num(exif.FNumber),
    focal: num(exif.FocalLength),
    taken: takenAt(exif),
    source,
    webWidth: web.info.width,
    webHeight: web.info.height,
    webBytes: web.data.length,
  };
  return { web: web.data, thumb, info };
}

/** Both steps, for one photo (tests and tools). */
export async function makeCopies(abs: string): Promise<{ web: Buffer; thumb: Buffer; info: PhotoInfo }> {
  const src = await readSource(abs);
  try {
    return await render(src);
  } finally {
    await src.cleanup();
  }
}

// ---------------------------------------------------------------- keeping the cache under its cap

let lastSweep = 0;

/**
 * Removes the least recently used copies once the cache is over its cap (down to 90% of it), and leftovers of
 * interrupted writes. Runs with the hourly housekeeping, but walks the cache at most every 6 hours.
 */
export async function sweepPreviews(now = Date.now(), force = false): Promise<{ removed: number; bytes: number }> {
  const dir = process.env.BERLINA_PREVIEW_DIR;
  if (!dir || !isRealDrive(dir)) return { removed: 0, bytes: 0 };
  if (!force && now - lastSweep < 6 * 3600_000) return { removed: 0, bytes: 0 };
  lastSweep = now;
  const groups = new Map<string, { files: string[]; bytes: number; used: number }>();
  let total = 0;
  for (const sub of await readdir(dir).catch(() => [] as string[])) {
    if (!/^[0-9a-f]{2}$/.test(sub)) continue;
    const subDir = join(dir, sub);
    for (const name of await readdir(subDir).catch(() => [] as string[])) {
      const file = join(subDir, name);
      const st = await stat(file).catch(() => null);
      if (!st?.isFile()) continue;
      if (name.includes('.tmp-')) {
        if (now - st.mtimeMs > 3600_000) await unlink(file).catch(() => {});
        continue;
      }
      const key = name.slice(0, name.indexOf('.'));
      const g = groups.get(key) ?? { files: [], bytes: 0, used: 0 };
      g.files.push(file);
      g.bytes += st.size;
      g.used = Math.max(g.used, st.mtimeMs);
      groups.set(key, g);
      total += st.size;
    }
  }
  const cap = capBytes();
  if (total <= cap) return { removed: 0, bytes: total };
  let removed = 0;
  for (const g of [...groups.values()].sort((a, b) => a.used - b.used)) {
    if (total <= cap * 0.9) break;
    await Promise.all(g.files.map((f) => unlink(f).catch(() => {})));
    total -= g.bytes;
    removed++;
  }
  return { removed, bytes: total };
}
