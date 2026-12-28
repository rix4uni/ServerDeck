'use strict';
/* global deck -- provided by preload.js */
const $ = (id) => document.getElementById(id);
const MAX_LINES = 3000;

let servers = [];
let rt = {};
let shares = {}; // links on the internet
let wifi = {}; // links in the same network
const isShared = (id) => !!(shares[id] || wifi[id]);
let settings = {};
let env = {};
let updates = { status: 'off' };
let usage = {}; // server -> { cpu, memory, processes }
let sortBy = 'memory';
let ai = { apps: [] };
let page = 'server'; // server, add, found, import, use, ai, settings
let tab = 'log'; // log, share, settings
let selected = null;
let filter = 'all';
let detail = null; // the parts of the shown server that change
const owners = new Map(); // port -> who holds it
const drafts = new Map(); // server -> settings typed but not saved

// ---- helpers ----
function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k in n && k !== 'list') n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...children.flat().filter((c) => c !== null && c !== undefined));
  return n;
}
function svg(tag, props) {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(props)) n.setAttribute(k, v);
  return n;
}
function icon(name) { const s = svg('svg', { 'aria-hidden': 'true' }); s.append(svg('use', { href: `#i-${name}` })); return s; }
const btn = (label, onclick, { kind = '', i, ...props } = {}) => el('button', { type: 'button', class: `btn ${kind}`, 'data-key': label, onclick, ...props }, i ? icon(i) : null, label);
const iconBtn = (name, label, onclick) => el('button', { type: 'button', class: 'icon', 'data-key': label, title: label, 'aria-label': label, onclick }, icon(name));
const byId = (id) => servers.find((s) => s.id === id);
const state = (id) => rt[id] || { status: 'stopped' };
const alive = (id) => ['waiting', 'installing', 'starting', 'running', 'stopping'].includes(state(id).status);
const urlOf = (r) => (r.port ? `http://localhost:${r.port}` : null);
const copy = async (text, said) => { await deck.copy(text); toast(said); };

