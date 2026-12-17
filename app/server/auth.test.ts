import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reauthParams } from './auth.ts';

test('a normal login adds nothing to the authorization request', () => {
  assert.deepEqual(reauthParams(false), {});
});

test('confirming again asks with prompt=login and never max_age (Authelia loops on max_age=0)', () => {
  const params = reauthParams(true);
  assert.equal(params.prompt, 'login');
  assert.equal('max_age' in params, false);
});
