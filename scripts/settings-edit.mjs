#!/usr/bin/env node
// Changes one key of berlina.yaml and keeps the rest of the file (comments too). Used by `berlina app add/remove`;
// runs inside Berlina's image (a server has no Node of its own), like config.mjs.
//   node settings-edit.mjs FILE set modules.kuma '{"host":"status.example.com"}'
//   node settings-edit.mjs FILE delete modules.kuma
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const [file, action, key, value] = process.argv.slice(2);
const path = key?.split('.') ?? [];
if (!YAML || !file || !['set', 'delete'].includes(action) || !path.length || path.some((p) => !/^[a-z][a-z0-9_-]*$/.test(p))) {
  console.error('usage: settings-edit.mjs FILE set|delete a.b [JSON]');
  process.exit(2);
}
const doc = YAML.parseDocument(readFileSync(file, 'utf8'));
if (doc.errors.length) {
  console.error(`${file}: ${doc.errors[0].message}`);
  process.exit(1);
}
if (action === 'set') doc.setIn(path, doc.createNode(JSON.parse(value)));
else {
  doc.deleteIn(path);
  // An empty parent (modules: {}) goes too.
  const parent = path.slice(0, -1);
  if (parent.length && doc.getIn(parent)?.items?.length === 0) doc.deleteIn(parent);
}
writeFileSync(`${file}.tmp`, doc.toString({ lineWidth: 0 }), { mode: 0o600 });
renameSync(`${file}.tmp`, file);
