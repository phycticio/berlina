import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { openDb, useDb } from './db.ts';
import { parsePolicy } from './filePolicy.ts';
import { accessFor, getRoot } from './files.ts';
import { parseRange } from './fileTransfer.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession, loadSession } from './sessions.ts';
import { createUser, updateUser } from './users.ts';

// A fake set of drives and a Charlie policy.json, in a temporary folder.
const base = mkdtempSync(join(tmpdir(), 'berlina-files-'));
const files = join(base, 'files');
const policyDir = join(base, 'policy');
process.env.BERLINA_FILES_DIR = files;
process.env.BERLINA_DRIVES = JSON.stringify([   // what scripts/config.mjs writes from berlina.yaml
  { id: 'movies', name: 'Movies', writable: true, usesPolicy: false },
  { id: 'elements', name: 'Elements', writable: true, usesPolicy: true },
  { id: 'cleo', name: 'Cleo', writable: false, usesPolicy: false },
  { id: 'extreme', name: 'Extreme', writable: false, usesPolicy: false },
]);
process.env.BERLINA_ELEMENTS_POLICY = join(policyDir, 'policy.json');
process.env.BERLINA_AUTHELIA_USERS_FILE = join(base, 'users.yml');
process.env.BERLINA_KEEP_FREE_BYTES = '0';

function put(path: string, text = 'x') {
  mkdirSync(join(files, path, '..'), { recursive: true });
  writeFileSync(join(files, path), text);
}
put('movies/Movies/film.mkv', '0123456789');
put('movies/passwords.txt', 'secret');
put('movies/.DS_Store');
put('elements/BEN/private.txt', 'ben only');
put('elements/CLEO/notes.txt', 'hola');
put('elements/CLEO/Sub/deep.txt', 'deep');
put('elements/CLEO/.env', 'KEY=1');
put('elements/CASA/k.txt', 'kora');
put('elements/OTHER/o.txt', 'nobody');
put('elements/CAFÉ/menu.txt', 'nfd name'); // decomposed É, as HFS+ stores it
symlinkSync('../BEN', join(files, 'elements/CLEO/to-ben'));
symlinkSync('/etc', join(files, 'elements/CLEO/escape'));
put('cleo/Cleo/m.txt', 'ro drive');
mkdirSync(join(files, 'extreme'));
mkdirSync(policyDir);
const POLICY = {
  _comment: 'kept as it is',
  users: { ben: '000000000000000000000001', cleo: '000000000000000000000002', ana: '000000000000000000000003' },
  folders: { BEN: ['ben'], CLEO: ['cleo', 'ben'], 'CLEO/Sub': ['ben'], 'CASA': ['*'], 'CAFÉ': ['cleo', 'ana'] },
  hidden_names: ['*password*', '.env'],
  hidden_folders: ['.ssh'],
};
writeFileSync(join(policyDir, 'policy.json'), JSON.stringify(POLICY, null, 2));

let app: Awaited<ReturnType<typeof buildServer>>;
const as: Record<string, { cookie: string; 'x-berlina-csrf': string }> = {};
const p = (rel: string) => Buffer.from(rel).toString('base64url');

before(async () => {
  useDb(openDb(':memory:'));
  for (const [username, groups] of [['bob', ['admins']], ['cleo', ['family']], ['pat', ['family']]] as const) {
    await createUser({ username, displayName: username, email: `${username}@example.com`, groups: [...groups], password: 'a good long password' });
    const token = createSession(username, ['pwd'], '127.0.0.1', 'test');
    as[username] = { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': loadSession(token)!.csrf };
  }
  updateUser('bob', { elementsName: 'ben' });
  app = await buildServer();
});

const get = (who: string, url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { ...as[who], ...headers } });
const send = (who: string, method: 'POST' | 'PUT', url: string, payload: unknown) => app.inject({ method, url, headers: as[who], payload: payload as object });
const names = async (who: string, root: string, rel: string) => {
  const res = await get(who, `/api/files/list?root=${root}&p=${p(rel)}`);
  assert.equal(res.statusCode, 200, res.body);
  return (res.json().entries as Array<{ name: string }>).map((e) => e.name.normalize('NFC')).sort();
};

