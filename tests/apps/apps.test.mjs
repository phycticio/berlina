// Connected apps (scripts/apps.mjs): the files, the templates, the proxy parsers and the levels.
//   node --test tests/apps/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, hostCovers, launcherEntry, loadApps, monitorCovers, monitorFor, parseCaddy, parseNpm, probeTargets, autheliaFacts, sameUrl } from '../../scripts/apps.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const YAML = createRequire(join(root, 'app', 'package.json'))('yaml');
const templatesDir = join(root, 'connect', 'templates');
const opts = { YAML, templatesDir, groups: ['admins', 'family', 'jellyfin'], catalogIds: ['jellyfin', 'navidrome'], modules: ['kuma', 'charlie', 'immich'] };

function dirWith(files) {
  const d = mkdtempSync(join(tmpdir(), 'apps-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(d, name), text);
  return d;
}

test('the examples in connect/examples load, and the template fills in a Bari site', () => {
  const { apps, problems } = loadApps(join(root, 'connect', 'examples'), opts);
  assert.deepEqual(problems, []);
  assert.deepEqual(apps.map((a) => a.id), ['jellyfin', 'navidrome', 'shop']);
  const shop = apps.find((a) => a.id === 'shop');
  assert.equal(shop.template, 'wordpress-bari');
  assert.equal(shop.upstream, 'shop_server:80');
  assert.equal(shop.composeProject, 'shopexamplecom');
  assert.equal(shop.launcher, false);
  assert.equal(shop.signIn.mode, 'own');
  assert.deepEqual(shop.backup.paths, ['/srv/shop.example.com/app']);
  assert.equal(shop.backup.dumps[0].container, 'shop_db');
  const nav = apps.find((a) => a.id === 'navidrome');
  assert.deepEqual(nav.launcher, { name: 'Navidrome', description: 'Music library and playlists', url: 'https://music.example.com', groups: ['admins', 'family'], sso: true, sameTab: false, order: 100 });
});

test('a bad file is a problem naming the file and field, and the others still load', () => {
  const d = dirWith({
    'good.yaml': 'name: Good\nruns: external\nupstream: https://nas.lan:5001\nhosts: [nas.example.com]\nsign_in: { mode: own }\n',
    'bad.yaml': 'name: Bad\nruns: compose\n',
    'typo.yaml': 'name: Typo\nruns: host\nhostz: [a.example.com]\n',
    'group.yaml': 'name: G\nruns: host\nupstream: localhost:1\nhosts: [g.example.com]\nsign_in: { mode: header, groups: [nobody] }\n',
    'Upper.yaml': 'name: U\nruns: host\n',
    'tpl.yaml': 'template: wordpress-bari\nname: T\nproject: /srv/t\nhosts: [t.example.com]\nvars: { stack: t }\n',
    'twice.yaml': 'name: Twice\nruns: external\nupstream: https://nas.lan:5001\nhosts: [nas.example.com]\nsign_in: { mode: own }\n',
  });
  const { apps, problems } = loadApps(d, opts);
  assert.deepEqual(apps.map((a) => a.id).sort(), ['good', 'twice']);
  const text = problems.join('\n');
  assert.match(text, /bad\.yaml: runs: compose needs compose_project or containers/);
  assert.match(text, /typo\.yaml: unknown key "hostz"/);
  assert.match(text, /group\.yaml: sign_in\.groups\[0\]: "nobody" is not a group/);
  assert.match(text, /Upper\.yaml: the file name must be the app id/);
  assert.match(text, /tpl\.yaml: .*\$\{compose_project\}, which has no value: set vars\.compose_project/);
  assert.match(text, /twice\.yaml: nas\.example\.com is already in good\.yaml/);
});

test('templates: the site overrides, lists replace, unknown vars are refused', () => {
  const d = dirWith({
    'a.yaml': 'template: wordpress-bari\nname: A\nproject: /srv/a\nhosts: [a.example.com]\nvars: { stack: a, compose_project: a }\nupstream: host.docker.internal:8810\nbackup: { paths: [/srv/a/app/web/app/uploads] }\n',
    'b.yaml': 'template: wordpress-bari\nname: B\nproject: /srv/b\nvars: { stack: b, compose_project: b, colour: red }\n',
  });
  const { apps, problems } = loadApps(d, opts);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].upstream, 'host.docker.internal:8810');
  assert.deepEqual(apps[0].backup.paths, ['/srv/a/app/web/app/uploads']);
  assert.equal(apps[0].backup.dumps.length, 1, 'mappings merge: the dump stays');
  assert.match(problems[0], /b\.yaml: vars\.colour: template wordpress-bari has no such value/);
});

