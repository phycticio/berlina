#!/usr/bin/env node
// Turns berlina.yaml (this server's settings, not in git) into the files the rest of the project reads:
//   compose.override.yaml               host folders, addresses and settings for the containers; Docker Compose
//                                       merges it with compose.yaml
//   authelia/generated/configuration.yml  Authelia's configuration: authelia/configuration.template.yml filled in
//   caddy/generated/Caddyfile           with proxy.type caddy
//   modules/<id>/generated/…            each module's own files (modules in berlina.yaml; modules/<id>/module.mjs)
//   .config.env                         the same settings for the shell scripts (scripts/lib/config.sh reads it)
//   connect/generated/kuma.json         with `kuma:` (an Uptime Kuma Berlina doesn't run): the connected apps'
//                                       monitors, for scripts/kuma-sync.sh
// It also reads the connected apps (apps.d/<id>.yaml next to berlina.yaml, scripts/apps.mjs): their launcher
// entries, the catalog apps they are, their Kuma monitors, and their Authelia rules, OIDC policies and clients.
// Run where the project is edited (it uses the app's own `yaml` package): node scripts/config.mjs [berlina.yaml].
// scripts/deploy.sh runs it first. None of the outputs is in git; never edit them by hand.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CatalogError, loadCatalog } from './catalog.mjs';
import { autheliaFor, hostCovers, launcherEntry, loadApps, monitorFor } from './apps.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// The yaml package: the app's own (where the project is edited), or the one in Berlina's image, where the
// installer runs this script (a server has no Node of its own): docker run … berlina-app node /work/scripts/config.mjs
let YAML;
for (const base of [join(root, 'app', 'package.json'), '/app/package.json']) {
  try {
    YAML = createRequire(base)('yaml');
    break;
  } catch {
    // try the next place
  }
}
if (!YAML) fail('the yaml package is missing: run "npm install" in app/ first');

function fail(msg) {
  console.error(`[config] ${msg}`);
  process.exit(1);
}

const source = process.argv[2] ?? join(root, 'berlina.yaml');
let text;
try {
  text = readFileSync(source, 'utf8');
} catch {
  fail(`${source} not found. Copy berlina.example.yaml to berlina.yaml and fill it in.`);
}
const doc = YAML.parseDocument(text);
if (doc.errors.length) fail(`${source}: ${doc.errors[0].message}`);
const cfg = doc.toJS() ?? {};

