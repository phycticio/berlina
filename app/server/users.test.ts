import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parse } from 'yaml';
import { safeNext } from './auth.ts';
import { openDb, useDb } from './db.ts';
import { hashPassword, verifyPassword } from './passwords.ts';
import { createSession, loadSession } from './sessions.ts';
import { UserError, createUser, setPassword, syncAutheliaUsers, updateUser } from './users.ts';

const dir = mkdtempSync(join(tmpdir(), 'berlina-test-'));
process.env.BERLINA_AUTHELIA_USERS_FILE = join(dir, 'users.yml');
const usersFile = join(dir, 'users.yml');

beforeEach(() => useDb(openDb(':memory:')));

const admin = { username: 'ben', displayName: 'Ben', email: 'j@example.com', groups: ['admins'], password: 'correct horse battery' };

test('argon2 hashes verify and reject', async () => {
  const h = await hashPassword('a long enough password');
  assert.match(h, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$/);
  assert.equal(await verifyPassword('a long enough password', h), true);
  assert.equal(await verifyPassword('wrong', h), false);
});

test('creating a user writes the Authelia users file', async () => {
  await createUser(admin);
  syncAutheliaUsers(usersFile);
  const doc = parse(readFileSync(usersFile, 'utf8'));
  assert.equal(doc.users.ben.email, 'j@example.com');
  assert.deepEqual(doc.users.ben.groups, ['admins']);
  assert.equal(doc.users.ben.disabled, false);
  assert.ok(await verifyPassword(admin.password, doc.users.ben.password));
});

test('a change soon after another is written again after Authelia\'s reload cooldown', async () => {
  const file = join(dir, 'quick.yml');
  syncAutheliaUsers(file);
  const first = statSync(file).mtimeMs;
  syncAutheliaUsers(file); // within Authelia's half second: it would skip this one
  syncAutheliaUsers(file); // one rewrite is enough for both
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(statSync(file).mtimeMs - first >= 550, 'the file was written again after the cooldown');
});

test('rejects bad usernames, groups and passwords', async () => {
  await assert.rejects(createUser({ ...admin, username: '../x' }), UserError);
  await assert.rejects(createUser({ ...admin, groups: ['root'] }), UserError);
  await assert.rejects(createUser({ ...admin, password: 'short' }), UserError);
  await assert.rejects(createUser({ ...admin, password: 'ben-is-long-enough' }), UserError);
});

test('the last active admin cannot be removed or disabled', async () => {
  await createUser(admin);
  assert.throws(() => updateUser('ben', { disabled: true }), /last active admin/);
  assert.throws(() => updateUser('ben', { groups: ['family'] }), /last active admin/);
  await createUser({ ...admin, username: 'cleo', email: 'm@example.com', password: 'another good password' });
  updateUser('ben', { groups: ['family'] }); // allowed now
});

test('disabling a user or changing the password ends sessions', async () => {
  await createUser(admin);
  await createUser({ ...admin, username: 'cleo', email: 'm@example.com', groups: ['family'], password: 'another good password' });
  const t1 = createSession('cleo', [], '1.1.1.1', 'test');
  assert.ok(loadSession(t1));
  updateUser('cleo', { disabled: true });
  assert.equal(loadSession(t1), undefined);

  const keep = createSession('ben', [], '1.1.1.1', 'test');
  const other = createSession('ben', [], '1.1.1.1', 'test');
  await setPassword('ben', 'a brand new passphrase', loadSession(keep)!.sessionId);
  assert.ok(loadSession(keep));
  assert.equal(loadSession(other), undefined);
});

test('safeNext only allows local paths', () => {
  assert.equal(safeNext('/users'), '/users');
  assert.equal(safeNext('//evil.example'), '/');
  assert.equal(safeNext('/\\evil.example'), '/');
  assert.equal(safeNext('https://evil.example'), '/');
  assert.equal(safeNext('/auth/login'), '/');
  assert.equal(safeNext(undefined), '/');
});
