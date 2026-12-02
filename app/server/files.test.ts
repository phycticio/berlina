import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
  { id: 'mariana', name: 'Mariana', writable: false, usesPolicy: false },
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
put('elements/JAVIER/private.txt', 'javier only');
put('elements/MARIANA/notes.txt', 'hola');
put('elements/MARIANA/Sub/deep.txt', 'deep');
put('elements/MARIANA/.env', 'KEY=1');
put('elements/ESPAI KORA/k.txt', 'kora');
put('elements/OTHER/o.txt', 'nobody');
put('elements/CAFÉ/menu.txt', 'nfd name'); // decomposed É, as HFS+ stores it
symlinkSync('../JAVIER', join(files, 'elements/MARIANA/to-javier'));
symlinkSync('/etc', join(files, 'elements/MARIANA/escape'));
put('mariana/Mariana/m.txt', 'ro drive');
mkdirSync(join(files, 'extreme'));
mkdirSync(policyDir);
const POLICY = {
  _comment: 'kept as it is',
  users: { javier: '000000000000000000000001', mariana: '000000000000000000000002', ana: '000000000000000000000003' },
  folders: { JAVIER: ['javier'], MARIANA: ['mariana', 'javier'], 'MARIANA/Sub': ['javier'], 'ESPAI KORA': ['*'], 'CAFÉ': ['mariana', 'ana'] },
  hidden_names: ['*password*', '.env'],
  hidden_folders: ['.ssh'],
};
writeFileSync(join(policyDir, 'policy.json'), JSON.stringify(POLICY, null, 2));

let app: Awaited<ReturnType<typeof buildServer>>;
const as: Record<string, { cookie: string; 'x-berlina-csrf': string }> = {};
const p = (rel: string) => Buffer.from(rel).toString('base64url');

before(async () => {
  useDb(openDb(':memory:'));
  for (const [username, groups] of [['javo', ['admins']], ['mariana', ['family']], ['pat', ['family']]] as const) {
    await createUser({ username, displayName: username, email: `${username}@example.com`, groups: [...groups], password: 'a good long password' });
    const token = createSession(username, ['pwd'], '127.0.0.1', 'test');
    as[username] = { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': loadSession(token)!.csrf };
  }
  updateUser('javo', { elementsName: 'javier' });
  app = await buildServer();
});

const get = (who: string, url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { ...as[who], ...headers } });
const send = (who: string, method: 'POST' | 'PUT', url: string, payload: unknown) => app.inject({ method, url, headers: as[who], payload: payload as object });
const names = async (who: string, root: string, rel: string) => {
  const res = await get(who, `/api/files/list?root=${root}&p=${p(rel)}`);
  assert.equal(res.statusCode, 200, res.body);
  return (res.json().entries as Array<{ name: string }>).map((e) => e.name.normalize('NFC')).sort();
};

test('Mariana sees only her Elements folders; admins see every drive', async () => {
  const mine = (await get('mariana', '/api/files/roots')).json().roots.map((r: { id: string; access: string }) => `${r.id}:${r.access}`);
  assert.deepEqual(mine, ['elements:list']);
  const admin = (await get('javo', '/api/files/roots')).json().roots.map((r: { id: string; access: string }) => `${r.id}:${r.access}`);
  assert.deepEqual(admin, ['movies:write', 'elements:write', 'mariana:read', 'extreme:read']);
  const movies = (await get('javo', '/api/files/roots')).json().roots[0];
  assert.ok(movies.size > 0 && movies.free > 0 && movies.free <= movies.size, JSON.stringify(movies));
  assert.deepEqual(await names('mariana', 'elements', ''), ['CAFÉ', 'ESPAI KORA', 'MARIANA']);
  // No Sub (closed by a more specific rule), no secrets, no symlink into JAVIER or out of the drive.
  assert.deepEqual(await names('mariana', 'elements', 'MARIANA'), ['notes.txt']);
  assert.deepEqual(await names('mariana', 'elements', 'CAFÉ'), ['menu.txt']);
});

