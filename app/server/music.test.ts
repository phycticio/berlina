import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { db, openDb, useDb } from './db.ts';
import { newMusicPassword, resetMusicSession } from './music.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession, loadSession } from './sessions.ts';
import { createUser } from './users.ts';

const dir = mkdtempSync(join(tmpdir(), 'berlina-music-'));
process.env.BERLINA_AUTHELIA_USERS_FILE = join(dir, 'users.yml');
const secret = join(dir, 'berlina-admin.password');

// A small stand-in for Navidrome's API: login, list, read, update and create users.
interface NdUser { id: string; userName: string; name: string; email: string; isAdmin: boolean; libraries: unknown[]; password?: string }
const nd = {
  users: [] as NdUser[],
  calls: [] as string[],
  expireNext: false,
  validToken: 'token-1',
};
let server: Server;
let app: Awaited<ReturnType<typeof buildServer>>;

before(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const send = (status: number, data: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      nd.calls.push(`${req.method} ${req.url}`);
      if (req.url === '/auth/login') {
        const b = JSON.parse(body) as { username: string; password: string };
        if (b.username === 'berlina' && b.password === 'the-admin-secret') return send(200, { token: nd.validToken, isAdmin: true });
        return send(401, { error: 'Invalid username or password' });
      }
      if (req.headers['x-nd-authorization'] !== `Bearer ${nd.validToken}` || nd.expireNext) {
        nd.expireNext = false;
        nd.validToken = 'token-2';
        return send(401, { error: 'expired' });
      }
      const m = /^\/api\/user(?:\/([^/?]+))?/.exec(req.url ?? '');
      if (!m) return send(404, {});
      if (req.method === 'GET' && !m[1]) return send(200, nd.users.map(({ password: _p, ...u }) => u));
      if (req.method === 'PUT' && m[1]) {
        const u = nd.users.find((x) => x.id === m[1]);
        if (!u) return send(404, {});
        Object.assign(u, JSON.parse(body));
        return send(200, { id: u.id });
      }
      if (req.method === 'POST' && !m[1]) {
        const u = { id: `id-${nd.users.length + 1}`, libraries: [], ...JSON.parse(body) } as NdUser;
        nd.users.push(u);
        return send(200, { id: u.id });
      }
      return send(405, {});
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  process.env.BERLINA_NAVIDROME_URL = `http://127.0.0.1:${port}`;
  process.env.BERLINA_NAVIDROME_PUBLIC_URL = 'https://music.example';
  process.env.BERLINA_NAVIDROME_ADMIN_USER = 'berlina';
  process.env.BERLINA_NAVIDROME_ADMIN_PASSWORD_FILE = secret;
  writeFileSync(secret, 'the-admin-secret\n');

  process.env.BERLINA_GROUPS = 'charlie,jellyfin,navidrome';
  process.env.BERLINA_MUSIC_GROUPS = 'admins,family,navidrome';
  useDb(openDb(':memory:'));
  await createUser({ username: 'bob', displayName: 'Bob', email: 'j@example.com', groups: ['admins'], password: 'a good long password' });
  await createUser({ username: 'cleo', displayName: 'Cleo', email: 'm@example.com', groups: ['family'], password: 'a good long password' });
  await createUser({ username: 'ada', displayName: 'Ada', email: 'd@example.com', groups: ['navidrome'], password: 'a good long password' });
  await createUser({ username: 'dora', displayName: 'Dora', email: 'r@example.com', groups: ['charlie'], password: 'a good long password' });
  nd.users.push({ id: 'nd-cleo', userName: 'cleo', name: 'Cleo', email: 'm@x', isAdmin: false, libraries: [{ id: 1 }], password: 'old' });
  nd.users.push({ id: 'nd-bob', userName: 'bob', name: 'Bob', email: 'j@x', isAdmin: true, libraries: [{ id: 1 }], password: 'old' });
  app = await buildServer();
});

