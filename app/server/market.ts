// The market: Berlina's catalog as an MCP server for Charlie's market agent, and the install requests it sends.
//
//   POST /mcp/catalog   MCP over streamable HTTP (JSON answers only; no event stream). Only Charlie calls it, with
//                       the token in <secrets>/app/market.token (modules/charlie/hooks/secrets.sh); LibreChat adds
//                       who is asking (X-Berlina-User-Email/-Name) from its own session.
//   GET /api/leads      admins: the requests sent (a copy of each, whether or not the email went out).
//
// Tools: search_apps, get_app, compare, estimate_savings (server/catalog.ts) and request_install, which emails the
// consultant (modules.charlie.market.leads_to) only after the person agreed, and keeps a copy here.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit } from './audit.ts';
import { type Catalog, type Subscription, compare, estimateSavings, getApp, loadCatalog, searchApps } from './catalog.ts';
import { db } from './db.ts';
import { escapeHtml, requireAdmin, requireSession } from './http.ts';
import { mailer } from './mail.ts';

const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const MAX_LEADS_A_DAY = 5; // per person: a model in a loop can't flood the consultant

export function marketConfigured(): boolean {
  return Boolean(process.env.BERLINA_MARKET_FILE && process.env.BERLINA_MARKET_TOKEN_FILE);
}
const catalog = (): Catalog => loadCatalog(process.env.BERLINA_MARKET_FILE!);

function tokenOk(header: string | undefined): boolean {
  const file = process.env.BERLINA_MARKET_TOKEN_FILE;
  if (!file || !header?.startsWith('Bearer ')) return false;
  let token: string;
  try {
    token = readFileSync(file, 'utf8').trim();
  } catch {
    return false;
  }
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(token);
  return token.length >= 32 && a.length === b.length && timingSafeEqual(a, b);
}

// LibreChat sends non-ASCII header values as "b64:<base64>".
function header(req: FastifyRequest, name: string): string {
  const v = String(req.headers[name] ?? '').trim();
  const s = v.startsWith('b64:') ? Buffer.from(v.slice(4), 'base64').toString('utf8') : v;
  // An unfilled placeholder ({{LIBRECHAT_USER_EMAIL}}) means LibreChat didn't know.
  return s.includes('{{') ? '' : s.slice(0, 200);
}

export const TOOLS = [
  {
    name: 'search_apps',
    description:
      "Search Berlina's catalog for apps that meet a need (e.g. 'shared photos for the family', 'know when the website is down'). " +
      'Returns at most 6 apps, best first, each with what it replaces and at what price, what it is good for and what it does not do, ' +
      'its status (available, beta, planned = coming, not installable yet) and whether this Berlina already runs it. An empty need lists every app. ' +
      'An empty result means nothing in the catalog fits: say so.',
    inputSchema: {
      type: 'object',
      properties: { need: { type: 'string', description: 'What the person needs, in their words' } },
      required: ['need'],
    },
  },
  {
    name: 'get_app',
    description: 'Everything the catalog says about one app, by its id (from search_apps or compare).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'compare',
    description:
      'For each tool or subscription the person uses today (e.g. "Dropbox", "Google Photos", "ChatGPT Plus"), the catalog apps that replace it, ' +
      'fully or partly (with what is missing), or an empty replaced_by when nothing does.',
    inputSchema: {
      type: 'object',
      properties: { current_tools: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 30 } },
      required: ['current_tools'],
    },
  },
  {
    name: 'estimate_savings',
    description:
      "What their subscriptions cost a year against running Berlina (the machine spread over its years, its electricity, the upkeep plan if its price is set). " +
      'Uses the catalog prices (with source and date) unless eur_month says what they really pay. Apps that are only planned are listed apart and not counted. ' +
      'Lines it could not estimate come back in not_estimated (e.g. the plan is needed: ask which one). Quote the figures and the assumptions as they come.',
    inputSchema: {
      type: 'object',
      properties: {
        subscriptions: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          items: {
            type: 'object',
            properties: {
              service: { type: 'string', description: 'e.g. Dropbox' },
              plan: { type: 'string', description: 'e.g. Standard, if known' },
              seats: { type: 'integer', minimum: 1, description: 'How many people use it' },
              eur_month: { type: 'number', minimum: 0, description: 'What they pay a month for it in euros, all seats, if they said' },
            },
            required: ['service'],
          },
        },
        has_machine: { type: 'boolean', description: 'true when they already have the machine Berlina runs on (no hardware cost)' },
      },
      required: ['subscriptions'],
    },
  },
  {
    name: 'request_install',
    description:
      'Sends a request to the consultant who installs and looks after Berlina: which apps, a note, and the person\'s name and email (taken from their account). ' +
      'Before calling it, show the person exactly what will be sent and ask whether they agree; call it only after they say yes, with consent true. ' +
      'Returns what was sent.',
    inputSchema: {
      type: 'object',
      properties: {
        app_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
        note: { type: 'string', maxLength: 2000, description: 'What they want, in a few lines, in their words' },
        phone: { type: 'string', maxLength: 40, description: 'Only if they gave one to be called on' },
        consent: { type: 'boolean', description: 'true only after the person agreed to send this' },
      },
      required: ['app_ids', 'note', 'consent'],
    },
  },
];

