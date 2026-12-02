import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanInspect } from './docker.ts';
import { HIDDEN, redactArgs, redactText, safeLabels } from './redact.ts';

const S = 'SUPERSECRET';

test('secrets in command strings are hidden', () => {
  const cases = [
    `node app.js --password=${S}`,
    `--api-key ${S}`,
    `mongodb://admin:${S}@mongo:27017/db`,
    `sh -c "mysqladmin ping -uroot -p${S}"`,
    `curl -u admin:${S} http://localhost/health`,
    `curl --user admin:${S} http://localhost/health`,
    `DB_PASSWORD=${S} ./run`,
    `{"token": "${S}"}`,
    `curl -H 'Authorization: Bearer ${S}xyz'`,
    `redis-server --requirepass ${S}`,
    `--auth-token=${S}`,
    `JWT_SECRET='${S}' node x`,
  ];
  for (const c of cases) assert.ok(!redactText(c).includes(S), `${c} -> ${redactText(c)}`);
});

test('ordinary command lines stay readable', () => {
  assert.equal(redactText('nginx -g daemon off;'), 'nginx -g daemon off;');
  assert.equal(redactText('node --disable-warning=ExperimentalWarning server/server.ts'), 'node --disable-warning=ExperimentalWarning server/server.ts');
  assert.equal(redactText('postgres -c shared_buffers=256MB'), 'postgres -c shared_buffers=256MB');
  assert.equal(redactText('wget -qO- http://127.0.0.1:8400/healthz'), 'wget -qO- http://127.0.0.1:8400/healthz');
  assert.equal(redactText('/usr/bin/redis-server *:6379'), '/usr/bin/redis-server *:6379');
});

test('argv arrays: the value after a lone secret flag is hidden', () => {
  assert.deepEqual(redactArgs(['app', '--token', S, '--port', '80']), ['app', '--token', HIDDEN, '--port', '80']);
  assert.deepEqual(redactArgs(['curl', '-u', `admin:${S}`]), ['curl', '-u', `admin:${HIDDEN}`]);
  assert.deepEqual(redactArgs(['--password', '--verbose']), ['--password', '--verbose']);
  assert.deepEqual(redactArgs(null), []);
});

test('only compose and OCI labels are kept', () => {
  assert.deepEqual(safeLabels({ 'com.docker.compose.project': 'x', 'traefik.http.middlewares.auth.basicauth.users': S, 'com.docker.compose.project.environment_file': '/x/.env' }), {
    'com.docker.compose.project': 'x',
  });
});

test('the cleaned inspect JSON has no environment and no secrets', () => {
  const out = cleanInspect({
    Path: '/entrypoint.sh',
    Args: ['--token', S],
    State: { Health: { Log: [{ Output: `connected to postgres://u:${S}@db` }] } },
    Config: {
      Env: [`PASSWORD=${S}`],
      Cmd: [`--secret=${S}`],
      Entrypoint: ['/entrypoint.sh'],
      Labels: { 'com.docker.compose.service': 'api', 'app.secret': S },
      Healthcheck: { Test: ['CMD-SHELL', `curl -u a:${S} localhost`] },
    },
    HostConfig: { LogConfig: { Type: 'splunk', Config: { 'splunk-token': S, 'max-size': '10m' } }, Binds: ['/a:/b:ro'] },
  });
  const json = JSON.stringify(out);
  assert.ok(!json.includes(S), json);
  assert.ok(!('Env' in (out.Config as object)));
  assert.ok(json.includes('max-size'));
  assert.ok(json.includes('com.docker.compose.service'));
});
