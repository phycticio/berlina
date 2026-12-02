import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { db, openDb, useDb } from './db.ts';
import { setSender, type Mail } from './mail.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession, loadSession } from './sessions.ts';
import { LIMITS, sweepShares } from './shares.ts';
import { createUser, updateUser } from './users.ts';

const base = mkdtempSync(join(tmpdir(), 'berlina-shares-'));
const files = join(base, 'files');
process.env.BERLINA_FILES_DIR = files;
process.env.BERLINA_DRIVES = JSON.stringify([   // what scripts/config.mjs writes from berlina.yaml
  { id: 'movies', name: 'Movies', writable: true, usesPolicy: false },
  { id: 'elements', name: 'Elements', writable: true, usesPolicy: true },
  { id: 'mariana', name: 'Mariana', writable: false, usesPolicy: false },
  { id: 'extreme', name: 'Extreme', writable: false, usesPolicy: false },
]);
process.env.BERLINA_PREVIEW_DIR = join(base, 'previews');
process.env.BERLINA_ELEMENTS_POLICY = join(base, 'policy.json');
process.env.BERLINA_AUTHELIA_USERS_FILE = join(base, 'users.yml');

function put(path: string, text = 'x') {
  mkdirSync(join(files, path, '..'), { recursive: true });
  writeFileSync(join(files, path), text);
}
put('movies/Shoot/a.txt', 'file a');
put('movies/Shoot/Day 2/b.txt', 'file b');
put('movies/Shoot/passwords.txt', 'hidden from everyone');
put('movies/Private/secret.txt', 'not shared');
put('movies/Loose.txt', 'a loose file');
symlinkSync('../Private', join(files, 'movies/Shoot/to-private'));
for (const d of ['elements', 'mariana', 'extreme']) mkdirSync(join(files, d), { recursive: true });
mkdirSync(join(base, 'previews'));
writeFileSync(join(base, 'policy.json'), JSON.stringify({ users: {}, folders: {}, hidden_names: ['*password*', '.env'] }));

let app: Awaited<ReturnType<typeof buildServer>>;
const as: Record<string, { cookie: string; 'x-berlina-csrf': string }> = {};
const p = (rel: string) => Buffer.from(rel).toString('base64url');
const get = (who: string | null, url: string, headers: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { ...(who ? as[who] : {}), ...headers } });
const send = (who: string, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers: as[who], ...(payload === undefined ? {} : { payload: payload as object }) });
const pub = (token: string, rest = '') => `/api/public/share/${token}${rest}`;
const tokenOf = (link: string) => link.slice(link.lastIndexOf('/') + 1);
const inDays = (d: number) => Date.now() + d * 24 * 60 * 60 * 1000;

async function makeShare(who: string, body: Record<string, unknown>) {
  const res = await send(who, 'POST', '/api/shares', { title: 'Shoot for Ana', expiresAt: inDays(7), ...body });
  assert.equal(res.statusCode, 200, res.body);
  const detail = (await get(who, `/api/shares/${res.json().id}`)).json();
  return { id: res.json().id as string, token: tokenOf(detail.link), detail };
}

