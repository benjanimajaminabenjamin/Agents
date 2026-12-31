const $ = (s, el = document) => el.querySelector(s);
const main = $('#main'), dialog = $('#dialog');
let S = null, page = '', runData = null, stream = null, wasOpen = new Set(), draftAgent = null;

// ---- helpers ----
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const usd = n => (n > 0 && n < 0.01 ? '<$0.01' : `$${Number(n).toFixed(2)}`);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const ago = t => { const s = (Date.now() - t) / 1000; return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} hr ago` : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
const took = r => { const s = Math.round(((r.finished ?? Date.now()) - r.created) / 1000); return s < 60 ? `${s} sec` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} hr ${Math.floor((s % 3600) / 60)} min`; };
const WORDS = { queued: 'In line', working: 'Working', waiting: 'Needs you', done: 'Done', failed: 'Could not finish', stopped: 'Stopped', blocked: 'Waiting for earlier steps', running: 'Working' };
const dot = s => { const c = s === 'running' ? 'working' : s; return `<span class="dot ${c}" role="img" aria-label="${WORDS[s]}">${{ done: '✓', waiting: '?', failed: '!', stopped: '–' }[c] ?? ''}</span>`; };
const live = r => !['done', 'failed', 'stopped'].includes(r.status);

async function api(method, path, body) {
  let res;
  try { res = await fetch(`/api/${path}`, { method, ...(['POST', 'PUT'].includes(method) && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }) }); }
  catch { throw new Error('Cannot reach Dispatch. Check your connection.'); }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') { login(); throw new Error('Please sign in again.'); }
  if (!res.ok) throw new Error(data.error || 'Something went wrong.');
  return data;
}
let toastTimer;
function toast(t, ms = 2600) { const el = $('#toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('on'), ms); }

/** Small, safe Markdown: everything is escaped first, and only http(s) links become links. */
function md(src) {
  const inline = t => {
    const kept = [], keep = h => `\u0000${kept.push(h) - 1}\u0000`;
    const link = (url, label) => keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    t = esc(t.replaceAll('\u0000', '')).replace(/`([^`]+)`/g, (_, c) => keep(`<code>${c}</code>`))
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, l, u) => link(u, l))
      .replace(/https?:\/\/[^\s<>\u0000)]+[^\s<>\u0000).,;:]/g, u => link(u, u))
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/(^|[\s(])[*_]([^\s*_][^*_]*)[*_](?=[\s).,;:!?]|$)/g, '$1<em>$2</em>');
    for (let i = 0; i < 3 && t.includes('\u0000'); i++) t = t.replace(/\u0000(\d+)\u0000/g, (_, n) => kept[n]);
    return t;
  };
  const lines = String(src ?? '').replace(/\r/g, '').split('\n'), out = [];
  const cells = l => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(c => inline(c.trim().replaceAll('\\|', '|')));
  const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)/;
  for (let i = 0; i < lines.length;) {
    const l = lines[i]; let m;
    if (!l.trim()) { i++; continue; }
    if ((m = /^\s*(```|~~~)/.exec(l))) { const b = []; for (i++; i < lines.length && !lines[i].trim().startsWith(m[1]); i++) b.push(lines[i]); i++; out.push(`<pre tabindex="0"><code>${esc(b.join('\n'))}</code></pre>`); continue; }
    if ((m = /^(#{1,6})\s+(.*)/.exec(l))) { const n = Math.min(m[1].length + 1, 4); out.push(`<h${n}>${inline(m[2])}</h${n}>`); i++; continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)) { out.push('<hr>'); i++; continue; }
    if (l.includes('|') && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[i + 1] ?? '')) {
      const h = cells(l), rows = []; for (i += 2; i < lines.length && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      out.push(`<div class="tw" tabindex="0"><table><thead><tr>${h.map(c => `<th>${c}</th>`).join('')}</tr></thead><tbody>${rows.map(r => `<tr>${r.map(c => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`); continue;
    }
    if (l.trim().startsWith('>')) { const b = []; for (; i < lines.length && lines[i].trim().startsWith('>'); i++) b.push(lines[i].trim().slice(1)); out.push(`<blockquote><p>${inline(b.join(' '))}</p></blockquote>`); continue; }
    if (item.test(l)) {
      const items = [];
      for (; i < lines.length; i++) { const k = item.exec(lines[i]); if (k) items.push({ d: k[1].length, o: /\d/.test(k[2]), n: parseInt(k[2]) || 1, t: k[3] }); else if (lines[i].trim() && /^\s/.test(lines[i])) items.at(-1).t += ` ${lines[i].trim()}`; else if (lines[i].trim() || !item.test(lines[i + 1] ?? '')) break; }
      const build = at => { const d = items[at].d, o = items[at].o; let h = o ? `<ol start="${items[at].n}">` : '<ul>', k = at; while (k < items.length && items[k].d >= d) { if (items[k].d > d) { const [s, n] = build(k); h = h.replace(/<\/li>$/, `${s}</li>`); k = n; } else { h += `<li>${inline(items[k].t)}</li>`; k++; } } return [h + (o ? '</ol>' : '</ul>'), k]; };
      for (let k = 0; k < items.length;) { const [h, n] = build(k); out.push(h); k = n; }
      continue;
    }
    const p = [l]; for (i++; i < lines.length && lines[i].trim() && !/^\s*(```|~~~|#{1,6}\s|>)/.test(lines[i]) && !item.test(lines[i]); i++) p.push(lines[i]);
    out.push(`<p>${inline(p.join('\n')).replaceAll('\n', '<br>')}</p>`);
  }
  return out.join('');
}

/** Replace a region only if it changed, keeping focus, typed text and open sections. */
function put(sel, html) {
  const el = $(sel);
  if (!el || el.dataset.html === html) return;
  const active = document.activeElement, fid = el.contains(active) ? active.id : '', caret = fid && 'selectionStart' in active ? active.selectionStart : null;
  const typed = [...el.querySelectorAll('input[id]')].map(i => [i.id, i.value]);
  el.innerHTML = html; el.dataset.html = html;
  for (const [id, v] of typed) { const i = document.getElementById(id); if (i) i.value = v; }
  for (const d of el.querySelectorAll('details[data-k]')) d.open = wasOpen.has(d.dataset.k);
  const f = fid && document.getElementById(fid); if (f) { f.focus(); if (caret !== null) try { f.setSelectionRange(caret, caret); } catch {} }
}
main.addEventListener('toggle', e => { const k = e.target.dataset?.k; if (k) e.target.open ? wasOpen.add(k) : wasOpen.delete(k); }, true);

// ---- sign in ----
function login() {
  stream?.close(); stream = null; S = null; page = '';
  $('#top').hidden = true; $('#notice').hidden = true; if (dialog.open) dialog.close();
  main.innerHTML = `<form class="login form" id="login"><h1>Dispatch</h1><div class="field"><label for="password">Password</label><input id="password" type="password" autocomplete="current-password" required autofocus></div><p class="error" role="alert" hidden></p><button class="main">Sign in</button></form>`;
  $('#password').focus();
  submit($('#login'), async () => { await api('POST', 'login', { password: $('#password').value }); await begin(); });
}
/** Every form: one button, busy while working, error shown next to it. */
function submit(form, fn) {
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const b = $('button.main', form), err = $('.error', form);
    b.disabled = true; err.hidden = true;
    try { await fn(); } catch (x) { err.textContent = x.message; err.hidden = false; } finally { b.disabled = false; }
  });
}

// ---- pages ----
const pages = {
  runs: {
    shell: () => S.hasKey ? `<h1>What needs doing?</h1>
      <form class="composer" id="compose"><textarea id="goal" aria-label="Goal" placeholder="Describe the result you want" maxlength="50000"></textarea>
        <div class="bar"><select id="agent" aria-label="Agent"></select><fieldset class="seg" id="mode" aria-label="Quality and cost"></fieldset><span class="hint" id="upto"></span><button class="main">Run</button></div>
        <p class="error" role="alert" hidden></p></form>
      <div id="status" class="status"></div><div id="asks"></div><section><h2>Runs</h2><div id="list"></div></section>`
      : `<div class="card"><h1>Connect Anthropic</h1><p class="lead">Agents need a model to think with. Paste an API key from <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener noreferrer">the Claude Console</a> and you are ready to go.</p>
        <form class="form" id="connect"><div class="field"><label for="secret">API key</label><input id="secret" type="password" autocomplete="off" spellcheck="false" placeholder="sk-ant-…" required><span class="hint">Encrypted before it is saved. Agents never see it.</span></div><p class="error" role="alert" hidden></p><div class="foot"><button class="main">Connect</button></div></form></div>`,
    ready() {
      if (!S.hasKey) return submit($('#connect'), async () => { await api('POST', 'keys/model', { secret: $('#secret').value }); await refresh(); toast('Connected'); });
      const goal = $('#goal'), agent = $('#agent'), form = $('#compose');
      try { goal.value = sessionStorage.goal ?? ''; } catch {}
      goal.addEventListener('input', () => { try { sessionStorage.goal = goal.value; } catch {} });
      goal.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) form.requestSubmit(); });
      $('#mode').innerHTML = Object.entries(S.modes).map(([k, m]) => `<label><input type="radio" name="mode" value="${k}">${m.label}</label>`).join('');
      this.agents();
      agent.value = S.agents.some(a => a.id === draftAgent) ? draftAgent : (S.agents.some(a => a.id === S.runs[0]?.agentId) ? S.runs[0].agentId : S.agents[0].id);
      const pick = () => { draftAgent = agent.value; const a = S.agents.find(x => x.id === agent.value); $(`#mode [value=${a.mode}]`).checked = true; upto(); };
      const upto = () => { const a = S.agents.find(x => x.id === agent.value), m = $('#mode :checked').value; $('#upto').textContent = `Up to ${usd(m === a.mode && a.budget ? a.budget : S.modes[m].budget)}`; };
      agent.addEventListener('change', pick); $('#mode').addEventListener('change', upto); pick();
      submit(form, async () => {
        if (!goal.value.trim()) { goal.focus(); throw new Error('Describe what you want done.'); }
        const { id } = await api('POST', 'runs', { agent: agent.value, mode: $('#mode :checked').value, goal: goal.value });
        try { delete sessionStorage.goal; } catch {}
        await refresh(); location.hash = `run/${id}`;
      });
      if (matchMedia('(hover:hover)').matches) goal.focus({ preventScroll: true });
    },
    agents() { const el = $('#agent'), v = el.value, html = S.agents.map(a => `<option value="${a.id}">${esc(a.name)}</option>`).join(''); if (el.dataset.html !== html) { el.innerHTML = el.dataset.html = html; if (S.agents.some(a => a.id === v)) el.value = v; } },
    update() {
      if (!S.hasKey) return;
      this.agents();
      const bits = [S.paused ? 'Paused' : S.working ? `${plural(S.working, 'agent')} working` : 'No agents working', S.queued && `${S.queued} in line`].filter(Boolean).join(' · ');
      put('#status', `<span>${bits}</span><button class="quiet" id="limits" type="button">${usd(S.today)} of ${usd(S.dailyCap)} today</button>${S.paused ? '<button id="pause" type="button">Resume</button>' : S.working || S.queued ? '<button id="pause" type="button">Pause all</button>' : ''}`);
      put('#asks', S.asks.length ? `<section><h2>Needs you</h2>${S.asks.map(a => askCard(a, true)).join('')}</section>` : '');
      put('#list', S.runs.length ? `<ul class="list">${S.runs.map(r => `<li><a class="row" href="#run/${r.id}">${dot(r.status)}<div><strong>${esc(r.goal.slice(0, 200))}</strong><small>${esc(r.agent)} · ${WORDS[r.status]}${live(r) && r.steps > 1 ? ` · ${r.done} of ${r.steps} steps` : ''}</small></div><span class="end">${usd(r.cost)}<br>${ago(r.created)}</span></a></li>`).join('')}</ul>` : '<p class="empty">Your runs will appear here.</p>');
    },
  },

  run: {
    shell: () => '<a class="back" href="#runs">← Runs</a><div id="run-head"></div><div id="asks"></div><div id="run-body"></div>',
    async load(id) { runData = await api('GET', `runs/${encodeURIComponent(id)}`); },
    update() {
      const r = runData; if (!r) return;
      const long = r.goal.length > 220 || r.goal.split('\n').length > 4;
      put('#run-head', `<h1 class="goal ${wasOpen.has('goal') ? 'all' : ''}">${esc(r.goal)}</h1>${long ? `<button class="quiet pull" id="goal-more" type="button">${wasOpen.has('goal') ? 'Show less' : 'Show all'}</button>` : ''}
        <div class="facts">${dot(r.status)}<b>${WORDS[r.status]}</b><span>${esc(r.agent)}</span><span>${S.modes[r.mode].label}</span><span>${usd(r.cost)} of ${usd(r.budget)}</span><span>${took(r)}</span>
        <span class="acts">${live(r) ? '<button type="button" id="stop">Stop</button>' : '<button type="button" class="quiet" id="delete-run">Delete</button><button type="button" id="again">Run again</button>'}</span></div>`);
      const asks = S.asks.filter(a => a.run === r.id);
      put('#asks', asks.map(a => askCard(a)).join(''));
      const work = r.tasks.filter(t => t.kind !== 'plan'), planning = !work.length;
      put('#run-body', `${r.status === 'done' ? `<section><div class="head tight"><h2>Result</h2><button type="button" id="copy">Copy</button></div><div class="result md">${md(r.result)}</div></section>` : ''}
        ${r.error ? `<section><div class="result fail">${esc(r.error)}</div></section>` : ''}
        ${planning && live(r) ? `<section><p class="empty">${r.status === 'queued' ? (S.paused ? 'All agents are paused.' : 'In line for the next free agent.') : 'Planning the work.'}</p></section>` : ''}
        ${work.length > 1 || (work.length && live(r)) ? `<section><h2>Steps</h2><ul class="list steps">${work.map(t => { const row = `${dot(t.status)}<div><strong>${esc(t.title)}</strong><small>${WORDS[t.status]}${t.attempt > 1 ? ` · try ${t.attempt}` : ''}</small></div>`; return `<li>${t.output && t.kind !== 'combine' ? `<details data-k="${t.id}"><summary class="row">${row}</summary><div class="md">${md(t.output)}</div></details>` : `<div class="row">${row}</div>`}</li>`; }).join('')}</ul></section>` : ''}
        ${r.events.length ? `<section><details class="more" data-k="log"><summary>Activity</summary><ul class="log">${r.events.map(e => `<li><time>${new Date(e.ts).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</time><span>${esc(e.text)}</span><span>${e.cost ? `$${e.cost.toFixed(4)}` : ''}</span></li>`).join('')}</ul></details></section>` : ''}`);
    },
  },

  agents: {
    shell: () => '<div class="head"><h1>Agents</h1><button class="main" id="new-agent" type="button">New agent</button><p>Save instructions you use often, and choose what each agent can reach.</p></div><div id="list"></div>',
    update() {
      put('#list', `<ul class="list">${S.agents.map(a => `<li><div class="row wrap"><div><strong>${esc(a.name)}</strong><small>${[S.modes[a.mode].label, a.web && 'Web', ...a.keys.map(k => S.keys.find(x => x.id === k)?.name)].filter(Boolean).map(esc).join(' · ')}</small></div><span class="acts"><button type="button" data-edit="${a.id}" aria-label="Edit ${esc(a.name)}">Edit</button><button type="button" data-use="${a.id}" aria-label="Run ${esc(a.name)}">Run</button></span></div></li>`).join('')}</ul>`);
    },
  },

  apps: {
    shell: () => '<div class="head"><h1>Apps</h1><p>What your agents can use. Sign-ins are encrypted, and agents never see them.</p></div><div id="list"></div><section><h2>Connect</h2><div id="catalog"></div></section>',
    async ready(note) { if (note) { const { text } = await api('GET', `notes/${note}`); history.replaceState(null, '', '#apps'); page = 'apps//'; if (text) toast(text, 7000); } },
    update() {
      const row = (k, sub, acts) => `<li><div class="row wrap">${mark(k.mark)}<div><strong>${esc(k.name)}</strong><small>${sub}</small></div><span class="acts">${acts}</span></div></li>`;
      const m = S.keys.find(k => k.kind === 'model'), tail = k => (k.hint ? ` · ends in ${esc(k.hint)}` : '');
      put('#list', `<ul class="list">${row({ name: 'Anthropic', mark: 'An' }, m ? `Runs every agent${tail(m)}` : S.keyFromEnv ? 'Runs every agent · set on the server' : 'Not connected. Agents cannot run.', `<button type="button" id="model-key">${S.hasKey ? 'Replace' : 'Connect'}</button>`)}
        ${S.keys.filter(k => k.kind === 'service').map(k => {
          const n = S.agents.filter(a => a.keys.includes(k.id)).length, app = S.catalog.find(c => c.id === k.service);
          return row({ name: k.name, mark: app?.mark ?? k.name.slice(0, 2) }, k.broken ? '<b>Needs you to sign in again</b>' : `${[esc(k.account || (app ? '' : k.host) + tail(k)), n ? `used by ${plural(n, 'agent')}` : 'no agent uses it yet'].filter(Boolean).join(' · ')}`, `<button type="button" data-replace="${k.id}" aria-label="Reconnect ${esc(k.name)}">Reconnect</button><button type="button" class="quiet" data-remove="${k.id}" aria-label="Remove ${esc(k.name)}">Remove</button>`);
        }).join('')}</ul>`);
      put('#catalog', `<div class="tiles">${S.catalog.map(c => `<button type="button" data-connect="${c.id}">${mark(c.mark)}${esc(c.name)}</button>`).join('')}<button type="button" id="new-key">${mark('+')}Another service</button></div>`);
    },
  },
};
const mark = t => `<span class="mark" aria-hidden="true">${esc(t)}</span>`;

