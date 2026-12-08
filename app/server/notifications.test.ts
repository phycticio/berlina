import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { latestMessage, parseNotification } from './notifications.ts';

// The shape Authelia 4.39 writes (checked on the server on 2026-11-26).
const SAMPLE = `Date: 2026-11-26 13:00:41.534299853 +0100 CET m=+795.136749372
Recipient: {Format Test fmt@example.com}
Subject: Confirm your identity
A ONE-TIME CODE HAS BEEN GENERATED TO COMPLETE A REQUESTED ACTION

Hi Format Test,

The following one-time code should only be used in the prompt displayed in your browser.

----------------------------------------

ABCD2345

----------------------------------------

If you did not initiate the process your credentials may have been compromised and you should:

 1. Revoke this code using the provided links below

To revoke the code, click the link below:

https://auth.example.com/revoke/one-time-code?id=LJXwVq1gQxGRwLuKGRQjXw

----------------------------------------

Powered by Authelia https://www.authelia.com
`;

test('reads recipient, subject and code', () => {
  assert.deepEqual(parseNotification(SAMPLE), {
    recipientName: 'Format Test',
    recipientEmail: 'fmt@example.com',
    subject: 'Confirm your identity',
    code: 'ABCD2345',
  });
});

test('messages without a code have code null', () => {
  const text = 'Date: x\nRecipient: {A B a@b.c}\nSubject: Second factor added\nHi A B,\nA new device was added.\n';
  assert.equal(parseNotification(text)?.code, null);
});

test('missing file means no message; old codes are flagged', () => {
  const dir = mkdtempSync(join(tmpdir(), 'berlina-notify-'));
  assert.equal(latestMessage(join(dir, 'none.txt')), null);
  const file = join(dir, 'n.txt');
  writeFileSync(file, SAMPLE);
  assert.equal(latestMessage(file)?.probablyExpired, false);
  assert.equal(latestMessage(file, Date.now() + 10 * 60 * 1000)?.probablyExpired, true);
});