test('Mariana cannot reach JAVIER by any path', async () => {
  for (const rel of ['JAVIER', 'JAVIER/private.txt', 'MARIANA/to-javier/private.txt', 'MARIANA/Sub/deep.txt', 'MARIANA/escape/hosts', 'MARIANA/../JAVIER/private.txt', 'OTHER/o.txt']) {
    const res = await get('mariana', `/api/files/download?root=elements&p=${p(rel)}`);
    assert.ok([400, 403, 404].includes(res.statusCode), `${rel}: ${res.statusCode}`);
  }
  // The drives are case-insensitive, so rules must be too: "mariana/sub" is still closed.
  const elements = getRoot('elements');
  assert.equal(accessFor({ username: 'mariana', isAdmin: false }, elements, 'mariana/sub/deep.txt'), 'none');
  assert.equal(accessFor({ username: 'mariana', isAdmin: false }, elements, 'Javier/private.txt'), 'none');
  assert.equal(accessFor({ username: 'mariana', isAdmin: false }, elements, 'MARIANA/notes.txt'), 'read');
});

test('secret-looking and system files are hidden from admins too', async () => {
  assert.deepEqual(await names('javo', 'movies', ''), ['Movies']);
  assert.equal((await get('javo', `/api/files/download?root=movies&p=${p('passwords.txt')}`)).statusCode, 404);
  const res = await send('javo', 'POST', '/api/files/mkdir', { root: 'movies', path: '', name: 'my passwords' });
  assert.equal(res.statusCode, 400);
  assert.equal((await send('javo', 'POST', '/api/files/mkdir', { root: 'movies', path: '', name: '.berlina-trash' })).statusCode, 400);
});

test('read-only drives stay read-only, even for admins', async () => {
  const res = await send('javo', 'POST', '/api/files/mkdir', { root: 'mariana', path: '', name: 'New' });
  assert.equal(res.statusCode, 403);
  assert.match(res.json().error, /read-only/);
});

test('sharing on Elements is written to Charlie policy.json', async () => {
  assert.equal((await send('mariana', 'POST', '/api/files/mkdir', { root: 'elements', path: 'MARIANA', name: 'Nueva' })).statusCode, 403);
  // pat has no Charlie name, so can't be given Elements access.
  const refused = await send('javo', 'PUT', '/api/files/sharing', { root: 'elements', path: 'ESPAI KORA', read: ['pat'], write: [] });
  assert.equal(refused.statusCode, 400);
  const res = await send('javo', 'PUT', '/api/files/sharing', { root: 'elements', path: 'CAFÉ', read: [], write: ['mariana'] });
  assert.equal(res.statusCode, 200, res.body);
  const written = JSON.parse(readFileSync(join(policyDir, 'policy.json'), 'utf8'));
  assert.deepEqual(written.folders['CAFÉ'], ['mariana', 'ana']); // ana has no Berlina account: kept
  assert.equal(written._comment, 'kept as it is');
  assert.ok(existsSync(join(policyDir, 'policy.json.before-berlina')));
  parsePolicy(JSON.stringify(written));
  await send('javo', 'PUT', '/api/files/sharing', { root: 'elements', path: 'MARIANA', read: ['javo'], write: ['mariana'] });
  assert.deepEqual(JSON.parse(readFileSync(join(policyDir, 'policy.json'), 'utf8')).folders.MARIANA, ['javier', 'mariana']);
  assert.equal((await send('mariana', 'POST', '/api/files/mkdir', { root: 'elements', path: 'MARIANA', name: 'Nueva' })).statusCode, 200);
  assert.equal((await send('mariana', 'POST', '/api/files/mkdir', { root: 'elements', path: 'ESPAI KORA', name: 'Nueva' })).statusCode, 403);
  // Sharing on other drives lives in Berlina.
  await send('javo', 'PUT', '/api/files/sharing', { root: 'movies', path: 'Movies', read: ['mariana'], write: [] });
  assert.deepEqual(await names('mariana', 'movies', ''), ['Movies']);
  assert.equal((await send('mariana', 'PUT', '/api/files/sharing', { root: 'movies', path: '', read: ['mariana'], write: ['mariana'] })).statusCode, 403);
});

