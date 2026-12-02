import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import sharp from 'sharp';
import { openDb, useDb } from './db.ts';
import { makeCopies, sweepPreviews } from './previews.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession, loadSession } from './sessions.ts';
import { createUser } from './users.ts';

const base = mkdtempSync(join(tmpdir(), 'berlina-previews-'));
const files = join(base, 'files');
const cache = join(base, 'previews');
process.env.BERLINA_FILES_DIR = files;
process.env.BERLINA_DRIVES = JSON.stringify([   // what scripts/config.mjs writes from berlina.yaml
  { id: 'movies', name: 'Movies', writable: true, usesPolicy: false },
  { id: 'elements', name: 'Elements', writable: true, usesPolicy: true },
  { id: 'mariana', name: 'Mariana', writable: false, usesPolicy: false },
  { id: 'extreme', name: 'Extreme', writable: false, usesPolicy: false },
]);
process.env.BERLINA_PREVIEW_DIR = cache;
process.env.BERLINA_ELEMENTS_POLICY = join(base, 'policy.json');
process.env.BERLINA_AUTHELIA_USERS_FILE = join(base, 'users.yml');
for (const d of ['movies/Shoot', 'elements', 'mariana', 'extreme']) mkdirSync(join(files, d), { recursive: true });
mkdirSync(cache);
writeFileSync(join(base, 'policy.json'), JSON.stringify({ users: {}, folders: {} }));

let app: Awaited<ReturnType<typeof buildServer>>;
const as: Record<string, { cookie: string; 'x-berlina-csrf': string }> = {};
const p = (rel: string) => Buffer.from(rel).toString('base64url');
const get = (who: string, url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { ...as[who], ...headers } });
const cacheFiles = () => readdirSync(cache, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name).sort();

/** A 4000x3000 photo the camera says to turn 90° clockwise (so upright it is 3000x4000). */
async function photo(rel: string, orientation = 6) {
  const data = await sharp({ create: { width: 4000, height: 3000, channels: 3, background: '#3a6ea5' } })
    .composite([{ input: Buffer.from('<svg width="800" height="600"><rect width="800" height="600" fill="#fca311"/></svg>'), left: 0, top: 0 }])
    .jpeg({ quality: 90 })
    .withExif({ IFD0: { Make: 'FUJIFILM', Model: 'X-T5' } })
    .withMetadata({ orientation })
    .toBuffer();
  writeFileSync(join(files, rel), data);
}