test('Cleo sees only her Elements folders; admins see every drive', async () => {
  const mine = (await get('cleo', '/api/files/roots')).json().roots.map((r: { id: string; access: string }) => `${r.id}:${r.access}`);
  assert.deepEqual(mine, ['elements:list']);
  const admin = (await get('bob', '/api/files/roots')).json().roots.map((r: { id: string; access: string }) => `${r.id}:${r.access}`);
  assert.deepEqual(admin, ['movies:write', 'elements:write', 'cleo:read', 'extreme:read']);
  const movies = (await get('bob', '/api/files/roots')).json().roots[0];
  assert.ok(movies.size > 0 && movies.free > 0 && movies.free <= movies.size, JSON.stringify(movies));
  assert.deepEqual(await names('cleo', 'elements', ''), ['CAFÉ', 'CASA', 'CLEO']);
  // No Sub (closed by a more specific rule), no secrets, no symlink into BEN or out of the drive.
  assert.deepEqual(await names('cleo', 'elements', 'CLEO'), ['notes.txt']);
  assert.deepEqual(await names('cleo', 'elements', 'CAFÉ'), ['menu.txt']);
});

test('Cleo cannot reach BEN by any path', async () => {
  for (const rel of ['BEN', 'BEN/private.txt', 'CLEO/to-ben/private.txt', 'CLEO/Sub/deep.txt', 'CLEO/escape/hosts', 'CLEO/../BEN/private.txt', 'OTHER/o.txt']) {
    const res = await get('cleo', `/api/files/download?root=elements&p=${p(rel)}`);
    assert.ok([400, 403, 404].includes(res.statusCode), `${rel}: ${res.statusCode}`);
  }
  // The drives are case-insensitive, so rules must be too: "cleo/sub" is still closed.
  const elements = getRoot('elements');
  assert.equal(accessFor({ username: 'cleo', isAdmin: false }, elements, 'cleo/sub/deep.txt'), 'none');
  assert.equal(accessFor({ username: 'cleo', isAdmin: false }, elements, 'Ben/private.txt'), 'none');
  assert.equal(accessFor({ username: 'cleo', isAdmin: false }, elements, 'CLEO/notes.txt'), 'read');
});

test('secret-looking and system files are hidden from admins too', async () => {
  assert.deepEqual(await names('bob', 'movies', ''), ['Movies']);
  assert.equal((await get('bob', `/api/files/download?root=movies&p=${p('passwords.txt')}`)).statusCode, 404);
  const res = await send('bob', 'POST', '/api/files/mkdir', { root: 'movies', path: '', name: 'my passwords' });
  assert.equal(res.statusCode, 400);
  assert.equal((await send('bob', 'POST', '/api/files/mkdir', { root: 'movies', path: '', name: '.berlina-trash' })).statusCode, 400);
});

test('read-only drives stay read-only, even for admins', async () => {
  const res = await send('bob', 'POST', '/api/files/mkdir', { root: 'cleo', path: '', name: 'New' });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /read-only/);
});

test('sharing on Elements is written to Charlie policy.json', async () => {
  assert.equal((await send('cleo', 'POST', '/api/files/mkdir', { root: 'elements', path: 'CLEO', name: 'Nueva' })).statusCode, 403);
  // pat has no Charlie name, so can't be given Elements access.
  const refused = await send('bob', 'PUT', '/api/files/sharing', { root: 'elements', path: 'CASA', read: ['pat'], write: [] });
  assert.equal(refused.statusCode, 400);
  const res = await send('bob', 'PUT', '/api/files/sharing', { root: 'elements', path: 'CAFÉ', read: [], write: ['cleo'] });
  assert.equal(res.statusCode, 200, res.body);
  const written = JSON.parse(readFileSync(join(policyDir, 'policy.json'), 'utf8'));
  assert.deepEqual(written.folders['CAFÉ'], ['cleo', 'ana']); // ana has no Berlina account: kept
  assert.equal(written._comment, 'kept as it is');
  assert.ok(existsSync(join(policyDir, 'policy.json.before-berlina')));
  parsePolicy(JSON.stringify(written));
  await send('bob', 'PUT', '/api/files/sharing', { root: 'elements', path: 'CLEO', read: ['bob'], write: ['cleo'] });
  assert.deepEqual(JSON.parse(readFileSync(join(policyDir, 'policy.json'), 'utf8')).folders.CLEO, ['ben', 'cleo']);
  assert.equal((await send('cleo', 'POST', '/api/files/mkdir', { root: 'elements', path: 'CLEO', name: 'Nueva' })).statusCode, 200);
  assert.equal((await send('cleo', 'POST', '/api/files/mkdir', { root: 'elements', path: 'CASA', name: 'Nueva' })).statusCode, 403);
  // Sharing on other drives lives in Berlina.
  await send('bob', 'PUT', '/api/files/sharing', { root: 'movies', path: 'Movies', read: ['cleo'], write: [] });
  assert.deepEqual(await names('cleo', 'movies', ''), ['Movies']);
  assert.equal((await send('cleo', 'PUT', '/api/files/sharing', { root: 'movies', path: '', read: ['cleo'], write: ['cleo'] })).statusCode, 403);
});

