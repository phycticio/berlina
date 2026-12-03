import type { Group } from './users.ts';

export interface HomeApp {
  id: string;
  name: string;
  url: string;
  description: string;
  /** Who sees the app in the launcher. Per-app grants come with the SSO rollout. */
  groups: Group[];
  /** True once the app logs in through Berlina's SSO. */
  sso: boolean;
  /** Opens in the same tab: the app uses Berlina's shell (sidebar, theme), so it feels like a Berlina page. */
  sameTab?: boolean;
}

export const APPS: HomeApp[] = [
  { id: 'jellyfin', name: 'Jellyfin', url: 'https://video.mody.cloud', description: 'Films and TV shows', groups: ['admins', 'family', 'jellyfin'], sso: true },
  { id: 'navidrome', name: 'Navidrome', url: 'https://music.mody.cloud', description: 'Music library and playlists', groups: ['admins', 'family', 'navidrome'], sso: true },
  { id: 'immich', name: 'Immich', url: 'https://photos.mody.cloud', description: 'Photos and videos', groups: ['admins', 'family'], sso: true },
  { id: 'charlie', name: 'Charlie', url: 'https://charlie.mody.cloud', description: 'Agents for the server, sites, books and the Elements drive', groups: ['admins', 'family', 'charlie'], sso: true },
  { id: 'kuma', name: 'Uptime Kuma', url: 'https://monitor.mody.cloud', description: 'Uptime monitors and alerts', groups: ['admins'], sso: true },
  { id: 'npm', name: 'Nginx Proxy Manager', url: 'https://npm.mody.cloud', description: 'Domains, proxy hosts and certificates', groups: ['admins'], sso: false },
  { id: 'converter', name: 'Converter', url: 'https://converter.mody.es', description: 'Beatport and YouTube playlists to tagged MP3s', groups: ['admins', 'converter-read', 'converter-write'], sso: true, sameTab: true },
  { id: 'akaunting', name: 'Akaunting', url: 'https://crm.mody.es', description: 'Cuentas del hogar (antiguo: migrado a Money el 2026-12-03)', groups: ['admins'], sso: false },
  // Money (PLAN-money.md): Berlina's login, then the app's own household login.
  { id: 'ghostfolio', name: 'Investments', url: 'https://investments.mody.es', description: 'Funds and portfolio (Ghostfolio)', groups: ['admins', 'money-write'], sso: true },
  { id: 'firefly', name: 'Money', url: 'https://money.mody.es', description: 'Accounts, spending and projects (Firefly III)', groups: ['admins', 'money-write'], sso: true },
];

export function appsFor(groups: Group[]): HomeApp[] {
  return APPS.filter((a) => a.groups.some((g) => groups.includes(g)));
}
