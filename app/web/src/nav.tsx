import type { MouseEvent, ReactNode } from 'react';

export function navigate(path: string): void {
  window.history.pushState(null, '', path);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

/** Plain left clicks stay in the app; cmd/ctrl/shift clicks open a new tab as usual. */
export function go(e: MouseEvent<HTMLAnchorElement>, to: string): void {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
  e.preventDefault();
  navigate(to);
}

export function Link({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  return (
    <a href={to} className={className} onClick={(e) => go(e, to)}>
      {children}
    </a>
  );
}
