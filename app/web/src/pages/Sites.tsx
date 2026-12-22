// The proxy's access logs (Berlina's Caddy, or NPM): every site it serves, its traffic by status class, and per site
// the top paths, IPs, user agents and referrers, the requests themselves, and NPM's error log for it (Caddy has none).
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api';
import { TimeChart, type ChartSeries } from '../charts';
import { usePoll } from '../components';
import { ago, bytes, dateTime, shortDateTime, time } from '../format';
import { Link, navigate } from '../nav';
import { RangePicker } from './Container';

export interface SiteSummary {
  site: string;
  hosts: string[];
  upstream: string | null;
  lastSeen: number | null;
  requests: number;
  s2: number;
  s3: number;
  s4: number;
  s5: number;
  bytes: number;
}
interface Series {
  from: number;
  to: number;
  step: number;
  t: number[];
  s2: number[];
  s3: number[];
  s4: number[];
  s5: number[];
  bytes: number[];
}
interface Top {
  value: string;
  count: number;
  errors: number;
}
interface Req {
  t: number;
  site: string;
  host: string;
  method: string;
  path: string;
  status: number;
  bytes: number;
  ip: string;
  ua: string;
  referer: string;
  upstream: string | null;
  upstreamStatus: string | null;
}

const count = (v: number) => (v >= 10_000 ? `${Math.round(v / 1000)}K` : String(Math.round(v)));
const share = (n: number, of: number) => (of ? `${((n / of) * 100).toFixed(n / of < 0.1 ? 1 : 0)}%` : '—');
export const siteName = (s: { site: string; hosts: string[] }) => s.hosts[0] ?? (s.site === 'default-host' ? 'Default site (unknown domains)' : s.site);

/** Requests over time, stacked by status class. */
function statusSeries(s: Series): ChartSeries[] {
  return [
    { label: '2xx ok', values: s.s2, slot: 1, kind: 'stack' },
    { label: '3xx redirect', values: s.s3, slot: 3, kind: 'stack' },
    { label: '4xx refused', values: s.s4, slot: 4, kind: 'stack' },
    { label: '5xx failed', values: s.s5, slot: 7, kind: 'stack' },
  ];
}
const stepLabel = (step: number) => (step < 3600 ? `per ${step / 60} min` : `per ${step / 3600} h`);

/** A thin bar split by status class (proportions only; the numbers are in the next columns). */
function StatusBar({ s }: { s: Pick<SiteSummary, 's2' | 's3' | 's4' | 's5' | 'requests'> }) {
  if (!s.requests) return null;
  const parts: Array<[number, string, string]> = [
    [s.s2, 'var(--series-1)', '2xx'],
    [s.s3, 'var(--series-3)', '3xx'],
    [s.s4, 'var(--series-4)', '4xx'],
    [s.s5, 'var(--series-7)', '5xx'],
  ];
  return (
    <div className="status-bar" role="img" aria-label={parts.map(([n, , l]) => `${l} ${share(n, s.requests)}`).join(', ')}>
      {parts.map(([n, c, l]) => n > 0 && <span key={l} style={{ flexGrow: n, background: c }} title={`${l}: ${n} (${share(n, s.requests)})`} />)}
    </div>
  );
}

