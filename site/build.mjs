// Builds Berlina's website into site/dist from what the repository already holds: the catalog (catalog/), the docs
// (docs/*.md) and the latest release's install command. Nothing on the site is written twice: an app, a price or a
// doc changes here when it changes in the repository.
//
//   cd site && npm ci && node build.mjs        then serve site/dist (any static host)
//
// Spanish at /, English at /en/. The docs are in English for now (/docs/<name>/). No cookies, no analytics, no
// third-party requests: fonts and scripts are served from the site itself.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { marked } from 'marked';
import { loadCatalog } from '../scripts/catalog.mjs';
import { estimateSavings, priceText, services } from './calc.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const out = join(here, 'dist');
const REPO = 'https://github.com/phycticio/berlina';
const SITE = 'https://berlina.mody.cloud';
// The latest release's signed installer, and the short address that _redirects sends there (shown on the pages).
const INSTALL = `${REPO}/releases/latest/download/install.sh`;
const SHORT = `${SITE}/install.sh`;
const CONTACT = 'berlina@mody.cloud';

const catalog = loadCatalog(root, YAML);
// Who offers the installation and upkeep service (LSSI art. 10). Not in the repository: Cloudflare's build gets it from
// build variables (BERLINA_LEGAL_NAME, BERLINA_LEGAL_TAX_ID, BERLINA_LEGAL_ADDRESS, BERLINA_LEGAL_UPDATED), a local
// build from site/legal.yaml (git ignores it; same keys: name, tax_id, address, updated). Without it the site shows no
// paid offer, and the production build (main on Cloudflare) refuses to go on.
function loadLegal() {
  const env = process.env;
  let l = env.BERLINA_LEGAL_NAME
    ? { name: env.BERLINA_LEGAL_NAME, tax_id: env.BERLINA_LEGAL_TAX_ID, address: env.BERLINA_LEGAL_ADDRESS, updated: env.BERLINA_LEGAL_UPDATED }
    : existsSync(join(here, 'legal.yaml'))
      ? YAML.parse(readFileSync(join(here, 'legal.yaml'), 'utf8'))
      : null;
  if (l) {
    for (const k of ['name', 'tax_id', 'address', 'updated']) if (!l[k]) throw new Error(`legal details: ${k} is missing`);
    l = { ...l, updated: String(l.updated), email: CONTACT, kind: { es: 'profesional autónoma', en: 'self-employed professional' } };
  } else if (env.WORKERS_CI_BRANCH === 'main') {
    throw new Error('the production site needs the legal details: set BERLINA_LEGAL_* in the Cloudflare build variables (site/README.md)');
  }
  return l;
}
const legal = loadLegal();
// The consultancy's prices (site/pricing.yaml): shown, and counted by the calculator, only with the seller's details.
function loadPricing() {
  const p = YAML.parse(readFileSync(join(here, 'pricing.yaml'), 'utf8'));
  for (const plan of p.plans) {
    for (const k of ['id', 'name', 'for', 'install_eur', 'month_eur', 'vat', 'includes']) if (plan[k] == null) throw new Error(`pricing.yaml: ${plan.id ?? '?'}.${k} is missing`);
    if (!['included', 'excluded'].includes(plan.vat)) throw new Error(`pricing.yaml: ${plan.id}.vat must be included or excluded`);
  }
  for (const k of ['hour_eur', 'urgent_visit_hour_eur', 'hardware']) if (p.extras?.[k] == null) throw new Error(`pricing.yaml: extras.${k} is missing`);
  return p;
}
const pricing = legal ? loadPricing() : null;
const version = JSON.parse(readFileSync(join(root, 'app', 'package.json'), 'utf8')).version;

