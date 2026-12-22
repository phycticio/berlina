import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeLogs, type LogLine } from './docker.ts';
import { checkAction, protectionOf } from './dockerApi.ts';

function frame(stream: 1 | 2, text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

async function collect(chunks: Uint8Array[], tty: boolean): Promise<LogLine[]> {
  async function* gen() {
    for (const c of chunks) yield c;
  }
  const out: LogLine[] = [];
  for await (const l of decodeLogs(gen(), tty)) out.push(l);
  return out;
}

test('decodes multiplexed frames split across chunks', async () => {
  const all = Buffer.concat([
    frame(1, '2026-11-26T12:00:00.000000001Z hello\n2026-11-26T12:00:01.5Z wor'),
    frame(1, 'ld\n'),
    frame(2, '2026-11-26T12:00:02Z oops\n'),
  ]);
  // cut in awkward places, including inside a header
  const lines = await collect([all.subarray(0, 5), all.subarray(5, 30), all.subarray(30)], false);
  assert.deepEqual(lines, [
    { t: '2026-11-26T12:00:00.000000001Z', stream: 'stdout', text: 'hello' },
    { t: '2026-11-26T12:00:01.5Z', stream: 'stdout', text: 'world' },
    { t: '2026-11-26T12:00:02Z', stream: 'stderr', text: 'oops' },
  ]);
});

test('decodes TTY logs and keeps a last line without newline', async () => {
  const lines = await collect([Buffer.from('2026-11-26T12:00:00Z a\r\n2026-11-26T12:00:01Z b')], true);
  assert.deepEqual(lines.map((l) => l.text), ['a', 'b']);
});

test('multi-byte characters split across frames survive', async () => {
  const bytes = Buffer.from('2026-11-26T12:00:00Z café ✓\n');
  const cut = bytes.indexOf(0xc3) + 1; // in the middle of "é"
  const lines = await collect([frame(1, '').subarray(0, 0), Buffer.concat([frameBytes(1, bytes.subarray(0, cut)), frameBytes(1, bytes.subarray(cut))])], false);
  assert.equal(lines[0]?.text, 'café ✓');
});

function frameBytes(stream: 1 | 2, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

test('Berlina and the proxy cannot be stopped; restart needs the typed name', () => {
  assert.equal(protectionOf('berlina_app'), 'self');
  assert.equal(protectionOf('proxy_app'), 'gateway');
  assert.equal(protectionOf('berlina_caddy'), 'gateway');
  assert.equal(protectionOf('navidrome-navidrome-1'), null);
  assert.match(checkAction('berlina_app', 'stop', 'berlina_app') ?? '', /can't stop its own/);
  assert.match(checkAction('proxy_app', 'stop', 'proxy_app') ?? '', /can't stop the proxy/);
  assert.match(checkAction('proxy_app', 'restart', 'proxy') ?? '', /Type the container name/);
  assert.equal(checkAction('proxy_app', 'restart', 'proxy_app'), null);
  assert.equal(checkAction('navidrome-navidrome-1', 'stop', undefined), null);
});

test('container details never include environment variables, command or other labels', async () => {
  const { createServer } = await import('node:http');
  const { inspectContainer } = await import('./docker.ts');
  const id = 'a'.repeat(64);
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        Id: id,
        Name: '/charlie_api',
        Created: '2026-11-26T10:00:00Z',
        RestartCount: 2,
        Image: 'sha256:' + 'b'.repeat(64),
        State: { Status: 'running', StartedAt: '2026-11-26T10:00:01Z', FinishedAt: '0001-01-01T00:00:00Z', ExitCode: 0, OOMKilled: false, Error: '' },
        HostConfig: { RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, Memory: 0, NanoCpus: 0, ReadonlyRootfs: false },
        Config: {
          Image: 'librechat:dev',
          Tty: false,
          Env: ['MONGO_URI=mongodb://user:SUPERSECRET@mongo/db', 'JWT_SECRET=SUPERSECRET'],
          Cmd: ['--token', 'SUPERSECRET'],
          Labels: { 'com.docker.compose.project': 'charlie', 'com.docker.compose.service': 'api', 'traefik.secret': 'SUPERSECRET' },
        },
        Args: ['--token', 'SUPERSECRET'],
        Mounts: [{ Type: 'bind', Source: '/Volumes/SSD/x', Destination: '/app/x', RW: true }],
        NetworkSettings: { Networks: { charlie_default: { IPAddress: '172.20.0.5' } } },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.BERLINA_DOCKER_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const d = await inspectContainer(id);
    assert.equal(seen[0], `/v1.47/containers/${id}/json`);
    assert.equal(d.name, 'charlie_api');
    assert.equal(d.compose.project, 'charlie');
    assert.equal(JSON.stringify(d).includes('SUPERSECRET'), false);
  } finally {
    server.close();
    delete process.env.BERLINA_DOCKER_URL;
  }
});

test('log levels are guessed from structured fields first, then words', async () => {
  const { logLevel } = await import('./docker.ts');
  const cases: Array<[string, string | null]> = [
    ['{"level":50,"msg":"boom"}', 'error'],
    ['{"level":30,"msg":"retrying after error"}', 'info'], // the field wins over the word
    ['{"level":"warn","msg":"x"}', 'warn'],
    ['time=2026 level=debug msg=hi', 'debug'],
    ['level=error msg="db down"', 'error'],
    ['[ERROR] could not connect', 'error'],
    ['2026-11-27 12:00:00 WARN slow query', 'warn'],
    ['E1127 12:00:00.000 main.go:1] failed', 'error'],
    ['Error: ENOENT no such file', 'error'],
    ['Traceback (most recent call last):', 'error'],
    ['DeprecationWarning: Buffer() is deprecated', 'warn'],
    ['tests passed with 0 errors', null],
    ['GET /api/health 200 3ms', null],
    ['sending error_log to /var/log', null],
  ];
  for (const [text, level] of cases) assert.equal(logLevel(text), level, text);
});

test('log filters from the query string', async () => {
  const { logQuery } = await import('./dockerApi.ts');
  assert.deepEqual(logQuery({ since: '100', until: '200', q: 'oops', stream: 'stderr', level: 'warn' }), {
    since: 100,
    until: 200,
    tail: undefined,
    text: 'oops',
    stream: 'stderr',
    minLevel: 'warn',
  });
  assert.equal(typeof logQuery({ since: '200', until: '100' }), 'string');
  assert.equal(typeof logQuery({ since: 'yesterday' }), 'string');
  assert.equal(typeof logQuery({ level: 'info' }), 'string');
  assert.equal((logQuery({ tail: '999999' }) as { tail: number }).tail, 100_000);
});

test('address pools: used, free, and pieces Docker skips because the VM uses them', async () => {
  const { addressPools } = await import('./docker.ts');
  const net = (name: string, subnet: string) => ({ id: name, name, driver: 'bridge', scope: 'local', internal: false, created: '', project: null, containers: [], subnets: [{ subnet, gateway: null }] });
  const p = addressPools([net('a', '172.17.0.0/16'), net('b', '192.168.16.0/20'), net('fixed', '10.253.54.0/29')], ['192.168.5.0/24']);
  assert.equal(p.total, 31);
  assert.equal(p.used, 2);
  assert.equal(p.free, 28); // 31 - 2 used - 192.168.0.0/20 (overlaps the VM's 192.168.5.0/24)
  assert.deepEqual(p.slots.find((s) => s.slot === '192.168.0.0/20')?.blockedBy, ['192.168.5.0/24']);
  assert.deepEqual(p.outside, [{ name: 'fixed', subnets: ['10.253.54.0/29'] }]);
});

test('image build steps have their secrets hidden', async () => {
  const { createServer } = await import('node:http');
  const { imageDetail } = await import('./docker.ts');
  const id = 'sha256:' + 'c'.repeat(64);
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url?.endsWith('/history')) {
      res.end(JSON.stringify([{ Created: 1, CreatedBy: '/bin/sh -c #(nop)  ENV DB_PASSWORD=SUPERSECRET', Size: 0, Comment: '' }, { Created: 2, CreatedBy: '/bin/sh -c npm ci', Size: 10, Comment: '' }]));
    } else {
      res.end(JSON.stringify({ Id: id, Created: '2026-11-27T00:00:00Z', Size: 10, Architecture: 'arm64', Os: 'linux', Config: { Env: ['X=SUPERSECRET'], Cmd: ['--token', 'SUPERSECRET'], Labels: { secret: 'SUPERSECRET' } } }));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  process.env.BERLINA_DOCKER_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const d = await imageDetail(id);
    assert.equal(JSON.stringify(d).includes('SUPERSECRET'), false);
    assert.equal(d.layers[1]?.createdBy, 'RUN npm ci');
    assert.match(d.layers[0]!.createdBy, /^ENV DB_PASSWORD=/);
  } finally {
    server.close();
    delete process.env.BERLINA_DOCKER_URL;
  }
});