before(async () => {
  useDb(openDb(':memory:'));
  for (const [username, groups] of [['javo', ['admins']], ['mariana', ['family']], ['pat', ['family']]] as const) {
    await createUser({ username, displayName: username === 'mariana' ? 'Mariana' : username, email: `${username}@example.com`, groups: [...groups], password: 'a good long password' });
    const token = createSession(username, ['pwd'], '127.0.0.1', 'test');
    as[username] = { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': loadSession(token)!.csrf };
  }
  // Mariana can see Movies/Shoot only.
  db().prepare("INSERT INTO folder_rules (root, path, subject, access, updated_at) VALUES ('movies', 'Shoot', 'mariana', 'read', '')").run();
  app = await buildServer();
});

test('a link holds only what its owner can read, never a whole drive', async () => {
  const bad = [
    [{ root: 'movies', path: 'Private/secret.txt' }, 404],
    [{ root: 'movies', path: '' }, 403], // Mariana sees only names at the top of Movies
    [{ root: 'movies', path: 'Shoot/../Private' }, 400],
    [{ root: 'movies', path: 'Shoot/passwords.txt' }, 404],
  ] as const;
  for (const [item, code] of bad) {
    const res = await send('mariana', 'POST', '/api/shares', { title: 'x', expiresAt: inDays(1), items: [item] });
    assert.equal(res.statusCode, code, `${item.path}: ${res.body}`);
  }
  const drive = await send('javo', 'POST', '/api/shares', { title: 'x', expiresAt: inDays(1), items: [{ root: 'movies', path: '' }] });
  assert.equal(drive.statusCode, 400, 'not even admins share a whole drive');
  assert.match(drive.json().error, /whole drive/);
  assert.equal((await send('mariana', 'POST', '/api/shares', { title: 'x', expiresAt: inDays(400), items: [{ root: 'movies', path: 'Shoot' }] })).statusCode, 400, 'at most a year');
  assert.equal((await send('mariana', 'POST', '/api/shares', { title: 'x', expiresAt: Date.now() - 1, items: [{ root: 'movies', path: 'Shoot' }] })).statusCode, 400, 'not in the past');
  assert.equal((await send('mariana', 'POST', '/api/shares', { title: '  ', expiresAt: inDays(1), items: [{ root: 'movies', path: 'Shoot' }] })).statusCode, 400, 'needs a name');
  assert.equal((await send('mariana', 'POST', '/api/shares', { title: 'x', expiresAt: inDays(1), password: 'short', items: [{ root: 'movies', path: 'Shoot' }] })).statusCode, 400, 'password too short');
});

test('anyone with the link sees and downloads the shared items, and nothing else', async () => {
  const { id, token, detail } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Shoot/a.txt' }, { root: 'movies', path: 'Shoot/Day 2' }] });
  assert.equal(detail.items.length, 2);
  assert.ok(detail.link.startsWith('https://berlina.mody.es/s/'), detail.link);

  const top = await get(null, pub(token));
  assert.equal(top.statusCode, 200, top.body);
  assert.equal(top.headers['x-robots-tag'], 'noindex, nofollow');
  const t = top.json();
  assert.equal(t.title, 'Shoot for Ana');
  assert.equal(t.ownerName, 'Mariana');
  assert.deepEqual(t.entries.map((e: { name: string; type: string }) => `${e.type}:${e.name}`).sort(), ['dir:Day 2', 'file:a.txt']);
  const fileId = t.entries.find((e: { name: string }) => e.name === 'a.txt').id;
  const dirId = t.entries.find((e: { name: string }) => e.name === 'Day 2').id;

  const a = await get(null, pub(token, `/download?i=${fileId}`));
  assert.equal(a.statusCode, 200);
  assert.equal(a.body, 'file a');
  assert.match(String(a.headers['content-disposition']), /attachment; filename="a.txt"/);

  const inside = (await get(null, pub(token, `/list?i=${dirId}`))).json();
  assert.deepEqual(inside.entries.map((e: { name: string }) => e.name), ['b.txt']);
  assert.equal((await get(null, pub(token, `/download?i=${dirId}&p=${p('b.txt')}`))).body, 'file b');

  // Nothing outside the shared items: a sibling, the parent, .., another item's id, a sub-path of a file.
  for (const url of [`/download?i=${dirId}&p=${p('../a.txt')}`, `/download?i=${dirId}&p=${p('../../Private/secret.txt')}`, `/download?i=${fileId}&p=${p('x')}`, '/download?i=999999', `/list?i=${dirId}&p=${p('..')}`]) {
    const res = await get(null, pub(token, url));
    assert.ok([400, 404].includes(res.statusCode), `${url} gave ${res.statusCode}: ${res.body}`);
  }
  // The session-protected API stays closed to link visitors.
  assert.equal((await get(null, `/api/files/download?root=movies&p=${p('Shoot/a.txt')}`)).statusCode, 401);

  const zip = await get(null, pub(token, '/zip'));
  assert.equal(zip.statusCode, 200);
  assert.equal(zip.headers['content-type'], 'application/zip');
  assert.match(String(zip.headers['content-disposition']), /Shoot for Ana\.zip/);
  const names = zip.rawPayload.toString('latin1');
  assert.ok(names.includes('a.txt') && names.includes('Day 2/b.txt') && !names.includes('secret'), 'zip holds the two items');

  const after = (await get('mariana', `/api/shares/${id}`)).json();
  assert.equal(after.opens, 1);
  assert.equal(after.downloads, 3, 'two files and one zip');
  const log = db().prepare("SELECT actor, action FROM audit WHERE actor = ? ORDER BY id").all(`share:${id}`) as Array<{ actor: string; action: string }>;
  assert.deepEqual(log.map((l) => l.action), ['file.download', 'file.download', 'file.download-zip']);
});

test('a shared folder never leads out of itself: symlinks and hidden files stay out', async () => {
  const { token } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Shoot' }] });
  const t = (await get(null, pub(token))).json();
  const shoot = t.entries[0].id;
  const names = (await get(null, pub(token, `/list?i=${shoot}`))).json().entries.map((e: { name: string }) => e.name).sort();
  assert.deepEqual(names, ['Day 2', 'a.txt'], 'no passwords.txt, no symlink');
  for (const rel of ['to-private/secret.txt', 'to-private', 'passwords.txt']) {
    assert.equal((await get(null, pub(token, `/download?i=${shoot}&p=${p(rel)}`))).statusCode, 404, rel);
  }
});

test('a password locks the link; wrong guesses are limited; a new password signs everyone out', async () => {
  const { id, token } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Shoot/a.txt' }], password: 'blue horse 42' });
  const locked = await get(null, pub(token));
  assert.equal(locked.statusCode, 200);
  assert.deepEqual(locked.json(), { state: 'locked', ownerName: 'Mariana' }, 'no title or items before the password');
  assert.equal((await get(null, pub(token, '/download?i=1'))).statusCode, 401);
  assert.equal((await get(null, pub(token, '/zip'))).statusCode, 401);

  const tryPw = (password: string, ip: string) => app.inject({ method: 'POST', url: pub(token, '/unlock'), headers: { 'cf-connecting-ip': ip }, payload: { password } });
  assert.equal((await app.inject({ method: 'POST', url: pub(token, '/unlock'), headers: { 'content-type': 'text/plain' }, payload: 'blue horse 42' })).statusCode, 415);
  for (let i = 0; i < 5; i++) assert.equal((await tryPw('wrong', '203.0.113.9')).statusCode, 403);
  const blocked = await tryPw('blue horse 42', '203.0.113.9');
  assert.equal(blocked.statusCode, 429, 'even the right password waits after 5 wrong ones');
  assert.ok(Number(blocked.headers['retry-after']) > 0);

  const ok = await tryPw('blue horse 42', '198.51.100.7');
  assert.equal(ok.statusCode, 200, ok.body);
  const cookie = ok.cookies.find((c) => c.name === `__Host-bshare-${id}`)!;
  assert.ok(cookie.httpOnly && cookie.secure && cookie.sameSite === 'Lax' && cookie.path === '/');
  const withCookie = { cookie: `${cookie.name}=${cookie.value}` };
  assert.equal((await get(null, pub(token), withCookie)).json().title, 'Shoot for Ana');
  assert.equal((await get(null, pub(token, `/download?i=${(await get(null, pub(token), withCookie)).json().entries[0].id}`), withCookie)).body, 'file a');

  assert.equal((await send('mariana', 'PATCH', `/api/shares/${id}`, { password: 'green horse 43' })).statusCode, 200);
  assert.equal((await get(null, pub(token), withCookie)).json().state, 'locked', 'the old unlock is gone');
  assert.equal((await send('mariana', 'PATCH', `/api/shares/${id}`, { password: null })).statusCode, 200);
  assert.equal((await get(null, pub(token))).json().title, 'Shoot for Ana', 'no password any more');
  const fails = db().prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'share.unlock' AND ok = 0 AND target = ?").get(id) as { n: number };
  assert.equal(fails.n, 5);
});

test('links end on their date, can be extended, and are removed 30 days later', async () => {
  const { id, token } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Shoot/a.txt' }] });
  db().prepare('UPDATE shares SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, id);
  const ended = await get(null, pub(token));
  assert.equal(ended.statusCode, 410);
  assert.deepEqual(ended.json(), { state: 'expired', ownerName: 'Mariana' });
  assert.equal((await get(null, pub(token, '/download?i=1'))).statusCode, 410);
  assert.equal((await send('mariana', 'PATCH', `/api/shares/${id}`, { expiresAt: inDays(2) })).statusCode, 200);
  assert.equal((await get(null, pub(token))).statusCode, 200);

  db().prepare('UPDATE shares SET expires_at = ? WHERE id = ?').run(inDays(-(LIMITS.keepExpiredDays + 1)), id);
  sweepShares();
  assert.equal((await get('mariana', `/api/shares/${id}`)).statusCode, 404);
});

test('the link follows its owner: lost access hides items, a disabled owner ends it, a new link replaces the old', async () => {
  db().prepare("INSERT INTO folder_rules (root, path, subject, access, updated_at) VALUES ('movies', 'Loose.txt', 'mariana', 'read', '')").run();
  const { id, token } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Loose.txt' }, { root: 'movies', path: 'Shoot/a.txt' }] });
  db().prepare("DELETE FROM folder_rules WHERE path = 'Loose.txt'").run();
  const t = (await get(null, pub(token))).json();
  assert.deepEqual(t.entries.map((e: { name: string }) => e.name), ['a.txt']);
  const detail = (await get('mariana', `/api/shares/${id}`)).json();
  assert.deepEqual(detail.items.map((i: { name: string; missing: boolean }) => `${i.name}:${i.missing}`), ['Loose.txt:true', 'a.txt:false']);

  const fresh = await send('mariana', 'POST', `/api/shares/${id}/new-link`);
  assert.equal(fresh.statusCode, 200);
  const token2 = tokenOf((await get('mariana', `/api/shares/${id}`)).json().link);
  assert.notEqual(token2, token);
  assert.equal((await get(null, pub(token))).statusCode, 404, 'the old link is dead');
  assert.equal((await get(null, pub(token2))).statusCode, 200);

  updateUser('mariana', { disabled: true });
  assert.equal((await get(null, pub(token2))).statusCode, 404);
  updateUser('mariana', { disabled: false });
  const session = createSession('mariana', ['pwd'], '127.0.0.1', 'test');
  as.mariana = { cookie: `${SESSION_COOKIE}=${session}`, 'x-berlina-csrf': loadSession(session)!.csrf };
  assert.equal((await get(null, pub(token2))).statusCode, 200);
});

test('only the owner and admins manage a link; only the owner adds to it', async () => {
  const { id } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Shoot/a.txt' }] });
  assert.equal((await get('pat', `/api/shares/${id}`)).statusCode, 404);
  assert.equal((await send('pat', 'DELETE', `/api/shares/${id}`)).statusCode, 404);
  assert.ok(!(await get('pat', '/api/shares?all=1')).json().shares.some((s: { id: string }) => s.id === id), 'all=1 means nothing for non-admins');
  assert.ok((await get('javo', '/api/shares?all=1')).json().shares.some((s: { id: string }) => s.id === id));
  assert.equal((await send('javo', 'POST', `/api/shares/${id}/items`, { items: [{ root: 'movies', path: 'Private' }] })).statusCode, 403);

  const added = await send('mariana', 'POST', `/api/shares/${id}/items`, { items: [{ root: 'movies', path: 'Shoot/Day 2' }, { root: 'movies', path: 'Shoot/a.txt' }] });
  assert.deepEqual([added.json().added, added.json().already], [1, 1]);
  const item = (await get('mariana', `/api/shares/${id}`)).json().items[0].id;
  assert.equal((await send('mariana', 'DELETE', `/api/shares/${id}/items/${item}`)).statusCode, 200);
  assert.equal((await get('mariana', `/api/shares/${id}`)).json().items.length, 1);
  assert.equal((await send('javo', 'DELETE', `/api/shares/${id}`)).statusCode, 200);
  assert.equal((await get('mariana', `/api/shares/${id}`)).statusCode, 404);
});

test('emails go to each address on its own, reply to the owner, and never carry the password', async () => {
  const { id, token } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Shoot/a.txt' }, { root: 'movies', path: 'Shoot/Day 2' }], password: 'blue horse 42', message: 'Hola Ana <3\nAquí están.' });
  setSender(null);
  assert.equal((await send('mariana', 'POST', `/api/shares/${id}/email`, { to: ['ana@example.com'] })).statusCode, 503);

  const sent: Mail[] = [];
  setSender(async (m) => {
    if (m.to === 'fails@example.com') throw new Error('550 mailbox unavailable');
    sent.push(m);
  });
  assert.equal((await send('mariana', 'POST', `/api/shares/${id}/email`, { to: 'not-an-address' })).statusCode, 400);
  assert.equal((await send('mariana', 'POST', `/api/shares/${id}/email`, { to: 'a@example.com\r\nBcc: x@example.com' })).statusCode, 400, 'no header tricks');
  const res = await send('mariana', 'POST', `/api/shares/${id}/email`, { to: 'Ana@Example.com, leo@example.com; fails@example.com' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().sent, 2);
  assert.deepEqual(sent.map((m) => m.to), ['ana@example.com', 'leo@example.com']);
  const m = sent[0]!;
  assert.equal(m.subject, 'Mariana shared “Shoot for Ana” with you');
  assert.equal(m.fromName, 'Mariana via Berlina');
  assert.deepEqual(m.replyTo, { name: 'Mariana', address: 'mariana@example.com' });
  assert.ok(m.text.includes(`https://berlina.mody.es/s/${token}`) && m.html.includes(`https://berlina.mody.es/s/${token}`));
  assert.ok(m.text.includes('1 file and 1 folder') && m.text.includes('protected by a password'));
  assert.ok(!m.text.includes('blue horse') && !m.html.includes('blue horse'), 'the password is never emailed');
  assert.ok(m.html.includes('Hola Ana &lt;3') && !m.html.includes('<3'), 'the message is escaped');

  const detail = (await get('mariana', `/api/shares/${id}`)).json();
  assert.deepEqual(detail.emails.map((e: { email: string; ok: boolean }) => `${e.email}:${e.ok}`).sort(), ['ana@example.com:true', 'fails@example.com:false', 'leo@example.com:true']);
  const a = db().prepare("SELECT ok FROM audit WHERE action = 'share.email' ORDER BY id DESC").get() as { ok: number };
  assert.equal(a.ok, 0, 'a failed address marks the send as not fully ok');
  setSender(undefined);
});

test('the share page needs no account', async () => {
  const { token } = await makeShare('mariana', { items: [{ root: 'movies', path: 'Shoot/a.txt' }] });
  const page = await get(null, `/s/${token}`);
  assert.notEqual(page.statusCode, 302, 'no redirect to the login');
  assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal(page.headers['referrer-policy'], 'no-referrer', 'the token never leaves in a Referer header');
  assert.equal((await get(null, pub('not-a-token'))).statusCode, 404);
  assert.equal((await get(null, pub('AAAAAAAAAAAAAAAAAAAAAA'))).statusCode, 404);
});
