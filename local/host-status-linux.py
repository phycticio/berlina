#!/usr/bin/python3
"""Writes <control_dir>/status/host.json for Berlina's Server page, on Linux.

The Linux twin of local/host-status.py (macOS): same file, plus "platform": "linux". Run by the systemd timer
berlina-host-status.timer every 5 minutes, as root so smartctl can read the drives' health. Read-only: it only
looks at the machine (/proc, /sys, findmnt, lsblk, smartctl, systemctl) and changes nothing. Berlina's container
reads the file through a read-only mount, so no port is opened.
Source: local/host-status-linux.py; scripts/install-host-jobs.sh copies it to <control_dir>/bin/ and passes the
settings from berlina.yaml as arguments:
  --out FILE              where to write the status (<control_dir>/status/host.json)
  --expect A,B            mount points that should be mounted (/mnt/<name> and /media/<user>/<name> in berlina.yaml)
  --jellyfin-status FILE  Charlie's Jellyfin status file, if Charlie runs here
"""
import argparse
import json
import os
import socket
import subprocess
import sys
import time
from datetime import datetime, timezone

_args = argparse.ArgumentParser(description='Write host status for Berlina (Linux)')
_args.add_argument('--out', required=True)
_args.add_argument('--expect', default='')
_args.add_argument('--jellyfin-status', default='')
ARGS = _args.parse_args()
OUT = ARGS.out
INTERVAL = 300
EXPECTED = [p.rstrip('/') for p in ARGS.expect.split(',') if p]
UNIT_PREFIX = 'berlina-'
ENV = dict(os.environ, PATH='/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL='C')
# Mount points that are the system's own plumbing, not drives anyone stores things on.
SKIP_PREFIXES = ('/boot', '/snap', '/var/lib/docker', '/var/snap', '/run', '/proc', '/sys', '/dev')
# Filesystems that are read-only by nature (installer and cloud-init discs, snaps): always "full", never a drive.
SKIP_FSTYPES = ('iso9660', 'squashfs', 'udf')

errors = []


def run(args, timeout=20, ok=(0,)):
    """Runs a command; returns stdout or None (and notes the error). `ok` lists the exit codes that count as fine."""
    try:
        r = subprocess.run(args, capture_output=True, timeout=timeout, env=ENV)
    except (OSError, subprocess.TimeoutExpired) as e:
        errors.append('%s: %s' % (' '.join(args[:3]), e))
        return None
    if ok is not None and r.returncode not in ok:
        errors.append('%s: exit %d %s' % (' '.join(args[:3]), r.returncode, r.stderr.decode(errors='replace').strip()[:200]))
        return None
    return r.stdout


def read(path, default=None):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return default


# ---------------------------------------------------------------- host

def os_name():
    for line in (read('/etc/os-release', '') or '').splitlines():
        if line.startswith('PRETTY_NAME='):
            return line.split('=', 1)[1].strip().strip('"')
    return None


def meminfo():
    out = {}
    for line in (read('/proc/meminfo', '') or '').splitlines():
        key, _, rest = line.partition(':')
        parts = rest.split()
        if parts and parts[0].isdigit():
            out[key] = int(parts[0]) * 1024  # kB
    return out


def host_info():
    btime = None
    for line in (read('/proc/stat', '') or '').splitlines():
        if line.startswith('btime '):
            btime = int(line.split()[1])
    mem = meminfo()
    total = mem.get('MemTotal', 0)
    vendor = read('/sys/class/dmi/id/sys_vendor')
    product = read('/sys/class/dmi/id/product_name')
    model = ' '.join(x for x in (vendor, product) if x and x not in ('To Be Filled By O.E.M.', 'System manufacturer')) or None
    swap_total = mem.get('SwapTotal')
    return {
        'name': socket.gethostname(),
        'model': model,
        'macos': None,
        'os': os_name(),
        'cpus': os.cpu_count(),
        'boot_time': datetime.fromtimestamp(btime, timezone.utc).isoformat() if btime else None,
        'uptime_seconds': int(time.time() - btime) if btime else None,
        'load': [round(x, 2) for x in os.getloadavg()],
        'memory': {'total': total, 'free_percent': round(mem.get('MemAvailable', 0) / total * 100) if total else None},
        'swap': {'total': swap_total, 'used': (swap_total - mem.get('SwapFree', 0)) if swap_total is not None else None},
    }


def battery_info():
    """Laptops only; mini PCs and servers have none (null)."""
    base = '/sys/class/power_supply'
    try:
        names = sorted(os.listdir(base))
    except OSError:
        return None
    batteries = [n for n in names if read(os.path.join(base, n, 'type')) == 'Battery']
    if not batteries:
        return None
    b = os.path.join(base, batteries[0])
    mains = [n for n in names if read(os.path.join(base, n, 'type')) == 'Mains']
    on_ac = None
    if mains:
        on_ac = any(read(os.path.join(base, n, 'online')) == '1' for n in mains)
    full = read(os.path.join(b, 'energy_full')) or read(os.path.join(b, 'charge_full'))
    design = read(os.path.join(b, 'energy_full_design')) or read(os.path.join(b, 'charge_full_design'))
    max_pct = round(int(full) / int(design) * 100) if full and design and full.isdigit() and design.isdigit() and int(design) else None
    capacity = read(os.path.join(b, 'capacity'))
    cycles = read(os.path.join(b, 'cycle_count'))
    health = read(os.path.join(b, 'health'))
    if health is None and max_pct is not None:
        health = 'Good' if max_pct >= 80 else 'Service Recommended'
    return {
        'present': True,
        'percent': int(capacity) if capacity and capacity.isdigit() else None,
        'state': (read(os.path.join(b, 'status')) or '').lower() or None,
        'on_ac_power': on_ac,
        'cycle_count': int(cycles) if cycles and cycles.isdigit() and int(cycles) > 0 else None,
        'health': health,
        'max_capacity_percent': max_pct,
    }


# ---------------------------------------------------------------- volumes

def block_devices():
    """{path: {name, pkname, type, tran, model, rm}} for every block device, partitions and LVM included."""
    out = run(['lsblk', '-J', '-l', '-b', '-o', 'NAME,PATH,PKNAME,TYPE,TRAN,MODEL,RM'])
    try:
        rows = json.loads(out)['blockdevices'] if out else []
    except ValueError as e:
        errors.append('lsblk: %s' % e)
        rows = []
    return {r['path']: r for r in rows if r.get('path')}


def whole_disk(path, devices):
    """The disk a partition or logical volume lives on (follows PKNAME up to TYPE disk)."""
    seen = set()
    dev = devices.get(path)
    while dev and dev.get('type') != 'disk' and dev.get('pkname') and dev['path'] not in seen:
        seen.add(dev['path'])
        dev = devices.get('/dev/' + dev['pkname'])
    return dev


def smart_status(disk_path):
    """'Verified', 'Failing', or 'Not Supported' (USB bridges and virtual disks often say nothing); None without smartctl."""
    # smartctl's exit code is a bit mask: bits 0-2 are "couldn't ask", bit 3 is "failing"; the JSON says the rest.
    out = run(['smartctl', '-H', '-j', disk_path], timeout=30, ok=None)
    if out is None:
        return None
    try:
        data = json.loads(out)
    except ValueError:
        return 'Not Supported'
    passed = (data.get('smart_status') or {}).get('passed')
    if passed is True:
        return 'Verified'
    if passed is False:
        return 'Failing'
    return 'Not Supported'


def mounts():
    """Mounted filesystems that live on a block device, one per device (the shortest mount point)."""
    # --task 1: the system's own view. Inside this service (ProtectSystem=strict) every mount looks read-only.
    out = run(['findmnt', '--task', '1', '-J', '-l', '-o', 'TARGET,SOURCE,FSTYPE,OPTIONS'])
    try:
        rows = json.loads(out)['filesystems'] if out else []
    except ValueError as e:
        errors.append('findmnt: %s' % e)
        rows = []
    by_source = {}
    for r in rows:
        source, target = r.get('source') or '', r.get('target') or ''
        source = source.split('[')[0]  # btrfs subvolumes: /dev/sda2[/@home]
        if not source.startswith('/dev/'):
            continue  # tmpfs, overlay (containers), network shares
        if target != '/' and target.startswith(SKIP_PREFIXES):
            continue
        if r.get('fstype') in SKIP_FSTYPES:
            continue
        if source not in by_source or len(target) < len(by_source[source]['target']):
            by_source[source] = dict(r, source=source)
    return sorted(by_source.values(), key=lambda r: (r['target'] != '/', r['target']))


def volume(m, devices, smart_cache):
    target = m['target']
    try:
        st = os.statvfs(target)
    except OSError as e:
        errors.append('statvfs %s: %s' % (target, e))
        return None
    size = st.f_blocks * st.f_frsize
    free = st.f_bavail * st.f_frsize
    used = size - st.f_bfree * st.f_frsize
    disk = whole_disk(m['source'], devices) or {}
    tran = (disk.get('tran') or '').lower() or None
    external = tran == 'usb' or str(disk.get('rm')) in ('1', 'True', 'true')
    disk_path = disk.get('path')
    if disk_path and disk_path not in smart_cache:
        smart_cache[disk_path] = smart_status(disk_path)
    options = (m.get('options') or '').split(',')
    return {
        'name': 'System' if target == '/' else os.path.basename(target),
        'mount': target,
        'kind': 'external' if external else 'internal',
        'bus': tran.upper() if tran else None,
        'filesystem': m.get('fstype'),
        'device': m['source'],
        'media': (disk.get('model') or '').strip() or None,
        'smart': smart_cache.get(disk_path) if disk_path else None,
        'writable': 'ro' not in options,
        'size': size,
        'used': used,
        'free': free,
        'used_percent': round(used / size * 100, 1) if size else None,
        'in_colima': None,
        'expected': target in EXPECTED,
    }


def volumes():
    devices = block_devices()
    smart_cache = {}
    out = [v for v in (volume(m, devices, smart_cache) for m in mounts()) if v]
    missing = [p for p in EXPECTED if not os.path.ismount(p)]
    return out, missing


# ---------------------------------------------------------------- services

def jellyfin_info():
    try:
        if not ARGS.jellyfin_status:
            return None
        with open(ARGS.jellyfin_status) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def jobs():
    """Berlina's systemd services (berlina-*): running now, and how the last run ended."""
    raw = run(['systemctl', 'list-units', '--all', '--no-legend', '--plain', '--type=service', UNIT_PREFIX + '*']) or b''
    out = []
    for line in raw.decode(errors='replace').splitlines():
        unit = line.split()[0] if line.split() else ''
        if not unit.startswith(UNIT_PREFIX):
            continue
        props = {}
        for p in (run(['systemctl', 'show', unit, '-p', 'MainPID', '-p', 'ExecMainStatus', '-p', 'ActiveState']) or b'').decode().splitlines():
            k, _, v = p.partition('=')
            props[k] = v
        pid = int(props.get('MainPID', '0') or 0)
        status = props.get('ExecMainStatus', '')
        out.append({
            'label': unit[:-len('.service')] if unit.endswith('.service') else unit,
            'pid': pid if pid and pid != os.getpid() and props.get('ActiveState') == 'active' else None,
            'last_exit': int(status) if status.lstrip('-').isdigit() else None,
        })
    return sorted(out, key=lambda j: j['label'])


def main():
    started = time.time()
    vols, missing = volumes()
    status = {
        'version': 1,
        'platform': 'linux',
        'generated_at': datetime.now(timezone.utc).isoformat(),
        'interval_seconds': INTERVAL,
        'host': host_info(),
        'battery': battery_info(),
        'volumes': vols,
        'missing_volumes': missing,
        'colima': None,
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