before(async () => {
  useDb(openDb(':memory:'));
  for (const [username, groups] of [['javo', ['admins']], ['mariana', ['family']]] as const) {
    await createUser({ username, displayName: username, email: `${username}@example.com`, groups: [...groups], password: 'a good long password' });
    const token = createSession(username, ['pwd'], '127.0.0.1', 'test');
    as[username] = { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': loadSession(token)!.csrf };
  }
  await photo('movies/Shoot/DSCF0001.JPG');
  writeFileSync(join(files, 'movies/Shoot/broken.jpg'), 'not a photo at all');
  writeFileSync(join(files, 'movies/Shoot/notes.txt'), 'hello');
  app = await buildServer();
});

test('thumbnails and web copies are small, upright, and made once', async () => {
  const url = `/api/files/preview?root=movies&p=${p('Shoot/DSCF0001.JPG')}`;
  const thumb = await get('javo', `${url}&size=thumb`);
  assert.equal(thumb.statusCode, 200, thumb.body);
  assert.equal(thumb.headers['content-type'], 'image/webp');
  const t = await sharp(thumb.rawPayload).metadata();
  assert.ok(t.width! <= 480 && t.height! <= 480 && t.height! > t.width!, `thumb ${t.width}x${t.height}`);
  assert.ok(thumb.rawPayload.length < 60_000);

  const web = await get('javo', `${url}&size=web`);
  assert.equal(web.statusCode, 200);
  assert.equal(web.headers['content-type'], 'image/jpeg');
  const w = await sharp(web.rawPayload).metadata();
  assert.deepEqual([w.width, w.height], [1920, 2560]);
  assert.equal(w.exif, undefined, 'no metadata (GPS) in the copies');

  const info = (await get('javo', `${url}&size=info`)).json();
  assert.equal(info.width, 3000);
  assert.equal(info.height, 4000);
  assert.equal(info.source, 'image');

  // Made once: the same three files, untouched, after asking again.
  const before = cacheFiles();
  assert.equal(before.length, 3);
  const json = readdirSync(cache, { recursive: true }).map(String).find((f) => f.endsWith('.json'))!;
  const made = statSync(join(cache, json)).mtimeMs;
  assert.equal((await get('javo', `${url}&size=thumb`)).statusCode, 200);
  assert.deepEqual(cacheFiles(), before);
  assert.equal(statSync(join(cache, json)).mtimeMs, made);
});

test('asking for the same photo many times at once makes its copies once', async () => {
  await photo('movies/Shoot/DSCF0002.JPG', 1);
  const before = cacheFiles().length;
  const url = `/api/files/preview?root=movies&p=${p('Shoot/DSCF0002.JPG')}`;
  const answers = await Promise.all(['thumb', 'web', 'info', 'thumb', 'web'].map((size) => get('javo', `${url}&size=${size}`)));
  assert.deepEqual(answers.map((a) => a.statusCode), [200, 200, 200, 200, 200]);
  assert.equal(cacheFiles().length, before + 3);
});

test('the browser may keep a copy only while its version matches the file', async () => {
  const st = statSync(join(files, 'movies/Shoot/DSCF0001.JPG'));
  const v = `${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}`;
  const url = `/api/files/preview?root=movies&p=${p('Shoot/DSCF0001.JPG')}&size=thumb`;
  const fresh = await get('javo', `${url}&v=${v}`);
  assert.match(String(fresh.headers['cache-control']), /immutable/);
  assert.match(String((await get('javo', `${url}&v=old`)).headers['cache-control']), /no-cache/);
  assert.equal((await get('javo', url, { 'if-none-match': String(fresh.headers.etag) })).statusCode, 304);
});

test('an edited photo gets new copies', async () => {
  const before = cacheFiles().length;
  await photo('movies/Shoot/DSCF0001.JPG', 1);
  const later = new Date(Date.now() + 5000);
  utimesSync(join(files, 'movies/Shoot/DSCF0001.JPG'), later, later);
  const web = await get('javo', `/api/files/preview?root=movies&p=${p('Shoot/DSCF0001.JPG')}&size=web`);
  const w = await sharp(web.rawPayload).metadata();
  assert.deepEqual([w.width, w.height], [2560, 1920], 'now landscape');
  assert.equal(cacheFiles().length, before + 3);
});

test('the web copy downloads under its own name, and the download is audited', async () => {
  const res = await get('javo', `/api/files/preview?root=movies&p=${p('Shoot/DSCF0001.JPG')}&size=web&download=1`);
  assert.equal(res.statusCode, 200);
  assert.match(String(res.headers['content-disposition']), /^attachment; filename="DSCF0001 \(web\)\.jpg"/);
  assert.equal((await get('javo', `/api/files/preview?root=movies&p=${p('Shoot/DSCF0001.JPG')}&size=thumb&download=1`)).statusCode, 400);
});

test('previews follow the same access as downloads, and only photos have them', async () => {
  assert.equal((await get('mariana', `/api/files/preview?root=movies&p=${p('Shoot/DSCF0001.JPG')}&size=thumb`)).statusCode, 404);
  assert.equal((await get('javo', `/api/files/preview?root=movies&p=${p('Shoot/notes.txt')}&size=thumb`)).statusCode, 415);
  assert.equal((await get('javo', `/api/files/preview?root=movies&p=${p('Shoot/DSCF0001.JPG')}&size=huge`)).statusCode, 400);
  assert.equal((await get('javo', `/api/files/preview?root=movies&p=${p('Shoot/../../etc/passwd')}&size=thumb`)).statusCode, 400);
});

test('a broken photo answers 422, and that answer is kept until the file changes', async () => {
  const url = `/api/files/preview?root=movies&p=${p('Shoot/broken.jpg')}&size=thumb`;
  const res = await get('javo', url);
  assert.equal(res.statusCode, 422, res.body);
  assert.ok(cacheFiles().some((f) => f.endsWith('.fail')));
  assert.equal((await get('javo', url)).statusCode, 422);
});

test('the cache stays under its cap, dropping the least recently used copies first', async () => {
  const names = readdirSync(cache, { recursive: true }).map(String).filter((f) => /\.(jpg|webp|json)$/.test(f));
  const keys = [...new Set(names.map((f) => f.slice(f.lastIndexOf('/') + 1, f.indexOf('.'))))];
  assert.equal(keys.length, 3);
  // Make the first copy look long unused.
  const old = new Date(Date.now() - 30 * 86400_000);
  for (const f of names.filter((n) => n.includes(keys[0]!))) utimesSync(join(cache, f), old, old);
  const total = names.reduce((n, f) => n + statSync(join(cache, f)).size, 0);
  process.env.BERLINA_PREVIEW_CACHE_BYTES = String(total - 1);
  const result = await sweepPreviews(Date.now(), true);
  delete process.env.BERLINA_PREVIEW_CACHE_BYTES;
  assert.equal(result.removed, 1);
  assert.ok(!names.filter((n) => n.includes(keys[0]!)).some((f) => existsSync(join(cache, f))));
  for (const k of keys.slice(1)) assert.ok(names.filter((n) => n.includes(k)).every((f) => existsSync(join(cache, f))));
});

// Real camera files, when there are some (BERLINA_RAW_SAMPLES=folder): needs exiftool and dcraw_emu.
const samples = process.env.BERLINA_RAW_SAMPLES;
test('Sony ARW and Fuji RAF', { skip: !samples && 'set BERLINA_RAW_SAMPLES to a folder of .ARW/.RAF files' }, async () => {
  const raws = readdirSync(samples!).filter((f) => /\.(arw|raf)$/i.test(f));
  assert.ok(raws.length > 0);
  for (const f of raws) {
    const { web, thumb, info } = await makeCopies(join(samples!, f));
    const w = await sharp(web).metadata();
    assert.equal(Math.max(w.width!, w.height!), 2560, f);
    assert.ok(thumb.length < 80_000, f);
    assert.ok(info.camera && info.width && info.height, `${f}: ${JSON.stringify(info)}`);
    // The photo's own size, not the size of the JPEG the camera stored inside (all the samples are 24 MP or more).
    assert.ok(Math.max(info.width!, info.height!) >= 6000, `${f}: ${info.width}x${info.height}`);
    assert.ok(info.source === 'embedded' || info.source === 'developed', f);
  }
});
