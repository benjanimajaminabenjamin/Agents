// Every model and service call passes through here. It holds the credentials, enforces the budgets,
// asks for caching, records the cost, and decides which actions a person must approve.
import Anthropic from '@anthropic-ai/sdk';
import { costOf, estimateInput, modelInfo } from './modes.js';

export class NeedsPerson extends Error { constructor(kind, payload) { super(kind); this.kind = kind; this.payload = payload; } }
export class Later extends Error { constructor(ms, countRetry = false) { super('later'); this.ms = ms; this.countRetry = countRetry; } }

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const MAX_RESULT = 40_000; // characters of a service response shown to the model

export function openGateway({ db, vault, env, event }) {
  const held = new Map(); // task id -> { run, usd } reserved while a call is in flight
  let client, clientSecret;
  const sum = f => [...held.values()].filter(f).reduce((a, h) => a + h.usd, 0);
  const startOfDay = () => new Date().setHours(0, 0, 0, 0);

  const gw = {
    starvedUntil: 0, // set when the daily limit cannot cover the next call
    today: () => db.get('SELECT coalesce(sum(cost),0) c FROM events WHERE ts>=?', startOfDay()).c,
    modelSecret() {
      const k = db.get(`SELECT id,secret FROM keys WHERE kind='model'`);
      return k ? vault.decrypt(k.id, k.secret) : env.ANTHROPIC_API_KEY || null;
    },
    client() {
      const secret = gw.modelSecret();
      if (!secret) throw new NeedsPerson('blocked', { message: 'No Anthropic key is connected. Add one in Keys, then try again.' });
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

    /** Validates a call without sending it. Throws a message the model can act on. */
    prepare(agent, input) {
      const key = gw.services(agent).find(k => k.name === input?.service);
      if (!key) throw new Error(`Unknown service. Available: ${gw.services(agent).map(k => k.name).join(', ') || 'none'}`);
      const method = String(input.method ?? '').toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new Error('method must be GET, POST, PUT, PATCH or DELETE');
      const base = `${env.ALLOW_HTTP_SERVICES === '1' ? 'http' : 'https'}://${key.host}`;
      const url = new URL(String(input.path ?? ''), base);
      if (!String(input.path).startsWith('/') || url.origin !== new URL(base).origin) throw new Error(`path must start with / and stay on ${key.host}`);
      return { key, method, url, body: input.body || undefined, risky: method !== 'GET' };
    },
    async send({ key, method, url, body }, signal) {
      const secret = vault.decrypt(key.id, key.secret);
      db.update('keys', key.id, { used: Date.now() });
      const res = await fetch(url, {
        method, body: method === 'GET' ? undefined : body, redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        headers: { [key.header]: key.prefix + secret, accept: 'application/json, text/*;q=0.9', 'user-agent': 'dispatch/1.0', ...(body && { 'content-type': 'application/json' }) },
      });
      const text = (await res.text()).replaceAll(secret, '[hidden]');
      const cut = text.length > MAX_RESULT ? `\n[Cut: ${text.length - MAX_RESULT} more characters. Ask for a narrower result.]` : '';
      return { ok: res.ok, status: res.status, text: `HTTP ${res.status}${res.headers.get('location') ? ` location: ${res.headers.get('location')}` : ''}\n${text.slice(0, MAX_RESULT)}${cut}` };
    },
  };
  return gw;
}

const omit = (o, k) => { const { [k]: _, ...rest } = o; return rest; };
const fmt = n => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n ?? 0));
