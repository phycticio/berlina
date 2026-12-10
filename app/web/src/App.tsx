import { useEffect, useState, type ReactNode } from 'react';
import { go } from './nav';
import { api, logout, setCsrf, usedPasskey, type Me } from './api';
import { Account } from './pages/Account';
import { Activity } from './pages/Activity';
import { Requests } from './pages/Requests';
import { Bookmarks } from './pages/Bookmarks';
import { ContainerPage } from './pages/Container';
import { Containers } from './pages/Containers';
import { Files } from './pages/Files';
import { Images } from './pages/Images';
import { Networks } from './pages/Networks';
import { Resources } from './pages/Resources';
import { Volumes } from './pages/Volumes';
import { Server } from './pages/Server';
import { ShareLinkPage, ShareLinks } from './pages/ShareLinks';
import { Home } from './pages/Home';
import { SitePage, Sites } from './pages/Sites';
import { Users } from './pages/Users';
import { TransfersDrawer } from './TransfersDrawer';

interface Route {
  path: string;
  label: string;
  admin?: boolean;
  /** Pages of one section share a single entry in the top bar and a second row of tabs. */
  section?: string;
  render: (me: Me) => ReactNode;
}

const ROUTES: Route[] = [
  { path: '/', label: 'Apps', render: (me) => <Home me={me} /> },
  { path: '/bookmarks', label: 'Bookmarks', render: (me) => <Bookmarks me={me} /> },
  { path: '/files', label: 'Files', render: (me) => <Files me={me} /> },
  { path: '/shares', label: 'Share links', render: (me) => <ShareLinks isAdmin={me.isAdmin} /> },
  { path: '/server', label: 'Server', admin: true, render: () => <Server /> },
  { path: '/containers', label: 'Containers', admin: true, section: 'Docker', render: () => <Containers /> },
  { path: '/resources', label: 'Resources', admin: true, section: 'Docker', render: () => <Resources /> },
  { path: '/images', label: 'Images', admin: true, section: 'Docker', render: () => <Images /> },
  { path: '/networks', label: 'Networks', admin: true, section: 'Docker', render: () => <Networks /> },
  { path: '/volumes', label: 'Volumes', admin: true, section: 'Docker', render: () => <Volumes /> },
  { path: '/sites', label: 'Sites', admin: true, render: () => <Sites /> },
  { path: '/users', label: 'People', admin: true, render: (me) => <Users me={me} /> },
  { path: '/activity', label: 'Activity', admin: true, section: 'Activity', render: () => <Activity /> },
  { path: '/requests', label: 'Requests', admin: true, section: 'Activity', render: () => <Requests /> },
  { path: '/account', label: 'Account', render: (me) => <Account me={me} /> },
];

export { navigate } from './nav';

const PASSKEY_HINT_KEY = 'berlina.passkey-hint-dismissed';

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

/**
 * Short notes at the top of every page:
 * - after confirming who you are for a risky action (the login sends you back with ?confirmed=1);
 * - on phones, until a passkey is used once or the note is closed: Face ID or a fingerprint is faster.
 */
function Notices({ me }: { me: Me }) {
  const [confirmed, setConfirmed] = useState(() => new URLSearchParams(window.location.search).has('confirmed'));
  const [hint, setHint] = useState(
    () => !usedPasskey(me.amr) && !readFlag(PASSKEY_HINT_KEY) && window.matchMedia('(pointer: coarse)').matches && window.location.pathname !== '/account',
  );
  useEffect(() => {
    if (!confirmed) return;
    const url = new URL(window.location.href);
    url.searchParams.delete('confirmed');
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  }, [confirmed]);
  const closeHint = () => {
    setHint(false);
    try {
      localStorage.setItem(PASSKEY_HINT_KEY, '1');
    } catch {
      /* private mode: it shows again next time */
    }
  };
  if (!confirmed && !hint) return null;
  return (
    <div className="notices">
      {confirmed && (
        <div className="notice ok" role="status">
          <span>Thanks, that’s confirmed. Do it again now: you won’t be asked for the next 12 hours.</span>
          <button className="ghost icon" aria-label="Close" onClick={() => setConfirmed(false)}>
            ✕
          </button>
        </div>
      )}
      {hint && (
        <div className="notice" role="note">
          <span>Sign in with Face ID or your fingerprint next time.</span>
          <a className="button small" href="/account#passkey" onClick={(e) => go(e, '/account')}>
            Set it up
          </a>
          <button className="ghost icon" aria-label="Not now" onClick={closeHint}>
            ✕
          </button>
        </div>
      )}
    </div>
  );
}

