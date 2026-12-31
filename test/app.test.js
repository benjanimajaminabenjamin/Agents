import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { costOf } from '../server/modes.js';
import { startFake, kindOf } from './fake-model.js';

const PASSWORD = 'correct-horse-battery', cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const pass = { text: '{"verdict":"pass","note":""}' };
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${fn}`); await new Promise(r => setTimeout(r, 25)); } };

async function setup(script, { dir = mkdtempSync(join(tmpdir(), 'dispatch-')), env = {} } = {}) {
  const fake = await startFake(script);
  process.env.ANTHROPIC_BASE_URL = fake.url;
  const logs = [];
  const app = createApp({ dir, env: { APP_PASSWORD: PASSWORD, ANTHROPIC_API_KEY: 'sk-ant-good', ALLOW_HTTP_SERVICES: '1', ...env }, log: m => logs.push(m) });
  const base = `http://127.0.0.1:${await app.start(0, '127.0.0.1')}`;
  let cookie = '', closed = false;
  const raw = (method, path, body = method === 'POST' ? {} : undefined, headers = {}) => fetch(base + path, { method, headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const api = async (method, path, body) => { const r = await raw(method, `/api/${path}`, body); const d = await r.json(); if (!r.ok) throw Object.assign(new Error(d.error), { status: r.status }); return d; };
  const signIn = await raw('POST', '/api/login', { password: PASSWORD });
  cookie = signIn.headers.get('set-cookie').split(';')[0];
  const close = async () => { if (closed) return; closed = true; await app.close(); await fake.close(); };
  cleanups.push(close);
  const state = () => api('GET', 'state');
  const run = async (mode, goal = 'Compare three tools', agent) => (await api('POST', 'runs', { agent: agent ?? (await state()).agents[0].id, mode, goal })).id;
  const reach = (id, status) => until(async () => { const r = await api('GET', `runs/${id}`); return r.status === status && r; });
  return { fake, app, raw, api, state, run, reach, close, logs, dir, base };
}
async function service() {
  const calls = [];
  const s = createServer(async (q, r) => { const b = []; for await (const c of q) b.push(c); calls.push({ method: q.method, url: q.url, auth: q.headers.authorization, body: Buffer.concat(b).toString() }); r.end(`{"echo":"${q.headers.authorization}"}`); });
  await new Promise(r => s.listen(0, '127.0.0.1', r)); cleanups.push(() => new Promise(r => { s.close(r); s.closeAllConnections(); }));
  return { calls, host: `127.0.0.1:${s.address().port}` };
}
const withService = async (x, host) => { const { id } = await x.api('POST', 'keys', { name: 'Box', host, secret: 'super-secret-token-9876' }); return (await x.api('POST', 'agents', { name: 'Poster', instructions: 'Be brief.', mode: 'save', web: false, keys: [id] })).id; };
const post = { text: 'ok', tools: [{ name: 'call_service', input: { service: 'Box', method: 'POST', path: '/items', body: '{"a":1}' } }] };

test('plans, runs steps in order, checks, combines and totals the cost', async () => {
  const x = await setup(b => kindOf(b) === 'plan' ? { text: JSON.stringify({ steps: [{ title: 'A', instructions: 'a', hard: false, needs: [] }, { title: 'B', instructions: 'b', hard: true, needs: [1, 9] }] }) }
    : kindOf(b) === 'check' ? pass : { text: /Combine the finished/.test(b.messages[0].content) ? 'FINAL' : `out-${b.messages[0].content.match(/title="(\w)"/g).join()}` });
  const r = await x.reach(await x.run('balanced'), 'done');
  assert.equal(r.result, 'FINAL');
  assert.deepEqual(r.tasks.map(t => [t.title, t.status]), [['Plan', 'done'], ['A', 'done'], ['B', 'done'], ['Put it together', 'done']]);
  const work = x.fake.requests.filter(b => kindOf(b) === 'work');
  assert.deepEqual(work.map(b => b.model), ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5-6']);
  assert.match(work[1].messages[0].content, /<finished_step title="A">/);
  assert.equal(work[0].cache_control.type, 'ephemeral');
  assert.ok(r.cost > 0 && Math.abs(r.cost - r.events.reduce((a, e) => a + e.cost, 0)) < 1e-9);
  assert.ok(Math.abs((await x.state()).today - r.cost) < 1e-9);
});

test('Save uses one small-model step; Best uses the strongest throughout', async () => {
  const x = await setup(b => kindOf(b) === 'plan' ? { text: '{"steps":[{"title":"A","instructions":"","hard":false,"needs":[]}]}' } : kindOf(b) === 'check' ? pass : { text: 'x' });
  await x.reach(await x.run('save'), 'done');
  assert.deepEqual(x.fake.requests.map(b => [kindOf(b), b.model]), [['work', 'claude-haiku-5-5'], ['check', 'claude-haiku-5-5']]);
  x.fake.requests.length = 0;
  await x.reach(await x.run('best'), 'done');
  assert.ok(x.fake.requests.every(b => b.model === 'claude-opus-5-6' && b.fallbacks === 'default'));
});

test('failed checks step up a model, then ask the person', async () => {
  const x = await setup(b => kindOf(b) === 'check' ? (/<user_answers>/.test(b.messages[0].content) ? pass : { text: '{"verdict":"revise","note":"Add prices"}' }) : { text: 'draft' });
  const id = await x.run('save');
  await x.reach(id, 'waiting');
  assert.deepEqual(x.fake.requests.filter(b => kindOf(b) === 'work').map(b => b.model), ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']);
  const [ask] = (await x.state()).asks;
  assert.equal(ask.kind, 'review'); assert.equal(ask.payload.note, 'Add prices');
  await x.api('POST', `asks/${ask.id}`, { yes: false, note: 'Use euros' });
  await x.reach(id, 'done');
  assert.match(JSON.stringify(x.fake.requests.at(-2).messages), /Use euros/);
  assert.match(x.fake.requests.at(-1).messages[0].content, /<user_answers>\nAsked: Add prices\nAnswer: Use euros/);
  await assert.rejects(x.api('POST', `asks/${ask.id}`, { yes: true }), { status: 409 });
});

test('writes wait for approval, reads do not, and the secret never reaches the model or the browser', async () => {
  const svc = await service();
  const x = await setup(b => kindOf(b) === 'check' ? pass : b.messages.length === 1 ? { text: 'reading', tools: [{ name: 'call_service', input: { service: 'Box', method: 'GET', path: '/items?q=1' } }, { name: 'call_service', input: { service: 'Box', method: 'GET', path: '//evil.test/x' } }] } : b.messages.length === 3 ? post : { text: 'done' });
  const id = await x.run('save', 'Post it', await withService(x, svc.host));
  await x.reach(id, 'waiting');
  assert.deepEqual(svc.calls.map(c => c.method), ['GET']);
  const [ask] = (await x.state()).asks;
  assert.equal(ask.payload.method, 'POST'); assert.equal(ask.payload.body, '{"a":1}');
  await x.api('POST', `asks/${encodeURIComponent(ask.id)}`, { yes: true });
  await x.reach(id, 'done');
  assert.deepEqual(svc.calls.map(c => [c.method, c.auth]), [['GET', 'Bearer super-secret-token-9876'], ['POST', 'Bearer super-secret-token-9876']]);
  const seen = JSON.stringify(x.fake.requests) + JSON.stringify(await x.state()) + JSON.stringify(await x.api('GET', `runs/${id}`));
  assert.ok(!seen.includes('super-secret-token')); assert.ok(seen.includes('[hidden]')); assert.ok(seen.includes('path must start with /'));
  for (const f of readdirSync(x.dir)) assert.ok(!readFileSync(join(x.dir, f)).includes('super-secret-token'), f);
});

test('declined actions are never sent', async () => {
  const svc = await service();
  const x = await setup(b => kindOf(b) === 'check' ? pass : b.messages.length === 1 ? post : { text: 'skipped' });
  const id = await x.run('save', 'Post it', await withService(x, svc.host));
  await x.reach(id, 'waiting');
  await x.api('POST', `asks/${encodeURIComponent((await x.state()).asks[0].id)}`, { yes: false });
  assert.equal((await x.reach(id, 'done')).result, 'skipped');
  assert.equal(svc.calls.length, 0);
});

test('a run never passes its budget without a person adding to it', async () => {
  let n = 0;
  const x = await setup(b => kindOf(b) === 'check' ? pass : ++n < 40 ? { text: 'x'.repeat(4000), tools: [{ name: 'nope', input: {} }] } : { text: 'end' });
  const { id: agent } = await x.api('POST', 'agents', { name: 'Tight', mode: 'best', budget: 0.3, web: false, keys: [] });
  const id = await x.run('best', 'Go', agent);
  const r = await x.reach(id, 'waiting');
  assert.ok(r.cost <= 0.3, `spent ${r.cost}`);
  const [ask] = (await x.state()).asks;
  assert.equal(ask.kind, 'budget');
  await x.api('POST', `asks/${ask.id}`, { yes: true });
  assert.equal((await x.reach(id, 'done')).budget, 10.3);
});

test('the daily limit holds work and raising it releases it', async () => {
  const x = await setup(b => kindOf(b) === 'check' ? pass : { text: 'x' });
  await x.api('PUT', 'limits', { dailyCap: 0.0001 });
  const id = await x.run('save');
  await until(async () => (await x.state()).capReached);
  assert.equal(x.fake.requests.length, 0);
  await x.api('PUT', 'limits', { dailyCap: 5 });
  await x.reach(id, 'done');
});

test('the pool respects its size; pause holds the queue; stop ends a run', async () => {
  let now = 0, peak = 0;
  const x = await setup(async b => { if (kindOf(b) === 'check') return pass; peak = Math.max(peak, ++now); await new Promise(r => setTimeout(r, 60)); now--; return { text: 'x' }; });
  await x.api('PUT', 'limits', { maxAgents: 2, paused: true });
  const ids = []; for (let i = 0; i < 6; i++) ids.push(await x.run('save'));
  await new Promise(r => setTimeout(r, 100));
  assert.equal(x.fake.requests.length, 0);
  await x.api('POST', `runs/${ids[5]}/stop`);
  await x.api('PUT', 'limits', { paused: false });
  for (const id of ids.slice(0, 5)) await x.reach(id, 'done');
  assert.equal(peak, 2);
  assert.equal((await x.api('GET', `runs/${ids[5]}`)).status, 'stopped');
});

test('stopping mid-call cancels it and records what it cost', async () => {
  const x = await setup(() => ({ text: 'x', delay: 5000 }));
  const id = await x.run('save');
  await until(() => x.fake.requests.length);
  await new Promise(r => setTimeout(r, 80));
  await x.api('POST', `runs/${id}/stop`);
  await until(async () => (await x.state()).working === 0, 2000);
  const r = await x.api('GET', `runs/${id}`);
  assert.equal(r.status, 'stopped'); assert.ok(r.cost > 0);
});

test('a restart resumes from the checkpoint', async () => {
  const svc = await service();
  let slow = true;
  const script = b => kindOf(b) === 'check' ? pass : b.messages.length === 1 ? { text: 'r', tools: [{ name: 'call_service', input: { service: 'Box', method: 'GET', path: '/a' } }] } : { text: 'finished', delay: slow ? 5000 : 0 };
  const x = await setup(script);
  const id = await x.run('save', 'Go', await withService(x, svc.host));
  await until(() => x.fake.requests.length === 2);
  await x.close(); slow = false;
  const y = await setup(script, { dir: x.dir });
  assert.equal((await y.reach(id, 'done')).result, 'finished');
  assert.equal(svc.calls.length, 1); assert.equal(y.fake.requests[0].messages.length, 3);
});

test('outages are retried and bad keys ask for help', async () => {
  let n = 0;
  const x = await setup(b => kindOf(b) === 'check' ? pass : ++n === 1 ? { status: 529, message: 'Overloaded' } : n === 2 ? { status: 401, message: 'invalid' } : { text: 'x' });
  const id = await x.run('save');
  await x.reach(id, 'waiting');
  const [ask] = (await x.state()).asks;
  assert.match(ask.payload.message, /Replace it in Keys/);
  await x.api('POST', `asks/${ask.id}`, { yes: true });
  await x.reach(id, 'done');
});

test('refusals end the run with a reason; cut-off answers are redone', async () => {
  let n = 0;
  const x = await setup(b => /forbidden/.test(b.messages[0].content) ? { text: 'no', stop: 'refusal' } : kindOf(b) === 'check' ? pass : ++n === 1 ? { text: 'half', stop: 'max_tokens' } : { text: 'whole' });
  assert.match((await x.reach(await x.run('save', 'forbidden'), 'failed')).error, /declined/);
  assert.equal((await x.reach(await x.run('save', 'fine'), 'done')).result, 'whole');
});

test('nothing is readable without signing in, and other sites are blocked', async () => {
  const x = await setup(() => pass);
  const bare = (p, o) => fetch(x.base + p, o);
  assert.equal((await bare('/api/state')).status, 401);
  assert.equal((await bare('/api/state', { headers: { cookie: 'dispatch=9999999999999.forged' } })).status, 401);
  assert.equal((await x.raw('POST', '/api/runs', {}, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await bare('/../package.json')).status, 404);
  assert.equal((await bare('/healthz')).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await x.raw('POST', '/api/login', { password: 'nope' })).status, 401);
  assert.equal((await x.raw('POST', '/api/login', { password: PASSWORD })).status, 429);
});

test('keys: checked before saving, hidden after, and removed from agents', async () => {
  const x = await setup(() => pass, { env: { ANTHROPIC_API_KEY: '' } });
  assert.equal((await x.state()).hasKey, false);
  await assert.rejects(x.run('save'), /Connect an Anthropic key/);
  await assert.rejects(x.api('POST', 'keys/model', { secret: 'sk-bad' }), /did not accept/);
  await x.api('POST', 'keys/model', { secret: 'sk-ant-good-key-1234' });
  const m = (await x.state()).keys[0];
  assert.equal(m.hint, '1234'); assert.ok(!('secret' in m));
  await assert.rejects(x.api('POST', 'keys', { name: 'X', host: 'not a host', secret: 'abc' }), /address/);
  const agent = await withService(x, 'api.example.com');
  const key = (await x.state()).keys.find(k => k.name === 'Box').id;
  await x.api('DELETE', `keys/${key}`);
  assert.deepEqual((await x.state()).agents.find(a => a.id === agent).keys, []);
});

test('prices match the published rates', () => {
  assert.equal(costOf('claude-opus-5-6', { input_tokens: 1e6, output_tokens: 1e6 }), 24);
  assert.ok(Math.abs(costOf('claude-haiku-5-5', { input_tokens: 0, cache_read_input_tokens: 200_000, output_tokens: 0 }) - 0.01) < 1e-9);
  assert.equal(costOf('claude-sonnet-5-6', { input_tokens: 0, output_tokens: 0, server_tool_use: { web_search_requests: 3 } }), 0.03);
});