// ── Checks: everything ends up in a compose file or a shell file, so keep values plain.
// Absolute; no colon (compose short syntax), quotes, $, \ (shell), & < > (the launchd plist) or trailing /.
const ABS = /^\/[^\n\r:"'`$\\&<>]*[^/\n\r:"'`$\\&<>]$/;
function path(value, where) {
  if (typeof value !== 'string' || !ABS.test(value)) fail(`${where} must be an absolute path without : " ' $ \\ & < > or a trailing /`);
  return value;
}
function object(value, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where} must be a mapping`);
  return value;
}
function list(value, where) {
  if (!Array.isArray(value)) fail(`${where} must be a list`);
  return value;
}
function str(value, where, max = 200) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\n\r]/.test(value)) fail(`${where} must be a short text`);
  return value.trim();
}
function bool(value, where) {
  if (value != null && typeof value !== 'boolean') fail(`${where} must be true or false`);
  return value === true;
}
/** An https:// (or http:// when allowed) address without a path, query or user. */
function origin(value, where, { http = false, path = false } = {}) {
  let u;
  try {
    u = new URL(value);
  } catch {
    fail(`${where} must be a full address such as https://berlina.example.com`);
  }
  if (!(u.protocol === 'https:' || (http && u.protocol === 'http:'))) fail(`${where} must start with https://`);
  if (u.username || u.password || u.search || u.hash || (!path && u.pathname !== '/')) fail(`${where} must be just the address, without a path`);
  if (/['"`$\\\s]/.test(value)) fail(`${where} contains a quote, $, \\ or a space`);
  return path ? value.replace(/\/+$/, '') : u.origin;
}
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
function host(value, where) {
  const h = typeof value === 'string' ? value.toLowerCase() : '';
  if (!DOMAIN.test(h)) fail(`${where} must be a host name such as status.example.com`);
  return h;
}
function email(value, where) {
  if (typeof value !== 'string' || !/^[^\s@"'<>`$\\{},]+@[a-z0-9.-]+$/i.test(value)) fail(`${where} must be an email address`);
  return value;
}

const server = object(cfg.server, 'server');
// Only scripts/deploy.sh needs it (it copies the project from where it is edited); an install made on the server has none.
if (server.ssh != null && (typeof server.ssh !== 'string' || !/^[A-Za-z0-9._@-]+$/.test(server.ssh))) fail('server.ssh must be an ssh host name');
// The app's image: an install pins the release's image by digest; without it, compose.yaml's local build.
const appImage = server.image ?? process.env.BERLINA_APP_IMAGE ?? null; // the installer passes the release's
if (appImage != null && (typeof appImage !== 'string' || !/^[a-z0-9][a-z0-9._/:-]*(@sha256:[a-f0-9]{64})?$/.test(appImage))) fail('server.image must be an image name, e.g. ghcr.io/owner/berlina-app@sha256:…');
const projectDir = path(server.project_dir, 'server.project_dir');
const controlDir = path(server.control_dir, 'server.control_dir');
const PLATFORMS = ['linux', 'macos-colima'];
const platform = server.platform ?? 'linux';
if (!PLATFORMS.includes(platform)) fail(`server.platform must be one of: ${PLATFORMS.join(', ')}`);
// On a Mac, the Colima profile Docker runs in (bin/berlina makes "berlina"; a Mac set up by hand uses "default").
const colimaProfile = platform === 'macos-colima' ? (server.colima_profile ?? 'default') : '';
if (platform === 'macos-colima' && (typeof colimaProfile !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(colimaProfile))) fail('server.colima_profile must be a Colima profile name, e.g. berlina');
// The group that owns the Docker socket where the containers run: the socket proxy needs it to read the socket.
let dockerGid = server.docker_gid;
if (dockerGid == null && platform === 'macos-colima') dockerGid = 991;
if (dockerGid == null) {
  try {
    dockerGid = statSync('/var/run/docker.sock').gid;
  } catch {
    fail('server.docker_gid is missing (the group id that owns /var/run/docker.sock on the server)');
  }
}
if (!Number.isSafeInteger(dockerGid) || dockerGid < 0) fail('server.docker_gid must be a group id (a whole number)');

// ── site: Berlina's address and the sign-in addresses (Authelia)
const site = object(cfg.site, 'site');
const siteUrl = origin(site.url, 'site.url');
const timezone = site.timezone == null ? 'UTC' : str(site.timezone, 'site.timezone', 64);
// The language of what Berlina writes for people outside its own pages (module names, starter assistants).
const lang = site.language ?? 'en';
if (!['es', 'en'].includes(lang)) fail('site.language must be es or en');
if (!/^[A-Za-z0-9_+\-\/]+$/.test(timezone)) fail('site.timezone must be a name such as Europe/Madrid');
const signIn = list(site.sign_in, 'site.sign_in').map((s, i) => {
  const where = `site.sign_in[${i}]`;
  object(s, where);
  const domain = typeof s.domain === 'string' ? s.domain.toLowerCase() : '';
  if (!DOMAIN.test(domain)) fail(`${where}.domain must be a domain such as example.com`);
  const url = origin(s.url, `${where}.url`);
  const host = new URL(url).hostname;
  if (host !== domain && !host.endsWith(`.${domain}`)) fail(`${where}.url must be on ${domain}`);
  return { domain, url };
});
if (!signIn.length) fail('site.sign_in needs at least one entry');
if (new Set(signIn.map((s) => s.domain)).size !== signIn.length) fail('site.sign_in lists a domain twice');
const issuer = signIn[0].url;

// ── mail (optional): the SMTP relay for Authelia's emails and share link emails
let mail = null;
if (cfg.mail != null) {
  const m = object(cfg.mail, 'mail');
  const host = str(m.host, 'mail.host', 253).toLowerCase();
  if (!DOMAIN.test(host)) fail('mail.host must be a host name');
  const port = m.port ?? 587;
  if (![25, 465, 587, 2525].includes(port)) fail('mail.port must be 25, 465, 587 or 2525');
  const from = str(m.from, 'mail.from', 254);
  if (!/^[^\s@"'<>`$\\]+@[a-z0-9.-]+$/i.test(from)) fail('mail.from must be an email address');
  const secret = m.secret ?? 'smtp';
  if (!NAME.test(secret)) fail('mail.secret must be lowercase letters, digits and -');
  mail = { host, port, from, secret };
}

// Cloudflare's published ranges (https://www.cloudflare.com/ips-v4 and ips-v6, checked 2026-12-22).
const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18', '108.162.192.0/18',
  '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32', '2a06:98c0::/29', '2c0f:f248::/32',
];
const DNS_PROVIDERS = ['cloudflare']; // the DNS modules built into caddy/Dockerfile
// ── proxy: what sits in front of Berlina.
//   caddy = Caddy in Berlina's compose project, on ports 80 and 443, with its own certificates
//   npm   = Nginx Proxy Manager (scripts/npm-setup.sh; Berlina reads its logs)
//   none  = something else you set up
const proxy = cfg.proxy == null ? {} : object(cfg.proxy, 'proxy');
const proxyType = proxy.type ?? 'none';
if (!['caddy', 'npm', 'none'].includes(proxyType)) fail('proxy.type must be caddy, npm or none');
const npmVolume = proxy.npm_volume ?? 'proxy_data';
if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(npmVolume)) fail('proxy.npm_volume must be a Docker volume name');
let caddy = null;
if (proxyType === 'caddy') {
  // tls: acme = Let's Encrypt (ports 80/443 reachable from the internet, DNS pointing here);
  //      internal = Caddy's own certificate authority (a private network; each device must trust its root).
  const tls = proxy.tls ?? 'acme';
  if (!['acme', 'internal'].includes(tls)) fail('proxy.tls must be acme or internal');
  let email = null;
  if (tls === 'acme') {
    email = str(proxy.email, 'proxy.email (Let\'s Encrypt writes to it about the certificates)', 254);
    if (!/^[^\s@"'<>`$\\{}]+@[a-z0-9.-]+$/i.test(email)) fail('proxy.email must be an email address');
  }
  // Other apps on this server behind Caddy: host -> address, with Berlina's login in front unless auth: false.
  const routes = list(proxy.routes ?? [], 'proxy.routes').map((r, i) => {
    const where = `proxy.routes[${i}]`;
    object(r, where);
    const host = typeof r.host === 'string' ? r.host.toLowerCase() : '';
    if (!DOMAIN.test(host)) fail(`${where}.host must be a host name`);
    if (typeof r.to !== 'string' || !/^[a-z0-9._-]+:\d{1,5}$/i.test(r.to)) fail(`${where}.to must be host:port, e.g. uptime-kuma:3001`);
    return { host, to: r.to, auth: r.auth !== false };
  });
  // dns: certificates through a DNS record instead of the web check. Needed for a whole domain (*.example.com in an
  // app's hosts), and it lets Caddy get every certificate before ports 80 and 443 point at it. The provider's API
  // token is the file <secrets>/caddy/<provider>.token, made by hand (never in berlina.yaml).
  const dns = proxy.dns ?? null;
  if (dns != null && !DNS_PROVIDERS.includes(dns)) fail(`proxy.dns must be one of: ${DNS_PROVIDERS.join(', ')}`);
  if (dns && tls !== 'acme') fail('proxy.dns needs proxy.tls acme');
  // trusted_proxies: who may tell Caddy the visitor's real address, when a CDN sits in front: cloudflare (its
  // published ranges), or a list of ranges. Without it Caddy sees the CDN, and Authelia's ban after failed sign-ins
  // would fall on the CDN's addresses: everyone.
  let trusted = null;
  if (proxy.trusted_proxies === 'cloudflare') trusted = { ranges: CLOUDFLARE_RANGES, headers: ['CF-Connecting-IP', 'X-Forwarded-For'] };
  else if (proxy.trusted_proxies != null) {
    const ranges = list(proxy.trusted_proxies, 'proxy.trusted_proxies (cloudflare, or a list of ranges)').map((r, i) => {
      if (typeof r !== 'string' || !/^([0-9.]+\/\d{1,2}|[0-9a-f:]+\/\d{1,3})$/i.test(r)) fail(`proxy.trusted_proxies[${i}] must be a range such as 10.0.0.0/8`);
      return r;
    });
    trusted = { ranges, headers: ['X-Forwarded-For'] };
  }
  // image: Berlina's own Caddy (caddy/Dockerfile: Caddy plus the DNS providers and response rewriting). A release
  // pins it by digest; without one, Compose builds it from caddy/ the first time.
  const image = proxy.image ?? (process.env.BERLINA_CADDY_IMAGE || null);
  if (image != null && (typeof image !== 'string' || !/^[a-z0-9][a-z0-9._/:-]*(@sha256:[a-f0-9]{64})?$/.test(image))) fail('proxy.image must be an image name, e.g. ghcr.io/owner/berlina-caddy@sha256:…');
  caddy = { tls, email, dns, trusted, image, routes };
}

// ── modules: apps Berlina installs and looks after (modules/<id>/module.mjs), each behind Caddy on its own host
const MODULES_DIR = join(root, 'modules');
const available = existsSync(MODULES_DIR) ? readdirSync(MODULES_DIR).filter((d) => existsSync(join(MODULES_DIR, d, 'module.mjs'))) : [];
const moduleCtx = {
  check: { fail, object, list, str, bool, origin, host, email },
  signIn,
  mail,
  lang,
};
const modules = [];
for (const [id, value] of Object.entries(cfg.modules == null ? {} : object(cfg.modules, 'modules'))) {
  if (!available.includes(id)) fail(`modules.${id}: no such module (there are: ${available.join(', ') || 'none'})`);
  if (proxyType !== 'caddy') fail(`modules.${id}: modules need proxy.type caddy (Caddy gives each one its address)`);
  const mod = await import(pathToFileURL(join(MODULES_DIR, id, 'module.mjs')).href);
  modules.push({ id, mod, settings: mod.configure(value, moduleCtx) });
}
{
  const hosts = modules.map((m) => m.settings.host);
  if (new Set(hosts).size !== hosts.length) fail('two modules use the same host');
}

// ── groups: admins and family always exist; the others are named here (and by modules)
const groups = [...new Set(['admins', 'family', ...list(cfg.groups ?? [], 'groups').map((g, i) => {
  if (typeof g !== 'string' || !NAME.test(g)) fail(`groups[${i}] must be lowercase letters, digits and -`);
  return g;
}), ...modules.flatMap((m) => m.mod.meta.groups)])];
function knownGroups(value, where) {
  return list(value, where).map((g, i) => {
    if (!groups.includes(g)) fail(`${where}[${i}]: "${g}" is not a group (add it to groups)`);
    return g;
  });
}

// ── music (optional): Navidrome app passwords
let music = null;
if (cfg.music != null) {
  const m = object(cfg.music, 'music');
  music = {
    url: origin(m.url, 'music.url', { http: true }),
    publicUrl: origin(m.public_url, 'music.public_url'),
    adminUser: m.admin_user == null ? 'berlina' : str(m.admin_user, 'music.admin_user', 64),
    groups: knownGroups(m.groups ?? [], 'music.groups'),
  };
}

// ── launcher: the apps on Berlina's home page
const launcherIds = new Set();
const launcher = list(cfg.launcher ?? [], 'launcher').map((a, i) => {
  const where = `launcher[${i}]`;
  object(a, where);
  if (typeof a.id !== 'string' || !NAME.test(a.id)) fail(`${where}.id must be lowercase letters, digits and -`);
  if (launcherIds.has(a.id)) fail(`launcher id "${a.id}" is used twice`);
  launcherIds.add(a.id);
  return {
    id: a.id,
    name: str(a.name, `${where}.name`, 60),
    url: origin(a.url, `${where}.url`, { http: true, path: true }),
    description: a.description == null ? '' : str(a.description, `${where}.description`),
    groups: knownGroups(a.groups, `${where}.groups`),
    sso: bool(a.sso, `${where}.sso`),
    ...(bool(a.same_tab, `${where}.same_tab`) ? { sameTab: true } : {}),
  };
});

// ── Connected apps: apps that run here outside Berlina, one file each in apps.d/ next to berlina.yaml
// (scripts/apps.mjs, docs/connected-apps.md). A bad file stops here, like a mistake in berlina.yaml.
const connectedDir = join(dirname(source), 'apps.d');
const connected = (() => {
  const catalogDir = join(root, 'catalog', 'apps');
  const r = loadApps(connectedDir, {
    YAML,
    templatesDir: join(root, 'connect', 'templates'),
    groups,
    catalogIds: existsSync(catalogDir) ? readdirSync(catalogDir).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -5)) : null,
    modules: readdirSync(join(root, 'modules')).filter((d) => existsSync(join(root, 'modules', d, 'module.mjs'))),
  });
  if (r.problems.length) fail(`connected apps (${connectedDir}):\n  ${r.problems.join('\n  ')}`);
  return r.apps;
})();
// Their home-page entries after berlina.yaml's (which wins for the same id or address), by launcher.order: berlina.yaml's
// count as 100, the default, so a file's lower number comes first and the rest keep their order.
{
  const urls = new Set(launcher.map((l) => l.url.replace(/\/+$/, '')));
  const order = new Map(launcher.map((l) => [l, 100]));
  for (const a of connected) {
    const e = launcherEntry(a);
    if (!e || launcherIds.has(e.id) || urls.has(e.url.replace(/\/+$/, ''))) continue;
    const { order: o, ...entry } = e;
    launcherIds.add(e.id);
    launcher.push(entry);
    order.set(entry, o);
  }
  launcher.sort((x, y) => order.get(x) - order.get(y));
}
const connectedMonitors = connected.map((a) => monitorFor(a).monitor).filter(Boolean);

// ── sso: Authelia rules, OIDC policies and clients for the apps behind Berlina's login
const sso = cfg.sso == null ? {} : object(cfg.sso, 'sso');
const accessRules = list(sso.access_rules ?? [], 'sso.access_rules').map((r, i) => object(r, `sso.access_rules[${i}]`));
const oidcPolicies = sso.oidc_policies == null ? {} : object(sso.oidc_policies, 'sso.oidc_policies');
for (const name of Object.keys(oidcPolicies)) {
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(name) || name === 'admins_2fa') fail(`sso.oidc_policies.${name}: use another name`);
}
const clientIds = new Set(['berlina']);
const oidcClients = list(sso.oidc_clients ?? [], 'sso.oidc_clients').map((c, i) => {
  const where = `sso.oidc_clients[${i}]`;
  object(c, where);
  if (typeof c.client_id !== 'string' || !NAME.test(c.client_id)) fail(`${where}.client_id must be lowercase letters, digits and -`);
  if (clientIds.has(c.client_id)) fail(`${where}: client_id "${c.client_id}" is used twice (berlina is Berlina's own)`);
  clientIds.add(c.client_id);
  if ('client_secret' in c) fail(`${where}: leave client_secret out; it is /secrets/oidc-client-${c.client_id}.digest`);
  if (c.authorization_policy && c.authorization_policy !== 'admins_2fa' && !(c.authorization_policy in oidcPolicies)) {
    fail(`${where}.authorization_policy "${c.authorization_policy}" is not in sso.oidc_policies`);
  }
  return c;
});
// What berlina.yaml says itself: it wins over a connected app's file for the same address, client or policy.
const ssoDomains = accessRules.flatMap((r) => [].concat(r.domain ?? []).map((d) => String(d).toLowerCase()));
const ssoClientIds = new Set(oidcClients.map((c) => c.client_id));
const ssoPolicies = new Set(Object.keys(oidcPolicies));
// Every "group:<name>" in the rules must be a group people can be put in; a typo would lock them out quietly.
(function checkSubjects(v, where) {
  if (typeof v === 'string') {
    if (v.includes('{{') || v.includes('}}')) fail(`${where} contains double curly braces (Authelia's template syntax)`);
    const g = /^group:(.+)$/.exec(v)?.[1];
    if (g && !groups.includes(g)) fail(`${where}: "${g}" is not a group (add it to groups)`);
  } else if (Array.isArray(v)) v.forEach((x, i) => checkSubjects(x, `${where}[${i}]`));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) checkSubjects(x, `${where}.${k}`);
})(sso, 'sso');

const apps = cfg.apps == null ? {} : object(cfg.apps, 'apps');
const APP_KEYS = ['charlie_control', 'charlie', 'npm', 'uptime_kuma', 'navidrome', 'akaunting', 'mody_cloud', 'jellyfin_data'];
for (const key of Object.keys(apps)) {
  if (!APP_KEYS.includes(key)) fail(`apps.${key} is unknown (known: ${APP_KEYS.join(', ')})`);
  path(apps[key], `apps.${key}`);
}

if (!Array.isArray(cfg.drives)) fail('drives must be a list');
const ids = new Set();
const drives = cfg.drives.map((d, i) => {
  const where = `drives[${i}]`;
  object(d, where);
  if (typeof d.id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(d.id)) fail(`${where}.id must be lowercase letters, digits and -`);
  if (ids.has(d.id)) fail(`drive id "${d.id}" is used twice`);
  ids.add(d.id);
  if (typeof d.name !== 'string' || !d.name.trim() || d.name.length > 60) fail(`${where}.name must be a short text`);
  for (const flag of ['writable', 'charlie_policy']) {
    if (d[flag] != null && typeof d[flag] !== 'boolean') fail(`${where}.${flag} must be true or false`);
  }
  return { id: d.id, name: d.name.trim(), path: path(d.path, `${where}.path`), writable: d.writable === true, usesPolicy: d.charlie_policy === true };
});
if (drives.some((d) => d.usesPolicy) && !apps.charlie_control) fail('a drive has charlie_policy but apps.charlie_control is not set');

// ── backup (optional): encrypted copies with restic (bin/berlina backup; a systemd timer runs it daily)
//   repository: a folder (best on another disk) or s3:https://host/bucket/path (keys in <secrets>/backup/s3.env)
//   time: HH:MM, keep: how many daily, weekly and monthly copies stay, drives: drive ids whose files are copied too
let backup = null;
if (cfg.backup != null) {
  const b = object(cfg.backup, 'backup');
  const repo = b.repository;
  if (typeof repo !== 'string' || !(ABS.test(repo) || /^s3:https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._\/-]+$/.test(repo))) {
    fail('backup.repository must be an absolute folder or s3:https://host/bucket/path');
  }
  const time = b.time ?? '03:30';
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail('backup.time must be HH:MM');
  const keep = b.keep == null ? {} : object(b.keep, 'backup.keep');
  const n = (k, d) => {
    const v = keep[k] ?? d;
    if (!Number.isSafeInteger(v) || v < 0 || v > 1000) fail(`backup.keep.${k} must be a whole number`);
    return v;
  };
  backup = { repo, time, daily: n('daily', 7), weekly: n('weekly', 4), monthly: n('monthly', 12), drives: list(b.drives ?? [], 'backup.drives') };
}
for (const id of backup?.drives ?? []) if (!drives.some((d) => d.id === id)) fail(`backup.drives: "${id}" is not a drive id`);