test('text files: create, read, and refuse a save over someone else’s change', async () => {
  const created = await send('mariana', 'PUT', '/api/files/text', { root: 'elements', path: 'MARIANA/lista.txt', text: 'uno\n' });
  assert.equal(created.statusCode, 200, created.body);
  assert.equal((await send('mariana', 'PUT', '/api/files/text', { root: 'elements', path: 'MARIANA/lista.txt', text: 'again' })).statusCode, 409);
  const opened = (await get('mariana', `/api/files/text?root=elements&p=${p('MARIANA/lista.txt')}`)).json();
  assert.equal(opened.text, 'uno\n');
  assert.equal(opened.writable, true);
  const stale = await send('mariana', 'PUT', '/api/files/text', { root: 'elements', path: 'MARIANA/lista.txt', text: 'x', baseMtime: opened.mtime - 5000 });
  assert.equal(stale.statusCode, 409);
  const saved = await send('mariana', 'PUT', '/api/files/text', { root: 'elements', path: 'MARIANA/lista.txt', text: 'uno\ndos\n', baseMtime: opened.mtime });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(readFileSync(join(files, 'elements/MARIANA/lista.txt'), 'utf8'), 'uno\ndos\n');
});

test('delete goes to the trash and can be restored; only admins delete for good', async () => {
  const t = await send('mariana', 'POST', '/api/files/trash', { root: 'elements', paths: ['MARIANA/lista.txt'] });
  assert.equal(t.statusCode, 200, t.body);
  assert.ok(!existsSync(join(files, 'elements/MARIANA/lista.txt')));
  const [item] = (await get('mariana', '/api/files/trash')).json().items;
  assert.equal(item.original, 'MARIANA/lista.txt');
  assert.equal((await get('pat', '/api/files/trash')).json().items.length, 0);
  assert.equal((await send('mariana', 'POST', `/api/files/trash/${item.id}/restore`, {})).statusCode, 200);
  assert.equal(readFileSync(join(files, 'elements/MARIANA/lista.txt'), 'utf8'), 'uno\ndos\n');

  await send('mariana', 'POST', '/api/files/trash', { root: 'elements', paths: ['MARIANA/lista.txt'] });
  const [again] = (await get('javo', '/api/files/trash')).json().items;
  assert.equal((await send('mariana', 'POST', `/api/files/trash/${again.id}/delete`, { confirm: 'lista.txt' })).statusCode, 403);
  assert.equal((await send('javo', 'POST', `/api/files/trash/${again.id}/delete`, { confirm: 'nope' })).statusCode, 400);
  assert.equal((await send('javo', 'POST', `/api/files/trash/${again.id}/delete`, { confirm: 'lista.txt' })).statusCode, 200);
  // Deleting for good runs in the background; the trash reports the progress until it's done.
  await waitFor(async () => (await get('javo', '/api/files/trash')).json().items.length === 0);
  assert.ok(existsSync(join(files, 'elements/.berlina-trash/.ignore')));

  // Emptying answers at once and works through every item in the background, folders included.
  mkdirSync(join(files, 'elements/MARIANA/big/sub'), { recursive: true });
  writeFileSync(join(files, 'elements/MARIANA/big/sub/a.txt'), 'a');
  writeFileSync(join(files, 'elements/MARIANA/b.txt'), 'b');
  await send('mariana', 'POST', '/api/files/trash', { root: 'elements', paths: ['MARIANA/big', 'MARIANA/b.txt'] });
  assert.equal((await send('javo', 'POST', '/api/files/trash/empty', { confirm: 'empty trash' })).json().queued, 2);
  const during = (await get('javo', '/api/files/trash')).json();
  assert.equal(during.deleting.total, 2);
  assert.equal((await get('mariana', '/api/files/trash')).json().deleting, null); // only admins see the job
  await waitFor(async () => (await get('javo', '/api/files/trash')).json().deleting?.finishedAt != null);
  const after = (await get('javo', '/api/files/trash')).json();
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
  const create = await app.inject({ method: 'POST', url: '/api/files/tus', headers: { ...as.mariana, ...tus, 'upload-length': '10', 'upload-metadata': meta({ root: 'elements', dir: 'MARIANA', filename: 'up.bin', relativePath: 'Fotos/2026/up.bin' }) } });
  assert.equal(create.statusCode, 201, create.body);
  const url = create.headers.location as string;
  assert.equal((await app.inject({ method: 'HEAD', url, headers: { ...as.mariana, ...tus } })).headers['upload-offset'], '0');
  assert.equal((await app.inject({ method: 'HEAD', url, headers: { ...as.pat, ...tus } })).statusCode, 404);
  const patch = (offset: number, body: string) =>
    app.inject({ method: 'PATCH', url, headers: { ...as.mariana, ...tus, 'content-type': 'application/offset+octet-stream', 'upload-offset': String(offset) }, payload: Buffer.from(body) });
  assert.equal((await patch(3, 'abc')).statusCode, 409);
  const first = await patch(0, '012345');
  assert.equal(first.statusCode, 204, first.body);
  assert.equal(first.headers['upload-offset'], '6');
  const last = await patch(6, '6789');
  assert.equal(last.statusCode, 204);
  assert.equal(decodeURIComponent(last.headers['berlina-path'] as string), 'MARIANA/Fotos/2026/up.bin');
  assert.equal(readFileSync(join(files, 'elements/MARIANA/Fotos/2026/up.bin'), 'utf8'), '0123456789');

  const noRoom = await app.inject({ method: 'POST', url: '/api/files/tus', headers: { ...as.javo, ...tus, 'upload-length': String(4 * 1024 ** 4), 'upload-metadata': meta({ root: 'movies', dir: '', filename: 'huge.mkv' }) } });
  assert.equal(noRoom.statusCode, 507);
  const readOnly = await app.inject({ method: 'POST', url: '/api/files/tus', headers: { ...as.mariana, ...tus, 'upload-length': '1', 'upload-metadata': meta({ root: 'elements', dir: 'ESPAI KORA', filename: 'x' }) } });
  assert.equal(readOnly.statusCode, 403);
});

