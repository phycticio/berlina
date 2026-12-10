// Berlina's catalog: one file per app Berlina installs (or will), in catalog/apps/<id>.yaml, and the costs of
// running a Berlina box (catalog/offer.yaml). The installer, Charlie's market agent (through Berlina's app,
// app/server/market.ts) and the website read it from here.
//
//   loadCatalog(root, YAML)   reads and checks every file; throws CatalogError naming the file and field
//   stalePrices(catalog, today, days)   the prices checked more than `days` ago (scripts/catalog-check.mjs)
//
// Every price says where it comes from and when it was checked: the market's savings claims rest on them.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export class CatalogError extends Error {}

const STATUSES = ['available', 'beta', 'planned'];
const SIGN_IN = ['oidc', 'forward-auth', 'header', 'own'];
const CURRENCIES = ['EUR', 'USD'];
const PERIODS = ['month', 'year', 'once'];
const BILLING = ['monthly', 'annual', 'once'];
const VAT = ['included', 'excluded', 'unknown'];
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[a-z][a-z0-9-]{1,31}$/;

function checker(file) {
  const fail = (m) => {
    throw new CatalogError(`${file}: ${m}`);
  };
  const c = {
    fail,
    object(v, w) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`${w} must be a mapping`);
      return v;
    },
    list(v, w) {
      if (!Array.isArray(v)) fail(`${w} must be a list`);
      return v;
    },
    text(v, w, max = 400) {
      if (typeof v !== 'string' || !v.trim() || v.length > max) fail(`${w} must be a text of at most ${max} characters`);
      return v.trim();
    },
    oneOf(v, options, w) {
      if (!options.includes(v)) fail(`${w} must be one of: ${options.join(', ')}`);
      return v;
    },
    url(v, w) {
      if (typeof v !== 'string' || !/^https:\/\/[^\s]+$/.test(v)) fail(`${w} must be an https:// address`);
      return v;
    },
    date(v, w) {
      // YAML reads 2026-12-10 as a Date.
      const s = v instanceof Date ? v.toISOString().slice(0, 10) : v;
      if (typeof s !== 'string' || !DATE.test(s) || Number.isNaN(Date.parse(s))) fail(`${w} must be a date (YYYY-MM-DD)`);
      return s;
    },
    number(v, w, { min = 0, max = 1e7 } = {}) {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) fail(`${w} must be a number from ${min} to ${max}`);
      return v;
    },
    // { es: '…', en: '…' }: both languages, always.
    i18n(v, w, max) {
      c.object(v, w);
      return { es: c.text(v.es, `${w}.es`, max), en: c.text(v.en, `${w}.en`, max) };
    },
    i18nList(v, w) {
      c.object(v, w);
      const out = {};
      for (const l of ['es', 'en']) out[l] = c.list(v[l], `${w}.${l}`).map((x, i) => c.text(x, `${w}.${l}[${i}]`));
      if (out.es.length !== out.en.length) fail(`${w}: es and en must have as many entries`);
      return out;
    },
  };
  return c;
}

// A price as the vendor's page showed it: what it is per, how it is billed, VAT, the page and the date.
function price(c, p, w) {
  c.object(p, w);
  return {
    price: c.number(p.price, `${w}.price`),
    currency: c.oneOf(p.currency, CURRENCIES, `${w}.currency`),
    period: c.oneOf(p.period, PERIODS, `${w}.period`),
    billing: c.oneOf(p.billing, BILLING, `${w}.billing`),
    vat: c.oneOf(p.vat, VAT, `${w}.vat`),
    source: c.url(p.source, `${w}.source`),
    checked: c.date(p.checked, `${w}.checked`),
  };
}