test('text files: create, read, and refuse a save over someone else’s change', async () => {
  const created = await send('cleo', 'PUT', '/api/files/text', { root: 'elements', path: 'CLEO/lista.txt', text: 'uno\n' });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal((await send('cleo', 'PUT', '/api/files/text', { root: 'elements', path: 'CLEO/lista.txt', text: 'again' })).statusCode, 409);
  const opened = (await get('cleo', `/api/files/text?root=elements&p=${p('CLEO/lista.txt')}`)).json();
  assert.equal(opened.text, 'uno\n');
  assert.equal(opened.writable, true);
  const stale = await send('cleo', 'PUT', '/api/files/text', { root: 'elements', path: 'CLEO/lista.txt', text: 'x', baseMtime: opened.mtime - 5000 });
  assert.equal(stale.statusCode, 409);
  const saved = await send('cleo', 'PUT', '/api/files/text', { root: 'elements', path: 'CLEO/lista.txt', text: 'uno\ndos\n', baseMtime: opened.mtime });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(readFileSync(join(files, 'elements/CLEO/lista.txt'), 'utf8'), 'uno\ndos\n');
});

test('delete goes to the trash and can be restored; only admins delete for good', async () => {
  const t = await send('cleo', 'POST', '/api/files/trash', { root: 'elements', paths: ['CLEO/lista.txt'] });
  assert.equal(t.statusCode, 200, t.body);
  assert.ok(!existsSync(join(files, 'elements/CLEO/lista.txt')));
  const [item] = (await get('cleo', '/api/files/trash')).json().items;
  assert.equal(item.original, 'CLEO/lista.txt');
  assert.equal((await get('pat', '/api/files/trash')).json().items.length, 0);
  assert.equal((await send('cleo', 'POST', `/api/files/trash/${item.id}/restore`, {})).statusCode, 200);
  assert.equal(readFileSync(join(files, 'elements/CLEO/lista.txt'), 'utf8'), 'uno\ndos\n');

  await send('cleo', 'POST', '/api/files/trash', { root: 'elements', paths: ['CLEO/lista.txt'] });
  const [again] = (await get('bob', '/api/files/trash')).json().items;
  assert.equal((await send('cleo', 'POST', `/api/files/trash/${again.id}/delete`, { confirm: 'lista.txt' })).statusCode, 403);
  assert.equal((await send('bob', 'POST', `/api/files/trash/${again.id}/delete`, { confirm: 'nope' })).statusCode, 400);
  assert.equal((await send('bob', 'POST', `/api/files/trash/${again.id}/delete`, { confirm: 'lista.txt' })).statusCode, 200);
  // Deleting for good runs in the background; the trash reports the progress until it's done.
  await waitFor(async () => (await get('bob', '/api/files/trash')).json().items.length === 0);
  assert.ok(existsSync(join(files, 'elements/.berlina-trash/.ignore')));

  // Emptying answers at once and works through every item in the background, folders included.
  mkdirSync(join(files, 'elements/CLEO/big/sub'), { recursive: true });
  writeFileSync(join(files, 'elements/CLEO/big/sub/a.txt'), 'a');
  writeFileSync(join(files, 'elements/CLEO/b.txt'), 'b');
  await send('cleo', 'POST', '/api/files/trash', { root: 'elements', paths: ['CLEO/big', 'CLEO/b.txt'] });
  assert.equal((await send('bob', 'POST', '/api/files/trash/empty', { confirm: 'empty trash' })).json().queued, 2);
  const during = (await get('bob', '/api/files/trash')).json();
  assert.equal(during.deleting.total, 2);
  assert.equal((await get('cleo', '/api/files/trash')).json().deleting, null); // only admins see the job
  await waitFor(async () => (await get('bob', '/api/files/trash')).json().deleting?.finishedAt != null);
  const after = (await get('bob', '/api/files/trash')).json();
  assert.equal(after.items.length, 0);
  assert.deepEqual([after.deleting.done, after.deleting.failed], [2, []]);
  assert.deepEqual(readdirSync(join(files, 'elements/.berlina-trash')).sort(), ['.ignore', '.ndignore']);
});

