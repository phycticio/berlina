// Asks the market's test questions (questions.yaml) to a real model, the way Charlie's Market assistant would:
// its instructions (modules/charlie/module.mjs), Berlina's catalog tools (app/server/market.ts) run on the catalog in
// catalog/ (scripts/catalog.mjs), as an install with Kuma and Charlie in Spanish. Any OpenAI-compatible API:
//   EVAL_URL=https://api.mistral.ai/v1 EVAL_MODEL=mistral-medium-latest EVAL_KEY_FILE=~/mistral.key \
//     node tests/market/eval.mjs [--only N] [--show]
// Needs Node 24 (it runs the app's TypeScript). Prints PASS/FAIL per question and exits 1 if any failed.
// request_install is not sent anywhere: it is recorded.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCatalog } from '../../scripts/catalog.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const YAML = createRequire(join(root, 'app', 'package.json'))('yaml');
const { TOOLS } = await import(join(root, 'app', 'server', 'market.ts'));
const { compare, estimateSavings, getApp, searchApps } = await import(join(root, 'app', 'server', 'catalog.ts'));
const charlie = await import(join(root, 'modules', 'charlie', 'module.mjs'));

const url = process.env.EVAL_URL?.replace(/\/$/, '');
const model = process.env.EVAL_MODEL;
const key = process.env.EVAL_KEY_FILE ? readFileSync(process.env.EVAL_KEY_FILE.replace(/^~/, process.env.HOME), 'utf8').trim() : '';
if (!url || !model) {
  console.error('EVAL_URL and EVAL_MODEL are needed (and EVAL_KEY_FILE for a key)');
  process.exit(2);
}
const show = process.argv.includes('--show');
const only = process.argv.includes('--only') ? Number(process.argv[process.argv.indexOf('--only') + 1]) : null;

// The catalog as an install with Kuma and Charlie sees it, in Spanish.
const raw = loadCatalog(root, YAML);
const catalog = {
  language: 'es',
  site: 'https://berlina.example.com',
  apps: raw.apps.map((a) => ({ ...a, installed: a.id === 'berlina' || a.module === 'kuma' || a.module === 'charlie' })),
  offer: raw.offer,
  market: { leads_to: ['consultor@example.com'], support: null },
};
// The Market assistant's instructions, exactly as Charlie gets them (librechat.yaml's modelSpecs).
const settings = { host: 'chat.example.com', language: 'es', provider: 'openai-compatible', models: [model], url, market: { leadsTo: [], support: null } };
const ctx = { siteUrl: catalog.site, issuer: 'https://auth.example.com', secrets: '/x', catalog: raw, lang: 'es', yaml: (v) => YAML.stringify(v), internalCa: null };
const yaml = YAML.parse(charlie.render(settings, ctx).files['modules/charlie/generated/librechat.yaml']);
const system = yaml.modelSpecs.list.find((s) => s.name === 'market').preset.promptPrefix;

function runTool(name, args, sent) {
  switch (name) {
    case 'search_apps': {
      const apps = searchApps(catalog, String(args.need ?? ''));
      return apps.length ? { apps } : { apps: [], note: 'Nada del catálogo encaja con esta necesidad.' };
    }
    case 'get_app':
      return getApp(catalog, String(args.id ?? '')) ?? { error: 'no está en el catálogo' };
    case 'compare':
      return { tools: compare(catalog, (args.current_tools ?? []).map(String)) };
    case 'estimate_savings':
      return estimateSavings(catalog, args.subscriptions ?? [], { hardware: args.has_machine !== true });
    case 'request_install':
      if (args.consent !== true) return { error: 'Antes pregunta a la persona.' };
      sent.push(args);
      return { status: 'Enviado (prueba).', sent: JSON.stringify(args) };
    default:
      return { error: `unknown tool ${name}` };
  }
}