export const INSTRUCTIONS =
  "Berlina's catalog: the only apps Berlina can install, with prices checked against the vendors' pages. Recommend nothing that isn't in it.";

class ToolError extends Error {}

interface Who {
  email: string;
  name: string;
  ip: string;
}

async function requestInstall(args: Record<string, unknown>, who: Who) {
  const c = catalog();
  const es = c.language === 'es';
  if (args.consent !== true) throw new ToolError(es ? 'Antes pregunta a la persona si quiere enviarlo y muéstrale qué se enviará.' : 'Ask the person first, showing what will be sent.');
  if (!who.email) throw new ToolError(es ? 'No sé quién eres: tu cuenta no tiene email.' : "I don't know who you are: your account has no email.");
  const ids = Array.isArray(args.app_ids) ? args.app_ids.map(String) : [];
  const apps = ids.map((id) => c.apps.find((a) => a.id === id));
  const missing = ids.filter((_, i) => !apps[i]);
  if (!ids.length || missing.length) throw new ToolError(`${es ? 'No están en el catálogo' : 'Not in the catalog'}: ${missing.join(', ') || '-'}`);
  const note = String(args.note ?? '').trim().slice(0, 2000);
  const phone = String(args.phone ?? '').replace(/[^0-9+ ()-]/g, '').slice(0, 40);
  const since = Date.now() - 86_400_000;
  const { n } = db().prepare('SELECT count(*) AS n FROM leads WHERE email = ? AND at > ?').get(who.email, since) as { n: number };
  if (n >= MAX_LEADS_A_DAY) throw new ToolError(es ? 'Ya se enviaron varias solicitudes hoy; espera la respuesta.' : 'Several requests went out today already; wait for the answer.');

  const names = apps.map((a) => `${a!.name}${a!.status === 'planned' ? (es ? ' (próximamente)' : ' (coming)') : ''}`);
  const lines = [
    `${es ? 'De' : 'From'}: ${who.name || who.email} <${who.email}>${phone ? `, ${es ? 'teléfono' : 'phone'} ${phone}` : ''}`,
    `Berlina: ${c.site}`,
    `${es ? 'Apps' : 'Apps'}: ${names.join(', ')}`,
    '',
    note,
  ];
  const text = lines.join('\n');
  const id = randomUUID();
  const send = mailer();
  let sentTo: string | null = null;
  let ok: number | null = null;
  if (send && c.market.leads_to.length) {
    sentTo = c.market.leads_to.join(', ');
    try {
      await send({
        to: sentTo,
        subject: `${es ? 'Solicitud de Berlina' : 'Berlina request'}: ${names.join(', ')} (${who.name || who.email})`,
        text: `${text}\n\n-- \n${es ? 'Enviado desde el mercado de Charlie, con el permiso de la persona.' : "Sent from Charlie's market, with the person's consent."}`,
        html: `<pre style="font-family:inherit;white-space:pre-wrap">${escapeHtml(text)}</pre>`,
        fromName: `${who.name || who.email} via Berlina`,
        replyTo: { name: who.name || who.email, address: who.email },
      });
      ok = 1;
    } catch {
      ok = 0;
    }
  }
  db()
    .prepare('INSERT INTO leads (id, at, email, name, apps_json, note, phone, sent_to, sent_ok) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, Date.now(), who.email, who.name, JSON.stringify(ids), note, phone || null, sentTo, ok);
  audit({ actor: who.email, ip: who.ip, action: 'market.request', target: ids.join(','), ok: ok !== 0, details: { sent_to: sentTo } });
  const status =
    ok === 1
      ? es ? `Enviado a ${sentTo}. Te responderán a ${who.email}.` : `Sent to ${sentTo}. They will answer at ${who.email}.`
      : ok === 0
        ? es ? 'No se pudo enviar el email; la solicitud queda guardada en Berlina y los administradores la ven.' : "The email couldn't be sent; the request is kept in Berlina, where admins see it."
        : es ? 'Guardada en Berlina: los administradores la ven (esta instalación no envía solicitudes por email).' : "Kept in Berlina, where admins see it (this install doesn't email requests).";
  return { status, sent: text };
}

async function callTool(name: string, args: Record<string, unknown>, who: Who): Promise<unknown> {
  const c = catalog();
  switch (name) {
    case 'search_apps': {
      const apps = searchApps(c, String(args.need ?? ''));
      return apps.length ? { apps } : { apps: [], note: c.language === 'es' ? 'Nada del catálogo encaja con esta necesidad.' : 'Nothing in the catalog fits this need.' };
    }
    case 'get_app': {
      const app = getApp(c, String(args.id ?? ''));
      if (!app) throw new ToolError(`${String(args.id)}: ${c.language === 'es' ? 'no está en el catálogo' : 'not in the catalog'}`);
      return app;
    }
    case 'compare': {
      const tools = Array.isArray(args.current_tools) ? args.current_tools.map(String).slice(0, 30) : [];
      if (!tools.length) throw new ToolError('current_tools is empty');
      return { tools: compare(c, tools) };
    }
    case 'estimate_savings': {
      const subs = Array.isArray(args.subscriptions) ? (args.subscriptions as Subscription[]).slice(0, 30) : [];
      const clean = subs
        .filter((s) => s && typeof s.service === 'string')
        .map((s) => ({
          service: s.service.slice(0, 80),
          ...(typeof s.plan === 'string' ? { plan: s.plan.slice(0, 80) } : {}),
          ...(Number.isFinite(s.seats) ? { seats: Number(s.seats) } : {}),
          ...(Number.isFinite(s.eur_month) && Number(s.eur_month) >= 0 ? { eur_month: Number(s.eur_month) } : {}),
        }));
      if (!clean.length) throw new ToolError('subscriptions is empty');
      return estimateSavings(c, clean, { hardware: args.has_machine !== true });
    }
    case 'request_install':
      return requestInstall(args, who);
    default:
      throw new ToolError(`unknown tool ${name}`);
  }
}

interface RpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

async function handle(msg: RpcRequest, who: Who): Promise<object | null> {
  const id = msg.id ?? null;
  const reply = (result: object) => ({ jsonrpc: '2.0', id, result });
  const error = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return error(-32600, 'Invalid request');
  if (msg.id === undefined) return null; // a notification (notifications/initialized, cancelled…): nothing to answer
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion ?? '');
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'berlina-catalog', version: '1.0.0' },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = String(msg.params?.name ?? '');
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const out = await callTool(name, args, who);
        return reply({ content: [{ type: 'text', text: JSON.stringify(out, null, 1) }], structuredContent: out, isError: false });
      } catch (err) {
        if (!(err instanceof ToolError)) throw err;
        return reply({ content: [{ type: 'text', text: err.message }], isError: true });
      }
    }
    default:
      return error(-32601, `Method not found: ${msg.method}`);
  }
}

