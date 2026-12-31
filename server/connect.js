// Connecting an app: check what was entered, sign in where the app has its own sign-in page, test it, then save it encrypted.
import { createHash, randomBytes } from 'node:crypto';
import { newId } from './db.js';
import { CATALOG } from './catalog.js';

export class ConnectError extends Error {}
const TTL = 15 * 60_000;

export function openConnect({ db, vault, gateway, outbound, demo, changed }) {
  const pending = new Map(); // one-time state -> a sign-in that has started but not finished
  const start = p => { for (const [k, v] of pending) if (v.until < Date.now()) pending.delete(k); const id = randomBytes(24).toString('base64url'); pending.set(id, { ...p, until: Date.now() + TTL }); return id; };
  const take = id => { const p = pending.get(id); if (!p || p.until < Date.now()) throw new ConnectError('This sign-in expired. Start again.'); return p; };

  function read(app, input = {}) {
    const cred = {}, extra = {};
    for (const f of app.fields) {
      const v = String(input[f.id] ?? '').trim();
      if (!v) throw new ConnectError(`${f.label} is required.`);
      if (v.length > 5000 || /[^\x21-\x7e]/.test(v) || (f.pattern && !new RegExp(f.pattern).test(v)) || (f.options && !Object.hasOwn(f.options, v))) throw new ConnectError(`${f.label} does not look right. Copy it again.`);
      (f.secret ? cred : extra)[f.id] = v;
    }
    return { cred, extra };
  }

  async function save(service, cred, extra, replace) {
    const app = CATALOG[service];
    if (demo) extra = { ...extra, account: 'Demo' };
    else if (app.test) extra = { ...extra, account: await gateway.testApp(app, cred, extra) };
    const id = replace ?? newId();
    const row = { secret: vault.encrypt(id, JSON.stringify(cred)), extra: JSON.stringify(extra), hint: '' };
    if (replace) db.update('keys', id, row);
    else {
      let name = app.name; for (let n = 2; db.get('SELECT 1 FROM keys WHERE name=? COLLATE NOCASE', name); n++) name = `${app.name} ${n}`;
      db.insert('keys', { id, kind: 'service', service, name, host: app.host ?? '', header: '', prefix: '', created: Date.now(), ...row });
    }
    changed();
    return { id };
  }

  async function post(url, body, headers) {
    let res;
    try { res = await outbound(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(20_000) }); } catch { throw new ConnectError(`Could not reach ${new URL(url).host}. Try again.`); }
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok && !data.error && !data.error_code, data };
  }
  const plaid = async (extra, cred, path, body) => {
    const r = await post(`https://${extra.env}.plaid.com${path}`, JSON.stringify(body), { 'content-type': 'application/json', 'PLAID-CLIENT-ID': extra.clientId, 'PLAID-SECRET': cred.clientSecret });
    if (!r.ok) throw new ConnectError(`Plaid said: ${r.data.error_message ?? 'something went wrong'}`);
    return r.data;
  };

  return {
    /** Returns { id } when done, { redirect } for a sign-in page, or { open, pending } for the bank sign-in. */
    async begin(service, { fields, replace }, origin) {
      const app = Object.hasOwn(CATALOG, service) && CATALOG[service];
      if (!app) throw new ConnectError('That app is not in the list.');
      if (replace && !db.get('SELECT 1 FROM keys WHERE id=? AND service=?', String(replace), service)) throw new ConnectError('That connection no longer exists.');
      if (demo) return save(service, Object.fromEntries(app.fields.map(f => [f.id, 'demo'])), Object.fromEntries(app.fields.map(f => [f.id, f.value ?? 'demo'])), replace);
      const { cred, extra } = read(app, fields);
      if (!app.oauth && !app.plaid) return save(service, cred, extra, replace);
      if (app.oauth) {
        if (!origin) throw new ConnectError('Open Dispatch in a browser to connect this app.');
        const o = app.oauth, redirect = `${origin}/oauth/callback`, verifier = randomBytes(32).toString('base64url');
        const state = start({ service, cred, extra, replace, redirect, verifier });
        const u = new URL(o.authorize);
        const q = { [o.idParam ?? 'client_id']: extra.clientId, response_type: 'code', redirect_uri: redirect, scope: o.scope, state, ...o.extra, ...(o.pkce !== false && { code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }) };
        for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
        return { redirect: u.href };
      }
      const link = await plaid(extra, cred, '/link/token/create', { client_name: 'Dispatch', language: 'en', country_codes: [extra.country], user: { client_user_id: 'owner' }, products: ['transactions'], optional_products: ['liabilities'], hosted_link: {} });
      return { open: link.hosted_link_url, pending: start({ service, cred, extra, replace, link: link.link_token }) };
    },
    async finishBank(id) {
      const p = take(String(id));
      const r = await plaid(p.extra, p.cred, '/link/token/get', { link_token: p.link });
      const token = r.link_sessions?.flatMap(s => s.results?.item_add_results ?? []).at(-1)?.public_token;
      if (!token) throw new ConnectError('Plaid has not finished yet. Complete the bank sign-in, then press this again.');
      const { access_token } = await plaid(p.extra, p.cred, '/item/public_token/exchange', { public_token: token });
      pending.delete(id);
      return save(p.service, { ...p.cred, token: access_token }, p.extra, p.replace);
    },
    async callback(q) {
      const state = q.get('state') ?? '', p = take(state), app = CATALOG[p.service];
      pending.delete(state); // single use, even if the rest fails
      if (!q.get('code')) throw new ConnectError(`${app.name} was not connected${q.get('error') === 'access_denied' ? ' because access was declined' : ''}.`);
      const o = app.oauth;
      const r = await post(o.token, new URLSearchParams({ [o.idParam ?? 'client_id']: p.extra.clientId, client_secret: p.cred.clientSecret, grant_type: 'authorization_code', code: q.get('code'), redirect_uri: p.redirect, ...(o.pkce !== false && { code_verifier: p.verifier }) }).toString(), { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' });
      if (!r.ok || !r.data.access_token) throw new ConnectError(`${app.name} did not accept the sign-in. Check the ${app.fields[0].label.toLowerCase()} and secret.`);
      if (!r.data.refresh_token) throw new ConnectError(`${app.name} did not allow lasting access. Remove Dispatch from your ${app.name} account, then connect again.`);
      return save(p.service, { ...p.cred, token: r.data.access_token, refresh: r.data.refresh_token, exp: Date.now() + (r.data.expires_in ?? 3600) * 1000 }, p.extra, p.replace);
    },
  };
}