const previews = cfg.previews == null ? null : object(cfg.previews, 'previews');
const previewDir = previews ? path(previews.dir, 'previews.dir') : null;
const previewBytes = previews?.max_bytes ?? 53687091200;
if (!Number.isSafeInteger(previewBytes) || previewBytes <= 0) fail('previews.max_bytes must be a whole number of bytes');

// Drives the host-status job expects to see mounted. On a Mac: every /Volumes/<name> the settings use, by name.
// On Linux: every /mnt/<name> and /media/<user>/<name> they use, by path (other folders may be on the system disk).
const expected = [...new Set([...drives.map((d) => d.path), previewDir, projectDir].filter(Boolean)
  .map((p) => (platform === 'linux' ? /^(\/mnt\/[^/]+|\/media\/[^/]+\/[^/]+)/.exec(p)?.[1] : /^\/Volumes\/([^/]+)/.exec(p)?.[1]))
  .filter(Boolean))];
if (expected.some((n) => n.includes(','))) fail('a drive name under /Volumes contains a comma');

// ── compose.override.yaml
const secrets = `${controlDir}/secrets`;

// ── modules: each one's services, address, Authelia rules and clients, launcher entry and files
const internalCa = caddy?.tls === 'internal' ? { path: '/run/secrets/caddy-root.crt', mount: `${secrets}/caddy/root.crt:/run/secrets/caddy-root.crt:ro` } : null;
// The catalog (catalog/, scripts/catalog.mjs), for Charlie's market: which apps exist and which run here.
let catalog;
try {
  catalog = loadCatalog(root, YAML);
} catch (err) {
  if (err instanceof CatalogError) fail(err.message);
  throw err;
}
// A connected app's `catalog:` says it runs here too (market.running, for the same, is older).
const connectedCatalog = new Set(connected.map((a) => a.catalog).filter(Boolean));
for (const a of catalog.apps) a.installed = a.id === 'berlina' || modules.some((m) => m.id === a.module) || connectedCatalog.has(a.id);
const renderCtx = { ...moduleCtx, drives: drives.map(({ id, path, writable }) => ({ id, path, writable })), siteUrl, issuer, secrets, timezone, internalCa, backup, catalog, connectedMonitors, yaml: (v) => YAML.stringify(v, { lineWidth: 0 }) };
const rendered = modules.map((m) => ({ id: m.id, name: m.mod.meta.name, meta: m.mod.meta, ...m.mod.render(m.settings, renderCtx) }));
const moduleClients = new Map();
const modulePolicies = new Map();
const userAttributes = {};
const claimsPolicies = {};
const oidcScopes = {};
const moduleFiles = {};
// A label with the hash of the files a container reads: when they change, Compose recreates it (Authelia, Caddy
// and the modules read their configuration only when they start).
const configHash = (...texts) => ({ 'berlina.config-hash': createHash('sha256').update(texts.join('\0')).digest('hex').slice(0, 16) });
for (const m of modules) {
  const r = rendered.find((x) => x.id === m.id);
  const files = { ...(r.files ?? {}), ...(m.mod.generate?.(m.settings, renderCtx, rendered) ?? {}) };
  Object.assign(moduleFiles, files);
  for (const svc of Object.values(r.services)) {
    if (JSON.stringify(svc.volumes ?? []).includes('/generated/')) svc.labels = configHash(...Object.values(files));
  }
  if (r.launcher && !launcherIds.has(r.launcher.id)) launcher.push(r.launcher);
  for (const [name, policy] of Object.entries(r.oidcPolicies ?? {})) {
    if (name in oidcPolicies) fail(`sso.oidc_policies.${name}: module ${m.id} has a policy by that name`);
    oidcPolicies[name] = policy;
  }
  for (const c of r.oidcClients ?? []) {
    if (clientIds.has(c.client_id)) fail(`sso.oidc_clients: module ${m.id} has a client "${c.client_id}"`);
    clientIds.add(c.client_id);
    oidcClients.push(c);
  }
  accessRules.push(...(r.accessRules ?? []));
  for (const c of r.oidcClients ?? []) moduleClients.set(c.client_id, m.id);
  for (const name of Object.keys(r.oidcPolicies ?? {})) modulePolicies.set(name, m.id);
  // Claims an app needs beyond the standard ones: user attributes (CEL expressions on groups), claims policies, scopes.
  for (const [kind, into] of [['userAttributes', userAttributes], ['claimsPolicies', claimsPolicies], ['scopes', oidcScopes]]) {
    for (const [name, v] of Object.entries(r.authelia?.[kind] ?? {})) {
      if (name in into) fail(`module ${m.id}: Authelia ${kind} "${name}" is defined twice`);
      into[name] = v;
    }
  }
  if (r.route) caddy.routes.push(r.route);
}
// ── Connected apps in Authelia (scripts/apps.mjs, autheliaFor): their rules after berlina.yaml's and the modules',
// and their OIDC policies and clients. berlina.yaml's sso: wins for the same address, client or policy (the file's
// part is left out, with a note); a module's client or policy of the same name is a mistake.
const notes = [];
for (const a of connected) {
  const { rules, policy, client } = autheliaFor(a);
  const where = `apps.d/${a.file}`;
  if (rules.length) {
    const taken = a.hosts.filter((h) => ssoDomains.some((d) => d === h || hostCovers(d, h)));
    const outside = a.hosts.filter((h) => !signIn.some((s) => h.replace(/^\*\./, '') === s.domain || h.endsWith(`.${s.domain}`)));
    if (outside.length) fail(`${where}: ${outside.join(', ')} is not under a sign-in domain (site.sign_in: ${signIn.map((s) => s.domain).join(', ')}), so Berlina's login can't protect it`);
    if (taken.length) notes.push(`${where}: sso.access_rules in berlina.yaml already cover ${taken.join(', ')}, so its rules there come from berlina.yaml`);
    // The file's rules for the addresses berlina.yaml doesn't cover.
    const left = a.hosts.filter((h) => !taken.includes(h));
    if (left.length) accessRules.push(...rules.map((r) => ({ ...r, domain: left.length === 1 ? left[0] : left })));
  }
  if (client) {
    const id = client.client_id;
    if (moduleClients.has(id)) fail(`${where}: module ${moduleClients.get(id)} already has the OIDC client "${id}" (turn one of them off)`);
    if (policy.name === 'admins_2fa') fail(`${where}: the OIDC client "${id}" would need the policy admins_2fa, which is Berlina's own: use another sign_in.client`);
    if (modulePolicies.has(policy.name)) fail(`${where}: module ${modulePolicies.get(policy.name)} already has the OIDC policy "${policy.name}"`);
    if (ssoClientIds.has(id)) {
      notes.push(`${where}: sso.oidc_clients in berlina.yaml has "${id}", so that one is used`);
      continue;
    }
    if (clientIds.has(id)) fail(`${where}: the OIDC client "${id}" is used twice (berlina is Berlina's own)`);
    clientIds.add(id);
    if (ssoPolicies.has(policy.name)) notes.push(`${where}: sso.oidc_policies in berlina.yaml has "${policy.name}", so that one is used`);
    else oidcPolicies[policy.name] = policy.value;
    oidcClients.push(client);
  }
}
for (const n of notes) console.log(`[config] note: ${n}`);