function toast(text, bad) {
  const t = el('div', { class: `toast${bad ? ' bad' : ''}` }, text);
  $('toasts').append(t);
  setTimeout(() => t.remove(), bad ? 8000 : 3000);
}
/** Calls the app and shows its error, if any. */
async function call(promise) {
  const r = await promise;
  if (r && r.ok === false && r.error) toast(r.error, true);
  return r;
}
/** Resolves to true, false, or 'other' for the second choice. */
function ask(title, text, yes, danger, other) {
  return new Promise((resolve) => {
    const d = $('askDlg');
    let answer = false;
    $('askTitle').textContent = title;
    $('askText').textContent = text;
    $('askYes').textContent = yes;
    $('askYes').className = `btn ${danger ? 'danger' : 'ink'}`;
    $('askYes').onclick = () => { answer = true; d.close(); };
    $('askOther').hidden = !other;
    $('askOther').textContent = other || '';
    $('askOther').onclick = () => { answer = 'other'; d.close(); };
    $('askNo').onclick = () => d.close();
    d.onclose = () => resolve(answer);
    d.showModal();
    $(danger ? 'askNo' : 'askYes').focus();
  });
}
/** What a command runs, in one word. */
function kindOf(command) {
  const c = command.toLowerCase();
  const has = (...w) => w.some((x) => new RegExp(`(^|[\\\\/"\\s])${x}(\\.exe|\\.cmd)?["\\s]`).test(`${c} `));
  if (has('docker')) return 'Docker';
  if (c.includes('manage.py')) return 'Django';
  if (c.includes('artisan')) return 'Laravel';
  if (has('php')) return 'PHP';
  if (has('npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'deno')) return 'Node.js';
  if (has('python', 'python3', 'py')) return 'Python';
  if (has('hugo')) return 'Hugo';
  if (has('go')) return 'Go';
  if (has('cargo')) return 'Rust';
  if (has('ruby', 'bundle', 'rails')) return 'Ruby';
  return null;
}

// ---- actions ----
const ELSEWHERE = 'Start on another port';
async function start(id, anyway) {
  const s = byId(id);
  if (!s.command) { openTab('settings', 'fCommand'); return null; }
  const r = await call(deck.start(id, anyway));
  if (r.reason === 'install') {
    const a = await ask(`${s.name} needs its packages`, `They are listed in ${r.file}, but not installed yet. “${r.command}” downloads them.`, 'Install and start', false, 'Start anyway');
    if (a === 'other') return start(id, true);
    return a ? install(id) : r;
  }
  // The question is about the server that has to run first. When it is solved, this one follows.
  if (r.reason === 'before' && r.ask) {
    select(r.before);
    const first = await start(r.before);
    if (!first?.ok) return r;
    select(id);
    return start(id, anyway);
  }
  if (r.reason !== 'busy') return r;
  let answer;
  if (r.by) {
    const other = byId(r.by);
    answer = await ask(`Port ${r.port} is taken`, `“${other.name}” is running on it.`, 'Stop it and start this', false, ELSEWHERE);
    if (answer === true && !(await call(deck.stop(r.by))).ok) return r;
  } else answer = await clearPort(r.port, r.owner, 'Stop it and start this');
  if (answer === 'other') return startElsewhere(id);
  if (!answer) return r;
  const again = await call(deck.start(id, true));
  if (again.reason === 'busy') toast(`Port ${again.port} is still in use. Please try again in a moment.`, true);
  return again;
}
const install = (id) => call(deck.installPackages(id)).then((r) => (r.reason === 'busy' ? start(id, true) : r));
async function startElsewhere(id) {
  if (drafts.has(id)) { toast('Save or undo your changes in the settings first.', true); return null; }
  const r = await call(deck.movePort(id));
  if (!r.ok) return r;
  servers = r.servers;
  refresh();
  const { name } = byId(id);
  toast(r.sure ? `${name} now uses port ${r.port}.` : `${name} is told to use port ${r.port} by the variable PORT. If it does not, change the port in the project.`);
  return start(id);
}
/** Asks before ending a program that ServerDeck did not start. */
async function clearPort(port, owner, yes) {
  if (!owner) return true;
  const who = owner.name || 'a program of the system';
  if (owner.docker || owner.system) {
    return await ask(`Port ${port} is taken`, owner.docker ? 'A Docker container is using it. It can only be stopped in Docker.' : `${who} is using it and cannot be stopped from here.`, ELSEWHERE) ? 'other' : false;
  }
  const a = await ask(`Port ${port} is taken`, `${who} (process ${owner.pid}) is using it. ServerDeck did not start this program. If you stop it, unsaved work in it is lost.`, yes, true, ELSEWHERE);
  return a === true ? (await call(deck.freePort(port, owner.pid))).ok : a;
}
const stop = (id) => call(deck.stop(id));
const stopAll = () => call(deck.stopAll().then((rs) => (Array.isArray(rs) && rs.find((r) => !r.ok)) || { ok: true }));

async function startMany(list) {
  const todo = list.filter((s) => s.command && !alive(s.id));
  const skipped = [];
  let started = 0;
  const results = await call(deck.startMany(todo.map((s) => s.id)));
  if (!Array.isArray(results)) return;
  for (const [id, r] of results) {
    const s = byId(id);
    if (!s) continue;
    if (r.ok) started++; else skipped.push(r.reason === 'before' ? `${s.name} (${byId(r.before)?.name} has to run first)` :r.reason === 'busy' ? `${s.name} (port ${r.port} is taken)` : r.reason === 'install' ? `${s.name} (packages are missing)` : s.name);
  }
  if (skipped.length) toast(`Started ${started}. Not started: ${skipped.join(', ')}.`, true);
  else if (!todo.length) toast('They are all running already.');
}
async function remove(s) {
  if (!await ask(`Remove ${s.name}?`, `It is taken off this list${alive(s.id) ? ' and stopped' : ''}. The files in its folder stay.`, 'Remove', true)) return;
  const r = await call(deck.remove(s.id));
  if (!r.ok) return;
  servers = r.servers;
  drafts.delete(s.id);
  if (selected === s.id) selected = null;
  go('server');
}
/** Commands of the native menus. */
async function run(command, id) {
  const s = byId(id);
  const does = {
    start: () => start(id), stop: () => stop(id), restart: () => call(deck.restart(id)), open: () => call(deck.openUrl(urlOf(state(id)))),
    share: () => startShare(s), unshare: () => call(deck.unshare(id)), wifi: () => startWifi(s), unwifi: () => call(deck.unshare(id, 'wifi')), folder: () => call(deck.openFolder(id)), copyAddress: () => copy(urlOf(state(id)), 'Address copied.'),
    settings: () => { select(id); openTab('settings'); }, duplicate: () => duplicate(s), remove: () => remove(s),
    add: () => go('add'), find: openScan, import: openImport, export: exportServers, startAll: () => startMany(servers), stopAll, quit: () => deck.quit(),
  }[command];
  if (does) await does();
}
async function serverMenu(id) { run(await deck.menu('server', id), id); }
function duplicate(s) { go('add', { ...s, id: '', name: `${s.name} copy` }); }

// ---- navigation ----
function go(where, data) {
  if (where === 'server' && !byId(selected)) selected = (servers.find((s) => alive(s.id)) || servers[0])?.id || null;
  page = where;
  detail = null;
  $('useBtn').toggleAttribute('aria-current', page === 'use');
  $('aiBtn').toggleAttribute('aria-current', page === 'ai');
  $('settingsBtn').toggleAttribute('aria-current', page === 'settings');
  renderList();
  ({ server: renderServer, add: () => renderAdd(data), found: () => renderFound(data), import: () => renderImport(data), use: renderUse, ai: renderAi, settings: renderSettings })[page]();
}
function select(id) {
  if (page === 'server' && selected === id && detail) return;
  selected = id;
  if (tab === 'share' && !isShared(id)) tab = 'log';
  go('server');
}
function openTab(name, focus) {
  tab = name;
  if (page !== 'server' || !detail) go('server'); else showTab();
  if (focus) $(focus)?.focus();
}
/** After the list changed from outside: refresh without throwing away what the user types. */
function refresh() {
  if (page === 'server' && (!detail || !byId(detail.id))) go('server');
  else { renderList(); if (detail) { updateHead(); if (tab === 'settings' && !drafts.has(detail.id)) showTab(); } }
}

// ---- list ----
function look(s) {
  const r = state(s.id);
  if (r.status === 'failed') return r.retry ? ['starting', 'Restarting'] : ['failed', 'Failed'];
  if (r.status === 'installing') return ['starting', 'Installing'];
  if (r.status === 'waiting') return ['starting', 'Waiting'];
  if (r.status === 'starting') return ['starting', 'Starting'];
  if (r.status === 'stopping') return ['stopping', 'Stopping'];
  if (r.busy) return ['busy', `${s.port} in use`];
  return [r.status, r.port ? String(r.port) : ''];
}
let listKey = '';
function renderList() {
  const q = $('search').value.trim().toLowerCase();
  const show = servers.filter((s) => (filter === 'all' || alive(s.id)) && (!q || `${s.name} ${s.group} ${s.port || ''}`.toLowerCase().includes(q)));
  document.body.classList.toggle('empty', !servers.length);
  $('nAll').textContent = servers.length;
  $('nRun').textContent = servers.filter((s) => alive(s.id)).length;
  const current = page === 'server' ? selected : null;
  const key = JSON.stringify([current, q, filter, show.map((s) => [s.id, s.name, s.group, look(s), isShared(s.id), !!shares[s.id]])]);
  if (key === listKey) return;
  listKey = key;

  const focus = document.activeElement?.closest('#list') ? document.activeElement.dataset.key : null;
  const scroll = $('list').scrollTop;
  const groups = new Map();
  for (const s of show) groups.set(s.group, [...(groups.get(s.group) || []), s]);
  const names = [...groups.keys()].sort((a, b) => (!a) - (!b) || a.localeCompare(b));
  const out = [];
  for (const g of names) {
    const members = groups.get(g);
    if (names.length > 1 || g) {
      const allOn = members.every((s) => alive(s.id));
      out.push(el('div', { class: 'group' }, el('span', {}, g || 'Other'),
        g ? el('button', { 'data-key': `g${g}`, onclick: () => (allOn ? Promise.all(members.map((s) => stop(s.id))) : startMany(members)) }, allOn ? 'Stop all' : 'Start all') : null));
    }
    for (const s of members) {
      const [cls, note] = look(s);
      const on = alive(s.id);
      out.push(el('div', { class: `item${s.id === current ? ' on' : ''}${on ? ' live' : ''}`, oncontextmenu: (e) => { e.preventDefault(); serverMenu(s.id); } },
        el('button', { class: 'pick', 'data-key': `p${s.id}`, 'aria-current': s.id === current ? 'true' : null, onclick: () => select(s.id) },
          el('span', { class: `dot ${cls}` }), el('span', { class: 'name', title: s.name }, s.name),
          isShared(s.id) ? el('span', { class: 'online', title: shares[s.id] ? 'Shared online' : 'Shared on the Wi-Fi' }, icon('share')) : null, el('span', { class: `note ${cls}` }, note)),
        el('button', {
          class: 'icon do', 'data-key': `d${s.id}`, title: on ? 'Stop' : 'Start', 'aria-label': `${on ? 'Stop' : 'Start'} ${s.name}`,
          disabled: cls === 'stopping', onclick: () => { select(s.id); if (on) stop(s.id); else start(s.id); },
        }, icon(on ? 'stop' : 'play'))));
    }
  }
  if (!show.length && servers.length) out.push(el('p', { class: 'none' }, q ? 'Nothing found.' : 'Nothing is running.'));
  $('list').replaceChildren(...out);
  $('list').scrollTop = scroll;
  if (focus) $('list').querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus();
}

// ---- one server ----
function duration(from) {
  const m = Math.floor((Date.now() - from) / 60000);
  if (m < 1) return 'Running';
  return m < 60 ? `Running for ${m} min` : `Running for ${Math.floor(m / 60)} h ${m % 60} min`;
}
function renderServer() {
  const s = byId(selected);
  if (!s) { renderWelcome(); return; }
  const d = detail = { id: s.id, last: 0, hold: [], ready: false, head: el('div'), bar: el('div', { class: 'bar' }), body: el('div', { class: 'pane' }) };
  d.log = el('div', { class: 'log', tabIndex: 0, role: 'log', 'aria-label': 'Log' });
  d.find = el('input', { type: 'search', id: 'logFind', placeholder: 'Filter log', 'aria-label': 'Filter log', spellcheck: false, oninput: filterLog });
  d.latest = btn('Go to latest', () => { d.log.scrollTop = d.log.scrollHeight; }, { kind: 'small latest', hidden: true });
  d.log.addEventListener('scroll', () => { d.latest.hidden = atEnd(d.log); });
  $('main').replaceChildren(d.head, d.bar, d.body);
  updateHead();
  showTab();
  deck.log(s.id).then((lines) => {
    if (detail !== d) return;
    d.ready = true;
    addLines(d, [...lines, ...d.hold]);
    emptyLog(d);
    d.log.scrollTop = d.log.scrollHeight;
  });
}

let headKey = '';
function updateHead() {
  const s = byId(selected);
  if (!detail || !s) return;
  const r = state(s.id);
  const share = shares[s.id];
  const [cls] = look(s);
  const on = alive(s.id);
  const url = urlOf(r);
  const slow = r.status === 'starting' && r.startedAt && Date.now() - r.startedAt > 30000;
  const text = { running: r.background || !r.startedAt ? 'Running in the background' : duration(r.startedAt), starting: 'Starting', again: 'Crashed, starting again', installing: 'Installing packages', waiting: `Waiting for ${(r.waits || []).map((x) => byId(x)?.name).join(', ')}`, stopping: 'Stopping', failed: 'Failed', stopped: 'Stopped', busy: 'Stopped' }[r.retry ? 'again' : ['installing', 'waiting'].includes(r.status) ? r.status : cls];
  const key = JSON.stringify([s, r, share, wifi[s.id], text, slow, owners.get(s.port), byId(r.busy?.by)?.name]);
  if (detail.head.firstChild && key === headKey) return;
  headKey = key;
  const focus = detail.head.contains(document.activeElement) ? document.activeElement.dataset.key : null;

  let notice = null;
  const tell = (words, action, bad) => el('div', { class: `notice${bad ? ' bad' : ''}` }, el('p', {}, words), action);
  const elsewhere = () => btn(ELSEWHERE, () => startElsewhere(s.id), { kind: 'small' });
  if (r.retry) notice = tell(`${r.error} ServerDeck starts it again in a moment (try ${r.retry.try} of ${r.retry.of}).`, btn('Do not restart', () => stop(s.id), { kind: 'small' }));
  else if (r.status === 'failed' && r.needs) notice = tell(`Packages of this project are missing. ${r.needs.venv ? 'They are installed into the folder .venv in the project.' : `“${r.needs.command}” downloads them.`}`, btn('Install and start', () => install(s.id), { kind: 'small' }), true);
  else if (r.status === 'failed') notice = tell(`${r.error || 'It could not start.'} The log shows why.`, null, true);
  else if (!s.command) notice = tell('This server has no start command yet.', btn('Add command', () => openTab('settings', 'fCommand'), { kind: 'small' }));
  else if (r.busy) {
    const other = byId(r.busy.by);
    if (!other) lookUpOwner(s.port);
    if (other) notice = tell(`Port ${s.port} is in use by “${other.name}”.`, [btn(`Show ${other.name}`, () => select(other.id), { kind: 'small' }), elsewhere()]);
    else if (owners.get(s.port) === 'Docker' && s.stopCommand) notice = tell('Docker is already running this server.', btn('Manage it here', () => start(s.id), { kind: 'small' }));
    else notice = tell(`Port ${s.port} is in use by ${owners.get(s.port) || 'another program'}, which ServerDeck did not start.`, elsewhere());
  } else if (slow) notice = tell(s.port ? `Nothing answers on port ${s.port} yet. Check the log, or the port in the settings.` : 'This is taking long. Check the log.');
  else if (s.envMissing.length) notice = tell(`${s.envMissing.length === 1 ? 'A variable has' : 'Variables have'} no value yet: ${s.envMissing.join(', ')}. Lists are shared without the values.`, btn('Fill in', () => openTab('settings', 'fEnv'), { kind: 'small' }));
  if (!r.busy) owners.delete(s.port);

  const running = r.status === 'running';
  detail.head.replaceChildren(
    el('header', { class: 'head' },
      el('div', { class: 'title' }, el('h2', { title: s.name }, s.name), el('span', { class: `state ${cls}` }, text)),
      el('div', { class: 'meta' },
        url ? el('span', { class: 'addr' }, running ? el('button', { class: 'link', onclick: () => call(deck.openUrl(url)) }, url.slice(7)) : url.slice(7), iconBtn('copy', 'Copy address', () => copy(url, 'Address copied.'))) : null,
        kindOf(s.command) ? el('span', {}, kindOf(s.command)) : null,
        el('span', { id: 'use', title: 'With everything this server has started. CPU is the share of the whole computer.' }),
        el('button', { class: 'link', title: 'Open folder', onclick: () => call(deck.openFolder(s.id)) }, s.cwd)),
      el('div', { class: 'tools' },
        on ? btn('Stop', () => stop(s.id), { i: 'stop', disabled: r.status === 'stopping' }) : btn('Start', () => start(s.id), { i: 'play', kind: 'go' }),
        on ? btn('Restart', () => call(deck.restart(s.id)), { i: 'restart', disabled: ['stopping', 'installing', 'waiting'].includes(r.status) || r.background }) : null,
        running || r.busy ? btn('Open in browser', () => call(deck.openUrl(url)), { i: 'open', disabled: !url }) : null,
        running && !share ? btn('Share online', () => startShare(s), { i: 'share' }) : null,
        iconBtn('more', 'More actions', () => serverMenu(s.id)))),
    ...(notice ? [notice] : []));
  if (focus) detail.head.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus();
  showUse();
  updateTabs();
  if (tab === 'share') showShare();
}

function updateTabs() {
  const d = detail;
  const one = (name, label, dot) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(tab === name), 'data-key': label, onclick: () => openTab(name) }, label, dot ? el('span', { class: 'dot running' }) : null);
  const focus = d.bar.contains(document.activeElement) ? document.activeElement : null;
  if (focus === d.find && tab === 'log') { // do not take the field away while somebody types in it
    d.bar.querySelectorAll('[role=tab]').forEach((t, i) => t.replaceWith([one('log', 'Log'), one('share', 'Share', isShared(d.id)), one('settings', 'Settings')][i]));
    return;
  }
  d.bar.replaceChildren(one('log', 'Log'), one('share', 'Share', isShared(d.id)), one('settings', 'Settings'),
    ...(tab === 'log' ? [el('div', { class: 'right' }, d.find, btn('Copy', copyLog, { kind: 'quiet small' }),
      btn('Clear', async () => { await deck.clearLog(d.id); d.time = null; d.log.replaceChildren(); emptyLog(d); d.latest.hidden = true; }, { kind: 'quiet small' }))] : []));
  if (focus) d.bar.querySelector(`[data-key="${CSS.escape(focus.dataset.key || '')}"]`)?.focus();
}
function showTab() {
  const d = detail;
  updateTabs();
  if (tab === 'log') {
    d.body.className = 'logwrap';
    d.body.replaceChildren(d.log, d.latest);
    d.log.scrollTop = d.log.scrollHeight;
  } else {
    d.body.className = 'pane';
    if (tab === 'share') showShare();
    else d.body.replaceChildren(el('div', { class: 'sheet' }, serverForm(drafts.get(d.id) || byId(d.id), d.id)));
  }
}
async function lookUpOwner(port) {
  if (owners.has(port)) return;
  owners.set(port, null);
  const o = await deck.portOwner(port);
  if (o && o.name) { owners.set(port, o.docker ? 'Docker' : `${o.name} (process ${o.pid})`); updateHead(); }
}

