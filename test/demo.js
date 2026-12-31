// Try the whole app without a key: the real server, talking to a simulated model.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createApp } from '../server/app.js';
import { startFake, kindOf } from './fake-model.js';

const api = createServer((q, s) => { q.resume(); s.writeHead(q.method === 'GET' ? 200 : 201, { 'content-type': 'application/json' }); s.end('{"ok":true}'); });
await new Promise(r => api.listen(0, '127.0.0.1', r));

const all = b => JSON.stringify(b.messages);
const fake = await startFake(b => {
  const t = all(b);
  if (kindOf(b) === 'plan') return { text: JSON.stringify({ steps: /issue|post|publish/i.test(t)
    ? [{ title: 'Draft and post the update', instructions: 'Write it, then post it.', hard: true, needs: [] }]
    : [{ title: 'Find the main options', instructions: 'List them with sources.', hard: false, needs: [] }, { title: 'Collect prices', instructions: 'Record current prices.', hard: false, needs: [] }, { title: 'Compare strengths and weaknesses', instructions: 'Judge fit for a small team.', hard: true, needs: [1, 2] }] }) };
  if (kindOf(b) === 'check') return /budget|unclear|which/i.test(t) && !/user_answers/.test(t) && /your_step title=\\"Do the work|Audit/.test(t) ? { text: '{"verdict":"ask","note":"Which month should the numbers cover?"}' } : { text: '{"verdict":"pass","note":""}' };
  if (/post it/.test(t) && b.tools?.some(x => x.name === 'call_service') && b.messages.length === 1)
    return { text: 'Posting the update.', tools: [{ name: 'call_service', input: { service: 'GitHub', method: 'POST', path: '/repos/acme/site/issues', body: JSON.stringify({ title: 'Release notes for 2.4', body: 'Faster search, saved filters and three fixes.' }) } }] };
  if (b.messages.length === 1 && b.tools?.some(x => x.name === 'web_search') && !/Combine the finished/.test(t)) return { text: 'Looking.', searches: ['best options for small teams', 'pricing 2027'], stop: 'pause_turn' };
  return { text: `This is a **simulated** answer, so you can see how a finished run looks.\n\n## Recommendation\n\nChoose **Option A** for a small team. It costs the least and covers every need on the list.\n\n| Option | Price per month | Best for |\n|---|---|---|\n| Option A | $12 | Small teams |\n| Option B | $30 | Larger teams with strict access rules |\n| Option C | $18 | Teams that already use it elsewhere |\n\n## Why\n\n- Setup takes less than an hour\n- Data can be exported at any time\n- Option B adds controls a small team is unlikely to use\n\nSource: [example.com](https://example.com)` };
}, { delay: Number(process.env.DEMO_DELAY ?? 2500) });
process.env.ANTHROPIC_BASE_URL = fake.url;
const env = { ...process.env, DEMO: '1', APP_PASSWORD: process.env.APP_PASSWORD || 'demo-password', ANTHROPIC_API_KEY: 'sk-ant-demo', ALLOW_HTTP_SERVICES: '1' };
const app = createApp({ dir: mkdtempSync(join(tmpdir(), 'dispatch-demo-')), env });
const port = await app.start(Number(process.env.PORT || 3000), '127.0.0.1');
console.log(`Demo: http://localhost:${port}   password: ${env.APP_PASSWORD}   (add a key named GitHub at 127.0.0.1:${api.address().port} to try approvals)`);
