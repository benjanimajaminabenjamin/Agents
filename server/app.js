import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { openDb, newId } from './db.js';
import { openVault } from './vault.js';
import { openGateway } from './gateway.js';
import { openEngine } from './engine.js';
import { MODES } from './modes.js';
import { publicCatalog } from './catalog.js';
import { openConnect, ConnectError } from './connect.js';
import { openMcp } from './mcp.js';
import { openBrowser } from './browser.js';
import { openPush } from './push.js';
import { openRoutines } from './routines.js';
import { HOURS, validZone } from './clock.js';

const FILES = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/app.css': ['app.css', 'text/css; charset=utf-8'], '/inter.woff2': ['inter.woff2', 'font/woff2'], '/icon.svg': ['icon.svg', 'image/svg+xml'], '/icon-180.png': ['icon-180.png', 'image/png'], '/icon-512.png': ['icon-512.png', 'image/png'], '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'], '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'] };
const HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache',
};
class Bad extends Error { constructor(status, message) { super(message); this.status = status; } }
const str = (v, name, max, min = 1) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length < min) throw new Bad(400, `${name} is required.`);
  if (s.length > max) throw new Bad(400, `${name} is too long (${max.toLocaleString('en')} characters at most).`);
  return s;
};
const num = (v, name, min, max) => { if (typeof v !== 'number' || !(v >= min && v <= max)) throw new Bad(400, `${name} must be between ${min} and ${max}.`); return v; };
const modeOf = v => { if (!Object.hasOwn(MODES, v)) throw new Bad(400, 'Choose a mode.'); return v; };

