// Connected apps (scripts/apps.mjs): the files, the templates, the proxy parsers and the levels.
//   node --test tests/apps/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, hostCovers, launcherEntry, loadApps, monitorCovers, monitorFor, parseCaddy, parseNpm, probeTargets, autheliaFacts, autheliaFor, publicResource, sameUrl } from '../../scripts/apps.mjs';
import { backupPlan, parseBackupStatus } from '../../scripts/apps.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const YAML = createRequire(join(root, 'app', 'package.json'))('yaml');
const templatesDir = join(root, 'connect', 'templates');
const opts = { YAML, templatesDir, groups: ['admins', 'family', 'jellyfin', 'money-read', 'money-write'], catalogIds: ['jellyfin', 'navidrome', 'immich'], modules: ['kuma', 'charlie', 'immich'] };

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
  assert.deepEqual(prot.notes.map((n) => n.en), ["Berlina's nightly copy isn't set up (backup in berlina.yaml)."]);
});

test('evaluate: the nightly copy counts when it worked in the last two days', () => {
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  const nav = apps.find((a) => a.id === 'navidrome');
  const now = Date.parse('2026-12-22T10:00:00Z');
  const prot = (backup) => evaluate(nav, navidromeCtx({ backup: { now, ...backup } })).steps.find((s) => s.step === 'protected');
  assert.equal(prot({ on: true, apps: parseBackupStatus('navidrome\t2026-12-22T03:30:12Z\tok\t') }).state, 'ok');
  assert.equal(evaluate(nav, navidromeCtx({ backup: { now, on: true, apps: parseBackupStatus('navidrome\t2026-12-22T03:30:12Z\tok\t') } })).level, 4);
  assert.match(prot({ on: true, apps: new Map() }).notes[0].en, /Not in any copy yet/);
  assert.match(prot({ on: true, apps: parseBackupStatus('navidrome\t2026-12-18T03:30:12Z\tok\t') }).notes[0].en, /last good copy is from 2026-12-18/);
  const partial = prot({ on: true, apps: parseBackupStatus('navidrome\t2026-12-21T03:30:00Z\tpartial\tvolume navidrome_db is missing') });
  assert.equal(partial.state, 'missing');
  assert.match(partial.notes[0].en, /partly failed: volume navidrome_db is missing/);
  assert.equal(prot({ on: true, apps: null }).state, 'missing');
  assert.match(prot({ on: true, apps: null }).notes[0].en, /Couldn't read how the last copy went/);
  // Lines that aren't a status (a bad id, an unknown state) are ignored.
  assert.equal(parseBackupStatus('Bad Id\tx\tok\t\nnav\t2026-12-22T00:00:00Z\tmaybe\t').size, 0);
});

test('backupPlan: what the nightly copy takes, and what it leaves out', () => {
  const d = dirWith({
    'site.yaml': 'name: Site\nruns: external\nupstream: https://nas.lan:5001\nhosts: [site.example.com]\nsign_in: { mode: own }\nbackup:\n  volumes: [site_data]\n  paths: [/srv/site/app]\n  dumps: [{ container: site_db, command: mariadb-dump --all-databases -uroot -p"$MARIADB_ROOT_PASSWORD", file: db.sql }]\n',
    'cache.yaml': 'name: Cache\nruns: external\nupstream: https://c.lan:1\nhosts: [c.example.com]\nsign_in: { mode: own }\nbackup: false\n',
    'said.yaml': 'name: Said\nruns: external\nupstream: https://s.lan:1\nhosts: [s.example.com]\nsign_in: { mode: own }\nbackup: { own: its own job }\n',
    'kuma.yaml': 'name: Kuma\nruns: external\nupstream: https://k.lan:1\nhosts: [k.example.com]\nsign_in: { mode: own }\nmodule: kuma\nbackup: { volumes: [kuma_data] }\n',
  });
  const { apps, problems } = loadApps(d, opts);
  assert.deepEqual(problems, []);
  const rows = backupPlan(apps, ['kuma']);
  assert.deepEqual(rows.slice(0, 3), [['app', 'site'], ['volume', 'site', 'site_data'], ['path', 'site', '/srv/site/app']]);
  assert.equal(rows[3][0], 'dump');
  assert.deepEqual(rows[3].slice(1, 4), ['site', 'site_db', 'db.sql']);
  assert.equal(Buffer.from(rows[3][4], 'base64').toString(), 'mariadb-dump --all-databases -uroot -p"$MARIADB_ROOT_PASSWORD"');
  assert.equal(rows.length, 4, 'backup: false, own-only and a module that is on are left out');
  assert.ok(backupPlan(apps, []).some((r) => r[1] === 'kuma'), 'without the module on, Kuma is copied as a connected app');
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

// ── Phase 11.3: Authelia's rules, OIDC policies and clients from the files

const one = (files, id) => {
  const { apps, problems } = loadApps(dirWith(files), opts);
  assert.deepEqual(problems, []);
  return apps.find((a) => a.id === id);
};

test('autheliaFor: forward-auth and header apps get their rules: public paths open, admins with two factors, then the groups', () => {
  const nav = one({ 'music.yaml': 'name: Music\nruns: external\nupstream: nas:4533\nhosts: [music.example.com]\nsign_in: { mode: header, groups: [family, jellyfin], public: [/rest/, /ping] }\n' }, 'music');
  assert.deepEqual(autheliaFor(nav), {
    rules: [
      { domain: 'music.example.com', resources: ['^/rest/.*$', '^/ping([/?].*)?$'], policy: 'bypass' },
      { domain: 'music.example.com', subject: 'group:admins', policy: 'two_factor' },
      { domain: 'music.example.com', subject: [['group:family'], ['group:jellyfin']], policy: 'one_factor' },
    ],
    policy: null,
    client: null,
  });
  const money = one({ 'money.yaml': 'name: Money\nruns: external\nupstream: nas:8080\nhosts: [money.example.com, www.money.example.com]\nsign_in: { mode: forward-auth, groups: [money-write], read_groups: [money-read], two_factor: true }\n' }, 'money');
  assert.deepEqual(autheliaFor(money).rules, [
    { domain: ['money.example.com', 'www.money.example.com'], subject: 'group:admins', policy: 'two_factor' },
    { domain: ['money.example.com', 'www.money.example.com'], subject: 'group:money-write', policy: 'two_factor' },
    { domain: ['money.example.com', 'www.money.example.com'], methods: ['GET', 'HEAD', 'OPTIONS'], subject: 'group:money-read', policy: 'two_factor' },
  ]);
  const adminsOnly = one({ 'npm.yaml': 'name: NPM\nruns: external\nupstream: nas:81\nhosts: [npm.example.com]\nsign_in: { mode: forward-auth }\n' }, 'npm');
  assert.deepEqual(autheliaFor(adminsOnly).rules, [{ domain: 'npm.example.com', subject: 'group:admins', policy: 'two_factor' }]);
  // Apps with their own login, or OIDC without sign_in.oidc, add nothing.
  const { apps } = loadApps(join(root, 'connect', 'examples'), opts);
  assert.deepEqual(autheliaFor(apps.find((a) => a.id === 'shop')), { rules: [], policy: null, client: null });
  assert.equal(publicResource('/a.b'), '^/a\\.b([/?].*)?$');
});

test('autheliaFor: an OIDC app gets a policy with the same people and a client; templates fill in the redirects', () => {
  const jf = one({ 'jellyfin.yaml': 'template: jellyfin-sso\nname: Jellyfin\nruns: host\nupstream: http://host.docker.internal:8096\nhosts: [video.example.com, tv.example.com]\nsign_in: { groups: [family, jellyfin] }\n' }, 'jellyfin');
  const r = autheliaFor(jf);
  assert.deepEqual(r.rules, []);
  assert.deepEqual(r.policy, {
    name: 'jellyfin',
    value: { default_policy: 'deny', rules: [{ policy: 'two_factor', subject: 'group:admins' }, { policy: 'one_factor', subject: 'group:family' }, { policy: 'one_factor', subject: 'group:jellyfin' }] },
  });
  assert.deepEqual(r.client, {
    client_id: 'jellyfin',
    client_name: 'Jellyfin',
    public: false,
    authorization_policy: 'jellyfin',
    consent_mode: 'implicit',
    require_pkce: true,
    pkce_challenge_method: 'S256',
    redirect_uris: ['https://video.example.com/sso/OID/redirect/berlina', 'https://video.example.com/sso/OID/r/berlina', 'https://tv.example.com/sso/OID/redirect/berlina', 'https://tv.example.com/sso/OID/r/berlina'],
    scopes: ['openid', 'profile', 'email', 'groups'],
    response_types: ['code'],
    grant_types: ['authorization_code'],
    token_endpoint_auth_method: 'client_secret_post',
  });
  const im = one({ 'photos.yaml': 'template: immich\nname: Photos\ncompose_project: immich\nupstream: immich_server:2283\nhosts: [photos.example.com]\nsign_in: { groups: [family], two_factor: true }\n' }, 'photos');
  const ri = autheliaFor(im);
  assert.equal(ri.client.client_id, 'immich', 'the template names the client; the app id is only the default');
  assert.deepEqual(ri.client.redirect_uris, ['https://photos.example.com/auth/login', 'https://photos.example.com/user-settings', 'app.immich:///oauth-callback']);
  assert.equal(ri.policy.value.rules[1].policy, 'two_factor');
  // A full address replaces the template's paths (lists replace): only that host gets the login back.
  const chat = one({ 'chat.yaml': 'template: librechat\nname: Chat\ncompose_project: chat\nupstream: chat_api:3080\nhosts: [chat.example.com, sandbox.example.com]\nsign_in: { client: my-chat, oidc: { redirect_uris: ["https://chat.example.com/oauth/openid/callback"] } }\n' }, 'chat');
  const rc = autheliaFor(chat);
  assert.deepEqual(rc.client.redirect_uris, ['https://chat.example.com/oauth/openid/callback']);
  assert.equal(rc.client.client_name, 'LibreChat');
  assert.equal(rc.policy.name, 'my_chat', 'policy names take no "-"');
  assert.deepEqual(rc.policy.value.rules, [{ policy: 'two_factor', subject: 'group:admins' }]);
});

test('sign_in.read_groups and sign_in.oidc are checked', () => {
  const bad = (sign) => {
    const { problems } = loadApps(dirWith({ 'x.yaml': `name: X\nruns: external\nupstream: nas:80\nhosts: [x.example.com]\nsign_in: ${sign}\n` }), opts);
    assert.equal(problems.length, 1, sign);
    return problems[0];
  };
  assert.match(bad('{ mode: oidc, read_groups: [family] }'), /read_groups only makes sense with mode forward-auth or header/);
  assert.match(bad('{ mode: forward-auth, groups: [family], read_groups: [family] }'), /read_groups: family already has full access/);
  assert.match(bad('{ mode: forward-auth, read_groups: [nobody] }'), /"nobody" is not a group/);
  assert.match(bad('{ mode: header, oidc: { redirect_uris: [/cb] } }'), /sign_in.oidc only makes sense with mode oidc/);
  assert.match(bad('{ mode: oidc, oidc: { redirect_uris: ["http://x.example.com/cb"] } }'), /must use https:\/\//);
  assert.match(bad('{ mode: oidc, oidc: {} }'), /give at least one/);
  assert.match(bad('{ mode: oidc, oidc: { redirect_uris: [/cb], scopes: ["Bad Scope"] } }'), /scopes\[0\] must be a scope name/);
  assert.match(bad('{ mode: oidc, oidc: { redirect_uris: [/cb], color: red } }'), /sign_in.oidc: unknown key "color"/);
  const { problems } = loadApps(dirWith({ 'y.yaml': 'name: Y\nruns: external\nsign_in: { mode: oidc, oidc: { redirect_uris: [/cb] } }\n' }), opts);
  assert.match(problems[0], /has paths, but the app has no hosts/);
});

test('config.mjs: the files write Authelia\'s rules, policies and clients; berlina.yaml\'s sso: wins; clashes stop the render', async () => {
  const { execFileSync } = await import('node:child_process');
  const { cpSync, mkdirSync, symlinkSync, existsSync, rmSync } = await import('node:fs');
  const work = mkdtempSync(join(tmpdir(), 'cfg-'));
  for (const f of ['scripts', 'modules', 'catalog', 'connect', 'authelia', 'caddy', 'compose.yaml']) if (existsSync(join(root, f))) cpSync(join(root, f), join(work, f), { recursive: true, filter: (p) => !p.includes('/generated') });
  mkdirSync(join(work, 'app'));
  cpSync(join(root, 'app', 'package.json'), join(work, 'app', 'package.json'));
  symlinkSync(join(root, 'app', 'node_modules'), join(work, 'app', 'node_modules'));
  const etc = mkdtempSync(join(tmpdir(), 'etc-'));
  const settings = YAML.parse(readFileSync(join(root, 'berlina.example.yaml'), 'utf8'));
  settings.proxy = { type: 'caddy', tls: 'internal' };
  settings.sso.access_rules = [{ domain: 'old.example.com', subject: 'group:admins', policy: 'two_factor' }];
  const write = () => writeFileSync(join(etc, 'berlina.yaml'), YAML.stringify(settings));
  write();
  const d = join(etc, 'apps.d');
  mkdirSync(d);
  writeFileSync(join(d, 'films.yaml'), 'name: Films\nruns: external\nupstream: nas.lan:8096\nhosts: [films.example.com]\nsign_in: { mode: forward-auth, groups: [family], public: [/share/] }\nmonitor: false\n');
  writeFileSync(join(d, 'old.yaml'), 'name: Old\nruns: external\nupstream: nas.lan:9000\nhosts: [old.example.com, new.example.com]\nsign_in: { mode: forward-auth, groups: [family] }\nmonitor: false\n');
  writeFileSync(join(d, 'video.yaml'), 'template: jellyfin-sso\nname: Video\nruns: host\nupstream: http://host.docker.internal:8096\nhosts: [video.example.com]\nsign_in: { groups: [family] }\n');
  writeFileSync(join(d, 'chat2.yaml'), 'template: librechat\nname: Chat two\ncompose_project: chat2\nupstream: chat2_api:3080\nhosts: [chat2.example.com]\nsign_in: { client: chat, groups: [family] }\n');
  const run = () => execFileSync(process.execPath, [join(work, 'scripts', 'config.mjs'), join(etc, 'berlina.yaml')], { cwd: work, stdio: 'pipe' }).toString();
  const out = run();
  assert.match(out, /old\.yaml: sso\.access_rules in berlina\.yaml already cover old\.example\.com, so its rules there come from berlina\.yaml/);
  assert.match(out, /chat2\.yaml: sso\.oidc_clients in berlina\.yaml has "chat", so that one is used/);
  const conf = YAML.parse(readFileSync(join(work, 'authelia', 'generated', 'configuration.yml'), 'utf8'));
  const rules = conf.access_control.rules;
  assert.deepEqual(rules[0], { domain: 'old.example.com', subject: 'group:admins', policy: 'two_factor' }, 'berlina.yaml\'s rules first');
  assert.equal(rules.filter((r) => [].concat(r.domain).includes('old.example.com')).length, 1, 'the file\'s rules for old.example.com are left out');
  assert.deepEqual(rules.filter((r) => r.domain === 'new.example.com').map((r) => r.subject), ['group:admins', 'group:family'], 'its other address keeps the file\'s rules');
  assert.deepEqual(rules.filter((r) => r.domain === 'films.example.com').map((r) => r.policy), ['bypass', 'two_factor', 'one_factor']);
  assert.equal(rules.at(-1).policy, 'deny');
  const oidc = conf.identity_providers.oidc;
  assert.deepEqual(oidc.clients.map((c) => c.client_id), ['berlina', 'chat', 'jellyfin']);
  assert.equal(oidc.clients.find((c) => c.client_id === 'chat').client_name, 'Chat', 'berlina.yaml\'s client, not the file\'s');
  assert.match(readFileSync(join(work, 'authelia', 'generated', 'configuration.yml'), 'utf8'), /secret "\/secrets\/oidc-client-jellyfin\.digest"/, 'Authelia reads its digest');
  assert.deepEqual(oidc.authorization_policies.jellyfin.rules.map((r) => r.subject), ['group:admins', 'group:family']);
  const env = readFileSync(join(work, '.config.env'), 'utf8');
  assert.match(env, /BERLINA_OIDC_CLIENTS=.*jellyfin/, 'gen-secrets.sh makes its secret');
  // A host outside the sign-in domains can't be protected.
  writeFileSync(join(d, 'far.yaml'), 'name: Far\nruns: external\nupstream: far.lan:80\nhosts: [far.example.org]\nsign_in: { mode: forward-auth }\nmonitor: false\n');
  assert.throws(run, /far\.example\.org is not under a sign-in domain/);
  rmSync(join(d, 'far.yaml'));
  // A module with the same client is a mistake, not a choice.
  writeFileSync(join(d, 'photos.yaml'), 'template: immich\nname: Photos\ncompose_project: immich\nupstream: immich_server:2283\nhosts: [pics.example.com]\nsign_in: { groups: [family] }\nmonitor: false\n');
  run();
  settings.modules = { ...(settings.modules ?? {}), immich: {} };
  write();
  assert.throws(run, /photos\.yaml: module immich already has the OIDC client "immich"/);
});

// ── Phase 11.5: Berlina's Caddy publishes the connected apps

test('proxy: redirects, limits, an allow-list, headers from secrets, a network; mistakes are named', () => {
  const site = 'name: Site\nruns: external\nupstream: web:80\nhosts: [www.example.com, "*.example.com"]\nsign_in: { mode: own }\n';
  const a = one({ 'site.yaml': `${site}proxy:\n  redirect_from: [example.com]\n  max_body: 32MB\n  stream: true\n  allow: { methods: [get, HEAD], paths: [/api/x, /static/*] }\n  headers: { X-Gate: { secret: site-gate } }\n  network: web_net\n  address: 10.9.0.2\n  snippet: site.caddy\n` }, 'site');
  assert.deepEqual(a.proxy, {
    publish: true,
    redirectFrom: [{ from: 'example.com', to: 'www.example.com' }],
    maxBody: '32MB',
    stream: true,
    allow: { methods: ['GET', 'HEAD'], paths: ['/api/x', '/static/*'] },
    headers: [{ name: 'X-Gate', secret: 'site-gate' }],
    network: 'web_net',
    address: '10.9.0.2',
    snippet: 'site.caddy',
  });
  const mapped = one({ 'm.yaml': 'name: M\nruns: external\nupstream: web:80\nhosts: [example.org, www.example.net]\nsign_in: { mode: own }\nproxy: { redirect_from: { example.net: www.example.net } }\n' }, 'm');
  assert.deepEqual(mapped.proxy.redirectFrom, [{ from: 'example.net', to: 'www.example.net' }]);
  assert.equal(one({ 'n.yaml': 'name: N\nruns: external\nupstream: web:80\nhosts: [n.example.com]\nsign_in: { mode: own }\nproxy: false\n' }, 'n').proxy.publish, false);
  const bad = (proxy) => loadApps(dirWith({ 'b.yaml': `${site}proxy: ${proxy}\n` }), opts).problems.join('\n');
  assert.match(bad('{ redirect_from: [www.example.com] }'), /is in hosts too/);
  assert.match(bad('{ redirect_from: { a.example.org: other.example.org } }'), /send people to one of hosts/);
  assert.match(bad('{ max_body: lots }'), /proxy\.max_body must be a size/);
  assert.match(bad('{ allow: { methods: [BREW] } }'), /proxy\.allow\.methods\[0\] must be one of/);
  assert.match(bad('{ headers: { Remote-User: { secret: x } } }'), /not a header Berlina can set/);
  assert.match(bad('{ headers: { X-A: plain } }'), /proxy\.headers\.X-A must be a mapping/);
  assert.match(bad('{ address: 10.0.0.2 }'), /proxy\.address needs proxy\.network/);
  assert.match(bad('{ snippet: ../x }'), /proxy\.snippet must be a file name/);
  assert.match(bad('{ tls: off }'), /proxy: unknown key "tls"/);
  // A redirect address is an address: two files can't both have it.
  const two = loadApps(dirWith({ 'a.yaml': `${site}proxy: { redirect_from: [example.com] }\n`, 'z.yaml': 'name: Z\nruns: external\nupstream: z:80\nhosts: [example.com]\nsign_in: { mode: own }\n' }), opts);
  assert.match(two.problems.join('\n'), /z\.yaml: example\.com is already in a\.yaml/);
});

test('config.mjs with Caddy: each app\'s site, the login with forged headers removed, redirects, the theme; clashes stop the render', async () => {
  const { execFileSync } = await import('node:child_process');
  const { cpSync, mkdirSync, symlinkSync, existsSync, rmSync } = await import('node:fs');
  const work = mkdtempSync(join(tmpdir(), 'cfg-'));
  for (const f of ['scripts', 'modules', 'catalog', 'connect', 'authelia', 'caddy', 'compose.yaml']) if (existsSync(join(root, f))) cpSync(join(root, f), join(work, f), { recursive: true, filter: (p) => !p.includes('/generated') });
  mkdirSync(join(work, 'app'));
  cpSync(join(root, 'app', 'package.json'), join(work, 'app', 'package.json'));
  symlinkSync(join(root, 'app', 'node_modules'), join(work, 'app', 'node_modules'));
  const etc = mkdtempSync(join(tmpdir(), 'etc-'));
  const settings = YAML.parse(readFileSync(join(root, 'berlina.example.yaml'), 'utf8'));
  settings.proxy = { type: 'caddy', tls: 'acme', email: 'ops@example.com', trusted_proxies: 'cloudflare' };
  const write = () => writeFileSync(join(etc, 'berlina.yaml'), YAML.stringify(settings));
  write();
  const d = join(etc, 'apps.d');
  mkdirSync(d);
  writeFileSync(join(d, 'music.yaml'), 'name: Music\nruns: compose\ncontainers: [navidrome]\nupstream: navidrome:4533\nhosts: [music.example.com]\nsign_in: { mode: header, groups: [family], public: [/rest/] }\nproxy: { network: music_auth, address: 10.9.0.2 }\nmonitor: false\n');
  writeFileSync(join(d, 'shop.yaml'), 'name: Shop\nruns: external\nupstream: http://shop.lan:8080\nhosts: [www.shop.example.org]\nsign_in: { mode: own }\nproxy: { redirect_from: [shop.example.org], allow: { methods: [GET, HEAD] }, max_body: 2MB, headers: { X-Gate: { secret: shop-gate } } }\nmonitor: false\n');
  const run = () => execFileSync(process.execPath, [join(work, 'scripts', 'config.mjs'), join(etc, 'berlina.yaml')], { cwd: work, stdio: 'pipe' }).toString();
  run();
  const caddyfile = readFileSync(join(work, 'caddy', 'generated', 'Caddyfile'), 'utf8');
  const site = (host) => caddyfile.slice(caddyfile.indexOf(`\n${host} {`), caddyfile.indexOf('\n}\n', caddyfile.indexOf(`\n${host} {`)));
  const music = site('music.example.com');
  assert.ok(music.indexOf('request_header -Remote-User') < music.indexOf('forward_auth authelia:9091'), 'what a visitor sends as Remote-User is removed before the login');
  assert.match(music, /uri \/api\/authz\/forward-auth\?authelia_url=https:\/\/auth\.example\.com\//);
  assert.match(music, /copy_headers Remote-User Remote-Groups Remote-Email Remote-Name/);
  assert.match(music, /reverse_proxy navidrome:4533\n/);
  const shop = site('www.shop.example.org');
  assert.doesNotMatch(shop, /forward_auth/, 'own sign-in: no login in front');
  assert.match(shop, /@not_allowed not method GET HEAD\n\t\trespond @not_allowed 405/);
  assert.match(shop, /max_size 2MB/);
  assert.match(shop, /header_up X-Gate \{file\.\/proxy-secrets\/shop-gate\}/);
  assert.match(site('shop.example.org'), /redir https:\/\/www\.shop\.example\.org\{uri\} 301/);
  assert.match(site('auth.example.com'), /replace "<\/head>" `<link rel="stylesheet" href="\/berlina-theme\/theme\.css\?v=[0-9a-f]{10}"/, 'Berlina\'s look on the sign-in pages');
  assert.match(caddyfile, /trusted_proxies static 173\.245\.48\.0\/20 .* 2c0f:f248::\/32\n\t\tclient_ip_headers CF-Connecting-IP X-Forwarded-For/);
  assert.match(caddyfile, /output file \/var\/log\/caddy\/caddy-app-music_access\.log/);
  // apps check reads the same file back.
  const routes = parseCaddy(caddyfile);
  assert.deepEqual(routes.filter((r) => r.id !== 'berlina.example.com').map((r) => [r.id, r.upstream, r.auth, r.redirect]), [
    ['music.example.com', 'navidrome:4533', true, null],
    ['www.shop.example.org', 'http://shop.lan:8080', false, null],
    ['shop.example.org', null, false, 'https://www.shop.example.org$request_uri'],
  ]);
  const compose = YAML.parse(readFileSync(join(work, 'compose.override.yaml'), 'utf8'));
  assert.deepEqual(compose.services.caddy.networks.music_auth, { ipv4_address: '10.9.0.2' }, 'Caddy takes the address the app trusts');
  assert.deepEqual(compose.networks.music_auth, { external: true });
  assert.ok(compose.services.caddy.volumes.includes('/var/lib/berlina-control/secrets/proxy:/proxy-secrets:ro') || compose.services.caddy.volumes.some((v) => v.endsWith('/secrets/proxy:/proxy-secrets:ro')));
  assert.ok(compose.services.app.volumes.includes('caddy_logs:/proxy-logs:ro'));
  assert.equal(compose.services.app.environment.BERLINA_PROXY_LOGS, '/proxy-logs');
  assert.equal(compose.services.caddy.image, 'berlina-caddy:2.11.1-1');
  assert.equal(compose.services.caddy.build, './caddy');
  // A whole domain needs a DNS certificate; with proxy.dns the token comes from a file.
  writeFileSync(join(d, 'all.yaml'), 'name: All\nruns: external\nupstream: all.lan:80\nhosts: ["*.example.net"]\nsign_in: { mode: own }\nmonitor: false\nlauncher: false\n');
  assert.throws(run, /all\.yaml: \*\.example\.net needs proxy\.dns/);
  settings.proxy.dns = 'cloudflare';
  write();
  run();
  assert.match(readFileSync(join(work, 'caddy', 'generated', 'Caddyfile'), 'utf8'), /acme_dns cloudflare \{file\.\/secrets\/cloudflare\.token\}/);
  rmSync(join(d, 'all.yaml'));
  // Berlina's own addresses, a snippet that isn't there.
  writeFileSync(join(d, 'mine.yaml'), 'name: Mine\nruns: external\nupstream: m.lan:80\nhosts: [auth.example.com]\nsign_in: { mode: own }\nmonitor: false\n');
  assert.throws(run, /mine\.yaml: auth\.example\.com is already published by Berlina itself/);
  rmSync(join(d, 'mine.yaml'));
  writeFileSync(join(d, 'snip.yaml'), 'name: Snip\nruns: external\nupstream: s.lan:80\nhosts: [snip.example.com]\nsign_in: { mode: own }\nproxy: { snippet: snip.caddy }\nmonitor: false\n');
  assert.throws(run, /snip\.yaml: proxy\.snippet snip\.caddy is not in .*caddy\.d/);
  mkdirSync(join(etc, 'caddy.d'));
  writeFileSync(join(etc, 'caddy.d', 'snip.caddy'), '\trespond /hello "hi"\n');
  run();
  assert.match(readFileSync(join(work, 'caddy', 'generated', 'Caddyfile'), 'utf8'), /snip\.example\.com \{[^]*?import \/etc\/caddy\/snippets\/snip\.caddy/);
  assert.ok(YAML.parse(readFileSync(join(work, 'compose.override.yaml'), 'utf8')).services.caddy.volumes.some((v) => v.endsWith('/caddy.d:/etc/caddy/snippets:ro')));
});
