#!/usr/bin/python3
"""Writes <control_dir>/status/host.json for Berlina's drives and host page.

Run by launchd (es.mody.berlina.host-status) every 5 minutes. Read-only: it only looks at the
Mac (df, diskutil, sysctl, pmset, colima, launchctl) and changes nothing. Berlina's container
reads the file through a read-only mount, so no port is opened on the Mac.
Source: local/host-status.py; scripts/install-host-jobs.sh copies it to <control_dir>/bin/ and passes the
settings from berlina.yaml as arguments:
  --out FILE              where to write the status (<control_dir>/status/host.json)
  --expect A,B            drives under /Volumes that should be mounted (from the paths in berlina.yaml)
  --jellyfin-status FILE  Charlie's Jellyfin status file, if Charlie runs here
"""
import argparse
import json
import os
import plistlib
import re
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone

HOME = os.path.expanduser('~')
_args = argparse.ArgumentParser(description='Write host status for Berlina')
_args.add_argument('--out', required=True)
_args.add_argument('--expect', default='')
_args.add_argument('--jellyfin-status', default='')
_args.add_argument('--colima-profile', default='default')
ARGS = _args.parse_args()
OUT = ARGS.out
INTERVAL = 300
EXPECTED_VOLUMES = [n for n in ARGS.expect.split(',') if n]
JOB_PREFIXES = ('berlina.', 'cloud.mody.charlie.', 'es.mody.berlina.', 'local.')
COLIMA_YAML = os.path.join(HOME, '.colima', ARGS.colima_profile or 'default', 'colima.yaml')
JELLYFIN_STATUS = ARGS.jellyfin_status
ENV = dict(os.environ, PATH='/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin')

errors = []


def run(args, timeout=20):
    """Runs a command; returns stdout or None (and notes the error)."""
    try:
        r = subprocess.run(args, capture_output=True, timeout=timeout, env=ENV)
    except (OSError, subprocess.TimeoutExpired) as e:
        errors.append('%s: %s' % (' '.join(args[:3]), e))
        return None
    if r.returncode != 0:
        errors.append('%s: exit %d %s' % (' '.join(args[:3]), r.returncode, r.stderr.decode(errors='replace').strip()[:200]))
        return None
    return r.stdout


def text(args, timeout=20):
    out = run(args, timeout)
    return out.decode(errors='replace').strip() if out is not None else None


def plist(args, timeout=20):
    out = run(args, timeout)
    try:
        return plistlib.loads(out) if out else None
    except Exception as e:  # noqa: BLE001
        errors.append('%s: bad plist %s' % (' '.join(args[:3]), e))
        return None


# ---------------------------------------------------------------- host

def host_info():
    boot = text(['sysctl', '-n', 'kern.boottime']) or ''
    m = re.search(r'sec = (\d+)', boot)
    boot_ts = int(m.group(1)) if m else None
    load = os.getloadavg()
    mem_total = int(text(['sysctl', '-n', 'hw.memsize']) or 0)
    free_pct = None
    mp = text(['memory_pressure', '-Q'])
    if mp:
        m = re.search(r'free percentage: (\d+)%', mp)
        free_pct = int(m.group(1)) if m else None
    swap = text(['sysctl', '-n', 'vm.swapusage']) or ''

    def swap_mb(key):
        m = re.search(key + r' = ([\d.]+)M', swap)
        return int(float(m.group(1)) * 1024 * 1024) if m else None

    return {
        'name': text(['scutil', '--get', 'ComputerName']) or socket.gethostname(),
        'model': text(['sysctl', '-n', 'hw.model']),
        'macos': text(['sw_vers', '-productVersion']),
        'cpus': os.cpu_count(),
        'boot_time': datetime.fromtimestamp(boot_ts, timezone.utc).isoformat() if boot_ts else None,
        'uptime_seconds': int(time.time() - boot_ts) if boot_ts else None,
        'load': [round(x, 2) for x in load],
        'memory': {'total': mem_total, 'free_percent': free_pct},
        'swap': {'total': swap_mb('total'), 'used': swap_mb('used')},
    }


def battery_info():
    batt = text(['pmset', '-g', 'batt']) or ''
    if 'InternalBattery' not in batt:
        return None
    m = re.search(r'(\d+)%;\s*([^;]+);', batt)
    info = {
        'present': True,
        'percent': int(m.group(1)) if m else None,
        'state': m.group(2).strip() if m else None,  # charging, discharging, charged, AC attached; not charging
        'on_ac_power': "AC Power" in batt.splitlines()[0] if batt else None,
        'cycle_count': None,
        'health': None,
        'max_capacity_percent': None,
    }
    sp = run(['system_profiler', 'SPPowerDataType', '-json'], timeout=30)
    try:
        health = json.loads(sp)['SPPowerDataType'][0]['sppower_battery_health_info'] if sp else {}
        info['cycle_count'] = health.get('sppower_battery_cycle_count')
        info['health'] = health.get('sppower_battery_health')
        cap = health.get('sppower_battery_health_maximum_capacity', '')
        info['max_capacity_percent'] = int(cap.rstrip('%')) if cap.rstrip('%').isdigit() else None
    except (ValueError, KeyError, IndexError) as e:
        errors.append('battery health: %s' % e)
    return info


