// Docker networks: subnets, internal or not, which containers are on each with their IPs, and how full Docker's
// automatic address pools are (a new network without a fixed subnet fails once they're full).
import { useCallback, useMemo, useState } from 'react';
import { api } from '../api';
import { usePoll } from '../components';
import { Link } from '../nav';

interface Network {
  id: string;
  name: string;
  driver: string;
  scope: string;
  internal: boolean;
  created: string;
  subnets: Array<{ subnet: string; gateway: string | null }>;
  project: string | null;
  containers: Array<{ name: string; ip: string }>;
}
interface Pools {
  slots: Array<{ slot: string; usedBy: string[]; blockedBy: string[] }>;
  total: number;
  used: number;
  free: number;
  outside: Array<{ name: string; subnets: string[] }>;
}

export function Networks() {
  const [data, setData] = useState<{ networks: Network[]; pools: Pools; vmNetworks: string[] } | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  const load = useCallback((fresh = false) => {
    api<{ networks: Network[]; pools: Pools; vmNetworks: string[] }>(`/api/docker/networks${fresh ? '?fresh=1' : ''}`)
      .then((r) => {
        setData(r);
        setError('');
      })
      .catch((e: Error) => setError(e.message));
  }, []);
  usePoll(load, 30_000);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (data?.networks ?? []).filter(
      (n) => !f || n.name.toLowerCase().includes(f) || n.subnets.some((s) => s.subnet.includes(f)) || n.containers.some((c) => c.name.toLowerCase().includes(f) || c.ip.startsWith(f)),
    );
  }, [data, filter]);
  const toggle = (id: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const p = data?.pools;
  return (
    <>
      <div className="title-row">
        <h1>Networks</h1>
        <button className="ghost" onClick={() => load(true)}>
          Refresh
        </button>
      </div>
      <p className="muted lead">Docker networks on home.local: who can talk to whom, and on which addresses.</p>
      {error && <p className="error">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && p && (
        <>
          <section className={p.free === 0 ? 'alerts bad' : p.free <= 3 ? 'alerts warn' : 'alerts'}>
            <p>
              <strong>
                Automatic address pools: {p.used} of {p.total} pieces taken, {p.free} free.
              </strong>{' '}
              {p.free === 0
                ? 'A new network without a fixed subnet will fail ("all predefined address pools have been fully subnetted"). Give it a subnet under 10.253.x.0, or widen default-address-pools in Colima.'
                : 'Networks created without a subnet take the next free piece.'}
            </p>
            <div className="pool-grid" aria-label="Address pool pieces">
              {p.slots.map((s) => (
                <span
                  key={s.slot}
                  className={s.usedBy.length ? 'pool used' : s.blockedBy.length ? 'pool blocked' : 'pool free'}
                  title={`${s.slot}: ${s.usedBy.length ? s.usedBy.join(', ') : s.blockedBy.length ? `overlaps the VM's own network ${s.blockedBy.join(', ')}` : 'free'}`}
                >
                  {s.slot.replace(/\.0\.0\/16$/, '').replace(/\.0\/20$/, '')}
                </span>
              ))}
            </div>
            <p className="muted small">
              <span className="pool-key used" /> taken · <span className="pool-key blocked" /> can’t be used (overlaps the VM’s own {data.vmNetworks.join(', ') || 'network'}) ·{' '}
              <span className="pool-key free" /> free. Fixed subnets outside the pools: {p.outside.map((o) => `${o.name} (${o.subnets.join(', ')})`).join(', ') || 'none'}.
            </p>
          </section>

          <div className="toolbar">
            <input className="search" placeholder="Filter by network, subnet, container or IP" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter networks" />
            <span className="muted small">{data.networks.length} networks</span>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Network</th>
                  <th>Subnet</th>
                  <th>Kind</th>
                  <th className="num">Containers</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((n) => (
                  <NetworkRow key={n.id} n={n} open={open.has(n.id) || Boolean(filter.trim())} onToggle={() => toggle(n.id)} />
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted small">
            “Internal” networks have no way out to the internet: only the containers on them can talk to each other. Containers on the same network reach each
            other by name.
          </p>
        </>
      )}
    </>
  );
}

function NetworkRow({ n, open, onToggle }: { n: Network; open: boolean; onToggle: () => void }) {
  return (
    <>
      <tr>
        <td>
          <button className="link" onClick={onToggle} aria-expanded={open}>
            {open ? '▾' : '▸'} {n.name}
          </button>
          {n.project && <div className="muted small">project {n.project}</div>}
        </td>
        <td className="mono small">
          {n.subnets.map((s) => (
            <div key={s.subnet}>
              {s.subnet}
              {s.gateway && <span className="muted"> · gw {s.gateway}</span>}
            </div>
          ))}
          {!n.subnets.length && <span className="muted">—</span>}
        </td>
        <td className="small">
          {n.driver}
          {n.internal && (
            <>
              {' '}
              <span className="badge ok">internal</span>
            </>
          )}
        </td>
        <td className="num">{n.containers.length}</td>
      </tr>
      {open && n.containers.length > 0 && (
        <tr className="subrow">
          <td colSpan={4}>
            <div className="chips">
              {n.containers.map((c) => (
                <Link key={c.name} to={`/containers/${encodeURIComponent(c.name)}`} className="chip">
                  {c.name} <span className="muted">{c.ip}</span>
                </Link>
              ))}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