// ── helpers
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const eur = (n, lang) => new Intl.NumberFormat(lang === 'es' ? 'es-ES' : 'en-GB', { style: 'currency', currency: 'EUR', maximumFractionDigits: 0 }).format(n);
const date = (d, lang) => new Date(`${d}T12:00:00Z`).toLocaleDateString(lang === 'es' ? 'es-ES' : 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
function write(path, html) {
  const file = join(out, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, html);
}

const T = {
  es: {
    home: '/', apps: '/apps/', savings: '/ahorro/', legal: '/aviso-legal/', legalName: 'Aviso legal y privacidad', pricing: '/precios/', docs: '/docs/install-ubuntu/', other: '/en/', otherName: 'English',
    nav: ['Apps', 'Ahorro', 'Precios', 'Documentación', 'Código'],
    tagline: 'Vuestro propio servidor, en casa o en la oficina',
    lead: 'Berlina reúne en una web vuestros archivos, un solo inicio de sesión para todas las apps y apps que sustituyen suscripciones que hoy pagáis. Funciona en un equipo vuestro, un mini PC con Ubuntu o un Mac, y vuestros datos no salen de él.',
    ctaInstall: 'Instalarlo', ctaSavings: 'Calcular el ahorro', ctaHelp: 'Que os lo instalemos',
    free: 'Software libre (AGPL-3.0). Gratis para siempre.',
    features: [
      ['Archivos', 'Vuestros discos y carpetas en el navegador: subir, descargar, ver las fotos (también RAW), papelera, enlaces para compartir con fecha de caducidad y contraseña, y quién puede ver o cambiar cada carpeta.'],
      ['Un solo inicio de sesión', 'Authelia delante de todo, con llaves de acceso (passkeys) o un segundo factor, e inicio de sesión único para las apps. Cada persona ve solo lo que necesita.'],
      ['Apps', 'Uptime Kuma, para saber que todo funciona y recibir avisos, y Charlie, un asistente de IA con el proveedor que elijáis (Mistral, OpenAI, Anthropic, o modelos en vuestro propio equipo). Vendrán más.'],
      ['Cuidado de serie', 'Copias cifradas cada noche a otro disco o a S3, actualizaciones con copia previa y vuelta atrás automática, un diagnóstico y un kit de recuperación.'],
    ],
    appsTitle: 'Las apps', appsLead: 'Lo que Berlina instala hoy y lo que viene, con lo que hace y lo que no.',
    available: 'Disponible', beta: 'En pruebas', planned: 'Próximamente',
    replaces: 'Sustituye', partly: 'en parte', fully: 'del todo',
    installTitle: 'Instalarlo', installLead: 'Una orden. El instalador comprueba la firma de la versión antes de instalar nada, revisa el equipo y hace unas pocas preguntas.',
    ubuntu: 'Ubuntu 24.04 (como root)', mac: 'Mac con macOS 14 o posterior y Homebrew (sin sudo)',
    installMore: 'Paso a paso', needs: 'Hace falta un equipo encendido siempre (2 GB de memoria, 4 GB con Charlie), un dominio vuestro y, para entrar desde fuera, los puertos 80 y 443 abiertos.',
    helpTitle: '¿Preferís que os lo instalemos?',
    helpLead: 'Instalamos Berlina en vuestro equipo (o os ayudamos a elegirlo), pasamos vuestros archivos y cuentas desde los servicios que usáis hoy y lo mantenemos al día: copias comprobadas, actualizaciones y ayuda cuando haga falta.',
    helpCta: 'Escribidnos', helpNote: 'Contadnos qué usáis hoy y cuántas personas sois, y os decimos qué haría falta y cuánto costaría.',
    savingsTitle: '¿Cuánto ahorraríais?',
    savingsLead: 'Elegid lo que pagáis hoy. El cálculo usa los precios que cada proveedor publica en su web (con la fecha en que los comprobamos) y resta lo que cuesta tener Berlina: el equipo, repartido en cuatro años, y su luz. Es el mismo cálculo que hace el asistente Mercado de Charlie.',
    service: 'Servicio', plan: 'Plan', people: 'Personas', pay: 'Pagáis (€/mes, opcional)', add: 'Añadir otro', remove: 'Quitar',
    haveMachine: 'Ya tenemos el equipo', calc: 'Calcular',
    savingsPlan: 'y, si lo elegís abajo, nuestro plan de mantenimiento', upkeep: 'Plan de mantenimiento', noPlan: 'Ninguno: lo mantenemos nosotros',
    pricingTitle: 'Precios', pricingLead: 'Berlina es gratis y lo podéis instalar vosotros. Si preferís no ocuparos, lo instalamos en vuestro equipo y lo mantenemos al día.',
    install: 'Instalación', from: 'desde', month: 'mes', year: 'año', orYear: 'o', vatIn: 'IVA incluido', vatOut: '+ IVA', withVat: 'con IVA', extraPerson: 'cada persona más', includes: 'Incluye',
    extrasTitle: 'Fuera del plan', hour: 'Hora de trabajo', urgent: 'Visita urgente, por hora, más el desplazamiento',
    leave: 'Si dejáis el plan, Berlina sigue funcionando: os quedáis con la documentación y el kit de recuperación.',
    pricingSummary: (h, o) => `Plan Hogar ${h}; plan Oficina ${o}.`, seePricing: 'Ver precios',
    docsTitle: 'Documentación', docsNote: 'La documentación está en inglés por ahora.',
    footer: 'Berlina es software libre bajo la licencia GNU AGPL-3.0.', security: 'Seguridad', changes: 'Novedades', privacy: 'Esta web no usa cookies ni analítica, ni carga nada de otros sitios.',
    appPage: { fits: 'Para qué sirve', notFits: 'Lo que no hace', needs: 'Necesita', mem: 'de memoria', disk: 'de disco', internet: 'acceso desde internet', signIn: 'Inicio de sesión', mobile: 'En el móvil', licence: 'Licencia', upstream: 'Proyecto', country: 'Mantenido en', price: 'Precio', checked: 'Comprobado', source: 'fuente', gap: 'Lo que falta' },
    signIn: { oidc: 'con Berlina (OpenID Connect)', 'forward-auth': 'con Berlina, delante de la app', header: 'con Berlina (cabecera)', own: 'la de la propia app' },
    version: 'Versión',
  },
  en: {
    home: '/en/', apps: '/en/apps/', savings: '/en/savings/', legal: '/en/legal/', legalName: 'Legal notice and privacy', pricing: '/en/pricing/', docs: '/docs/install-ubuntu/', other: '/', otherName: 'Español',
    nav: ['Apps', 'Savings', 'Pricing', 'Docs', 'Code'],
    tagline: 'Your own server, at home or in the office',
    lead: 'Berlina brings together, on one web page, your files, one sign-in for every app and apps that replace subscriptions you pay for today. It runs on a machine of yours, a mini PC with Ubuntu or a Mac, and your data stays on it.',
    ctaInstall: 'Install it', ctaSavings: 'Work out the saving', ctaHelp: 'Have it installed',
    free: 'Free software (AGPL-3.0). Free of charge, for good.',
    features: [
      ['Files', 'Your drives and folders in the browser: upload, download, view photos (RAW too), trash, share links with an expiry and a password, and who may see or change each folder.'],
      ['One sign-in', 'Authelia in front of everything, with passkeys or a second factor, and single sign-on for the apps. Each person sees only what they need.'],
      ['Apps', 'Uptime Kuma, to know everything is up and get alerts, and Charlie, an AI assistant with the provider you choose (Mistral, OpenAI, Anthropic, or models on your own machine). More are coming.'],
      ['Looked after', 'Encrypted backups every night to another disk or S3, updates with a copy first and an automatic rollback, a health check and a recovery kit.'],
    ],
    appsTitle: 'The apps', appsLead: 'What Berlina installs today and what is coming, with what each does and doesn’t do.',
    available: 'Available', beta: 'Beta', planned: 'Coming',
    replaces: 'Replaces', partly: 'partly', fully: 'fully',
    installTitle: 'Install it', installLead: 'One command. The installer checks the release’s signature before it installs anything, checks the machine and asks a few questions.',
    ubuntu: 'Ubuntu 24.04 (as root)', mac: 'A Mac with macOS 14 or newer and Homebrew (no sudo)',
    installMore: 'Step by step', needs: 'You need a machine that stays on (2 GB of memory, 4 GB with Charlie), a domain of yours and, to reach it from outside, ports 80 and 443 open.',
    helpTitle: 'Would you rather have it installed?',
    helpLead: 'We install Berlina on your machine (or help you choose one), move your files and accounts over from the services you use today and keep it up to date: checked backups, updates and help when you need it.',
    helpCta: 'Write to us', helpNote: 'Tell us what you use today and how many people you are, and we’ll tell you what it would take and what it would cost.',
    savingsTitle: 'What would you save?',
    savingsLead: 'Choose what you pay for today. The sums use the prices each vendor publishes on its website (with the day we checked them) and take off what Berlina costs to run: the machine, spread over four years, and its electricity. It is the same calculation Charlie’s Market assistant makes.',
    service: 'Service', plan: 'Plan', people: 'People', pay: 'You pay (€/month, optional)', add: 'Add another', remove: 'Remove',
    haveMachine: 'We already have the machine', calc: 'Calculate',
    savingsPlan: 'and, if you choose it below, our upkeep plan', upkeep: 'Upkeep plan', noPlan: 'None: we look after it ourselves',
    pricingTitle: 'Pricing', pricingLead: 'Berlina is free and you can install it yourselves. If you’d rather not, we install it on your machine and keep it up to date.',
    install: 'Installation', from: 'from', month: 'month', year: 'year', orYear: 'or', vatIn: 'VAT included', vatOut: '+ VAT', withVat: 'with VAT', extraPerson: 'each extra person', includes: 'Includes',
    extrasTitle: 'Outside the plan', hour: 'An hour of work', urgent: 'An urgent visit, per hour, plus travel',
    leave: 'If you stop the plan, Berlina keeps working: you keep the documentation and the recovery kit.',
    pricingSummary: (h, o) => `Home plan ${h}; Office plan ${o}.`, seePricing: 'See pricing',
    docsTitle: 'Documentation', docsNote: '',
    footer: 'Berlina is free software under the GNU AGPL-3.0 licence.', security: 'Security', changes: 'Changes', privacy: 'This site uses no cookies or analytics, and loads nothing from other sites.',
    appPage: { fits: 'Good for', notFits: 'What it doesn’t do', needs: 'Needs', mem: 'of memory', disk: 'of disk', internet: 'access from the internet', signIn: 'Sign-in', mobile: 'On the phone', licence: 'Licence', upstream: 'Project', country: 'Maintained in', price: 'Price', checked: 'Checked', source: 'source', gap: 'What is missing' },
    signIn: { oidc: 'with Berlina (OpenID Connect)', 'forward-auth': 'with Berlina, in front of the app', header: 'with Berlina (header)', own: 'the app’s own' },
    version: 'Version',
  },
};

const LOGO = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#14213d"/><path d="M10 8h7.2c3.3 0 5.3 1.6 5.3 4.2 0 1.7-.9 2.9-2.4 3.5 1.9.5 3.1 1.9 3.1 3.9 0 2.9-2.2 4.4-5.7 4.4H10V8zm3.3 6.4h3.4c1.5 0 2.4-.7 2.4-1.9s-.9-1.8-2.4-1.8h-3.4v3.7zm0 6.9h3.8c1.7 0 2.6-.7 2.6-2s-.9-2-2.6-2h-3.8v4z" fill="#fca311"/></svg>';

function page({ lang, path, title, description, body, other, scripts = '' }) {
  const t = T[lang];
  const links = [t.apps, t.savings, t.pricing, t.docs, REPO];
  const nav = t.nav
    .map((n, i) => [n, links[i]])
    .filter(([, l]) => pricing || l !== t.pricing)
    .map(([n, l]) => `<a href="${l}"${path === l ? ' aria-current="page"' : ''}>${n}</a>`)
    .join('');
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${SITE}${path}">
${other ? `<link rel="alternate" hreflang="${lang === 'es' ? 'en' : 'es'}" href="${SITE}${other}">` : ''}
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${SITE}${path}">
<meta property="og:type" content="website">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/site.css">
</head>
<body>
<header class="top"><div class="wrap">
<a class="brand" href="${t.home}">${LOGO}<span>Berlina</span></a>
<nav>${nav}<a class="lang" href="${other ?? t.other}" hreflang="${lang === 'es' ? 'en' : 'es'}">${t.otherName}</a></nav>
</div></header>
<main>
${body}
</main>
<footer><div class="wrap">
<p>${t.footer} <a href="${REPO}/blob/main/LICENSE">AGPL-3.0</a> · <a href="${REPO}/blob/main/SECURITY.md">${t.security}</a> · <a href="${REPO}/blob/main/CHANGELOG.md">${t.changes}</a> · ${t.version} ${esc(version)} · <a href="mailto:${CONTACT}">${CONTACT}</a> · <a href="${t.legal}">${t.legalName}</a></p>
<p class="muted">${t.privacy}</p>
</div></footer>
${scripts}
</body>
</html>
`;
}

const replacedServices = (a) => [...new Set(a.replaces.map((r) => r.service))];
const statusBadge = (a, t) => `<span class="badge ${a.status}">${t[a.status]}</span>`;

function appCard(a, lang) {
  const t = T[lang];
  const s = replacedServices(a);
  return `<article class="card" id="${a.id}">
<h3><a href="${t.apps}#${a.id}">${esc(a.name)}</a> ${statusBadge(a, t)}</h3>
<p class="muted">${esc(a.category[lang])}</p>
<p>${esc(a.description[lang])}</p>
${s.length ? `<p class="small"><strong>${t.replaces}:</strong> ${s.map(esc).join(', ')}</p>` : ''}
</article>`;
}

const order = (apps) => [...apps].sort((x, y) => ['available', 'beta', 'planned'].indexOf(x.status) - ['available', 'beta', 'planned'].indexOf(y.status) || (x.id === 'berlina' ? -1 : y.id === 'berlina' ? 1 : x.name.localeCompare(y.name)));

function installBlock(lang) {
  const t = T[lang];
  return `<section class="band" id="install"><div class="wrap">
<h2>${t.installTitle}</h2>
<p>${t.installLead}</p>
<p class="label">${t.ubuntu}</p>
<pre class="cmd"><code>curl -fsSL ${SHORT} | sudo sh</code></pre>
<p class="label">${t.mac}</p>
<pre class="cmd"><code>curl -fsSL ${SHORT} | sh</code></pre>
<p>${t.needs}</p>
<p>${t.installMore}: <a href="/docs/install-ubuntu/">Ubuntu</a> · <a href="/docs/install-mac/">Mac</a> · <a href="/docs/after-install/">${lang === 'es' ? 'después de instalar' : 'after the install'}</a></p>
</div></section>`;
}

// ── prices
const planOf = (id) => pricing.plans.find((p) => p.id === id);
const vatText = (p, lang) => (p.vat === 'included' ? T[lang].vatIn : T[lang].vatOut);
const money = (n, lang) => new Intl.NumberFormat(lang === 'es' ? 'es-ES' : 'en-GB', { style: 'currency', currency: 'EUR', minimumFractionDigits: Number.isInteger(n) ? 0 : 2 }).format(n);
const monthText = (p, lang) => `${money(p.month_eur, lang)}/${T[lang].month} ${vatText(p, lang)}`;

function pricingPage(lang) {
  const t = T[lang];
  const x = pricing.extras;
  const withVat = (n) => Math.round(n * (1 + pricing.vat_rate) * 100) / 100;
  const cards = pricing.plans
    .map((p) => `<article class="card plan" id="${p.id}">
<h2>${esc(p.name[lang])}</h2>
<p class="muted">${esc(p.for[lang])}</p>
<p class="big">${money(p.month_eur, lang)}<span class="small">/${t.month}</span></p>
<p>${vatText(p, lang)}${p.year_eur ? ` · ${t.orYear} ${money(p.year_eur, lang)}/${t.year}` : ''}${p.extra_person_month_eur ? ` · ${t.extraPerson}: ${money(p.extra_person_month_eur, lang)}/${t.month}` : ''}</p>
<p><strong>${t.install}:</strong> ${p.install_from ? `${t.from} ` : ''}${money(p.install_eur, lang)} ${vatText(p, lang)}</p>
<h3>${t.includes}</h3>
<ul>${p.includes[lang].map((i) => `<li>${esc(i)}</li>`).join('')}</ul>
</article>`)
    .join('\n');
  const subject = encodeURIComponent(lang === 'es' ? 'Instalar Berlina' : 'Installing Berlina');
  const body = `<section class="hero small"><div class="wrap"><h1>${t.pricingTitle}</h1><p class="lead">${t.pricingLead}</p></div></section>
<div class="wrap page">
<div class="grid two">${cards}</div>
<h2>${t.extrasTitle}</h2>
<ul>
<li>${t.hour}: ${money(x.hour_eur, lang)} ${t.vatOut} (${money(withVat(x.hour_eur), lang)} ${t.withVat})</li>
<li>${t.urgent}: ${money(x.urgent_visit_hour_eur, lang)} ${t.vatOut} (${money(withVat(x.urgent_visit_hour_eur), lang)} ${t.withVat})</li>
<li>${esc(x.hardware[lang])}</li>
</ul>
<p>${t.leave}</p>
<p><a class="button" href="mailto:${CONTACT}?subject=${subject}">${t.helpCta}: ${CONTACT}</a></p>
<p class="muted small">${lang === 'es' ? 'Lo ofrece' : 'Offered by'} ${esc(legal.name)}, ${esc(legal.kind[lang])} · <a href="${t.legal}">${t.legalName}</a> · ${lang === 'es' ? 'Precios del' : 'Prices as of'} ${date(String(pricing.updated), lang)}</p>
</div>`;
  write(join(t.pricing, 'index.html'), page({ lang, path: t.pricing, other: T[lang === 'es' ? 'en' : 'es'].pricing, title: `${t.pricingTitle} · Berlina`, description: t.pricingLead, body }));
}

function helpBlock(lang) {
  const t = T[lang];
  if (!legal) return '';
  const subject = encodeURIComponent(lang === 'es' ? 'Instalar Berlina' : 'Installing Berlina');
  return `<section class="band alt" id="help"><div class="wrap">
<h2>${t.helpTitle}</h2>
<p>${t.helpLead}</p>
<p><a class="button" href="mailto:${CONTACT}?subject=${subject}">${t.helpCta}: ${CONTACT}</a></p>
<p class="muted">${t.helpNote}</p>
${pricing ? `<p>${t.pricingSummary(monthText(planOf('home'), lang), monthText(planOf('office'), lang))} <a href="${t.pricing}">${t.seePricing}</a></p>` : ''}
<p class="muted small">${lang === 'es' ? 'Lo ofrece' : 'Offered by'} ${esc(legal.name)}, ${esc(legal.kind[lang])} · <a href="${t.legal}">${t.legalName}</a></p>
</div></section>`;
}

// ── home
function home(lang) {
  const t = T[lang];
  const apps = order(catalog.apps);
  const body = `<section class="hero"><div class="wrap">
<h1>${t.tagline}</h1>
<p class="lead">${t.lead}</p>
<p class="actions"><a class="button" href="#install">${t.ctaInstall}</a> <a class="button ghost" href="${t.savings}">${t.ctaSavings}</a> ${legal ? `<a class="button ghost" href="#help">${t.ctaHelp}</a>` : ''}</p>
<p class="muted">${t.free}</p>
</div></section>
<section><div class="wrap grid four">
${t.features.map(([h, p]) => `<div><h2 class="h3">${h}</h2><p>${p}</p></div>`).join('\n')}
</div></section>
<section class="band"><div class="wrap">
<h2>${t.appsTitle}</h2>
<p>${t.appsLead}</p>
<div class="grid three">${apps.map((a) => appCard(a, lang)).join('\n')}</div>
</div></section>
${installBlock(lang)}
${helpBlock(lang)}`;
  write(lang === 'es' ? 'index.html' : 'en/index.html', page({ lang, path: t.home, other: T[lang === 'es' ? 'en' : 'es'].home, title: `Berlina · ${t.tagline}`, description: t.lead, body }));
}

// ── apps, in full
function appsPage(lang) {
  const t = T[lang];
  const p = t.appPage;
  const list = (xs) => (xs.length ? `<ul>${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
  const sections = order(catalog.apps).map((a) => {
    const needs = [`${a.needs.ram_mb} MB ${p.mem}`, `${a.needs.disk_gb} GB ${p.disk}`, ...(a.needs.public_internet ? [p.internet] : []), ...(a.needs.note ? [a.needs.note[lang]] : [])].join(', ');
    // One row per plan and billing, as the vendor publishes it.
    const rows = a.replaces
      .map((r) => `<tr><td>${esc(r.service)}</td><td>${esc(r.plan)}</td><td>${esc(priceText(r, lang))}${r.min_users ? ` (min. ${r.min_users})` : ''}</td><td>${r.coverage === 'full' ? t.fully : `${t.partly}${r.gap ? `: ${esc(r.gap[lang])}` : ''}`}</td><td><a href="${esc(r.source)}" rel="nofollow noopener">${date(r.checked, lang)}</a></td></tr>`)
      .join('\n');
    return `<section class="app" id="${a.id}">
<h2>${esc(a.name)} ${statusBadge(a, t)}</h2>
<p class="muted">${esc(a.category[lang])}</p>
<p>${esc(a.description[lang])}</p>
<div class="grid two">
<div><h3>${p.fits}</h3>${list(a.fits[lang])}</div>
<div><h3>${p.notFits}</h3>${list(a.does_not_fit[lang])}</div>
</div>
<dl class="facts">
<dt>${p.needs}</dt><dd>${esc(needs)}</dd>
<dt>${p.signIn}</dt><dd>${esc(t.signIn[a.sign_in] ?? a.sign_in)}</dd>
${a.mobile ? `<dt>${p.mobile}</dt><dd>${esc(a.mobile[lang])}</dd>` : ''}
<dt>${p.licence}</dt><dd>${esc(a.licence)}</dd>
<dt>${p.upstream}</dt><dd><a href="${esc(a.upstream)}" rel="noopener">${esc(a.upstream.replace(/^https?:\/\//, ''))}</a></dd>
<dt>${p.country}</dt><dd>${esc(a.maintainer_country)}</dd>
</dl>
${rows ? `<h3>${t.replaces}</h3><div class="scroll"><table><thead><tr><th>${t.service}</th><th>${t.plan}</th><th>${p.price}</th><th></th><th>${p.checked}</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
</section>`;
  });
  const body = `<section class="hero small"><div class="wrap"><h1>${t.appsTitle}</h1><p class="lead">${t.appsLead}</p></div></section>
<div class="wrap">${sections.join('\n')}</div>
${helpBlock(lang)}`;
  write(join(t.apps, 'index.html'), page({ lang, path: t.apps, other: T[lang === 'es' ? 'en' : 'es'].apps, title: `${t.appsTitle} · Berlina`, description: t.appsLead, body }));
}

// ── savings calculator
function savingsPage(lang) {
  const t = T[lang];
  const o = catalog.offer;
  // An example the page shows before anyone touches it, worked out at build time (and again in the browser).
  const example = estimateSavings(catalog, [{ service: 'Dropbox', plan: 'Standard', seats: 5 }], { lang });
  const lead = pricing ? t.savingsLead.replace(/(y su luz|and its electricity)\./, `$1, ${t.savingsPlan}.`) : t.savingsLead;
  const planSelect = pricing
    ? `<p><label>${t.upkeep} <select id="upkeep"><option value="">${t.noPlan}</option>${pricing.plans.map((p) => `<option value="${p.id}">${esc(p.name[lang])}: ${monthText(p, lang)}${p.extra_person_month_eur ? ` (${t.extraPerson} ${lang === 'es' ? 'desde la' : 'from the'} ${p.people_included + 1}${lang === 'es' ? 'ª' : 'th'}: ${money(p.extra_person_month_eur, lang)})` : ''}</option>`).join('')}</select></label> <a class="small" href="${t.pricing}">${t.seePricing}</a></p>`
    : '';
  const body = `<section class="hero small"><div class="wrap"><h1>${t.savingsTitle}</h1><p class="lead">${lead}</p></div></section>
<div class="wrap page">
<form id="calc" class="calc" data-lang="${lang}" autocomplete="off">
<div id="rows"></div>
<p><button type="button" id="add" class="button ghost">${t.add}</button></p>
<p><label><input type="checkbox" id="have"> ${t.haveMachine}</label></p>
${planSelect}
</form>
<div id="result" aria-live="polite">
<noscript><p>${lang === 'es' ? 'La calculadora necesita JavaScript. Ejemplo' : 'The calculator needs JavaScript. An example'}: Dropbox Standard, 5 ${lang === 'es' ? 'personas' : 'people'}: ${eur(example.subscriptions_eur_year, lang)}/${lang === 'es' ? 'año' : 'year'}; Berlina ${eur(example.berlina_eur_year, lang)}/${lang === 'es' ? 'año' : 'year'}.</p></noscript>
</div>
<p class="muted small">${lang === 'es' ? 'Equipo de referencia' : 'Reference machine'}: <a href="${esc(o.hardware.source)}" rel="nofollow noopener">${esc(o.hardware.name)}</a>, ${esc(priceText(o.hardware, lang))} (${date(o.hardware.checked, lang)}). ${lang === 'es' ? 'Luz' : 'Electricity'}: ${o.electricity.eur_kwh} €/kWh, <a href="${esc(o.electricity.source)}" rel="nofollow noopener">${esc(o.electricity.covers[lang])}</a>. ${lang === 'es' ? 'Dólar' : 'Dollar'}: <a href="${esc(o.usd_to_eur.source)}" rel="nofollow noopener">${o.usd_to_eur.rate} €</a>.</p>
</div>
${helpBlock(lang)}`;
  const scripts = `<script type="module" src="/assets/calculator.js"></script>`;
  write(join(t.savings, 'index.html'), page({ lang, path: t.savings, other: T[lang === 'es' ? 'en' : 'es'].savings, title: `${t.savingsTitle} · Berlina`, description: lead, body, scripts }));
}

// ── docs: docs/*.md, links between them made site links, links to the repository made GitHub links
const DOCS = [
  ['install-ubuntu', 'Installing on Ubuntu'],
  ['install-mac', 'Installing on a Mac'],
  ['after-install', 'After the install'],
  ['maintenance', 'Backups, updates and help'],
  ['apps', 'Apps: Uptime Kuma and Charlie'],
  ['connected-apps', 'Connected apps'],
  ['troubleshooting', 'When something goes wrong'],
];
function docsPages() {
  const have = new Set(readdirSync(join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)));
  for (const n of have) if (!DOCS.some(([id]) => id === n)) throw new Error(`docs/${n}.md is not in site/build.mjs's DOCS list`);
  const renderer = new marked.Renderer();
  const link = renderer.link.bind(renderer);
  renderer.link = (tok) => {
    let href = tok.href;
    const m = /^([a-z-]+)\.md(#.*)?$/.exec(href);
    if (m && have.has(m[1])) href = `/docs/${m[1]}/${m[2] ?? ''}`;
    else if (href.startsWith('../')) href = `${REPO}/blob/main/${href.slice(3)}`;
    return link({ ...tok, href });
  };
  for (const [id, name] of DOCS) {
    if (!have.has(id)) throw new Error(`docs/${id}.md is missing`);
    const md = readFileSync(join(root, 'docs', `${id}.md`), 'utf8');
    const html = marked.parse(md, { renderer, gfm: true });
    const side = DOCS.map(([d, n]) => `<li><a href="/docs/${d}/"${d === id ? ' aria-current="page"' : ''}>${esc(n)}</a></li>`).join('');
    const body = `<div class="wrap docs"><aside><p class="label">${T.en.docsTitle}</p><ul>${side}</ul><p class="small muted">Español: <a href="/">inicio</a></p></aside><article class="prose">${html}<p class="small muted"><a href="${REPO}/blob/main/docs/${id}.md">Edit this page on GitHub</a></p></article></div>`;
    write(`docs/${id}/index.html`, page({ lang: 'en', path: `/docs/${id}/`, title: `${name} · Berlina`, description: `${name}: Berlina's documentation.`, body }));
  }
}

// ── legal notice and privacy (LSSI art. 10; GDPR art. 13): who offers the service, and what happens to an email
function legalPage(lang) {
  const t = T[lang];
  const es = lang === 'es';
  const L = legal ?? { name: 'Berlina', email: CONTACT, updated: '2026-12-11', kind: { es: '', en: '' } };
  const body = es
    ? `<section class="hero small"><div class="wrap"><h1>Aviso legal y privacidad</h1></div></section>
<div class="wrap page prose">
${legal ? `<h2>Quién ofrece el servicio</h2>
<dl class="facts">
<dt>Titular</dt><dd>${esc(L.name)}, ${esc(L.kind.es)}</dd>
<dt>NIF</dt><dd>${esc(L.tax_id)}</dd>
<dt>Domicilio</dt><dd>${esc(L.address)}</dd>
<dt>Email</dt><dd><a href="mailto:${esc(L.email)}">${esc(L.email)}</a></dd>
</dl>
<p>Esta web presenta Berlina y el servicio de instalación y mantenimiento que ofrece ${esc(L.name)}. Berlina es software libre bajo la licencia <a href="${REPO}/blob/main/LICENSE">GNU AGPL-3.0</a>: se puede descargar, usar y modificar gratis; lo que se contrata es el trabajo de instalarlo, migrar los datos y mantenerlo. Los precios de otros servicios que aparecen en la web son los que cada proveedor publica, con la fecha en que se comprobaron; las marcas citadas son de sus dueños.</p>` : ''}
<h2>Privacidad</h2>
<p>Esta web no usa cookies, ni analítica, ni carga nada de otros sitios. La calculadora de ahorro funciona en vuestro navegador: lo que escribís en ella no se envía a ningún sitio.</p>
<p>Si nos escribís a <a href="mailto:${esc(L.email)}">${esc(L.email)}</a>, la responsable de esos datos es ${esc(L.name)} (datos de arriba). Los usamos solo para contestaros y, si lo pedís, preparar un presupuesto o prestar el servicio (base legal: vuestra petición y, en su caso, el contrato). No se ceden a nadie salvo obligación legal. Se guardan mientras dure la conversación o el servicio y, después, el tiempo que exijan las obligaciones fiscales. Podéis pedir acceso, rectificación, supresión, oposición, limitación o portabilidad escribiendo a ese mismo email, y reclamar ante la <a href="https://www.aepd.es">Agencia Española de Protección de Datos</a>.</p>
<p>La web la sirve Cloudflare, que como cualquier servidor web recibe la dirección IP de quien la visita para entregar las páginas.</p>
<p class="muted small">Actualizado el ${date(String(L.updated), 'es')}.</p>
</div>`
    : `<section class="hero small"><div class="wrap"><h1>Legal notice and privacy</h1></div></section>
<div class="wrap page prose">
${legal ? `<h2>Who offers the service</h2>
<dl class="facts">
<dt>Provider</dt><dd>${esc(L.name)}, ${esc(L.kind.en)}</dd>
<dt>Tax ID (NIF)</dt><dd>${esc(L.tax_id)}</dd>
<dt>Address</dt><dd>${esc(L.address)}</dd>
<dt>Email</dt><dd><a href="mailto:${esc(L.email)}">${esc(L.email)}</a></dd>
</dl>
<p>This site presents Berlina and the installation and upkeep service offered by ${esc(L.name)}. Berlina is free software under the <a href="${REPO}/blob/main/LICENSE">GNU AGPL-3.0</a> licence: anyone may download, use and change it free of charge; what is paid for is the work of installing it, moving the data over and keeping it up to date. Other services' prices on this site are as each vendor publishes them, with the day they were checked; the brands named belong to their owners.</p>` : ''}
<h2>Privacy</h2>
<p>This site uses no cookies or analytics and loads nothing from other sites. The savings calculator runs in your browser: what you type in it is sent nowhere.</p>
<p>If you write to <a href="mailto:${esc(L.email)}">${esc(L.email)}</a>, the controller of that data is ${esc(L.name)} (details above). It is used only to answer you and, if you ask, to prepare a quote or provide the service (legal basis: your request and, where it applies, the contract). It is not passed on to anyone unless the law requires it. It is kept while the conversation or the service lasts and then for as long as tax obligations require. You can ask for access, correction, deletion, objection, restriction or portability at the same address, and complain to Spain's <a href="https://www.aepd.es">data protection agency (AEPD)</a>.</p>
<p>The site is served by Cloudflare, which, like any web server, receives visitors' IP addresses to deliver the pages.</p>
<p class="muted small">Updated ${date(String(L.updated), 'en')}.</p>
</div>`;
  write(join(t.legal, 'index.html'), page({ lang, path: t.legal, other: T[es ? 'en' : 'es'].legal, title: `${t.legalName} · Berlina`, description: t.legalName, body }));
}

// ── build
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const lang of ['es', 'en']) {
  home(lang);
  appsPage(lang);
  savingsPage(lang);
  legalPage(lang);
  if (pricing) pricingPage(lang);
}
docsPages();
cpSync(join(here, 'assets'), join(out, 'assets'), { recursive: true });
cpSync(join(here, 'calc.mjs'), join(out, 'assets', 'calc.mjs'));
cpSync(join(root, 'app', 'web', 'public', 'favicon.svg'), join(out, 'favicon.svg'));
mkdirSync(join(out, 'assets', 'fonts'), { recursive: true });
for (const [pkg, file] of [
  ['montserrat', 'montserrat-latin-wght-normal.woff2'],
  ['open-sans', 'open-sans-latin-wght-normal.woff2'],
]) {
  cpSync(join(here, 'node_modules', '@fontsource-variable', pkg, 'files', file), join(out, 'assets', 'fonts', file));
}
// What the calculator needs from the catalog, nothing more.
writeFileSync(
  join(out, 'assets', 'catalog.json'),
  JSON.stringify({
    apps: catalog.apps.map((a) => ({ id: a.id, name: a.name, status: a.status, replaces: a.replaces })),
    offer: catalog.offer,
    services: services(catalog),
    // The upkeep plans the calculator offers (none without the seller's details).
    pricing: pricing ? pricing.plans.map(({ id, name, month_eur, vat, people_included, extra_person_month_eur }) => ({ id, name, month_eur, vat, people_included, extra_person_month_eur })) : [],
  }),
);
// The install command's short address; Cloudflare Pages reads _redirects, other hosts ignore it.
writeFileSync(join(out, '_redirects'), `/install.sh ${INSTALL} 302\n`);
writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${SITE}/sitemap.xml\n`);
const urls = ['/', '/en/', T.es.apps, T.en.apps, T.es.savings, T.en.savings, ...(pricing ? [T.es.pricing, T.en.pricing] : []), T.es.legal, T.en.legal, ...DOCS.map(([d]) => `/docs/${d}/`)];
writeFileSync(join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `<url><loc>${SITE}${u}</loc></url>`).join('\n')}\n</urlset>\n`);
write('404.html', page({ lang: 'es', path: '/404.html', title: 'No encontrado · Berlina', description: 'Página no encontrada', body: `<section class="hero small"><div class="wrap"><h1>No está aquí · Not found</h1><p><a href="/">Inicio</a> · <a href="/en/">Home</a></p></div></section>` }));
if (!existsSync(join(out, 'assets', 'calculator.js'))) throw new Error('site/assets/calculator.js is missing');
console.log(`[site] ${urls.length} pages, ${catalog.apps.length} apps, version ${version} → site/dist`);