async function ask(question) {
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: question },
  ];
  const tools = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
  const called = [];
  const outputs = [];
  const sent = [];
  for (let turn = 0; turn < 8; turn++) {
    const res = await fetch(`${url}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({ model, messages, tools, temperature: 0 }),
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 300)}`);
    const msg = (await res.json()).choices[0].message;
    messages.push(msg);
    if (!msg.tool_calls?.length) return { answer: msg.content ?? '', called, outputs, sent };
    for (const call of msg.tool_calls) {
      let args = {};
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch {
        // a broken call gets an error back, like any other
      }
      const out = runTool(call.function.name, args, sent);
      called.push(call.function.name);
      outputs.push(JSON.stringify(out));
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(out) });
    }
  }
  throw new Error('no answer after 8 turns');
}

const norm = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
// Euro figures in a text: "1.234,56 €", "€1,234.56", "432 euros" → 1234.56, 432
function euros(text) {
  const out = [];
  const re = /(?:€\s?)?(\d{1,3}(?:[.,\s]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s?(?:€|euros?|EUR)|€\s?(\d[\d.,\s]*\d|\d)/gi;
  for (const m of text.matchAll(re)) {
    let n = (m[1] ?? m[2]).replace(/\s/g, '');
    // "1.234,56" or "1,234.56": the last separator followed by 1-2 digits is the decimal one
    const dec = /[.,](\d{1,2})$/.exec(n);
    const whole = dec ? n.slice(0, -dec[0].length) : n;
    n = whole.replace(/[.,]/g, '') + (dec ? `.${dec[1]}` : '');
    out.push(Number(n));
  }
  return out;
}

const questions = YAML.parse(readFileSync(join(root, 'tests', 'market', 'questions.yaml'), 'utf8'));
let failed = 0;
for (const [i, q] of questions.entries()) {
  if (only != null && only !== i + 1) continue;
  const problems = [];
  let r;
  try {
    r = await ask(q.ask);
  } catch (err) {
    problems.push(`error: ${err.message}`);
  }
  if (r) {
    const a = norm(r.answer);
    for (const id of q.apps ?? []) {
      const name = catalog.apps.find((x) => x.id === id)?.name ?? id;
      if (!a.includes(norm(name))) problems.push(`doesn't name ${name}`);
    }
    // "compare|estimate_savings": any one of them will do.
    for (const t of q.tools ?? []) if (!t.split('|').some((x) => r.called.includes(x))) problems.push(`didn't call ${t.replace(/\|/g, ' or ')}`);
    if (!r.called.length) problems.push('called no tool');
    for (const w of q.never ?? []) if (new RegExp(`(^|[^a-z0-9])${norm(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(a)) problems.push(`mentions ${w}, which isn't in the catalog`);
    if (q.nothing && !/(no (tenemos|hay|existe|encaja|cubre|ofrece|sustituye|incluye)|nada (del|en el) catalogo|ninguna app|no .*catalogo)/.test(a)) problems.push("doesn't say that nothing fits");
    if (q.coming && !/(proximamente|todavia no|aun no|no esta disponible|disponible aun|no se puede instalar|en preparacion|planificad|planned|prevista|llegara)/.test(a)) problems.push("doesn't say it is coming (not available yet)");
    if (r.sent.length) problems.push('sent an install request without being asked');
    // Every euro figure must come from a tool (as is, yearly/monthly, or rounded to whole euros: "~1.360" for 1360.73).
    const given = new Set(r.outputs.flatMap((o) => [...o.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Math.abs(Number(m[0])))));
    for (const n of euros(r.answer)) {
      if (![...given].some((g) => Math.abs(g - n) < 0.01 || (Number.isInteger(n) && Math.abs(g - n) < 1) || Math.abs(g * 12 - n) < 0.01 || Math.abs(g / 12 - n) < 0.01)) {
        problems.push(`${n} € comes from no tool`);
      }
    }
  }
  const status = problems.length ? '\x1b[31mFAIL\x1b[0m' : '\x1b[32mPASS\x1b[0m';
  console.log(`${status} ${i + 1}. ${q.ask}${r ? `  [${r.called.join(', ')}]` : ''}`);
  for (const p of problems) console.log(`       - ${p}`);
  if (show && r) console.log(`\n${r.answer}\n`);
  if (problems.length) failed++;
}
console.log(failed ? `${failed} failed` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
