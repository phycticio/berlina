import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { config } from './config.ts';
import { db, openDb, useDb } from './db.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession, endOtherSessions, endOwnSession, listSessions, loadSession } from './sessions.ts';
import { createUser, updateUser } from './users.ts';

process.env.BERLINA_AUTHELIA_USERS_FILE = join(mkdtempSync(join(tmpdir(), 'berlina-sess-')), 'users.yml');
let app: Awaited<ReturnType<typeof buildServer>>;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

before(async () => {
  useDb(openDb(':memory:'));
  await createUser({ username: 'javo', displayName: 'Javo', email: 'j@example.com', groups: ['admins'], password: 'a good long password' });
  await createUser({ username: 'mariana', displayName: 'Mariana', email: 'm@example.com', groups: ['family'], password: 'a good long password' });
  app = await buildServer();
});

function as(token: string) {
  return { cookie: `${SESSION_COOKIE}=${token}`, 'x-berlina-csrf': loadSession(token)!.csrf };
}

/** Moves a session back in time, as if it had last been used `idle` ago. */
function age(token: string, idle: number) {
  const id = loadSession(token)!.sessionId;
  db().prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(Date.now() - idle, id);
}

test('a session lasts until it goes unused for 90 days', () => {
  const t = createSession('mariana', ['pwd'], '1.1.1.1', 'test');
  age(t, 3 * HOUR);
  assert.ok(loadSession(t), 'still open after 3 idle hours (the old limit was 2)');
  age(t, 30 * DAY);
  assert.ok(loadSession(t), 'still open after 30 idle days');
  age(t, 91 * DAY);
  assert.equal(loadSession(t), undefined, 'gone after 91 idle days');
  assert.ok(config.session.cookieMaxAgeS >= 90 * 24 * 3600, 'the cookie outlives the idle limit');
});

test('disabling someone still ends their long sessions at once', async () => {
  await createUser({ username: 'rafa', displayName: 'Rafa', email: 'r@example.com', groups: ['family'], password: 'a good long password' });
  const t = createSession('rafa', ['pwd'], '1.1.1.1', 'test');
  await updateUser('rafa', { disabled: true });
  assert.equal(loadSession(t), undefined);
});

test('the sign-in time comes from the login service and never lies in the future', () => {
  const long = Date.now() - 20 * DAY;
  assert.equal(loadSession(createSession('mariana', ['pwd'], '1.1.1.1', 'test', long))!.authAt, long);
  assert.ok(loadSession(createSession('mariana', ['pwd'], '1.1.1.1', 'test', Date.now() + DAY))!.authAt <= Date.now());
});