function askCard(a, link) {
  const p = a.payload, b = (label, act, cls = '') => `<button type="button" class="${cls}" data-ask="${a.id}" data-act="${act}">${label}</button>`;
  const where = link ? `<a class="where" href="#run/${a.run}">${esc(a.goal.slice(0, 160))}</a>` : '';
  const note = text => `<input id="note-${esc(a.id)}" aria-label="${text}" placeholder="${text}" maxlength="5000">`;
  const pretty = s => { try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; } };
  const body = {
    action: () => `<h3>Allow this change in ${esc(p.service)}?</h3><pre tabindex="0">${esc(p.method)} ${esc(p.url)}${p.body ? `\n\n${esc(pretty(p.body))}` : ''}</pre><div class="acts">${b('Allow', 'yes', 'main')}${b('Decline', 'no')}</div>`,
    budget: () => `<h3>Budget used. Add ${usd(p.add)} to continue?</h3><p>It has spent ${usd(p.cost)} of ${usd(p.budget)}. Work so far is saved.</p><div class="acts">${b(`Add ${usd(p.add)}`, 'yes', 'main')}${b('Stop', 'stop')}</div>`,
    review: () => `<h3>${esc(p.note || 'Is this good enough?')}</h3>${p.output ? `<details data-k="${esc(a.id)}"><summary>See the work</summary><div class="md">${md(p.output)}</div></details>` : ''}${note('Your answer, or what to change')}<div class="acts">${b('Send', 'no', 'main')}${p.output ? b('Accept as is', 'yes') : ''}${b('Stop', 'stop')}</div>`,
    blocked: () => `<h3>Something is in the way</h3><p>${esc(p.message)}</p><div class="acts">${b('Try again', 'yes', 'main')}${b('Stop', 'stop')}</div>`,
  }[a.kind]();
  return `<div class="ask">${where}${body}</div>`;
}

