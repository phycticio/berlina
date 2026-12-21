// Connected apps (scripts/apps.mjs): the files, the templates, the proxy parsers and the levels.
//   node --test tests/apps/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate, hostCovers, loadApps, monitorCovers, parseCaddy, parseNpm, probeTargets, autheliaFacts } from '../../scripts/apps.mjs';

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
  assert.deepEqual(nav.launcher, { name: 'Navidrome', description: 'Music library and playlists', url: 'https://music.example.com', groups: ['admins', 'family'], sso: true });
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
  assert.deepEqual(prot.notes.map((n) => n.en), ["Berlina's nightly copy doesn't include connected apps yet (phase 4)."]);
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
