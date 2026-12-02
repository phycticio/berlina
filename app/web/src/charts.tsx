// Time-series charts (uPlot on canvas) and SVG sparklines.
// Colours come from the --series-* and --chart-* tokens in styles.css (validated for colour blindness on Berlina's
// light and dark surfaces). Lines are 2px with a 10% wash; peaks are a faint line of the same hue; limits are a
// thin dashed grey line. One tooltip lists every series at the hovered time; a legend appears for two or more series.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { shortDateTime, time } from './format';

/** A categorical colour; 'other' is the grey for an "everything else" series. */
export type Slot = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 'other';

export interface ChartSeries {
  label: string;
  values: Array<number | null>;
  slot?: Slot;
  kind?: 'line' | 'peak' | 'limit' | 'stack';
}

export interface Marker {
  t: number; // unix seconds
  label: string;
  bad?: boolean;
}

function token(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function alpha(hex: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1]!, 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

/** Re-renders when the light/dark theme changes, so canvas colours follow. */
function useThemeVersion(): number {
  const [v, setV] = useState(0);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const bump = () => setV((x) => x + 1);
    mq.addEventListener('change', bump);
    return () => mq.removeEventListener('change', bump);
  }, []);
  return v;
}

/**
 * Inserts a null row wherever samples are missing (container stopped, Berlina down), so lines break instead of
 * drawing a straight line across the gap.
 */
export function withGaps(t: number[], columns: Array<Array<number | null>>, step: number): { t: number[]; columns: Array<Array<number | null>> } {
  const outT: number[] = [];
  const out = columns.map(() => [] as Array<number | null>);
  for (let i = 0; i < t.length; i++) {
    if (i > 0 && t[i]! - t[i - 1]! > step * 1.5) {
      outT.push(t[i - 1]! + step);
      out.forEach((col) => col.push(null));
    }
    outT.push(t[i]!);
    columns.forEach((col, c) => out[c]!.push(col[i] ?? null));
  }
  return { t: outT, columns: out };
}