export function createApp({ dir, env = process.env, log = console.log, outbound = fetch }) {
  const vault = openVault({ dir, secret: env.APP_SECRET, password: env.APP_PASSWORD, log });
  const db = openDb(dir);
  const listeners = new Set();
  let queued = false;
  const changed = () => { // many changes a second become one nudge
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; for (const r of listeners) r.write('data: 1\n\n'); }, 150).unref();
  };
  const event = (run, task, type, text, cost = 0) => { db.insert('events', { run, task, ts: Date.now(), type, text, cost }); changed(); };
  const zone = () => db.setting('tz') ?? (validZone(env.TZ) ? env.TZ : 'UTC');
  const mcp = openMcp({ outbound });
  const gateway = openGateway({ db, vault, env, event, outbound, mcp, zone });
  const browser = openBrowser({ url: env.BROWSER_URL, path: env.BROWSER_PATH, allowPrivate: env.BROWSER_ALLOW_PRIVATE === '1' });
  const push = openPush({ db, vault, outbound, log });
  const connect = openConnect({ db, vault, gateway, mcp, outbound, demo: env.DEMO === '1', changed });
  const engine = openEngine({ db, gateway, browser, push, event, changed, log, zone });
  const routines = openRoutines({ db, engine, gateway, event, changed, log, zone });
  if (!db.setting('seeded')) {
    db.insert('agents', { id: newId(), name: 'General', instructions: '', mode: 'balanced', budget: null, web: 1, computer: 1, browser: 1, keys: '[]', created: Date.now() });
    db.setSetting('seeded', true);
  }

  const agentOut = a => ({ ...a, web: !!a.web, computer: !!a.computer, browser: !!a.browser, keys: JSON.parse(a.keys) });
  const agentIn = b => {
    const keys = Array.isArray(b.keys) ? b.keys.filter(k => db.get(`SELECT 1 FROM keys WHERE id=? AND kind='service'`, String(k))) : [];
    return { name: str(b.name, 'Name', 60), instructions: str(b.instructions ?? '', 'Instructions', 20_000, 0), mode: modeOf(b.mode), budget: b.budget == null ? null : num(b.budget, 'Budget', 0.05, 1000), web: b.web ? 1 : 0, computer: b.computer ? 1 : 0, browser: b.browser ? 1 : 0, keys: JSON.stringify(keys) };
  };
  const routineIn = b => {
    const kind = ['goal', 'brief', 'check'].includes(b.kind) ? b.kind : 'goal', w = b.at ?? {};
    if (!['hours', 'day', 'weekdays', 'week', 'month'].includes(w.every)) throw new Bad(400, 'Choose how often.');
    let at;
    if (w.every === 'hours') { if (!HOURS.includes(w.n)) throw new Bad(400, 'Choose how many hours apart.'); at = { every: 'hours', n: w.n, ...(kind === 'check' && { day: true }) }; }
    else {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(w.at)) throw new Bad(400, 'Choose a time.');
      at = { every: w.every, at: w.at, ...(w.every === 'week' && { on: num(w.on, 'Day', 0, 6) }), ...(w.every === 'month' && { on: num(w.on, 'Day', 1, 31) }) };
    }
    const names = { brief: 'Morning brief', check: 'Check-ins' };
    return { kind, name: names[kind] ?? str(b.name, 'Name', 60), agent: need('agents', String(b.agent)).id, goal: kind === 'goal' ? str(b.goal, 'A goal', 50_000) : '', mode: modeOf(b.mode), at, enabled: b.enabled === false ? 0 : 1 };
  };
  const skillIn = b => ({ name: str(b.name, 'Name', 60), about: str(b.about, 'When to use it', 300), text: str(b.text, 'Steps', 50_000) });
  const need = (table, id) => db.get(`SELECT * FROM ${table} WHERE id=?`, id) ?? (() => { throw new Bad(404, 'That no longer exists.'); })();
  const uniqueName = (table, name, id = '') => { if (db.get(`SELECT 1 FROM ${table} WHERE name=? COLLATE NOCASE AND id<>?`, name, id)) throw new Bad(400, `There is already one called “${name}”.`); };
  const cleanSecret = v => { const s = str(v, 'Key', 5000); if (/[^\x21-\x7e]/.test(s)) throw new Bad(400, 'That key contains spaces or unusual characters. Copy it again.'); return s; };
  const seal = (id, secret) => ({ secret: vault.encrypt(id, secret), hint: secret.length > 12 ? secret.slice(-4) : '' });

  const RUN = `SELECT r.id,r.goal,r.mode,r.status,r.cost,r.budget,r.created,r.finished,json_extract(r.agent,'$.name') agent,json_extract(r.agent,'$.id') agentId,
    (SELECT count(*) FROM tasks t WHERE t.run=r.id AND t.kind<>'plan') steps,(SELECT count(*) FROM tasks t WHERE t.run=r.id AND t.kind<>'plan' AND t.status='done') done,r.kind FROM runs r`;

  const routes = {
    'GET state': () => ({
      demo: env.DEMO === '1', hasKey: !!gateway.modelSecret(), keyFromEnv: !db.get(`SELECT 1 FROM keys WHERE kind='model'`) && !!env.ANTHROPIC_API_KEY,
      modes: Object.fromEntries(Object.entries(MODES).map(([k, m]) => [k, { label: m.label, budget: m.budget }])),
      today: gateway.today(), dailyCap: db.setting('dailyCap', 20), maxAgents: db.setting('maxAgents', 10), paused: db.setting('paused', false), ...engine.stats(),
      runs: db.all(`${RUN} ORDER BY r.created DESC LIMIT 100`),
      asks: db.all(`SELECT a.id,a.run,a.kind,a.payload,a.created,r.goal,t.title FROM asks a JOIN runs r ON r.id=a.run JOIN tasks t ON t.id=a.task WHERE a.status='open' ORDER BY a.created`).map(a => ({ ...a, payload: JSON.parse(a.payload) })),
      agents: db.all('SELECT * FROM agents ORDER BY created').map(agentOut),
      keys: db.all('SELECT id,kind,service,name,host,hint,extra,created,used FROM keys ORDER BY kind,created').map(({ extra, ...k }) => { const x = JSON.parse(extra); return { ...k, account: x.account ?? '', broken: !!x.broken }; }),
      catalog: publicCatalog, tz: db.setting('tz'), learn: db.setting('learn', true), hasBrowser: browser.available,
      routines: db.all('SELECT * FROM routines ORDER BY created').map(r => ({ ...r, at: JSON.parse(r.at), enabled: !!r.enabled })),
      ideas: db.all(`SELECT id,title,why,goal,created FROM ideas WHERE status='open' ORDER BY created DESC`),
      memories: db.all('SELECT id,text FROM memories ORDER BY created DESC'), skills: db.all('SELECT id,name,about,text FROM skills ORDER BY name'),
    }),
    'GET notes/:id': id => { const k = `/#apps-${id}`, text = notes.get(k) ?? ''; notes.delete(k); return { text }; },
    'GET runs/:id': id => {
      const run = db.get(`${RUN} WHERE r.id=?`, id) ?? need('runs', id);
      return {
        ...run, ...db.get('SELECT result,error FROM runs WHERE id=?', id),
        tasks: db.all('SELECT id,seq,kind,title,status,model,attempt,output FROM tasks WHERE run=? ORDER BY seq', id),
        files: db.all('SELECT id,name,length(data) size FROM files WHERE run=? ORDER BY created', id),
        events: db.all('SELECT id,task,ts,type,text,cost FROM events WHERE run=? ORDER BY id DESC LIMIT 300', id),
      };
    },
    'POST runs': (_, b) => {
      if (!gateway.modelSecret()) throw new Bad(400, 'Connect an Anthropic key first.');
      const agent = agentOut(need('agents', String(b.agent))), mode = modeOf(b.mode ?? agent.mode);
      return { id: engine.start({ agent, goal: str(b.goal, 'A goal', 50_000), mode, budget: mode === agent.mode ? agent.budget : null }) };
    },
    'POST runs/:id/stop': id => { engine.stop(id); },
    'DELETE runs/:id': id => { engine.stop(need('runs', id).id); db.run('UPDATE events SET run=NULL,task=NULL WHERE run=?', id); db.run('DELETE FROM runs WHERE id=?', id); changed(); },
    'POST asks/:id': (id, b) => { if (!engine.answer(id, { yes: b.yes === true, note: str(b.note ?? '', 'Note', 5000, 0) })) throw new Bad(409, 'That was already answered.'); },
    'POST agents': (_, b) => { const a = agentIn(b), id = newId(); uniqueName('agents', a.name); db.insert('agents', { id, ...a, created: Date.now() }); changed(); return { id }; },
    'PUT agents/:id': (id, b) => { need('agents', id); const a = agentIn(b); uniqueName('agents', a.name, id); db.update('agents', id, a); changed(); },
    'DELETE agents/:id': id => { need('agents', id); if (db.get('SELECT count(*) n FROM agents').n === 1) throw new Bad(400, 'Keep at least one agent.');
      const used = db.get('SELECT name FROM routines WHERE agent=?', id); if (used) throw new Bad(400, `“${used.name}” uses this agent. Change that routine first.`);
      db.run('DELETE FROM agents WHERE id=?', id); changed(); },
    'POST connect/:id': (id, b, req) => connect.begin(id, b, req.headers.origin),
    'POST connect/:id/finish': (_, b) => connect.finishBank(b.pending),
    'POST keys/model': async (_, b) => {
      const secret = cleanSecret(b.secret);
      try { await gateway.testModelKey(secret); } catch (e) { throw new Bad(400, e.status === 401 || e.status === 403 ? 'Anthropic did not accept that key.' : 'Could not reach Anthropic to check the key. Try again.'); }
      db.tx(() => {
        db.run(`DELETE FROM keys WHERE kind='model'`);
        const id = newId();
        db.insert('keys', { id, kind: 'model', name: 'Anthropic', host: 'api.anthropic.com', header: 'x-api-key', prefix: '', ...seal(id, secret), created: Date.now() });
      });
      changed();
    },
    'POST keys': (_, b) => {
      const id = newId(), name = str(b.name, 'Name', 40), secret = cleanSecret(b.secret);
      const host = str(b.host, 'Address', 253).toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(host)) throw new Bad(400, 'Enter an address such as api.github.com.');
      const header = str(b.header || 'Authorization', 'Header', 60), prefix = typeof b.prefix === 'string' ? b.prefix.slice(0, 30) : 'Bearer ';
      if (!/^[A-Za-z0-9-]+$/.test(header) || /[^\x20-\x7e]/.test(prefix)) throw new Bad(400, 'That header is not valid.');
      uniqueName('keys', name);
      db.insert('keys', { id, kind: 'service', name, host, header, prefix, ...seal(id, secret), created: Date.now() });
      changed(); return { id };
    },
    'PUT keys/:id': (id, b) => { if (need('keys', id).service) throw new Bad(400, 'Reconnect this app instead.'); db.update('keys', id, seal(id, cleanSecret(b.secret))); changed(); },
    'DELETE keys/:id': id => {
      need('keys', id);
      db.tx(() => {
        db.run('DELETE FROM keys WHERE id=?', id);
        for (const a of db.all('SELECT * FROM agents').map(agentOut)) if (a.keys.includes(id)) db.update('agents', a.id, { keys: JSON.stringify(a.keys.filter(k => k !== id)) });
      });
      changed();
    },
    'POST routines': (_, b) => { const r = routineIn(b); if (r.kind !== 'goal' && db.get('SELECT 1 FROM routines WHERE kind=?', r.kind)) throw new Bad(400, 'That is already set up.'); return routines.save(null, r); },
    'PUT routines/:id': (id, b) => routines.save(need('routines', id).id, routineIn({ ...b, kind: need('routines', id).kind })),
    'DELETE routines/:id': id => { need('routines', id); db.run('DELETE FROM routines WHERE id=?', id); changed(); },
    'POST routines/:id/run': id => {
      if (!gateway.modelSecret()) throw new Bad(400, 'Connect an Anthropic key first.');
      const run = routines.now(need('routines', id)); if (!run) throw new Bad(409, 'It is already running.');
      return { id: run };
    },
    'POST ideas/:id': (id, b) => {
      const i = need('ideas', id); if (i.status !== 'open') throw new Bad(409, 'That was already answered.');
      let run;
      if (b.start) {
        const a = agentOut(db.get('SELECT * FROM agents WHERE id=?', i.agent) ?? db.get('SELECT * FROM agents ORDER BY created LIMIT 1'));
        run = engine.start({ agent: a, goal: i.goal, mode: a.mode, budget: a.budget, routine: 'idea' });
      }
      db.update('ideas', id, { status: b.start ? 'started' : 'dismissed' }); changed(); return { id: run };
    },
    'POST memories': (_, b) => { if (db.get('SELECT count(*) n FROM memories').n >= 100) throw new Bad(400, 'Memory is full. Remove something first.'); db.insert('memories', { id: newId(), text: str(b.text, 'Something to remember', 300), created: Date.now() }); changed(); },
    'DELETE memories/:id': id => { need('memories', id); db.run('DELETE FROM memories WHERE id=?', id); changed(); },
    'POST skills': (_, b) => { const s = skillIn(b); uniqueName('skills', s.name); db.insert('skills', { id: newId(), ...s, created: Date.now() }); changed(); },
    'PUT skills/:id': (id, b) => { need('skills', id); const s = skillIn(b); uniqueName('skills', s.name, id); db.update('skills', id, s); changed(); },
    'DELETE skills/:id': id => { need('skills', id); db.run('DELETE FROM skills WHERE id=?', id); changed(); },
    'GET push': () => ({ key: push.publicKey() }),
    'POST push': async (_, b) => { if (!push.add(b)) throw new Bad(400, 'This device could not be added.'); await push.send('Notifications are on', 'You will hear when something is ready or needs you.', 'runs'); },
    'POST push/remove': (_, b) => { push.remove(b.endpoint); },
    'PUT limits': (_, b) => {
      if (b.tz !== undefined && b.tz !== db.setting('tz')) { if (!validZone(b.tz)) throw new Bad(400, 'That time zone is not known.'); db.setSetting('tz', b.tz); routines.reschedule(); }
      if (b.learn !== undefined) db.setSetting('learn', b.learn === true);
      if (b.dailyCap !== undefined) db.setSetting('dailyCap', num(b.dailyCap, 'Daily limit', 0, 100_000));
      if (b.maxAgents !== undefined) db.setSetting('maxAgents', Math.round(num(b.maxAgents, 'Agents at once', 1, 100)));
      if (b.paused !== undefined) db.setSetting('paused', b.paused === true);
      gateway.starvedUntil = 0;
      db.run(`UPDATE tasks SET at=0 WHERE status='queued' AND retries=0`);
      engine.tick(); routines.tick(); changed();
    },
  };

  const notes = new Map(); // page address -> why a sign-in failed, shown once
  const fails = new Map(); // address -> { n, until }
  const cookieOf = req => /(?:^|;\s*)dispatch=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const secure = req => (env.TRUST_PROXY === '1' && req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
  const addressOf = req => (env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']?.split(',').at(-1).trim()) || req.socket.remoteAddress;

  async function body(req) {
    if (!/^application\/json/.test(req.headers['content-type'] ?? '')) throw new Bad(415, 'Send JSON.');
    let size = 0; const parts = [];
    for await (const c of req) { if ((size += c.length) > 512_000) throw new Bad(413, 'That is too large.'); parts.push(c); }
    let v; try { v = JSON.parse(Buffer.concat(parts).toString() || '{}'); } catch { throw new Bad(400, 'Send JSON.'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Bad(400, 'Send a JSON object.');
    return v;
  }

  async function handle(req, res) {
    const path = new URL(req.url, 'http://x').pathname;
    const send = (status, data = {}, headers = {}) => { res.writeHead(status, { ...HEADERS, 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(data)); };
    if (path === '/healthz') { db.get('SELECT 1'); return send(200, { ok: true }); }
    if (path === '/oauth/callback' && req.method === 'GET') {
      // Arrives from another site, so there is no session cookie; the one-time state proves a signed-in person started it.
      let page = '/#apps';
      try { await connect.callback(new URL(req.url, 'http://x').searchParams); } catch (e) { if (!(e instanceof ConnectError)) log(e); notes.set(page = `/#apps-${newId().replace(/\W|_/g, '')}`, e instanceof ConnectError ? e.message : 'Something went wrong. Try again.'); if (notes.size > 50) notes.delete(notes.keys().next().value); }
      res.writeHead(303, { ...HEADERS, location: page }); return res.end();
    }
    if (!path.startsWith('/api/')) {
      const f = req.method === 'GET' && Object.hasOwn(FILES, path) && FILES[path];
      if (!f) return send(404, { error: 'Not found.' });
      res.writeHead(200, { ...HEADERS, 'content-type': f[1] });
      return res.end(readFileSync(new URL(`../public/${f[0]}`, import.meta.url)));
    }
    const origin = req.headers.origin;
    if (req.method !== 'GET' && origin && URL.parse(origin)?.host !== req.headers.host) throw new Bad(403, 'Blocked: request came from another site.');
    if (path === '/api/login' && req.method === 'POST') {
      const ip = addressOf(req), f = fails.get(ip);
      if (f?.until > Date.now()) throw new Bad(429, 'Too many tries. Wait a minute.');
      const { password } = await body(req);
      if (!vault.checkPassword(password ?? '')) {
        if (fails.size > 10_000) fails.clear();
        const n = (f?.n ?? 0) + 1;
        fails.set(ip, { n, until: n >= 5 ? Date.now() + 60_000 : 0 });
        throw new Bad(401, 'That password is not right.');
      }
      fails.delete(ip);
      return send(200, {}, { 'set-cookie': `dispatch=${vault.newSession()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure(req)}` });
    }
    if (!vault.checkSession(cookieOf(req))) throw new Bad(401, 'Sign in first.');
    if (path === '/api/logout' && req.method === 'POST') return send(200, {}, { 'set-cookie': 'dispatch=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
    if (path === '/api/stream') {
      res.writeHead(200, { ...HEADERS, 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' });
      res.write('data: 1\n\n');
      listeners.add(res);
      const beat = setInterval(() => res.write(': \n\n'), 25_000);
      return void res.on('close', () => { clearInterval(beat); listeners.delete(res); });
    }
    const file = req.method === 'GET' && /^\/api\/files\/([\w-]+)$/.exec(path);
    if (file) {
      const f = need('files', file[1]);
      res.writeHead(200, { ...HEADERS, 'content-type': 'application/octet-stream', 'content-length': f.data.length, 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`)}` });
      return res.end(f.data);
    }
    const [name, id, action] = path.slice(5).split('/').map(decodeURIComponent);
    const tries = [[`${name}${id ? `/${id}` : ''}`, undefined], [`${name}/:id${action ? `/${action}` : ''}`, id]];
    for (const [key, arg] of tries) {
      const route = `${req.method} ${key}`;
      if (Object.hasOwn(routes, route)) return send(200, (await routes[route](arg, ['POST', 'PUT'].includes(req.method) ? await body(req) : {}, req)) ?? {});
    }
    throw new Bad(404, 'Not found.');
  }

  const server = createServer((req, res) => handle(req, res).catch(e => {
    if (e instanceof ConnectError) e = new Bad(400, e.message);
    if (!(e instanceof Bad) && !(e instanceof URIError)) log(e);
    if (res.headersSent) return res.end();
    res.writeHead(e.status ?? 500, { ...HEADERS, 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: e instanceof Bad ? e.message : 'Something went wrong.' }));
  }));

  return {
    server, db,
    start: (port, host) => new Promise((ok, no) => { server.once('error', no); server.listen(port, host, () => { engine.boot(); routines.tick(); ok(server.address().port); }); }),
    async close() { routines.close(); await engine.close(); await browser.stop(); for (const r of listeners) r.end(); await new Promise(r => { server.close(r); server.closeAllConnections(); }); db.close(); },
  };
}
