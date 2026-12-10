import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import type { Catalog } from './catalog.ts';
import { openDb, useDb } from './db.ts';
import { setSender, type Mail } from './mail.ts';
import { buildServer } from './server.ts';
import { SESSION_COOKIE, createSession, loadSession } from './sessions.ts';
import { createUser } from './users.ts';

// A made-up catalog (the real one is catalog/ in the repo, checked by scripts/catalog-check.mjs).
const base = mkdtempSync(join(tmpdir(), 'berlina-market-'));
const price = { currency: 'EUR', period: 'month', billing: 'monthly', vat: 'included', source: 'https://example.com/prices', checked: '2026-12-01' } as const;
const t = (es: string, en = es) => ({ es, en });
const app = (id: string, over: object) => ({
  id,
  name: id,
  category: t('Cosas', 'Things'),
  status: 'available',
  module: id,
  installed: false,
  description: t('Una app', 'An app'),
  keywords: [],
  replaces: [],
  fits: { es: [], en: [] },
  does_not_fit: { es: [], en: [] },
  needs: { ram_mb: 100, disk_gb: 1, public_internet: false },
  sign_in: 'oidc',
  mobile: null,
  licence: 'MIT',
  upstream: 'https://example.com',
  maintainer_country: 'Germany',
  ...over,
}) as Catalog['apps'][number];
const catalog: Catalog = {
  language: 'es',
  site: 'https://berlina.example.test',
  apps: [
    app('photos', {
      name: 'Fotos',
      status: 'planned',
      keywords: ['fotos', 'álbum'],
      replaces: [{ service: 'Google One', plan: '2 TB', aliases: ['Google Fotos', 'Google Photos'], per: 'account', users: 6, ...price, price: 9.99, coverage: 'full' }],
    }),
    app('files', {
      name: 'Archivos',
      installed: true,
      keywords: ['archivos', 'compartir'],
      replaces: [
        { service: 'Dropbox', plan: 'Standard', aliases: [], per: 'user', min_users: 3, ...price, price: 12, vat: 'excluded', billing: 'annual', coverage: 'partial', gap: t('sin cliente de sincronización', 'no sync client') },
        { service: 'Dropbox', plan: 'Advanced', aliases: [], per: 'user', min_users: 3, ...price, price: 18, vat: 'excluded', billing: 'annual', coverage: 'partial', gap: t('sin cliente de sincronización', 'no sync client') },
      ],
    }),
    app('status', {
      name: 'Estado',
      keywords: ['caída', 'monitor'],
      replaces: [
        { service: 'UptimeRobot', plan: 'Solo', aliases: [], per: 'account', ...price, price: 84, currency: 'USD', period: 'year', billing: 'annual', vat: 'excluded', coverage: 'full' },
      ],
    }),
  ],
  offer: {
    hardware: { name: 'Mini PC', price: 300, currency: 'EUR', period: 'once', billing: 'once', vat: 'included', source: 'https://example.com/box', checked: '2026-12-01', watts: 10, watts_basis: t('estimado', 'estimated'), years: 4 },
    electricity: { eur_kwh: 0.2, covers: t('todo incluido', 'all in'), source: 'https://example.com/kwh', checked: '2026-12-01' },
    usd_to_eur: { rate: 0.9, source: 'https://example.com/fx', checked: '2026-12-01' },
  },
  market: { leads_to: ['consultant@example.com'], support: null },
};
const file = join(base, 'catalog.json');
writeFileSync(file, JSON.stringify(catalog));
writeFileSync(join(base, 'token'), 'x'.repeat(48));
process.env.BERLINA_MARKET_FILE = file;
process.env.BERLINA_MARKET_TOKEN_FILE = join(base, 'token');
process.env.BERLINA_AUTHELIA_USERS_FILE = join(base, 'users.yml');