// ---- sharing ----
async function startShare(s) {
  if (selected !== s.id || page !== 'server') select(s.id);
  openTab('share');
  let r = await call(deck.share(s.id));
  if (r.reason !== 'install') return;
  if (!r.mb) { toast('Sharing does not work on this kind of computer.', true); return; }
  if (!await ask('Get the sharing program?', `Sharing uses cloudflared, a free program by Cloudflare. ServerDeck downloads it once from Cloudflare’s page on GitHub (${r.mb} MB) and checks that it is the original.`, 'Download and share')) return;
  toast('Downloading. Sharing starts when it is done.');
  r = await call(deck.installTunnel());
  if (r.ok) await call(deck.share(s.id));
}
async function startWifi(s) {
  if (selected !== s.id || page !== 'server') select(s.id);
  openTab('share');
  await call(deck.share(s.id, 'wifi'));
}
const niceCode = (c) => `${c.slice(0, 4)} ${c.slice(4)}`;
function qrImage(rows) {
  const n = rows.length + 4;
  const s = svg('svg', { viewBox: `0 0 ${n} ${n}`, class: 'qr', role: 'img', 'aria-label': 'QR code of the link' });
  s.append(svg('path', { d: rows.flatMap((row, y) => [...row].map((c, x) => (c === '1' ? `M${x + 2} ${y + 2}h1v1h-1z` : ''))).join('') }));
  return s;
}
function showShare() {
  const s = byId(detail.id);
  const running = state(s.id).status === 'running';
  const focus = detail.body.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  detail.body.replaceChildren(el('div', { class: 'sheet' },
    shareWay(s, 'wifi', 'Same Wi-Fi', running),
    shareWay(s, 'online', 'Internet', running),
    el('ul', { class: 'facts' },
      el('li', {}, 'Visitors need the 8-character code. After 5 wrong codes they are locked out for 15 minutes.'),
      el('li', {}, 'Links end when the server stops, and after 8 hours at the latest.'),
      el('li', {}, 'Hidden files such as .env and .git are never sent.'))));
  if (focus) detail.body.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus();
}
function shareWay(s, kind, title, running) {
  const near = kind === 'wifi';
  const h = (near ? wifi : shares)[s.id];
  const key = (x) => ({ 'data-key': `${kind} ${x}` });
  let body;
  if (!h) {
    body = [el('p', {}, near ? 'For your phone and other devices in this network. Not encrypted, so use it only in a network you trust.' : 'For anyone with the link and the code. Encrypted, through a free Cloudflare tunnel.'),
      el('div', { class: 'tools' }, btn(near ? 'Create Wi-Fi link' : 'Create link', () => (near ? startWifi(s) : startShare(s)), { disabled: !running, ...key('create') }), running ? null : el('span', { class: 'soft' }, 'Start the server first.'))];
  } else if (h.status !== 'on') {
    body = [el('p', {}, near ? 'Opening the link.' : 'Getting a link from Cloudflare. This takes about 10 seconds.'), el('div', { class: 'tools' }, btn('Cancel', () => call(deck.unshare(s.id, kind)), key('cancel')))];
  } else {
    const time = new Date(h.endsAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const used = h.visitors === 1 ? 'Code used once.' : h.visitors ? `Code used ${h.visitors} times.` : 'Code not used yet.';
    body = [el('div', { class: 'shared' },
      el('div', {},
        el('div', { class: 'f' }, el('span', { class: 'label' }, 'Link'), el('div', { class: 'value' }, el('button', { class: 'link', onclick: () => call(deck.openUrl(h.url)) }, h.url), iconBtn('copy', 'Copy link', () => copy(h.url, 'Link copied.')))),
        el('div', { class: 'f' }, el('span', { class: 'label' }, 'Code'), el('div', { class: 'value' }, el('span', { class: 'code' }, niceCode(h.code)), iconBtn('copy', 'Copy code', () => copy(niceCode(h.code), 'Code copied.')))),
        el('p', {}, `${used} Ends at ${time}.`),
        near && !h.visitors ? el('p', { class: 'help' }, `If a phone cannot connect, check that it is in the same Wi-Fi (not a guest network) and that the ${env.platform === 'win32' ? 'Windows ' : ''}firewall allows ServerDeck.`) : null,
        el('div', { class: 'end' },
          btn('Copy link and code', () => copy(`${h.url}\nCode: ${niceCode(h.code)}`, 'Link and code copied.'), key('copy')),
          btn('New code', () => call(deck.newCode(s.id, kind)), { title: 'Everybody has to type the new code', ...key('code') }),
          btn('Stop sharing', () => call(deck.unshare(s.id, kind)), key('stop')))),
      el('figure', {}, qrImage(h.qr), el('figcaption', {}, 'Scan to open')))];
  }
  return el('section', { class: `way ${kind}` }, el('h3', {}, title), body);
}

// ---- log ----
const atEnd = (n) => n.scrollHeight - n.scrollTop - n.clientHeight < 30;
const clock = (t) => new Date(t).toLocaleTimeString('en-GB');
/** Text with terminal colours and clickable addresses. */
function paint(line, text) {
  let color = null;
  const style = new Set();
  const cls = () => [...style, color].filter(Boolean).join(' ');
  for (const part of text.split(/(\x1b\[[0-9;?]*[ -/]*[@-~])/)) {
    if (part.startsWith('\x1b[')) {
      if (!part.endsWith('m')) continue;
      const codes = part.slice(2, -1).split(';').map(Number);
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) { color = null; style.clear(); } else if (c >= 1 && c <= 4) style.add(`a${c}`);
        else if (c === 22) { style.delete('a1'); style.delete('a2'); } else if (c === 23) style.delete('a3'); else if (c === 24) style.delete('a4');
        else if (c >= 30 && c <= 37) color = `c${c - 30}`; else if (c >= 90 && c <= 97) color = `c${c - 90}`;
        else if (c === 39) color = null;
        else if (c === 38 || c === 48) {
          if (c === 38 && codes[i + 1] === 5 && codes[i + 2] < 16) color = `c${codes[i + 2] % 8}`;
          i += codes[i + 1] === 5 ? 2 : 4;
        }
      }
      continue;
    }
    for (const bit of part.split(/(https?:\/\/[^\s"'<>\x1b]+)/)) {
      if (!bit) continue;
      if (/^https?:\/\//.test(bit)) {
        const url = bit.replace(/[).,;\]]+$/, '');
        line.append(el('button', { class: 'link', onclick: () => call(deck.openUrl(url.replace('//0.0.0.0', '//localhost'))) }, url), bit.slice(url.length));
      } else if (cls()) line.append(el('span', { class: cls() }, bit));
      else line.append(bit);
    }
  }
  return line;
}
function matches(node) { const q = detail.find.value.trim().toLowerCase(); return !q || node.lastChild.textContent.toLowerCase().includes(q); }
function addLines(d, lines) {
  const fresh = lines.filter((l) => l.n > d.last);
  if (!fresh.length) return;
  d.last = fresh[fresh.length - 1].n;
  const stick = atEnd(d.log);
  d.log.querySelector('.hint')?.remove();
  d.log.append(...fresh.map((l) => {
    const time = clock(l.t);
    const n = el('div', { class: `row ${l.kind === 'info' && l.text.startsWith('$ ') ? 'cmd' : l.kind}` }, el('time', { title: time }, time === d.time ? '' : time), paint(el('span'), l.text));
    d.time = time;
    n.hidden = !matches(n);
    return n;
  }));
  while (d.log.childElementCount > MAX_LINES) d.log.firstChild.remove();
  if (stick) d.log.scrollTop = d.log.scrollHeight; else d.latest.hidden = false;
}
function emptyLog(d) { if (!d.log.childElementCount) d.log.append(el('div', { class: 'hint' }, 'No output yet.')); }
const rows = () => [...detail.log.querySelectorAll('.row')];
function filterLog() { for (const n of rows()) n.hidden = !matches(n); detail.log.scrollTop = detail.log.scrollHeight; }
async function copyLog() {
  const lines = rows().filter((n) => !n.hidden).map((n) => n.lastChild.textContent);
  if (!lines.length) toast('The log is empty.'); else await copy(lines.join('\n'), 'Log copied.');
}

// ---- form of a server: used by "Add server" and by the Settings tab ----
function parseEnv(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 1) throw new Error(`“${t}” is not in the form NAME=value.`);
    out[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return out;
}
/** @param id the server to change, or null for a new one */
function serverForm(v, id) {
  const text = (key, props) => el('input', { id: key, type: 'text', autocomplete: 'off', spellcheck: false, ...props });
  const field = (label, input, hint) => el('div', { class: 'f' }, el('label', { htmlFor: input.id || input.firstChild.id }, label), el('div', {}, input, hint ? (typeof hint === 'string' ? el('small', {}, hint) : hint) : null));
  const cwd = text('fCwd', { value: v.cwd || '', onchange: () => { if (cwd.value.trim()) detect(cwd.value.trim()); } });
  const name = text('fName', { value: v.name || '', maxLength: 80 });
  const command = text('fCommand', { class: 'mono', value: v.command || '', placeholder: 'npm run dev' });
  const port = text('fPort', { class: 'mono short', value: v.port || '', inputMode: 'numeric', placeholder: 'Automatic' });
  const group = text('fGroup', { value: v.group || '', maxLength: 60, list: 'groups', class: 'short' });
  const stopCmd = text('fStop', { class: 'mono', value: v.stopCommand || '' });
  const vars = el('textarea', { id: 'fEnv', class: 'mono', rows: 3, spellcheck: false, placeholder: 'NAME=value, one per line' });
  vars.value = v.envText ?? [...Object.entries(v.env || {}).map(([k, x]) => `${k}=${x}`), ...(v.envMissing || []).map((k) => `${k}=`)].join('\n');
  const auto = el('input', { id: 'fAuto', type: 'checkbox', checked: !!v.autoStart });
  const again = el('input', { id: 'fRestart', type: 'checkbox', checked: !!v.autoRestart });
  // servers that have to run first
  let after = (v.after || []).filter(byId);
  const picked = el('div', { class: 'picked' });
  function showAfter() {
    // Those that wait for this one, also indirectly, would make a circle.
    const waits = (x, seen = new Set()) => !!id && (x === id || (!seen.has(x) && !!seen.add(x) && (byId(x)?.after || []).some((y) => waits(y, seen))));
    const free = servers.filter((x) => x.id !== id && !after.includes(x.id) && !waits(x.id));
    picked.replaceChildren(
      ...after.map((x) => btn(byId(x).name, () => { after = after.filter((y) => y !== x); showAfter(); changed(); }, { 'aria-label': `Do not wait for ${byId(x).name}` })),
      ...(free.length ? [el('select', { id: 'fAfter', onchange: (e) => { after = [...after, e.target.value]; showAfter(); changed(); $('fAfter')?.focus(); } },
        el('option', { value: '' }, after.length ? 'Add another' : 'None'), free.map((x) => el('option', { value: x.id }, x.name)))] : []));
  }
  const chips = el('div', { class: 'chips', id: 'fChips', hidden: true });
  const error = el('p', { class: 'error', id: 'editError', role: 'alert', hidden: true });
  const save = el('button', { type: 'submit', class: 'btn ink', id: 'editSave', disabled: !!id && !drafts.has(id) }, id ? 'Save' : 'Add server');

  const values = () => ({ id: id || '', name: name.value, cwd: cwd.value, command: command.value, port: port.value.trim(), group: group.value, stopCommand: stopCmd.value, autoStart: auto.checked, autoRestart: again.checked, after, envText: vars.value });
  const changed = () => { if (id) { drafts.set(id, values()); save.disabled = false; undo.hidden = false; } };
  const undo = btn('Undo changes', () => { drafts.delete(id); showTab(); }, { kind: 'quiet', hidden: !drafts.has(id) });
  async function detect(dir) {
    const found = await deck.detect(dir);
    if (!Array.isArray(found) || cwd.value.trim() !== dir) return;
    const use = (f) => { command.value = f.command; port.value = f.port || ''; stopCmd.value = f.stopCommand || ''; changed(); };
    if (!name.value) name.value = dir.split(/[\\/]/).filter(Boolean).pop() || '';
    if (found.length && !command.value) use(found[0]);
    chips.hidden = found.length < 2;
    chips.replaceChildren('Start with', ...found.map((f) => btn(f.kind, () => use(f), { kind: 'small', title: f.command })));
  }
  showAfter();
  return el('form', {
    id: 'editForm', oninput: changed,
    onsubmit: async (e) => {
      e.preventDefault();
      const fail = (m) => { error.textContent = m; error.hidden = false; };
      let r;
      try {
        if (!command.value.trim()) throw new Error('Please write the start command.');
        r = await deck.save({ ...values(), env: parseEnv(vars.value) });
      } catch (x) { fail(x.message); return; }
      if (!r.ok) { fail(r.error); return; }
      servers = r.servers;
      drafts.delete(id);
      toast(!id ? `${name.value.trim()} added.` : alive(id) ? 'Saved. Restart the server to use the changes.' : 'Saved.');
      selected = r.id;
      if (!id) tab = 'log';
      go('server');
    },
  },
  field('Folder', el('div', { class: 'join' }, cwd, btn('Browse', async () => { const dir = await deck.pickFolder(cwd.value); if (dir) { cwd.value = dir; changed(); detect(dir); } }, { id: 'fBrowse' })), chips),
  field('Name', name),
  field('Start command', command, 'Runs in the folder above.'),
  field('Port', port, 'If empty, it is read from the log.'),
  field('Group', group, el('div', {}, el('small', {}, 'A group can be started and stopped together.'),
    el('datalist', { id: 'groups' }, [...new Set(servers.map((x) => x.group).filter(Boolean))].map((g) => el('option', { value: g }))))),
  servers.some((x) => x.id !== id) ? el('div', { class: 'f' }, el('label', { htmlFor: 'fAfter' }, 'Start after'), el('div', {}, picked, el('small', {}, 'Servers that have to be ready first, such as a database.'))) : null,
  field('Stop command', stopCmd, 'Only for servers that run in the background, for example docker compose stop.'),
  field('Environment', vars),
  el('div', { class: 'f' }, el('span'), el('div', {}, el('label', { class: 'tick' }, auto, 'Start when ServerDeck opens'), el('label', { class: 'tick' }, again, 'Restart after a crash'))),
  error,
  el('div', { class: 'end' }, save, id ? undo : btn('Cancel', () => go('server'), { kind: 'quiet' }),
    id ? el('div', { class: 'right' }, btn('Duplicate', () => duplicate(byId(id)), { kind: 'quiet' }), btn('Remove', () => remove(byId(id)), { kind: 'quiet red' })) : null));
}

// ---- pages ----
const pageHead = (title) => el('header', { class: 'page-head' }, el('h2', {}, title));
function renderAdd(values = {}) {
  $('main').replaceChildren(pageHead('Add server'), el('div', { class: 'pane' }, el('div', { class: 'sheet' }, serverForm(values, null))));
  $(values.name ? 'fName' : 'fBrowse').focus();
}
function renderWelcome() {
  const way = (title, text, button) => el('div', {}, el('div', {}, el('b', {}, title), el('p', {}, text)), button);
  $('main').replaceChildren(el('div', { class: 'drag' }), el('section', { class: 'welcome' },
    el('h2', {}, 'No servers yet'),
    el('p', {}, 'Add your projects to start, stop and watch them from this window.'),
    el('div', { class: 'ways' },
      way('Find projects in a folder', 'Detects Node.js, Django, Laravel, Docker and more.', btn('Choose folder', openScan, { kind: 'ink', id: 'welcomeScan' })),
      way('Add a command', 'Anything you would run in a terminal.', btn('Add server', () => go('add'), { id: 'welcomeAdd' })),
      way('Import a list', 'Exported from ServerDeck on another computer.', btn('Choose file', openImport, { id: 'welcomeImport' })),
      way('Connect an AI app', 'Claude, Cursor, Codex and others can manage servers for you.', btn('AI access', () => go('ai'), { id: 'welcomeAi' })))));
}

async function openScan() {
  const dir = await deck.pickFolder();
  if (!dir) return;
  const found = await call(deck.scan(dir));
  if (!Array.isArray(found)) return;
  if (!found.length) toast('No project was found in this folder. Use “Add server” to enter a command yourself.', true);
  else go('found', { dir, found });
}
function renderFound({ dir, found }) {
  const hasList = found.some((f) => f.kind === 'launch.json');
  const boxes = found.map((f) => el('input', { type: 'checkbox', checked: !f.known && (!hasList || f.kind === 'launch.json'), disabled: f.known, onchange: count, 'aria-label': f.name }));
  const free = boxes.filter((b) => !b.disabled);
  const all = el('input', { type: 'checkbox', 'aria-label': 'All', onchange: () => { for (const b of free) b.checked = all.checked; count(); } });
  const add = btn('Add', async () => {
    const r = await call(deck.addMany(found.filter((_, i) => boxes[i].checked)));
    if (!r.ok) return;
    servers = r.servers;
    selected = r.id;
    tab = 'log';
    go('server');
    toast(r.count === 1 ? '1 server added.' : `${r.count} servers added.`);
  }, { kind: 'ink', id: 'scanAdd' });
  function count() {
    const n = free.filter((b) => b.checked).length;
    add.textContent = n === 1 ? 'Add 1 server' : `Add ${n || ''} servers`.replace('  ', ' ');
    add.disabled = !n;
    all.checked = !!n && n === free.length;
    all.indeterminate = !!n && n < free.length;
  }
  count();
  $('main').replaceChildren(pageHead('Projects found'), el('div', { class: 'pane' },
    el('table', { class: 'table', id: 'scanList' },
      el('thead', {}, el('tr', {}, el('th', {}, all), el('th', { class: 'w-name' }, 'Name'), el('th', { class: 'w-kind' }, 'Found as'), el('th', { class: 'w-port' }, 'Port'), el('th', {}, 'Start command'))),
      el('tbody', {}, found.map((f, i) => el('tr', { class: f.known ? 'known' : '', onclick: (e) => { if (e.target !== boxes[i] && !f.known) { boxes[i].checked = !boxes[i].checked; count(); } } },
        el('td', {}, boxes[i]), el('td', { title: f.cwd }, f.name), el('td', { class: 'soft' }, f.known ? 'Already added' : f.kind), el('td', { class: 'soft' }, f.port || ''),
        el('td', { class: 'mono soft', title: f.command }, f.command || 'None yet')))))),
  el('div', { class: 'foot' }, el('span', { title: dir }, dir), btn('Cancel', () => go('server'), { kind: 'quiet' }), add));
}

// ---- the list as a file ----
async function exportServers() {
  const r = await call(deck.exportList());
  if (!r?.ok) return;
  toast(r.count === 1 ? '1 server exported.' : `${r.count} servers exported.`);
  if (r.secrets.length) ask('Check the file before you share it', `Start commands are exported as they are. These look as if they contain a password or key: ${r.secrets.join(', ')}.`, 'OK');
}
async function openImport() {
  const r = await call(deck.importRead());
  if (!r?.ok) return;
  if (r.list.length) go('import', r.list); else toast('This list is empty.', true);
}
function renderImport(list) {
  const boxes = list.map((f) => el('input', { type: 'checkbox', checked: f.found && !f.known, disabled: f.known || !f.possible, onchange: count, 'aria-label': f.name }));
  const free = boxes.filter((b) => !b.disabled);
  const all = el('input', { type: 'checkbox', 'aria-label': 'All', disabled: !free.length, onchange: () => { for (const b of free) b.checked = all.checked; count(); } });
  const add = btn('Add', async () => {
    const r = await call(deck.importAdd(list, list.filter((_, i) => boxes[i].checked).map((f) => f.key)));
    if (!r.ok) return;
    servers = r.servers;
    selected = r.id;
    tab = 'log';
    go('server');
    toast(r.count === 1 ? '1 server added.' : `${r.count} servers added.`);
  }, { kind: 'ink', id: 'importAdd' });
  function count() {
    const n = free.filter((b) => b.checked).length;
    add.textContent = n === 1 ? 'Add 1 server' : `Add ${n || ''} servers`.replace('  ', ' ');
    add.disabled = !n;
    all.checked = !!n && n === free.length;
    all.indeterminate = !!n && n < free.length;
  }
  count();
  const gone = list.filter((f) => !f.found).length;
  const find = async () => {
    const dir = await deck.pickFolder();
    if (!dir) return;
    const r = await call(deck.importLocate(list, dir));
    if (!r.ok || page !== 'import') return;
    const left = r.list.filter((f) => !f.found).length;
    renderImport(r.list);
    toast(left === gone ? 'None of the missing projects is in this folder.' : left ? `${gone - left} found, ${left} still missing.` : 'All folders found.', left === gone);
  };
  $('main').replaceChildren(pageHead('Import list'),
    ...(gone ? [el('div', { class: 'notice' }, el('p', {}, gone === 1 ? '1 folder was not found on this computer.' : `${gone} folders were not found on this computer.`), btn('Locate projects', find, { kind: 'small' }))] : []),
    el('div', { class: 'pane' },
      el('p', { class: 'lead' }, 'Import only lists from people you trust. The commands run on this computer once you start a server.'),
      el('table', { class: 'table', id: 'importTable' },
        el('thead', {}, el('tr', {}, el('th', {}, all), el('th', { class: 'w-name' }, 'Name'), el('th', { class: 'w-dir' }, 'Folder'), el('th', { class: 'w-port' }, 'Port'), el('th', {}, 'Start command'))),
        el('tbody', {}, list.map((f, i) => el('tr', { class: f.known ? 'known' : '', onclick: (e) => { if (e.target !== boxes[i] && !boxes[i].disabled) { boxes[i].checked = !boxes[i].checked; count(); } } },
          el('td', {}, boxes[i]), el('td', { title: f.name }, f.name), el('td', { class: f.found ? 'soft' : 'gone', title: f.cwd }, f.known ? 'Already added' : f.found ? f.cwd : `Not found: ${f.cwd}`), el('td', { class: 'soft' }, f.port || ''),
          el('td', { class: 'mono soft', title: f.command }, f.command || 'None yet')))))),
    el('div', { class: 'foot' }, el('span', {}), btn('Cancel', () => go('server'), { kind: 'quiet' }), add));
}

// ---- memory and CPU ----
const size = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1).replace('.0', '')} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const percent = (c) => (c < 0.05 ? '0%' : c < 10 ? `${c.toFixed(1)}%` : `${Math.round(c)}%`);
const total = (key) => Object.values(usage).reduce((n, u) => n + (u[key] || 0), 0);
function showUse() {
  $('useState').textContent = total('memory') ? size(total('memory')) : '';
  if (page === 'use') renderUse();
  const n = $('use');
  if (!n) return;
  const u = usage[detail.id];
  n.hidden = !u || u.memory === null || !alive(detail.id);
  if (!n.hidden) n.textContent = `${size(u.memory)}${u.cpu === null ? '' : `, ${percent(u.cpu)} CPU`}`;
}
let useOrder = [];
function renderUse() {
  const pane = $('useBody') || el('div', { class: 'pane', id: 'useBody' });
  if (!pane.isConnected) $('main').replaceChildren(pageHead('Memory and CPU'), pane);
  const list = servers.filter((s) => usage[s.id] && alive(s.id));
  // The order stays while the pointer is on the table, so that no row moves away under a click.
  if (!pane.querySelector('tbody:hover') || list.some((s) => !useOrder.includes(s.id))) {
    const value = (s) => usage[s.id][sortBy] ?? -1;
    useOrder = [...list].sort((a, b) => (sortBy === 'name' ? a.name.localeCompare(b.name) : value(b) - value(a))).map((s) => s.id);
  }
  list.sort((a, b) => useOrder.indexOf(a.id) - useOrder.indexOf(b.id));
  if (!list.length) {
    pane.replaceChildren(el('p', { class: 'sum' }, servers.some((s) => alive(s.id)) ? 'Measuring.' : 'Nothing is running. Start a server to see what it uses.'));
    return;
  }
  const focus = pane.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const head = (label, key, cls) => el('th', { class: cls, 'aria-sort': sortBy === key ? (key === 'name' ? 'ascending' : 'descending') : null },
    el('button', { type: 'button', 'data-key': `h${key}`, onclick: () => { sortBy = key; useOrder = []; renderUse(); } }, label));
  const cell = (v, text) => el('td', { class: 'num soft' }, v === null ? '–' : text(v));
  pane.replaceChildren(
    el('p', { class: 'sum' }, 'Your servers use ', el('b', {}, size(total('memory'))), ` of ${size(env.totalMemory)} memory and `, el('b', {}, percent(total('cpu'))), ' of the CPU.'),
    el('table', { class: 'table uses' },
      el('thead', {}, el('tr', {}, head('Server', 'name'), head('Memory', 'memory', 'num'), head('CPU', 'cpu', 'num'), head('Processes', 'processes', 'num'), el('th', { class: 'last' }))),
      el('tbody', {}, list.map((s) => {
        const u = usage[s.id];
        return el('tr', {}, el('td', {}, el('button', { type: 'button', class: 'link', 'data-key': `n${s.id}`, onclick: () => select(s.id) }, s.name)),
          cell(u.memory, size), cell(u.cpu, percent), cell(u.processes, String),
          el('td', { class: 'last' }, btn('Stop', () => stop(s.id), { kind: 'quiet small', 'data-key': `s${s.id}`, 'aria-label': `Stop ${s.name}`, disabled: state(s.id).status === 'stopping' })));
      }))),
    el('p', { class: 'under' }, `Includes every process a server has started.${list.some((s) => usage[s.id].memory === null) ? ' Docker is measured only for servers started with docker compose.' : ''}`));
  if (focus) pane.querySelector(`[data-key="${CSS.escape(focus)}"]`)?.focus();
}