const appVolumes = [
  `${controlDir}/status:/host-status:ro`, // written by the host-status job
  `${secrets}/app/oidc-client-berlina.secret:/run/secrets/oidc-client-berlina.secret:ro`,
  ...(mail
    ? [
        `${secrets}/authelia/${mail.secret}.username:/run/secrets/smtp.username:ro`,
        `${secrets}/authelia/${mail.secret}.password:/run/secrets/smtp.password:ro`,
      ]
    : []),
  // Music app passwords (server/music.ts): the folder, so it may be filled after Berlina starts
  // (scripts/navidrome-app-passwords.sh writes berlina-admin.password into it).
  ...(music ? [`${secrets}/navidrome:/run/secrets/navidrome:ro`] : []),
  ...drives.map((d) => `${d.path}:/files/${d.id}${d.writable ? '' : ':ro'}`),
];
if (previewDir) appVolumes.push(`${previewDir}:/previews`);
if (drives.some((d) => d.usesPolicy)) appVolumes.push(`${apps.charlie_control}/elements/policy:/elements-policy`);
// NPM's access and error logs, read-only: only the `logs` folder of its data volume, never its database.
if (proxyType === 'npm') appVolumes.push({ type: 'volume', source: 'npm_data', target: '/npm-logs', read_only: true, volume: { subpath: 'logs' } });
// Caddy's access logs (one JSON file per site), read-only.
if (proxyType === 'caddy') appVolumes.push('caddy_logs:/proxy-logs:ro');

