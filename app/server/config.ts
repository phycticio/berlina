import { readFileSync } from 'node:fs';

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

/** Reads a secret from the file named by `${name}_FILE`. Only read when first needed. */
function secretFile(name: string): string {
  const value = readFileSync(required(`${name}_FILE`), 'utf8').trim();
  if (!value) throw new Error(`The secret file for ${name} is empty`);
  return value;
}

/** In production the setting must be there (compose.override.yaml, from berlina.yaml); tests get a placeholder. */
function site(name: string, placeholder: string): string {
  return process.env.NODE_ENV === 'production' ? required(name) : (process.env[name] ?? placeholder);
}

const publicUrl = new URL(site('BERLINA_PUBLIC_URL', 'https://berlina.example.com')).origin;
const issuer = site('BERLINA_OIDC_ISSUER', 'https://auth.example.com').replace(/\/+$/, '');

export const config = {
  port: Number(process.env.BERLINA_PORT ?? 8400),
  publicUrl,
  dbPath: process.env.BERLINA_DB ?? '/data/berlina.sqlite',
  metricsDbPath: process.env.BERLINA_METRICS_DB ?? '/data/metrics.sqlite', // resource history and Docker events
  procDir: process.env.BERLINA_PROC ?? '/proc', // the Colima VM's /proc (not namespaced in the container)
  // The proxy's access logs, read-only: Caddy's (caddy_logs volume) or NPM's logs folder (proxy_data volume, subpath logs).
  npmLogsDir: process.env.BERLINA_PROXY_LOGS ?? process.env.BERLINA_NPM_LOGS ?? '/npm-logs',
  accessDbPath: process.env.BERLINA_ACCESS_DB ?? '/data/access.sqlite',
  get autheliaUsersFile(): string {
    return process.env.BERLINA_AUTHELIA_USERS_FILE ?? '/authelia-users/users_database.yml';
  },
  autheliaNotificationFile: process.env.BERLINA_AUTHELIA_NOTIFICATION_FILE ?? '/authelia-notify/notification.txt',
  webRoot: process.env.BERLINA_WEB_ROOT ?? new URL('../dist/web/', import.meta.url).pathname,
  session: {
    // A session lasts until the person logs out, as long as it is used at least once every 90 days
    // (decided 2026-12-04). It still ends at once when the person is disabled, changes their password,
    // or ends it from Account or the People page.
    idleMs: 90 * 24 * 60 * 60 * 1000,
    absoluteMs: 10 * 365 * 24 * 60 * 60 * 1000, // no real end; only so expires_at stays a plain number
    cookieMaxAgeS: 400 * 24 * 60 * 60, // the longest browsers keep a cookie; the server decides the rest
    // Admins confirm who they are again (Face ID, passkey or code) before risky actions when their last
    // real sign-in is older than this.
    stepUpMs: 12 * 60 * 60 * 1000,
  },
  oidc: {
    issuer,
    clientId: process.env.BERLINA_OIDC_CLIENT_ID ?? 'berlina',
    clientSecret: () => secretFile('BERLINA_OIDC_CLIENT_SECRET'),
    redirectUri: `${publicUrl}/auth/callback`,
    // Authelia's own logout page; it ends the SSO session for every app, then comes back here.
    logoutUrl: `${issuer}/logout?rd=${encodeURIComponent(`${publicUrl}/`)}`,
    accountUrl: `${issuer}/settings`,
  },
};