test('hostCovers: exact names and one level of wildcard', () => {
  assert.ok(hostCovers('a.example.com', 'a.example.com'));
  assert.ok(hostCovers('*.example.com', 'a.example.com'));
  assert.ok(!hostCovers('*.example.com', 'a.b.example.com'));
  assert.ok(!hostCovers('*.example.com', 'example.com'));
});

test('parseNpm reads a proxy host: names, upstream and Authelia', () => {
  const lines = [
    '/data/nginx/proxy_host/22.conf:  server_name music.example.com;',
    '/data/nginx/proxy_host/22.conf:  set $forward_scheme http;',
    '/data/nginx/proxy_host/22.conf:  set $server         "10.0.0.3";',
    '/data/nginx/proxy_host/22.conf:  set $port           4533;',
    '/data/nginx/proxy_host/22.conf:  include /data/nginx/custom/authelia-location.conf;',
    '/data/nginx/proxy_host/22.conf:  location /rest/ {',
    '/data/nginx/proxy_host/9.conf:  server_name shop.example.com www.shop.example.com;',
    '/data/nginx/proxy_host/9.conf:  set $server         "shop_server";',
    '/data/nginx/proxy_host/9.conf:  set $port           80;',
  ];
  const r = parseNpm(lines);
  assert.deepEqual(r.find((x) => x.id === '22'), { id: '22', hosts: ['music.example.com'], upstream: '10.0.0.3:4533', auth: true, scheme: 'http', locations: ['/rest/'], redirect: null });
  assert.deepEqual(r.find((x) => x.id === '9').hosts, ['shop.example.com', 'www.shop.example.com']);
  assert.equal(r.find((x) => x.id === '9').auth, false);
});

test('parseCaddy reads the routes config.mjs writes, not the sign-in ones', () => {
  const text = [
    '{', '\temail a@example.com', '}', '',
    'berlina.example.com {', '\treverse_proxy app:8400 {', '\t\tflush_interval -1', '\t}', '}', '',
    'auth.example.com {', '\treverse_proxy authelia:9091', '}', '',
    'kuma.example.com {', '\tforward_auth authelia:9091 {', '\t\turi /api/authz/forward-auth', '\t}', '\treverse_proxy uptime-kuma:3001', '}',
  ].join('\n');
  const r = parseCaddy(text);
  assert.deepEqual(r.map((x) => [x.hosts[0], x.upstream, x.auth]), [['berlina.example.com', 'app:8400', false], ['kuma.example.com', 'uptime-kuma:3001', true]]);
});

function navidromeCtx(over = {}) {
  return {
    launcher: [{ id: 'navidrome', url: 'https://music.example.com' }],
    routes: [{ id: '22', hosts: ['music.example.com'], upstream: '10.0.0.3:4533', auth: true }],
    probes: new Map([
      ['C navidrome-navidrome-1:4533/ping music.example.com', { code: '200', location: '' }],
      ['R music.example.com /', { code: '302', location: 'https://auth.example.com/?rd=x' }],
      ['R music.example.com /rest/', { code: '200', location: '' }],
      ['R music.example.com /share/', { code: '404', location: '' }],
    ]),
    monitors: [{ type: 'http', url: 'https://music.example.com/rest/ping.view' }],
    authelia: autheliaFacts({ access_control: { rules: [{ domain: 'music.example.com', policy: 'one_factor', subject: [['group:family']] }] } }),
    signInHosts: ['auth.example.com'],
    modulesOn: [],
    containers: [{ name: 'navidrome-navidrome-1', state: 'running', project: 'navidrome', ips: ['10.0.0.3'] }],
    ips: new Map([['10.0.0.3', 'navidrome-navidrome-1']]),
    ...over,
  };
}