function app(c, a, fileId) {
  c.object(a, 'the file');
  if (a.id !== fileId) c.fail(`id must be "${fileId}" (the file's name)`);
  const replaces = c.list(a.replaces ?? [], 'replaces').map((r, i) => {
    const w = `replaces[${i}]`;
    c.object(r, w);
    const per = c.oneOf(r.per, ['user', 'account'], `${w}.per`);
    return {
      service: c.text(r.service, `${w}.service`, 60),
      plan: c.text(r.plan, `${w}.plan`, 60),
      aliases: c.list(r.aliases ?? [], `${w}.aliases`).map((x, j) => c.text(x, `${w}.aliases[${j}]`, 60)),
      per,
      ...(r.users != null ? { users: c.number(r.users, `${w}.users`, { min: 1, max: 1000 }) } : {}),
      ...(r.min_users != null ? { min_users: c.number(r.min_users, `${w}.min_users`, { min: 1, max: 1000 }) } : {}),
      ...price(c, r, w),
      // How much of it the app covers: full, or partial with what is missing.
      coverage: c.oneOf(r.coverage ?? 'full', ['full', 'partial'], `${w}.coverage`),
      ...(r.gap != null ? { gap: c.i18n(r.gap, `${w}.gap`) } : {}),
    };
  });
  for (const r of replaces) if (r.coverage === 'partial' && !r.gap) c.fail(`replaces: ${r.service} ${r.plan} is partial, so it needs a gap`);
  const needs = c.object(a.needs, 'needs');
  return {
    id: a.id,
    name: c.text(a.name, 'name', 60),
    category: c.i18n(a.category, 'category', 40),
    status: c.oneOf(a.status, STATUSES, 'status'),
    module: a.module == null ? null : c.text(a.module, 'module', 32),
    description: c.i18n(a.description, 'description', 300),
    keywords: c.list(a.keywords ?? [], 'keywords').map((k, i) => c.text(k, `keywords[${i}]`, 40).toLowerCase()),
    replaces,
    fits: c.i18nList(a.fits ?? { es: [], en: [] }, 'fits'),
    does_not_fit: c.i18nList(a.does_not_fit ?? { es: [], en: [] }, 'does_not_fit'),
    needs: {
      ram_mb: c.number(needs.ram_mb, 'needs.ram_mb', { min: 0, max: 65536 }),
      disk_gb: c.number(needs.disk_gb, 'needs.disk_gb', { min: 0, max: 100000 }),
      ...(needs.note != null ? { note: c.i18n(needs.note, 'needs.note') } : {}),
      public_internet: needs.public_internet === true,
    },
    sign_in: c.oneOf(a.sign_in, SIGN_IN, 'sign_in'),
    mobile: a.mobile == null ? null : c.i18n(a.mobile, 'mobile'),
    licence: c.text(a.licence, 'licence', 40),
    upstream: c.url(a.upstream, 'upstream'),
    maintainer_country: c.text(a.maintainer_country, 'maintainer_country', 60),
  };
}

function offer(c, o) {
  c.object(o, 'the file');
  const hw = c.object(o.hardware, 'hardware');
  const power = c.object(o.electricity, 'electricity');
  const fx = c.object(o.usd_to_eur, 'usd_to_eur');
  return {
    hardware: {
      name: c.text(hw.name, 'hardware.name', 120),
      ...price(c, { ...hw, period: 'once', billing: 'once' }, 'hardware'),
      watts: c.number(hw.watts, 'hardware.watts', { min: 1, max: 500 }),
      watts_basis: c.i18n(hw.watts_basis, 'hardware.watts_basis'), // where the average draw comes from
      years: c.number(hw.years, 'hardware.years', { min: 1, max: 10 }),
    },
    electricity: {
      eur_kwh: c.number(power.eur_kwh, 'electricity.eur_kwh', { min: 0.01, max: 2 }),
      covers: c.i18n(power.covers, 'electricity.covers'),
      source: c.url(power.source, 'electricity.source'),
      checked: c.date(power.checked, 'electricity.checked'),
    },
    usd_to_eur: {
      rate: c.number(fx.rate, 'usd_to_eur.rate', { min: 0.3, max: 3 }),
      source: c.url(fx.source, 'usd_to_eur.source'),
      checked: c.date(fx.checked, 'usd_to_eur.checked'),
    },
  };
}

export function loadCatalog(root, YAML) {
  const dir = join(root, 'catalog', 'apps');
  const apps = readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => {
      const file = `catalog/apps/${f}`;
      const c = checker(file);
      let raw;
      try {
        raw = YAML.parse(readFileSync(join(dir, f), 'utf8'));
      } catch (err) {
        c.fail(`not valid YAML: ${err.message}`);
      }
      return app(c, raw, f.slice(0, -5));
    });
  if (!apps.length) throw new CatalogError('catalog/apps has no apps');
  for (const a of apps) if (!ID.test(a.id)) throw new CatalogError(`catalog/apps/${a.id}.yaml: the name must be lowercase letters, digits and -`);
  const c = checker('catalog/offer.yaml');
  let raw;
  try {
    raw = YAML.parse(readFileSync(join(root, 'catalog', 'offer.yaml'), 'utf8'));
  } catch (err) {
    c.fail(`not valid YAML: ${err.message}`);
  }
  return { apps, offer: offer(c, raw) };
}

/** Every dated fact older than `days` on `today` (YYYY-MM-DD), as "file: what (checked …)". */
export function stalePrices(catalog, today, days) {
  const limit = Date.parse(today) - days * 86_400_000;
  const old = [];
  const check = (file, what, checked) => {
    if (Date.parse(checked) < limit) old.push(`${file}: ${what} (checked ${checked})`);
  };
  for (const a of catalog.apps) for (const r of a.replaces) check(`catalog/apps/${a.id}.yaml`, `${r.service} ${r.plan}`, r.checked);
  const o = catalog.offer;
  check('catalog/offer.yaml', 'hardware', o.hardware.checked);
  check('catalog/offer.yaml', 'electricity', o.electricity.checked);
  check('catalog/offer.yaml', 'usd_to_eur', o.usd_to_eur.checked);
  return old;
}
