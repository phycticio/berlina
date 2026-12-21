#!/usr/bin/env node
// berlina apps check: for each connected app (apps.d/<id>.yaml next to berlina.yaml, scripts/apps.mjs), how far
// Berlina already looks after it (levels 1–5) and what's missing; then what on the server no file describes yet.
// Read-only: it changes nothing anywhere.
//
//   node scripts/apps-check.mjs [--settings berlina.yaml] [--apps DIR] [--json] [--all] [--lang es|en]
//                               [--ssh HOST | --local | --facts FILE|- | --no-probe] [--targets]
//
// Facts come from scripts/apps-facts.sh: over ssh to server.ssh when berlina.yaml has one (where the project is
// edited), --local on the server itself, or --facts with its output (bin/berlina runs it on the host and passes
// it in, since the server has no Node of its own). --targets prints what that script should probe, and stops.
// Exits 1 when a file has a problem.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEVELS, autheliaFacts, evaluate, hostCovers, loadApps, monitorCovers, ownContainers, parseBackupStatus, parseCaddy, parseNpm, probeTargets } from './apps.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let YAML;
for (const base of [join(root, 'app', 'package.json'), '/app/package.json']) {
  try {
    YAML = createRequire(base)('yaml');
    break;
  } catch {
    // try the next place
  }
}
if (!YAML) die('the yaml package is missing: run "npm install" in app/ first');

function die(msg) {
  console.error(`[apps] ${msg}`);
  process.exit(2);
}

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  if (!argv[i + 1]) die(`${name} needs a value`);
  return argv[i + 1];
};
const settings = opt('--settings') ?? join(root, 'berlina.yaml');
if (!existsSync(settings)) die(`${settings} not found`);
const cfg = YAML.parse(readFileSync(settings, 'utf8')) ?? {};
const appsDir = opt('--apps') ?? join(dirname(settings), 'apps.d');
const envLang = (process.env.BERLINA_LANG || process.env.LANG || '').slice(0, 2);
const lang = opt('--lang') ?? (['es', 'en'].includes(envLang) ? envLang : cfg.site?.language === 'es' ? 'es' : 'en');
const L = (es, en) => (lang === 'es' ? es : en);
const say = (msg) => msg[lang];

// ── The files
const groups = [...new Set(['admins', 'family', ...(Array.isArray(cfg.groups) ? cfg.groups : [])])];
const catalogIds = existsSync(join(root, 'catalog', 'apps')) ? readdirSync(join(root, 'catalog', 'apps')).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -5)) : null;
const modules = readdirSync(join(root, 'modules')).filter((d) => existsSync(join(root, 'modules', d, 'module.mjs')));
const { apps, problems } = loadApps(appsDir, { YAML, templatesDir: join(root, 'connect', 'templates'), groups, catalogIds, modules });

const targets = probeTargets(apps);
if (flag('--targets')) {
  for (const t of targets) console.log(t);
  process.exit(0);
}

// ── The facts
let factsText = null;
const factsScript = join(root, 'scripts', 'apps-facts.sh');
// Where `berlina backup` says how each app's copy went (server.control_dir/status).
const statusArgs = typeof cfg.server?.control_dir === 'string' ? ['--status', `${cfg.server.control_dir.replace(/\/+$/, '')}/status`] : [];
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
let where = hostname();
if (opt('--facts')) {
  const f = opt('--facts');
  factsText = readFileSync(f === '-' ? 0 : f, 'utf8');
} else if (!flag('--no-probe')) {
  const ssh = opt('--ssh') ?? (flag('--local') ? null : cfg.server?.ssh ?? null);
  const run = ssh
    ? spawnSync('ssh', ['-o', 'BatchMode=yes', ssh, `bash -s -- ${[...statusArgs, ...targets].map(shq).join(' ')}`], { input: readFileSync(factsScript), encoding: 'utf8', maxBuffer: 64 << 20, timeout: 600_000 })
    : spawnSync('bash', [factsScript, ...statusArgs, ...targets], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 600_000 });
  if (run.status !== 0) die(`couldn't read the server's facts${ssh ? ` over ssh (${ssh})` : ''}: ${(run.stderr || run.error?.message || '').trim().split('\n').pop()}`);
  factsText = run.stdout;
  if (ssh) where = ssh;
}

const facts = { containers: null, proxyType: null, npm: [], monitors: null, probes: null, appBackups: null };
if (factsText != null) {
  facts.containers = [];
  facts.probes = new Map();
  let kuma = 'ok';
  const backupLines = [];
  let backupState = null;
  for (const line of factsText.split('\n')) {
    const [kind, ...f] = line.split('\t');
    if (kind === 'container') {
      const [name, state, project, ips, image] = f;
      facts.containers.push({ name, state, project: project === '<no value>' ? '' : project, ips: (ips || '').trim().split(/\s+/).filter(Boolean), image });
    } else if (kind === 'proxy') facts.proxyType = f[0];
    else if (kind === 'npm') facts.npm.push(f.join('\t'));
    else if (kind === 'monitor') {
      facts.monitors ??= [];
      const [type, active, url, host, port] = f;
      if (active === '1' && type !== 'group') facts.monitors.push({ type, url, hostname: host, port });
    } else if (kind === 'kuma') kuma = f[0];
    else if (kind === 'probe') {
      const [k, target, code, location] = f;
      facts.probes.set(`${k} ${target}`, { code, location: location ?? '' });
    } else if (kind === 'appbackup') backupLines.push(f.join('\t'));
    else if (kind === 'appbackups') backupState = f[0];
  }
  // No status file yet: no app has been copied (an empty map); unreadable, or not asked: unknown (null).
  if (backupLines.length || backupState === 'none') facts.appBackups = parseBackupStatus(backupLines.join('\n'));
  if (kuma === 'none') facts.monitors = [];
  else if (kuma === 'unreadable') facts.monitors = null;
  else facts.monitors ??= [];
}

