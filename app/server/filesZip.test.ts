import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { db, openDb, useDb } from './db.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession, loadSession } from './sessions.ts';
import { createUser } from './users.ts';

const base = mkdtempSync(join(tmpdir(), 'berlina-zip-'));
const files = join(base, 'files');
process.env.BERLINA_FILES_DIR = files;
process.env.BERLINA_DRIVES = JSON.stringify([
  { id: 'movies', name: 'Movies', writable: true, usesPolicy: false },
  { id: 'elements', name: 'Elements', writable: true, usesPolicy: true },
]);
process.env.BERLINA_PREVIEW_DIR = join(base, 'previews');
process.env.BERLINA_ELEMENTS_POLICY = join(base, 'policy.json');
process.env.BERLINA_AUTHELIA_USERS_FILE = join(base, 'users.yml');

function put(path: string, text = 'x') {
  mkdirSync(join(files, path, '..'), { recursive: true });
  writeFileSync(join(files, path), text);
}
put('movies/Shoot/a.txt', 'file a');
put('movies/Shoot/c.jpg', 'file c');
put('movies/Shoot/Day 2/b.txt', 'file b');
put('movies/Shoot/passwords.txt', 'hidden from everyone');
put('movies/Private/secret.txt', 'not for mariana');
put('movies/Loose.txt', 'a loose file');
mkdirSync(join(files, 'elements'), { recursive: true });
mkdirSync(join(base, 'previews'));
writeFileSync(join(base, 'policy.json'), JSON.stringify({ users: {}, folders: {}, hidden_names: ['*password*'] }));

let app: Awaited<ReturnType<typeof buildServer>>;
const as: Record<string, { cookie: string; 'x-berlina-csrf': string }> = {};
const get = (who: string, url: string) => app.inject({ method: 'GET', url, headers: as[who] });
const post = (who: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url: '/api/files/zip', headers: { ...as[who], ...headers }, payload: payload as object });

before(async () => {
  useDb(openDb(':memory:'));
  for (const [username, groups] of [['javo', ['admins']], ['mariana', ['family']], ['pat', ['family']]] as const) {
    await createUser({ username, displayName: username, email: `${username}@example.com`, groups: [...groups], password: 'a good long password' });
    const token = createSession(username, ['pwd'], '127.0.0.1', 'test');
    as[username] = { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': loadSession(token)!.csrf };
  }
  db().prepare("INSERT INTO folder_rules (root, path, subject, access, updated_at) VALUES ('movies', 'Shoot', 'mariana', 'read', '')").run();
  app = await buildServer();
});

test('chosen files and folders download as one zip named after their folder', async () => {
  const res = await post('mariana', { root: 'movies', folder: 'Shoot', names: ['a.txt', 'Day 2'] });
  assert.equal(res.statusCode, 200, res.body);
  const { url, items } = res.json();
  assert.equal(items, 2);
  assert.match(url, /^\/api\/files\/zip\/[A-Za-z0-9_-]{20,}$/);

  const zip = await get('mariana', url);
  assert.equal(zip.statusCode, 200, zip.body);
  assert.equal(zip.headers['content-type'], 'application/zip');
  assert.match(String(zip.headers['content-disposition']), /Shoot\.zip/);
  const body = zip.rawPayload.toString('latin1');
  assert.ok(body.includes('a.txt') && body.includes('Day 2/b.txt'), 'both chosen items are in the zip');
  assert.ok(!body.includes('c.jpg') && !body.includes('passwords'), 'nothing that was not chosen, nothing hidden');

  const log = db().prepare("SELECT actor, target FROM audit WHERE action = 'file.download-zip' ORDER BY id").all() as Array<{ actor: string; target: string }>;
  assert.deepEqual({ ...log.at(-1) }, { actor: 'mariana', target: '2 items' });

  // The ticket can be used again while it lasts (a retried download), but only by the same person.
  assert.equal((await get('mariana', url)).statusCode, 200);
  assert.equal((await get('pat', url)).statusCode, 404);
});

test('a zip at the top of a drive is named after the drive', async () => {
  const res = await post('javo', { root: 'movies', folder: '', names: ['Loose.txt', 'Private'] });
  assert.equal(res.statusCode, 200, res.body);
  const zip = await get('javo', res.json().url);
  assert.match(String(zip.headers['content-disposition']), /Movies\.zip/);
  assert.ok(zip.rawPayload.toString('latin1').includes('Private/secret.txt'));
});

test('only what the person can read goes in, and nothing outside the folder', async () => {
  assert.equal((await post('mariana', { root: 'movies', folder: '', names: ['Private', 'Shoot'] })).statusCode, 404);
  assert.equal((await post('mariana', { root: 'movies', folder: 'Shoot', names: ['a.txt', 'passwords.txt'] })).statusCode, 404);
  assert.equal((await post('pat', { root: 'movies', folder: 'Shoot', names: ['a.txt'] })).statusCode, 404);
  for (const names of [['../Private'], ['Day 2/b.txt'], ['..'], [], 'a.txt', [42]]) {
    assert.equal((await post('mariana', { root: 'movies', folder: 'Shoot', names })).statusCode, 400, JSON.stringify(names));
  }
  assert.equal((await post('mariana', { root: 'movies', folder: '../movies/Shoot', names: ['a.txt'] })).statusCode, 400);
  assert.equal((await post('mariana', { root: 'nope', folder: '', names: ['a.txt'] })).statusCode, 404);
});

test('asking for a zip needs the CSRF token, and unknown tickets are refused', async () => {
  const res = await post('mariana', { root: 'movies', folder: 'Shoot', names: ['a.txt'] }, { 'x-berlina-csrf': 'wrong' });
  assert.equal(res.statusCode, 403);
  assert.equal((await get('mariana', '/api/files/zip/not-a-ticket')).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/api/files/zip/not-a-ticket' })).statusCode, 401);
});

test('a selection too big for one zip is refused before anything is sent', async () => {
  process.env.BERLINA_ZIP_MAX_FILES = '2';
  try {
    const res = await post('mariana', { root: 'movies', folder: 'Shoot', names: ['a.txt', 'Day 2', 'c.jpg'] });
    assert.equal(res.statusCode, 413, res.body);
    assert.match(res.json().error, /too much for one zip/);
    const folder = await get('javo', '/api/files/download?root=movies&p=' + Buffer.from('Shoot').toString('base64url'));
    assert.equal(folder.statusCode, 413, 'a folder link is held to the same limit');
    const ok = await post('mariana', { root: 'movies', folder: 'Shoot', names: ['a.txt', 'Day 2'] });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.deepEqual({ files: ok.json().files, size: ok.json().size }, { files: 2, size: 12 });
  } finally {
    delete process.env.BERLINA_ZIP_MAX_FILES;
  }
});

test('a walk stops as soon as the download is abandoned', async () => {
  const { ZipBudget, walk } = await import('./fileTransfer.ts');
  const { allRoots, openItem } = await import('./files.ts');
  const gaveUp = new AbortController();
  gaveUp.abort();
  const viewer = { username: 'javo', isAdmin: true, groups: ['admins'] };
  const root = allRoots().find((r) => r.id === 'movies')!;
  const item = await openItem(viewer, root, 'Shoot', 'read');
  await assert.rejects(walk(viewer, root, item.rules, item.abs, item.realRel, '', undefined, new ZipBudget(gaveUp.signal)), { status: 499 });
});