async function waitFor(check: () => Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('resumable upload: chunks, offset checks, folders, and the free-space rule', async () => {
  const meta = (o: Record<string, string>) => Object.entries(o).map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`).join(',');
  const tus = { 'tus-resumable': '1.0.0' };
  const create = await app.inject({ method: 'POST', url: '/api/files/tus', headers: { ...as.cleo, ...tus, 'upload-length': '10', 'upload-metadata': meta({ root: 'elements', dir: 'CLEO', filename: 'up.bin', relativePath: 'Fotos/2026/up.bin' }) } });
  assert.equal(create.statusCode, 201, create.body);
  const url = create.headers.location as string;
  assert.equal((await app.inject({ method: 'HEAD', url, headers: { ...as.cleo, ...tus } })).headers['upload-offset'], '0');
  assert.equal((await app.inject({ method: 'HEAD', url, headers: { ...as.pat, ...tus } })).statusCode, 404);
  const patch = (offset: number, body: string) =>
    app.inject({ method: 'PATCH', url, headers: { ...as.cleo, ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset) }, payload: Buffer.from(body) });
  assert.equal((await patch(3, 'abc')).statusCode, 409);
  const first = await patch(0, '012345');
  assert.equal(first.statusCode, 204, first.body);
  assert.equal(first.headers['upload-offset'], '6');
  const last = await patch(6, '6789');
  assert.equal(last.statusCode, 204);
  assert.equal(decodeURIComponent(last.headers['berlina-path'] as string), 'CLEO/Fotos/2026/up.bin');
  assert.equal(readFileSync(join(files, 'elements/CLEO/Fotos/2026/up.bin'), 'utf8'), '0123456789');

  const noRoom = await app.inject({ method: 'POST', url: '/api/files/tus', headers: { ...as.bob, ...tus, 'upload-length': String(4 * 1024 ** 4), 'upload-metadata': meta({ root: 'movies', dir: '', filename: 'huge.mkv' }) } });
  assert.equal(noRoom.statusCode, 507);
  const readOnly = await app.inject({ method: 'POST', url: '/api/files/tus', headers: { ...as.cleo, ...tus, 'upload-length': '1', 'upload-metadata': meta({ root: 'elements', dir: 'CASA', filename: 'x' }) } });
  assert.equal(readOnly.statusCode, 403);
});

test('downloads: ranges, safe inline types, and folders as zip without hidden files', async () => {
  const range = await get('bob', `/api/files/download?root=movies&p=${p('Movies/film.mkv')}`, { range: 'bytes=2-5' });
  assert.equal(range.statusCode, 206);
  assert.equal(range.body, '2345');
  assert.equal(range.headers['content-range'], 'bytes 2-5/10');
  assert.match(String(range.headers['content-disposition']), /^attachment/);
  const inline = await get('cleo', `/api/files/download?root=elements&p=${p('CLEO/notes.txt')}&inline=1`);
  assert.match(String(inline.headers['content-disposition']), /^inline/);
  assert.match(String(inline.headers['content-security-policy']), /sandbox/);
  const zip = await get('bob', `/api/files/download?root=elements&p=${p('CLEO')}`);
  assert.equal(zip.statusCode, 200);
  assert.equal(zip.headers['content-type'], 'application/zip');
  const body = zip.rawPayload.toString('latin1');
  assert.ok(body.startsWith('PK'));
  assert.ok(body.includes('CLEO/notes.txt'));
  assert.ok(!body.includes('.env') && !body.includes('to-ben') && !body.includes('escape'));
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.equal(parseRange('bytes=10-', 10), 'invalid');
  assert.equal(parseRange('bytes=0-1,4-5', 10), null);
});

test('copy across drives runs in the background; move inside a drive is instant', async () => {
  const res = await send('bob', 'POST', '/api/files/transfer', { items: [{ root: 'elements', path: 'CASA' }], destRoot: 'movies', dest: '', move: false });
  assert.equal(res.statusCode, 200, res.body);
  const { job } = res.json();
  for (let i = 0; i < 50; i++) {
    const j = (await get('bob', '/api/files/jobs')).json().jobs.find((x: { id: string }) => x.id === job.id);
    if (j.state !== 'running') {
      assert.equal(j.state, 'done', j.error);
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(readFileSync(join(files, 'movies/CASA/k.txt'), 'utf8'), 'kora');
  const again = await send('bob', 'POST', '/api/files/transfer', { items: [{ root: 'elements', path: 'CASA' }], destRoot: 'movies', dest: '', move: false });
  assert.equal(again.statusCode, 409);
  const move = await send('bob', 'POST', '/api/files/transfer', { items: [{ root: 'movies', path: 'CASA' }], destRoot: 'movies', dest: 'Movies', move: true });
  assert.equal(move.statusCode, 200, move.body);
  assert.ok(existsSync(join(files, 'movies/Movies/CASA/k.txt')));
  const into = await send('bob', 'POST', '/api/files/transfer', { items: [{ root: 'movies', path: 'Movies' }], destRoot: 'movies', dest: 'Movies/CASA', move: true });
  assert.equal(into.statusCode, 400);
});

test('a drive that is not the real shared drive counts as not connected', async () => {
  process.env.BERLINA_DRIVE_FS_TYPE = String(0x65735546); // FUSE, which the test folders are not
  try {
    const roots = (await get('bob', '/api/files/roots')).json().roots as Array<{ connected: boolean }>;
    assert.ok(roots.every((r) => !r.connected));
    const res = await get('bob', `/api/files/list?root=movies&p=`);
    assert.equal(res.statusCode, 503);
    const upload = await send('bob', 'POST', '/api/files/mkdir', { root: 'movies', path: '', name: 'x' });
    assert.equal(upload.statusCode, 503);
  } finally {
    delete process.env.BERLINA_DRIVE_FS_TYPE;
  }
});

test('on Linux, a drive without its marker file counts as not connected', async () => {
  process.env.BERLINA_DRIVE_MARKER = '.berlina-drive';
  try {
    writeFileSync(join(files, 'movies', '.berlina-drive'), '');
    const roots = (await get('bob', '/api/files/roots')).json().roots as Array<{ id: string; connected: boolean }>;
    assert.equal(roots.find((r) => r.id === 'movies')?.connected, true);
    assert.equal(roots.find((r) => r.id === 'elements')?.connected, false);
    assert.equal((await get('bob', `/api/files/list?root=elements&p=`)).statusCode, 503);
    const list = (await get('bob', `/api/files/list?root=movies&p=`)).json() as { entries: Array<{ name: string }> };
    assert.ok(!list.entries.some((e) => e.name === '.berlina-drive'));
  } finally {
    delete process.env.BERLINA_DRIVE_MARKER;
    rmSync(join(files, 'movies', '.berlina-drive'), { force: true });
  }
});

test('Elements: "can change" for the whole drive lives in Berlina; folder rules still win', async () => {
  assert.equal((await send('bob', 'PUT', '/api/files/sharing', { root: 'elements', path: '', read: ['pat'], write: [] })).statusCode, 400);
  const before = readFileSync(join(policyDir, 'policy.json'), 'utf8');
  const res = await send('bob', 'PUT', '/api/files/sharing', { root: 'elements', path: '', read: ['cleo'], write: ['cleo'] });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(readFileSync(join(policyDir, 'policy.json'), 'utf8'), before); // Charlie's file untouched
  assert.equal((await send('cleo', 'POST', '/api/files/mkdir', { root: 'elements', path: '', name: 'NUEVA ARRIBA' })).statusCode, 200);
  assert.equal((await send('cleo', 'POST', '/api/files/mkdir', { root: 'elements', path: 'OTHER', name: 'x' })).statusCode, 200);
  // BEN has its own rule without her, so it stays closed until she is added there too.
  assert.equal((await get('cleo', `/api/files/list?root=elements&p=${p('BEN')}`)).statusCode, 404);
  await send('bob', 'PUT', '/api/files/sharing', { root: 'elements', path: 'BEN', read: ['bob'], write: ['cleo'] });
  assert.equal((await send('cleo', 'POST', '/api/files/mkdir', { root: 'elements', path: 'BEN', name: 'de cleo' })).statusCode, 200);
  assert.deepEqual(JSON.parse(readFileSync(join(policyDir, 'policy.json'), 'utf8')).folders.BEN, ['ben', 'cleo']);
});

test('"everyone" never includes the app-only groups', () => {
  const elements = getRoot('elements');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['family'] }, elements, 'CASA/k.txt'), 'read');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['charlie'] }, elements, 'CASA/k.txt'), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['charlie'] }, elements, ''), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['charlie', 'jellyfin'] }, elements, 'CASA/k.txt'), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['jellyfin'] }, elements, ''), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['navidrome'] }, elements, 'CASA/k.txt'), 'none');
});
