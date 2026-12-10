// Checks Berlina's catalog (catalog/apps/*.yaml, catalog/offer.yaml): every field, every module named exists for
// an available app, and no price was checked more than six months ago (the market's savings claims rest on them).
//   node scripts/catalog-check.mjs [--today YYYY-MM-DD]      (CI runs it: .github/workflows/catalog-check.yml)
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CatalogError, loadCatalog, stalePrices } from './catalog.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const YAML = createRequire(join(root, 'app', 'package.json'))('yaml');
const i = process.argv.indexOf('--today');
const today = i > 0 ? process.argv[i + 1] : new Date().toISOString().slice(0, 10);
const MAX_AGE_DAYS = 183;

let catalog;
try {
  catalog = loadCatalog(root, YAML);
} catch (err) {
  if (!(err instanceof CatalogError)) throw err;
  console.error(`[catalog] ${err.message}`);
  process.exit(1);
}
const problems = [];
for (const a of catalog.apps) {
  if (a.status !== 'planned' && !a.module && a.id !== 'berlina') problems.push(`catalog/apps/${a.id}.yaml: an ${a.status} app needs its module`);
  if (a.module && a.status !== 'planned' && !existsSync(join(root, 'modules', a.module, 'module.mjs'))) {
    problems.push(`catalog/apps/${a.id}.yaml: module "${a.module}" is not in modules/`);
  }
}
const stale = stalePrices(catalog, today, MAX_AGE_DAYS);
for (const s of stale) problems.push(`${s}: older than ${MAX_AGE_DAYS} days, check it again (price, source and date)`);
if (problems.length) {
  for (const p of problems) console.error(`[catalog] ${p}`);
  process.exit(1);
}
const prices = catalog.apps.reduce((n, a) => n + a.replaces.length, 0);
console.log(`[catalog] ${catalog.apps.length} apps, ${prices} prices, all checked within ${MAX_AGE_DAYS} days of ${today}`);
