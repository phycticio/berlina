// Berlina's catalog as Charlie's market agent sees it (server/market.ts serves these as MCP tools).
// scripts/config.mjs writes the file from catalog/ in the repo (scripts/catalog.mjs checks it), marks the apps
// this Berlina already runs, and adds the market's settings from berlina.yaml (modules.charlie.market).
// Everything here is plain data in, plain data out: the agent may only state what these return.
import { readFileSync, statSync } from 'node:fs';

type Lang = 'es' | 'en';
type I18n = { es: string; en: string };
type I18nList = { es: string[]; en: string[] };

export interface Price {
  price: number;
  currency: 'EUR' | 'USD';
  period: 'month' | 'year' | 'once';
  billing: 'monthly' | 'annual' | 'once';
  vat: 'included' | 'excluded' | 'unknown';
  source: string;
  checked: string;
}

export interface Replacement extends Price {
  service: string;
  plan: string;
  aliases: string[];
  per: 'user' | 'account';
  users?: number; // how many people an account plan covers (family plans)
  min_users?: number;
  coverage: 'full' | 'partial';
  gap?: I18n;
}

export interface CatalogApp {
  id: string;
  name: string;
  category: I18n;
  status: 'available' | 'beta' | 'planned';
  module: string | null;
  installed: boolean;
  description: I18n;
  keywords: string[];
  replaces: Replacement[];
  fits: I18nList;
  does_not_fit: I18nList;
  needs: { ram_mb: number; disk_gb: number; public_internet: boolean; note?: I18n };
  sign_in: string;
  mobile: I18n | null;
  licence: string;
  upstream: string;
  maintainer_country: string;
}

export interface Catalog {
  language: Lang;
  site: string; // this Berlina's address
  apps: CatalogApp[];
  offer: {
    hardware: Price & { name: string; watts: number; watts_basis: I18n; years: number };
    electricity: { eur_kwh: number; covers: I18n; source: string; checked: string };
    usd_to_eur: { rate: number; source: string; checked: string };
  };
  market: {
    leads_to: string[]; // the consultant's addresses; empty: requests stay in Berlina only
    support: { name: string; eur_month: number } | null; // the upkeep plan, when the consultant set its price
  };
}

let cache: { path: string; mtimeMs: number; catalog: Catalog } | null = null;

/** The catalog file, read again when it changes (a new install writes it). */
export function loadCatalog(path: string): Catalog {
  const { mtimeMs } = statSync(path);
  if (cache?.path === path && cache.mtimeMs === mtimeMs) return cache.catalog;
  const catalog = JSON.parse(readFileSync(path, 'utf8')) as Catalog;
  cache = { path, mtimeMs, catalog };
  return catalog;
}

// ── Matching words: lowercase, no accents, no short or empty words.
const STOP = new Set(
  (
    'que con para por una uno unos unas los las del como mas pero sus nos tenemos tengo hay algo quiero queremos ' +
    'necesito necesitamos usamos pagamos pago este esta esto ese esa cosa cosas otra otro alguna alguno mucho ' +
    'the and for with our your that this what can could need needs want wants pay paying use using have has ' +
    'something some any thing things other app apps tool tools service services'
  ).split(' '),
);
export const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase();
const words = (s: string) => norm(s).split(/[^a-z0-9+]+/).filter((w) => w.length >= 3 && !STOP.has(w));
// "fotos" finds "foto", "backups" finds "backup": a shared start of at least 4 letters, or the whole word.
const near = (a: string, b: string) => a === b || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)));

function score(app: CatalogApp, need: string[]): number {
  const strong = [app.id, app.name, ...app.keywords, ...app.replaces.flatMap((r) => [r.service, ...r.aliases])].flatMap(words);
  const weak = [app.category.es, app.category.en, app.description.es, app.description.en, ...app.fits.es, ...app.fits.en].flatMap(words);
  let s = 0;
  for (const w of need) {
    if (strong.some((x) => near(w, x))) s += 3;
    else if (weak.some((x) => near(w, x))) s += 1;
  }
  return s;
}