test('downloads: ranges, safe inline types, and folders as zip without hidden files', async () => {
  const range = await get('javo', `/api/files/download?root=movies&p=${p('Movies/film.mkv')}`, { range: 'bytes=2-5' });
  assert.equal(range.statusCode, 206);
  assert.equal(range.body, '2345');
  assert.equal(range.headers['content-range'], 'bytes 2-5/10');
  assert.match(String(range.headers['content-disposition']), /^attachment/);
  const inline = await get('mariana', `/api/files/download?root=elements&p=${p('MARIANA/notes.txt')}&inline=1`);
  assert.match(String(inline.headers['content-disposition']), /^inline/);
  assert.match(String(inline.headers['content-security-policy']), /sandbox/);
  const zip = await get('javo', `/api/files/download?root=elements&p=${p('MARIANA')}`);
  assert.equal(zip.statusCode, 200);
  assert.equal(zip.headers['content-type'], 'application/zip');
  const body = zip.rawPayload.toString('latin1');
  assert.ok(body.startsWith('PK'));
  assert.ok(body.includes('MARIANA/notes.txt'));
  assert.ok(!body.includes('.env') && !body.includes('to-javier') && !body.includes('escape'));
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.equal(parseRange('bytes=10-', 10), 'invalid');
  assert.equal(parseRange('bytes=0-1,4-5', 10), null);
});

