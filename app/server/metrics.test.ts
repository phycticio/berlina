import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { RawStats } from './docker.ts';
import { eventCounts, fromRaw, initEventsTable, queryEvents, storeEvent } from './events.ts';
import { VM, openMetricsDb, pickResolution, prune, querySeries, readVm, rollup, toSample, usageSummary } from './metrics.ts';
import { timeWindow } from './dockerApi.ts';

function raw(cpu: number, system: number, rx: number, read: number): RawStats {
  return {
    cpu_stats: { cpu_usage: { total_usage: cpu }, system_cpu_usage: system, online_cpus: 4 },
    memory_stats: { usage: 300, limit: 1000, stats: { inactive_file: 100 } },
    networks: { eth0: { rx_bytes: rx, tx_bytes: 0 }, eth1: { rx_bytes: rx, tx_bytes: 50 } },
    blkio_stats: { io_service_bytes_recursive: [{ op: 'read', value: read }, { op: 'write', value: 7 }, { op: 'Read', value: read }] },
    pids_stats: { current: 12 },
  };
}

test('stats become a sample: CPU and rates from the previous counters, page cache left out', () => {
  const first = toSample(raw(1000, 10_000, 100, 0), undefined, 0);
  assert.equal(first.sample.cpu, null);
  assert.equal(first.sample.netRx, null);
  assert.equal(first.sample.mem, 200);
  assert.equal(first.sample.pids, 12);
  const second = toSample(raw(1500, 12_000, 1100, 500), first.counters, 10_000);
  assert.equal(second.sample.cpu, (500 / 2000) * 4 * 100); // one full CPU of four = 100
  assert.equal(second.sample.netRx, 200); // (2200 - 200) bytes over 10 s
  assert.equal(second.sample.netTx, 0);
  assert.equal(second.sample.blkRead, 100); // read + Read, 1000 bytes over 10 s
  // A restarted container's counters go down: no negative rate.
  const third = toSample(raw(10, 13_000, 5, 0), second.counters, 20_000);
  assert.equal(third.sample.cpu, null);
  assert.equal(third.sample.netRx, null);
});

test('the VM totals come from /proc', () => {
  const dir = mkdtempSync(join(tmpdir(), 'berlina-proc-'));
  const write = (user: number, idle: number) =>
    writeFileSync(join(dir, 'stat'), `cpu  ${user} 0 0 ${idle} 0 0 0 0 0 0\ncpu0 1 0 0 1 0 0 0 0 0 0\ncpu1 1 0 0 1 0 0 0 0 0 0\nintr 1\n`);
  writeFileSync(join(dir, 'meminfo'), 'MemTotal:       1000 kB\nMemFree:          10 kB\nMemAvailable:    400 kB\n');
  writeFileSync(join(dir, 'loadavg'), '0.59 0.70 0.87 1/1949 3045\n');
  write(100, 100);
  const a = readVm(dir, undefined);
  assert.equal(a.cpus, 2);
  assert.equal(a.sample.cpu, null);
  assert.equal(a.sample.mem, 600 * 1024);
  assert.equal(a.sample.memLimit, 1000 * 1024);
  assert.equal(a.sample.load1, 0.59);
  write(150, 150); // 50 busy of 100 → half of two CPUs
  assert.equal(readVm(dir, a.counters).sample.cpu, 100);
});

test('raw samples roll up into minutes and quarters; old ones are pruned', () => {
  const db = openMetricsDb(':memory:');
  const ins = db.prepare('INSERT INTO samples (res, name, t, cpu, cpu_max, mem, mem_max, mem_limit, pids) VALUES (10, ?, ?, ?, ?, ?, ?, 1000, ?)');
  const base = 1_800_000_000 - (1_800_000_000 % 900); // a quarter boundary
  for (let i = 0; i < 6 * 16; i++) ins.run('app', base + i * 10, i % 2 ? 50 : 10, i % 2 ? 50 : 10, 100 + i, 100 + i, i);
  ins.run(VM, base, 200, 200, 5, 5, null);
  rollup(db, base + 16 * 60 + 5); // 16 complete minutes
  const minutes = querySeries(db, ['app'], base, base + 3600, 60).app!;
  assert.equal(minutes.t.length, 16);
  assert.equal(minutes.t[0], base);
  assert.equal(minutes.cpu[0], 30);
  assert.equal(minutes.cpuMax[0], 50);
  assert.equal(minutes.memMax[0], 105);
  assert.equal(minutes.pids[0], 5);
  const quarters = querySeries(db, ['app'], base, base + 3600, 900).app!;
  assert.equal(quarters.t.length, 1); // the second quarter is not over yet
  assert.equal(quarters.cpuMax[0], 50);
  // Running it again adds nothing twice.
  rollup(db, base + 16 * 60 + 5);
  assert.equal(querySeries(db, ['app'], base, base + 3600, 60).app!.t.length, 16);
  // Top consumers leave the VM out.
  assert.deepEqual(usageSummary(db, base, base + 3600, 60).map((u) => u.name), ['app']);
  // 6 hours later the raw samples are gone, the rollups stay.
  prune(db, base + 7 * 3600);
  assert.equal(querySeries(db, ['app'], base, base + 3600, 10).app!.t.length, 0);
  assert.equal(querySeries(db, ['app'], base, base + 3600, 60).app!.t.length, 16);
});