const round = (n: number) => Math.round(n * 100) / 100;

function priceText(p: Price & { per?: string }, lang: Lang): string {
  const per = { month: lang === 'es' ? 'mes' : 'month', year: lang === 'es' ? 'año' : 'year', once: lang === 'es' ? 'pago único' : 'one-off' }[p.period];
  const who = p.per === 'user' ? (lang === 'es' ? ' por persona' : ' per person') : '';
  const vat = { included: lang === 'es' ? 'IVA incluido' : 'VAT included', excluded: lang === 'es' ? 'sin IVA' : 'VAT excluded', unknown: lang === 'es' ? 'IVA sin indicar' : 'VAT not stated' }[p.vat];
  const billing = p.billing === 'annual' ? (lang === 'es' ? ', pagando el año' : ', paid yearly') : '';
  return `${p.price} ${p.currency}${p.period === 'once' ? ` (${per})` : `/${per}`}${who}${billing}, ${vat}`;
}

/** What the agent gets for one app, in the install's language. */
export function appView(app: CatalogApp, lang: Lang) {
  return {
    id: app.id,
    name: app.name,
    category: app.category[lang],
    status: app.status,
    installed_here: app.installed,
    description: app.description[lang],
    fits: app.fits[lang],
    does_not_fit: app.does_not_fit[lang],
    replaces: app.replaces.map((r) => ({
      service: r.service,
      plan: r.plan,
      price: priceText(r, lang),
      coverage: r.coverage,
      ...(r.gap ? { gap: r.gap[lang] } : {}),
      source: r.source,
      checked: r.checked,
    })),
    needs: { ram_mb: app.needs.ram_mb, disk_gb: app.needs.disk_gb, public_internet: app.needs.public_internet, ...(app.needs.note ? { note: app.needs.note[lang] } : {}) },
    sign_in: app.sign_in,
    mobile: app.mobile?.[lang] ?? null,
    licence: app.licence,
    upstream: app.upstream,
    maintainer_country: app.maintainer_country,
  };
}

/**
 * Apps that match a need, best first (at most 6); an empty need lists every app. An app must match on a strong
 * word (its name, a keyword, a service it replaces): matching only its description is too loose to recommend it.
 */
export function searchApps(c: Catalog, need: string) {
  const w = words(need);
  const scored = c.apps.map((a) => ({ a, s: w.length ? score(a, w) : 3 })).filter((x) => x.s >= 3);
  scored.sort((x, y) => y.s - x.s || x.a.name.localeCompare(y.a.name));
  return scored.slice(0, w.length ? 6 : c.apps.length).map((x) => appView(x.a, c.language));
}

export function getApp(c: Catalog, id: string) {
  const a = c.apps.find((x) => x.id === id);
  return a ? appView(a, c.language) : null;
}

// A service someone names ("Dropbox Business", "google fotos") against the catalog's names and aliases.
function matchesService(name: string, r: Replacement): boolean {
  const n = norm(name);
  return [r.service, ...r.aliases].some((s) => {
    const x = norm(s);
    return n === x || n.includes(x) || (x.includes(n) && n.length >= 4);
  });
}

/** For each tool someone uses: the catalog apps that replace it, and how well; or nothing. */
export function compare(c: Catalog, tools: string[]) {
  const lang = c.language;
  return tools.map((tool) => {
    const found = c.apps
      .map((a) => ({ a, rs: a.replaces.filter((r) => matchesService(tool, r)) }))
      .filter((x) => x.rs.length)
      .map(({ a, rs }) => ({
        app: a.id,
        name: a.name,
        status: a.status,
        installed_here: a.installed,
        plans: rs
          .filter((r, i) => rs.findIndex((x) => x.service === r.service && x.plan === r.plan) === i) // monthly and yearly: one plan
          .map((r) => ({ service: r.service, plan: r.plan, coverage: r.coverage, ...(r.gap ? { gap: r.gap[lang] } : {}) })),
      }));
    return { tool, replaced_by: found };
  });
}