// ---- dialogs ----
function open(title, intro, fields, action, fn, extra = '') {
  dialog.innerHTML = `<form><h2 id="dialog-title">${title}</h2>${intro ? `<p class="hint">${intro}</p>` : ''}<div class="form">${fields}<p class="error" role="alert" hidden></p><div class="foot">${extra}<button type="button" data-close>Cancel</button><button class="main">${action}</button></div></div></form>`;
  submit($('form', dialog), async () => { await fn(); dialog.close(); await refresh(); });
  dialog.showModal();
  $('input:not([type=radio],[type=checkbox]),textarea,button.main', dialog)?.focus();
}
const field = (id, label, hint, attrs = '', value = '') => `<div class="field"><label for="${id}">${label}</label><input id="${id}" value="${esc(value)}" ${attrs}>${hint ? `<span class="hint">${hint}</span>` : ''}</div>`;
const secretAttrs = 'type="password" autocomplete="off" spellcheck="false" required';
const val = id => document.getElementById(id).value;
const confirm = (title, text, action, fn) => open(title, text, '', action, fn);

function agentDialog(a) {
  const services = S.keys.filter(k => k.kind === 'service'), mode = a?.mode ?? 'balanced';
  open(a ? 'Edit agent' : 'New agent', '', `${field('a-name', 'Name', '', 'required maxlength="60" autocomplete="off"', a?.name)}
    <div class="field"><label for="a-text">Instructions</label><textarea id="a-text" rows="5" maxlength="20000" placeholder="How it should work every time. Optional.">${esc(a?.instructions)}</textarea></div>
    <div class="field"><label id="a-mode-label">Quality and cost</label><div><fieldset class="seg" id="a-mode" aria-labelledby="a-mode-label">${Object.entries(S.modes).map(([k, m]) => `<label><input type="radio" name="a-mode" value="${k}" ${k === mode ? 'checked' : ''}>${m.label}</label>`).join('')}</fieldset></div></div>
    ${field('a-budget', 'Most it may spend per run (USD)', 'Leave empty to use the usual amount for the choice above.', `type="number" min="0.05" max="1000" step="0.01" inputmode="decimal" placeholder="${S.modes[mode].budget.toFixed(2)}"`, a?.budget)}
    <fieldset class="checks"><legend>Can use</legend><label class="check"><input type="checkbox" id="a-web" ${a?.web ?? true ? 'checked' : ''}>The web</label>${services.map(k => `<label class="check"><input type="checkbox" name="a-key" value="${k.id}" ${a?.keys.includes(k.id) ? 'checked' : ''}>${esc(k.name)}</label>`).join('')}<span class="hint">It can read freely. Sending or changing anything waits for your approval.</span></fieldset>`,
  'Save', async () => {
    const body = { name: val('a-name'), instructions: val('a-text'), mode: $('#a-mode :checked').value, budget: val('a-budget') ? Number(val('a-budget')) : null, web: $('#a-web').checked, keys: [...dialog.querySelectorAll('[name=a-key]:checked')].map(i => i.value) };
    await (a ? api('PUT', `agents/${a.id}`, body) : api('POST', 'agents', body)); toast('Saved');
  }, a && S.agents.length > 1 ? `<button type="button" class="quiet left" data-delete-agent="${a.id}">Delete</button>` : '');
  $('#a-mode').addEventListener('change', e => { $('#a-budget').placeholder = S.modes[e.target.value].budget.toFixed(2); });
}
function connectDialog(app, replace) {
  const back = `${location.origin}/oauth/callback`, fake = S.demo ? 'readonly' : '';
  const fields = app.fields.map(f => f.options
    ? `<div class="field"><label for="c-${f.id}">${esc(f.label)}</label><select id="c-${f.id}">${Object.entries(f.options).map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join('')}</select></div>`
    : field(`c-${f.id}`, esc(f.label), '', `${f.secret ? secretAttrs : 'autocomplete="off" spellcheck="false" autocapitalize="none" required'} placeholder="${esc(f.placeholder ?? '')}" ${fake}`, S.demo ? f.value ?? 'demo' : f.value)).join('');
  const send = () => api('POST', `connect/${app.id}`, { replace, fields: Object.fromEntries(app.fields.map(f => [f.id, val(`c-${f.id}`)])) });
  const done = () => toast(replace ? 'Reconnected' : `Connected. Turn it on for an agent under Agents.`, 4000);
  open(`${replace ? 'Reconnect' : 'Connect'} ${esc(app.name)}`, esc(app.about), `<ol class="how">${app.steps.map((t, i) => `<li>${esc(t)}${i ? '' : ` <a href="${app.link}" target="_blank" rel="noopener noreferrer">Open</a>`}</li>`).join('')}</ol>
    ${app.oauth ? `<div class="field"><span class="label">Return address</span><div class="copyline"><code>${esc(back)}</code><button type="button" data-copy="${esc(back)}">Copy</button></div>${app.https && location.protocol !== 'https:' ? '<span class="hint">This app needs Dispatch to be on an https address.</span>' : ''}</div>` : ''}${fields}`,
  app.oauth || app.plaid ? 'Continue' : 'Connect', async () => {
    const r = await send();
    if (r.redirect) { location.assign(r.redirect); return new Promise(() => {}); }
    if (!r.open) return done();
    setTimeout(() => open('Sign in to your bank', 'It opens in a new tab, on Plaid’s site. Come back here when you are done.', `<a class="btn" href="${esc(r.open)}" target="_blank" rel="noopener noreferrer">Open bank sign-in</a>`, 'I have finished', async () => { await api('POST', 'connect/bank/finish', { pending: r.pending }); done(); }));
  });
}
const keyDialog = () => open('Another service', 'Any service with an API that takes a key.', `${field('k-name', 'Service', '', 'required maxlength="40" autocomplete="off" placeholder="Linear"')}${field('k-host', 'API address', '', 'required autocomplete="off" spellcheck="false" autocapitalize="none" placeholder="api.linear.app"')}${field('k-secret', 'Key', '', secretAttrs)}
  <details><summary class="sum">How the key is sent</summary><div class="form">${field('k-header', 'Header', '', 'autocomplete="off"', 'Authorization')}${field('k-prefix', 'Text before the key', 'Most services use “Bearer”. Clear it if yours does not.', 'autocomplete="off"', 'Bearer')}</div></details>`,
  'Connect', async () => { const p = val('k-prefix').trim(); await api('POST', 'keys', { name: val('k-name'), host: val('k-host'), secret: val('k-secret'), header: val('k-header'), prefix: p && `${p} ` }); toast('Connected. Turn it on for an agent under Agents.', 4000); });

