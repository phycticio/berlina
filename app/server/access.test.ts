import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { AccessIndexer, errorLogTail, listRequests, parseLine, parseTime, requestSeries, siteSummaries, topValues } from './access.ts';

const proxy = (time: string, status: number, path = '/', ip = '203.0.113.7') =>
  `[${time} +0000] - ${status} ${status} - GET https www.example.com "${path}" [Client ${ip}] [Length 1234] [Gzip 3.10] [Sent-to example_app] "Mozilla/5.0 (X11) \\x22q\\x22" "https://ref.example/"`;

test('times and the three NPM log formats', () => {
  assert.equal(parseTime('27/Nov/2026:17:38:10 +0000'), Date.UTC(2026, 10, 27, 17, 38, 10) / 1000);
  assert.equal(parseTime('27/Nov/2026:18:38:10 +0100'), Date.UTC(2026, 10, 27, 17, 38, 10) / 1000);
  const p = parseLine(proxy('27/Nov/2026:17:38:10', 200, '/blog/?a=1'), 'proxy-host-13')!;
  assert.deepEqual(
    { status: p.status, host: p.host, path: p.path, ip: p.ip, bytes: p.bytes, upstream: p.upstream, ua: p.ua, referer: p.referer, cache: p.cache },
    { status: 200, host: 'www.example.com', path: '/blog/?a=1', ip: '203.0.113.7', bytes: 1234, upstream: 'example_app', ua: 'Mozilla/5.0 (X11) "q"', referer: 'https://ref.example/', cache: null },
  );
  const multi = parseLine('[27/Nov/2026:17:38:10 +0000] - 502, 200 200 - GET https a.example "/" [Client 1.2.3.4] [Length 5] [Gzip -] [Sent-to x] "ua" "-"', 'proxy-host-1')!;
  assert.equal(multi.upstreamStatus, '502, 200');
  const r = parseLine('[27/Nov/2026:17:38:10 +0000] 301 - GET http example.org "/x" [Client 1.2.3.4] [Length 0] [Gzip -] "curl/8" "-"', 'redirection-host-2')!;
  assert.deepEqual([r.status, r.host, r.path, r.upstream], [301, 'example.org', '/x', null]);
  const c = parseLine('198.51.100.9 - - [22/Nov/2026:23:06:53 +0000] "POST / HTTP/1.1" 404 122 "-" "scanner"', 'default-host')!;
  assert.deepEqual([c.status, c.method, c.path, c.ip, c.bytes], [404, 'POST', '/', '198.51.100.9', 122]);
  const probe = parseLine('198.51.100.9 - - [23/Nov/2026:04:31:31 +0000] "MGLNDD_IP_80" 400 154 "-" "-"', 'default-host')!;
  assert.deepEqual([probe.status, probe.method, probe.path], [400, '-', 'MGLNDD_IP_80']);
  const tls = parseLine('198.51.100.9 - - [23/Nov/2026:04:03:17 +0000] "\\x16\\x03\\x01\\x00{" 400 150 "-" "-"', 'default-host')!;
  assert.equal(tls.status, 400);
  assert.equal(parseLine('garbage', 'x'), null);
});

test('indexing: the kept weeks, new lines, and a weekly rotation without losing or repeating lines', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'npm-logs-'));
  const now = Date.UTC(2026, 10, 27, 18, 0, 0) / 1000;
  const live = join(dir, 'proxy-host-13_access.log');
  writeFileSync(join(dir, 'proxy-host-13_access.log.2.gz'), gzipSync(`${proxy('10/Nov/2026:10:00:00', 200)}\n`)); // 17 days ago: counted, not kept as a line
  writeFileSync(join(dir, 'proxy-host-13_access.log.1.gz'), gzipSync(`${proxy('20/Nov/2026:10:00:00', 404, '/wp-login.php', '198.51.100.1')}\n`));
  writeFileSync(live, `${proxy('27/Nov/2026:17:00:00', 200)}\n${proxy('27/Nov/2026:17:00:30', 500, '/api')}\n`);
  writeFileSync(join(dir, 'letsencrypt.log'), 'not an access log\n');
  writeFileSync(join(dir, 'proxy-host-13_error.log'), 'line one\nline two\n');

  const ix = new AccessIndexer({ dir, dbPath: ':memory:' });
  assert.equal(await ix.run(now), 4);
  const day = { from: now - 30 * 86400, to: now };
  assert.equal(listRequests(ix.db, { ...day, site: 'proxy-host-13' }).total, 3); // the 17-day-old line only counts
  assert.equal(siteSummaries(ix.db, day.from, day.to)[0]!.requests, 4);

  // A half-written line is left for next time.
  appendFileSync(live, `${proxy('27/Nov/2026:17:01:00', 200)}\n${proxy('27/Nov/2026:17:01:05', 302)}`.slice(0, -10));
  assert.equal(await ix.run(now), 1);
  appendFileSync(live, proxy('27/Nov/2026:17:01:05', 302).slice(-10) + '\n');
  assert.equal(await ix.run(now), 1);

  // logrotate: the live file becomes .1.gz (with one more line written just before), a new live file starts.
  appendFileSync(live, `${proxy('27/Nov/2026:17:02:00', 200, '/last-before-rotation')}\n`);
  renameSync(join(dir, 'proxy-host-13_access.log.1.gz'), join(dir, 'proxy-host-13_access.log.2.gz'));
  const { readFileSync } = await import('node:fs');
  writeFileSync(join(dir, 'proxy-host-13_access.log.1.gz'), gzipSync(readFileSync(live)));
  const { rmSync } = await import('node:fs');
  rmSync(live);
  writeFileSync(live, `${proxy('27/Nov/2026:17:03:00', 200, '/first-after-rotation')}\n`);
  assert.equal(await ix.run(now), 2);
  assert.equal(listRequests(ix.db, { ...day, path: 'rotation' }).total, 2);
  assert.equal(siteSummaries(ix.db, day.from, day.to)[0]!.requests, 8);

  const s = siteSummaries(ix.db, day.from, day.to)[0]!;
  assert.deepEqual([s.site, s.hosts, s.upstream, s.s2, s.s3, s.s4, s.s5], ['proxy-host-13', ['www.example.com'], 'example_app', 5, 1, 1, 1]);
  assert.deepEqual(topValues(ix.db, { ...day, status: '4xx' }, 'path'), [{ value: '/wp-login.php', count: 1, errors: 1 }]);
  const series = requestSeries(ix.db, 'proxy-host-13', now - 3600, now);
  assert.equal(series.step, 60);
  assert.equal(series.s2.reduce((a, b) => a + b, 0), 4);
  assert.deepEqual(await errorLogTail(dir, 'proxy-host-13', 1), ['line two']);
  assert.deepEqual(await errorLogTail(dir, '../etc/passwd', 1), []);
});