test('copy across drives runs in the background; move inside a drive is instant', async () => {
  const res = await send('javo', 'POST', '/api/files/transfer', { items: [{ root: 'elements', path: 'ESPAI KORA' }], destRoot: 'movies', dest: '', move: false });
  assert.equal(res.statusCode, 200, res.body);
  const { job } = res.json();
  for (let i = 0; i < 50; i++) {
    const j = (await get('javo', '/api/files/jobs')).json().jobs.find((x: { id: string }) => x.id === job.id);
    if (j.state !== 'running') {
      assert.equal(j.state, 'done', j.error);
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(readFileSync(join(files, 'movies/ESPAI KORA/k.txt'), 'utf8'), 'kora');
  const again = await send('javo', 'POST', '/api/files/transfer', { items: [{ root: 'elements', path: 'ESPAI KORA' }], destRoot: 'movies', dest: '', move: false });
  assert.equal(again.statusCode, 409);
  const move = await send('javo', 'POST', '/api/files/transfer', { items: [{ root: 'movies', path: 'ESPAI KORA' }], destRoot: 'movies', dest: 'Movies', move: true });
  assert.equal(move.statusCode, 200, move.body);
  assert.ok(existsSync(join(files, 'movies/Movies/ESPAI KORA/k.txt')));
  const into = await send('javo', 'POST', '/api/files/transfer', { items: [{ root: 'movies', path: 'Movies' }], destRoot: 'movies', dest: 'Movies/ESPAI KORA', move: true });
  assert.equal(into.statusCode, 400);
});

test('a drive that is not the real shared drive counts as not connected', async () => {
  process.env.BERLINA_DRIVE_FS_TYPE = String(0x65735546); // FUSE, which the test folders are not
  try {
    const roots = (await get('javo', '/api/files/roots')).json().roots as Array<{ connected: boolean }>;
    assert.ok(roots.every((r) => !r.connected));
    const res = await get('javo', `/api/files/list?root=movies&p=`);
    assert.equal(res.statusCode, 503);
    const upload = await send('javo', 'POST', '/api/files/mkdir', { root: 'movies', path: '', name: 'x' });
    assert.equal(upload.statusCode, 503);
  } finally {
    delete process.env.BERLINA_DRIVE_FS_TYPE;
  }
});

test('Elements: "can change" for the whole drive lives in Berlina; folder rules still win', async () => {
  assert.equal((await send('javo', 'PUT', '/api/files/sharing', { root: 'elements', path: '', read: ['pat'], write: [] })).statusCode, 400);
  const before = readFileSync(join(policyDir, 'policy.json'), 'utf8');
  const res = await send('javo', 'PUT', '/api/files/sharing', { root: 'elements', path: '', read: ['mariana'], write: ['mariana'] });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(readFileSync(join(policyDir, 'policy.json'), 'utf8'), before); // Charlie's file untouched
  assert.equal((await send('mariana', 'POST', '/api/files/mkdir', { root: 'elements', path: '', name: 'NUEVA ARRIBA' })).statusCode, 200);
  assert.equal((await send('mariana', 'POST', '/api/files/mkdir', { root: 'elements', path: 'OTHER', name: 'x' })).statusCode, 200);
  // JAVIER has its own rule without her, so it stays closed until she is added there too.
  assert.equal((await get('mariana', `/api/files/list?root=elements&p=${p('JAVIER')}`)).statusCode, 404);
  await send('javo', 'PUT', '/api/files/sharing', { root: 'elements', path: 'JAVIER', read: ['javo'], write: ['mariana'] });
  assert.equal((await send('mariana', 'POST', '/api/files/mkdir', { root: 'elements', path: 'JAVIER', name: 'de mariana' })).statusCode, 200);
  assert.deepEqual(JSON.parse(readFileSync(join(policyDir, 'policy.json'), 'utf8')).folders.JAVIER, ['javier', 'mariana']);
});

test('"everyone" never includes the app-only groups', () => {
  const elements = getRoot('elements');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['family'] }, elements, 'ESPAI KORA/k.txt'), 'read');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['charlie'] }, elements, 'ESPAI KORA/k.txt'), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['charlie'] }, elements, ''), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['charlie', 'jellyfin'] }, elements, 'ESPAI KORA/k.txt'), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['jellyfin'] }, elements, ''), 'none');
  assert.equal(accessFor({ username: 'pat', isAdmin: false, groups: ['navidrome'] }, elements, 'ESPAI KORA/k.txt'), 'none');
});