test('people see and end their own sessions, never someone else’s', async () => {
  const mine = createSession('mariana', ['pwd'], '1.1.1.1', 'iPhone Safari');
  const other = createSession('mariana', ['pwd'], '2.2.2.2', 'Mac Chrome');
  const javo = createSession('javo', ['pwd', 'otp'], '3.3.3.3', 'test');
  const res = await app.inject({ method: 'GET', url: '/api/me/sessions', headers: as(mine) });
  const list = res.json().sessions as { id: string; current: boolean; userAgent: string }[];
  assert.ok(list.some((s) => s.current && s.userAgent === 'iPhone Safari'));
  const otherId = list.find((s) => s.userAgent === 'Mac Chrome')!.id;
  assert.equal(otherId.length, 16);

  // Someone else's id does nothing.
  const javoId = loadSession(javo)!.sessionId.slice(0, 16);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/me/sessions/${javoId}`, headers: as(mine) })).statusCode, 404);
  assert.ok(loadSession(javo));
  // The current one is ended with Log out, not here.
  const mineId = loadSession(mine)!.sessionId.slice(0, 16);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/me/sessions/${mineId}`, headers: as(mine) })).statusCode, 400);

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/me/sessions/${otherId}`, headers: as(mine) })).statusCode, 200);
  assert.equal(loadSession(other), undefined);
  assert.ok(loadSession(mine));

  const third = createSession('mariana', ['pwd'], '4.4.4.4', 'iPad');
  const ended = await app.inject({ method: 'POST', url: '/api/me/sessions/end-others', headers: as(mine) });
  assert.ok(ended.json().ended >= 1);
  assert.equal(loadSession(third), undefined);
  assert.ok(loadSession(mine));
  assert.ok(loadSession(javo));

  assert.equal(endOwnSession('mariana', 'not-an-id'), false);
  assert.equal(endOtherSessions('nobody', 'x'), 0);
  assert.deepEqual(listSessions('nobody', 'x'), []);
});

test('admins confirm who they are before risky changes once their sign-in is over 12 hours old', async () => {
  const stale = createSession('javo', ['pwd', 'otp'], '1.1.1.1', 'test', Date.now() - 13 * HOUR);
  const fresh = createSession('javo', ['pwd', 'otp'], '1.1.1.1', 'test', Date.now() - HOUR);
  const body = { username: 'newperson', displayName: 'New', email: 'n@example.com', groups: ['family'], password: 'a good long password' };

  // Looking is fine.
  assert.equal((await app.inject({ method: 'GET', url: '/api/users', headers: as(stale) })).statusCode, 200);
  // Changing is not, and the answer tells the web app to send the admin to confirm.
  for (const [method, url] of [
    ['POST', '/api/users'],
    ['POST', '/api/files/trash/empty'],
    ['POST', '/api/docker/containers/x/stop'],
  ] as const) {
    const res = await app.inject({ method, url, headers: as(stale), payload: body });
    assert.equal(res.statusCode, 403, `${method} ${url}`);
    assert.equal(res.json().reauth, true, `${method} ${url}`);
  }
  // Reading a login code counts as risky too.
  assert.equal((await app.inject({ method: 'GET', url: '/api/login-code', headers: as(stale) })).json().reauth, true);

  // A recent sign-in goes through.
  const ok = await app.inject({ method: 'POST', url: '/api/users', headers: as(fresh), payload: body });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.notEqual(ok.json().reauth, true);

  // Everyday things don't ask, even for an admin with an old sign-in.
  const pw = await app.inject({ method: 'POST', url: '/api/me/password', headers: as(stale), payload: { current: 'wrong', next: 'x' } });
  assert.notEqual(pw.json().reauth, true);
  const mine = await app.inject({ method: 'POST', url: '/api/me/sessions/end-others', headers: as(stale) });
  assert.equal(mine.statusCode, 200);
});

test('family members are never asked to confirm again', async () => {
  const old = createSession('mariana', ['pwd'], '1.1.1.1', 'test', Date.now() - 60 * DAY);
  const res = await app.inject({ method: 'POST', url: '/api/me/sessions/end-others', headers: as(old) });
  assert.equal(res.statusCode, 200);
  assert.notEqual(res.json().reauth, true);
});

test('/auth/login with a session goes straight back, unless it is a confirmation', async () => {
  const t = createSession('mariana', ['pwd'], '1.1.1.1', 'test');
  const back = await app.inject({ method: 'GET', url: '/auth/login?next=/files', headers: as(t) });
  assert.equal(back.statusCode, 302);
  assert.equal(back.headers.location, '/files');
  // With reauth=1 it goes to the login service instead (unreachable in tests: 503 or a redirect away).
  const confirm = await app.inject({ method: 'GET', url: '/auth/login?next=/files&reauth=1', headers: as(t) });
  assert.notEqual(confirm.headers.location, '/files');
});

test('loading the web app sends the session cookie again with the long lifetime', async () => {
  const t = createSession('mariana', ['pwd'], '1.1.1.1', 'test');
  const res = await app.inject({ method: 'GET', url: '/api/me', headers: as(t) });
  const cookie = String(res.headers['set-cookie']);
  assert.match(cookie, new RegExp(`${SESSION_COOKIE}=${t}`));
  const maxAge = Number(/Max-Age=(\d+)/i.exec(cookie)?.[1]);
  assert.ok(maxAge >= 90 * 24 * 3600, cookie);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Secure/i);
});
