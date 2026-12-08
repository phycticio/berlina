import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import sharp, { type Sharp } from 'sharp';

// Reads a web page's title, SEO description and favicon for a bookmark (bookmarks.ts). The server fetches,
// not the browser: the CSP lets the web app show images from Berlina only, and the icon is stored as a
// 64×64 PNG made here, so no SVG or HTML from a site ever reaches the page.
//
// Any signed-in person can make Berlina fetch a URL, so only public internet addresses are fetched: never
// loopback, the LAN, Docker's networks, link-local (cloud metadata) or other special ranges. The check runs
// on the address actually connected to (a lookup hook, so DNS rebinding can't swap it) and again on every
// redirect. A bookmark to a LAN address can still be saved; it just gets no automatic details.

export interface PageInfo {
  title: string;
  description: string;
  /** 64×64 PNG, or null when the site has no icon Berlina can read. */
  icon: Buffer | null;
}

export const EMPTY_INFO: PageInfo = { title: '', description: '', icon: null };

const LIMITS = { timeoutMs: 8000, redirects: 5, htmlBytes: 1024 * 1024, iconBytes: 512 * 1024, iconTries: 4 };
const ICON_SIZE = 64;
const USER_AGENT = 'Mozilla/5.0 (compatible; BerlinaBookmarks/1.0)';

// Two lists: one BlockList with the IPv4-mapped rule (::ffff:0:0/96) would also match every plain IPv4 address.
const blocked4 = new BlockList();
const blocked6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked4.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked6.addSubnet(net, prefix, 'ipv6');

/** True only for a public internet address (IPv4-mapped, 6to4, Teredo and NAT64 forms count as not public). */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return family === 4 ? !blocked4.check(address, 'ipv4') : !blocked6.check(address, 'ipv6');
}

export class NotPublicError extends Error {
  code = 'BERLINA_NOT_PUBLIC';
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup that refuses names with any non-public address (all of them are checked, not just the first). */
export function publicLookup(hostname: string, options: { all?: boolean; family?: number | string }, cb: LookupCallback): void {
  dnsLookup(hostname, { family: options.family as 0 | 4 | 6 | undefined, all: true }, (err, addresses) => {
    if (err) return cb(err, []);
    if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) return cb(new NotPublicError(`${hostname} is not a public address.`), []);
    if (options.all) cb(null, addresses);
    else cb(null, addresses[0]!.address, addresses[0]!.family);
  });
}

/** Checks the parts of a URL Berlina will fetch: http(s), no credentials, and no private address literal. */
function fetchable(url: URL): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new NotPublicError('Only http and https are fetched.');
  if (url.username || url.password) throw new NotPublicError('URLs with a user name or password are not fetched.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  // Literal addresses skip the lookup hook, so they are checked here. WHATWG URL already turned forms like
  // http://2130706433/ or http://0x7f.1/ into dotted IPv4.
  if (isIP(host) && !isPublicAddress(host)) throw new NotPublicError(`${host} is not a public address.`);
  if (!isIP(host) && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.'))) {
    throw new NotPublicError(`${host} is not a public name.`);
  }
}

interface Fetched {
  url: URL;
  type: string;
  body: Buffer;
}

/** One GET, following up to five redirects (each checked again), reading at most `maxBytes` after decoding. */
export async function safeGet(start: URL, accept: string, maxBytes: number, signal: AbortSignal): Promise<Fetched | null> {
  let url = start;
  for (let hop = 0; hop <= LIMITS.redirects; hop++) {
    fetchable(url);
    const res = await request(url, accept, signal);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) {
      res.resume();
      url = new URL(res.headers.location, url);
      continue;
    }
    if (status < 200 || status >= 300) {
      res.resume();
      return null;
    }
    return { url, type: String(res.headers['content-type'] ?? ''), body: await readCapped(res, maxBytes) };
  }
  return null;
}

function request(url: URL, accept: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, {
      signal,
      lookup: publicLookup as never,
      agent: false,
      headers: { 'user-agent': USER_AGENT, accept, 'accept-encoding': 'gzip, deflate, br', 'accept-language': 'en, es;q=0.8' },
    });
    req.once('response', resolve);
    req.once('error', reject);
  });
}

/** Reads the body, decompressing it, and stops at maxBytes (what's there so far is kept: the <head> comes first). */
function readCapped(res: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const encoding = String(res.headers['content-encoding'] ?? '').toLowerCase();
  const stream =
    encoding === 'gzip' || encoding === 'x-gzip' ? res.pipe(createGunzip()) : encoding === 'deflate' ? res.pipe(createInflate()) : encoding === 'br' ? res.pipe(createBrotliDecompress()) : res;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const done = () => {
      res.destroy();
      if (stream !== res) stream.destroy();
      resolve(Buffer.concat(chunks).subarray(0, maxBytes));
    };
    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= maxBytes) done();
    });
    stream.once('end', done);
    stream.once('error', done);
    res.once('error', done);
  });
}

