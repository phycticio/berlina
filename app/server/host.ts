import { readFileSync, statfsSync } from 'node:fs';

/**
 * The file written by Berlina's host-status job: local/host-status.py (launchd, macOS) or
 * local/host-status-linux.py (systemd timer, Linux). The Mac's file has no `platform`; it means macOS.
 */
export interface HostStatus {
  version: number;
  platform?: 'macos' | 'linux';
  generated_at: string;
  interval_seconds: number;
  host: {
    name: string;
    model: string | null;
    macos: string | null;
    /** The operating system and version, e.g. "Ubuntu 24.04.1 LTS" (Linux; the Mac uses `macos`). */
    os?: string | null;
    cpus: number;
    boot_time: string | null;
    uptime_seconds: number | null;
    load: number[];
    memory: { total: number; free_percent: number | null };
    swap: { total: number | null; used: number | null };
  };
  battery: {
    present: boolean;
    percent: number | null;
    state: string | null;
    on_ac_power: boolean | null;
    cycle_count: number | null;
    health: string | null;
    max_capacity_percent: number | null;
  } | null;
  volumes: Array<{
    name: string;
    mount: string;
    kind: 'internal' | 'external';
    bus: string | null;
    filesystem: string | null;
    device: string | null;
    media: string | null;
    smart: string | null;
    writable: boolean | null;
    size: number;
    used: number;
    free: number;
    used_percent: number | null;
    in_colima: string | null;
    expected: boolean;
  }>;
  missing_volumes: string[];
  colima: { status: string; cpus: number; memory: number; disk: number } | null;
  jellyfin: { updated_at: string; app_running: boolean; health: string; version: string; server_uptime: string; server_memory_mb: number } | null;
  jobs: Array<{ label: string; pid: number | null; last_exit: number | null }>;
  errors: string[];
}

export interface Alert {
  level: 'bad' | 'warn';
  text: string;
}

export interface HostView {
  /** Where Berlina runs (server.platform in berlina.yaml), so the page has the right words before any status. */
  platform: 'macos' | 'linux';
  status: HostStatus | null;
  ageSeconds: number | null;
  stale: boolean;
  /** Docker's disk (images, volumes, containers; on a Mac the Colima VM's), measured from inside the container. */
  vmDisk: { size: number; used: number; free: number } | null;
  alerts: Alert[];
}

// Jobs that are known to end with an error on purpose or are not Berlina's concern can go here.
const IGNORED_JOB_EXITS = new Set<string>();

export function alertsFor(s: HostStatus | null, ageSeconds: number | null, vmDisk: HostView['vmDisk']): Alert[] {
  const alerts: Alert[] = [];
  if (!s) {
    alerts.push({ level: 'bad', text: "No status from the server yet. Is Berlina's host-status job running?" });
    return alerts;
  }
  const mac = s.platform !== 'linux';
  const machine = mac ? 'the Mac' : 'the server';
  if (ageSeconds !== null && ageSeconds > s.interval_seconds * 3) {
    alerts.push({ level: 'warn', text: `${mac ? "The Mac's" : "The server's"} status is ${Math.round(ageSeconds / 60)} minutes old; the status job may have stopped.` });
  }
  for (const name of s.missing_volumes) {
    alerts.push({ level: 'bad', text: `${name} is not mounted. If ${machine} restarted, the drive may need to be replugged.` });
  }
  for (const v of s.volumes) {
    if (v.used_percent === null) continue;
    if (v.used_percent >= 95) alerts.push({ level: 'bad', text: `${v.name} is ${v.used_percent}% full.` });
    else if (v.used_percent >= 90) alerts.push({ level: 'warn', text: `${v.name} is ${v.used_percent}% full.` });
    if (v.smart && !['Verified', 'Not Supported'].includes(v.smart)) {
      alerts.push({ level: 'bad', text: `${v.name} reports SMART status "${v.smart}". Back it up.` });
    }
  }
  if (vmDisk && vmDisk.size) {
    const pct = (vmDisk.used / vmDisk.size) * 100;
    const disk = mac ? 'The Colima VM disk' : "Docker's disk";
    if (pct >= 85) alerts.push({ level: pct >= 95 ? 'bad' : 'warn', text: `${disk} is ${Math.round(pct)}% full (Docker images and volumes).` });
  }
  if (mac) {
    if (!s.colima) alerts.push({ level: 'bad', text: 'Colima status is unknown.' });
    else if (s.colima.status !== 'Running') alerts.push({ level: 'bad', text: `Colima is ${s.colima.status}.` });
  }
  if (s.battery) {
    if (s.battery.on_ac_power === false) {
      alerts.push({ level: 'bad', text: `${mac ? 'The Mac' : 'The server'} is running on battery (${s.battery.percent}%). Is the power out or the charger unplugged?` });
    }
    if (s.battery.health && s.battery.health !== 'Good') alerts.push({ level: 'warn', text: `Battery health is "${s.battery.health}".` });
  }
  if (s.jellyfin) {
    if (!s.jellyfin.app_running) alerts.push({ level: 'bad', text: 'Jellyfin is not running.' });
    else if (s.jellyfin.health !== 'Healthy') alerts.push({ level: 'warn', text: `Jellyfin reports "${s.jellyfin.health}".` });
  }
  for (const j of s.jobs) {
    if (j.last_exit && !j.pid && !IGNORED_JOB_EXITS.has(j.label)) {
      alerts.push({ level: 'warn', text: `Background job ${j.label} last ended with exit code ${j.last_exit}.` });
    }
  }
  return alerts.sort((a, b) => (a.level === b.level ? 0 : a.level === 'bad' ? -1 : 1));
}

function vmDiskUsage(path: string): HostView['vmDisk'] {
  try {
    const s = statfsSync(path);
    const size = s.blocks * s.bsize;
    return { size, free: s.bavail * s.bsize, used: size - s.bfree * s.bsize };
  } catch {
    return null;
  }
}

export function hostView(
  file = process.env.BERLINA_HOST_STATUS_FILE ?? '/host-status/host.json',
  vmDiskPath = process.env.BERLINA_DB ? process.env.BERLINA_DB.replace(/\/[^/]+$/, '') : '/data',
  now = Date.now(),
): HostView {
  let status: HostStatus | null = null;
  try {
    status = JSON.parse(readFileSync(file, 'utf8')) as HostStatus;
  } catch {
    status = null;
  }
  const ageSeconds = status ? Math.max(0, Math.round((now - Date.parse(status.generated_at)) / 1000)) : null;
  const vmDisk = vmDiskUsage(vmDiskPath);
  return {
    platform: status?.platform ?? (process.env.BERLINA_PLATFORM === 'linux' ? 'linux' : 'macos'),
    status,
    ageSeconds,
    stale: !status || (ageSeconds ?? 0) > (status.interval_seconds ?? 300) * 3,
    vmDisk,
    alerts: alertsFor(status, ageSeconds, vmDisk),
  };
}
