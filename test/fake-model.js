// A stand-in for the Anthropic API that speaks the same streaming protocol, so the real SDK path is exercised.
// It rejects malformed requests the way the API does. Used by the tests and by `npm run demo`.
import { createServer } from 'node:http';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const lastText = m => (typeof m.content === 'string' ? m.content : m.content.filter(b => b.type === 'text').map(b => b.text).join('\n'));

function invalid(b) {
  if (!/^claude-(haiku-5-5|sonnet-5-6|opus-5-6)$/.test(b.model)) return `unknown model ${b.model}`;
  if ('temperature' in b || 'top_p' in b || 'thinking' in b) return 'unsupported parameter';
  if (!(b.max_tokens >= 1 && b.max_tokens <= 128000)) return 'max_tokens out of range';
  if (b.fallbacks && b.model.includes('haiku')) return 'fallbacks not supported';
  if (b.messages[0]?.role !== 'user' || b.messages.at(-1).role !== 'user' && b.messages.at(-1).content.at(-1)?.type !== 'server_tool_use') return 'conversation must start and end with a user message';
  for (const [i, m] of b.messages.entries()) {
    if (!m.content?.length) return `messages.${i}: content must not be empty`;
    if (m.role !== 'assistant') continue;
    const ids = m.content.filter(c => c.type === 'tool_use').map(c => c.id), next = b.messages[i + 1]?.content;
    const got = Array.isArray(next) ? next.filter(c => c.type === 'tool_result').map(c => c.tool_use_id) : [];
    if (ids.some(id => !got.includes(id))) return `messages.${i}: tool_use ids were found without tool_result blocks`;
  }
}

/** script(body) -> { text } | { blocks, container } | { tools: [{name,input}] } | { stop, text } | { status, message } */
export async function startFake(script, { delay = 0, port = 0 } = {}) {
  const requests = [];
  let n = 0;
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const c of req) chunks.push(c);
    const fail = (status, message) => { res.writeHead(status, { 'content-type': 'application/json', 'x-should-retry': 'false' }); res.end(JSON.stringify({ type: 'error', error: { type: 'error', message } })); };
    if (String(req.headers['x-api-key'] ?? req.headers.authorization).includes('bad')) return fail(401, 'invalid x-api-key');
    if (req.url.startsWith('/v1/models')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[],"has_more":false,"first_id":null,"last_id":null}'); }
    if (req.url.startsWith('/v1/files/')) {
      if (req.url.includes('/content')) { res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end('a,b\n1,2\n'); }
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"id":"file_1","type":"file","filename":"report.csv","mime_type":"text/csv","size_bytes":8,"created_at":"2027-01-01T00:00:00Z"}');
    }
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body);
    const problem = invalid(body); if (problem) return fail(400, problem);
    const r = await script(body, requests.length);
    if (r.status) return fail(r.status, r.message);
    const input = Math.ceil(JSON.stringify(body).length / 4);
    const cached = body.cache_control && body.messages.length > 1 ? Math.floor(input * 0.8) : 0;
    const content = r.blocks ?? [...(r.text ? [{ type: 'text', text: r.text }] : []), ...(r.searches ?? []).map(q => ({ type: 'server_tool_use', id: `srvtoolu_${++n}`, name: 'web_search', input: { query: q } })), ...(r.tools ?? []).map(t => ({ type: 'tool_use', id: `toolu_${++n}`, ...t }))];
    const usage = { input_tokens: input - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0, output_tokens: 1 };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
    send('message_start', { message: { id: `msg_${++n}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage, container: r.container ? { id: r.container, expires_at: '2030-01-01T00:00:00Z' } : null } });
    await sleep(r.delay ?? (delay && delay * (0.6 + Math.random() * 0.8)));
    if (res.destroyed) return;
    content.forEach((b, index) => {
      send('content_block_start', { index, content_block: b.type === 'text' ? { type: 'text', text: '' } : b.input ? { ...b, input: {} } : b });
      if (b.type === 'text' || b.input) send('content_block_delta', { index, delta: b.type === 'text' ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
      send('content_block_stop', { index });
    });
    send('message_delta', { delta: { stop_reason: r.stop ?? (r.tools ? 'tool_use' : 'end_turn'), stop_sequence: null }, usage: { ...usage, output_tokens: Math.ceil(JSON.stringify(content).length / 4), server_tool_use: { web_search_requests: r.searches?.length ?? 0, web_fetch_requests: 0 } } });
    send('message_stop', {});
    res.end();
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise(r => { server.close(r); server.closeAllConnections(); }) };
}

export const kindOf = b => (b.system?.startsWith('Split the goal') ? 'plan' : b.system?.startsWith("You check") ? 'check' : b.system?.startsWith('From what the user wrote') ? 'learn' : 'work');
export { lastText };