export function TimeChart({
  title,
  subtitle,
  t,
  series,
  format,
  from,
  to,
  markers = [],
  height = 180,
  summary,
  loading,
  syncKey = 'berlina',
  onPick,
}: {
  title: string;
  subtitle?: string;
  t: number[];
  series: ChartSeries[];
  format: (v: number) => string;
  from: number;
  to: number;
  markers?: Marker[];
  height?: number;
  summary?: ReactNode;
  loading?: boolean;
  syncKey?: string;
  /** Click on the plot: the time under the pointer (unix seconds). */
  onPick?: (t: number) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const plot = useRef<uPlot | null>(null);
  const themeVersion = useThemeVersion();
  const shape = series.map((s) => `${s.label}/${s.slot}/${s.kind}`).join('|');
  const latest = useRef({ series, format, markers, onPick });
  latest.current = { series, format, markers, onPick };
  const stacked = series.some((s) => s.kind === 'stack');

  // Stacked areas: each series is drawn on top of the ones before it.
  const data = useMemo(() => {
    const cols = series.map((s) => s.values);
    if (stacked) {
      const acc = new Array<number>(t.length).fill(0);
      return [t, ...cols.map((col) => col.map((v, i) => (v == null ? null : (acc[i]! += v))))] as uPlot.AlignedData;
    }
    return [t, ...cols] as uPlot.AlignedData;
  }, [t, series, stacked]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ink2 = token('--muted');
    const grid = token('--chart-grid');
    const bad = token('--bad');
    const axis: uPlot.Axis = {
      stroke: ink2,
      grid: { stroke: grid, width: 1 },
      ticks: { stroke: grid, width: 1, size: 4 },
      font: '11px system-ui, -apple-system, sans-serif',
    };
    const opts: uPlot.Options = {
      width: el.clientWidth || 600,
      height,
      legend: { show: false },
      cursor: { sync: { key: syncKey }, points: { size: 8, width: 2 }, drag: { x: false, y: false } },
      scales: { x: { time: true, range: () => [from, to] }, y: { range: (_u, _min, max) => [0, max > 0 ? max * 1.1 : 1] } },
      axes: [
        { ...axis, space: 70 },
        { ...axis, size: 64, values: (_u, vals) => vals.map((v) => (v == null ? '' : latest.current.format(v))) },
      ],
      series: [
        {},
        ...series.map((s): uPlot.Series => {
          const color = token(`--series-${s.slot ?? 1}`);
          if (s.kind === 'limit') return { label: s.label, stroke: ink2, width: 1, dash: [4, 4], points: { show: false } };
          if (s.kind === 'peak') return { label: s.label, stroke: alpha(color, 0.45), width: 1, points: { show: false } };
          if (s.kind === 'stack') {
            return {
              label: s.label,
              stroke: color,
              width: 1,
              fill: alpha(color, 0.55),
              points: { show: false },
            };
          }
          return { label: s.label, stroke: color, width: 2, fill: alpha(color, 0.1), points: { show: false } };
        }),
      ],
      // Stacked: each band fills down to the series below it, not to zero.
      bands: stacked ? series.slice(1).map((_, i) => ({ series: [i + 2, i + 1] as [number, number] })) : undefined,
      hooks: {
        draw: [
          (u) => {
            const ctx = u.ctx;
            ctx.save();
            for (const m of latest.current.markers) {
              if (m.t < from || m.t > to) continue;
              const x = Math.round(u.valToPos(m.t, 'x', true));
              ctx.strokeStyle = m.bad ? bad : ink2;
              ctx.lineWidth = devicePixelRatio;
              ctx.setLineDash([2 * devicePixelRatio, 3 * devicePixelRatio]);
              ctx.beginPath();
              ctx.moveTo(x, u.bbox.top);
              ctx.lineTo(x, u.bbox.top + u.bbox.height);
              ctx.stroke();
            }
            ctx.restore();
          },
        ],
        setCursor: [
          (u) => {
            const tipEl = tip.current;
            const idx = u.cursor.idx;
            if (!tipEl) return;
            if (idx == null || u.cursor.left == null || u.cursor.left < 0) {
              tipEl.hidden = true;
              return;
            }
            const at = u.data[0][idx]!;
            tipEl.replaceChildren();
            const head = document.createElement('div');
            head.className = 'tip-time';
            head.textContent = (to - from > 86400 ? shortDateTime : time).format(new Date(at * 1000));
            tipEl.append(head);
            latest.current.series.forEach((s, i) => {
              const v = s.values[idx];
              const row = document.createElement('div');
              row.className = 'tip-row';
              const key = document.createElement('span');
              key.className = `tip-key ${s.kind ?? 'line'}`;
              key.style.background = s.kind === 'limit' ? ink2 : token(`--series-${s.slot ?? 1}`);
              const val = document.createElement('strong');
              val.textContent = v == null ? '—' : latest.current.format(v);
              const label = document.createElement('span');
              label.className = 'muted';
              label.textContent = s.label;
              row.append(key, val, label);
              if (i < 12 || v) tipEl.append(row);
            });
            for (const m of latest.current.markers) {
              if (Math.abs(m.t - at) <= Math.max(10, (to - from) / 200)) {
                const row = document.createElement('div');
                row.className = m.bad ? 'tip-event bad' : 'tip-event';
                row.textContent = m.label;
                tipEl.append(row);
              }
            }
            tipEl.hidden = false;
            const left = u.cursor.left + u.bbox.left / devicePixelRatio;
            const flip = left > u.width / 2;
            tipEl.style.left = flip ? '' : `${left + 14}px`;
            tipEl.style.right = flip ? `${u.width - left + 14}px` : '';
          },
        ],
      },
    };
    const u = new uPlot(opts, data, el);
    plot.current = u;
    const ro = new ResizeObserver(() => u.setSize({ width: el.clientWidth, height }));
    ro.observe(el);
    const hide = () => tip.current && (tip.current.hidden = true);
    el.addEventListener('mouseleave', hide);
    const pick = () => {
      const left = u.cursor.left;
      if (latest.current.onPick && left != null && left >= 0) latest.current.onPick(Math.round(u.posToVal(left, 'x')));
    };
    u.over.addEventListener('click', pick);
    return () => {
      ro.disconnect();
      el.removeEventListener('mouseleave', hide);
      u.over.removeEventListener('click', pick);
      u.destroy();
      plot.current = null;
    };
    // Rebuilt when the series layout, theme, size or range changes; new data alone goes through setData below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape, themeVersion, height, from, to, syncKey]);

  useEffect(() => {
    plot.current?.setData(data);
  }, [data]);

  const legend = series.filter((s) => s.kind !== 'peak').length >= 2;
  return (
    <figure className={loading ? 'chart loading' : 'chart'}>
      <figcaption>
        <span className="chart-title">{title}</span>
        {subtitle && <span className="muted small"> · {subtitle}</span>}
        {legend && (
          <span className="chart-legend">
            {series.map((s) => (
              <span key={s.label} className="legend-item">
                <span className={`legend-key ${s.kind ?? 'line'}`} style={{ background: s.kind === 'limit' ? undefined : `var(--series-${s.slot ?? 1})` }} />
                {s.label}
              </span>
            ))}
          </span>
        )}
      </figcaption>
      <div className={onPick ? 'chart-plot pickable' : 'chart-plot'} ref={box}>
        <div className="chart-tip" ref={tip} hidden />
        {!t.length && <div className="chart-empty muted small">No samples in this range yet.</div>}
      </div>
      {summary && <div className="chart-summary small">{summary}</div>}
    </figure>
  );
}

/** A tiny line for table rows: the shape matters, not the values (those are in the next column). */
export function Sparkline({ values, max, width = 96, height = 24, label }: { values: Array<number | null>; max?: number; width?: number; height?: number; label: string }) {
  const nums = values.filter((v): v is number => v != null);
  if (nums.length < 2) return <svg className="spark" width={width} height={height} aria-label={`${label}: no data yet`} role="img" />;
  const top = Math.max(max ?? 0, ...nums, 1e-9);
  const step = width / (values.length - 1);
  let d = '';
  let pen = false;
  values.forEach((v, i) => {
    if (v == null) {
      pen = false;
      return;
    }
    const x = (i * step).toFixed(1);
    const y = (height - 2 - (v / top) * (height - 4)).toFixed(1);
    d += `${pen ? 'L' : 'M'}${x},${y}`;
    pen = true;
  });
  return (
    <svg className="spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      <path d={d} fill="none" stroke="var(--series-1)" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}