// ── market (optional): Berlina's catalog for a LibreChat that Berlina doesn't run (with modules.charlie, its market is
// set there). Berlina's app serves it at /mcp/catalog to whoever has the token (<secrets>/app/market.token, made by
// scripts/gen-secrets.sh): that LibreChat lists it under mcpServers and gives it to a Market agent.
let market = null;
if (cfg.market != null) {
  if (modules.some((m) => m.id === 'charlie')) fail('market: with modules.charlie, set modules.charlie.market instead');
  const mk = object(cfg.market, 'market');
  // The language of the catalog's texts and the Market's sums (default: site.language).
  const marketLang = mk.language ?? lang;
  if (!['es', 'en'].includes(marketLang)) fail('market.language: es or en');
  const leadsTo = list(mk.leads_to ?? [], 'market.leads_to').map((e, i) => email(e, `market.leads_to[${i}]`));
  if (leadsTo.length && !mail) fail('market.leads_to needs mail (install requests are emailed through it)');
  let support = null;
  if (mk.support != null) {
    const sp = object(mk.support, 'market.support');
    const eur = sp.eur_month;
    if (typeof eur !== 'number' || !Number.isFinite(eur) || eur < 0 || eur > 100000) fail('market.support.eur_month must be a price in euros');
    support = { name: str(sp.name ?? (marketLang === 'es' ? 'Plan de mantenimiento' : 'Upkeep plan'), 'market.support.name', 80), eur_month: eur };
  }
  // Apps of the catalog that already run on this server outside Berlina's modules (the Market says so).
  const ids = catalog.apps.map((a) => a.id);
  const running = list(mk.running ?? [], 'market.running').map((id, i) => {
    if (!ids.includes(id)) fail(`market.running[${i}]: "${id}" is not an app of the catalog (${ids.join(', ')})`);
    return id;
  });
  for (const a of catalog.apps) if (running.includes(a.id)) a.installed = true;
  market = { leadsTo, support };
  moduleFiles['market/generated/catalog.json'] = JSON.stringify({ language: marketLang, site: siteUrl, apps: catalog.apps, offer: catalog.offer, market: { leads_to: leadsTo, support } });
  // The folder, not the file: the app reads the catalog on every call, and a file mounted alone would keep the old one.
  appVolumes.push('./market/generated:/market:ro', `${secrets}/app/market.token:/run/secrets/market.token:ro`);
}

// ── kuma (optional): an Uptime Kuma that Berlina doesn't run (with modules.kuma, Berlina's own gets the monitors).
// scripts/kuma-sync.sh adds the connected apps' monitors it lacks, from a throwaway container on `network`, the
// Docker network where Kuma answers at `url`. Kuma's own login must be off (Berlina's login in front of it).
let kumaExternal = null;
if (cfg.kuma != null) {
  if (modules.some((m) => m.id === 'kuma')) fail('kuma: with modules.kuma, Berlina sets up its own Kuma');
  const k = object(cfg.kuma, 'kuma');
  if (typeof k.network !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(k.network)) fail('kuma.network must be the Docker network where Kuma answers');
  if (typeof k.url !== 'string' || !/^http:\/\/[a-z0-9._-]+:\d{1,5}$/i.test(k.url)) fail('kuma.url must be http://host:port on that network, e.g. http://uptime-kuma:3001');
  kumaExternal = { network: k.network, url: k.url };
  moduleFiles['connect/generated/kuma.json'] = JSON.stringify({ monitorsOnly: true, monitors: connectedMonitors.map((mo) => ({ type: 'http', ...mo })) }, null, 2);
}

const appEnv = {
  BERLINA_PUBLIC_URL: siteUrl,
  ...(market ? { BERLINA_MARKET_FILE: '/market/catalog.json', BERLINA_MARKET_TOKEN_FILE: '/run/secrets/market.token' } : {}),
  BERLINA_PLATFORM: platform === 'linux' ? 'linux' : 'macos',
  BERLINA_OIDC_ISSUER: issuer,
  BERLINA_DRIVES: JSON.stringify(drives.map(({ path: _p, ...d }) => d)),
  BERLINA_PREVIEW_CACHE_BYTES: String(previewBytes),
  ...(previewDir ? {} : { BERLINA_PREVIEW_DIR: '' }),
  BERLINA_GROUPS: groups.join(','),
  BERLINA_APPS: JSON.stringify(launcher),
  ...(proxyType === 'caddy' ? { BERLINA_PROXY_LOGS: '/proxy-logs' } : {}),
  // The drives are virtiofs shares from the Mac (FUSE). A drive missing when Colima started shows up as a plain
  // folder on the VM disk; Berlina then calls it "not connected" instead of writing into the VM.
  ...(platform === 'macos-colima' ? { BERLINA_DRIVE_FS_TYPE: '0x65735546' } : {}),
  // On Linux an unmounted drive is an empty mount point: each drive's top folder holds .berlina-drive
  // (scripts/drive-marker.sh makes it), and a drive without it is "not connected".
  ...(platform === 'linux' ? { BERLINA_DRIVE_MARKER: '.berlina-drive' } : {}),
  // Share link emails (server/mail.ts): the same SMTP relay, login and sender as Authelia.
  ...(mail
    ? {
        BERLINA_SMTP_HOST: mail.host,
        BERLINA_SMTP_PORT: String(mail.port),
        BERLINA_SMTP_USER_FILE: '/run/secrets/smtp.username',
        BERLINA_SMTP_PASSWORD_FILE: '/run/secrets/smtp.password',
        BERLINA_MAIL_FROM: mail.from,
      }
    : {}),
  ...(music
    ? {
        BERLINA_NAVIDROME_URL: music.url,
        BERLINA_NAVIDROME_PUBLIC_URL: music.publicUrl,
        BERLINA_NAVIDROME_ADMIN_USER: music.adminUser,
        BERLINA_NAVIDROME_ADMIN_PASSWORD_FILE: `/run/secrets/navidrome/${music.adminUser}-admin.password`,
        BERLINA_MUSIC_GROUPS: music.groups.join(','),
      }
    : {}),
};