function usePath(): string {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  return path;
}

export function App() {
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState('');
  const path = usePath();
  const [open, setOpen] = useState(false);

  // The drawer closes after navigating and on Escape.
  useEffect(() => setOpen(false), [path]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  useEffect(() => {
    api<Me>('/api/me')
      .then((m) => {
        setCsrf(m.csrf);
        setMe(m);
      })
      .catch((e: Error) => setError(e.message));
  }, []);

  if (error) return <div className="center muted">{error}</div>;
  if (!me) return <div className="center muted">Loading…</div>;

  const routes = ROUTES.filter((r) => !r.admin || me.isAdmin);
  // Sub-pages: /containers/<name> belongs to Containers.
  const sub = me.isAdmin ? /^\/containers\/([^/]+)$/.exec(path) : null;
  const siteSub = me.isAdmin ? /^\/sites\/([a-z0-9-]+)$/.exec(path) : null;
  const shareSub = /^\/shares\/([A-Za-z0-9_-]+)$/.exec(path);
  const route: Route | undefined = sub
    ? { path: '/containers', label: 'Containers', section: 'Docker', render: () => <ContainerPage key={sub[1]} name={decodeURIComponent(sub[1]!)} /> }
    : siteSub
      ? { path: '/sites', label: 'Sites', render: () => <SitePage key={siteSub[1]} site={siteSub[1]!} /> }
      : shareSub
        ? { path: '/shares', label: 'Share links', render: () => <ShareLinkPage key={shareSub[1]} id={shareSub[1]!} /> }
        : routes.find((r) => r.path === path);
  // The top bar: one entry per section (its first page), and every page without a section.
  const top = routes.filter((r, i) => !r.section || routes.findIndex((x) => x.section === r.section) === i);
  const sectionPages = route?.section ? routes.filter((r) => r.section === route.section) : [];

  return (
    <div className="shell">
      <header className="mobilebar">
        <button className="menu-btn" aria-label="Open menu" aria-expanded={open} aria-controls="sidebar" onClick={() => setOpen(true)}>
          <span aria-hidden="true">☰</span>
        </button>
        <span className="mobilebar-title">{route?.section ?? route?.label ?? 'Berlina'}</span>
      </header>
      {open && <div className="scrim" onClick={() => setOpen(false)} aria-hidden="true" />}
      <aside id="sidebar" className={open ? 'sidebar open' : 'sidebar'}>
        <div className="sidebar-head">
          <a className="brand" href="/" onClick={(e) => go(e, '/')}>
            <img src="/favicon.svg" alt="" width={24} height={24} />
            Berlina
          </a>
          <button className="menu-close" aria-label="Close menu" onClick={() => setOpen(false)}>
            ✕
          </button>
        </div>
        <nav aria-label="Main">
          {top.map((r) => {
            const current = r.section ? route?.section === r.section : r.path === route?.path;
            return (
              <a key={r.path} href={r.path} onClick={(e) => go(e, r.path)} aria-current={current ? 'page' : undefined}>
                {r.section ?? r.label}
              </a>
            );
          })}
        </nav>
        <div className="who">
          <span className="muted">{me.displayName}</span>
          <button className="ghost" onClick={() => logout().catch((e: Error) => alert(e.message))}>
            Log out
          </button>
        </div>
      </aside>
      <main className="page">
        {sectionPages.length > 1 && (
          <nav className="subnav" aria-label={route?.section}>
            {sectionPages.map((r) => (
              <a key={r.path} href={r.path} onClick={(e) => go(e, r.path)} aria-current={r.path === route?.path ? 'page' : undefined}>
                {r.label}
              </a>
            ))}
          </nav>
        )}
        <Notices me={me} />
        {route ? route.render(me) : <p className="muted">This page doesn't exist.</p>}
      </main>
      <TransfersDrawer />
    </div>
  );
}