// ---- HTML ----

const ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™', euro: '€',
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

const clean = (s: string | undefined, max: number) => {
  const text = decodeEntities(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

function attributes(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.replace(/^<\w+/, '').matchAll(/([^\s=/>"']+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    out[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

export interface IconCandidate {
  url: URL;
  /** Largest side in pixels; SVG counts as 512, unknown as 32. */
  size: number;
}

export interface HeadInfo {
  title: string;
  description: string;
  icons: IconCandidate[];
}

/** Reads <title>, the description metas and the icon links from a page's HTML. */
export function parseHead(html: string, pageUrl: URL): HeadInfo {
  const end = html.search(/<\/head\s*>|<body[\s>]/i);
  const head = (end > 0 ? html.slice(0, end) : html).replace(/<!--[\s\S]*?-->/g, '');
  const metas = new Map<string, string>();
  for (const [tag] of head.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attributes(tag);
    const key = (a.name ?? a.property ?? '').toLowerCase();
    if (key && a.content !== undefined && !metas.has(key)) metas.set(key, a.content);
  }
  const baseHref = /<base\b[^>]*>/i.exec(head);
  let base = pageUrl;
  try {
    if (baseHref) base = new URL(attributes(baseHref[0]).href ?? '', pageUrl);
  } catch { /* a broken <base> is ignored */ }

  const icons: IconCandidate[] = [];
  for (const [tag] of head.matchAll(/<link\b[^>]*>/gi)) {
    const a = attributes(tag);
    const rel = (a.rel ?? '').toLowerCase().split(/\s+/);
    if (!a.href || !rel.some((r) => r === 'icon' || r === 'apple-touch-icon' || r === 'apple-touch-icon-precomposed')) continue;
    let url: URL;
    try {
      url = new URL(a.href.trim(), base);
    } catch {
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:' && url.protocol !== 'data:') continue;
    const svg = (a.type ?? '').includes('svg') || /\.svg(\?|$)/i.test(url.pathname) || url.href.startsWith('data:image/svg');
    const sizes = (a.sizes ?? '').toLowerCase();
    const listed = [...sizes.matchAll(/(\d+)x(\d+)/g)].map((m) => Math.max(Number(m[1]), Number(m[2])));
    const size = svg || sizes === 'any' ? 512 : listed.length ? Math.max(...listed) : rel.some((r) => r.startsWith('apple-touch')) ? 180 : 32;
    icons.push({ url, size });
  }
  const fallback = new URL('/favicon.ico', pageUrl);
  if (!icons.some((i) => i.url.href === fallback.href)) icons.push({ url: fallback, size: 32 });
  // The smallest icon that is at least 64 px wins; then larger ones; then the biggest of the small ones.
  icons.sort((x, y) => {
    const xBig = x.size >= ICON_SIZE, yBig = y.size >= ICON_SIZE;
    if (xBig !== yBig) return xBig ? -1 : 1;
    return xBig ? x.size - y.size : y.size - x.size;
  });

  const title = clean(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head)?.[1], 200) || clean(metas.get('og:title'), 200) || clean(metas.get('twitter:title'), 200);
  const description = clean(metas.get('description'), 500) || clean(metas.get('og:description'), 500) || clean(metas.get('twitter:description'), 500);
  return { title, description, icons };
}

function decodeHtml(body: Buffer, contentType: string): string {
  const sniff = body.subarray(0, 4096).toString('latin1');
  const label = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? /<meta[^>]+charset=["']?([\w-]+)/i.exec(sniff)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(body);
  } catch {
    return new TextDecoder('utf-8').decode(body);
  }
}

// ---- Icons ----

const png = (input: Sharp) => input.resize(ICON_SIZE, ICON_SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();

/** Any image a favicon may be (PNG, JPEG, GIF, WebP, SVG, ICO with PNG or BMP inside) as a 64×64 PNG, or null. */
export async function toIcon(data: Buffer): Promise<Buffer | null> {
  try {
    if (data.length >= 6 && data.readUInt16LE(0) === 0 && (data.readUInt16LE(2) === 1 || data.readUInt16LE(2) === 2)) return await fromIco(data);
    // SVG icons are often drawn at 16 px: render them at 4× so the 64 px PNG stays sharp.
    const svg = /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(data.subarray(0, 2048).toString('utf8'));
    return await png(sharp(data, { limitInputPixels: 4096 * 4096, animated: false, ...(svg ? { density: 288 } : {}) }));
  } catch {
    return null;
  }
}

async function fromIco(ico: Buffer): Promise<Buffer | null> {
  const count = ico.readUInt16LE(4);
  let best: { width: number; bpp: number; size: number; offset: number } | null = null;
  for (let i = 0; i < count && 6 + 16 * (i + 1) <= ico.length; i++) {
    const e = 6 + 16 * i;
    const entry = { width: ico[e]! || 256, bpp: ico.readUInt16LE(e + 6), size: ico.readUInt32LE(e + 8), offset: ico.readUInt32LE(e + 12) };
    if (entry.offset + entry.size > ico.length) continue;
    if (!best || entry.width > best.width || (entry.width === best.width && entry.bpp > best.bpp)) best = entry;
  }
  if (!best) return null;
  const data = ico.subarray(best.offset, best.offset + best.size);
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return png(sharp(data));
  const rgba = dibToRgba(data);
  return rgba ? png(sharp(rgba.pixels, { raw: { width: rgba.width, height: rgba.height, channels: 4 } })) : null;
}

/** The bitmap inside an ICO: BITMAPINFOHEADER, 1/4/8/24/32 bits, bottom-up, with the AND mask for transparency. */
function dibToRgba(d: Buffer): { width: number; height: number; pixels: Buffer } | null {
  if (d.length < 40) return null;
  const headerSize = d.readUInt32LE(0);
  const width = d.readInt32LE(4);
  const height = d.readInt32LE(8) / 2;
  const bpp = d.readUInt16LE(14);
  const compression = d.readUInt32LE(16);
  if (width <= 0 || width > 256 || height <= 0 || height > 256 || !Number.isInteger(height) || ![1, 4, 8, 24, 32].includes(bpp) || (compression !== 0 && compression !== 3)) return null;
  const paletteSize = bpp <= 8 ? d.readUInt32LE(32) || 1 << bpp : 0;
  const xorStart = headerSize + paletteSize * 4;
  const rowSize = Math.ceil((width * bpp) / 32) * 4;
  const maskStart = xorStart + rowSize * height;
  const maskRow = Math.ceil(width / 32) * 4;
  if (maskStart > d.length) return null;
  const hasMask = maskStart + maskRow * height <= d.length;
  const pixels = Buffer.alloc(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const row = xorStart + (height - 1 - y) * rowSize;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      let b: number, g: number, r: number, a = 255;
      if (bpp === 32) [b, g, r, a] = [d[row + x * 4]!, d[row + x * 4 + 1]!, d[row + x * 4 + 2]!, d[row + x * 4 + 3]!];
      else if (bpp === 24) [b, g, r] = [d[row + x * 3]!, d[row + x * 3 + 1]!, d[row + x * 3 + 2]!];
      else {
        const bit = x * bpp;
        const index = (d[row + (bit >> 3)]! >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        const p = headerSize + index * 4;
        [b, g, r] = [d[p] ?? 0, d[p + 1] ?? 0, d[p + 2] ?? 0];
      }
      if (a) anyAlpha ||= bpp === 32;
      pixels[o] = r;
      pixels[o + 1] = g;
      pixels[o + 2] = b;
      pixels[o + 3] = a;
    }
  }
  // 32-bit icons carry their own alpha; the rest (and 32-bit ones whose alpha is all zero) use the AND mask.
  if ((bpp !== 32 || !anyAlpha) && hasMask) {
    for (let y = 0; y < height; y++) {
      const row = maskStart + (height - 1 - y) * maskRow;
      for (let x = 0; x < width; x++) pixels[(y * width + x) * 4 + 3] = (d[row + (x >> 3)]! >> (7 - (x & 7))) & 1 ? 0 : 255;
    }
  }
  return { width, height, pixels };
}

function dataUri(url: URL): Buffer | null {
  const m = /^data:[^,;]*(;base64)?,(.*)$/s.exec(url.href);
  if (!m) return null;
  return m[1] ? Buffer.from(m[2]!, 'base64') : Buffer.from(decodeURIComponent(m[2]!));
}

// ---- The whole fetch ----

export type PageFetcher = (url: string) => Promise<PageInfo>;

/** Fetches the page, then its icons in order of preference until one can be read. Never throws. */
export const fetchPageInfo: PageFetcher = async (url) => {
  const signal = AbortSignal.timeout(LIMITS.timeoutMs);
  let head: HeadInfo;
  try {
    const page = await safeGet(new URL(url), 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5', LIMITS.htmlBytes, signal);
    if (!page) {
      const u = new URL(url);
      head = { title: '', description: '', icons: [{ url: new URL('/favicon.ico', u), size: 32 }] };
    } else if (/html|xml/i.test(page.type) || page.type === '') head = parseHead(decodeHtml(page.body, page.type), page.url);
    else return { ...EMPTY_INFO, icon: /^image\//i.test(page.type) ? await toIcon(page.body) : null };
  } catch {
    return EMPTY_INFO;
  }
  let icon: Buffer | null = null;
  for (const candidate of head.icons.slice(0, LIMITS.iconTries)) {
    if (signal.aborted) break;
    try {
      const data = candidate.url.protocol === 'data:' ? dataUri(candidate.url) : (await safeGet(candidate.url, 'image/*,*/*;q=0.5', LIMITS.iconBytes, signal))?.body;
      if (data && (icon = await toIcon(data))) break;
    } catch { /* try the next one */ }
  }
  return { title: head.title, description: head.description, icon };
};