export interface Subscription {
  service: string;
  plan?: string;
  seats?: number;
  eur_month?: number; // what they actually pay a month for it, all seats, when they know
}

const toEur = (p: Price, c: Catalog) => (p.currency === 'USD' ? p.price * c.offer.usd_to_eur.rate : p.price);
const monthly = (p: Price, c: Catalog) => (p.period === 'year' ? toEur(p, c) / 12 : toEur(p, c));

/**
 * What the subscriptions cost a year against running Berlina: the box (spread over its years), its power and the
 * upkeep plan. Only apps that are available count towards the saving; planned ones are listed apart.
 */
export function estimateSavings(c: Catalog, subs: Subscription[], opts: { hardware?: boolean } = {}) {
  const lang = c.language;
  const es = lang === 'es';
  const counted: object[] = [];
  const coming: object[] = [];
  const unknown: object[] = [];
  const assumptions: string[] = [];
  let yearly = 0;
  for (const sub of subs) {
    const seats = Math.max(1, Math.round(sub.seats ?? 1));
    const candidates = c.apps.flatMap((a) => a.replaces.filter((r) => matchesService(sub.service, r)).map((r) => ({ a, r })));
    if (!candidates.length) {
      unknown.push({ service: sub.service, reason: es ? 'nada del catálogo lo sustituye' : 'nothing in the catalog replaces it' });
      continue;
    }
    let pick = candidates;
    // "ChatGPT Plus" as the service, with no plan: the plan named inside it.
    if (!sub.plan) {
      const named = candidates.filter(({ r }) => norm(sub.service).split(/\s+/).some((w) => w === norm(r.plan)));
      if (named.length) pick = named;
    }
    if (sub.plan) {
      const byPlan = candidates.filter(({ r }) => norm(r.plan) === norm(sub.plan!) || norm(r.plan).includes(norm(sub.plan!)) || norm(sub.plan!).includes(norm(r.plan)));
      if (byPlan.length) pick = byPlan;
    }
    const plans = [...new Set(pick.map(({ r }) => r.plan))];
    if (plans.length > 1 && sub.eur_month == null) {
      unknown.push({
        service: sub.service,
        reason: es ? 'hace falta saber el plan' : 'the plan is needed',
        plans: [...new Set(candidates.map(({ r }) => r.plan))],
      });
      continue;
    }
    // One plan; when it has a monthly and a yearly rate, the yearly one (the cheaper, so the saving isn't overstated).
    const best = [...pick].sort((x, y) => monthly(x.r, c) - monthly(y.r, c))[0]!;
    const { a, r } = best;
    let eurMonth: number;
    let basis: string;
    if (sub.eur_month != null) {
      eurMonth = sub.eur_month;
      basis = es ? 'lo que pagáis (dato vuestro)' : 'what you pay (your figure)';
    } else {
      const people = r.per === 'user' ? Math.max(seats, r.min_users ?? 1) : 1;
      eurMonth = monthly(r, c) * people;
      basis = `${priceText(r, lang)}${r.per === 'user' ? ` × ${people}` : ''}`;
      if (r.per === 'user' && r.min_users && seats < r.min_users) {
        assumptions.push(es ? `${r.service} ${r.plan} cobra un mínimo de ${r.min_users} personas` : `${r.service} ${r.plan} charges for at least ${r.min_users} people`);
      }
      if (r.per === 'account' && r.users && seats > r.users) {
        assumptions.push(es ? `${r.service} ${r.plan} cubre hasta ${r.users} personas; con ${seats} haría falta más de una cuenta` : `${r.service} ${r.plan} covers up to ${r.users} people; ${seats} would need more than one account`);
      }
      if (r.currency === 'USD') assumptions.push(es ? `${r.service}: precio en dólares, pasado a euros a ${c.offer.usd_to_eur.rate}` : `${r.service}: priced in dollars, converted at ${c.offer.usd_to_eur.rate}`);
    }
    const line = {
      service: r.service,
      plan: r.plan,
      seats,
      eur_month: round(eurMonth),
      eur_year: round(eurMonth * 12),
      basis,
      vat: r.vat,
      replaced_by: a.name,
      app: a.id,
      coverage: r.coverage,
      ...(r.gap ? { gap: r.gap[lang] } : {}),
      source: r.source,
      checked: r.checked,
    };
    if (a.status === 'planned') coming.push(line);
    else {
      counted.push(line);
      yearly += eurMonth * 12;
    }
  }
  const o = c.offer;
  const withHardware = opts.hardware !== false;
  const hardwareYear = withHardware ? toEur(o.hardware, c) / o.hardware.years : 0;
  const powerYear = (o.hardware.watts * 24 * 365 * o.electricity.eur_kwh) / 1000;
  const supportYear = c.market.support ? c.market.support.eur_month * 12 : null;
  const costs = {
    hardware: withHardware
      ? { eur_year: round(hardwareYear), basis: `${o.hardware.name}: ${priceText(o.hardware, lang)}, ${es ? `repartido en ${o.hardware.years} años` : `spread over ${o.hardware.years} years`}`, source: o.hardware.source, checked: o.hardware.checked }
      : { eur_year: 0, basis: es ? 'ya tenéis el equipo' : 'you already have the machine' },
    power: {
      eur_year: round(powerYear),
      basis: `${o.hardware.watts} W ${es ? 'de media' : 'on average'} (${o.hardware.watts_basis[lang]}) × 24 h × 365 × ${o.electricity.eur_kwh} €/kWh (${o.electricity.covers[lang]})`,
      source: o.electricity.source,
      checked: o.electricity.checked,
    },
    support: supportYear == null ? null : { eur_year: round(supportYear), basis: `${c.market.support!.name}: ${c.market.support!.eur_month} €/${es ? 'mes' : 'month'}` },
  };
  const costYear = hardwareYear + powerYear + (supportYear ?? 0);
  for (const l of counted as Array<{ service: string; plan: string; coverage: string; gap?: string; replaced_by: string }>) {
    if (l.coverage === 'partial' && l.gap) assumptions.push(`${l.replaced_by} ${es ? 'sustituye solo en parte' : 'only partly replaces'} ${l.service} ${l.plan}: ${l.gap}`);
  }
  if (supportYear == null) assumptions.push(es ? 'el plan de mantenimiento no está incluido: su precio no está configurado en esta instalación' : "the upkeep plan isn't included: its price isn't set in this install");
  if (counted.some((l) => (l as { vat: string }).vat !== o.hardware.vat)) {
    assumptions.push(es ? 'los precios van como los publica cada proveedor: unos con IVA y otros sin él (ver cada línea)' : 'prices are as each vendor publishes them: some with VAT, some without (see each line)');
  }
  if (!counted.length) {
    assumptions.push(
      coming.length
        ? es ? 'lo que pagáis lo sustituirán apps que aún no están disponibles (replaced_by_planned_apps): todavía no hay ahorro' : "what you pay for would be replaced by apps that aren't available yet (replaced_by_planned_apps): no saving yet"
        : es ? 'ninguna app disponible sustituye lo que pagáis: no hay ahorro que calcular' : 'no available app replaces what you pay for: there is no saving to work out',
    );
  }
  return {
    currency: 'EUR',
    subscriptions: counted,
    replaced_by_planned_apps: coming,
    not_estimated: unknown,
    subscriptions_eur_year: round(yearly),
    berlina_costs: costs,
    berlina_eur_year: round(costYear),
    // Nothing an available app replaces: no saving to speak of (a negative one would only be Berlina's running costs).
    saving_eur_year: counted.length ? round(yearly - costYear) : null,
    assumptions: [...new Set(assumptions)],
  };
}