test('evaluate: everything but the copy in place is level 3, with the reason', () => {
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  const nav = apps.find((a) => a.id === 'navidrome');
  const r = evaluate(nav, navidromeCtx());
  assert.equal(r.level, 3);
  const prot = r.steps.find((s) => s.step === 'protected');
  assert.equal(prot.state, 'missing');
  assert.deepEqual(prot.notes.map((n) => n.en), ["Berlina's nightly copy doesn't include connected apps yet (step 11.4)."]);
});

test('evaluate: each missing piece shows up at its level', () => {
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  const nav = apps.find((a) => a.id === 'navidrome');
  assert.equal(evaluate(nav, navidromeCtx({ launcher: [] })).level, 0);
  const wrong = evaluate(nav, navidromeCtx({ routes: [{ id: '22', hosts: ['music.example.com'], upstream: 'other:4533', auth: true }] }));
  assert.equal(wrong.level, 1);
  assert.match(wrong.steps[1].notes[0].en, /sends it to other:4533; the file says navidrome-navidrome-1:4533/);
  const noKuma = evaluate(nav, navidromeCtx({ monitors: [] }));
  assert.equal(noKuma.level, 2);
  const unread = evaluate(nav, navidromeCtx({ monitors: null }));
  assert.equal(unread.steps[2].state, 'unknown');
  const open = evaluate(nav, navidromeCtx({ probes: new Map([...navidromeCtx().probes, ['R music.example.com /', { code: '200', location: '' }]]) }));
  assert.ok(open.steps[3].notes.some((n) => /opens without Berlina's login/.test(n.en)));
  const shut = evaluate(nav, navidromeCtx({ probes: new Map([...navidromeCtx().probes, ['R music.example.com /rest/', { code: '302', location: 'https://auth.example.com/' }]]) }));
  assert.ok(shut.steps[3].notes.some((n) => /\/rest\/ should open without logging in/.test(n.en)));
  const stopped = evaluate(nav, navidromeCtx({ containers: [{ name: 'navidrome-navidrome-1', state: 'exited', project: 'navidrome', ips: [] }] }));
  assert.ok(stopped.steps[2].notes.some((n) => /Stopped containers: navidrome-navidrome-1/.test(n.en)));
});

test('evaluate: OIDC needs a client whose policy lets the groups in', () => {
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  const jf = apps.find((a) => a.id === 'jellyfin');
  const base = {
    launcher: [{ url: 'https://video.example.com' }],
    routes: [{ id: '23', hosts: ['video.example.com'], upstream: 'host.docker.internal:8096', auth: false }],
    probes: new Map([['U http://127.0.0.1:8096/health video.example.com', { code: '200' }], ['R video.example.com /', { code: '302', location: 'https://video.example.com/web/' }]]),
    monitors: [{ type: 'http', url: 'https://video.example.com' }],
    signInHosts: ['auth.example.com'],
    modulesOn: [],
    containers: [],
    ips: new Map(),
  };
  const conf = (subject) => ({ identity_providers: { oidc: { authorization_policies: { p: { rules: [{ subject }] } }, clients: [{ client_id: 'jellyfin', authorization_policy: 'p', redirect_uris: ['https://video.example.com/sso/OID/redirect/berlina'] }] } } });
  const ok = evaluate(jf, { ...base, authelia: autheliaFacts(conf([['group:family']])) });
  assert.equal(ok.level, 3);
  const narrow = evaluate(jf, { ...base, authelia: autheliaFacts(conf([['group:jellyfin']])) });
  assert.ok(narrow.steps[3].notes.some((n) => /doesn't let in: family/.test(n.en)));
  const none = evaluate(jf, { ...base, authelia: autheliaFacts({}) });
  assert.ok(none.steps[3].notes.some((n) => /no OIDC client/.test(n.en)));
});

test('probeTargets: health where it can be reached from, and each address through the proxy', () => {
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  assert.deepEqual(probeTargets(apps), [
    'U http://127.0.0.1:8096/health video.example.com',
    'R video.example.com /',
    'C navidrome-navidrome-1:4533/ping music.example.com',
    'R music.example.com /',
    'R music.example.com /rest/',
    'R music.example.com /share/',
    'C shop_server:80/ shop.example.com',
    'R shop.example.com /',
  ]);
});

test('apps-facts.sh only reads: no docker command that changes anything', () => {
  const text = readFileSync(join(root, 'scripts', 'apps-facts.sh'), 'utf8');
  const docker = [...text.matchAll(/docker\s+([a-z]+)/g)].map((x) => x[1]);
  assert.deepEqual([...new Set(docker)].sort(), ['exec', 'info', 'inspect', 'ps']);
  for (const x of text.matchAll(/docker exec "\$\w+" (\S+)/g)) assert.ok(['sh', 'sqlite3'].includes(x[1]), x[0]);
  assert.match(text, /sqlite3 -readonly/);
});

test('evaluate: every address needs the login in front, a copy made elsewhere is only information', () => {
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  const nav = { ...apps.find((a) => a.id === 'navidrome'), hosts: ['music.example.com', 'music.example.org'], backup: { volumes: ['v'], paths: [], dumps: [], own: 'its own job', none: false } };
  const routes = [
    { id: '22', hosts: ['music.example.com'], upstream: '10.0.0.3:4533', auth: true },
    { id: '5', hosts: ['music.example.org'], upstream: '10.0.0.3:4533', auth: false },
  ];
  const r = evaluate(nav, navidromeCtx({ routes }));
  const notes = r.steps[3].notes;
  assert.ok(notes.some((n) => !n.info && /login in front of music\.example\.org/.test(n.en)));
  assert.ok(notes.some((n) => n.info && /Copied on its own today: its own job/.test(n.en)));
  const none = evaluate({ ...apps.find((a) => a.id === 'navidrome'), backup: { volumes: [], paths: [], dumps: [], own: null, none: true } }, navidromeCtx());
  assert.equal(none.level, 4, 'backup: false (nothing to copy) holds nothing back');
});

test('evaluate: a monitor by a container address counts; Kuma is not asked to watch itself', () => {
  const kuma = { id: 'kuma', name: 'Kuma', runs: 'compose', composeProject: 'uptime-kuma', containers: [], upstream: 'uptime_kuma:3001', hosts: ['status.example.com'], signIn: { mode: 'own', groups: [], public: [] }, launcher: false, health: { path: '/', expect: null }, backup: { volumes: ['d'], paths: [], dumps: [], own: null, none: false }, module: null };
  const ctx = navidromeCtx({
    routes: [{ id: '1', hosts: ['status.example.com'], upstream: 'uptime_kuma:3001', auth: false }],
    probes: new Map([['C uptime_kuma:3001/ status.example.com', { code: '302' }], ['R status.example.com /', { code: '302', location: '/dashboard' }]]),
    monitors: [],
    containers: [{ name: 'uptime_kuma', state: 'running', project: 'uptime-kuma', ips: ['10.0.0.9'], image: 'louislam/uptime-kuma:2' }],
    ips: new Map([['10.0.0.9', 'uptime_kuma']]),
  });
  const r = evaluate(kuma, ctx);
  assert.equal(r.steps[2].state, 'ok');
  assert.ok(r.steps[2].notes.every((n) => n.info));
  const npm = { ...kuma, id: 'npm', composeProject: 'proxy', upstream: 'host.docker.internal:81', hosts: ['npm.example.com'] };
  const c2 = navidromeCtx({ containers: [{ name: 'proxy_app', state: 'running', project: 'proxy', ips: ['10.0.0.2'], image: 'jc21/nginx-proxy-manager' }], ips: new Map([['10.0.0.2', 'proxy_app']]) });
  assert.ok(monitorCovers({ type: 'http', url: 'http://10.0.0.2:81/api/' }, npm, c2.ips, ['proxy_app']));
  assert.ok(!monitorCovers({ type: 'http', url: 'http://10.0.0.7:81/api/' }, npm, c2.ips, ['proxy_app']));
});

test('an address that only redirects to another of the app\'s addresses is fine, not "open without login"', () => {
  const lines = [
    '/data/nginx/proxy_host/5.conf:  server_name music.example.org;',
    '/data/nginx/proxy_host/5.conf:  set $server         "host.docker.internal";',
    '/data/nginx/proxy_host/5.conf:  set $port           4533;',
    '/data/nginx/proxy_host/5.conf:location / { return 301 https://music.example.com$request_uri; }',
  ];
  const [route] = parseNpm(lines);
  assert.equal(route.redirect, 'https://music.example.com$request_uri');
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  const nav = { ...apps.find((a) => a.id === 'navidrome'), hosts: ['music.example.com', 'music.example.org'] };
  const routes = [{ id: '22', hosts: ['music.example.com'], upstream: '10.0.0.3:4533', auth: true }, route];
  const r = evaluate(nav, navidromeCtx({ routes }));
  assert.equal(r.steps[1].state, 'ok', JSON.stringify(r.steps[1].notes));
  assert.ok(!r.steps[3].notes.some((n) => /music\.example\.org/.test(n.en)), JSON.stringify(r.steps[3].notes));
  const away = evaluate(nav, navidromeCtx({ routes: [routes[0], { ...route, redirect: 'https://elsewhere.example.net/' }] }));
  assert.ok(away.steps[1].notes.some((n) => /redirects it to https:\/\/elsewhere\.example\.net\/, outside this app/.test(n.en)));
});

test('launcherEntry: what the home page gets, in the order the files say', () => {
  const d = dirWith({
    'films.yaml': 'name: Films\nruns: external\nupstream: https://nas.lan:5001\nhosts: [films.example.com]\nsign_in: { mode: oidc, groups: [family] }\nlauncher: { order: 2, same_tab: true }\n',
    'books.yaml': 'name: Books\nruns: external\nupstream: https://nas.lan:5001\nhosts: [books.example.com]\nsign_in: { mode: own }\nlauncher: { name: Library, order: 1, groups: [family] }\n',
    'hidden.yaml': 'name: Hidden\nruns: external\nupstream: https://nas.lan:5001\nhosts: [h.example.com]\nsign_in: { mode: own }\nlauncher: false\n',
    'bad.yaml': 'name: Bad\nruns: external\nupstream: https://nas.lan:5001\nhosts: [b.example.com]\nsign_in: { mode: own }\nlauncher: { order: -1 }\n',
  });
  const { apps, problems } = loadApps(d, opts);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /bad\.yaml: launcher\.order must be a whole number/);
  const by = Object.fromEntries(apps.map((a) => [a.id, launcherEntry(a)]));
  assert.deepEqual(by.films, { id: 'films', name: 'Films', url: 'https://films.example.com', description: '', groups: ['admins', 'family'], sso: true, sameTab: true, order: 2 });
  assert.deepEqual(by.books, { id: 'books', name: 'Library', url: 'https://books.example.com', description: '', groups: ['family'], sso: false, order: 1 });
  assert.equal(by.hidden, null);
});

test('monitorFor: the first address and health path when it opens without login, else what the file says', () => {
  const d = dirWith({
    'site.yaml': 'name: Site\nruns: external\nupstream: https://nas.lan:5001\nhosts: [site.example.com, www.site.example.com]\nsign_in: { mode: own }\nhealth: { path: /up, expect: [200, 204] }\n',
    'music.yaml': 'name: Music\nruns: host\nupstream: localhost:4533\nhosts: [music.example.com]\nsign_in: { mode: header, public: [/rest/] }\nhealth: /ping\n',
    'music2.yaml': 'name: Music 2\nruns: host\nupstream: localhost:4533\nhosts: [m2.example.com]\nsign_in: { mode: header, public: [/rest/] }\nhealth: /rest/ping.view\n',
    'money.yaml': 'name: Money\nruns: host\nupstream: localhost:8080\nhosts: [money.example.com]\nsign_in: { mode: forward-auth }\nmonitor: { name: Money (inside), url: "http://money:8080/health" }\n',
    'quiet.yaml': 'name: Quiet\nruns: external\nupstream: https://nas.lan:5001\nhosts: [q.example.com]\nsign_in: { mode: own }\nmonitor: false\n',
    'oops.yaml': 'name: Oops\nruns: external\nupstream: https://nas.lan:5001\nhosts: [o.example.com]\nsign_in: { mode: own }\nmonitor: { url: "ftp://o" }\n',
  });
  const { apps, problems } = loadApps(d, opts);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /oops\.yaml: monitor\.url/);
  const by = Object.fromEntries(apps.map((a) => [a.id, monitorFor(a)]));
  assert.deepEqual(by.site.monitor, { name: 'Site', url: 'https://site.example.com/up', accepted: ['200', '204'] });
  assert.equal(by.music.monitor, null);
  assert.match(by.music.why.en, /behind Berlina's login/);
  assert.deepEqual(by.music2.monitor, { name: 'Music 2', url: 'https://m2.example.com/rest/ping.view', accepted: ['200-299'] });
  assert.deepEqual(by.money.monitor, { name: 'Money (inside)', url: 'http://money:8080/health', accepted: ['200-299'] });
  assert.equal(by.quiet.monitor, null);
  // monitor: false is a choice: the check says so as information, not as something missing.
  const quiet = apps.find((a) => a.id === 'quiet');
  const { steps } = evaluate(quiet, navidromeCtx({ monitors: [], containers: [], routes: [], probes: new Map(), ips: new Map() }));
  const watched = steps.find((s) => s.step === 'watched');
  assert.ok(watched.notes.some((n) => n.info && /monitor: false/.test(n.en)));
  assert.ok(sameUrl('https://A.example.com/', 'https://a.example.com'));
  assert.ok(!sameUrl('https://a.example.com/x', 'https://a.example.com/y'));
});

test('config.mjs: the connected apps reach the home page and Kuma, berlina.yaml wins for the same app', async () => {
  const { execFileSync } = await import('node:child_process');
  const { cpSync, mkdirSync, symlinkSync, existsSync } = await import('node:fs');
  const work = mkdtempSync(join(tmpdir(), 'cfg-'));
  for (const f of ['scripts', 'modules', 'catalog', 'connect', 'authelia', 'caddy', 'compose.yaml']) if (existsSync(join(root, f))) cpSync(join(root, f), join(work, f), { recursive: true, filter: (p) => !p.includes('/generated') });
  mkdirSync(join(work, 'app'));
  cpSync(join(root, 'app', 'package.json'), join(work, 'app', 'package.json'));
  symlinkSync(join(root, 'app', 'node_modules'), join(work, 'app', 'node_modules'));
  const etc = mkdtempSync(join(tmpdir(), 'etc-'));
  const settings = YAML.parse(readFileSync(join(root, 'berlina.example.yaml'), 'utf8'));
  settings.launcher = [{ id: 'films', name: 'Cinema', url: 'https://films.example.com', groups: ['admins'] }];
  settings.proxy = { type: 'caddy', tls: 'internal' };
  settings.modules = { kuma: {} };
  writeFileSync(join(etc, 'berlina.yaml'), YAML.stringify(settings));
  mkdirSync(join(etc, 'apps.d'));
  writeFileSync(join(etc, 'apps.d', 'films.yaml'), 'name: Films\nruns: external\nupstream: https://nas.lan:5001\nhosts: [films.example.com]\nsign_in: { mode: own }\nhealth: /\n');
  writeFileSync(join(etc, 'apps.d', 'books.yaml'), 'name: Books\nruns: external\nupstream: https://nas.lan:5001\nhosts: [books.example.com]\nsign_in: { mode: own }\nlauncher: { order: 0 }\nhealth: /status\n');
  execFileSync(process.execPath, [join(work, 'scripts', 'config.mjs'), join(etc, 'berlina.yaml')], { cwd: work, stdio: 'pipe' });
  const env = YAML.parse(readFileSync(join(work, 'compose.override.yaml'), 'utf8')).services.app.environment;
  const home = JSON.parse(env.BERLINA_APPS);
  assert.equal(home[0].id, 'books', 'order 0 comes before berlina.yaml\'s entries (100)');
  assert.equal(home.filter((a) => a.id === 'films').length, 1);
  assert.equal(home.find((a) => a.id === 'films').name, 'Cinema');
  assert.ok(home.every((a) => !('order' in a)));
  const kuma = JSON.parse(readFileSync(join(work, 'modules', 'kuma', 'generated', 'setup.json'), 'utf8'));
  const urls = kuma.monitors.map((m) => m.url);
  assert.ok(urls.includes('https://films.example.com/'));
  assert.ok(urls.includes('https://books.example.com/status'));
  // A broken file stops the render, like a mistake in berlina.yaml.
  writeFileSync(join(etc, 'apps.d', 'bad.yaml'), 'name: Bad\nruns: sometimes\n');
  assert.throws(() => execFileSync(process.execPath, [join(work, 'scripts', 'config.mjs'), join(etc, 'berlina.yaml')], { cwd: work, stdio: 'pipe' }), /bad\.yaml: runs must be one of/);
});
