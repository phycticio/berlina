// The whole server: the Colima VM's CPU, memory and load over time, who uses them (stacked by container), and the
// top consumers over the range, per container and per compose project.
import { useCallback, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { TimeChart, withGaps, type ChartSeries, type Slot } from '../charts';
import { usePoll } from '../components';
import { bytes, percent, rate } from '../format';
import { Link } from '../nav';
import { RangePicker } from './Container';
import type { Container } from './Containers';

interface VmSeries {
  t: number[];
  cpu: Array<number | null>;
  cpuMax: Array<number | null>;
  mem: Array<number | null>;
  memMax: Array<number | null>;
  memLimit: Array<number | null>;
  load1: Array<number | null>;
}
interface Stack {
  name: string;
  values: number[];
  members?: number;
}
interface Usage {
  name: string;
  cpuAvg: number | null;
  cpuMax: number | null;
  memAvg: number | null;
  memMax: number | null;
  memLimit: number | null;
  netRx: number | null;
  netTx: number | null;
  blkRead: number | null;
  blkWrite: number | null;
  pidsMax: number | null;
}
interface Answer {
  from: number;
  to: number;
  res: number;
  vm: VmSeries;
  vmCpus: number;
  stacks: { t: number[]; cpu: Stack[]; mem: Stack[] };
  usage: Usage[];
  events: Record<string, { starts: number; crashes: number; ooms: number }>;
}

type SortKey = 'name' | 'cpuAvg' | 'cpuMax' | 'memAvg' | 'memMax' | 'net' | 'disk' | 'events';

const pct = (v: number) => (v < 10 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`);
const loadFmt = (v: number) => v.toFixed(2);
const avg = (xs: Array<number | null>) => {
  const n = xs.filter((x): x is number => x != null);
  return n.length ? n.reduce((a, b) => a + b, 0) / n.length : null;
};
const peak = (xs: Array<number | null>) => {
  const n = xs.filter((x): x is number => x != null);
  return n.length ? Math.max(...n) : null;
};

export function Resources() {
  const [range, setRange] = useState(6 * 3600);
  const [data, setData] = useState<Answer | null>(null);
  const [containers, setContainers] = useState<Container[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'cpuAvg', desc: true });
  // A container keeps its colour while the page is open, even when the range changes who is in the top 7.
  const slots = useRef(new Map<string, Slot>());

  const load = useCallback(() => {
    setLoading(true);
    Promise.all([api<Answer>(`/api/docker/resources?range=${range}`), api<{ containers: Container[] }>('/api/docker/containers')])
      .then(([r, c]) => {
        setData(r);
        setContainers(c.containers);
        setError('');
      })
      .catch((e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [range]);
  usePoll(load, range <= 6 * 3600 ? 10_000 : 60_000);

  const slotFor = (name: string): Slot => {
    if (name === 'Other') return 'other';
    const have = slots.current.get(name);
    if (have) return have;
    const used = new Set(slots.current.values());
    const free = ([1, 2, 3, 4, 5, 6, 7, 8] as const).find((s) => !used.has(s));
    const slot = free ?? 1;
    slots.current.set(name, slot);
    return slot;
  };

  const project = useMemo(() => new Map(containers.map((c) => [c.name, c.project ?? 'Standalone'])), [containers]);

  const vm = useMemo(() => {
    if (!data) return null;
    const keys = ['cpu', 'cpuMax', 'mem', 'memMax', 'memLimit', 'load1'] as const;
    const g = withGaps(data.vm.t, keys.map((k) => data.vm[k]), data.res);
    const out = { t: g.t } as VmSeries;
    keys.forEach((k, i) => (out[k] = g.columns[i]!));
    return out;
  }, [data]);

  const stackSeries = (which: 'cpu' | 'mem'): { t: number[]; series: ChartSeries[] } => {
    if (!data) return { t: [], series: [] };
    // Free the colours of containers that left the top 7, so newcomers can take them.
    const names = new Set([...data.stacks.cpu, ...data.stacks.mem].map((s) => s.name));
    for (const n of [...slots.current.keys()]) if (!names.has(n)) slots.current.delete(n);
    const stack = data.stacks[which];
    const g = withGaps(data.stacks.t, stack.map((s) => s.values), data.res);
    return {
      t: g.t,
      series: stack.map((s, i) => ({
        label: s.name === 'Other' ? `Other (${s.members})` : s.name,
        values: g.columns[i]!,
        slot: slotFor(s.name),
        kind: 'stack' as const,
      })),
    };
  };

  const rows = useMemo(() => {
    if (!data) return [];
    const val = (u: Usage): number | string => {
      switch (sort.key) {
        case 'name':
          return u.name;
        case 'net':
          return (u.netRx ?? 0) + (u.netTx ?? 0);
        case 'disk':
          return (u.blkRead ?? 0) + (u.blkWrite ?? 0);
        case 'events':
          return (data.events[u.name]?.crashes ?? 0) * 1000 + (data.events[u.name]?.ooms ?? 0) * 1000 + (data.events[u.name]?.starts ?? 0);
        default:
          return u[sort.key] ?? -1;
      }
    };
    return [...data.usage].sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      const r = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number);
      return sort.desc ? -r : r;
    });
  }, [data, sort]);

  const projects = useMemo(() => {
    const m = new Map<string, { containers: number; cpu: number; mem: number }>();
    for (const u of data?.usage ?? []) {
      const p = project.get(u.name) ?? 'Removed containers';
      const e = m.get(p) ?? { containers: 0, cpu: 0, mem: 0 };
      e.containers++;
      e.cpu += u.cpuAvg ?? 0;
      e.mem += u.memAvg ?? 0;
      m.set(p, e);
    }
    return [...m.entries()].sort((a, b) => b[1].cpu - a[1].cpu);
  }, [data, project]);

  const sortBy = (key: SortKey) => setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== 'name' }));
  const Th = ({ k, children, num = true }: { k: SortKey; children: string; num?: boolean }) => (
    <th className={num ? 'num' : undefined} aria-sort={sort.key === k ? (sort.desc ? 'descending' : 'ascending') : undefined}>
      <button className="sort" onClick={() => sortBy(k)}>
        {children}
        {sort.key === k ? (sort.desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );

  const cpus = data?.vmCpus || 0;
  const total = vm ? (peak(vm.memLimit) ?? 0) : 0;
  const cpuNow = vm ? [...vm.cpu].reverse().find((v) => v != null) ?? null : null;
  const memNow = vm ? [...vm.mem].reverse().find((v) => v != null) ?? null : null;
  const loadNow = vm ? [...vm.load1].reverse().find((v) => v != null) ?? null : null;
  const cpuStack = stackSeries('cpu');
  const memStack = stackSeries('mem');
  const crashes = Object.values(data?.events ?? {}).reduce((s, e) => s + e.crashes + e.ooms, 0);
  const rolled = (data?.res ?? 10) > 10;

  return (
    <>
      <div className="title-row">
        <h1>Resources</h1>
      </div>
      <p className="muted lead">The machine that runs every container (on a Mac, the Colima VM): how busy it is, and who uses it.</p>
      <div className="toolbar">
        <RangePicker value={range} onChange={setRange} />
        <span className="muted small">{data ? (data.res === 10 ? 'every 10 s' : data.res === 60 ? '1-minute averages' : '15-minute averages') : ''}</span>
      </div>
      {error && <p className="error">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && vm && (
        <>
          <div className="stat-row">
            <div className="stat">
              <span className="stat-value">{cpuNow != null && cpus ? `${Math.round(cpuNow / cpus)}%` : '—'}</span>
              <span className="stat-label">
                VM CPU now · average {avg(vm.cpu) != null && cpus ? `${Math.round(avg(vm.cpu)! / cpus)}%` : '—'} of {cpus} CPUs
              </span>
            </div>
            <div className={memNow != null && total && memNow / total > 0.9 ? 'stat bad' : 'stat'}>
              <span className="stat-value">{bytes(memNow)}</span>
              <span className="stat-label">VM memory used of {bytes(total)}</span>
            </div>
            <div className={loadNow != null && cpus && loadNow > cpus ? 'stat bad' : 'stat'}>
              <span className="stat-value">{loadNow != null ? loadNow.toFixed(2) : '—'}</span>
              <span className="stat-label">load (1 min) · above {cpus} means work is waiting</span>
            </div>
            <div className={crashes ? 'stat bad' : 'stat'}>
              <span className="stat-value">{crashes}</span>
              <span className="stat-label">crashes and OOM kills in this range</span>
            </div>
          </div>

          <div className="chart-grid">
            <TimeChart
              title="VM CPU"
              subtitle={`% of one CPU · ${cpus * 100}% is all ${cpus}`}
              t={vm.t}
              from={data.from}
              to={data.to}
              format={pct}
              loading={loading}
              series={[
                { label: 'CPU', values: vm.cpu },
                ...(rolled ? [{ label: 'peak', values: vm.cpuMax, kind: 'peak' as const }] : []),
                { label: `all ${cpus} CPUs`, values: vm.t.map(() => cpus * 100), kind: 'limit' as const },
              ]}
            />
            <TimeChart
              title="VM memory"
              subtitle={`used, without the disk cache · ${bytes(total)} in all`}
              t={vm.t}
              from={data.from}
              to={data.to}
              format={bytes}
              loading={loading}
              series={[
                { label: 'used', values: vm.mem },
                ...(rolled ? [{ label: 'peak', values: vm.memMax, kind: 'peak' as const }] : []),
                { label: 'total', values: vm.memLimit, kind: 'limit' as const },
              ]}
            />
            <TimeChart
              title="Load"
              subtitle="processes running or waiting, 1-minute average"
              t={vm.t}
              from={data.from}
              to={data.to}
              format={loadFmt}
              loading={loading}
              series={[
                { label: 'load', values: vm.load1 },
                { label: `${cpus} CPUs`, values: vm.t.map(() => cpus), kind: 'limit' as const },
              ]}
            />
          </div>
          <div className="chart-stack">
            <TimeChart
              title="CPU by container"
              subtitle="the 7 busiest over the range, the rest added up"
              t={cpuStack.t}
              from={data.from}
              to={data.to}
              format={pct}
              loading={loading}
              height={240}
              series={cpuStack.series}
            />
            <TimeChart
              title="Memory by container"
              subtitle="the 7 biggest over the range, the rest added up"
              t={memStack.t}
              from={data.from}
              to={data.to}
              format={bytes}
              loading={loading}
              height={240}
              series={memStack.series}
            />
          </div>

          <h2 className="section-title">Containers over this range</h2>
          <div className="table-wrap">
            <table className="containers">
              <thead>
                <tr>
                  <Th k="name" num={false}>
                    Container
                  </Th>
                  <Th k="cpuAvg">CPU avg</Th>
                  <Th k="cpuMax">CPU peak</Th>
                  <Th k="memAvg">Memory avg</Th>
                  <Th k="memMax">Memory peak</Th>
                  <Th k="net">Network avg</Th>
                  <Th k="disk">Disk avg</Th>
                  <Th k="events">Starts</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((u) => {
                  const e = data.events[u.name];
                  const limited = u.memLimit != null && total && u.memLimit < total * 0.98;
                  return (
                    <tr key={u.name}>
                      <td>
                        <Link to={`/containers/${encodeURIComponent(u.name)}`}>{u.name}</Link>
                        <div className="muted small">{project.get(u.name) ?? 'removed'}</div>
                      </td>
                      <td className="num">{percent(u.cpuAvg)}</td>
                      <td className="num">{percent(u.cpuMax)}</td>
                      <td className="num">{bytes(u.memAvg)}</td>
                      <td className="num">
                        {bytes(u.memMax)}
                        <div className={limited && u.memMax != null && u.memMax / u.memLimit! > 0.9 ? 'small error' : 'muted small'}>
                          {limited ? `limit ${bytes(u.memLimit)}` : 'no limit'}
                        </div>
                      </td>
                      <td className="num small nowrap">
                        ↓ {rate(u.netRx)}
                        <div>↑ {rate(u.netTx)}</div>
                      </td>
                      <td className="num small nowrap">
                        R {rate(u.blkRead)}
                        <div>W {rate(u.blkWrite)}</div>
                      </td>
                      <td className="num small nowrap">
                        {e?.starts ?? 0}
                        {e && e.crashes + e.ooms > 0 && (
                          <div className="error">
                            {e.crashes ? `${e.crashes} crash${e.crashes === 1 ? '' : 'es'}` : ''}
                            {e.crashes && e.ooms ? ' · ' : ''}
                            {e.ooms ? `${e.ooms} OOM` : ''}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <h2 className="section-title">By compose project</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Project</th>
                  <th className="num">Containers</th>
                  <th className="num">CPU avg</th>
                  <th className="num">Memory avg</th>
                </tr>
              </thead>
              <tbody>
                {projects.map(([p, e]) => (
                  <tr key={p}>
                    <td>{p}</td>
                    <td className="num">{e.containers}</td>
                    <td className="num">{percent(e.cpu)}</td>
                    <td className="num">{bytes(e.mem)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">CPU is in % of one CPU: 100% is one full CPU, {cpus * 100}% is the whole VM.</p>
        </>
      )}
    </>
  );
}