function showAiState() { $('aiState').textContent = ai.on ? 'On' : 'Off'; }
async function renderAi() {
  const r = await deck.ai();
  if (page !== 'ai') return;
  drawAi(r);
}
function drawAi(r) {
  if (r.ok) ai = r;
  showAiState();
  const error = r.ok ? r.problem : r.error;
  const act = async (e, a) => {
    e.currentTarget.disabled = true;
    const x = await (a.connected ? deck.aiDisconnect(a.id) : deck.aiConnect(a.id));
    if (page === 'ai') drawAi(x);
    if (x.after) toast(`${a.name} is connected. ${x.after}`);
  };
  const json = JSON.stringify({ mcpServers: { serverdeck: { type: 'http', url: ai.url, headers: { Authorization: `Bearer ${ai.key}` } } } }, null, 2);
  $('main').replaceChildren(pageHead('AI access'), el('div', { class: 'pane' }, el('div', { class: 'sheet' },
    el('label', { class: 'set' }, el('div', {}, 'Allow AI access', el('small', {}, 'Connected apps can run commands on this computer and share sites. Connect only apps you trust.')),
      el('input', { type: 'checkbox', class: 'switch', id: 'aiOn', role: 'switch', checked: !!ai.on, onchange: async (e) => drawAi(await deck.aiOn(e.target.checked)) })),
    error ? el('p', { class: 'error flat', id: 'aiError', role: 'alert' }, error) : null,
    el('h3', {}, 'Apps on this computer'),
    ai.apps.length ? ai.apps.map((a) => el('div', { class: 'set' }, el('div', {}, a.name, a.connected ? el('small', {}, ai.on ? 'Connected' : 'Connected, but access is off') : null),
      btn(a.connected ? 'Disconnect' : 'Connect', (e) => act(e, a), { 'aria-label': `${a.connected ? 'Disconnect' : 'Connect'} ${a.name}` }))) : el('p', {}, 'No known AI app was found. Turn on access to get the settings for other apps.'),
    el('h3', {}, 'Examples'),
    el('ul', { class: 'asks' }, ['Add all projects in D:\\Projects to ServerDeck.', 'Start the blog and share it with a link.', 'Why does the shop not start?'].map((x) => el('li', {}, `“${x}”`))),
    ...(ai.on ? [el('h3', {}, 'Other apps'),
      el('p', {}, 'Add this to the MCP settings of the app. It contains a secret key. Some apps use serverUrl or httpUrl in place of url.'),
      el('pre', { id: 'aiJson' }, json), el('div', { class: 'tools' }, btn('Copy', () => copy(json, 'Settings copied.')))] : []))));
}

