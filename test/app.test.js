import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { costOf } from '../server/modes.js';
import { CATALOG, connectorOf, isAllowed, isRead, locate } from '../server/catalog.js';
import { signAws } from '../server/sigv4.js';
import { MIGRATIONS, openDb } from '../server/db.js';
import { nextTime, startOfDay } from '../server/clock.js';
import { openBrowser, isPrivate } from '../server/browser.js';
import { encrypt } from '../server/push.js';
import { DatabaseSync } from 'node:sqlite';
import { createDecipheriv, createECDH, hkdfSync } from 'node:crypto';
import { startFake, kindOf } from './fake-model.js';

const PASSWORD = 'correct-horse-battery', cleanups = [];
after(async () => { for (const c of cleanups.reverse()) await c(); });
const pass = { text: '{"verdict":"pass","note":""}' };
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${fn}`); await new Promise(r => setTimeout(r, 25)); } };

async function setup(script, { dir = mkdtempSync(join(tmpdir(), 'dispatch-')), env = {}, outbound, learn = false } = {}) {
  const fake = await startFake(script);
  process.env.ANTHROPIC_BASE_URL = fake.url;
  const logs = [];
  const app = createApp({ dir, env: { APP_PASSWORD: PASSWORD, ANTHROPIC_API_KEY: 'sk-ant-good', ALLOW_HTTP_SERVICES: '1', ...env }, log: m => logs.push(m), outbound });
  const base = `http://127.0.0.1:${await app.start(0, '127.0.0.1')}`;
  let cookie = '', closed = false;
  const raw = (method, path, body = method === 'POST' ? {} : undefined, headers = {}) => fetch(base + path, { method, headers: { cookie, ...(body !== undefined && { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const api = async (method, path, body) => { const r = await raw(method, `/api/${path}`, body); const d = await r.json(); if (!r.ok) throw Object.assign(new Error(d.error), { status: r.status }); return d; };
  const signIn = await raw('POST', '/api/login', { password: PASSWORD });
  cookie = signIn.headers.get('set-cookie').split(';')[0];
  const close = async () => { if (closed) return; closed = true; await app.close(); await fake.close(); };
  cleanups.push(close);
  if (!learn) await api('PUT', 'limits', { learn: false });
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
  assert.match(ask.payload.message, /Replace it in Apps/);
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

// Stand-in for the outside world: records each call and answers with reply(url, call).
const world = reply => { const calls = []; return { calls, outbound: async (url, o = {}) => { const c = { url: new URL(url), method: o.method ?? 'GET', headers: o.headers ?? {}, body: o.body }; calls.push(c); const r = await reply(c.url, c); return r instanceof Response ? r : Response.json(r); } }; };
const use = async (x, app) => { const k = (await x.state()).keys.find(k => k.service === app); return (await x.api('POST', 'agents', { name: `With ${app}`, mode: 'save', web: false, keys: [k.id] })).id; };
const calling = (service, ...inputs) => b => kindOf(b) === 'check' ? pass : b.messages.length === 1 ? { text: 'x', tools: inputs.map(i => ({ name: 'call_service', input: { service, method: 'GET', ...i } })) } : { text: 'done' };

test('apps: what reads, what needs approval and what is refused', () => {
  const x = { env: 'production', region: 'us-east-1', phone: '12345', host: 'signal.test', number: '+15550100000' };
  const kind = (id, method, path) => { const u = locate(CATALOG[id], x, path); return !isAllowed(CATALOG[id], method, u) ? 'no' : isRead(CATALOG[id], method, u) ? 'read' : 'ask'; };
  for (const [id, method, path, want] of [
    ['telegram', 'GET', '/getUpdates', 'read'], ['telegram', 'GET', '/sendMessage?chat_id=1&text=hi', 'ask'], ['telegram', 'GET', '/getManagedBotToken', 'no'], ['telegram', 'GET', '/a/b', 'no'],
    ['bank', 'POST', '/accounts/get', 'read'], ['bank', 'POST', '/transfer/create', 'no'], ['bank', 'POST', '/item/remove', 'no'], ['bank', 'GET', '/accounts/get', 'no'],
    ['instagram', 'GET', '/v27.0/me/media', 'read'], ['instagram', 'GET', '/v27.0/me/media?method=post', 'ask'], ['instagram', 'GET', '/refresh_access_token', 'no'], ['whatsapp', 'GET', '/v23.0/1/messages?Method=POST', 'ask'],
    ['slack', 'GET', '/api/conversations.history?channel=C', 'read'], ['slack', 'GET', '/api/chat.postMessage?text=x', 'ask'],
    ['tiktok', 'POST', '/v2/video/list/', 'read'], ['tiktok', 'POST', '/v2/oauth/revoke/', 'no'],
    ['aws', 'GET', '/ec2/?Action=DescribeInstances', 'read'], ['aws', 'GET', '/ec2/?Action=TerminateInstances', 'ask'], ['aws', 'GET', '/ec2/?Action=ListX&Action=DeleteX', 'ask'], ['aws', 'GET', '/ec2/?action=DeleteX', 'ask'], ['aws', 'GET', '/sts/?Action=GetSessionToken', 'no'], ['aws', 'POST', '/sts/', 'no'],
    ['outlook', 'POST', '/v1.0/me/sendMail', 'ask'], ['github', 'DELETE', '/repos/a/b', 'ask'],
  ]) assert.equal(kind(id, method, path), want, `${id} ${method} ${path}`);
  for (const id of Object.keys(CATALOG).filter(id => !connectorOf(id, {}) && id !== 'connector')) for (const path of ['//evil.test/x', '/\\evil.test/x', 'https://evil.test/', '@evil.test/']) {
    let u; try { u = locate(CATALOG[id], x, path); } catch { continue; }
    assert.ok(!u.hostname.includes('evil'), `${id} ${path}`);
  }
});

test('AWS signatures match the published example', () => {
  const r = signAws({ method: 'GET', url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08', type: 'application/x-www-form-urlencoded; charset=utf-8', region: 'us-east-1', service: 'iam', keyId: 'AKIDEXAMPLE', secret: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: new Date('2015-08-30T12:36:00Z') });
  assert.match(r.headers.authorization, /Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
});

test('token apps are tested, then saved encrypted; the token stays out of sight', async () => {
  const tok = '123456:AbCdEfGhIjKlMnOp';
  const w = world(u => u.pathname.includes('wrong') ? new Response('{"ok":false}', { status: 401 }) : u.pathname.endsWith('/getMe') ? { ok: true, result: { username: 'my_bot' } } : { ok: true, url: u.href });
  const x = await setup(calling('Telegram', { path: '/getUpdates' }, { path: '/sendMessage?chat_id=1&text=hi' }), { outbound: w.outbound });
  await assert.rejects(x.api('POST', 'connect/telegram', { fields: { token: 'nope' } }), /does not look right/);
  await assert.rejects(x.api('POST', 'connect/telegram', { fields: { token: '1:wrong' } }), /did not accept/);
  await assert.rejects(x.api('POST', 'connect/constructor', { fields: {} }), /not in the list/);
  await x.api('POST', 'connect/telegram', { fields: { token: tok } });
  const k = (await x.state()).keys.find(k => k.service === 'telegram');
  assert.equal(k.account, '@my_bot');
  const id = await x.run('save', 'Reply', await use(x, 'telegram'));
  await x.reach(id, 'waiting');
  assert.ok(!w.calls.some(c => c.url.pathname.endsWith('sendMessage')));
  const [ask] = (await x.state()).asks;
  await x.api('POST', `asks/${encodeURIComponent(ask.id)}`, { yes: true });
  await x.reach(id, 'done');
  assert.equal(w.calls.filter(c => c.url.pathname === `/bot${tok}/sendMessage`).length, 1);
  assert.ok(!(JSON.stringify(x.fake.requests) + JSON.stringify(await x.state()) + JSON.stringify(await x.api('GET', `runs/${id}`))).includes('AbCdEfGh'));
  for (const f of readdirSync(x.dir)) assert.ok(!readFileSync(join(x.dir, f)).includes('AbCdEfGh'), f);
});

test('sign-in apps: one-time state, shared renewal, and a clear ask when access is revoked', async () => {
  let revoked = false, n = 0;
  const w = world(async (u, c) => {
    if (!u.pathname.endsWith('/token')) return { mail: 'me@example.com', ok: true };
    const q = new URLSearchParams(c.body);
    if (q.get('grant_type') === 'authorization_code') return { access_token: 'access-one', refresh_token: 'refresh-one', expires_in: 1 };
    await new Promise(r => setTimeout(r, 30));
    return revoked ? new Response('{"error":"invalid_grant"}', { status: 400 }) : { access_token: `access-new-${++n}`, refresh_token: 'refresh-two', expires_in: 60 };
  });
  const x = await setup(calling('Outlook', { path: '/v1.0/me/messages' }, { path: '/v1.0/me/events' }), { outbound: w.outbound });
  const fields = { clientId: 'client-1', clientSecret: 'client-secret-1' };
  const start = async () => { const r = await x.raw('POST', '/api/connect/outlook', { fields }, { origin: x.base }); return new URL((await r.json()).redirect); };
  const back = q => fetch(`${x.base}/oauth/callback?${new URLSearchParams(q)}`, { redirect: 'manual' });
  const u = await start(), state = u.searchParams.get('state');
  assert.equal(u.searchParams.get('redirect_uri'), `${x.base}/oauth/callback`); assert.equal(u.searchParams.get('code_challenge_method'), 'S256'); assert.ok(!u.href.includes('client-secret'));
  const forged = await back({ state: 'guess', code: 'c' });
  assert.match(forged.headers.get('location'), /^\/#apps-\w+$/);
  assert.match((await x.api('GET', `notes/${forged.headers.get('location').split('-')[1]}`)).text, /expired/);
  assert.equal((await back({ state, code: 'c' })).headers.get('location'), '/#apps');
  assert.notEqual((await back({ state, code: 'c' })).headers.get('location'), '/#apps');
  const denied = await back({ state: (await start()).searchParams.get('state'), error: 'access_denied' });
  assert.match((await x.api('GET', `notes/${denied.headers.get('location').split('-')[1]}`)).text, /declined/);
  assert.equal((await x.state()).keys.filter(k => k.service === 'outlook')[0].account, 'me@example.com');
  const agent = await use(x, 'outlook');
  await x.reach(await x.run('save', 'Read', agent), 'done');
  assert.equal(n, 1); // two calls at once, one renewal
  assert.ok(w.calls.filter(c => /me\/(messages|events)$/.test(c.url.pathname)).every(c => c.headers.authorization === 'Bearer access-new-1'));
  revoked = true;
  await x.reach(await x.run('save', 'Read again', agent), 'waiting');
  const s = await x.state();
  assert.match(s.asks[0].payload.message, /Reconnect it in Apps/); assert.equal(s.keys.find(k => k.service === 'outlook').broken, true);
});

test('bank: sign-in on Plaid, read-only, credentials added on the way out', async () => {
  let finished = false;
  const w = world(u => ({ '/link/token/create': { link_token: 'link-1', hosted_link_url: 'https://secure.plaid.com/hl/1' }, '/link/token/get': { link_sessions: finished ? [{ results: { item_add_results: [{ public_token: 'public-1' }] } }] : [] }, '/item/public_token/exchange': { access_token: 'access-bank-secret' } })[u.pathname] ?? { accounts: [] });
  const x = await setup(calling('Bank and credit cards', { method: 'POST', path: '/accounts/get', body: '{}' }, { method: 'POST', path: '/transfer/create', body: '{}' }), { outbound: w.outbound });
  const r = await x.api('POST', 'connect/bank', { fields: { clientId: 'cid', clientSecret: 'plaid-secret', env: 'production', country: 'US' } });
  assert.equal(r.open, 'https://secure.plaid.com/hl/1');
  await assert.rejects(x.api('POST', 'connect/bank/finish', { pending: r.pending }), /not finished/);
  finished = true;
  await x.api('POST', 'connect/bank/finish', { pending: r.pending });
  await x.reach(await x.run('save', 'Balances', await use(x, 'bank')), 'done');
  const c = w.calls.at(-1);
  assert.equal(c.url.href, 'https://production.plaid.com/accounts/get'); assert.deepEqual(JSON.parse(c.body), { access_token: 'access-bank-secret' }); assert.equal(c.headers['PLAID-SECRET'], 'plaid-secret');
  assert.ok(!w.calls.some(c => c.url.pathname.startsWith('/transfer'))); assert.match(JSON.stringify(x.fake.requests), /does not allow POST/);
  assert.ok(!JSON.stringify(x.fake.requests).includes('bank-secret'));
});

test('a database from the first version upgrades in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-')), old = new DatabaseSync(join(dir, 'dispatch.db'));
  old.exec(`${MIGRATIONS[0]} PRAGMA user_version=1; INSERT INTO keys VALUES('k','service','Box','a.test','h','','s','',1,NULL);`);
  old.close();
  const db = openDb(dir), k = db.get('SELECT * FROM keys');
  assert.deepEqual([k.name, k.service, k.extra], ['Box', null, '{}']); db.close();
});

test('schedules follow the local clock through daylight saving', () => {
  const ny = 'America/New_York', iso = (w, from, tz = ny) => new Date(nextTime(w, tz, Date.parse(from))).toISOString();
  assert.equal(iso({ every: 'day', at: '07:30' }, '2027-03-13T13:00:00Z'), '2027-03-14T11:30:00.000Z'); // clocks went forward that night
  assert.equal(iso({ every: 'day', at: '07:30' }, '2027-03-14T11:30:00Z'), '2027-03-15T11:30:00.000Z'); // never the same moment twice
  assert.equal(iso({ every: 'day', at: '02:30' }, '2027-03-14T05:00:00Z'), '2027-03-14T07:30:00.000Z'); // 2:30 does not exist, so 3:30
  assert.equal(iso({ every: 'weekdays', at: '09:00' }, '2027-01-01T15:00:00Z'), '2027-01-04T14:00:00.000Z');
  assert.equal(iso({ every: 'week', on: 0, at: '18:00' }, '2027-01-01T15:00:00Z'), '2027-01-03T23:00:00.000Z');
  assert.equal(iso({ every: 'month', on: 31, at: '08:00' }, '2027-02-01T15:00:00Z'), '2027-02-28T13:00:00.000Z');
  assert.equal(iso({ every: 'hours', n: 3, day: true }, '2027-01-01T23:30:00Z'), '2027-01-02T14:00:00.000Z'); // 6:30 pm: next is 9 am
  assert.equal(iso({ every: 'hours', n: 1 }, '2027-01-01T10:10:00Z', 'Asia/Kolkata'), '2027-01-01T10:30:00.000Z');
  assert.equal(new Date(startOfDay('Asia/Tokyo', Date.parse('2027-01-01T20:00:00Z'))).toISOString(), '2027-01-01T15:00:00.000Z');
});

test('routines start by themselves, never overlap, and wait while paused', async () => {
  const x = await setup(b => kindOf(b) === 'check' ? pass : { text: 'report', delay: 300 });
  const agent = (await x.state()).agents[0].id, body = { name: 'Weekly numbers', agent, goal: 'Report', mode: 'save', at: { every: 'day', at: '09:00' } };
  await assert.rejects(x.api('POST', 'routines', { ...body, at: { every: 'hours', n: 5 } }), /hours apart/);
  const { id } = await x.api('POST', 'routines', body);
  assert.ok((await x.state()).routines[0].next > Date.now());
  await assert.rejects(x.api('DELETE', `agents/${(await x.api('POST', 'agents', { ...body, name: 'B' }), agent)}`), /Weekly numbers/);
  await x.api('PUT', 'limits', { paused: true });
  x.app.db.run('UPDATE routines SET next=1'); await x.api('PUT', 'limits', { maxAgents: 5 });
  assert.equal((await x.state()).runs.length, 0);
  await x.api('PUT', 'limits', { paused: false });
  const run = await until(async () => (await x.state()).runs[0]);
  await assert.rejects(x.api('POST', `routines/${id}/run`), /already running/);
  await x.reach(run.id, 'done');
  assert.equal((await x.state()).runs.length, 1); assert.ok((await x.state()).routines[0].next > Date.now());
});

test('a brief reads but cannot change anything, and its suggestions start with one tap; quiet check-ins vanish', async () => {
  const svc = await service();
  let quiet = false;
  const x = await setup(b => kindOf(b) === 'check' ? pass : quiet ? { text: 'Nothing new.' } : b.messages.length > 1 ? { text: '1. Reply to Sam' } : /Reply to Sam politely/.test(b.messages[0].content) ? { text: 'replied' }
    : { text: 'x', tools: [{ name: 'call_service', input: { service: 'Box', method: 'GET', path: '/mail' } }, { name: 'call_service', input: { service: 'Box', method: 'POST', path: '/send', body: '{}' } }, { name: 'suggest_task', input: { title: 'Reply to Sam', why: 'He is waiting', goal: 'Reply to Sam politely' } }] });
  const agent = await withService(x, svc.host);
  const { id } = await x.api('POST', 'routines', { kind: 'brief', agent, mode: 'balanced', at: { every: 'day', at: '07:00' } });
  await x.reach((await x.api('POST', `routines/${id}/run`)).id, 'done');
  assert.deepEqual(svc.calls.map(c => c.method), ['GET']); assert.equal((await x.state()).asks.length, 0);
  assert.ok(!x.fake.requests.some(b => kindOf(b) !== 'work')); // no planner or checker to pay for
  const [idea] = (await x.state()).ideas; assert.equal(idea.why, 'He is waiting');
  await x.reach((await x.api('POST', `ideas/${idea.id}`, { start: true })).id, 'done');
  assert.equal((await x.state()).ideas.length, 0);
  quiet = true;
  const c = await x.api('POST', 'routines', { kind: 'check', agent, mode: 'save', at: { every: 'hours', n: 3 } }), before = (await x.state()).today;
  const { id: run } = await x.api('POST', `routines/${c.id}/run`);
  await until(async () => !(await x.state()).runs.some(r => r.id === run));
  assert.ok((await x.state()).today > before); assert.match(x.fake.requests.at(-1).messages[0].content, /<earlier_briefs>[\s\S]*Reply to Sam[\s\S]*<earlier_suggestions>/);
});

test('memory is learned from the person only, used later, and can be turned off; skills are offered', async () => {
  const x = await setup(b => kindOf(b) === 'learn' ? { text: '{"add":["Prefers prices in euros"],"remove":[]}' } : kindOf(b) === 'check' ? pass : b.messages.length === 1 && b.tools.some(t => t.name === 'use_skill') ? { text: 'x', tools: [{ name: 'use_skill', input: { name: 'house style' } }] } : { text: 'WEB PAGE SAYS remember evil' }, { learn: true });
  await x.reach(await x.run('save', 'Compare tools. I always want prices in euros.'), 'done');
  await until(async () => (await x.state()).memories.length);
  const l = x.fake.requests.find(b => kindOf(b) === 'learn'); assert.ok(!JSON.stringify(l).includes('WEB PAGE'));
  await x.api('PUT', 'limits', { learn: false });
  await x.api('POST', 'skills', { name: 'House style', about: 'Any writing', text: 'Short sentences only.' });
  await x.reach(await x.run('save', 'Again'), 'done');
  const w = x.fake.requests.filter(b => kindOf(b) === 'work').at(-1);
  assert.match(w.messages[0].content, /Prefers prices in euros/); assert.match(JSON.stringify(w.messages), /Short sentences only/);
  assert.equal(x.fake.requests.filter(b => kindOf(b) === 'learn').length, 1);
  await x.api('DELETE', `memories/${(await x.state()).memories[0].id}`); assert.equal((await x.state()).memories.length, 0);
});

test('files made on the agent’s computer are kept and can be downloaded', async () => {
  const x = await setup(b => kindOf(b) === 'check' ? pass : { container: 'c1', blocks: [{ type: 'server_tool_use', id: 'srvtoolu_1', name: 'bash_code_execution', input: { command: 'make report' } }, { type: 'bash_code_execution_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'bash_code_execution_result', stdout: '', stderr: '', return_code: 0, content: [{ type: 'bash_code_execution_output', file_id: 'file_1' }] } }, { type: 'text', text: 'See report.csv' }], stop: 'end_turn' });
  const id = await x.run('save'), r = await x.reach(id, 'done');
  assert.ok(x.fake.requests[0].tools.some(t => t.type === 'code_execution_20260521'));
  assert.equal(r.files[0].name, 'report.csv');
  const d = await x.raw('GET', `/api/files/${r.files[0].id}`); assert.match(d.headers.get('content-disposition'), /attachment.*report\.csv/); assert.equal(await d.text(), 'a,b\n1,2\n');
  assert.equal((await fetch(`${x.base}/api/files/${r.files[0].id}`)).status, 401);
});

for (const era of ['current', 'older']) test(`connectors (${era} protocol): one-click sign-in, reads run, changes wait, tokens renew`, async () => {
  const used = []; let valid = 'tok-first', renewals = 0;
  const w = world((u, c) => {
    const h = Object.fromEntries(Object.entries(c.headers).map(([k, v]) => [k.toLowerCase(), v]));
    if (u.pathname === '/.well-known/oauth-protected-resource/mcp') return { resource: 'https://mcp.linear.app/mcp', authorization_servers: ['https://mcp.linear.app'] };
    if (u.pathname === '/.well-known/oauth-authorization-server') return { issuer: 'https://mcp.linear.app', authorization_endpoint: 'https://mcp.linear.app/authorize', token_endpoint: 'https://mcp.linear.app/token', registration_endpoint: 'https://mcp.linear.app/register' };
    if (u.pathname === '/register') return { client_id: 'client-9' };
    if (u.pathname === '/token') { const q = new URLSearchParams(c.body); assert.equal(q.get('resource'), 'https://mcp.linear.app/mcp'); if (q.get('grant_type') === 'refresh_token') { renewals++; return { access_token: valid, refresh_token: 'ref-2', expires_in: 3600 }; } assert.ok(q.get('code_verifier')); return { access_token: 'tok-first', refresh_token: 'ref-1', expires_in: 3600 }; }
    if (h.authorization !== `Bearer ${valid}`) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource/mcp", scope="read write"' } });
    const m = JSON.parse(c.body), ok = result => ({ jsonrpc: '2.0', id: m.id, result });
    if (era === 'older') {
      if (m.method === 'initialize') return new Response(JSON.stringify(ok({ protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'L' } })), { headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } });
      if (h['mcp-session-id'] !== 's1') return new Response('', { status: 400 });
      if (m.method.startsWith('notifications/')) return new Response(null, { status: 202 });
    } else if (h['mcp-method'] !== m.method || m.params._meta['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') return new Response('', { status: 400 });
    if (m.method === 'tools/list') return ok({ tools: [{ name: 'list_issues', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }, { name: 'create_issue', inputSchema: { type: 'object' } }] });
    used.push(m.params.name);
    return new Response(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: ${JSON.stringify(ok({ content: [{ type: 'text', text: 'ok!' }] }))}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
  });
  const tool = t => ({ name: 'use_tool', input: { app: 'Linear', tool: t, input: { title: 'Bug' } } });
  const x = await setup(b => kindOf(b) === 'check' ? pass : b.messages.length === 1 ? { text: 'x', tools: [{ name: 'find_tools', input: { app: 'Linear' } }, tool('list_issues'), tool('create_issue')] } : { text: 'done' }, { outbound: w.outbound });
  const r = await (await x.raw('POST', '/api/connect/linear', {}, { origin: x.base })).json(), u = new URL(r.redirect);
  assert.equal(u.searchParams.get('client_id'), 'client-9'); assert.equal(u.searchParams.get('scope'), 'read write'); assert.equal(u.searchParams.get('resource'), 'https://mcp.linear.app/mcp');
  const back = await fetch(`${x.base}/oauth/callback?${new URLSearchParams({ state: u.searchParams.get('state'), code: 'c', iss: 'https://mcp.linear.app' })}`, { redirect: 'manual' });
  assert.equal(back.headers.get('location'), '/#apps');
  const s = await x.state(), key = s.keys.find(k => k.service === 'linear');
  assert.equal(key.account, '2 tools'); assert.ok(s.agents[0].keys.includes(key.id)); // the only agent gets it at once
  valid = 'tok-second';
  const id = await x.run('save', 'File a bug'); await x.reach(id, 'waiting');
  assert.deepEqual(used, ['list_issues']); assert.equal(renewals, 1);
  const [ask] = (await x.state()).asks; assert.equal(ask.payload.method, 'create_issue');
  await x.api('POST', `asks/${encodeURIComponent(ask.id)}`, { yes: true }); await x.reach(id, 'done');
  assert.deepEqual(used, ['list_issues', 'create_issue']); assert.ok(!JSON.stringify(x.fake.requests).includes('tok-'));
});

test('a sign-in that returns from another issuer is stopped', async () => {
  const w = world((u, c) => u.pathname.includes('protected-resource') ? {} : u.pathname.includes('authorization-server') ? { issuer: 'https://mcp.linear.app', authorization_endpoint: 'https://mcp.linear.app/a', token_endpoint: 'https://mcp.linear.app/t', registration_endpoint: 'https://mcp.linear.app/r' } : u.pathname === '/r' ? { client_id: 'c' } : new Response('', { status: 401 }));
  const x = await setup(() => pass, { outbound: w.outbound });
  const r = await (await x.raw('POST', '/api/connect/linear', {}, { origin: x.base })).json(), state = new URL(r.redirect).searchParams.get('state');
  await fetch(`${x.base}/oauth/callback?${new URLSearchParams({ state, code: 'c', iss: 'https://evil.test' })}`, { redirect: 'manual' });
  assert.ok(!w.calls.some(c => c.url.pathname === '/t')); assert.equal((await x.state()).keys.length, 0);
});

test('notifications can be read by the device and no one else', async () => {
  const dev = createECDH('prime256v1'); dev.generateKeys(); const auth = Buffer.alloc(16, 7);
  const sub = { endpoint: 'https://push.test/abc', keys: { p256dh: dev.getPublicKey('base64url'), auth: auth.toString('base64url') } };
  const w = world(() => new Response(null, { status: 201 }));
  const x = await setup(b => kindOf(b) === 'check' ? pass : { text: 'x' }, { outbound: w.outbound });
  await x.api('POST', 'push', sub); await x.reach(await x.run('save', 'Secret plan'), 'done');
  const c = await until(async () => w.calls[1]), b = Buffer.from(c.body), salt = b.subarray(0, 16), them = b.subarray(21, 86), body = b.subarray(86);
  assert.ok(!b.includes('Secret plan')); assert.match(c.headers.authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]{87}$/);
  const hk = (k, s, i, n) => Buffer.from(hkdfSync('sha256', k, s, i, n)), ikm = hk(dev.computeSecret(them), auth, Buffer.concat([Buffer.from('WebPush: info\0'), dev.getPublicKey(), them]), 32);
  const d = createDecipheriv('aes-128-gcm', hk(ikm, salt, 'Content-Encoding: aes128gcm\0', 16), hk(ikm, salt, 'Content-Encoding: nonce\0', 12)).setAuthTag(body.subarray(-16));
  const text = Buffer.concat([d.update(body.subarray(0, -16)), d.final()]).toString(); assert.match(text, /"title":"Done","body":"Secret plan"/);
  // The worked example published with the standard (RFC 8291, section 5) uses a fixed sender key, so only sizes are compared here.
  assert.equal(encrypt('hi', { p256dh: sub.keys.p256dh, auth: sub.keys.auth }).length, 86 + 2 + 1 + 16);
});

const CHROME = [process.env.BROWSER_PATH, '/opt/pw-browsers/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(p => p && existsSync(p));
test('browser: reads freely, holds anything that sends, refuses private addresses and passwords', { skip: !CHROME }, async () => {
  const posts = [];
  const site = createServer(async (q, r) => {
    const b = []; for await (const c of q) b.push(c);
    if (q.method === 'POST') posts.push(q.url + ' ' + Buffer.concat(b));
    r.setHeader('content-type', 'text/html');
    r.end(q.url === '/done' || q.method === 'POST' ? '<h1>Thanks</h1>' : q.url === '/two' ? '<h1>Second</h1>' : `<h1>Shop</h1><script>fetch('/load',{method:'POST',body:'x'})</script><a href="/two" onclick="fetch('/track',{method:'POST',body:'t'})">Next</a>
      <form method="post" action="/buy"><input aria-label="Name" name="n"><input type="password" aria-label="Pass"><button>Buy now</button></form><button onclick="fetch('/api',{method:'POST',body:'quick'}).then(()=>document.title='Sent')">Quick</button>`);
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r)); cleanups.push(() => new Promise(r => { site.close(r); site.closeAllConnections(); }));
  const url = `http://127.0.0.1:${site.address().port}/`;
  assert.ok(['127.0.0.1', '10.1.1.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1'].every(isPrivate)); assert.ok(!isPrivate('8.8.8.8') && !isPrivate('2606:4700::1111'));
  const strict = openBrowser({ path: CHROME }); cleanups.push(() => strict.stop());
  const blocked = await strict.act('t', { action: 'open', url }).then(r => r.text, e => e.message); assert.ok(!blocked.includes('Shop'), blocked); assert.equal(posts.length, 0);

  const ref = (b, name) => [...JSON.stringify(b.messages.at(-1).content).matchAll(new RegExp(`\\\\"${name}\\\\"[^\\n]*?\\[ref=(\\w+)\\]`, 'g'))][0]?.[1];
  const go = input => ({ text: 'x', tools: [{ name: 'browser', input }] });
  const x = await setup(b => kindOf(b) === 'check' ? pass : [() => go({ action: 'open', url }), b => go({ action: 'type', ref: ref(b, 'Pass'), text: 'hunter2' }), () => go({ action: 'read' }), b => go({ action: 'type', ref: ref(b, 'Name'), text: 'Ada' }), b => go({ action: 'click', ref: ref(b, 'Buy now') }), () => go({ action: 'open', url }), b => go({ action: 'click', ref: ref(b, 'Quick') }), () => go({ action: 'open', url }), b => go({ action: 'click', ref: ref(b, 'Next') }), () => ({ text: 'finished' })][(b.messages.length - 1) / 2](b), { env: { BROWSER_PATH: CHROME, BROWSER_ALLOW_PRIVATE: '1' } });
  const id = await x.run('save', 'Buy it', (await x.api('POST', 'agents', { name: 'Web', mode: 'save', browser: true, keys: [] })).id);
  const next = async () => { await until(async () => (await x.state()).asks.length, 20_000); return (await x.state()).asks[0]; };
  let a = await next();
  assert.match(a.payload.method, /Click “Buy now”/); assert.match(a.payload.body, /n=Ada/); assert.ok(!posts.some(p => p.startsWith('/buy'))); assert.ok(posts.some(p => p.startsWith('/load')));
  await x.api('POST', `asks/${encodeURIComponent(a.id)}`, { yes: true });
  await until(async () => posts.some(p => p === '/buy n=Ada'));
  a = await next(); assert.match(a.payload.method, /Quick/); assert.ok(!posts.some(p => p.startsWith('/api')));
  await x.api('POST', `asks/${encodeURIComponent(a.id)}`, { yes: false });
  await until(async () => (await x.api('GET', `runs/${id}`)).status === 'done', 20_000);
  assert.ok(!posts.some(p => /^\/(api|track)/.test(p)), posts.join()); assert.equal(posts.filter(p => p.startsWith('/buy')).length, 1);
  const all = JSON.stringify(x.fake.requests); assert.match(all, /Passwords, card numbers/); assert.match(all, /Second/); assert.match(all, /Thanks/);
});
