#!/usr/bin/env node
// Turns berlina.yaml (this server's settings, not in git) into the two files the rest of the project reads:
//   compose.override.yaml  host folders mounted into the containers; Docker Compose merges it with compose.yaml
//   .config.env            the same settings for the shell scripts (scripts/lib/config.sh reads it)
// Run on the Mac (it uses the app's own `yaml` package): node scripts/config.mjs. scripts/deploy.sh runs it first.
// Neither output is in git; never edit them by hand.
import { writeFileSync, readFileSync, renameSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'app', 'package.json'));
let YAML;
try {
  YAML = require('yaml');
} catch {
  fail('the yaml package is missing: run "npm install" in app/ first');
}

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

const server = object(cfg.server, 'server');
if (typeof server.ssh !== 'string' || !/^[A-Za-z0-9._@-]+$/.test(server.ssh)) fail('server.ssh must be an ssh host name');
const projectDir = path(server.project_dir, 'server.project_dir');
const controlDir = path(server.control_dir, 'server.control_dir');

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

const previews = cfg.previews == null ? null : object(cfg.previews, 'previews');
const previewDir = previews ? path(previews.dir, 'previews.dir') : null;
const previewBytes = previews?.max_bytes ?? 53687091200;
if (!Number.isSafeInteger(previewBytes) || previewBytes <= 0) fail('previews.max_bytes must be a whole number of bytes');

// Drives the host-status job expects to see mounted: every /Volumes/<name> the settings use.
const expected = [...new Set([...drives.map((d) => d.path), previewDir, projectDir].filter(Boolean)
  .map((p) => /^\/Volumes\/([^/]+)/.exec(p)?.[1]).filter(Boolean))];
if (expected.some((n) => n.includes(','))) fail('a drive name under /Volumes contains a comma');

// ── compose.override.yaml
const secrets = `${controlDir}/secrets`;
const appVolumes = [
  `${controlDir}/status:/host-status:ro`, // written by the es.mody.berlina.host-status job
  `${secrets}/app/oidc-client-berlina.secret:/run/secrets/oidc-client-berlina.secret:ro`,
  `${secrets}/authelia/brevo.username:/run/secrets/brevo.username:ro`,
  `${secrets}/authelia/brevo.password:/run/secrets/brevo.password:ro`,
  // Music app passwords (server/music.ts): the folder, so it may be filled after Berlina starts
  // (scripts/navidrome-app-passwords.sh writes berlina-admin.password into it).
  `${secrets}/navidrome:/run/secrets/navidrome:ro`,
  ...drives.map((d) => `${d.path}:/files/${d.id}${d.writable ? '' : ':ro'}`),
];
if (previewDir) appVolumes.push(`${previewDir}:/previews`);
if (drives.some((d) => d.usesPolicy)) appVolumes.push(`${apps.charlie_control}/elements/policy:/elements-policy`);

const override = {
  services: {
    app: {
      environment: {
        BERLINA_DRIVES: JSON.stringify(drives.map(({ path: _p, ...d }) => d)),
        BERLINA_PREVIEW_CACHE_BYTES: String(previewBytes),
        ...(previewDir ? {} : { BERLINA_PREVIEW_DIR: '' }),
      },
      volumes: appVolumes,
    },
    authelia: { volumes: [`${secrets}/authelia:/secrets:ro`] },
  },
};

// ── .config.env (single-quoted: the checks above keep quotes and $ out of every value)
const env = {
  BERLINA_SSH: server.ssh,
  BERLINA_DIR: projectDir,
  BERLINA_CONTROL: controlDir,
  BERLINA_SECRETS: secrets,
  BERLINA_PREVIEW_DIR: previewDir ?? '',
  BERLINA_EXPECTED_VOLUMES: expected.join(','),
  ...Object.fromEntries(APP_KEYS.map((k) => [`APP_${k.toUpperCase()}`, apps[k] ?? ''])),
};

const header = `Generated by scripts/config.mjs from berlina.yaml. Don't edit: change berlina.yaml and run it again.`;
function write(name, content) {
  const file = join(root, name);
  writeFileSync(`${file}.tmp`, content);
  renameSync(`${file}.tmp`, file);
  console.log(`[config] wrote ${name}`);
}
write('compose.override.yaml', `# ${header}\n${YAML.stringify(override, { lineWidth: 0 })}`);
write('.config.env', `# ${header}\n${Object.entries(env).map(([k, v]) => `${k}='${v}'`).join('\n')}\n`);
