// Container logs: the last N lines or a time range, filtered by text (on the server), regex (in the browser, so a
// bad pattern can't hang Berlina), stream and level; live follow; download of the whole range from the server.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, api } from '../api';
import { Dialog } from '../components';
import { shortDateTime, time } from '../format';

type Level = 'error' | 'warn' | 'info' | 'debug' | null;

interface LogLine {
  t: string | null;
  stream: 'stdout' | 'stderr';
  text: string;
  level: Level;
}

interface Answer {
  lines: LogLine[];
  matched: number;
  scanned: number;
  truncated: boolean;
}

const KEEP = 20_000; // lines kept in the page while following
const LIMIT = 5000; // lines the server sends for a query

type Mode = { kind: 'tail'; lines: number } | { kind: 'range'; seconds: number } | { kind: 'custom'; from: number; to: number };

const TAILS = [100, 300, 1000, 5000];
const RANGES: Array<[number, string]> = [
  [900, '15 min'],
  [3600, '1 h'],
  [6 * 3600, '6 h'],
  [86400, '24 h'],
  [7 * 86400, '7 days'],
];

/** "2026-11-27T18:05" for <input type="datetime-local">, in local time. */
function toLocalInput(sec: number): string {
  const d = new Date(sec * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const fromLocalInput = (v: string) => Math.floor(new Date(v).getTime() / 1000);

export function LogsDialog({ id, name, onClose }: { id: string; name: string; onClose: () => void }) {
  return (
    <Dialog title={`Logs · ${name}`} wide onClose={onClose}>
      <LogsView id={id} />
    </Dialog>
  );
}

/** `around`: open on the 10 minutes around this time (unix seconds), e.g. from an event or a chart. */
export function LogsView({ id, around }: { id: string; around?: number }) {
  const [mode, setMode] = useState<Mode>(around ? { kind: 'custom', from: around - 300, to: around + 300 } : { kind: 'tail', lines: 300 });
  const [text, setText] = useState('');
  const [serverText, setServerText] = useState('');
  const [regex, setRegex] = useState(false);
  const [stream, setStream] = useState<'' | 'stdout' | 'stderr'>('');
  const [level, setLevel] = useState<'' | 'warn' | 'error'>('');
  const [wrap, setWrap] = useState(true);
  const [stamps, setStamps] = useState(true);
  const [follow, setFollow] = useState(false);
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [reload, setReload] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    if (around) setMode({ kind: 'custom', from: around - 300, to: around + 300 });
  }, [around]);

  // Plain text goes to the server (so it searches the whole range), after a pause in typing.
  useEffect(() => {
    const t = setTimeout(() => setServerText(regex ? '' : text.trim()), 400);
    return () => clearTimeout(t);
  }, [text, regex]);

  const params = useMemo(() => {
    const q = new URLSearchParams();
    const now = Math.floor(Date.now() / 1000);
    if (mode.kind === 'tail') q.set('tail', String(mode.lines));
    else if (mode.kind === 'range') q.set('since', String(now - mode.seconds));
    else {
      q.set('since', String(mode.from));
      q.set('until', String(mode.to));
    }
    if (serverText) q.set('q', serverText);
    if (stream) q.set('stream', stream);
    if (level) q.set('level', level);
    return q;
    // `reload` takes "now" again for the ranges that end now.
  }, [mode, serverText, stream, level, reload]);

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    setError('');
    api<Answer>(`/api/docker/containers/${id}/logs?${params}&limit=${LIMIT}`, { signal: abort.signal })
      .then((r) => {
        setAnswer(r);
        stick.current = true;
      })
      .catch((e: Error) => {
        if (e.name !== 'AbortError' && !(e instanceof ApiError && e.status === 499)) setError(e.message);
      })
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [id, params]);

  // Live: only when the view ends "now".
  const canFollow = mode.kind !== 'custom';
  useEffect(() => {
    if (!follow || !canFollow) return;
    setNote('Following…');
    const es = new EventSource(`/api/docker/containers/${id}/logs/stream`);
    es.onmessage = (e) => {
      const line = JSON.parse(e.data) as LogLine;
      if (serverText && !line.text.toLowerCase().includes(serverText.toLowerCase())) return;
      if (stream && line.stream !== stream) return;
      if (level === 'error' && line.level !== 'error') return;
      if (level === 'warn' && line.level !== 'error' && line.level !== 'warn') return;
      setAnswer((prev) => {
        const lines = prev ? prev.lines : [];
        const next = lines.length >= KEEP ? [...lines.slice(lines.length - KEEP + 1), line] : [...lines, line];
        return { lines: next, matched: (prev?.matched ?? 0) + 1, scanned: (prev?.scanned ?? 0) + 1, truncated: prev?.truncated ?? false };
      });
    };
    es.addEventListener('end', () => {
      setNote('The container stopped.');
      es.close();
      setFollow(false);
    });
    es.addEventListener('failure', (e) => {
      setNote(`Stopped following: ${(JSON.parse((e as MessageEvent).data) as { error: string }).error}`);
      es.close();
      setFollow(false);
    });
    es.onerror = () => setNote('Connection lost; reconnecting…');
    return () => {
      es.close();
      setNote('');
    };
  }, [id, follow, canFollow, serverText, stream, level]);

  // Regex filters (and highlights) in the browser; plain text is highlighted here and filtered by the server.
  const pattern = useMemo(() => {
    const t = text.trim();
    if (!t) return null;
    try {
      return regex ? new RegExp(t, 'gi') : new RegExp(t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    } catch {
      return 'bad' as const;
    }
  }, [text, regex]);
  const lines = answer?.lines ?? [];
  const shown = useMemo(() => {
    if (!pattern || pattern === 'bad') return lines;
    return lines.filter((l) => {
      pattern.lastIndex = 0;
      return pattern.test(l.text);
    });
  }, [lines, pattern]);

  // Stay at the bottom unless the person scrolled up to read.
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  const longRange = mode.kind === 'range' ? mode.seconds > 86400 : mode.kind === 'custom' ? mode.to - mode.from > 86400 : false;
  const fmt = (t: string) => (longRange ? shortDateTime : time).format(new Date(t));
  const downloadUrl = `/api/docker/containers/${id}/logs/download?${params}`;
  const errors = shown.filter((l) => l.level === 'error').length;
  const warnings = shown.filter((l) => l.level === 'warn').length;

  return (
    <div className="logview">
      <div className="toolbar">
        <select
          aria-label="Which lines"
          value={mode.kind === 'tail' ? `t${mode.lines}` : mode.kind === 'range' ? `r${mode.seconds}` : 'custom'}
          onChange={(e) => {
            const v = e.target.value;
            const now = Math.floor(Date.now() / 1000);
            if (v === 'custom') setMode({ kind: 'custom', from: now - 3600, to: now });
            else if (v.startsWith('t')) setMode({ kind: 'tail', lines: Number(v.slice(1)) });
            else setMode({ kind: 'range', seconds: Number(v.slice(1)) });
          }}
        >
          <optgroup label="Last lines">
            {TAILS.map((n) => (
              <option key={n} value={`t${n}`}>
                Last {n} lines
              </option>
            ))}
          </optgroup>
          <optgroup label="Time">
            {RANGES.map(([s, label]) => (
              <option key={s} value={`r${s}`}>
                Last {label}
              </option>
            ))}
            <option value="custom">From … to …</option>
          </optgroup>
        </select>
        {mode.kind === 'custom' && (
          <>
            <input
              type="datetime-local"
              aria-label="From"
              value={toLocalInput(mode.from)}
              onChange={(e) => e.target.value && setMode({ ...mode, from: fromLocalInput(e.target.value) })}
            />
            <input
              type="datetime-local"
              aria-label="To"
              value={toLocalInput(mode.to)}
              onChange={(e) => e.target.value && setMode({ ...mode, to: fromLocalInput(e.target.value) })}
            />
          </>
        )}
        <select aria-label="Level" value={level} onChange={(e) => setLevel(e.target.value as typeof level)}>
          <option value="">All levels</option>
          <option value="warn">Warnings and errors</option>
          <option value="error">Errors only</option>
        </select>
        <select aria-label="Stream" value={stream} onChange={(e) => setStream(e.target.value as typeof stream)}>
          <option value="">stdout + stderr</option>
          <option value="stdout">stdout only</option>
          <option value="stderr">stderr only</option>
        </select>
      </div>
      <div className="toolbar">
        <input
          className={pattern === 'bad' ? 'search invalid' : 'search'}
          placeholder={regex ? 'Regular expression (e.g. timeout|refused)' : 'Search'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Search the logs"
          spellCheck={false}
        />
        <label className="inline check" title="Regular expressions search the lines already loaded">
          <input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} /> Regex
        </label>
        <label className="inline check">
          <input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} /> Wrap
        </label>
        <label className="inline check">
          <input type="checkbox" checked={stamps} onChange={(e) => setStamps(e.target.checked)} /> Times
        </label>
        {canFollow && (
          <label className="inline check">
            <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow live
          </label>
        )}
        <button className="ghost" onClick={() => setReload((n) => n + 1)} disabled={loading}>
          {loading ? 'Loading…' : 'Refresh'}
        </button>
        <a className="button ghost" href={downloadUrl} download>
          Download
        </a>
      </div>
      {error && <p className="error">{error}</p>}
      {pattern === 'bad' && <p className="error small">That regular expression isn’t valid.</p>}
      <div
        className={`logs${wrap ? '' : ' nowrap-lines'}${loading ? ' loading' : ''}`}
        ref={box}
        role="log"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {shown.map((l, i) => (
          <div key={i} className={`log${l.level ? ` lv-${l.level}` : ''}${l.stream === 'stderr' ? ' stderr' : ''}`}>
            {stamps && <span className="log-t">{l.t ? fmt(l.t) : ''}</span>}
            {highlight(l.text, pattern === 'bad' ? null : pattern)}
          </div>
        ))}
        {!shown.length && !loading && !error && <span className="muted">{text || level || stream ? 'No lines match.' : 'No log lines in this range.'}</span>}
      </div>
      <p className="muted small">
        {shown.length.toLocaleString()} lines shown
        {answer?.truncated && (
          <>
            {' '}
            · the last {answer.lines.length.toLocaleString()} of {answer.matched.toLocaleString()} matching: narrow the range or{' '}
            <a href={downloadUrl} download>
              download them all
            </a>
          </>
        )}
        {errors > 0 && <span className="lv-error-text"> · {errors} errors</span>}
        {warnings > 0 && <span className="lv-warn-text"> · {warnings} warnings</span>}
        {note && ` · ${note}`} · levels are guessed from each line; the bar on the left marks stderr
      </p>
    </div>
  );
}

/** Marks the matches of the search inside a line (as text nodes, never HTML). */
function highlight(text: string, pattern: RegExp | null): ReactNode {
  if (!pattern) return text;
  const parts: ReactNode[] = [];
  let last = 0;
  pattern.lastIndex = 0;
  for (let m = pattern.exec(text); m && parts.length < 200; m = pattern.exec(text)) {
    if (m[0] === '') {
      pattern.lastIndex++;
      continue;
    }
    parts.push(text.slice(last, m.index), <mark key={m.index}>{m[0]}</mark>);
    last = m.index + m[0].length;
  }
  parts.push(text.slice(last));
  return parts;
}
