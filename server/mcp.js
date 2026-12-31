// Connectors: apps that publish their own tools over the Model Context Protocol and handle their own sign-in.
// Speaks the current stateless protocol, and the older one with a handshake for servers that have not moved yet.
const MODERN = '2026-07-28', LEGACY = '2025-11-25', CLIENT = { name: 'Dispatch', version: '1.0.0' };
const MODERN_ERRORS = [-32022, -32021, -32020, -32602, -32601];
export class SignInNeeded extends Error {}

async function reply(res, id) {
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return JSON.parse(await res.text());
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buf = (buf + (value ?? '')).replaceAll('\r\n', '\n');
      if (buf.length > 8_000_000) throw new Error('The reply was too large');
      const parts = buf.split('\n\n'); buf = done ? '' : parts.pop();
      for (const p of parts) { const data = p.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n'); if (data) { const m = JSON.parse(data); if (m.id === id && !m.method) return m; } }
      if (done) throw new Error('The connection closed before a reply');
    }
  } finally { reader.cancel().catch(() => {}); }
}

export function openMcp({ outbound }) {
  const servers = new Map(); // key id -> { modern, session, version, tools, at }
  let n = 0;

  async function post(url, token, body, headers, signal) {
    const res = await outbound(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)].filter(Boolean)), body: JSON.stringify(body), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token && { authorization: `Bearer ${token}` }), ...headers } });
    if (res.status === 401) throw new SignInNeeded('Sign-in needed');
    return res;
  }
  async function modern(url, token, method, params, signal) {
    const id = ++n, name = params.name ? { 'mcp-name': params.name } : {};
    const res = await post(url, token, { jsonrpc: '2.0', id, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientInfo': CLIENT, 'io.modelcontextprotocol/clientCapabilities': {} } } }, { 'mcp-protocol-version': MODERN, 'mcp-method': method, ...name }, signal);
    return { res, id };
  }
  const old = s => ({ 'mcp-protocol-version': s.version, ...(s.session && { 'mcp-session-id': s.session }) });
  async function handshake(url, token, signal) {
    const id = ++n, res = await post(url, token, { jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: CLIENT } }, {}, signal);
    if (!res.ok) throw new Error(`The connector answered ${res.status}`);
    const m = await reply(res, id); if (m.error) throw new Error(m.error.message);
    const s = { modern: false, session: res.headers.get('mcp-session-id'), version: m.result.protocolVersion };
    await (await post(url, token, { jsonrpc: '2.0', method: 'notifications/initialized' }, old(s), signal)).body?.cancel();
    return s;
  }
  async function call(key, url, token, method, params = {}, signal) {
    let s = servers.get(key);
    if (!s || s.modern) {
      const { res, id } = await modern(url, token, method, params, signal);
      const m = await reply(res, id).catch(() => null);
      if (m?.result && res.ok || MODERN_ERRORS.includes(m?.error?.code) && (s || m.error.code !== -32601)) { if (!s) servers.set(key, { modern: true }); return finish(m); }
      if (s) throw new Error(m?.error?.message ?? `The connector answered ${res.status}`);
      servers.set(key, s = await handshake(url, token, signal));
    }
    for (let again = true; ; again = false) {
      const id = ++n, res = await post(url, token, { jsonrpc: '2.0', id, method, params }, old(s), signal);
      if (res.status === 404 && again) { servers.set(key, s = await handshake(url, token, signal)); continue; } // the session expired
      if (!res.ok) throw new Error(`The connector answered ${res.status}`);
      return finish(await reply(res, id));
    }
  }
  function finish(m) { if (m.error) throw new Error(m.error.message); if (m.result.resultType === 'input_required') throw new Error('This tool asked for extra input that agents cannot give'); return m.result; }

  return {
    forget: key => servers.delete(key),
    async tools(key, url, token, signal) {
      const s = servers.get(key);
      if (s?.tools && s.at > Date.now() - 3_600_000) return s.tools;
      const tools = []; let cursor;
      do { const r = await call(key, url, token, 'tools/list', cursor ? { cursor } : {}, signal); tools.push(...(r.tools ?? [])); cursor = r.nextCursor; } while (cursor && tools.length < 500);
      Object.assign(servers.get(key), { tools, at: Date.now() });
      return tools;
    },
    async use(key, url, token, name, args, signal) {
      const r = await call(key, url, token, 'tools/call', { name, arguments: args }, signal);
      const text = (r.content ?? []).map(c => c.text ?? c.resource?.text ?? (c.uri ? `${c.name ?? 'Link'}: ${c.uri}` : `[${c.type}]`)).join('\n') || JSON.stringify(r.structuredContent ?? 'Done');
      return { ok: !r.isError, text };
    },
  };
}

/** Finds a connector's sign-in service and registers Dispatch with it. Returns null if no sign-in is needed. */
export async function discover(url, redirect, outbound) {
  const get = async u => { try { const r = await outbound(u, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) }); return r.ok ? await r.json() : null; } catch { return null; } };
  const u = new URL(url), path = u.pathname.replace(/\/$/, '');
  const first = await outbound(url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LEGACY, capabilities: {}, clientInfo: CLIENT } }) });
  await first.body?.cancel();
  if (first.status !== 401) { if (first.ok || first.status === 400) return null; throw new Error(`That address answered ${first.status}. Check it and try again.`); }
  const auth = first.headers.get('www-authenticate') ?? '', part = k => new RegExp(`${k}="([^"]+)"`).exec(auth)?.[1];
  const res = (part('resource_metadata') && await get(part('resource_metadata'))) || await get(`${u.origin}/.well-known/oauth-protected-resource${path}`) || await get(`${u.origin}/.well-known/oauth-protected-resource`) || {};
  const issuer = res.authorization_servers?.[0] ?? u.origin, i = new URL(issuer), ip = i.pathname.replace(/\/$/, '');
  let as = null;
  for (const c of [`${i.origin}/.well-known/oauth-authorization-server${ip}`, `${i.origin}/.well-known/openid-configuration${ip}`, `${i.origin}${ip}/.well-known/openid-configuration`]) if ((as = await get(c))?.token_endpoint) break;
  const secure = v => typeof v === 'string' && v.startsWith('https://');
  if (!as || as.issuer?.replace(/\/$/, '') !== issuer.replace(/\/$/, '') || !secure(as.authorization_endpoint) || !secure(as.token_endpoint)) throw new Error('This connector’s sign-in could not be found.');
  if (!secure(as.registration_endpoint)) throw new Error('This connector does not let new apps sign in by themselves. Use a key instead.');
  const wanted = part('scope')?.split(' ') ?? res.scopes_supported ?? [];
  if (as.scopes_supported?.includes('offline_access') && !wanted.includes('offline_access')) wanted.push('offline_access');
  const scope = wanted.join(' ');
  const reg = await outbound(as.registration_endpoint, { method: 'POST', signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ client_name: 'Dispatch', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(scope && { scope }) }) });
  const client = await reg.json().catch(() => ({}));
  if (!client.client_id) throw new Error(`The connector would not register Dispatch${client.error_description ? `: ${String(client.error_description).slice(0, 200)}` : '.'}`);
  return { clientId: client.client_id, clientSecret: client.client_secret, oauth: { authorize: as.authorization_endpoint, token: as.token_endpoint, issuer: as.issuer, scope, resource: res.resource ?? url } };
}