// ── Caddy (proxy.type caddy)
const siteHost = new URL(siteUrl).hostname;
const signInHosts = signIn.map((s) => new URL(s.url).hostname);
const CADDY_CA = '/run/secrets/caddy-root.crt';
let caddyfile = null;
const caddyServices = {};
const caddyNetworks = {}; // the connected apps' networks Caddy joins (external: their own projects make them)
if (caddy) {
  for (const r of caddy.routes) {
    if ([siteHost, ...signInHosts].includes(r.host)) fail(`proxy.routes: ${r.host} is Berlina's own address`);
    if (r.auth && !signIn.some((s) => r.host === s.domain || r.host.endsWith(`.${s.domain}`))) {
      fail(`proxy.routes: ${r.host} uses Berlina's login, so it must be on a site.sign_in domain`);
    }
  }
  const signInFor = (host) => signIn.find((s) => host.replace(/^\*\./, '') === s.domain || host.replace(/^\*\./, '').endsWith(`.${s.domain}`));
  // Each site's access log, which Berlina's Sites page reads (app/server/access.ts): JSON, one file per site, kept
  // two weeks. Caddy leaves out Cookie and Authorization headers.
  const logTo = (key) => [
    '\tlog {',
    `\t\toutput file /var/log/caddy/caddy-${key}_access.log {`,
    '\t\t\troll_size 50MiB',
    '\t\t\troll_keep 4',
    '\t\t\troll_keep_for 336h',
    '\t\t\tmode 0644',
    '\t\t}',
    '\t\tformat json',
    '\t}',
  ];
  const keyOf = (host) => host.replace(/^\*\./, 'all-').replace(/[^a-z0-9]+/g, '-');
  // Berlina's login in front: Authelia answers for this address (its rules: sso: and the app files), and the user's
  // headers come only from its answer. What a visitor sends under those names is removed first, public paths too.
  const USER_HEADERS = ['Remote-User', 'Remote-Groups', 'Remote-Email', 'Remote-Name'];
  const forwardAuth = (host, indent) => {
    const t = '\t'.repeat(indent);
    return [
      ...USER_HEADERS.map((h) => `${t}request_header -${h}`),
      `${t}forward_auth authelia:9091 {`,
      `${t}\turi /api/authz/forward-auth?authelia_url=${signInFor(host).url}/`,
      `${t}\tcopy_headers ${USER_HEADERS.join(' ')}`,
      `${t}}`,
    ];
  };

  // Connected apps (apps.d/, scripts/apps.mjs): each address to its upstream, as the file's sign_in and proxy say.
  const taken = new Map([siteHost, ...signInHosts].map((h) => [h, 'Berlina itself']));
  for (const r of caddy.routes) taken.set(r.host, `proxy.routes or a module`);
  const snippetsDir = join(dirname(source), 'caddy.d');
  const snippets = [];
  const appSites = [];
  for (const a of connected) {
    if (!a.hosts.length || !a.proxy.publish) continue;
    const where = `apps.d/${a.file}`;
    for (const h of [...a.hosts, ...a.proxy.redirectFrom.map((r) => r.from)]) {
      if (taken.has(h)) fail(`${where}: ${h} is already published by ${taken.get(h)}`);
      taken.set(h, where);
      if (h.startsWith('*.') && caddy.tls === 'acme' && !caddy.dns) fail(`${where}: ${h} needs proxy.dns in berlina.yaml (a certificate for a whole domain needs a DNS record)`);
    }
    if (a.proxy.snippet) {
      const f = join(snippetsDir, a.proxy.snippet);
      if (!existsSync(f)) fail(`${where}: proxy.snippet ${a.proxy.snippet} is not in ${snippetsDir}`);
      snippets.push(readFileSync(f, 'utf8'));
    }
    if (a.proxy.network) {
      const prev = caddyNetworks[a.proxy.network];
      if (prev && prev.address && a.proxy.address && prev.address !== a.proxy.address) fail(`${where}: proxy.address on ${a.proxy.network} differs from another app's`);
      caddyNetworks[a.proxy.network] = { address: a.proxy.address ?? prev?.address ?? null };
    }
    const auth = ['forward-auth', 'header'].includes(a.signIn.mode);
    // One site per sign-in domain: Authelia's address for the login differs between them.
    const groups = new Map();
    for (const h of a.hosts) {
      const k = auth ? signInFor(h).url : '';
      groups.set(k, [...(groups.get(k) ?? []), h]);
    }
    const to = a.upstream.toLowerCase();
    const proxyOptions = [
      ...(a.proxy.stream ? ['\t\t\tflush_interval -1'] : []),
      ...a.proxy.headers.map((hd) => `\t\t\theader_up ${hd.name} {file./proxy-secrets/${hd.secret}}`),
    ];
    const proxyLines = proxyOptions.length ? [`\t\treverse_proxy ${to} {`, ...proxyOptions, '\t\t}'] : [`\t\treverse_proxy ${to}`];
    for (const hosts of groups.values()) {
      const allow = a.proxy.allow;
      appSites.push(
        `# ${where}: ${a.name}`,
        `${hosts.join(', ')} {`,
        ...logTo(`app-${a.id}`),
        '\troute {',
        ...(allow?.methods.length ? [`\t\t@not_allowed not method ${allow.methods.join(' ')}`, '\t\trespond @not_allowed 405'] : []),
        ...(allow?.paths.length ? [`\t\t@not_listed not path ${allow.paths.join(' ')}`, '\t\trespond @not_listed 404'] : []),
        ...(a.proxy.maxBody ? ['\t\trequest_body {', `\t\t\tmax_size ${a.proxy.maxBody}`, '\t\t}'] : []),
        ...(auth ? forwardAuth(hosts[0], 2) : []),
        ...(a.proxy.snippet ? [`\t\timport /etc/caddy/snippets/${a.proxy.snippet}`] : []),
        ...proxyLines,
        '\t}',
        '}',
        '',
      );
    }
    for (const to2 of new Set(a.proxy.redirectFrom.map((r) => r.to))) {
      const froms = a.proxy.redirectFrom.filter((r) => r.to === to2).map((r) => r.from);
      appSites.push(`# ${where}: addresses that send people on`, `${froms.join(', ')} {`, ...logTo(`app-${a.id}`), `\tredir https://${to2}{uri} 301`, '}', '');
    }
  }

  // Berlina's look on Authelia's sign-in pages (Authelia has no colour settings): the stylesheet and script go in
  // before </head>, and /berlina-theme/* comes from Berlina's /auth-theme/*. The version makes browsers and CDNs
  // fetch new files at once when they change.
  const themeDir = join(root, 'app', 'web', 'public', 'auth-theme');
  const themeV = createHash('sha1')
    .update(['theme.css', 'theme.js'].map((f) => (existsSync(join(themeDir, f)) ? readFileSync(join(themeDir, f)) : '')).join('\0'))
    .digest('hex')
    .slice(0, 10);
  const signInSite = (h) => [
    `${h} {`,
    ...logTo('signin'),
    '\t@theme path_regexp theme ^/berlina-theme/(theme\\.css|theme\\.js|logo\\.svg|fonts/[a-z-]+\\.woff2)$',
    '\thandle @theme {',
    '\t\trewrite * /auth-theme/{re.theme.1}',
    '\t\treverse_proxy app:8400 {',
    `\t\t\theader_up Host ${siteHost}`,
    '\t\t}',
    '\t}',
    '\thandle {',
    `\t\treplace "</head>" \`<link rel="stylesheet" href="/berlina-theme/theme.css?v=${themeV}"><script src="/berlina-theme/theme.js?v=${themeV}" defer></script></head>\``,
    '\t\treverse_proxy authelia:9091 {',
    '\t\t\theader_up -Accept-Encoding',
    '\t\t}',
    '\t}',
    '}',
    '',
  ];

  const lines = [
    '# Generated by scripts/config.mjs from berlina.yaml and apps.d/. Don\'t edit: change those and run it again.',
    '{',
    ...(caddy.tls === 'acme'
      ? [`\temail ${caddy.email}`, ...(caddy.dns ? [`\tacme_dns ${caddy.dns} {file./secrets/${caddy.dns}.token}`] : [])]
      : [
          '\tlocal_certs',
          '\t# Berlina\'s own certificate authority (scripts/gen-secrets.sh), so the app and people\'s devices can trust it.',
          '\tpki {',
          '\t\tca local {',
          '\t\t\tname "Berlina local CA"',
          '\t\t\troot {',
          '\t\t\t\tcert /secrets/root.crt',
          '\t\t\t\tkey /secrets/root.key',
          '\t\t\t}',
          '\t\t}',
          '\t}',
        ]),
    '\torder replace after encode',
    ...(caddy.trusted
      ? [
          '\tservers {',
          '\t\t# The visitor\'s real address, only from these (proxy.trusted_proxies in berlina.yaml).',
          `\t\ttrusted_proxies static ${caddy.trusted.ranges.join(' ')}`,
          `\t\tclient_ip_headers ${caddy.trusted.headers.join(' ')}`,
          '\t}',
        ]
      : []),
    '}',
    '',
    `${siteHost} {`,
    ...logTo('berlina'),
    '\t# Live logs and events (SSE) go out as they come; big uploads come in 50 MB chunks (tus).',
    '\treverse_proxy app:8400 {',
    '\t\tflush_interval -1',
    '\t}',
    '}',
    '',
    ...signInHosts.flatMap(signInSite),
    ...caddy.routes.flatMap((r) => [
      `${r.host} {`,
      ...logTo(keyOf(r.host)),
      ...(r.auth
        ? ['\t# Berlina\'s login first (Authelia\'s rules)', '\troute {', ...forwardAuth(r.host, 2), ...(r.stream ? [`\t\treverse_proxy ${r.to} {`, '\t\t\tflush_interval -1', '\t\t}'] : [`\t\treverse_proxy ${r.to}`]), '\t}']
        : r.stream ? [`\treverse_proxy ${r.to} {`, '\t\tflush_interval -1', '\t}'] : [`\treverse_proxy ${r.to}`]),
      '}',
      '',
    ]),
    ...appSites,
  ];
  caddyfile = lines.join('\n');
  // Where the snippets are on the server: next to berlina.yaml (the project folder when it is edited elsewhere).
  const snippetsMount = resolve(dirname(source)) === resolve(root) ? './caddy.d' : snippetsDir;
  const proxySecrets = connected.some((a) => a.proxy.publish && a.proxy.headers.length);
  const ownNetworks = ['default', ...new Set(caddy.routes.map((r) => r.network).filter(Boolean))];
  for (const n of Object.keys(caddyNetworks)) if (ownNetworks.includes(n)) fail(`proxy.network ${n} is one of Berlina's own networks`);
  caddyServices.caddy = {
    ...(caddy.image ? { image: caddy.image, pull_policy: 'missing' } : { build: './caddy', image: 'berlina-caddy:2.11.1-1' }),
    labels: configHash(caddyfile, ...snippets),
    container_name: 'berlina_caddy',
    restart: 'unless-stopped',
    mem_limit: '256m',
    ports: ['80:80', '443:443', '443:443/udp'],
    volumes: [
      './caddy/generated/Caddyfile:/etc/caddy/Caddyfile:ro',
      'caddy_data:/data',
      'caddy_config:/config',
      'caddy_logs:/var/log/caddy',
      ...(caddy.tls === 'internal' || caddy.dns ? [`${secrets}/caddy:/secrets:ro`] : []),
      ...(proxySecrets ? [`${secrets}/proxy:/proxy-secrets:ro`] : []),
      ...(snippets.length ? [`${snippetsMount}:/etc/caddy/snippets:ro`] : []),
    ],
    // Programs on the machine itself (upstream host.docker.internal:port): Docker Desktop and Colima name it already.
    ...(platform === 'linux' ? { extra_hosts: ['host.docker.internal:host-gateway'] } : {}),
    // Inside Berlina's network, its addresses lead straight to Caddy: the app reaches the sign-in service by its
    // public name without going out and back in (routers often can't), and with the right certificate.
    // The same on each module's network: a module reaches Berlina, the sign-in service and the other modules.
    // On a connected app's network (proxy.network), Caddy takes the address the app expects, when the file gives one.
    networks: {
      ...Object.fromEntries(ownNetworks.map((n) => [n, { aliases: [siteHost, ...signInHosts, ...caddy.routes.map((r) => r.host)] }])),
      ...Object.fromEntries(Object.entries(caddyNetworks).map(([n, v]) => [n, v.address ? { ipv4_address: v.address } : {}])),
    },
    cap_drop: ['ALL'],
    cap_add: ['NET_BIND_SERVICE'],
    security_opt: ['no-new-privileges:true'],
  };
}