// ---- updates ----
function showUpdates() {
  const u = updates;
  const button = $('updateBtn');
  button.hidden = !['ready', 'manual'].includes(u.status);
  button.querySelector('span').textContent = `Update to ${u.version}`;
  const row = $('versionRow');
  if (!row) return;
  const time = u.checkedAt && new Date(u.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const text = { checking: 'Checking for a new version.', latest: `Up to date. Checked at ${time}.`, manual: `Version ${u.version} is available.`, downloading: `Downloading version ${u.version} (${u.percent}%).`, ready: `Version ${u.version} is ready to install.`, failed: u.error }[u.status];
  const focus = row.contains(document.activeElement);
  row.replaceChildren(el('div', {}, `Version ${env.version}`, text ? el('small', { role: 'status' }, text) : null, el('small', {}, '© 2026 KrazePlanet. All rights reserved.')),
    ...(u.status === 'off' ? [] : [button.hidden ? btn('Check for updates', () => call(deck.updateCheck()), { disabled: ['checking', 'downloading'].includes(u.status) }) : btn(u.status === 'manual' ? 'Open download page' : 'Restart and update', updateNow, { kind: 'ink' })]));
  if (focus) row.querySelector('button')?.focus();
}
async function updateNow() {
  if (updates.status === 'manual') { call(deck.updateNow()); return; }
  const n = servers.filter((s) => alive(s.id)).length;
  if (n && !await ask(`Update to ${updates.version}?`, `ServerDeck closes and opens again. ${n === 1 ? 'The running server stops' : `The ${n} running servers stop`} and then ${n === 1 ? 'starts' : 'start'} again. Shared links end.`, 'Restart and update')) return;
  toast('Installing the new version. ServerDeck opens again in a moment.');
  await call(deck.updateNow());
}

function renderSettings() {
  const toggle = (label, key, hint, id) => el('label', { class: 'set' }, el('div', {}, label, hint ? el('small', {}, hint) : null),
    el('input', { type: 'checkbox', class: 'switch', role: 'switch', id, checked: settings[key], onchange: async (e) => { settings = await deck.settings({ [key]: e.target.checked }); } }));
  $('main').replaceChildren(pageHead('Settings'), el('div', { class: 'pane' }, el('div', { class: 'sheet' },
    el('h3', {}, 'General'),
    el('div', { class: 'set' }, el('div', {}, 'Appearance'), el('div', { class: 'seg', role: 'group', 'aria-label': 'Appearance' }, ['system', 'light', 'dark'].map((t) => el('button', {
      type: 'button', 'aria-pressed': String(settings.theme === t), onclick: async () => { settings = await deck.settings({ theme: t }); renderSettings(); },
    }, t[0].toUpperCase() + t.slice(1))))),
    env.hasTray && env.platform !== 'darwin' ? toggle('Keep running when the window is closed', 'keepInTray', env.platform === 'win32' ? 'ServerDeck stays in the notification area of the taskbar.' : 'ServerDeck stays in the system tray.') : null,
    toggle('Crash notifications', 'notify', 'Shown when the ServerDeck window is not in front.'),
    env.platform !== 'linux' ? toggle('Open at login', 'openAtLogin') : null,
    el('h3', {}, 'Data'),
    el('div', { class: 'set' }, el('div', {}, 'Server list', el('small', {}, 'Export it for another computer. Values of environment variables are left out.')),
      el('div', { class: 'join' }, btn('Import', openImport), btn('Export', exportServers, { disabled: !servers.length }))),
    el('h3', {}, 'About'),
    el('div', { class: 'set', id: 'versionRow' }),
    updates.status !== 'off' ? toggle('Update automatically', 'autoUpdate', 'New versions are installed when you quit ServerDeck.') : null)));
  showUpdates();
}

// ---- wiring ----
$('addBtn').onclick = () => go('add');
$('moreBtn').onclick = async () => run(await deck.menu('app'));
$('updateBtn').onclick = updateNow;
$('useBtn').onclick = () => go('use');
$('aiBtn').onclick = () => go('ai');
$('settingsBtn').onclick = () => go('settings');
$('search').oninput = renderList;
document.querySelectorAll('[data-filter]').forEach((b) => {
  b.onclick = () => {
    filter = b.dataset.filter;
    document.querySelectorAll('[data-filter]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    renderList();
  };
});
$('list').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const all = [...$('list').querySelectorAll('.pick')];
  const next = all[all.indexOf(document.activeElement.closest('.item')?.querySelector('.pick')) + (e.key === 'ArrowDown' ? 1 : -1)];
  if (!next) return;
  e.preventDefault();
  next.focus();
  next.click();
});
$('search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { $('search').value = ''; renderList(); }
  if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); const p = $('list').querySelector('.pick'); p?.focus(); p?.click(); }
});
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || $('askDlg').open) return;
  if (e.key === 'n') { e.preventDefault(); go('add'); }
  if (e.key === 'k') { e.preventDefault(); $('search').select(); }
  if (e.key === 'f' && detail) { e.preventDefault(); if (tab !== 'log') openTab('log'); $('logFind').select(); }
});