const sent: Mail[] = [];
let server: Awaited<ReturnType<typeof buildServer>>;
const auth = { authorization: `Bearer ${'x'.repeat(48)}`, 'x-berlina-user-email': 'Ana@Example.com', 'x-berlina-user-name': `b64:${Buffer.from('Ana Núñez').toString('base64')}` };
let nextId = 1;
async function rpc(method: string, params?: object, headers: Record<string, string> = auth) {
  const res = await server.inject({ method: 'POST', url: '/mcp/catalog', headers, payload: { jsonrpc: '2.0', id: nextId++, method, ...(params ? { params } : {}) } });
  return res;
}
async function tool(name: string, args: object) {
  const res = await rpc('tools/call', { name, arguments: args });
  assert.equal(res.statusCode, 200, res.body);
  const r = res.json().result;
  return { isError: r.isError as boolean, text: r.content[0].text as string, data: r.structuredContent };
}
const session: Record<string, { cookie: string }> = {};

before(async () => {
  useDb(openDb(':memory:'));
  setSender(async (m) => {
    sent.push(m);
  });
  for (const [username, groups] of [['bob', ['admins']], ['cleo', ['family']]] as const) {
    await createUser({ username, displayName: username, email: `${username}@example.com`, groups: [...groups], password: 'a good long password' });
    const token = createSession(username, ['pwd'], '127.0.0.1', 'test');
    assert.ok(loadSession(token));
    session[username] = { cookie: `${SESSION_COOKIE}=${token}` };
  }
  server = await buildServer();
});

test('only Charlie, with the token, reaches the catalog', async () => {
  assert.equal((await rpc('ping', undefined, { authorization: 'Bearer wrong' })).statusCode, 401);
  assert.equal((await rpc('ping', undefined, {})).statusCode, 401);
  assert.equal((await rpc('ping')).statusCode, 200);
  assert.equal((await server.inject({ method: 'GET', url: '/mcp/catalog', headers: auth })).statusCode, 405);
});

test('speaks MCP: initialize, notifications, tools/list, unknown methods', async () => {
  const init = (await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } })).json();
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.ok(init.result.capabilities.tools);
  const note = await server.inject({ method: 'POST', url: '/mcp/catalog', headers: auth, payload: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(note.statusCode, 202);
  const names = (await rpc('tools/list')).json().result.tools.map((x: { name: string }) => x.name);
  assert.deepEqual(names, ['search_apps', 'get_app', 'compare', 'estimate_savings', 'request_install']);
  assert.equal((await rpc('nope')).json().error.code, -32601);
});

test('search_apps finds by need, in other words and without accents; says when nothing fits', async () => {
  const r = await tool('search_apps', { need: 'un sitio para las fotos de la familia, como google fotos' });
  assert.equal(r.data.apps[0].id, 'photos');
  assert.equal(r.data.apps[0].status, 'planned');
  assert.match(r.data.apps[0].replaces[0].price, /9.99 EUR\/mes, IVA incluido/);
  assert.equal((await tool('search_apps', { need: 'avisar si se cae la web (caida)' })).data.apps[0].id, 'status');
  const none = await tool('search_apps', { need: 'contabilidad y facturas' });
  assert.deepEqual(none.data.apps, []);
  assert.match(none.data.note, /Nada del catálogo/);
  assert.equal((await tool('search_apps', { need: '' })).data.apps.length, 3);
});

test('compare and get_app', async () => {
  const r = await tool('compare', { current_tools: ['Dropbox Business', 'Notion', 'google photos'] });
  assert.deepEqual(
    r.data.tools.map((x: { tool: string; replaced_by: { app: string }[] }) => [x.tool, x.replaced_by.map((y) => y.app)]),
    [['Dropbox Business', ['files']], ['Notion', []], ['google photos', ['photos']]],
  );
  assert.equal(r.data.tools[0].replaced_by[0].plans[0].gap, 'sin cliente de sincronización');
  assert.equal((await tool('get_app', { id: 'files' })).data.installed_here, true);
  assert.equal((await tool('get_app', { id: 'nextcloud' })).isError, true);
});