const override = {
  services: {
    app: {
      ...(appImage ? { image: appImage, pull_policy: 'missing' } : {}),
      environment: { ...appEnv, ...(caddy?.tls === 'internal' ? { NODE_EXTRA_CA_CERTS: CADDY_CA } : {}), ...Object.assign({}, ...rendered.map((r) => r.app?.environment ?? {})) },
      volumes: [
        ...appVolumes,
        ...rendered.flatMap((r) => r.app?.volumes ?? []), // what a module needs Berlina's app to serve (Charlie's market)
        // The app trusts Berlina's own certificate authority when it reaches the sign-in service.
        ...(caddy?.tls === 'internal' ? [`${secrets}/caddy/root.crt:${CADDY_CA}:ro`] : []),
      ],
    },
    ...caddyServices,
    ...Object.assign({}, ...rendered.map((r) => r.services)),
    authelia: {
      environment: { TZ: timezone },
      volumes: [`${secrets}/authelia:/secrets:ro`],
    },
    'socket-proxy': { user: `65534:${dockerGid}` },
  },
  ...(proxyType === 'npm' ? { volumes: { npm_data: { external: true, name: npmVolume } } } : {}),
  ...(caddy ? { volumes: { caddy_data: {}, caddy_config: {}, caddy_logs: {}, ...Object.assign({}, ...rendered.map((r) => r.volumes)) } } : {}),
  ...(rendered.length || Object.keys(caddyNetworks).length
    ? { networks: { ...Object.assign({}, ...rendered.map((r) => r.networks)), ...Object.fromEntries(Object.keys(caddyNetworks).map((n) => [n, { external: true }])) } }
    : {}),
};

