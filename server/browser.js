// The agents' web browser. Reading and moving around is free. Anything that would send data to a site is held
// at the network until a person allows it, so nothing is bought, posted or submitted by surprise.
// All of its traffic leaves through a small proxy that refuses private addresses, so a page cannot reach your network.
import { createServer, request } from 'node:http';
import { connect } from 'node:net';
import { lookup } from 'node:dns/promises';
import { BlockList, isIPv6 } from 'node:net';
import { randomBytes } from 'node:crypto';

const PRIVATE = new BlockList();
for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.addSubnet(a, n);
for (const [a, n] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(a, n, 'ipv6');
export const isPrivate = ip => PRIVATE.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4');

const MAX_PAGE = 24_000, IDLE = 45 * 60_000;
const siteOf = h => h.split('.').slice(-2).join('.');

function startProxy({ allowPrivate, host }) {
  const token = randomBytes(18).toString('base64url'), auth = `Basic ${Buffer.from(`agent:${token}`).toString('base64')}`;
  const safe = async name => { const list = await lookup(name.replace(/^\[|\]$/g, ''), { all: true }); const a = list.find(a => allowPrivate || !isPrivate(a.address)); if (!a) throw new Error('private'); return a.address; };
  const server = createServer(async (q, s) => {
    if (q.headers['proxy-authorization'] !== auth) { s.writeHead(407, { 'proxy-authenticate': 'Basic realm="agents"' }); return s.end(); }
    try {
      const u = new URL(q.url), ip = await safe(u.hostname), { 'proxy-authorization': _, 'proxy-connection': __, ...headers } = q.headers;
      const r = request({ host: ip, port: u.port || 80, method: q.method, path: u.pathname + u.search, headers }, a => { s.writeHead(a.statusCode, a.headers); a.pipe(s); });
      r.on('error', () => s.destroy()); q.pipe(r);
    } catch { s.writeHead(403); s.end('Blocked'); }
  });
  server.on('connect', async (q, c) => {
    c.on('error', () => {});
    if (q.headers['proxy-authorization'] !== auth) return c.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="agents"\r\n\r\n');
    try {
      const u = new URL(`http://${q.url}`), ip = await safe(u.hostname);
      const o = connect(Number(q.url.split(':').at(-1)) || 443, ip, () => { c.write('HTTP/1.1 200 OK\r\n\r\n'); o.pipe(c); c.pipe(o); });
      o.on('error', () => c.destroy()); c.on('close', () => o.destroy());
    } catch { c.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }
  });
  return new Promise((ok, no) => { server.once('error', no); server.listen(0, host, () => ok({ port: server.address().port, token, close: () => { server.close(); server.closeAllConnections(); } })); });
}

/** url: a Playwright server in its own container (recommended). path: a Chromium on this machine. */
export function openBrowser({ url, path, allowPrivate = false }) {
  if (url && !/^wss?:/.test(url)) url = `ws://${url}`;
  const sessions = new Map(); // task id -> session
  let starting;

  async function start() {
    const { chromium } = await import('playwright-core');
    if (url) {
      const u = new URL(url), here = await new Promise((ok, no) => { const c = connect(Number(u.port) || 80, u.hostname, () => { ok(c.localAddress); c.destroy(); }); c.on('error', no); });
      const proxy = await startProxy({ allowPrivate, host: '::' }).catch(() => startProxy({ allowPrivate, host: '0.0.0.0' }));
      const ip = here.replace(/^::ffff:/, '');
      return { b: await chromium.connect(url, { timeout: 30_000 }), proxy, server: `http://${isIPv6(ip) ? `[${ip}]` : ip}:${proxy.port}` };
    }
    const proxy = await startProxy({ allowPrivate, host: '127.0.0.1' });
    return { b: await chromium.launch({ executablePath: path }), proxy, server: `http://127.0.0.1:${proxy.port}` };
  }
  async function engine() {
    starting ??= start().then(e => { e.b.on('disconnected', () => { starting = null; e.proxy.close(); }); return e; });
    try { return await starting; } catch (e) { starting = null; throw new Error(`The browser is not available: ${e.message.split('\n')[0]}`); }
  }

  async function session(id) {
    if (sessions.has(id)) return sessions.get(id);
    if (sessions.size >= 6) throw new Error('The browser is busy with other agents. Use web search and reading instead, or try again later.');
    const { b, proxy, server } = await engine();
    const ctx = await b.newContext({ proxy: { server, username: 'agent', password: proxy.token, bypass: '<-loopback>' }, serviceWorkers: 'block', acceptDownloads: false, viewport: { width: 1280, height: 900 } });
    const s = { ctx, page: null, held: [], open: 0, touched: false, acting: false, refused: 0 };
    ctx.setDefaultTimeout(10_000); ctx.setDefaultNavigationTimeout(30_000);
    await ctx.addInitScript(() => { for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection']) try { delete globalThis[k]; } catch {} });
    await ctx.routeWebSocket(/.*/, () => {}); // left unconnected: a socket could send data unseen
    await ctx.route('**/*', route => {
      const q = route.request();
      if (['GET', 'HEAD', 'OPTIONS'].includes(q.method())) return route.continue().catch(() => {});
      if (Date.now() < s.open || !s.touched) return route.continue().catch(() => {}); // just approved, or a page loading by itself
      const same = siteOf(new URL(q.url()).hostname) === siteOf(new URL(s.page.url()).hostname || '');
      if (s.acting && q.resourceType() !== 'ping' && (q.isNavigationRequest() || same)) return void s.held.push(route);
      s.refused++; return route.abort().catch(() => {});
    });
    const watch = p => { s.page = p; p.on('response', r => { if (r.request().isNavigationRequest() && r.frame() === p.mainFrame()) { s.touched = false; s.moved = true; } }); }; // a new document has seen nothing the agent typed
    ctx.on('page', watch);
    watch(s.page ?? await ctx.newPage());
    sessions.set(id, s);
    return s;
  }
  const keep = (id, s) => { clearTimeout(s.idle); s.idle = setTimeout(() => api.close(id), IDLE); s.idle.unref(); };

  async function settle(s) {
    await s.page.waitForTimeout(600);
    if (!s.held.length) { await s.page.waitForLoadState('domcontentloaded', { timeout: 15_000 }).catch(() => {}); await s.page.waitForLoadState('networkidle', { timeout: 3000 }).catch(() => {}); }
  }
  async function view(s, from = 0) {
    const text = await s.page.ariaSnapshot({ mode: 'ai' }).catch(() => ''), more = text.length > from + MAX_PAGE;
    return `Page: ${await s.page.title().catch(() => '')}\nAddress: ${s.page.url()}\n\n${text.slice(from, from + MAX_PAGE)}${more ? `\n[More below. Use action "read" with from=${from + MAX_PAGE}.]` : ''}`;
  }
  const brief = e => e.message.split('\n')[0].replace(/^\w+\.\w+: /, '');

  const api = {
    available: !!(url || path),
    /** Returns { text } or, when the action would send something, { ask } and leaves it held. */
    async act(id, { action, url: to, ref, text = '', enter = false, from = 0 }) {
      if (!sessions.has(id) && action !== 'open') throw new Error('No page is open. Start with action "open".');
      const s = await session(id); keep(id, s);
      const el = async () => { if (!/^[a-z0-9]{1,16}$/i.test(ref ?? '')) throw new Error('Give the ref of an element from the page, such as e12'); const l = s.page.locator(`aria-ref=${ref}`); if (!await l.count()) throw new Error(`Nothing on the page has ref ${ref}. Read the page again.`); return l; };
      let what = '';
      try {
        if (action === 'open') {
          const u = URL.parse(to ?? ''); if (!u || !/^https?:$/.test(u.protocol)) throw new Error('url must be a full http or https address');
          s.touched = false; await s.page.goto(u.href, { waitUntil: 'domcontentloaded' }); await settle(s);
        } else if (action === 'back') { s.touched = false; await s.page.goBack({ waitUntil: 'domcontentloaded' }); }
        else if (action === 'click' || action === 'type' || action === 'choose') {
          const l = await el();
          if (action === 'type') {
            const secret = await l.evaluate(e => e.type === 'password' || /cc-|one-time-code/.test(e.autocomplete ?? ''));
            if (secret) throw new Error('Passwords, card numbers and codes cannot be typed by an agent. Leave this step to the person.');
          }
          const name = (await l.evaluate(e => (e.innerText || e.getAttribute('aria-label') || e.value || e.name || e.tagName).trim())).slice(0, 80);
          what = action === 'click' ? `Click “${name}”` : `Submit “${text.slice(0, 80)}”`;
          s.touched = true; s.moved = false; s.acting = action === 'click' || enter;
          if (action === 'click') await l.click({ noWaitAfter: true }); else if (action === 'choose') await l.selectOption({ label: text }); else { await l.fill(text); if (enter) await l.press('Enter', { noWaitAfter: true }); }
          await settle(s);
        } else if (action !== 'read') throw new Error('action must be open, read, click, type, choose or back');
      } catch (e) { for (const r of s.held.splice(0)) r.abort().catch(() => {}); throw new Error(brief(e)); } finally { s.acting = false; }
      // The click simply moved to another page, so what is held is only visitor tracking.
      if (s.moved && !s.held.some(r => r.request().isNavigationRequest())) for (const r of s.held.splice(0)) r.abort().catch(() => {});
      if (s.held.length) {
        const q = s.held[0].request();
        return { ask: { service: new URL(s.page.url()).hostname, method: what, url: `on ${s.page.url()}`, body: (q.postData() ?? '').slice(0, 2000) } };
      }
      return { text: await view(s, Math.max(0, Number(from) || 0)) };
    },
    /** Lets go of what was held, or cancels it. */
    async release(id, yes) {
      const s = sessions.get(id);
      if (!s?.held.length) return null; // the browser closed while waiting, so nothing was sent
      const held = s.held.splice(0); keep(id, s);
      if (!yes) { for (const r of held) await r.abort().catch(() => {}); return ''; }
      s.open = Date.now() + 10_000; // one approved action is often several requests
      for (const r of held) await r.continue().catch(() => {});
      await s.page.waitForTimeout(500); await settle(s); s.open = 0;
      return view(s);
    },
    close(id) { const s = sessions.get(id); if (!s) return; sessions.delete(id); clearTimeout(s.idle); s.ctx.close().catch(() => {}); },
    async stop() { for (const id of [...sessions.keys()]) api.close(id); const e = await starting?.catch(() => null); if (e) { await e.b.close().catch(() => {}); e.proxy.close(); } },
  };
  return api;
}