test('resolution and time window', () => {
  assert.equal(pickResolution(3600), 10);
  assert.equal(pickResolution(86400), 60);
  assert.equal(pickResolution(30 * 86400), 900);
  const now = 1_800_000_000;
  assert.deepEqual(timeWindow({ range: '3600' }, now), { from: now - 3600, to: now });
  assert.deepEqual(timeWindow({ range: '9999999999' }, now), { from: now - 90 * 86400, to: now });
  assert.deepEqual(timeWindow({ from: String(now - 10), to: String(now + 999) }, now), { from: now - 10, to: now });
});

test('events: only lifecycle actions and a few attributes are kept', () => {
  const attrs = { name: 'charlie_api', image: 'librechat:dev', 'com.docker.compose.project': 'charlie', SECRET_LABEL: 'hunter2' };
  const ev = (Action: string, extra: Record<string, string> = {}, time = 1_800_000_000) => ({
    Type: 'container',
    Action,
    Actor: { ID: 'x', Attributes: { ...attrs, ...extra } },
    time,
    timeNano: time * 1e9,
  });
  assert.equal(fromRaw(ev('exec_start: sh -c "curl -u admin:pw localhost"')), null);
  assert.equal(fromRaw(ev('exec_create: wget')), null);
  assert.equal(fromRaw({ ...ev('start'), Type: 'network' }), null);
  const die = fromRaw(ev('die', { exitCode: '137' }))!;
  assert.equal(die.exitCode, 137);
  assert.equal(die.project, 'charlie');
  assert.ok(!JSON.stringify(die).includes('hunter2'));
  const health = fromRaw(ev('health_status: unhealthy'))!;
  assert.equal(health.action, 'health_status');
  assert.equal(health.health, 'unhealthy');

  const db = openMetricsDb(':memory:');
  initEventsTable(db);
  storeEvent(db, die);
  storeEvent(db, die); // a reconnect sees it again
  storeEvent(db, fromRaw(ev('start', {}, 1_800_000_005))!);
  storeEvent(db, fromRaw(ev('oom', {}, 1_800_000_001))!);
  storeEvent(db, { ...health, t: 1_800_000_006, timeNano: 1_800_000_006e9 });
  const list = queryEvents(db, { name: 'charlie_api', since: 0 });
  assert.deepEqual(list.map((e) => e.action), ['health_status', 'start', 'oom', 'die']);
  assert.deepEqual(eventCounts(db, 0).charlie_api, { starts: 1, dies: 1, crashes: 1, ooms: 1, unhealthy: 1 }); // exit 137
  assert.equal(queryEvents(db, { name: 'other' }).length, 0);
});

test('sparklines share one time grid; stacks keep the biggest and add up the rest', async () => {
  const { sparklines, stacks } = await import('./metrics.ts');
  const db = openMetricsDb(':memory:');
  const ins = db.prepare('INSERT INTO samples (res, name, t, cpu, cpu_max, mem, mem_max, mem_limit) VALUES (10, ?, ?, ?, ?, ?, ?, 1000)');
  const names = ['a', 'b', 'c', 'd'];
  names.forEach((n, k) => {
    for (let i = 0; i < 3; i++) if (!(n === 'd' && i === 1)) ins.run(n, 1000 + i * 10, (k + 1) * 10, (k + 1) * 10, (4 - k) * 100, (4 - k) * 100);
  });
  ins.run(VM, 1000, 99, 99, 1, 1);
  const sp = sparklines(db, 0, 2000);
  assert.deepEqual(sp.t, [1000, 1010, 1020]);
  assert.deepEqual(sp.cpu.d, [40, null, 40]);
  assert.ok(!(VM in sp.cpu));
  const st = stacks(db, 0, 2000, 10, 2);
  // Ranked by the total over the range: c (30 × 3) before d (40 × 2, one sample missing).
  assert.deepEqual(st.cpu.map((s) => s.name), ['c', 'd', 'Other']);
  assert.deepEqual(st.cpu[1]!.values, [40, 0, 40]); // the missing sample stacks as 0
  assert.deepEqual(st.cpu[2], { name: 'Other', values: [30, 30, 30], members: 2 });
  assert.deepEqual(st.mem.map((s) => s.name), ['a', 'b', 'Other']);
});
