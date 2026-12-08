import type { Group } from './users.ts';

export interface HomeApp {
  id: string;
  name: string;
  url: string;
  description: string;
  /** Who sees the app in the launcher. */
  groups: Group[];
  /** True once the app logs in through Berlina's SSO. */
  sso: boolean;
  /** Opens in the same tab: the app uses Berlina's shell (sidebar, theme), so it feels like a Berlina page. */
  sameTab?: boolean;
}

/**
 * The launcher's apps: `launcher` in berlina.yaml, which scripts/config.mjs checks and passes as BERLINA_APPS
 * (JSON). Read on each call; an unreadable value gives an empty launcher rather than a broken page.
 */
export function homeApps(): HomeApp[] {
  try {
    const raw: unknown = JSON.parse(process.env.BERLINA_APPS ?? '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter(
      (a): a is HomeApp =>
        !!a && typeof a.id === 'string' && typeof a.name === 'string' && typeof a.url === 'string' && /^https?:\/\//.test(a.url) &&
        Array.isArray(a.groups) && a.groups.every((g: unknown) => typeof g === 'string'),
    ).map((a) => ({
      id: a.id,
      name: a.name,
      url: a.url,
      description: typeof a.description === 'string' ? a.description : '',
      groups: a.groups,
      sso: a.sso === true,
      ...(a.sameTab === true ? { sameTab: true } : {}),
    }));
  } catch {
    return [];
  }
}

export function appsFor(groups: Group[]): HomeApp[] {
  return homeApps().filter((a) => a.groups.some((g) => groups.includes(g)));
}