export function registerMarket(app: FastifyInstance): void {
  const notAllowed = async (_req: FastifyRequest, reply: FastifyReply) => reply.code(405).header('Allow', 'POST').send({ error: 'Use POST.' });
  app.get('/mcp/catalog', notAllowed);
  app.delete('/mcp/catalog', notAllowed);
  app.post('/mcp/catalog', async (req, reply) => {
    if (!marketConfigured()) return reply.code(404).send({ error: 'Not found.' });
    if (!tokenOk(req.headers.authorization)) return reply.code(401).send({ error: 'Wrong or missing token.' });
    const who = { email: header(req, 'x-berlina-user-email').toLowerCase(), name: header(req, 'x-berlina-user-name'), ip: req.ip };
    const body = req.body as RpcRequest | RpcRequest[];
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handle(m, who)))).filter(Boolean);
      return out.length ? reply.send(out) : reply.code(202).send();
    }
    if (!body || typeof body !== 'object') return reply.code(400).send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    const out = await handle(body, who);
    return out ? reply.send(out) : reply.code(202).send();
  });

  // Admins: the requests the market sent.
  app.register(
    async (api) => {
      api.addHook('preHandler', requireSession);
      api.addHook('preHandler', requireAdmin);
      api.get('/leads', async () => {
        const rows = db().prepare('SELECT * FROM leads ORDER BY at DESC LIMIT 200').all() as Array<{
          id: string;
          at: number;
          email: string;
          name: string;
          apps_json: string;
          note: string;
          phone: string | null;
          sent_to: string | null;
          sent_ok: number | null;
        }>;
        return {
          configured: marketConfigured(),
          leads: rows.map((r) => ({
            id: r.id,
            at: r.at,
            email: r.email,
            name: r.name,
            apps: JSON.parse(r.apps_json) as string[],
            note: r.note,
            phone: r.phone,
            sentTo: r.sent_to,
            sent: r.sent_ok == null ? 'not-set-up' : r.sent_ok ? 'sent' : 'failed',
          })),
        };
      });
    },
    { prefix: '/api' },
  );
}