// ---- one click handler for the whole app ----
document.addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b || b.type === 'submit') return;
  const d = b.dataset;
  try {
    if ('close' in d) return dialog.close();
    if (b.id === 'signout') { await api('POST', 'logout'); return login(); }
    if (b.id === 'pause') { b.disabled = true; await api('PUT', 'limits', { paused: !S.paused }); return await refresh(); }
    if (b.id === 'limits') return open('Limits', 'These apply to all agents together.', `${field('l-cap', 'Most to spend per day (USD)', '', 'type="number" min="0" max="100000" step="0.01" inputmode="decimal" required', S.dailyCap)}${field('l-max', 'Agents working at once', 'More finishes sooner. It does not change what each task costs.', 'type="number" min="1" max="100" step="1" inputmode="numeric" required', S.maxAgents)}`, 'Save', () => api('PUT', 'limits', { dailyCap: Number(val('l-cap')), maxAgents: Number(val('l-max')) }));
    if (d.ask) {
      b.disabled = true;
      const a = S.asks.find(x => x.id === d.ask); if (!a) return;
      const noteEl = document.getElementById(`note-${a.id}`);
      if (a.kind === 'review' && d.act === 'no' && !noteEl.value.trim()) { b.disabled = false; noteEl.focus(); return toast('Write a short note first'); }
      try { await (d.act === 'stop' ? api('POST', `runs/${a.run}/stop`) : api('POST', `asks/${encodeURIComponent(a.id)}`, { yes: d.act === 'yes', note: noteEl?.value ?? '' })); } finally { b.disabled = false; }
      return await refresh();
    }
    if (b.id === 'stop') return confirm('Stop this run?', 'Finished steps are kept. It cannot be resumed.', 'Stop', () => api('POST', `runs/${runData.id}/stop`));
    if (b.id === 'delete-run') return confirm('Delete this run?', 'Its result and activity are removed for good.', 'Delete', async () => { await api('DELETE', `runs/${runData.id}`); location.hash = 'runs'; });
    if (b.id === 'again') { try { sessionStorage.goal = runData.goal; } catch {} draftAgent = runData.agentId; location.hash = 'runs'; return; }
    if (b.id === 'copy') { await navigator.clipboard.writeText(runData.result).catch(() => { throw new Error('Copy was blocked by the browser'); }); return toast('Copied'); }
    if (b.id === 'goal-more') { wasOpen.has('goal') ? wasOpen.delete('goal') : wasOpen.add('goal'); return pages.run.update(); }
    if (b.id === 'new-agent') return agentDialog();
    if (d.edit) return agentDialog(S.agents.find(a => a.id === d.edit));
    if (d.use) { draftAgent = d.use; location.hash = 'runs'; return; }
    if (d.deleteAgent) { const a = S.agents.find(x => x.id === d.deleteAgent); return confirm(`Delete ${esc(a.name)}?`, 'Its past runs are kept.', 'Delete', () => api('DELETE', `agents/${a.id}`)); }
    if (b.id === 'new-key') return keyDialog();
    if (b.id === 'model-key') return open('Anthropic key', 'From platform.claude.com, under API keys. It is checked before it is saved.', field('m-secret', 'API key', '', `${secretAttrs} placeholder="sk-ant-…"`), 'Save', async () => { await api('POST', 'keys/model', { secret: val('m-secret') }); toast('Connected'); });
    if (d.connect) return connectDialog(S.catalog.find(c => c.id === d.connect));
    if (d.copy) { await navigator.clipboard.writeText(d.copy).catch(() => { throw new Error('Copy was blocked by the browser'); }); return toast('Copied'); }
    if (d.replace) { const k = S.keys.find(x => x.id === d.replace); if (k.service) return connectDialog(S.catalog.find(c => c.id === k.service), k.id); return open(`Replace ${esc(k.name)} key`, 'Agents switch to it on their next request.', field('r-secret', 'New key', '', secretAttrs), 'Replace', async () => { await api('PUT', `keys/${k.id}`, { secret: val('r-secret') }); toast('Replaced'); }); }
    if (d.remove) { const k = S.keys.find(x => x.id === d.remove); return confirm(`Remove ${esc(k.name)}?`, 'Agents lose access to it at once.', 'Remove', () => api('DELETE', `keys/${k.id}`)); }
  } catch (x) { toast(x.message); }
});
dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });

