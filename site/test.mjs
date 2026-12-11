// The website's calculator (site/calc.mjs) must give the same figures as the Market assistant's estimate_savings
// (app/server/catalog.ts) for every service and plan in the catalog, and for the awkward cases. Needs Node 24 (it
// imports the app's TypeScript directly).   cd site && node test.mjs
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { loadCatalog } from '../scripts/catalog.mjs';
import { estimateSavings as site, services } from './calc.mjs';
import { estimateSavings as app } from '../app/server/catalog.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const base = loadCatalog(root, YAML);
let n = 0;
for (const lang of ['es', 'en']) {
  const catalog = { ...base, language: lang, site: 'https://berlina.example.com', market: { leads_to: [], support: null } };
  const cases = [];
  for (const s of services(base)) {
    for (const plan of s.plans) for (const seats of [1, 2, 5, 12]) cases.push([{ service: s.service, plan, seats }]);
    cases.push([{ service: s.service }]); // no plan: asks for it when there are several
    cases.push([{ service: s.service, eur_month: 37.5, seats: 3 }]); // their own figure
  }
  cases.push([{ service: 'Dropbox', plan: 'Standard', seats: 8 }, { service: 'ChatGPT Plus' }, { service: 'Slack' }]);
  cases.push([{ service: 'Something nobody sells' }]);
  cases.push([]);
  const plans = [null, { name: 'Hogar', eur_month: 19 }, { name: 'Oficina', eur_month: 61 }]; // as the site offers them
  for (const subs of cases) {
    for (const [hardware, support] of [[true, null], [false, null], [true, plans[1]], [true, plans[2]], [false, plans[2]]]) {
      const a = app({ ...catalog, market: { ...catalog.market, support } }, subs, { hardware });
      const b = site(base, subs, { hardware, lang, ...(support ? { support } : {}) });
      const what = `${lang} ${JSON.stringify(subs)} hardware=${hardware} support=${support?.eur_month ?? 'none'}`;
      for (const k of ['subscriptions', 'replaced_by_planned_apps', 'not_estimated', 'subscriptions_eur_year', 'berlina_eur_year', 'saving_eur_year']) {
        assert.deepEqual(b[k], a[k], `${k}: ${what}`);
      }
      assert.deepEqual(b.berlina_costs.hardware, a.berlina_costs.hardware, `hardware: ${what}`);
      assert.deepEqual(b.berlina_costs.power, a.berlina_costs.power, `power: ${what}`);
      assert.deepEqual(b.berlina_costs.support, a.berlina_costs.support, `support: ${what}`);
      n++;
    }
  }
}
console.log(`[site] the calculator matches the Market's estimate_savings in ${n} cases`);