const ips = new Map();
for (const c of facts.containers ?? []) for (const ip of c.ips) ips.set(ip, c.name);

let routes = null;
const proxyType = facts.proxyType ?? cfg.proxy?.type ?? 'none';
if (proxyType === 'npm' && factsText != null) routes = parseNpm(facts.npm);
else if (proxyType === 'caddy') {
  const f = join(root, 'caddy', 'generated', 'Caddyfile');
  if (existsSync(f)) routes = parseCaddy(readFileSync(f, 'utf8'));
} else if (factsText != null) routes = [];

let authelia = null;
const autheliaFile = join(root, 'authelia', 'generated', 'configuration.yml');
if (existsSync(autheliaFile)) {
  try {
    authelia = autheliaFacts(YAML.parse(readFileSync(autheliaFile, 'utf8'), { logLevel: 'error' }));
  } catch {
    authelia = null;
  }
}

const signIn = Array.isArray(cfg.site?.sign_in) ? cfg.site.sign_in : [];
const signInHosts = signIn.map((s) => {
  try {
    return new URL(s.url).hostname;
  } catch {
    return '';
  }
});
const siteHost = (() => {
  try {
    return new URL(cfg.site?.url).hostname;
  } catch {
    return '';
  }
})();
// The home page as Berlina last rendered it (compose.override.yaml, which config.mjs writes: berlina.yaml's
// launcher plus the connected apps'); read for BERLINA_APPS only, never printed. Else berlina.yaml's launcher.
const launcherNow = (() => {
  const f = join(root, 'compose.override.yaml');
  try {
    const apps = JSON.parse(YAML.parse(readFileSync(f, 'utf8'))?.services?.app?.environment?.BERLINA_APPS ?? 'null');
    if (Array.isArray(apps)) return apps;
  } catch {
    // not rendered yet, or unreadable
  }
  return Array.isArray(cfg.launcher) ? cfg.launcher : [];
})();
const ctx = {
  launcher: launcherNow,
  routes,
  proxyType,
  probes: facts.probes,
  monitors: facts.monitors,
  authelia,
  signInHosts,
  modulesOn: Object.keys(cfg.modules ?? {}),
  backup: { on: cfg.backup?.repository != null, apps: facts.appBackups },
  containers: facts.containers,
  ips,
};

// ── Results
const results = apps.map((a) => ({ app: a, ...evaluate(a, ctx) }));

// What runs is what counts: a stopped container no file claims (a stack switched off on purpose) is only listed.
// A stopped container an app claims shows up under that app.
const coverage = (() => {
  if (!facts.containers) return null;
  const all = facts.containers.filter((c) => c.state === 'running');
  const berlina = all.filter((c) => c.project === 'berlina');
  const claimed = new Set();
  for (const a of apps) for (const c of ownContainers(a, all)) claimed.add(c.name);
  for (const c of berlina) claimed.delete(c.name);
  const group = (list) => {
    const out = {};
    for (const c of list) (out[c.project || c.name] ??= []).push(c.name);
    return out;
  };
  const claimedAny = new Set(apps.flatMap((a) => ownContainers(a, facts.containers).map((c) => c.name)));
  const stopped = facts.containers.filter((c) => c.state !== 'running' && c.project !== 'berlina' && !claimedAny.has(c.name));
  return { total: all.length, berlina: berlina.length, claimed: claimed.size, loose: group(all.filter((c) => c.project !== 'berlina' && !claimed.has(c.name))), stopped: group(stopped) };
})();

const looseRoutes = (routes ?? [])
  .filter((r) => !r.hosts.some((h) => h === siteHost || signInHosts.includes(h) || apps.some((a) => a.hosts.some((x) => x === h || hostCovers(h, x) || hostCovers(x, h)))))
  .map((r) => ({ id: r.id, hosts: r.hosts, upstream: r.upstream }));

// Kuma may watch anything, in Berlina or not (another server's site, say): these are listed, not a problem.
const looseMonitors = (facts.monitors ?? []).filter((mo) => {
  let h = '';
  try {
    h = new URL(mo.url).hostname;
  } catch {
    h = mo.hostname;
  }
  if (!h || mo.type === 'push') return false;
  return !apps.some((a) => monitorCovers(mo, a, ips, facts.containers ? ownContainers(a, facts.containers).map((c) => c.name) : [])) && !(h === siteHost || signInHosts.includes(h));
});

