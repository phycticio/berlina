import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { openDb, useDb } from './db.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession } from './sessions.ts';
import { createUser } from './users.ts';

// Runs against the built web app (dist/web), as in the image build.
process.env.BERLINA_AUTHELIA_USERS_FILE = join(mkdtempSync(join(tmpdir(), 'berlina-srv-')), 'users.yml');
let app: Awaited<ReturnType<typeof buildServer>>;
let cookie = '';

before(async () => {
  useDb(openDb(':memory:'));
  await createUser({ username: 'javo', displayName: 'Javo', email: 'j@example.com', groups: ['admins'], password: 'a good long password' });
  cookie = `${SESSION_COOKIE}=${createSession('javo', ['pwd', 'otp'], '127.0.0.1', 'test')}`;
  app = await buildServer();
});

for (const path of ['/', '/users', '/account']) {
  test(`${path} without a session redirects to login`, async () => {
    const res = await app.inject({ method: 'GET', url: path });
    assert.equal(res.statusCode, 302);
    assert.equal(res.headers.location, `/auth/login?next=${encodeURIComponent(path)}`);
  });

  test(`${path} with a session serves the web app`, async () => {
    const res = await app.inject({ method: 'GET', url: path, headers: { cookie } });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /<div id="root">/);
    assert.equal(res.headers['cache-control'], 'no-cache');
  });
}

test('API needs a session, and writes need the CSRF token', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/me' })).statusCode, 401);
  const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } });
  assert.equal(me.statusCode, 200);
  const noCsrf = await app.inject({ method: 'POST', url: '/api/me/password', headers: { cookie }, payload: {} });
  assert.equal(noCsrf.statusCode, 403);
});

test('unknown API paths are a JSON 404, not the web app', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/nope', headers: { cookie } });
  assert.equal(res.statusCode, 404);
  assert.deepEqual(res.json(), { error: 'Not found.' });
});
