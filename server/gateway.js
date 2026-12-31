// Every model and service call passes through here. It holds the credentials, enforces the budgets,
// asks for caching, records the cost, and decides which actions a person must approve.
import Anthropic from '@anthropic-ai/sdk';
import { costOf, estimateInput, modelInfo } from './modes.js';
import { CATALOG, connectorOf, guideOf, isAllowed, isRead, locate, signed, testOf } from './catalog.js';
import { ConnectError } from './connect.js';
import { SignInNeeded } from './mcp.js';
import { startOfDay } from './clock.js';

export class NeedsPerson extends Error { constructor(kind, payload) { super(kind); this.kind = kind; this.payload = payload; } }
export class Later extends Error { constructor(ms, countRetry = false) { super('later'); this.ms = ms; this.countRetry = countRetry; } }

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const MAX_RESULT = 40_000; // characters of a service response shown to the model

export function openGateway({ db, vault, env, event, outbound, mcp, zone }) {
  const held = new Map(); // task id -> { run, usd } reserved while a call is in flight
  const renewing = new Map(); // key id -> renewal in progress
  let client, clientSecret;

  async function renew(app, row, cred) {
    const extra = JSON.parse(row.extra), o = app.oauth ?? extra.oauth;
    let res, d = {};
    try {
      res = o ? await outbound(o.token, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams({ [o.idParam ?? 'client_id']: extra.clientId, ...(cred.clientSecret && { client_secret: cred.clientSecret }), ...(o.resource && { resource: o.resource }), grant_type: 'refresh_token', refresh_token: cred.refresh ?? '' }).toString() })
        : await outbound(signed(app, { url: locate(app, extra, app.renew.path), headers: {} }, cred, extra).url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      d = await res.json();
    } catch { if (o) throw new Error(`Could not reach ${row.name} to renew access. Try again.`); }
    if (!d.access_token) {
      if (!o) return cred; // still valid for weeks; try again next time
      if (res.status >= 500 || res.status === 429) throw new Error(`${row.name} could not renew access just now. Try again.`);
      throw signInAgain(row);
    }
    const next = { ...cred, token: d.access_token, refresh: d.refresh_token ?? cred.refresh, renewed: Date.now(), ...(o && { exp: Date.now() + (d.expires_in ?? 3600) * 1000 }) };
    db.update('keys', row.id, { secret: vault.encrypt(row.id, JSON.stringify(next)) });
    return next;
  }
  function signInAgain(row) {
    db.update('keys', row.id, { extra: JSON.stringify({ ...JSON.parse(row.extra), broken: true }) });
    return new NeedsPerson('blocked', { message: `${row.name} needs you to sign in again. Reconnect it in Apps, then try again.` });
  }
  const sum = f => [...held.values()].filter(f).reduce((a, h) => a + h.usd, 0);

  const gw = {
    starvedUntil: 0, // set when the daily limit cannot cover the next call
    today: () => db.get('SELECT coalesce(sum(cost),0) c FROM events WHERE ts>=?', startOfDay(zone())).c,
    modelSecret() {
      const k = db.get(`SELECT id,secret FROM keys WHERE kind='model'`);
      return k ? vault.decrypt(k.id, k.secret) : env.ANTHROPIC_API_KEY || null;
    },
    client() {
      const secret = gw.modelSecret();
      if (!secret) throw new NeedsPerson('blocked', { message: 'No Anthropic key is connected. Add one in Apps, then try again.' });
      if (secret !== clientSecret) { client = new Anthropic({ apiKey: secret }); clientSecret = secret; }
      return client;
    },
    /** Free call that proves a key works before it is saved. */
    testModelKey: secret => new Anthropic({ apiKey: secret, maxRetries: 1, timeout: 20_000 }).models.list({ limit: 1 }),

    async model({ run, task, mode, model, effort, maxOut = mode.maxOut, body, signal }) {
      const info = modelInfo(model);
      // Reserve the most this call could cost, so parallel agents cannot overspend together.
      const { cost, budget } = db.get('SELECT cost,budget FROM runs WHERE id=?', run.id);
      const inUsd = estimateInput(model, body);
      const runLeft = budget - cost - sum(h => h.run === run.id);
      const dayLeft = db.setting('dailyCap', 20) - gw.today() - sum(() => true);
      const max_tokens = Math.min(maxOut, Math.floor(((Math.min(runLeft, dayLeft) - inUsd) * 1e6) / info.out));
      if (max_tokens < Math.min(2000, maxOut)) {
        if (dayLeft < runLeft) { if (!sum(() => true)) gw.starvedUntil = Date.now() + 30_000; throw new Later(held.size ? 3_000 : 30_000); }
        if (sum(h => h.run === run.id) > 0) throw new Later(3_000);
        throw new NeedsPerson('budget', { budget, cost, add: Math.max(mode.budget, Math.ceil(inUsd * 200) / 100) });
      }
      held.set(task.id, { run: run.id, usd: inUsd + (max_tokens * info.out) / 1e6 });
      const params = { model, max_tokens, output_config: { effort, ...body.output_config }, ...omit(body, 'output_config') };
      if (info.fallback) Object.assign(params, { betas: [FALLBACK_BETA], fallbacks: 'default' });
      let stream;
      const charge = (usd, note) => {
        db.tx(() => {
          db.run('UPDATE runs SET cost=cost+? WHERE id=?', usd, run.id);
          event(run.id, task.id, 'model', note, usd);
        });
      };
      try {
        stream = gw.client().beta.messages.stream(params, { signal });
        const msg = await stream.finalMessage();
        const u = msg.usage;
        const read = u.cache_read_input_tokens ?? 0;
        const total = (u.input_tokens ?? 0) + read + (u.cache_creation_input_tokens ?? 0);
        charge(costOf(msg.model, u), `${modelInfo(msg.model).name} · ${fmt(total)} in${read ? ` (${Math.round((100 * read) / total)}% cached)` : ''}, ${fmt(u.output_tokens)} out`);
        return msg;
      } catch (e) {
        // A call that was cut off after it began is still billed.
        const partial = stream?.currentMessage;
        if (partial) charge(Math.max(costOf(partial.model, partial.usage), 0), `${info.name} · interrupted`);
        throw e;
      } finally {
        held.delete(task.id);
      }
    },

    services: agent => (agent.keys ?? []).map(id => db.get(`SELECT * FROM keys WHERE id=? AND kind='service'`, id)).filter(Boolean),

    /** What an agent is told about each app it may use. */
    describe: agent => gw.services(agent).filter(k => !gw.connector(k)).map(k => (k.service ? `${k.name}: ${guideOf(CATALOG[k.service], JSON.parse(k.extra))}` : `${k.name}: HTTP API at ${k.host}`)).join('\n'),

    connector: k => (k.service ? connectorOf(k.service, JSON.parse(k.extra)) : undefined),

    /** Runs fn with a connector's token, renewing it once if the connector says it has expired. */
    async withConnector(key, fn) {
      const cred = await gw.credential(key);
      try { return await fn(gw.connector(key), cred.token); } catch (e) {
        if (!(e instanceof SignInNeeded)) throw e;
        const row = db.get('SELECT * FROM keys WHERE id=?', key.id);
        if (!cred.refresh || !row) throw signInAgain(row ?? key);
        const next = await gw.credential(key, true);
        try { return await fn(gw.connector(key), next.token); } catch (e2) { throw e2 instanceof SignInNeeded ? signInAgain(db.get('SELECT * FROM keys WHERE id=?', key.id)) : e2; }
      }
    },
    connectorNamed(agent, name) {
      const list = gw.services(agent).filter(gw.connector), key = list.find(k => k.name === name);
      if (!key) throw new Error(`Unknown app. Available: ${list.map(k => k.name).join(', ') || 'none'}`);
      return key;
    },
    readsOnly: (key, tool) => !!CATALOG[key.service].mcp && tool.annotations?.readOnlyHint === true, // only listed apps are taken at their word
    connectorTools: (key, signal) => gw.withConnector(key, (url, token) => mcp.tools(key.id, url, token, signal)),
    async findTools(agent, { app, names }, signal) {
      const key = gw.connectorNamed(agent, app), all = await gw.connectorTools(key, signal);
      const full = t => JSON.stringify({ name: t.name, about: t.description, needsApproval: !gw.readsOnly(key, t), input: t.inputSchema });
      const picked = names?.length ? all.filter(t => names.includes(t.name)) : all, text = picked.map(full).join('\n');
      return text.length < 40_000 ? text : `Too many to describe at once. Call find_tools again with the names you need.\n${picked.map(t => `${t.name}: ${(t.description ?? '').split('\n')[0].slice(0, 160)}`).join('\n').slice(0, 40_000)}`;
    },
    async useTool(key, tool, args, signal) {
      db.update('keys', key.id, { used: Date.now() });
      const r = await gw.withConnector(key, (url, token) => mcp.use(key.id, url, token, tool, args, signal));
      return { ok: r.ok, text: r.text.length > MAX_RESULT ? `${r.text.slice(0, MAX_RESULT)}\n[Cut: ${r.text.length - MAX_RESULT} more characters. Ask for a narrower result.]` : r.text };
    },
    /** Fetches a file an agent made on its computer. */
    async file(id) {
      const c = gw.client(), m = await c.files.retrieveMetadata(id);
      if (m.size_bytes > 25_000_000) throw new Error(`${m.filename} is over 25 MB`);
      return { name: m.filename, type: m.mime_type, data: Buffer.from(await (await c.files.download(id)).arrayBuffer()) };
    },

    /** Validates a call without sending it. Throws a message the model can act on. */
    prepare(agent, input) {
      const plain = gw.services(agent).filter(k => !gw.connector(k)), key = plain.find(k => k.name === input?.service);
      if (!key) throw new Error(`Unknown service. Available: ${plain.map(k => k.name).join(', ') || 'none'}`);
      const method = String(input.method ?? '').toUpperCase(), body = input.body || undefined, path = String(input.path ?? '');
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error('method must be GET, POST, PUT, PATCH or DELETE');
      if (key.service) {
        const app = CATALOG[key.service], url = locate(app, JSON.parse(key.extra), path);
        if (!isAllowed(app, method, url)) throw new Error(`${key.name} does not allow ${method} ${url.pathname}`);
        if (app.plaid) try { JSON.parse(body || '{}'); } catch { throw new Error('body must be JSON'); }
        return { key, app, method, url, body, risky: !isRead(app, method, url) };
      }
      const base = `${env.ALLOW_HTTP_SERVICES === '1' ? 'http' : 'https'}://${key.host}`;
      const url = new URL(path, base);
      if (!path.startsWith('/') || url.origin !== new URL(base).origin) throw new Error(`path must start with / and stay on ${key.host}`);
      return { key, method, url, body, risky: method !== 'GET' };
    },

    /** Decrypts a credential, renewing it first if it is about to expire. */
    async credential(key, force = false) {
      const row = db.get('SELECT * FROM keys WHERE id=?', key.id);
      if (!row) throw new Error(`${key.name} was disconnected`);
      const plain = vault.decrypt(row.id, row.secret);
      if (!row.service) return { token: plain };
      const app = CATALOG[row.service], cred = JSON.parse(plain);
      const stale = force || (app.oauth || cred.exp) ? force || cred.exp < Date.now() + 120_000 : app.renew && (cred.renewed ?? row.created) < Date.now() - app.renew.afterDays * 864e5;
      if (!stale) return cred;
      // Refresh tokens are often single-use, so parallel agents must share one renewal.
      if (!renewing.has(row.id)) renewing.set(row.id, renew(app, row, cred).finally(() => renewing.delete(row.id)));
      return renewing.get(row.id);
    },

    async send({ key, app, method, url, body }, signal, cred) {
      cred ??= await gw.credential(key);
      db.update('keys', key.id, { used: Date.now() });
      let req = { method, url, body: method === 'GET' ? undefined : body, headers: { accept: 'application/json, text/*;q=0.9', 'user-agent': 'dispatch/1.0', ...(body && method !== 'GET' && { 'content-type': app?.form || (key.service === 'aws' && !body.startsWith('{')) ? 'application/x-www-form-urlencoded' : 'application/json' }) } };
      req = app ? signed(app, req, cred, JSON.parse(key.extra)) : { ...req, headers: { ...req.headers, [key.header]: key.prefix + cred.token } };
      const res = await outbound(req.url, { method, headers: req.headers, body: req.body, redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      const hide = t => Object.values(cred).filter(v => typeof v === 'string' && v.length > 5).flatMap(v => [v, encodeURIComponent(v)]).reduce((a, v) => a.replaceAll(v, '[hidden]'), t);
      const text = hide(await res.text()), to = res.headers.get('location');
      const cut = text.length > MAX_RESULT ? `\n[Cut: ${text.length - MAX_RESULT} more characters. Ask for a narrower result.]` : '';
      return { ok: res.ok, status: res.status, raw: text, text: `HTTP ${res.status}${to ? ` location: ${hide(to)}` : ''}\n${text.slice(0, MAX_RESULT)}${cut}` };
    },

    /** Proves a new connection works, and returns a label for the account. */
    async testApp(app, cred, extra) {
      const req = signed(app, { method: 'GET', url: locate(app, extra, testOf(app, extra)), headers: { accept: 'application/json', 'user-agent': 'dispatch/1.0' } }, cred, extra);
      let res, text;
      try { res = await outbound(req.url, { headers: req.headers, redirect: 'manual', signal: AbortSignal.timeout(20_000) }); text = await res.text(); } catch { throw new ConnectError(`Could not reach ${app.name}. Try again.`); }
      let data; try { data = JSON.parse(text); } catch { data = { text }; }
      // 403 means the credential is real but narrow, which is what we want people to use.
      if ((!res.ok && res.status !== 403) || data?.ok === false || (res.status === 403 && app === CATALOG.aws)) throw new ConnectError(res.status >= 500 ? `${app.name} is having trouble. Try again soon.` : `${app.name} did not accept that. Check it and try again.`);
      try { return String(app.account(data, extra) ?? '').slice(0, 80); } catch { return ''; }
    },
  };
  return gw;
}

const omit = (o, k) => { const { [k]: _, ...rest } = o; return rest; };
const fmt = n => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n ?? 0));