if (flag('--json')) {
  console.log(
    JSON.stringify(
      {
        server: where,
        apps: results.map((r) => ({ id: r.app.id, name: r.app.name, template: r.app.template, level: r.level, steps: r.steps.map((s) => ({ step: s.step, state: s.state, notes: s.notes.map(say) })) })),
        coverage,
        loose_routes: looseRoutes,
        other_monitors: looseMonitors.map((x) => x.url || x.hostname),
        problems,
      },
      null,
      2,
    ),
  );
  process.exit(problems.length ? 1 : 0);
}

const tty = process.stdout.isTTY;
const B = tty ? '\x1b[1m' : '';
const D = tty ? '\x1b[2m' : '';
const O = tty ? '\x1b[33m' : '';
const N = tty ? '\x1b[0m' : '';
const STEP = { link: L('enlace', 'link'), published: L('publicada', 'published'), watched: L('vigilada', 'watched'), protected: L('protegida y copiada', 'protected and copied'), managed: L('gestionada', 'managed') };
const today = new Date().toLocaleDateString(lang === 'es' ? 'es-ES' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

console.log(`${B}${L('Apps conectadas', 'Connected apps')} · ${where} · ${today}${N}`);
console.log(`${D}${L('Niveles: 1 enlace · 2 publicada · 3 vigilada · 4 protegida y copiada · 5 gestionada.  ✗ falta · ? no se pudo ver · · para saber', 'Levels: 1 link · 2 published · 3 watched · 4 protected and copied · 5 managed.  ✗ missing · ? couldn\'t tell · · for information')}${N}`);
if (!factsText) console.log(`${O}${L('Sin datos del servidor (--no-probe): solo se comprueban los archivos.', 'No facts from the server (--no-probe): only the files are checked.')}${N}`);
console.log('');
const width = Math.max(4, ...apps.map((a) => a.id.length));
for (const r of results.sort((x, y) => y.level - x.level || x.app.id.localeCompare(y.app.id))) {
  const bar = LEVELS.map((_, i) => (i < r.level ? '■' : '□')).join('');
  console.log(`  ${bar} ${r.level}  ${B}${r.app.id.padEnd(width)}${N}  ${r.app.name}${r.app.template ? `${D} (${r.app.template})${N}` : ''}`);
  for (const s of r.steps) {
    if (s.step === 'managed' && !r.app.module && !flag('--all')) continue;
    for (const n of s.notes) {
      const mark = n.info ? '·' : s.state === 'unknown' ? '?' : '✗';
      console.log(`        ${mark} ${STEP[s.step]}: ${say(n)}`);
    }
  }
}
if (!apps.length) console.log(`  ${L(`No hay archivos en ${appsDir}.`, `No files in ${appsDir}.`)}`);

console.log('');
if (coverage) {
  const known = coverage.berlina + coverage.claimed;
  const pct = coverage.total ? Math.round((known / coverage.total) * 100) : 100;
  console.log(
    `${B}${L(`Berlina conoce ${known} de ${coverage.total} contenedores (${pct}%)`, `Berlina knows ${known} of ${coverage.total} containers (${pct}%)`)}${N}: ${L(`${coverage.berlina} suyos, ${coverage.claimed} de ${apps.length} apps conectadas`, `${coverage.berlina} its own, ${coverage.claimed} in ${apps.length} connected apps`)}.`,
  );
  const loose = Object.entries(coverage.loose);
  if (loose.length) console.log(`  ✗ ${L('Corren sin archivo', 'Running with no file')}: ${loose.map(([p, n]) => `${p} (${n.length})`).join(', ')}`);
  const stopped = Object.entries(coverage.stopped);
  if (stopped.length) console.log(`  · ${L('Parados, sin archivo', 'Stopped, with no file')}: ${stopped.map(([p, n]) => `${p} (${n.length})`).join(', ')}`);
}
if (looseRoutes.length) console.log(`  ✗ ${L('Direcciones del proxy sin archivo', 'Proxy addresses with no file')}: ${looseRoutes.map((r) => `${r.hosts[0]} → ${r.upstream ?? '?'}`).join(', ')}`);
if (looseMonitors.length) console.log(`  · ${L('Kuma también vigila', 'Kuma also watches')}: ${looseMonitors.map((x) => x.url || x.hostname).join(', ')}`);
if (!authelia) console.log(`  ${O}${L('Sin authelia/generated/configuration.yml: el inicio de sesión no se comprobó (ejecuta scripts/config.mjs).', 'No authelia/generated/configuration.yml: sign-in was not checked (run scripts/config.mjs).')}${N}`);
console.log(`  ${L('Apps por nivel', 'Apps by level')}: ${[0, 1, 2, 3, 4, 5].map((l) => `${l}: ${results.filter((r) => r.level === l).length}`).join(' · ')}`);

if (problems.length) {
  console.log('');
  console.log(`${B}${L('Archivos con problemas (no se han tenido en cuenta)', 'Files with problems (left out)')}${N}`);
  for (const p of problems) console.log(`  ✗ ${p}`);
  process.exit(1);
}