// ---- routing and live updates ----
async function show() {
  if (!S) return;
  const [name, id] = location.hash.slice(1).split(/[/-]/, 1).concat(location.hash.replace(/^#\w+[/-]?/, ''));
  const p = pages[name] ? name : 'runs', key = `${p}/${id ?? ''}/${p === 'runs' ? S.hasKey : ''}`;
  for (const a of document.querySelectorAll('nav a')) { if (a.hash === `#${p === 'run' ? 'runs' : p}`) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  document.title = `${S.asks.length ? `(${S.asks.length}) ` : ''}Dispatch`;
  const notice = S.demo ? 'Demo: responses are simulated and nothing is spent.' : S.capReached ? 'Daily limit reached. Agents continue tomorrow, or when you raise it.' : '';
  $('#notice').textContent = notice; $('#notice').hidden = !notice;
  if (p === 'run') {
    try { await pages.run.load(id ?? ''); } catch (x) { if (!S) return; if (page !== 'runs//true') toast(x.message); location.hash = 'runs'; return; }
    if (location.hash !== `#run/${id}`) return; // moved on while loading
  }
  if (page !== key) {
    const first = !page; page = key; wasOpen = new Set();
    main.innerHTML = pages[p].shell(); Promise.resolve(pages[p].ready?.(id)).catch(x => toast(x.message));
    scrollTo(0, 0); if (!first && !main.contains(document.activeElement)) main.focus({ preventScroll: true });
  }
  pages[p].update();
}
async function refresh() { S = await api('GET', 'state'); await show(); }
let busy = false, again = false;
async function live_() { if (busy) return void (again = true); busy = true; try { await refresh(); } catch { /* the stream reconnects by itself */ } busy = false; if (again) { again = false; live_(); } }
async function begin() {
  await refresh();
  $('#top').hidden = false;
  stream?.close(); stream = new EventSource('/api/stream'); stream.onmessage = live_;
}
addEventListener('hashchange', () => show().catch(x => toast(x.message)));
setInterval(() => { if (S && !document.hidden) show().catch(() => {}); }, 20_000); // keeps times current
begin().catch(x => { if (S === null && !$('#login')) { main.innerHTML = `<p class="empty">${esc(x.message)}</p>`; setTimeout(() => location.reload(), 5000); } });