export function Sites() {
  const [range, setRange] = useState(86400);
  const [sites, setSites] = useState<SiteSummary[] | null>(null);
  const [series, setSeries] = useState<Series | null>(null);
  const [indexer, setIndexer] = useState<{ at: number; error: string | null } | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<{ key: 'requests' | 's4' | 's5' | 'bytes' | 'name'; desc: boolean }>({ key: 'requests', desc: true });

  const load = useCallback(() => {
    Promise.all([api<{ sites: SiteSummary[]; indexer: { at: number; error: string | null } }>(`/api/access/sites?range=${range}`), api<Series>(`/api/access/series?range=${range}`)])
      .then(([a, b]) => {
        setSites(a.sites);
        setIndexer(a.indexer);
        setSeries(b);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, [range]);
  usePoll(load, 30_000);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const list = (sites ?? []).filter((s) => !f || s.site.includes(f) || s.hosts.some((h) => h.includes(f)) || (s.upstream ?? '').includes(f));
    return list.sort((a, b) => {
      const r = sort.key === 'name' ? siteName(a).localeCompare(siteName(b)) : a[sort.key] - b[sort.key];
      return sort.desc ? -r : r;
    });
  }, [sites, filter, sort]);

  const total = (sites ?? []).reduce((acc, s) => ({ requests: acc.requests + s.requests, s4: acc.s4 + s.s4, s5: acc.s5 + s.s5, bytes: acc.bytes + s.bytes }), { requests: 0, s4: 0, s5: 0, bytes: 0 });
  const Th = ({ k, children, num = true }: { k: typeof sort.key; children: string; num?: boolean }) => (
    <th className={num ? 'num' : undefined} aria-sort={sort.key === k ? (sort.desc ? 'descending' : 'ascending') : undefined}>
      <button className="sort" onClick={() => setSort((s) => ({ key: k, desc: s.key === k ? !s.desc : k !== 'name' }))}>
        {children}
        {sort.key === k ? (sort.desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );

  return (
    <>
      <div className="title-row">
        <h1>Sites</h1>
      </div>
      <p className="muted lead">
        Every request the proxy answered, from its access logs. Lines are kept 14 days, counts 90 days.
        {indexer?.at ? ` Read ${ago(indexer.at)}.` : ''}
      </p>
      {indexer?.error && <p className="error">Reading the proxy’s logs failed: {indexer.error}</p>}
      <div className="toolbar">
        <RangePicker value={range} onChange={setRange} />
      </div>
      {error && <p className="error">{error}</p>}
      {!sites && !error && <p className="muted">Loading… (the first time, Berlina reads several weeks of logs; it takes a minute)</p>}
      {sites && series && (
        <>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-value">{total.requests.toLocaleString()}</span>
              <span className="stat-label">requests</span>
            </div>
            <div className="stat">
              <span className="stat-value">{share(total.s4, total.requests)}</span>
              <span className="stat-label">4xx refused ({total.s4.toLocaleString()}): bots, missing pages, logins</span>
            </div>
            <div className={total.s5 / Math.max(total.requests, 1) > 0.01 ? 'stat bad' : 'stat'}>
              <span className="stat-value">{share(total.s5, total.requests)}</span>
              <span className="stat-label">5xx failed ({total.s5.toLocaleString()})</span>
            </div>
            <div className="stat">
              <span className="stat-value">{bytes(total.bytes)}</span>
              <span className="stat-label">sent</span>
            </div>
          </div>
          <TimeChart title="Requests" subtitle={`all sites, ${stepLabel(series.step)}`} t={series.t} from={series.from} to={series.to} format={count} height={200} series={statusSeries(series)} />
          <div className="toolbar" style={{ marginTop: 16 }}>
            <input className="search" placeholder="Filter by domain or destination" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter sites" />
            <span className="muted small">{sites.length} sites</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <Th k="name" num={false}>
                    Site
                  </Th>
                  <Th k="requests">Requests</Th>
                  <th>Status</th>
                  <Th k="s4">4xx</Th>
                  <Th k="s5">5xx</Th>
                  <Th k="bytes">Sent</Th>
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => (
                  <tr key={s.site} className={s.requests ? undefined : 'dim'}>
                    <td>
                      <Link to={`/sites/${s.site}`}>{siteName(s)}</Link>
                      <div className="muted small">
                        {s.hosts.length > 1 && `+${s.hosts.length - 1} more · `}
                        {s.upstream ? `→ ${s.upstream}` : s.site.startsWith('redirection') ? 'redirect' : s.site}
                        {s.lastSeen && ` · last ${ago(s.lastSeen * 1000)}`}
                      </div>
                    </td>
                    <td className="num">{s.requests.toLocaleString()}</td>
                    <td className="status-cell">
                      <StatusBar s={s} />
                    </td>
                    <td className="num">{s.s4 ? `${s.s4.toLocaleString()} · ${share(s.s4, s.requests)}` : '—'}</td>
                    <td className={s.s5 ? 'num error' : 'num'}>{s.s5 ? `${s.s5.toLocaleString()} · ${share(s.s5, s.requests)}` : '—'}</td>
                    <td className="num">{bytes(s.bytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------- one site

export function SitePage({ site }: { site: string }) {
  const [info, setInfo] = useState<SiteSummary | null>(null);
  usePoll(() => {
    api<{ sites: SiteSummary[] }>(`/api/access/sites?range=86400`)
      .then((r) => setInfo(r.sites.find((s) => s.site === site) ?? null))
      .catch(() => {});
  }, 60_000);
  return (
    <>
      <Link to="/sites" className="back">
        ← Sites
      </Link>
      <div className="page-head">
        <h1>{info ? siteName(info) : site}</h1>
      </div>
      {info && (
        <p className="muted small">
          {info.hosts.join(', ')}
          {info.upstream && (
            <>
              {' '}
              · sent to <span className="mono">{info.upstream}</span>
            </>
          )}{' '}
          · proxy <span className="mono">{site}</span>
        </p>
      )}
      <SiteDetail site={site} />
    </>
  );
}

type Tab = 'overview' | 'requests' | 'errors';

/** Everything about one site; also the container page's Access tab. */
export function SiteDetail({ site }: { site: string }) {
  const [tab, setTab] = useState<Tab>('overview');
  const [range, setRange] = useState(86400);
  const [status, setStatus] = useState('');
  const [ip, setIp] = useState('');
  const [path, setPath] = useState('');
  const [method, setMethod] = useState('');

  const q = useMemo(() => {
    const p = new URLSearchParams({ site, range: String(range) });
    if (status) p.set('status', status);
    if (ip) p.set('ip', ip);
    if (path) p.set('path', path);
    if (method) p.set('method', method);
    return p.toString();
  }, [site, range, status, ip, path, method]);
  const filtered = Boolean(status || ip || path || method);

  return (
    <>
      <div className="tabs" role="tablist">
        {(
          [
            ['overview', 'Overview'],
            ['requests', 'Requests'],
            ['errors', 'Proxy error log'],
          ] as const
        ).map(([t, label]) => (
          <button key={t} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
            {label}
          </button>
        ))}
      </div>
      {tab !== 'errors' && (
        <>
          <div className="toolbar">
            <RangePicker value={range} onChange={setRange} />
          </div>
          <div className="toolbar">
            <select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">Any status</option>
              <option value="2xx">2xx ok</option>
              <option value="3xx">3xx redirect</option>
              <option value="4xx">4xx refused</option>
              <option value="5xx">5xx failed</option>
              {status && !/xx$/.test(status) && <option value={status}>{status}</option>}
            </select>
            <select aria-label="Method" value={method} onChange={(e) => setMethod(e.target.value)}>
              <option value="">Any method</option>
              {['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
            <input className="search" placeholder="Path contains" value={path} onChange={(e) => setPath(e.target.value)} aria-label="Path contains" />
            <input className="search narrow" placeholder="IP" value={ip} onChange={(e) => setIp(e.target.value.trim())} aria-label="IP address" />
            {filtered && (
              <button
                className="ghost"
                onClick={() => {
                  setStatus('');
                  setIp('');
                  setPath('');
                  setMethod('');
                }}
              >
                Clear filters
              </button>
            )}
          </div>
        </>
      )}
      {tab === 'overview' && (
        <SiteOverview
          site={site}
          q={q}
          range={range}
          onPick={(by, value) => {
            if (by === 'ip') setIp(value);
            else if (by === 'path') setPath(value);
            else if (by === 'status') setStatus(value);
            setTab('requests');
          }}
        />
      )}
      {tab === 'requests' && <Requests q={q} onIp={setIp} />}
      {tab === 'errors' && <ErrorLog site={site} />}
    </>
  );
}

function SiteOverview({ site, q, range, onPick }: { site: string; q: string; range: number; onPick: (by: 'ip' | 'path' | 'status', value: string) => void }) {
  const [series, setSeries] = useState<Series | null>(null);
  const [top, setTop] = useState<Record<string, Top[]> | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    Promise.all([api<Series>(`/api/access/series?site=${site}&range=${range}`), api<{ top: Record<string, Top[]> }>(`/api/access/top?${q}&by=path,ip,status,ua,referer,host`)])
      .then(([s, t]) => {
        setSeries(s);
        setTop(t.top);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, [site, range, q]);
  usePoll(load, 30_000);
  if (error) return <p className="error">{error}</p>;
  if (!series || !top) return <p className="muted">Loading…</p>;
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
  const total = sum(series.s2) + sum(series.s3) + sum(series.s4) + sum(series.s5);
  return (
    <>
      <div className="chart-grid">
        <TimeChart
          title="Requests"
          subtitle={`${stepLabel(series.step)} · ${total.toLocaleString()} in all`}
          t={series.t}
          from={series.from}
          to={series.to}
          format={count}
          series={statusSeries(series)}
          summary={
            <>
              <span>
                4xx <strong>{share(sum(series.s4), total)}</strong>
              </span>
              <span>
                5xx <strong>{share(sum(series.s5), total)}</strong>
              </span>
            </>
          }
        />
        <TimeChart
          title="Data sent"
          subtitle={stepLabel(series.step)}
          t={series.t}
          from={series.from}
          to={series.to}
          format={bytes}
          series={[{ label: 'sent', values: series.bytes }]}
          summary={
            <span>
              total <strong>{bytes(sum(series.bytes))}</strong>
            </span>
          }
        />
      </div>
      <p className="muted small">The charts show all requests; the tables below follow the filters. Click a value to see its requests.</p>
      <div className="card-grid top-grid">
        <TopCard title="Paths" rows={top.path ?? []} onPick={(v) => onPick('path', v)} mono />
        <TopCard title="Client IPs" rows={top.ip ?? []} onPick={(v) => onPick('ip', v)} mono />
        <TopCard title="Status codes" rows={top.status ?? []} onPick={(v) => onPick('status', v)} />
        {(top.host?.length ?? 0) > 1 && <TopCard title="Domains" rows={top.host ?? []} />}
        <TopCard title="User agents" rows={top.ua ?? []} small />
        <TopCard title="Referrers" rows={(top.referer ?? []).filter((r) => r.value !== '-')} small />
      </div>
    </>
  );
}

function TopCard({ title, rows, onPick, mono, small }: { title: string; rows: Top[]; onPick?: (v: string) => void; mono?: boolean; small?: boolean }) {
  const max = Math.max(1, ...rows.map((r) => r.count));
  return (
    <section className="card top-card">
      <h3>{title}</h3>
      {!rows.length && <p className="muted small">None.</p>}
      <ul>
        {rows.map((r) => (
          <li key={r.value}>
            <span className="top-bar" style={{ width: `${(r.count / max) * 100}%` }} />
            <span className={`top-value${mono ? ' mono' : ''}${small ? ' small' : ''}`} title={r.value}>
              {onPick ? (
                <button className="link" onClick={() => onPick(r.value)}>
                  {r.value || '(empty)'}
                </button>
              ) : (
                r.value || '(empty)'
              )}
            </span>
            <span className="top-count">
              {r.count.toLocaleString()}
              {r.errors > 0 && r.errors !== r.count && <span className="muted"> · {r.errors} err</span>}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function statusClass(s: number) {
  return s >= 500 ? 'badge s5' : s >= 400 ? 'badge s4' : s >= 300 ? 'badge s3' : 'badge s2';
}

function Requests({ q, onIp }: { q: string; onIp: (ip: string) => void }) {
  const [data, setData] = useState<{ requests: Req[]; total: number; to: number; from: number } | null>(null);
  const [error, setError] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const load = useCallback(() => {
    api<{ requests: Req[]; total: number; from: number; to: number }>(`/api/access/requests?${q}&limit=500`)
      .then((r) => {
        setData(r);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, [q]);
  usePoll(load, 15_000);
  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const long = data.to - data.from > 86400;
  return (
    <>
      <p className="muted small">
        {data.total > data.requests.length ? `The newest ${data.requests.length} of ${data.total.toLocaleString()}` : `${data.total.toLocaleString()} requests`} · newest first ·
        refreshed every 15 s · click a row for details
      </p>
      <div className="table-wrap">
        <table className="requests">
          <thead>
            <tr>
              <th>When</th>
              <th>Status</th>
              <th>Request</th>
              <th>Client</th>
              <th className="num">Size</th>
            </tr>
          </thead>
          <tbody>
            {data.requests.map((r, i) => (
              <RequestRow key={i} r={r} long={long} open={open === i} onToggle={() => setOpen(open === i ? null : i)} onIp={onIp} />
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function RequestRow({ r, long, open, onToggle, onIp }: { r: Req; long: boolean; open: boolean; onToggle: () => void; onIp: (ip: string) => void }) {
  const d = new Date(r.t * 1000);
  const cell = (children: ReactNode, className?: string) => (
    <td className={className} onClick={onToggle}>
      {children}
    </td>
  );
  return (
    <>
      <tr className="clickable" aria-expanded={open}>
        {cell((long ? shortDateTime : time).format(d), 'small nowrap')}
        {cell(<span className={statusClass(r.status)}>{r.status}</span>)}
        {cell(
          <>
            <span className="muted">{r.method}</span> <span className="mono">{r.path.length > 90 ? `${r.path.slice(0, 87)}…` : r.path}</span>
          </>,
          'small request-cell',
        )}
        <td className="small mono nowrap">
          <button className="link" onClick={() => onIp(r.ip)} title="Only this IP">
            {r.ip}
          </button>
        </td>
        {cell(bytes(r.bytes), 'num small')}
      </tr>
      {open && (
        <tr className="subrow">
          <td colSpan={5}>
            <dl className="facts small">
              <dt>When</dt>
              <dd>{dateTime.format(d)}</dd>
              <dt>URL</dt>
              <dd className="mono request-full">
                {r.host}
                {r.path}
              </dd>
              <dt>User agent</dt>
              <dd className="mono request-full">{r.ua || '—'}</dd>
              <dt>Referrer</dt>
              <dd className="mono request-full">{r.referer && r.referer !== '-' ? r.referer : '—'}</dd>
              {r.upstream && (
                <>
                  <dt>Sent to</dt>
                  <dd className="mono">
                    {r.upstream}
                    {r.upstreamStatus && <span className="muted"> · answered {r.upstreamStatus}</span>}
                  </dd>
                </>
              )}
            </dl>
          </td>
        </tr>
      )}
    </>
  );
}

function ErrorLog({ site }: { site: string }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api<{ lines: string[] }>(`/api/access/errors?site=${site}&lines=1000`)
      .then((r) => setLines(r.lines))
      .catch((e: Error) => setError(e.message));
  }, [site]);
  usePoll(load, 30_000);
  const f = filter.trim().toLowerCase();
  const shown = (lines ?? []).filter((l) => !f || l.toLowerCase().includes(f));
  return (
    <>
      <p className="muted small">
        nginx’s own messages for this site: the app not answering, timeouts, rules that refuse a request. The last 1000 lines of the current week.
      </p>
      <div className="toolbar">
        <input className="search" placeholder="Filter lines" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter lines" />
        <span className="muted small">{shown.length} lines</span>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="logs">
        {shown.map((l, i) => (
          <div key={i} className={/\[(error|crit|alert|emerg)\]/.test(l) ? 'log lv-error' : /\[warn\]/.test(l) ? 'log lv-warn' : 'log'}>
            {l}
          </div>
        ))}
        {lines && !shown.length && <span className="muted">{f ? 'No lines match.' : 'The error log is empty this week.'}</span>}
      </div>
    </>
  );
}

/** The container page's Access tab: the proxy's sites that send traffic straight to this container. */
export function ContainerAccess({ name }: { name: string }) {
  const [sites, setSites] = useState<SiteSummary[] | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  usePoll(() => {
    api<{ sites: SiteSummary[] }>('/api/access/sites?range=604800')
      .then((r) => setSites(r.sites.filter((s) => s.upstream === name)))
      .catch(() => setSites([]));
  }, 60_000);
  if (!sites) return <p className="muted">Loading…</p>;
  if (!sites.length)
    return (
      <p className="muted">
        No proxy site sends its traffic straight to this container. Sites that go through host.docker.internal (a published port) are on the{' '}
        <Link to="/sites">Sites</Link> page.
      </p>
    );
  const current = pick ?? sites[0]!.site;
  return (
    <>
      {sites.length > 1 && (
        <div className="segmented" role="group" aria-label="Site">
          {sites.map((s) => (
            <button key={s.site} className={s.site === current ? 'on' : undefined} onClick={() => setPick(s.site)}>
              {siteName(s)}
            </button>
          ))}
        </div>
      )}
      <p className="muted small">
        {sites.find((s) => s.site === current)?.hosts.join(', ')} · <button className="link" onClick={() => navigate(`/sites/${current}`)}>open in Sites</button>
      </p>
      <SiteDetail key={current} site={current} />
    </>
  );
}
