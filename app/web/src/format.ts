export function bytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function ago(fromMs: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - fromMs) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 60) return `${Math.round(s / 86400)} days ago`;
  return `${Math.round(s / (86400 * 30))} months ago`;
}

export const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
export const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function percent(v: number | null | undefined): string {
  if (v == null) return '—';
  return v < 10 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`;
}

/** Bytes per second, e.g. "1.2 MB/s". */
export function rate(n: number | null | undefined): string {
  return n == null || !Number.isFinite(n) ? '—' : `${bytes(n)}/s`;
}

/** Seconds as "3 d 4 h", "5 h 12 min", "42 s". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

/** Docker durations are in nanoseconds. */
export const nsToSeconds = (ns: number) => ns / 1e9;

export const shortDateTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** What a container's exit code usually means. */
export function exitMeaning(code: number | null | undefined): string {
  if (code == null) return '';
  if (code === 0) return 'clean exit';
  if (code === 137) return 'killed (SIGKILL: docker kill, stop timeout or out of memory)';
  if (code === 143) return 'stopped (SIGTERM)';
  if (code === 130) return 'interrupted (SIGINT)';
  if (code === 139) return 'crashed (segmentation fault)';
  if (code === 126) return 'command cannot run';
  if (code === 127) return 'command not found';
  if (code === 1) return 'error';
  return code > 128 ? `killed by signal ${code - 128}` : 'error';
}
