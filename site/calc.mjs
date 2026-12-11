// The website's savings calculator: the same sums as the Market assistant's estimate_savings
// (app/server/catalog.ts), so the site and Charlie never disagree. site/test.mjs checks the two against each other.
// Runs in the browser (site/assets/calculator.js) and in Node (the build and the test). No dependencies.
//
//   estimateSavings(catalog, subs, { hardware, lang, support })
//     catalog  { apps, offer } as scripts/catalog.mjs loads it
//     subs     [{ service, plan?, seats?, eur_month? }]
//   Returns the same shape as the app's estimate_savings (subscriptions, replaced_by_planned_apps, not_estimated,
//   subscriptions_eur_year, berlina_costs, berlina_eur_year, saving_eur_year, assumptions).
//     support  { name, eur_month } the upkeep plan picked on the site (site/pricing.yaml), counted as the Market
//              assistant counts an install's modules.charlie.market.support; none: not counted

export const norm = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
export const round = (n) => Math.round(n * 100) / 100;
const toEur = (p, c) => (p.currency === 'USD' ? p.price * c.offer.usd_to_eur.rate : p.price);
export const monthly = (p, c) => (p.period === 'year' ? toEur(p, c) / 12 : toEur(p, c));

export function priceText(p, lang) {
  const es = lang === 'es';
  const per = { month: es ? 'mes' : 'month', year: es ? 'año' : 'year', once: es ? 'pago único' : 'one-off' }[p.period];
  const who = p.per === 'user' ? (es ? ' por persona' : ' per person') : '';
  const vat = { included: es ? 'IVA incluido' : 'VAT included', excluded: es ? 'sin IVA' : 'VAT excluded', unknown: es ? 'IVA sin indicar' : 'VAT not stated' }[p.vat];
  const billing = p.billing === 'annual' ? (es ? ', pagando el año' : ', paid yearly') : '';
  return `${p.price} ${p.currency}${p.period === 'once' ? ` (${per})` : `/${per}`}${who}${billing}, ${vat}`;
}

function matchesService(name, r) {
  const n = norm(name);
  return [r.service, ...r.aliases].some((s) => {
    const x = norm(s);
    return n === x || n.includes(x) || (x.includes(n) && n.length >= 4);
  });
}

/** Every service the catalog replaces, with its plans: the calculator's choices. */
export function services(c) {
  const out = new Map();
  for (const a of c.apps) {
    for (const r of a.replaces) {
      const s = out.get(r.service) ?? { service: r.service, plans: [] };
      if (!s.plans.includes(r.plan)) s.plans.push(r.plan);
      out.set(r.service, s);
    }
  }
  return [...out.values()].sort((x, y) => x.service.localeCompare(y.service));
}

export function estimateSavings(c, subs, opts = {}) {
  const lang = opts.lang ?? 'es';
  const es = lang === 'es';
  const counted = [];
  const coming = [];
  const unknown = [];
  const assumptions = [];
  let yearly = 0;
  for (const sub of subs) {
    const seats = Math.max(1, Math.round(sub.seats ?? 1));
    const candidates = c.apps.flatMap((a) => a.replaces.filter((r) => matchesService(sub.service, r)).map((r) => ({ a, r })));
    if (!candidates.length) {
      unknown.push({ service: sub.service, reason: es ? 'nada del catálogo lo sustituye' : 'nothing in the catalog replaces it' });
      continue;
    }
    let pick = candidates;
    if (!sub.plan) {
      const named = candidates.filter(({ r }) => norm(sub.service).split(/\s+/).some((w) => w === norm(r.plan)));
      if (named.length) pick = named;
    }
    if (sub.plan) {
      const p = norm(sub.plan);
      const byPlan = candidates.filter(({ r }) => norm(r.plan) === p || norm(r.plan).includes(p) || p.includes(norm(r.plan)));
      if (byPlan.length) pick = byPlan;
    }
    const plans = [...new Set(pick.map(({ r }) => r.plan))];
    if (plans.length > 1 && sub.eur_month == null) {
      unknown.push({ service: sub.service, reason: es ? 'hace falta saber el plan' : 'the plan is needed', plans: [...new Set(candidates.map(({ r }) => r.plan))] });
      continue;
    }
    // One plan; with a monthly and a yearly rate, the yearly one (the cheaper, so the saving isn't overstated).
    const { a, r } = [...pick].sort((x, y) => monthly(x.r, c) - monthly(y.r, c))[0];
    let eurMonth;
    let basis;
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
  const supportYear = opts.support ? opts.support.eur_month * 12 : null;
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
    support: supportYear == null ? null : { eur_year: round(supportYear), basis: `${opts.support.name}: ${opts.support.eur_month} €/${es ? 'mes' : 'month'}` },
  };
  const costYear = hardwareYear + powerYear + (supportYear ?? 0);
  for (const l of counted) {
    if (l.coverage === 'partial' && l.gap) assumptions.push(`${l.replaced_by} ${es ? 'sustituye solo en parte' : 'only partly replaces'} ${l.service} ${l.plan}: ${l.gap}`);
  }
  if (supportYear == null) assumptions.push(es ? 'sin el plan de mantenimiento: si lo contratáis, restad su precio' : "without the upkeep plan: if you take it, subtract its price");
  if (counted.some((l) => l.vat !== o.hardware.vat)) {
    assumptions.push(es ? 'los precios van como los publica cada proveedor: unos con IVA y otros sin él (ver cada línea)' : 'prices are as each vendor publishes them: some with VAT, some without (see each line)');
  }
  if (!counted.length) {
    assumptions.push(
      coming.length
        ? es ? 'lo que pagáis lo sustituirán apps que aún no están disponibles: todavía no hay ahorro' : "what you pay for would be replaced by apps that aren't available yet: no saving yet"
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
    saving_eur_year: counted.length ? round(yearly - costYear) : null,
    assumptions: [...new Set(assumptions)],
  };
}