# ---------------------------------------------------------------- volumes

def colima_mounts():
    """{path: 'rw'|'ro'} from colima.yaml's mounts list."""
    mounts = {}
    try:
        lines = open(COLIMA_YAML).read().splitlines()
    except OSError as e:
        errors.append('colima.yaml: %s' % e)
        return mounts
    inside, loc = False, None
    for line in lines:
        if re.match(r'^mounts:', line):
            inside = True
            continue
        if inside and re.match(r'^\S', line):
            break
        if not inside:
            continue
        m = re.match(r'^\s*-\s*location:\s*"?([^"]+?)"?\s*$', line)
        if m:
            loc = os.path.expanduser(m.group(1))
            mounts[loc] = 'ro'
            continue
        m = re.match(r'^\s*writable:\s*(true|false)', line)
        if m and loc:
            mounts[loc] = 'rw' if m.group(1) == 'true' else 'ro'
    return mounts


def volume(name, mount, colima):
    try:
        st = os.statvfs(mount)
    except OSError as e:
        errors.append('statvfs %s: %s' % (mount, e))
        return None
    size = st.f_blocks * st.f_frsize
    free = st.f_bavail * st.f_frsize
    used = size - st.f_bfree * st.f_frsize
    info = plist(['diskutil', 'info', '-plist', mount]) or {}
    parent = info.get('ParentWholeDisk')
    media = None
    if parent:
        p = plist(['diskutil', 'info', '-plist', parent]) or {}
        media = p.get('MediaName') or p.get('IORegistryEntryName')
    internal = bool(info.get('Internal'))
    in_colima = None
    for path, mode in colima.items():
        if mount == path or mount.startswith(path.rstrip('/') + '/'):
            in_colima = mode
    return {
        'name': name,
        'mount': mount,
        'kind': 'internal' if internal else 'external',
        'bus': info.get('BusProtocol'),
        'filesystem': info.get('FilesystemName') or info.get('FilesystemType'),
        'device': info.get('DeviceIdentifier'),
        'media': media,
        'smart': info.get('SMARTStatus'),
        'writable': info.get('WritableVolume'),
        'size': size,
        'used': used,
        'free': free,
        'used_percent': round(used / size * 100, 1) if size else None,
        'in_colima': in_colima,
        'expected': name in EXPECTED_VOLUMES,
    }


def volumes():
    colima = colima_mounts()
    out = []
    data = volume('Macintosh HD', '/System/Volumes/Data', {})
    if data:
        data['in_colima'] = 'home only' if HOME in colima else None
        out.append(data)
    for name in sorted(os.listdir('/Volumes')):
        path = os.path.join('/Volumes', name)
        if os.path.islink(path) or not os.path.ismount(path):
            continue  # "Macintosh HD" is a link to /; empty folders are drives that went away
        v = volume(name, path, colima)
        if v:
            out.append(v)
    present = {v['name'] for v in out}
    missing = [n for n in EXPECTED_VOLUMES if n not in present]
    return out, missing, colima


# ---------------------------------------------------------------- services

def colima_info():
    raw = text(['colima', 'list', '--json'], timeout=30)
    if not raw:
        return None
    try:
        first = json.loads(raw.splitlines()[0])
    except ValueError as e:
        errors.append('colima list: %s' % e)
        return None
    return {k: first.get(k) for k in ('status', 'cpus', 'memory', 'disk', 'arch', 'runtime', 'address')}


def jellyfin_info():
    try:
        if not JELLYFIN_STATUS:
            return None
        with open(JELLYFIN_STATUS) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def jobs():
    raw = text(['launchctl', 'list']) or ''
    out = []
    for line in raw.splitlines()[1:]:
        parts = line.split('\t')
        if len(parts) != 3 or not parts[2].startswith(JOB_PREFIXES):
            continue
        pid, status, label = parts
        out.append({
            'label': label,
            'pid': int(pid) if pid.isdigit() else None,
            'last_exit': int(status) if status.lstrip('-').isdigit() else None,
        })
    return sorted(out, key=lambda j: j['label'])


def main():
    started = time.time()
    vols, missing, colima = volumes()
    status = {
        'version': 1,
        'generated_at': datetime.now(timezone.utc).isoformat(),
        'interval_seconds': INTERVAL,
        'host': host_info(),
        'battery': battery_info(),
        'volumes': vols,
        'missing_volumes': missing,
        'colima': colima_info(),
        'colima_mounts': colima,
        'jellyfin': jellyfin_info(),
        'jobs': jobs(),
    }
    status['errors'] = errors
    status['took_seconds'] = round(time.time() - started, 1)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    tmp = OUT + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(status, f, indent=1)
    os.chmod(tmp, 0o644)
    os.replace(tmp, OUT)
    if errors:
        print('%s: %d problems: %s' % (status['generated_at'], len(errors), '; '.join(errors)), file=sys.stderr)


if __name__ == '__main__':
    main()
