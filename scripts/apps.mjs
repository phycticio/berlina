// Connected apps: apps that run on this server (or near it) outside Berlina — their own compose project, a
// program on the host, another machine — each described in one file, apps.d/<id>.yaml next to berlina.yaml
// (/etc/berlina/apps.d on a server, ~/berlina-control/etc/apps.d on a Mac). Berlina doesn't install or run
// them; from these files it will publish them, put its login in front, watch them and copy them (PLAN-product.md,
// phase 11). Shared shapes go in connect/templates/<name>.yaml (`template:` in an app's file).
//
//   loadApps(dir, opts)      reads and checks every file; { apps, problems } (one problem per bad file)
//   launcherEntry(app)       its entry on Berlina's home page (scripts/config.mjs adds it to the launcher)
//   monitorFor(app)          its Uptime Kuma monitor (the kuma module, or scripts/kuma-sync.sh for a Kuma Berlina
//                            doesn't run), or why it has none
//   autheliaFor(app)         its rules, OIDC policy and client in Authelia's configuration (scripts/config.mjs)
//   evaluate(app, ctx)       how far Berlina already looks after an app: the integration level and what's missing
//   backupPlan(apps, on)     what Berlina's nightly copy takes from each app (scripts/apps-backup-plan.mjs)
//   parseBackupStatus(text)  how each app's last copy went (status/apps-backup.tsv, written by `berlina backup`)
//   parseNpm(lines)          Nginx Proxy Manager's proxy hosts from the lines scripts/apps-facts.sh sends
//   parseCaddy(text)         the routes in caddy/generated/Caddyfile
//
// Integration levels, each one including the ones before (docs/connected-apps.md):
//   1 link        on Berlina's home page for its groups
//   2 published   the proxy sends its addresses to it, and they answer
//   3 watched     it answers now, and Uptime Kuma checks it
//   4 protected   Berlina's login is in front as the file says, and Berlina's nightly copy has its data
//   5 managed     a Berlina module installs and updates it
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export class AppsError extends Error {}

export const RUNS = ['compose', 'host', 'external'];
export const SIGN_IN = ['oidc', 'forward-auth', 'header', 'own', 'none'];
export const LEVELS = ['link', 'published', 'watched', 'protected', 'managed'];

const ID = /^[a-z][a-z0-9-]{0,31}$/;
const VAR = /\$\{([a-z_][a-z0-9_]*)\}/g;
const HOST = /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const URL_PATH = /^\/[A-Za-z0-9._~/%=&?+:-]*$/;
const FOLDER = /^(~|\/)[^\n\r"'`$\\]*$/;
const UPSTREAM = /^(https?:\/\/)?[a-z0-9._-]+:\d{1,5}$/i;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Two languages for everything people read. */
export const m = (es, en) => ({ es, en });
/** A note that is only for information: it never holds an app back a level. */
export const info = (es, en) => ({ es, en, info: true });

function checker(file) {
  const fail = (msg) => {
    throw new AppsError(`${file}: ${msg}`);
  };
  return {
    fail,
    object: (v, w) => (isObj(v) ? v : fail(`${w} must be a mapping`)),
    list: (v, w) => (Array.isArray(v) ? v : fail(`${w} must be a list`)),
    text(v, w, max = 200) {
      if (typeof v !== 'string' || !v.trim() || v.length > max || /[\n\r]/.test(v)) fail(`${w} must be one line of at most ${max} characters`);
      return v.trim();
    },
    match(v, re, w, what) {
      if (typeof v !== 'string' || !re.test(v)) fail(`${w} must be ${what}`);
      return v;
    },
    oneOf(v, options, w) {
      if (!options.includes(v)) fail(`${w} must be one of: ${options.join(', ')}`);
      return v;
    },
    bool(v, w) {
      if (v != null && typeof v !== 'boolean') fail(`${w} must be true or false`);
      return v === true;
    },
  };
}

/** Template values under the app's own: mappings merge, anything else (lists too) is replaced. */
export function merge(base, over) {
  if (over === undefined) return base;
  if (!isObj(base) || !isObj(over)) return over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = merge(base[k], v);
  return out;
}

function substitute(value, vars, c, where) {
  if (typeof value === 'string') {
    return value.replace(VAR, (_, name) => {
      if (vars[name] == null) c.fail(`${where} uses \${${name}}, which has no value: set ${['id', 'name', 'host', 'project'].includes(name) ? (name === 'host' ? 'hosts' : name) : `vars.${name}`}`);
      return String(vars[name]);
    });
  }
  if (Array.isArray(value)) return value.map((v, i) => substitute(v, vars, c, `${where}[${i}]`));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars, c, `${where}.${k}`)]));
  return value;
}

function readYaml(path, YAML, c) {
  const doc = YAML.parseDocument(readFileSync(path, 'utf8'));
  if (doc.errors.length) c.fail(doc.errors[0].message.split('\n')[0]);
  const v = doc.toJS();
  return c.object(v ?? {}, 'the file');
}

const CLIENT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SCOPE = /^[a-z][a-z0-9_.:-]{0,63}$/;
const STANDARD_SCOPES = ['openid', 'profile', 'email'];

/**
 * sign_in.oidc: the OIDC client Berlina's sign-in keeps for the app. Redirect addresses that are a path are
 * repeated for each of the app's addresses (wildcards left out); a full URI (an app's own scheme too) is kept.
 */