// ── authelia/generated/configuration.yml
// Secret file paths become Authelia template expressions after YAML.stringify, which can't write them itself.
const secretRef = (file) => `@@SECRET:${file}@@`;
function block(value, indent) {
  const pad = ' '.repeat(indent);
  return YAML.stringify(value, { lineWidth: 0 })
    .trimEnd()
    .split('\n')
    .map((l) => pad + l)
    .join('\n');
}
const autheliaParts = {
  ACCESS_RULES: [...accessRules, { domain: signIn.map((s) => `*.${s.domain}`), policy: 'deny' }],
  COOKIES: signIn.map((s, i) => ({
    domain: s.domain,
    authelia_url: s.url,
    ...(i === 0 ? { default_redirection_url: siteUrl } : {}),
  })),
  NOTIFIER: mail
    ? {
        smtp: {
          address: `${mail.port === 465 ? 'submissions' : 'submission'}://${mail.host}:${mail.port}`,
          username: secretRef(`/secrets/${mail.secret}.username`),
          password: secretRef(`/secrets/${mail.secret}.password`),
          sender: `Berlina <${mail.from}>`,
          identifier: new URL(issuer).hostname,
        },
      }
    : // No mail: one-time codes go to a file; admins see the latest one on Berlina's People page.
      { filesystem: { filename: '/config/notify/notification.txt' } },
  OIDC_POLICIES: Object.keys(oidcPolicies).length ? oidcPolicies : null,
  OIDC_CLAIMS: Object.keys(claimsPolicies).length ? { claims_policies: claimsPolicies, scopes: oidcScopes } : null,
  DEFINITIONS: Object.keys(userAttributes).length ? { definitions: { user_attributes: userAttributes } } : null,
  OIDC_CLIENTS: [
    {
      client_id: 'berlina',
      client_name: 'Berlina',
      client_secret: secretRef('/secrets/oidc-client-berlina.digest'),
      public: false,
      authorization_policy: 'admins_2fa',
      consent_mode: 'implicit',
      require_pkce: true,
      pkce_challenge_method: 'S256',
      redirect_uris: [`${siteUrl}/auth/callback`],
      scopes: ['openid', 'profile', 'email', 'groups'],
      response_types: ['code'],
      grant_types: ['authorization_code'],
      token_endpoint_auth_method: 'client_secret_basic',
    },
    ...oidcClients.map((c) => {
      const { client_id, client_name, ...rest } = c;
      return { client_id, client_name, ...(c.public === true ? {} : { client_secret: secretRef(`/secrets/oidc-client-${client_id}.digest`) }), ...rest };
    }),
  ],
};
const template = readFileSync(join(root, 'authelia', 'configuration.template.yml'), 'utf8');
const seen = new Set();
let authelia = template.replace(/^( *)#=([A-Z_]+)[ \t]*$/gm, (_m, pad, name) => {
  if (!(name in autheliaParts)) fail(`authelia/configuration.template.yml: unknown marker #=${name}`);
  seen.add(name);
  const value = autheliaParts[name];
  return value == null ? `${pad}# (none)` : block(value, pad.length);
});
for (const name of Object.keys(autheliaParts)) if (!seen.has(name)) fail(`authelia/configuration.template.yml: marker #=${name} is missing`);
authelia = authelia.replace(/(['"]?)@@SECRET:([^@'"]+)@@\1/g, (_m, _q, file) => `{{ secret "${file}" | msquote }}`);
if (authelia.includes('@@SECRET:')) fail('a secret reference was not rendered');
override.services.authelia.labels = configHash(authelia);
const autheliaHeader = '# Generated by scripts/config.mjs from authelia/configuration.template.yml and berlina.yaml. Don\'t edit:\n# change those and run it again.\n';

// ── .config.env (single-quoted: the checks above keep quotes and $ out of every value)
const env = {
  BERLINA_SSH: server.ssh ?? '',
  BERLINA_DIR: projectDir,
  BERLINA_CONTROL: controlDir,
  BERLINA_SECRETS: secrets,
  BERLINA_PREVIEW_DIR: previewDir ?? '',
  BERLINA_EXPECTED_VOLUMES: expected.join(','),
  BERLINA_PLATFORM: platform,
  BERLINA_COLIMA_PROFILE: colimaProfile,
  BERLINA_DRIVE_PATHS: drives.map((d) => d.path).join(':'), // paths never contain ":" (checked above)
  BERLINA_URL: siteUrl,
  BERLINA_SIGN_IN_URLS: signIn.map((s) => s.url).join(' '),
  BERLINA_OIDC_CLIENTS: oidcClients.filter((c) => c.public !== true).map((c) => c.client_id).join(' '),
  BERLINA_PROXY: proxyType,
  BERLINA_PROXY_TLS: caddy?.tls ?? '',
  BACKUP_REPO: backup?.repo ?? '',
  BACKUP_TIME: backup?.time ?? '',
  BACKUP_KEEP: backup ? `${backup.daily} ${backup.weekly} ${backup.monthly}` : '',
  BACKUP_DRIVES: (backup?.drives ?? []).map((id) => `${id}=${drives.find((d) => d.id === id).path}`).join(':'),
  BERLINA_MAIL_SECRET: mail?.secret ?? '',
  // Containers the installer waits for and doctor checks; modules, their hosts and Docker volumes.
  BERLINA_CONTAINERS: ['berlina_app', 'berlina_authelia', ...(caddy ? ['berlina_caddy'] : []), 'berlina_socket_proxy', ...rendered.flatMap((r) => r.meta.containers)].join(' '),
  BERLINA_MODULES: rendered.map((r) => r.id).join(' '),
  BERLINA_MARKET: market ? 'yes' : '', // the catalog for a LibreChat Berlina doesn't run (gen-secrets.sh makes its token)
  BERLINA_KUMA_NETWORK: kumaExternal?.network ?? '', // an Uptime Kuma Berlina doesn't run (scripts/kuma-sync.sh)
  BERLINA_KUMA_URL: kumaExternal?.url ?? '',
  BERLINA_MODULE_HOSTS: rendered.map((r) => r.route?.host).filter(Boolean).join(' '),
  BERLINA_MODULE_VOLUMES: rendered.map((r) => `${r.id}:${Object.keys(r.volumes ?? {}).join(',')}`).join(' '),
  BERLINA_BACKUP_VOLUMES: rendered.flatMap((r) => r.backupVolumes ?? []).join(' '),
  ...Object.assign({}, ...rendered.map((r) => r.env ?? {})),
  ...Object.fromEntries(APP_KEYS.map((k) => [`APP_${k.toUpperCase()}`, apps[k] ?? ''])),
};

const header = `Generated by scripts/config.mjs from berlina.yaml. Don't edit: change berlina.yaml and run it again.`;
function write(name, content) {
  const file = join(root, name);
  // An unchanged file is left alone. Containers mount some of these files one by one, and a mount keeps the file
  // it started with: over Colima's shares (a Mac) a file replaced under it can't be read any more. A changed file
  // recreates its service (the berlina.config-hash labels), which mounts the new one.
  if (existsSync(file) && readFileSync(file, 'utf8') === content) {
    console.log(`[config] unchanged ${name}`);
    return;
  }
  writeFileSync(`${file}.tmp`, content);
  renameSync(`${file}.tmp`, file);
  console.log(`[config] wrote ${name}`);
}
write('compose.override.yaml', `# ${header}\n${YAML.stringify(override, { lineWidth: 0 })}`);
mkdirSync(join(root, 'authelia', 'generated'), { recursive: true });
write('authelia/generated/configuration.yml', autheliaHeader + authelia);
if (caddyfile) {
  mkdirSync(join(root, 'caddy', 'generated'), { recursive: true });
  write('caddy/generated/Caddyfile', caddyfile);
}
for (const [name, content] of Object.entries(moduleFiles)) {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  write(name, content);
}
write('.config.env', `# ${header}\n${Object.entries(env).map(([k, v]) => `${k}='${v}'`).join('\n')}\n`);
