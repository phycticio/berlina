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

const publicUrl = new URL(process.env.BERLINA_PUBLIC_URL ?? 'https://berlina.mody.es').origin;
const issuer = (process.env.BERLINA_OIDC_ISSUER ?? 'https://auth.mody.es').replace(/\/+$/, '');

export const config = {
  port: Number(process.env.BERLINA_PORT ?? 8400),
  publicUrl,
  dbPath: process.env.BERLINA_DB ?? '/data/berlina.sqlite',
  metricsDbPath: process.env.BERLINA_METRICS_DB ?? '/data/metrics.sqlite', // resource history and Docker events
  procDir: process.env.BERLINA_PROC ?? '/proc', // the Colima VM's /proc (not namespaced in the container)
  npmLogsDir: process.env.BERLINA_NPM_LOGS ?? '/npm-logs', // NPM's logs folder, read-only (proxy_data volume, subpath logs)
  accessDbPath: process.env.BERLINA_ACCESS_DB ?? '/data/access.sqlite',
  get autheliaUsersFile(): string {
    return process.env.BERLINA_AUTHELIA_USERS_FILE ?? '/authelia-users/users_database.yml';
  },
  autheliaNotificationFile: process.env.BERLINA_AUTHELIA_NOTIFICATION_FILE ?? '/authelia-notify/notification.txt',
  webRoot: process.env.BERLINA_WEB_ROOT ?? new URL('../dist/web/', import.meta.url).pathname,
  session: {
    idleMs: 2 * 60 * 60 * 1000,
    absoluteMs: 12 * 60 * 60 * 1000,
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
