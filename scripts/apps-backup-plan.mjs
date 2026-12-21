#!/usr/bin/env node
// What Berlina's nightly copy takes from each connected app (apps.d/<id>.yaml, scripts/apps.mjs `backup:`), for
// scripts/lib/lifecycle.sh (`berlina backup`), which runs it in Berlina's image (the server has no Node of its own).
// Read-only. Apps with `backup: false`, without a `backup:` that names something, or run by a Berlina module that
// is on (the module's own backup copies them) are left out.
//
//   node scripts/apps-backup-plan.mjs [--settings berlina.yaml] [--apps DIR]
//
// Prints one tab-separated line per item, an app's `app` line first:
//   app ID | volume ID VOLUME | path ID PATH | dump ID CONTAINER FILE COMMAND-BASE64
// (the command in base64: it may hold quotes, tabs or $VARIABLES, which the container's shell expands).
// Exits 1, saying which, when a file has a problem: the copy goes on without that app and reports it.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { backupPlan, loadApps } from './apps.mjs';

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
if (!YAML) {
  console.error('[apps] the yaml package is missing: run "npm install" in app/ first');
  process.exit(2);
}

const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i < 0 ? null : argv[i + 1];
};
const settings = opt('--settings') ?? join(root, 'berlina.yaml');
if (!existsSync(settings)) {
  console.error(`[apps] ${settings} not found`);
  process.exit(2);
}
const cfg = YAML.parse(readFileSync(settings, 'utf8')) ?? {};
const appsDir = opt('--apps') ?? join(dirname(settings), 'apps.d');
const groups = [...new Set(['admins', 'family', ...(Array.isArray(cfg.groups) ? cfg.groups : [])])];
const catalogIds = existsSync(join(root, 'catalog', 'apps')) ? readdirSync(join(root, 'catalog', 'apps')).filter((f) => f.endsWith('.yaml')).map((f) => f.slice(0, -5)) : null;
const modules = readdirSync(join(root, 'modules')).filter((d) => existsSync(join(root, 'modules', d, 'module.mjs')));
const { apps, problems } = loadApps(appsDir, { YAML, templatesDir: join(root, 'connect', 'templates'), groups, catalogIds, modules });

const modulesOn = cfg.modules && typeof cfg.modules === 'object' ? Object.keys(cfg.modules) : [];
for (const line of backupPlan(apps, modulesOn)) console.log(line.join('\t'));
for (const p of problems) console.error(`[apps] ${p}`);
process.exit(problems.length ? 1 : 0);