test('estimate_savings: catalog prices, minimum seats, dollars, planned apps apart, the plan when needed', async () => {
  const r = (
    await tool('estimate_savings', {
      subscriptions: [
        { service: 'Dropbox', plan: 'Standard', seats: 2 },
        { service: 'UptimeRobot' },
        { service: 'Google Photos' },
        { service: 'Dropbox' },
        { service: 'Notion', seats: 4 },
      ],
    })
  ).data;
  // Dropbox Standard: 12 €/person, at least 3 people → 36 €/month; UptimeRobot 84 $/year × 0.9 = 75.6 €/year
  assert.deepEqual(r.subscriptions.map((l: { service: string; eur_year: number }) => [l.service, l.eur_year]), [['Dropbox', 432], ['UptimeRobot', 75.6]]);
  assert.equal(r.subscriptions_eur_year, 507.6);
  assert.deepEqual(r.replaced_by_planned_apps.map((l: { app: string }) => l.app), ['photos']);
  assert.deepEqual(r.not_estimated.map((l: { service: string; plans?: string[] }) => [l.service, l.plans ?? null]), [['Dropbox', ['Standard', 'Advanced']], ['Notion', null]]);
  // The box: 300 € over 4 years = 75; power: 10 W × 8760 h × 0.2 €/kWh = 17.52
  assert.equal(r.berlina_costs.hardware.eur_year, 75);
  assert.equal(r.berlina_costs.power.eur_year, 17.52);
  assert.equal(r.berlina_costs.support, null);
  assert.equal(r.saving_eur_year, 415.08);
  assert.ok(r.assumptions.some((a: string) => /mínimo de 3/.test(a)));
  assert.ok(r.assumptions.some((a: string) => /mantenimiento no está incluido/.test(a)));
  // Their own figure wins; a machine they have costs nothing.
  const own = (await tool('estimate_savings', { subscriptions: [{ service: 'Dropbox', eur_month: 50 }], has_machine: true })).data;
  assert.equal(own.subscriptions_eur_year, 600);
  assert.equal(own.berlina_costs.hardware.eur_year, 0);
  // Only an app that is coming: no saving yet, rather than a negative one.
  const soon = (await tool('estimate_savings', { subscriptions: [{ service: 'Google Photos' }] })).data;
  assert.equal(soon.saving_eur_year, null);
  assert.ok(soon.assumptions.some((a: string) => /todavía no hay ahorro/.test(a)));
});

test('request_install needs consent, emails the consultant, keeps a copy for admins', async () => {
  const no = await tool('request_install', { app_ids: ['files'], note: 'Hola', consent: false });
  assert.equal(no.isError, true);
  assert.equal(sent.length, 0);
  assert.equal((await tool('request_install', { app_ids: ['nextcloud'], note: 'x', consent: true })).isError, true);

  const r = await tool('request_install', { app_ids: ['photos', 'status'], note: 'Somos 4 en casa y queremos dejar Google Fotos.', phone: '600 000 000', consent: true });
  assert.equal(r.isError, false, r.text);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, 'consultant@example.com');
  assert.deepEqual(sent[0]!.replyTo, { name: 'Ana Núñez', address: 'ana@example.com' });
  assert.match(sent[0]!.subject, /Fotos \(próximamente\), Estado/);
  assert.match(r.data.sent, /De: Ana Núñez <ana@example.com>, teléfono 600 000 000/);
  assert.match(r.data.status, /Enviado a consultant@example.com/);

  const leads = await server.inject({ method: 'GET', url: '/api/leads', headers: session.bob });
  assert.equal(leads.statusCode, 200);
  assert.deepEqual(leads.json().leads.map((l: { email: string; apps: string[]; sent: string }) => [l.email, l.apps, l.sent]), [['ana@example.com', ['photos', 'status'], 'sent']]);
  assert.equal((await server.inject({ method: 'GET', url: '/api/leads', headers: session.cleo })).statusCode, 403);
  assert.equal((await server.inject({ method: 'GET', url: '/api/leads' })).statusCode, 401);

  // At most 5 a day per person.
  for (let i = 0; i < 4; i++) assert.equal((await tool('request_install', { app_ids: ['files'], note: `${i}`, consent: true })).isError, false);
  assert.equal((await tool('request_install', { app_ids: ['files'], note: 'again', consent: true })).isError, true);
  assert.equal(sent.length, 5);
});
