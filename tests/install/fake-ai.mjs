// A stand-in for an OpenAI-compatible AI provider, so the modules test can check Charlie's market end to end
// without a real model or key: LibreChat → this "model" → a call to a tool of Berlina's catalog (MCP) → the
// result back to this "model". Every request is logged to LOG (one JSON line each) for the test to read.
//   node fake-ai.mjs PORT LOG
// The "model": with tools offered and a person's message last, it calls request_install when the message starts
// with "INSTALL", else search_apps with the message as the need; with a tool's result last, it answers
// "TOOL RESULT: <the first 400 characters>"; otherwise (titles) it answers "ok".
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const [port, log] = [Number(process.argv[2] ?? 8099), process.argv[3] ?? '/tmp/fake-ai.jsonl'];
const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text ?? '').join('') : '');

function reply(body) {
  const msgs = body.messages ?? [];
  const last = msgs[msgs.length - 1] ?? {};
  const tools = (body.tools ?? []).map((t) => t.function?.name ?? '');
  if (last.role === 'tool') return { content: `TOOL RESULT: ${text(last.content).slice(0, 400)}` };
  if (last.role === 'user' && tools.length) {
    const said = text(last.content);
    const want = said.startsWith('INSTALL') ? 'request_install' : 'search_apps';
    const name = tools.find((t) => t.includes(want));
    if (name) {
      const args = want === 'request_install' ? { app_ids: ['kuma'], note: 'Test request from the modules test', consent: true } : { need: said };
      return { tool: { name, args } };
    }
  }
  return { content: 'ok' };
}

createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    if (req.method === 'GET' && req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
    }
    if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) {
      res.writeHead(404);
      return res.end();
    }
    const body = JSON.parse(raw || '{}');
    const out = reply(body);
    appendFileSync(
      log,
      JSON.stringify({
        at: new Date().toISOString(),
        system: text((body.messages ?? []).find((m) => m.role === 'system')?.content).slice(0, 2000),
        roles: (body.messages ?? []).map((m) => m.role),
        last: text(body.messages?.at(-1)?.content).slice(0, 4000),
        tools: (body.tools ?? []).map((t) => t.function?.name),
        out,
      }) + '\n',
    );
    const id = `chatcmpl-${Date.now()}`;
    const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model ?? 'fake-model' };
    const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
    const message = out.tool
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: out.tool.name, arguments: JSON.stringify(out.tool.args) } }] }
      : { role: 'assistant', content: out.content };
    const finish = out.tool ? 'tool_calls' : 'stop';
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (o) => res.write(`data: ${JSON.stringify({ ...base, ...o })}\n\n`);
    if (out.tool) {
      send({ choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, ...message.tool_calls[0] }] }, finish_reason: null }] });
    } else {
      send({ choices: [{ index: 0, delta: { role: 'assistant', content: out.content }, finish_reason: null }] });
    }
    send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    send({ choices: [], usage });
    res.end('data: [DONE]\n\n');
  });
}).listen(port, () => console.log(`fake AI on :${port}, logging to ${log}`));