after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function as(username: string, authAt = Date.now()) {
  const token = createSession(username, ['pwd'], '1.1.1.1', 'test', authAt);
  return { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': loadSession(token)!.csrf };
}

test('music app passwords are easy to type and never repeat', () => {
  const a = newMusicPassword();
  assert.match(a, /^[a-z2-9]{4}(-[a-z2-9]{4}){4}$/);
  assert.doesNotMatch(a, /[01ilo]/);
  assert.notEqual(a, newMusicPassword());
});

test('a person makes their own music app password; Navidrome gets it, Berlina keeps nothing', async () => {
  const info = await app.inject({ method: 'GET', url: '/api/me/music', headers: as('cleo') });
  assert.deepEqual(info.json(), { available: true, configured: true, server: 'https://music.example', username: 'cleo' });

  const res = await app.inject({ method: 'POST', url: '/api/me/music-password', headers: as('cleo') });
  assert.equal(res.statusCode, 200, res.body);
  const { password, server: srv, username } = res.json() as { password: string; server: string; username: string };
  assert.equal(username, 'cleo');
  assert.equal(srv, 'https://music.example');
  const m = nd.users.find((u) => u.userName === 'cleo')!;
  assert.equal(m.password, password);
  assert.deepEqual(m.libraries, [{ id: 1 }], 'the rest of the account is sent back unchanged');
  assert.equal(m.isAdmin, false);

  const rows = db().prepare("SELECT * FROM audit WHERE action = 'music.password-new'").all();
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(password), 'the password is not in the activity log');
});

test('someone Navidrome doesn’t know yet gets an account', async () => {
  const res = await app.inject({ method: 'POST', url: '/api/me/music-password', headers: as('ada') });
  assert.equal(res.statusCode, 200, res.body);
  const d = nd.users.find((u) => u.userName === 'ada')!;
  assert.equal(d.password, res.json().password);
  assert.equal(d.isAdmin, false);
});

test('people without music access get nothing', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/music', headers: as('dora') })).json().available, false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/me/music-password', headers: as('dora') })).statusCode, 403);
  assert.ok(!nd.users.some((u) => u.userName === 'dora'));
});

test('an expired Navidrome session is renewed once', async () => {
  resetMusicSession();
  await app.inject({ method: 'POST', url: '/api/me/music-password', headers: as('cleo') }); // signs in
  nd.expireNext = true;
  nd.calls.length = 0;
  const res = await app.inject({ method: 'POST', url: '/api/me/music-password', headers: as('cleo') });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(nd.calls.includes('POST /auth/login'), nd.calls.join(', '));
});

test('admins can make one for someone, after confirming who they are', async () => {
  const stale = await app.inject({ method: 'POST', url: '/api/users/cleo/music-password', headers: as('bob', Date.now() - 13 * 3600_000) });
  assert.equal(stale.json().reauth, true);
  const ok = await app.inject({ method: 'POST', url: '/api/users/cleo/music-password', headers: as('bob') });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(nd.users.find((u) => u.userName === 'cleo')!.password, ok.json().password);
  assert.equal((await app.inject({ method: 'POST', url: '/api/users/dora/music-password', headers: as('bob') })).statusCode, 400);
});

test('disabling someone makes their music app password stop working', async () => {
  const before = nd.users.find((u) => u.userName === 'cleo')!.password;
  const res = await app.inject({ method: 'PATCH', url: '/api/users/cleo', headers: as('bob'), payload: { disabled: true } });
  assert.equal(res.statusCode, 200, res.body);
  for (let i = 0; i < 50 && nd.users.find((u) => u.userName === 'cleo')!.password === before; i++) await new Promise((r) => setTimeout(r, 20));
  assert.notEqual(nd.users.find((u) => u.userName === 'cleo')!.password, before);
});

test('without the admin password file it says it isn’t set up', async () => {
  rmSync(secret);
  resetMusicSession();
  assert.equal((await app.inject({ method: 'GET', url: '/api/me/music', headers: as('ada') })).json().configured, false);
  const res = await app.inject({ method: 'POST', url: '/api/me/music-password', headers: as('ada') });
  assert.equal(res.statusCode, 503);
  writeFileSync(secret, 'the-admin-secret\n');
});
