import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { AccessIndexer, errorLogTail, listRequests, logFile, parseLine, parseTime, requestSeries, siteSummaries, topValues } from './access.ts';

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

// Caddy (proxy.type caddy): one JSON object per line, as `log { format json }` writes it.
const caddy = (ts: number, status: number, uri = '/', client = '203.0.113.9') =>
  JSON.stringify({
    level: 'info', ts, logger: 'http.log.access.log0', msg: 'handled request',
    request: { remote_ip: '172.70.1.1', remote_port: '443', client_ip: client, proto: 'HTTP/2.0', method: 'GET', host: 'music.example.com', uri, headers: { 'User-Agent': ['Mozilla/5.0'], Referer: ['https://ref.example/'] } },
    bytes_read: 0, duration: 0.01, size: 512, status, resp_headers: {},
  });

test('Caddy: its JSON lines, the visitor behind Cloudflare, and its rolled-over files', async () => {
  const r = parseLine(caddy(1795000000.123, 200, '/rest/ping.view?u=x'), 'caddy-app-music')!;
  assert.deepEqual(
    [r.t, r.site, r.host, r.method, r.path, r.status, r.bytes, r.ip, r.ua, r.referer, r.upstream],
    [1795000000, 'caddy-app-music', 'music.example.com', 'GET', '/rest/ping.view?u=x', 200, 512, '203.0.113.9', 'Mozilla/5.0', 'https://ref.example/', null],
  );
  assert.equal(parseLine('{"level":"info","msg":"not a request"}', 'caddy-x'), null);
  assert.equal(parseLine('{broken', 'caddy-x'), null);
  assert.deepEqual(logFile('caddy-app-music_access.log'), { site: 'caddy-app-music', rotated: null });
  assert.deepEqual(logFile('caddy-app-music_access-2026-12-22T10-00-00.000.log.gz'), { site: 'caddy-app-music', rotated: { newer: Date.UTC(2026, 11, 22, 10), gz: true } });
  assert.equal(logFile('caddy-app-music_access-2026-12-22T10-00-00.000.log')!.rotated!.gz, false, 'just rolled over, not gzipped yet');
  assert.equal(logFile('caddy-app-music_access.log.gz'), null);
  assert.deepEqual(logFile('proxy-host-13_access.log.2.gz'), { site: 'proxy-host-13', rotated: { newer: -2, gz: true } });

  const dir = mkdtempSync(join(tmpdir(), 'caddy-logs-'));
  const now = 1795000600;
  const live = join(dir, 'caddy-app-music_access.log');
  writeFileSync(join(dir, 'caddy-app-music_access-2026-11-10T10-00-00.000.log.gz'), gzipSync(`${caddy(now - 500, 200, '/oldest')}\n`));
  writeFileSync(join(dir, 'caddy-app-music_access-2026-11-20T10-00-00.000.log.gz'), gzipSync(`${caddy(now - 400, 404, '/older')}\n`));
  writeFileSync(live, `${caddy(now - 300, 200)}\n`);
  const ix = new AccessIndexer({ dir, dbPath: ':memory:' });
  assert.equal(await ix.run(now), 3);
  // Caddy rolls over: the live file is renamed with the time (gzipped later), and a new one starts.
  appendFileSync(live, `${caddy(now - 200, 200, '/last-before')}\n`);
  renameSync(live, join(dir, 'caddy-app-music_access-2026-11-27T10-00-00.000.log'));
  writeFileSync(live, `${caddy(now - 100, 200, '/first-after')}\n`);
  assert.equal(await ix.run(now), 2);
  const day = { from: now - 86400, to: now };
  assert.equal(listRequests(ix.db, { ...day, site: 'caddy-app-music' }).total, 5);
  assert.deepEqual(siteSummaries(ix.db, day.from, day.to)[0]!.hosts, ['music.example.com']);
  assert.deepEqual(await errorLogTail(dir, 'caddy-app-music', 5), [], 'Caddy keeps no error log per site');
});