// A click counts only if the button is still the same when the mouse is released, so nothing is drawn while it is down.
let pressed = false;
const waiting = new Map();
const draw = (name, fn) => { if (pressed) waiting.set(name, fn); else fn(); };
const released = () => setTimeout(() => { pressed = false; const all = [...waiting.values()]; waiting.clear(); for (const fn of all) fn(); });
addEventListener('pointerdown', () => { pressed = true; }, true);
for (const e of ['pointerup', 'pointercancel', 'dragend']) addEventListener(e, released, true);
addEventListener('blur', (e) => { if (e.target === window) released(); }); // not that of a button, which loses the focus with every click

const drawState = () => draw('state', () => { renderList(); updateHead(); if (page === 'use') renderUse(); });
deck.on('runtime', (data) => { rt = data; drawState(); });
deck.on('updates', (data) => { updates = data; draw('updates', showUpdates); });
deck.on('usage', (data) => { usage = data; draw('usage', showUse); });
deck.on('shares', (data) => { shares = data; drawState(); });
deck.on('wifi', (data) => { wifi = data; drawState(); });
deck.on('servers', (data) => { servers = data; draw('servers', refresh); });
deck.on('note', (text) => toast(text));
deck.on('crash', ({ id, text }) => { if (page !== 'server' || selected !== id) toast(text, true); });
deck.on('logs', (batch) => {
  if (!detail) return;
  const mine = batch.filter(([id]) => id === detail.id).map(([, l]) => l);
  if (detail.ready) addLines(detail, mine); else detail.hold.push(...mine);
});
deck.on('select', (id) => { if (byId(id)) select(id); });
setInterval(() => draw('head', updateHead), 15000);

deck.load().then((d) => {
  servers = d.servers; settings = d.settings; rt = d.runtime; shares = d.shares; wifi = d.wifi; env = d; updates = d.updates; showUpdates(); usage = d.usage; ai.on = d.aiOn;
  document.body.classList.add(d.platform === 'darwin' ? 'mac' : d.platform === 'win32' ? 'win' : 'plain');
  if (d.platform === 'darwin') $('searchKey').textContent = '⌘K';
  showAiState();
  go('server');
  if (d.problem) toast(d.problem, true);
});