function oidcClientSpec(o, c, hosts, appName) {
  for (const k of Object.keys(o)) if (!['name', 'redirect_uris', 'scopes', 'token_endpoint_auth_method'].includes(k)) c.fail(`sign_in.oidc: unknown key "${k}"`);
  const named = hosts.filter((h) => !h.startsWith('*.'));
  const paths = [];
  const full = [];
  for (const [i, u] of c.list(o.redirect_uris ?? [], 'sign_in.oidc.redirect_uris').entries()) {
    const w = `sign_in.oidc.redirect_uris[${i}]`;
    if (typeof u === 'string' && URL_PATH.test(u)) paths.push(u);
    else {
      c.match(u, /^(https:\/\/[^\s"'<>]+|[a-z][a-z0-9+.-]*:\/\/\/?[^\s"'<>]*)$/, w, 'a path such as /auth/callback, or a full https:// address (or the app\'s own scheme, such as app.immich:///oauth-callback)');
      if (/^http:/i.test(u)) c.fail(`${w} must use https://`);
      full.push(u);
    }
  }
  if (paths.length && !named.length) c.fail('sign_in.oidc.redirect_uris has paths, but the app has no hosts to put them on: give full addresses');
  // Each address with every path, then the full ones: the order the apps' own guides list them in.
  const redirects = [...new Set([...named.flatMap((h) => paths.map((p) => `https://${h}${p}`)), ...full])];
  if (!redirects.length) c.fail('sign_in.oidc.redirect_uris: give at least one (where the app gets people back after the login)');
  const extra = c.list(o.scopes ?? [], 'sign_in.oidc.scopes').map((s, i) => c.match(s, SCOPE, `sign_in.oidc.scopes[${i}]`, 'a scope name such as groups'));
  const auth = o.token_endpoint_auth_method == null ? 'client_secret_post' : c.oneOf(o.token_endpoint_auth_method, ['client_secret_post', 'client_secret_basic'], 'sign_in.oidc.token_endpoint_auth_method');
  return {
    name: o.name == null ? appName : c.text(o.name, 'sign_in.oidc.name', 60),
    redirect_uris: redirects,
    scopes: [...new Set([...STANDARD_SCOPES, ...extra])],
    token_endpoint_auth_method: auth,
  };
}

/**
 * Reads apps.d/*.yaml. opts: { YAML, templatesDir, groups: [...], catalogIds: [...], modules: [...] }.
 * A bad file is a problem and is left out; the others are still read.
 */
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const HEADER = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const SECRET = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SIZE = /^\d{1,6}(KB|MB|GB)$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/**
 * proxy: how Berlina's own proxy (Caddy, proxy.type caddy) publishes the app; false = Berlina's proxy leaves its
 * addresses alone. Everything is optional: by default each address goes to upstream, behind Berlina's login when
 * sign_in.mode is forward-auth or header.
 */
function proxySpec(p, c, hosts) {
  const spec = { publish: true, redirectFrom: [], maxBody: null, stream: false, allow: null, headers: [], network: null, address: null, snippet: null };
  if (p === false) return { ...spec, publish: false };
  if (p == null) return spec;
  c.object(p, 'proxy');
  for (const k of Object.keys(p)) {
    if (!['redirect_from', 'max_body', 'stream', 'allow', 'headers', 'network', 'address', 'snippet'].includes(k)) c.fail(`proxy: unknown key "${k}"`);
  }
  if (!hosts.length) c.fail('proxy needs hosts: the addresses it publishes');
  // redirect_from: [alias, …] (each sends people to the first host without *.), or { alias: one of hosts, … }.
  const first = hosts.find((h) => !h.startsWith('*.'));
  const rf = p.redirect_from ?? [];
  const pairs = Array.isArray(rf) ? rf.map((h) => [h, null]) : Object.entries(c.object(rf, 'proxy.redirect_from'));
  spec.redirectFrom = pairs.map(([h, to], i) => {
    const w = Array.isArray(rf) ? `proxy.redirect_from[${i}]` : `proxy.redirect_from.${h}`;
    const from = c.match(typeof h === 'string' ? h.toLowerCase() : h, HOST, w, 'a host name such as www.example.com');
    if (from.startsWith('*.')) c.fail(`${w}: a redirect needs a whole name, not *.`);
    if (hosts.includes(from)) c.fail(`${w}: ${from} is in hosts too`);
    let target = first;
    if (to != null) {
      target = typeof to === 'string' ? to.toLowerCase() : to;
      if (!hosts.includes(target) || target.startsWith('*.')) c.fail(`${w}: send people to one of hosts (without *.)`);
    }
    if (!target) c.fail(`${w}: there is no host without *. to send people to`);
    return { from, to: target };
  });
  if (new Set(spec.redirectFrom.map((r) => r.from)).size !== spec.redirectFrom.length) c.fail('proxy.redirect_from has the same address twice');
  if (p.max_body != null) spec.maxBody = c.match(p.max_body, SIZE, 'proxy.max_body', 'a size such as 32MB');
  spec.stream = c.bool(p.stream, 'proxy.stream');
  if (p.allow != null) {
    const al = c.object(p.allow, 'proxy.allow');
    for (const k of Object.keys(al)) if (!['methods', 'paths'].includes(k)) c.fail(`proxy.allow: unknown key "${k}"`);
    spec.allow = {
      methods: c.list(al.methods ?? [], 'proxy.allow.methods').map((m, i) => c.oneOf(typeof m === 'string' ? m.toUpperCase() : m, METHODS, `proxy.allow.methods[${i}]`)),
      paths: c.list(al.paths ?? [], 'proxy.allow.paths').map((x, i) => c.match(x, /^\/[A-Za-z0-9._~/%-]*\*?$/, `proxy.allow.paths[${i}]`, 'a path such as /api/x, or /api/* for everything under it')),
    };
    if (!spec.allow.methods.length && !spec.allow.paths.length) c.fail('proxy.allow needs methods, paths or both');
  }
  if (p.headers != null) {
    const hs = c.object(p.headers, 'proxy.headers');
    spec.headers = Object.entries(hs).map(([name, v]) => {
      const w = `proxy.headers.${name}`;
      if (!HEADER.test(name) || /^(host|remote-|x-forwarded-|connection|upgrade|content-length)/i.test(name)) c.fail(`${w}: not a header Berlina can set`);
      const o = c.object(v, w);
      for (const k of Object.keys(o)) if (k !== 'secret') c.fail(`${w}: unknown key "${k}" (a header's value comes from a secret: { secret: name })`);
      return { name, secret: c.match(o.secret, SECRET, `${w}.secret`, 'a secret name: lowercase letters, digits and - (the file <secrets>/proxy/<name>)') };
    });
  }
  if (p.network != null) spec.network = c.match(p.network, /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/, 'proxy.network', 'a Docker network name');
  if (p.address != null) {
    if (!spec.network) c.fail('proxy.address needs proxy.network: the proxy\'s own address on that network');
    spec.address = c.match(p.address, IPV4, 'proxy.address', 'an IPv4 address such as 10.0.5.2');
  }
  if (p.snippet != null) spec.snippet = c.match(p.snippet, /^[a-z0-9][a-z0-9-]{0,63}\.caddy$/, 'proxy.snippet', 'a file name in caddy.d/ such as myapp.caddy');
  return spec;
}

export function loadApps(dir, opts) {
  const apps = [];
  const problems = [];
  if (!existsSync(dir)) return { apps, problems };
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f) && !f.startsWith('.')).sort();
  for (const f of files) {
    try {
      apps.push(loadApp(join(dir, f), f, opts));
    } catch (err) {
      if (!(err instanceof AppsError)) throw err;
      problems.push(err.message);
    }
  }
  // Two files can't claim the same address.
  const owner = new Map();
  for (const a of apps) {
    for (const h of [...a.hosts, ...a.proxy.redirectFrom.map((r) => r.from)]) {
      if (owner.has(h)) problems.push(`${a.file}: ${h} is already in ${owner.get(h)}`);
      else owner.set(h, a.file);
    }
  }
  return { apps, problems };
}

function loadApp(path, file, { YAML, templatesDir, groups = ['admins', 'family'], catalogIds = null, modules = null }) {
  const c = checker(file);
  let raw = readYaml(path, YAML, c);
  const id = file.replace(/\.ya?ml$/, '');
  if (!ID.test(id)) c.fail('the file name must be the app id: lowercase letters, digits and -, .yaml');
  if (raw.id != null && raw.id !== id) c.fail(`id is "${raw.id}" but the file is ${file}: they must match`);
  let template = null;
  let vars = {};
  if (raw.template != null) {
    template = c.match(raw.template, ID, 'template', 'a template name');
    const tfile = join(templatesDir, `${template}.yaml`);
    if (!existsSync(tfile)) c.fail(`template "${template}" is not in connect/templates/`);
    const t = readYaml(tfile, YAML, checker(`connect/templates/${template}.yaml`));
    const defaults = t.vars == null ? {} : c.object(t.vars, `template ${template}: vars`);
    const own = raw.vars == null ? {} : c.object(raw.vars, 'vars');
    for (const k of Object.keys(own)) {
      if (!(k in defaults)) c.fail(`vars.${k}: template ${template} has no such value (it has: ${Object.keys(defaults).join(', ') || 'none'})`);
    }
    vars = { ...defaults, ...own };
    const { vars: _v, description: _d, ...shape } = t;
    raw = merge(shape, raw);
  } else if (raw.vars != null) {
    c.object(raw.vars, 'vars');
    vars = raw.vars;
  }
  for (const [k, v] of Object.entries(vars)) {
    if (v != null && !['string', 'number'].includes(typeof v)) c.fail(`vars.${k} must be a text or a number`);
  }
  const hosts0 = Array.isArray(raw.hosts) ? raw.hosts : [];
  vars = { id, name: raw.name, host: hosts0.find((h) => typeof h === 'string' && !h.startsWith('*.')), project: raw.project, ...vars };
  const { vars: _x, template: _t, ...rest } = raw;
  const a = substitute(rest, vars, c, 'the file');

  const known = new Set(['id', 'name', 'description', 'runs', 'project', 'compose_project', 'containers', 'upstream', 'hosts', 'proxy', 'sign_in', 'launcher', 'health', 'monitor', 'backup', 'catalog', 'module', 'charlie', 'notes']);
  for (const k of Object.keys(a)) if (!known.has(k)) c.fail(`unknown key "${k}" (see docs/connected-apps.md)`);

  const name = c.text(a.name, 'name', 60);
  const runs = c.oneOf(a.runs, RUNS, 'runs');
  const project = a.project == null ? null : c.match(a.project, FOLDER, 'project', 'a folder (absolute, or starting with ~)');
  const composeProject = a.compose_project == null ? null : c.match(a.compose_project, /^[a-z0-9][a-z0-9_-]*$/, 'compose_project', 'a compose project name');
  const containers = c.list(a.containers ?? [], 'containers').map((n, i) => c.match(n, NAME, `containers[${i}]`, 'a container name'));
  if (runs === 'compose' && !composeProject && !containers.length) c.fail('runs: compose needs compose_project or containers (to know which are its own)');

  const hosts = c.list(a.hosts ?? [], 'hosts').map((h, i) => c.match(typeof h === 'string' ? h.toLowerCase() : h, HOST, `hosts[${i}]`, 'a host name such as photos.example.com'));
  if (new Set(hosts).size !== hosts.length) c.fail('hosts has the same address twice');
  let upstream = null;
  if (a.upstream != null) upstream = c.match(a.upstream, UPSTREAM, 'upstream', 'host:port, or http(s)://host:port (where the proxy sends people)');
  if (hosts.length && !upstream) c.fail('upstream is needed with hosts: where the proxy sends people');

  const proxy = proxySpec(a.proxy, c, hosts);

  const groupSet = new Set(groups);
  const knownGroups = (v, w) =>
    c.list(v ?? [], w).map((g, i) => {
      if (!groupSet.has(g)) c.fail(`${w}[${i}]: "${g}" is not a group of this Berlina (groups in berlina.yaml)`);
      return g;
    });

  let signIn = { mode: 'none', groups: [], read_groups: [], two_factor: false, public: [], client: null, oidc: null };
  if (a.sign_in != null || hosts.length) {
    const s = c.object(a.sign_in ?? {}, 'sign_in');
    for (const k of Object.keys(s)) if (!['mode', 'groups', 'read_groups', 'two_factor', 'public', 'client', 'oidc'].includes(k)) c.fail(`sign_in: unknown key "${k}"`);
    const mode = c.oneOf(s.mode, SIGN_IN, 'sign_in.mode');
    const proxied = ['forward-auth', 'header'].includes(mode);
    signIn = {
      mode,
      groups: knownGroups(s.groups, 'sign_in.groups'),
      read_groups: knownGroups(s.read_groups, 'sign_in.read_groups'),
      two_factor: c.bool(s.two_factor, 'sign_in.two_factor'),
      public: c.list(s.public ?? [], 'sign_in.public').map((p, i) => c.match(p, URL_PATH, `sign_in.public[${i}]`, 'a path such as /share/')),
      client: s.client == null ? null : c.match(s.client, CLIENT, 'sign_in.client', 'an OIDC client id'),
      oidc: null,
    };
    if (proxied && !hosts.length) c.fail(`sign_in.mode ${mode} needs hosts`);
    if (signIn.public.length && !proxied) c.fail('sign_in.public only makes sense with mode forward-auth or header');
    if (signIn.read_groups.length && !proxied) c.fail('sign_in.read_groups only makes sense with mode forward-auth or header');
    const both = signIn.read_groups.filter((g) => signIn.groups.includes(g) || g === 'admins');
    if (both.length) c.fail(`sign_in.read_groups: ${both.join(', ')} already has full access (sign_in.groups, or admins)`);
    if (s.oidc != null) {
      if (mode !== 'oidc') c.fail('sign_in.oidc only makes sense with mode oidc');
      signIn.oidc = oidcClientSpec(c.object(s.oidc, 'sign_in.oidc'), c, hosts, name);
    }
  }

  // launcher: false (not on the home page), or what to show; by default the app's name and first address.
  let launcher = false;
  const firstHost = hosts.find((h) => !h.startsWith('*.'));
  if (a.launcher !== false && (a.launcher != null || firstHost)) {
    const l = a.launcher == null ? {} : c.object(a.launcher, 'launcher');
    for (const k of Object.keys(l)) if (!['name', 'description', 'url', 'groups', 'sso', 'same_tab', 'order'].includes(k)) c.fail(`launcher: unknown key "${k}"`);
    if (l.order != null && (!Number.isInteger(l.order) || l.order < 0 || l.order > 9999)) c.fail('launcher.order must be a whole number from 0 to 9999 (lower comes first)');
    const url = l.url == null ? (firstHost ? `https://${firstHost}` : null) : l.url;
    if (typeof url !== 'string' || !/^https?:\/\/[^\s"'<>]+$/.test(url)) c.fail('launcher.url must be an address (or give the app hosts)');
    launcher = {
      name: l.name == null ? name : c.text(l.name, 'launcher.name', 60),
      description: l.description == null ? (a.description == null ? '' : c.text(a.description, 'description')) : c.text(l.description, 'launcher.description'),
      url,
      groups: l.groups == null ? [...new Set(['admins', ...signIn.groups])] : knownGroups(l.groups, 'launcher.groups'),
      sso: l.sso == null ? ['oidc', 'forward-auth', 'header'].includes(signIn.mode) : c.bool(l.sso, 'launcher.sso'),
      sameTab: c.bool(l.same_tab, 'launcher.same_tab'),
      order: l.order ?? 100,
    };
  }

  // health: a path on the app (checked on its upstream, not through the proxy), false, or { path, expect }.
  let health = false;
  if (a.health !== false && (a.health != null || upstream)) {
    const h = a.health == null ? {} : typeof a.health === 'string' ? { path: a.health } : c.object(a.health, 'health');
    for (const k of Object.keys(h)) if (!['path', 'expect'].includes(k)) c.fail(`health: unknown key "${k}"`);
    if (!upstream) c.fail('health needs upstream: it is checked there');
    const expect = h.expect == null ? null : c.list(Array.isArray(h.expect) ? h.expect : [h.expect], 'health.expect');
    if (expect) for (const [i, code] of expect.entries()) if (!Number.isInteger(code) || code < 100 || code > 599) c.fail(`health.expect[${i}] must be an HTTP status such as 200`);
    health = { path: h.path == null ? '/' : c.match(h.path, URL_PATH, 'health.path', 'a path such as /health'), expect };
  }

  // monitor: false (Kuma doesn't watch it, on purpose), or { name, url, expect } instead of the one worked out
  // from hosts and health (monitorFor).
  let monitor = null;
  if (a.monitor === false) monitor = false;
  else if (a.monitor != null) {
    const mo = c.object(a.monitor, 'monitor');
    for (const k of Object.keys(mo)) if (!['name', 'url', 'expect'].includes(k)) c.fail(`monitor: unknown key "${k}"`);
    const expect = mo.expect == null ? null : c.list(Array.isArray(mo.expect) ? mo.expect : [mo.expect], 'monitor.expect');
    if (expect) for (const [i, code] of expect.entries()) if (!Number.isInteger(code) || code < 100 || code > 599) c.fail(`monitor.expect[${i}] must be an HTTP status such as 200`);
    monitor = {
      name: mo.name == null ? null : c.text(mo.name, 'monitor.name', 80),
      url: mo.url == null ? null : c.match(mo.url, /^https?:\/\/[^\s"'<>]+$/, 'monitor.url', 'an address such as https://music.example.com/rest/ping.view'),
      expect,
    };
  }

  // backup: false = nothing worth copying (a cache, a stateless tool); left out = not said yet.
  let backup = { volumes: [], paths: [], dumps: [], own: null, none: a.backup === false };
  if (a.backup != null && a.backup !== false) {
    const b = c.object(a.backup, 'backup');
    for (const k of Object.keys(b)) if (!['volumes', 'paths', 'dumps', 'own'].includes(k)) c.fail(`backup: unknown key "${k}"`);
    backup = {
      volumes: c.list(b.volumes ?? [], 'backup.volumes').map((v, i) => c.match(v, NAME, `backup.volumes[${i}]`, 'a Docker volume name')),
      paths: c.list(b.paths ?? [], 'backup.paths').map((p, i) => c.match(p, FOLDER, `backup.paths[${i}]`, 'a folder (absolute, or starting with ~)')),
      dumps: c.list(b.dumps ?? [], 'backup.dumps').map((d, i) => {
        const w = `backup.dumps[${i}]`;
        c.object(d, w);
        for (const k of Object.keys(d)) if (!['container', 'command', 'file'].includes(k)) c.fail(`${w}: unknown key "${k}"`);
        return {
          container: c.match(d.container, NAME, `${w}.container`, 'a container name'),
          command: c.text(d.command, `${w}.command`, 400),
          file: c.match(d.file, /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/, `${w}.file`, 'a file name such as db.sql'),
        };
      }),
      own: b.own == null ? null : c.text(b.own, 'backup.own', 300),
      none: false,
    };
  }

  const catalog = a.catalog == null ? null : c.match(a.catalog, ID, 'catalog', 'an app id of the catalog');
  if (catalog && catalogIds && !catalogIds.includes(catalog)) c.fail(`catalog: "${catalog}" is not in catalog/apps/`);
  const module = a.module == null ? null : c.match(a.module, ID, 'module', 'a module id');
  if (module && modules && !modules.includes(module)) c.fail(`module: "${module}" is not in modules/`);

  let charlie = null;
  if (a.charlie != null) {
    const ch = c.object(a.charlie, 'charlie');
    for (const k of Object.keys(ch)) if (!['mcp', 'agents'].includes(k)) c.fail(`charlie: unknown key "${k}"`);
    charlie = {
      mcp: c.list(ch.mcp ?? [], 'charlie.mcp').map((x, i) => {
        c.object(x, `charlie.mcp[${i}]`);
        return { name: c.match(x.name, /^[a-z][a-z0-9_-]{0,40}$/, `charlie.mcp[${i}].name`, 'a short name'), url: c.match(x.url, /^https?:\/\/[^\s"'<>]+$/, `charlie.mcp[${i}].url`, 'an address') };
      }),
      agents: c.list(ch.agents ?? [], 'charlie.agents').map((x, i) => c.text(x, `charlie.agents[${i}]`, 60)),
    };
  }

  return {
    id,
    file,
    name,
    description: a.description == null ? '' : c.text(a.description, 'description'),
    template,
    runs,
    project,
    composeProject,
    containers,
    upstream,
    hosts,
    proxy,
    signIn,
    launcher,
    health,
    monitor,
    backup,
    catalog,
    module,
    charlie,
    notes: a.notes == null ? '' : c.text(a.notes, 'notes', 600),
  };
}

// ── What the files make

/** The app's entry on Berlina's home page, as scripts/config.mjs passes it to the app (BERLINA_APPS), or null. */
export function launcherEntry(app) {
  if (!app.launcher) return null;
  const l = app.launcher;
  return { id: app.id, name: l.name, url: l.url, description: l.description, groups: l.groups, sso: l.sso, ...(l.sameTab ? { sameTab: true } : {}), order: l.order };
}

const statuses = (codes) => (codes ? codes.map(String) : ['200-299']);

/**
 * The Uptime Kuma monitor for an app: { monitor: { name, url, accepted } } or { monitor: null, why: m(…) }.
 * Worked out as its first address plus its health path, when that opens without Berlina's login (sign-in own,
 * none or oidc, or a public path); Kuma follows no redirects, so a login page would read as down. Otherwise
 * the file says where (monitor.url), or monitor: false.
 */
export function monitorFor(app) {
  if (app.monitor === false) return { monitor: null, why: m('El archivo dice monitor: false.', 'The file says monitor: false.') };
  const name = app.monitor?.name ?? app.name;
  if (app.monitor?.url) return { monitor: { name, url: app.monitor.url, accepted: statuses(app.monitor.expect ?? app.health?.expect) } };
  const host = app.hosts.find((h) => !h.startsWith('*.'));
  if (!host || !app.health) return { monitor: null, why: m('No tiene dirección o comprobación de salud: pon monitor.url.', 'It has no address or health check: set monitor.url.') };
  const path = app.health.path;
  const open = ['own', 'none', 'oidc'].includes(app.signIn.mode) || app.signIn.public.some((p) => path.startsWith(p));
  if (!open) return { monitor: null, why: m(`Su salud (${path}) está detrás del inicio de sesión de Berlina: pon monitor.url (una ruta pública) o monitor: false.`, `Its health (${path}) is behind Berlina's login: set monitor.url (a public path) or monitor: false.`) };
  return { monitor: { name, url: `https://${host}${path}`, accepted: statuses(app.monitor?.expect ?? app.health.expect) } };
}

/** A path under sign_in.public as an Authelia resource: the path and everything under it, query included. */
export function publicResource(path) {
  const esc = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return path.endsWith('/') ? `^${esc}.*$` : `^${esc}([/?].*)?$`;
}

/** The name of the OIDC authorization policy for a client (Authelia's policy names take no "-"). */
export const policyName = (client) => client.replace(/-/g, '_');

const subjectOf = (gs) => (gs.length === 1 ? `group:${gs[0]}` : gs.map((g) => [`group:${g}`]));

/**
 * What the app puts in Authelia's configuration (scripts/config.mjs), from its sign_in:
 *   forward-auth, header  access rules on its addresses: the public paths open (bypass), admins with two factors,
 *                         sign_in.groups with one (two with two_factor), sign_in.read_groups the same but only to
 *                         read (GET, HEAD, OPTIONS). Anyone else meets the final deny config.mjs adds.
 *   oidc + sign_in.oidc   an authorization policy with the same people, and the client that uses it. Its secret is
 *                         made by scripts/gen-secrets.sh (the digest Authelia reads, the plain one for the app).
 * { rules: [...], policy: { name, value } | null, client: {...} | null }
 */
export function autheliaFor(app) {
  const s = app.signIn;
  const out = { rules: [], policy: null, client: null };
  const factor = s.two_factor ? 'two_factor' : 'one_factor';
  const groups = s.groups.filter((g) => g !== 'admins');
  if (s.mode === 'forward-auth' || s.mode === 'header') {
    const domain = app.hosts.length === 1 ? app.hosts[0] : [...app.hosts];
    if (s.public.length) out.rules.push({ domain, resources: s.public.map(publicResource), policy: 'bypass' });
    out.rules.push({ domain, subject: 'group:admins', policy: 'two_factor' });
    if (groups.length) out.rules.push({ domain, subject: subjectOf(groups), policy: factor });
    if (s.read_groups.length) out.rules.push({ domain, methods: ['GET', 'HEAD', 'OPTIONS'], subject: subjectOf(s.read_groups), policy: factor });
  } else if (s.mode === 'oidc' && s.oidc) {
    const id = s.client ?? app.id;
    const name = policyName(id);
    out.policy = {
      name,
      value: {
        default_policy: 'deny',
        rules: [{ policy: 'two_factor', subject: 'group:admins' }, ...groups.map((g) => ({ policy: factor, subject: `group:${g}` }))],
      },
    };
    out.client = {
      client_id: id,
      client_name: s.oidc.name,
      public: false,
      authorization_policy: name,
      consent_mode: 'implicit',
      require_pkce: true,
      pkce_challenge_method: 'S256',
      redirect_uris: s.oidc.redirect_uris,
      scopes: s.oidc.scopes,
      response_types: ['code'],
      grant_types: ['authorization_code'],
      token_endpoint_auth_method: s.oidc.token_endpoint_auth_method,
    };
  }
  return out;
}

/** Two monitor addresses are the same one (https://a.example.com and https://a.example.com/ are). */
export function sameUrl(a, b) {
  try {
    const x = new URL(a);
    const y = new URL(b);
    const p = (u) => u.pathname.replace(/\/+$/, '');
    return x.protocol === y.protocol && x.host.toLowerCase() === y.host.toLowerCase() && p(x) === p(y) && x.search === y.search;
  } catch {
    return a === b;
  }
}

// ── Facts and checks

/** host:port of an upstream, without the scheme. */
export const hostPort = (u) => u.replace(/^https?:\/\//i, '').toLowerCase();

/** Does a host (maybe *.example.com) cover a name? */
export function hostCovers(pattern, name) {
  if (pattern === name) return true;
  if (pattern.startsWith('*.') && !name.startsWith('*.')) {
    const base = pattern.slice(2);
    return name.endsWith(`.${base}`) && !name.slice(0, -base.length - 1).includes('.');
  }
  return false;
}

/** Where the app's health is checked from the server, and through what: a probe target for scripts/apps-facts.sh. */
// Sent with the app's first address as Host, as the proxy does: WordPress, Akaunting and others answer by it.
export function healthTarget(app) {
  if (!app.health || !app.upstream) return null;
  const https = /^https:/i.test(app.upstream);
  const [host, port] = hostPort(app.upstream).split(':');
  const vhost = app.hosts.find((h) => !h.startsWith('*.'));
  let t;
  if (['host.docker.internal', 'localhost', '127.0.0.1'].includes(host)) t = { kind: 'U', target: `${https ? 'https' : 'http'}://127.0.0.1:${port}${app.health.path}` };
  else if (app.runs === 'external') t = { kind: 'U', target: `${https ? 'https' : 'http'}://${host}:${port}${app.health.path}` };
  else t = { kind: 'C', target: `${host}:${port}${app.health.path}` };
  return { ...t, key: `${t.kind} ${t.target}${vhost ? ` ${vhost}` : ''}` };
}

/** Everything scripts/apps-facts.sh should try for these apps: health on the upstream, each address through the proxy. */
export function probeTargets(apps) {
  const out = [];
  for (const a of apps) {
    const h = healthTarget(a);
    if (h) out.push(h.key);
    const host = a.hosts.find((x) => !x.startsWith('*.'));
    if (host) {
      out.push(`R ${host} /`);
      for (const p of a.signIn.public) out.push(`R ${host} ${p}`);
    }
  }
  return [...new Set(out)];
}

/** NPM's proxy hosts from `grep -H` lines of /data/nginx/proxy_host/*.conf (scripts/apps-facts.sh). */
export function parseNpm(lines) {
  const byFile = new Map();
  for (const line of lines) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const file = line.slice(0, i).replace(/^.*\//, '');
    const text = line.slice(i + 1).trim();
    if (!byFile.has(file)) byFile.set(file, { id: file.replace(/\.conf$/, ''), hosts: [], upstream: null, auth: false, scheme: 'http', locations: [], redirect: null });
    const r = byFile.get(file);
    let mm;
    if ((mm = text.match(/^server_name\s+([^;]+);/)) && !r.hosts.length) r.hosts = mm[1].trim().split(/\s+/).map((h) => h.toLowerCase());
    else if ((mm = text.match(/^set \$forward_scheme\s+(\S+?);/)) && !r._scheme) r.scheme = r._scheme = mm[1];
    else if ((mm = text.match(/^set \$server\s+"?([^";\s]+)"?;/)) && !r._server) r._server = mm[1];
    else if ((mm = text.match(/^set \$port\s+(\d+);/)) && !r._port) r._port = mm[1];
    else if ((mm = text.match(/^location\s+(\S+)/))) r.locations.push(mm[1]);
    // An address that only sends people on (advanced config: location / { return 301 https://other$request_uri; })
    if ((mm = text.match(/^location\s+\/\s*\{\s*return\s+30[1278]\s+(\S+?);/)) && !r.redirect) r.redirect = mm[1];
    if (/authelia/i.test(text)) r.auth = true;
  }
  return [...byFile.values()].map(({ _scheme, _server, _port, ...r }) => ({ ...r, upstream: _server && _port ? `${_server}:${_port}`.toLowerCase() : null }));
}

/**
 * The routes in a Caddyfile written by scripts/config.mjs: one block per site, hosts first, its upstream the first
 * reverse_proxy in it. The sign-in addresses (any reverse_proxy to authelia) are left out; forward_auth anywhere in
 * a site means Berlina's login is in front; a site that only redirects has redirect.
 */
export function parseCaddy(text) {
  const routes = [];
  let cur = null;
  let depth = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (depth === 0 && line.endsWith('{') && line !== '{') {
      const hosts = line.slice(0, -1).split(/[,\s]+/).filter(Boolean).map((h) => h.replace(/^https?:\/\//, '').toLowerCase());
      cur = { id: hosts[0], hosts, upstream: null, auth: false, locations: [], redirect: null, own: false };
      depth = 1;
      continue;
    }
    if (line === '{' && depth === 0) {
      depth = 1; // the global options block
      cur = null;
      continue;
    }
    if (cur) {
      let mm;
      if ((mm = line.match(/^reverse_proxy\s+(\S+)/)) && mm[1] !== '{') {
        const up = mm[1].toLowerCase();
        if (up.startsWith('authelia:')) cur.own = true; // a sign-in address (its theme comes from app:8400 first)
        else if (!cur.upstream) cur.upstream = up;
      }
      if (/^forward_auth\b/.test(line)) cur.auth = true;
      if ((mm = line.match(/^redir\s+(\S+)/)) && !cur.redirect) cur.redirect = mm[1].replace(/\{uri\}$/, '$request_uri');
    }
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
    if (depth === 0) {
      if (cur && !cur.own && (cur.upstream || cur.redirect)) {
        const { own: _o, ...r } = cur;
        routes.push(r);
      }
      cur = null;
    }
  }
  return routes;
}

/** Authelia's rules and clients from its generated configuration (already parsed). */
export function autheliaFacts(conf) {
  const rules = (conf?.access_control?.rules ?? []).map((r) => ({
    domains: [].concat(r.domain ?? []).map((d) => String(d).toLowerCase()),
    policy: r.policy,
    subjects: [].concat(r.subject ?? []).flat().map(String),
    resources: [].concat(r.resources ?? []).map(String),
  }));
  const oidc = conf?.identity_providers?.oidc ?? {};
  const policies = oidc.authorization_policies ?? {};
  const clients = (oidc.clients ?? []).map((cl) => ({
    id: cl.client_id,
    policy: cl.authorization_policy,
    redirects: (cl.redirect_uris ?? []).map(String),
    subjects: (policies[cl.authorization_policy]?.rules ?? []).flatMap((r) => [].concat(r.subject ?? []).flat().map(String)),
  }));
  return { rules, clients };
}

function probeOk(p, expect) {
  if (!p) return false;
  const code = Number(p.code);
  if (expect) return expect.includes(code);
  return code >= 200 && code < 400 ? true : code === 401;
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/**
 * How far Berlina already looks after one app. ctx: { launcher, routes, proxyType, probes (Map "K target" ->
 * {code, location}), monitors, authelia, signInHosts, modulesOn, containers, ips (Map ip -> container),
 * backup: { on (Berlina's nightly copy is set up), apps (parseBackupStatus: Map id -> its last copy, or null when
 * unreadable), now (ms, for tests) } };
 * any fact can be null when it couldn't be read (then that step is "unknown").
 * Returns { level, steps: [{ step, state: ok|na|missing|unknown, notes: [m(es, en)] }] }.
 */
export function evaluate(app, ctx) {
  const steps = [];
  const add = (step, state, ...notes) => steps.push({ step, state, notes });
  const host = app.hosts.find((h) => !h.startsWith('*.'));

  // 1 link
  if (!app.launcher) add('link', 'na');
  else {
    const want = hostOf(app.launcher.url);
    const found = (ctx.launcher ?? []).some((l) => hostOf(l.url) === want || app.hosts.some((h) => hostCovers(h, hostOf(l.url))));
    if (found) add('link', 'ok');
    else add('link', 'missing', m(`No está en la página de inicio de Berlina (${app.launcher.url}).`, `Not on Berlina's home page (${app.launcher.url}).`));
  }

  // 2 published
  let route = null;
  const hostRoutes = new Map();
  if (!app.hosts.length) add('published', 'na');
  else if (!ctx.routes) add('published', 'unknown', m('No se pudieron leer las rutas del proxy.', "Couldn't read the proxy's routes."));
  else {
    const notes = [];
    for (const h of app.hosts) {
      const r = ctx.routes.find((x) => x.hosts.includes(h)) ?? ctx.routes.find((x) => x.hosts.some((p) => hostCovers(p, h)));
      if (!r) {
        notes.push(m(`${h}: el proxy no tiene ruta.`, `${h}: the proxy has no route.`));
        continue;
      }
      if (r.redirect) {
        const to = hostOf(r.redirect.replace(/\$\w+/g, ''));
        if (!app.hosts.includes(to)) notes.push(m(`${h}: el proxy la redirige a ${r.redirect}, fuera de esta app.`, `${h}: the proxy redirects it to ${r.redirect}, outside this app.`));
        continue;
      }
      route ??= r;
      hostRoutes.set(h, r);
      if (app.upstream && r.upstream && !sameUpstream(r.upstream, app.upstream, ctx.ips)) {
        notes.push(m(`${h}: el proxy la envía a ${r.upstream}; el archivo dice ${hostPort(app.upstream)}.`, `${h}: the proxy sends it to ${r.upstream}; the file says ${hostPort(app.upstream)}.`));
      }
    }
    const p = host && ctx.probes?.get(`R ${host} /`);
    if (host && ctx.probes && (!p || p.code === '000' || Number(p.code) >= 500)) {
      notes.push(m(`https://${host}/ no responde (${p ? p.code : 'sin prueba'}).`, `https://${host}/ doesn't answer (${p ? p.code : 'not tried'}).`));
    }
    add('published', notes.length ? 'missing' : 'ok', ...notes);
  }

  // 3 watched
  {
    const notes = [];
    const unk = [];
    const claims = app.composeProject || app.containers.length;
    if (claims && !ctx.containers) unk.push(m('No se pudo ver qué contenedores corren.', "Couldn't see which containers run."));
    else if (claims) {
      const mine = ownContainers(app, ctx.containers);
      const down = mine.filter((x) => x.state !== 'running').map((x) => x.name);
      if (down.length) notes.push(m(`Contenedores parados: ${down.join(', ')}.`, `Stopped containers: ${down.join(', ')}.`));
      if (!mine.length) notes.push(m('No hay ningún contenedor suyo en este servidor.', 'None of its containers is on this server.'));
    }
    const t = healthTarget(app);
    if (t && !ctx.probes) unk.push(m('No se probó su salud.', 'Its health was not tried.'));
    else if (t) {
      const p = ctx.probes.get(t.key);
      if (!probeOk(p, app.health.expect)) notes.push(m(`La comprobación de salud falla: ${t.target} → ${p ? p.code : 'sin respuesta'}.`, `The health check fails: ${t.target} → ${p ? p.code : 'no answer'}.`));
    }
    const mineNames = ctx.containers ? ownContainers(app, ctx.containers).map((x) => x.name) : [];
    const isKuma = ctx.containers ? ownContainers(app, ctx.containers).some((x) => /uptime-kuma/.test(x.image ?? '')) : false;
    if (isKuma) notes.push(info('Kuma no puede vigilarse a sí misma: añade una comprobación desde fuera.', "Kuma can't watch itself: add a check from outside."));
    else if (app.monitor === false) notes.push(info('Kuma no la vigila: el archivo dice monitor: false.', "Kuma doesn't watch it: the file says monitor: false."));
    else if (app.hosts.length || app.upstream) {
      if (ctx.monitors == null) unk.push(m('No se pudieron leer los monitores de Uptime Kuma.', "Couldn't read Uptime Kuma's monitors."));
      else if (!ctx.monitors.some((mo) => monitorCovers(mo, app, ctx.ips, mineNames))) {
        const mf = monitorFor(app);
        notes.push(mf.monitor ? m(`Uptime Kuma no la vigila (se añadirá: ${mf.monitor.url}).`, `Uptime Kuma doesn't check it (it will get: ${mf.monitor.url}).`) : m(`Uptime Kuma no la vigila. ${mf.why.es}`, `Uptime Kuma doesn't check it. ${mf.why.en}`));
      }
    }
    const nothing = !claims && !t && !app.hosts.length && !app.upstream;
    const blocking = notes.filter((n) => !n.info);
    add('watched', nothing ? 'na' : blocking.length ? 'missing' : unk.length ? 'unknown' : 'ok', ...notes, ...unk);
  }

  // 4 protected: sign-in as the file says, and in Berlina's nightly copy
  {
    const notes = [];
    let unknown = false;
    const mode = app.signIn.mode;
    if (mode === 'forward-auth' || mode === 'header') {
      for (const [h, r] of hostRoutes) if (!r.auth) notes.push(m(`El proxy no pone el inicio de sesión de Berlina delante de ${h}.`, `The proxy doesn't put Berlina's login in front of ${h}.`));
      if (!ctx.authelia) unknown = true;
      else {
        const rules = ctx.authelia.rules.filter((r) => r.policy !== 'deny' && r.domains.some((d) => app.hosts.some((h) => hostCovers(d, h) || d === h)));
        if (!rules.length) notes.push(m(`Authelia no tiene reglas para ${host}.`, `Authelia has no rules for ${host}.`));
        const subjects = new Set(rules.flatMap((r) => r.subjects));
        const missingGroups = app.signIn.groups.filter((g) => g !== 'admins' && !subjects.has(`group:${g}`));
        if (rules.length && missingGroups.length) notes.push(m(`Las reglas de Authelia no dejan entrar a: ${missingGroups.join(', ')}.`, `Authelia's rules don't let in: ${missingGroups.join(', ')}.`));
      }
      if (host && ctx.probes) {
        const p = ctx.probes.get(`R ${host} /`);
        const toLogin = p && (p.code === '401' || (ctx.signInHosts ?? []).includes(hostOf(p.location)));
        const elsewhere = p && /^30[1278]$/.test(p.code) && hostOf(p.location) && hostOf(p.location) !== host;
        if (p && p.code !== '000' && Number(p.code) < 500 && !toLogin && !elsewhere) notes.push(m(`https://${host}/ abre sin pedir el inicio de sesión de Berlina (${p.code}).`, `https://${host}/ opens without Berlina's login (${p.code}).`));
        for (const path of app.signIn.public) {
          const q = ctx.probes.get(`R ${host} ${path}`);
          if (q && (q.code === '401' || (ctx.signInHosts ?? []).includes(hostOf(q.location)))) notes.push(m(`${path} debería abrir sin inicio de sesión, pero lo pide.`, `${path} should open without logging in, but asks for it.`));
        }
      }
    } else if (mode === 'oidc') {
      if (!ctx.authelia) unknown = true;
      else {
        const cl = ctx.authelia.clients.find((x) => (app.signIn.client && x.id === app.signIn.client) || x.redirects.some((u) => app.hosts.some((h) => hostCovers(h, hostOf(u)))));
        if (!cl) notes.push(m('Authelia no tiene un cliente OIDC para ella.', 'Authelia has no OIDC client for it.'));
        else {
          const missingGroups = app.signIn.groups.filter((g) => g !== 'admins' && !cl.subjects.includes(`group:${g}`));
          if (cl.subjects.length && missingGroups.length) notes.push(m(`La política OIDC de «${cl.id}» no deja entrar a: ${missingGroups.join(', ')}.`, `OIDC client "${cl.id}"'s policy doesn't let in: ${missingGroups.join(', ')}.`));
        }
      }
    }
    const declared = app.backup.volumes.length + app.backup.paths.length + app.backup.dumps.length > 0;
    const moduleOn = app.module && ctx.modulesOn?.includes(app.module);
    if (!moduleOn && !app.backup.none) {
      if (!declared && !app.backup.own) notes.push(m('El archivo no dice qué copiar (backup).', "The file doesn't say what to copy (backup)."));
      else if (!declared) notes.push(m('El archivo solo dice cómo se copia por su cuenta: di qué copiar (backup.volumes, paths o dumps) para la copia de Berlina.', "The file only says how it's copied on its own: say what to copy (backup.volumes, paths or dumps) for Berlina's copy."));
      else notes.push(...backupNotes(app.id, ctx.backup));
      if (app.backup.own) notes.push(info(`Hoy se copia por su cuenta: ${app.backup.own}`, `Copied on its own today: ${app.backup.own}`));
    }
    const blocking = notes.filter((n) => !n.info);
    if (unknown) notes.push(m("No se pudo leer la configuración de Authelia (authelia/generated/configuration.yml).", "Couldn't read Authelia's configuration (authelia/generated/configuration.yml)."));
    add('protected', blocking.length ? 'missing' : unknown ? 'unknown' : 'ok', ...notes);
  }

  // 5 managed
  if (app.module && ctx.modulesOn?.includes(app.module)) add('managed', 'ok');
  else if (app.module) add('managed', 'missing', m(`Existe el módulo «${app.module}»: falta pasarla a él con sus datos.`, `Module "${app.module}" exists: move it there with its data.`));
  else add('managed', 'missing', m('Berlina aún no tiene un módulo para ella.', 'Berlina has no module for it yet.'));

  let level = 0;
  for (const s of steps) {
    if (s.state === 'ok' || s.state === 'na') level++;
    else break;
  }
  return { level, steps };
}

// Berlina's nightly copy and an app: a copy that worked in the last two days counts.
function backupNotes(id, b) {
  if (!b?.on) return [m('La copia nocturna de Berlina no está configurada (backup en berlina.yaml).', "Berlina's nightly copy isn't set up (backup in berlina.yaml).")];
  if (b.apps == null) return [m('No se pudo leer cómo fue la última copia (status/apps-backup.tsv).', "Couldn't read how the last copy went (status/apps-backup.tsv).")];
  const last = b.apps.get(id);
  if (!last) return [m('Aún no está en ninguna copia: entra en la próxima copia nocturna.', "Not in any copy yet: the next nightly copy takes it.")];
  const notes = [];
  if (last.state !== 'ok') notes.push(m(`La última copia falló en parte: ${last.message}`, `The last copy partly failed: ${last.message}`));
  const age = last.lastOk ? ((b.now ?? Date.now()) - Date.parse(last.lastOk)) / 86400000 : Infinity;
  if (!(age <= 2)) notes.push(m(last.lastOk ? `Su última copia buena es del ${last.lastOk.slice(0, 10)}.` : 'Ninguna copia suya ha salido bien todavía.', last.lastOk ? `Its last good copy is from ${last.lastOk.slice(0, 10)}.` : 'No copy of it has worked yet.'));
  else if (last.state !== 'ok') notes.push(info(`Última copia buena: ${last.lastOk.slice(0, 10)}.`, `Last good copy: ${last.lastOk.slice(0, 10)}.`));
  return notes;
}

/**
 * What Berlina's nightly copy takes from each app, as rows (scripts/apps-backup-plan.mjs prints them tab-separated):
 * ['app', id], ['volume', id, volume], ['path', id, path], ['dump', id, container, file, command in base64].
 * Left out: backup: false, nothing named, and apps a module that is on runs (the module's own backup has them).
 */
export function backupPlan(apps, modulesOn = []) {
  const rows = [];
  for (const a of apps) {
    const b = a.backup;
    if (b.none || (a.module && modulesOn.includes(a.module))) continue;
    if (!b.volumes.length && !b.paths.length && !b.dumps.length) continue;
    rows.push(['app', a.id]);
    for (const v of b.volumes) rows.push(['volume', a.id, v]);
    for (const p of b.paths) rows.push(['path', a.id, p]);
    for (const d of b.dumps) rows.push(['dump', a.id, d.container, d.file, Buffer.from(d.command).toString('base64')]);
  }
  return rows;
}

/** status/apps-backup.tsv (id, last good copy, ok|partial|failed, what went wrong) → Map id -> { lastOk, state, message }. */
export function parseBackupStatus(text) {
  const apps = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const [id, lastOk, state, message] = line.split('\t');
    if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id) || !['ok', 'partial', 'failed'].includes(state)) continue;
    apps.set(id, { lastOk: /^\d{4}-\d\d-\d\dT/.test(lastOk ?? '') ? lastOk : null, state, message: message ?? '' });
  }
  return apps;
}

function sameUpstream(routeUp, fileUp, ips) {
  const a = hostPort(routeUp);
  const b = hostPort(fileUp);
  if (a === b) return true;
  const [ah, ap] = a.split(':');
  const [bh, bp] = b.split(':');
  if (ap !== bp) return false;
  return ips?.get(ah) === bh || ips?.get(bh) === ah;
}

export function monitorCovers(mo, app, ips, mine = []) {
  const h = hostOf(mo.url);
  if (h && app.hosts.some((x) => hostCovers(x, h))) return true;
  // A monitor on one of the app's containers by its address (e.g. http://10.0.0.2:81/api/).
  if (mine.includes(ips?.get(h || mo.hostname))) return true;
  if (!app.upstream) return false;
  const [uh, up] = hostPort(app.upstream).split(':');
  let port = '';
  try {
    port = new URL(mo.url).port;
  } catch {
    port = mo.port ?? '';
  }
  const mh = h || mo.hostname;
  if (!mh || String(port || mo.port) !== up) return false;
  return mh === uh || ips?.get(mh) === uh;
}

/** The containers an app claims: its compose project's and the ones it names. */
export function ownContainers(app, containers) {
  return containers.filter((x) => (app.composeProject && x.project === app.composeProject) || app.containers.includes(x.name));
}
