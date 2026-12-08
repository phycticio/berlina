import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { alertsFor, hostView, type HostStatus } from './host.ts';

function status(over: Partial<HostStatus> = {}): HostStatus {
  return {
    version: 1,
    generated_at: new Date().toISOString(),
    interval_seconds: 300,
    host: { name: 'Mac', model: null, macos: '15.5', cpus: 8, boot_time: null, uptime_seconds: 100, load: [1, 1, 1], memory: { total: 16, free_percent: 50 }, swap: { total: 0, used: 0 } },
    battery: { present: true, percent: 98, state: 'AC attached', on_ac_power: true, cycle_count: 67, health: 'Good', max_capacity_percent: 91 },
    volumes: [
      { name: 'Media', mount: '/Volumes/Media', kind: 'external', bus: 'USB', filesystem: 'HFS+', device: 'disk6s2', media: null, smart: 'Not Supported', writable: true, size: 100, used: 95, free: 5, used_percent: 95, in_colima: 'ro', expected: true },
      { name: 'SSD', mount: '/Volumes/SSD', kind: 'external', bus: 'USB', filesystem: 'APFS', device: 'disk5s1', media: null, smart: 'Not Supported', writable: true, size: 100, used: 28, free: 72, used_percent: 28, in_colima: 'rw', expected: true },
    ],
    missing_volumes: [],
    colima: { status: 'Running', cpus: 4, memory: 10, disk: 80 },
    jellyfin: { updated_at: '', app_running: true, health: 'Healthy', version: '10.10.7', server_uptime: '', server_memory_mb: 60 },
    jobs: [
      { label: 'local.colima', pid: 792, last_exit: 0 },
      { label: 'local.auto-restart-containers', pid: null, last_exit: 1 },
    ],
    errors: [],
    ...over,
  };
}

test('a healthy-ish Mac gives only the real problems', () => {
  const texts = alertsFor(status(), 10, { size: 100, used: 40, free: 60 }).map((a) => `${a.level}: ${a.text}`);
  assert.deepEqual(texts, ['bad: Media is 95% full.', 'warn: Background job local.auto-restart-containers last ended with exit code 1.']);
});

test('missing drive, battery power, Colima down and SMART failure are all bad', () => {
  const s = status({
    missing_volumes: ['SSD'],
    battery: { present: true, percent: 40, state: 'discharging', on_ac_power: false, cycle_count: 1, health: 'Good', max_capacity_percent: 100 },
    colima: { status: 'Stopped', cpus: 4, memory: 10, disk: 80 },
  });
  s.volumes[1]!.smart = 'Failing';
  const bad = alertsFor(s, 10, null).filter((a) => a.level === 'bad').map((a) => a.text);
  assert.ok(bad.some((t) => t.startsWith('SSD is not mounted')));
  assert.ok(bad.some((t) => t.includes('running on battery')));
  assert.ok(bad.some((t) => t === 'Colima is Stopped.'));
  assert.ok(bad.some((t) => t.includes('SMART status "Failing"')));
});

test('old status is flagged, and no file at all is one clear alert', () => {
  assert.ok(alertsFor(status(), 3600, null).some((a) => a.text.includes('60 minutes old')));
  const dir = mkdtempSync(join(tmpdir(), 'berlina-host-'));
  const none = hostView(join(dir, 'missing.json'), dir);
  assert.equal(none.status, null);
  assert.equal(none.stale, true);
  assert.equal(none.alerts.length, 1);
  const file = join(dir, 'host.json');
  writeFileSync(file, JSON.stringify(status()));
  const view = hostView(file, dir);
  assert.equal(view.stale, false);
  assert.ok(view.vmDisk && view.vmDisk.size > 0);
});

test('a Linux server: no Colima, its own words, and the same drive and disk checks', () => {
  const s = status({ platform: 'linux', colima: null, battery: null, jellyfin: null, jobs: [], missing_volumes: ['/mnt/archive'] });
  s.host.macos = null;
  s.host.os = 'Ubuntu 24.04.1 LTS';
  const texts = alertsFor(s, 10, { size: 100, used: 96, free: 4 }).map((a) => a.text);
  assert.ok(!texts.some((t) => t.includes('Colima')), texts.join(' | '));
  assert.ok(texts.includes('/mnt/archive is not mounted. If the server restarted, the drive may need to be replugged.'));
  assert.ok(texts.some((t) => t.startsWith("Docker's disk is 96% full")));
  assert.equal(alertsFor(null, null, null)[0]!.text, "No status from the server yet. Is Berlina's host-status job running?");
});
