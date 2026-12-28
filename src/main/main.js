'use strict';
const { app, BrowserWindow, Menu, Notification, Tray, clipboard, dialog, ipcMain, nativeImage, nativeTheme, net, shell } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Engine } = require('../core/engine');
const { Shares } = require('../core/share');
const { WifiShares } = require('../core/wifi');
const { Store } = require('../core/store');
const { Updates } = require('../core/update');
const { Usage } = require('../core/usage');
const { scan, detectHere } = require('../core/detect');
const { movePort } = require('../core/move');
const { installAndStart } = require('../core/packages');
const { exportList, readList, locate } = require('../core/transfer');
const ports = require('../core/ports');
const { Clients } = require('../mcp/clients');
const { McpServer } = require('../mcp/server');
const { createTools } = require('../mcp/tools');
const qrcode = require('qrcode-generator');

const MAC = process.platform === 'darwin';
const UI = path.join(__dirname, '..', 'ui');
const UI_URL = pathToFileURL(path.join(UI, 'index.html')).href;

if (process.env.SERVERDECK_DATA) app.setPath('userData', process.env.SERVERDECK_DATA);
app.setAppUserModelId('com.krazeplanet.serverdeck');

let win = null;
let tray = null;
let store;
let engine;
let shares; // links on the internet
let wifi; // links in the same network
let usage;
let updates;
let mcp = null;
let mcpProblem = null;
let clients;
let quitting = false;
let installing = false;

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', showWindow);
  app.whenReady().then(init);
}

/** Apps opened from the macOS Dock or a Linux menu do not get the PATH of the user's terminal. */
function terminalPath() {
  if (process.platform === 'win32') return Promise.resolve(process.env.Path || process.env.PATH);
  return new Promise((resolve) => {
    execFile(process.env.SHELL || '/bin/sh', ['-ilc', 'printf "\\n__PATH__%s__END__\\n" "$PATH"'], { timeout: 6000 }, (_e, out) => {
      resolve((String(out || '').match(/__PATH__(.*)__END__/) || [])[1] || process.env.PATH);
    });
  });
}

async function init() {
  store = new Store(path.join(app.getPath('userData'), 'servers.json'));
  engine = new Engine(() => store.servers, { basePath: await terminalPath() });

  const testTunnel = app.isPackaged ? undefined : process.env.SERVERDECK_TUNNEL;
  shares = new Shares(engine, path.join(app.getPath('userData'), 'tunnel'), { bin: testTunnel });
  await shares.endLeftovers();
  shares.on('change', () => { send('shares', shareList(shares)); updateTray(); });
  const testWifi = app.isPackaged ? undefined : process.env.SERVERDECK_WIFI;
  wifi = new WifiShares(engine, testWifi ? { find: async () => ({ address: testWifi, netmask: '255.0.0.0' }), has: () => true } : {});
  wifi.on('change', () => { send('wifi', shareList(wifi)); updateTray(); });

  nativeTheme.themeSource = store.settings.theme;
  nativeTheme.on('updated', () => {
    if (!win || win.isDestroyed()) return;
    win.setBackgroundColor(colors().main);
    if (process.platform === 'win32') win.setTitleBarOverlay(colors().overlay);
  });

  let queued = false;
  engine.on('change', () => {
    if (queued) return;
    queued = true;
    setTimeout(() => { queued = false; send('runtime', engine.snapshot()); updateTray(); }, 40);
  });
  let logs = [];
  engine.on('log', (id, line) => {
    if (!logs.length) setTimeout(() => { send('logs', logs); logs = []; }, 80);
    logs.push([id, line]);
  });

  engine.on('crash', tellCrash);
  usage = new Usage(engine);
  usage.on('change', () => send('usage', usage.snapshot()));

  const testUpdates = app.isPackaged ? undefined : process.env.SERVERDECK_UPDATES;
  updates = new Updates({
    config: testUpdates ? JSON.parse(testUpdates) : app.isPackaged ? require('../../package.json').updates : null,
    version: app.getVersion(), dir: path.join(app.getPath('userData'), 'updates'), get: (url, options) => net.fetch(url, options),
  });
  updates.on('change', () => send('updates', updates.state));

  if (!MAC) Menu.setApplicationMenu(null);
  registerApi();
  createTray();
  createWindow(process.argv.includes('--hidden') && !!tray);
  clients = new Clients({
    url: () => `http://127.0.0.1:${store.ai.port}/mcp`, key: () => store.ai.key, basePath: engine.basePath, bridge,
    ...(testHome ? { home: testHome, appData: path.join(testHome, 'Roaming'), localAppData: path.join(testHome, 'Local') } : {}),
  });
  usage.follow(() => !!win && !win.isDestroyed() && win.isVisible() && !win.isMinimized());
  if (store.ai.on) await startMcp();
  engine.watch();
  const before = resumed();
  engine.startMany(store.servers.filter((s) => (s.autoStart || before.includes(s.id)) && s.command).map((s) => s.id), { anyway: true });
  updates.follow(() => store.settings.autoUpdate);
}

// ---- updates ----
const resumeFile = () => path.join(app.getPath('userData'), 'resume.json');
/** The servers that ran before an update, once */
function resumed() {
  try {
    const ids = JSON.parse(fs.readFileSync(resumeFile(), 'utf8'));
    fs.rmSync(resumeFile());
    return Array.isArray(ids) ? ids : [];
  } catch { return []; }
}
async function updateNow() {
  if (updates.state.status === 'manual') { await shell.openExternal(`${updates.page}/latest`); return { ok: true }; }
  if (quitting || installing) return { ok: true };
  installing = true;
  try { await updates.prepare(); } catch (e) { installing = false; throw e; }
  fs.writeFileSync(resumeFile(), JSON.stringify(store.servers.filter((s) => engine.isAlive(s.id) && !engine.runtime(s.id).background).map((s) => s.id)));
  shutDown({ install: true, restart: true });
  return { ok: true };
}

/** In the window when somebody looks at it, otherwise as a message of the system. */
function tellCrash(id, { retry, gaveUp }) {
  const s = store.servers.find((x) => x.id === id);
  if (!s || quitting || (retry && retry.try > 1)) return;
  const title = `${s.name} crashed`;
  const body = retry ? 'ServerDeck starts it again.' : gaveUp ? 'ServerDeck tried to start it again, without success.' : engine.runtime(id).error;
  if (win && win.isVisible() && win.isFocused()) { send('crash', { id, text: `${title}. ${body}` }); return; }
  if (!store.settings.notify) return;
  const open = () => { showWindow(); send('select', id); };
  // Windows shows normal notifications only for installed programs, those of the tray icon always.
  if (process.platform === 'win32' && tray) {
    tray.removeAllListeners('balloon-click');
    tray.once('balloon-click', open);
    tray.displayBalloon({ title, content: body, icon: nativeImage.createFromPath(path.join(UI, 'icon.png')).resize({ width: 64, height: 64 }), iconType: 'custom', respectQuietTime: true });
  } else if (Notification.isSupported()) {
    const n = new Notification({ title, body });
    n.on('click', open);
    n.show();
  }
}

// ---- AI access ----
const testHome = app.isPackaged ? undefined : process.env.SERVERDECK_HOME;

async function startMcp() {
  if (mcp) return;
  mcpProblem = null;
  if (!store.ai.port) { store.ai.port = await ports.freePort(new Set(store.servers.map((s) => s.port)), 7391); store.save(); }
  const tools = createTools({ store, engine, shares, wifi, usage, changed: listChanged, note: (text) => send('note', text) });
  const server = new McpServer(tools, { version: app.getVersion(), key: store.ai.key });
  try {
    await server.listen(store.ai.port);
    mcp = server;
  } catch (e) { mcpProblem = e.code === 'EADDRINUSE' ? `Another program uses port ${store.ai.port}, so AI apps cannot reach ServerDeck. Close that program and switch this on again.` : e.message; }
}
async function setMcp(on) {
  store.ai.on = on;
  store.save();
  if (on) await startMcp(); else if (mcp) { const s = mcp; mcp = null; await s.close(); }
}
function listChanged() { send('servers', store.servers); engine.emit('change'); engine.pollSoon(); }

/** How an AI app starts src/mcp/stdio.js. It is copied, because programs outside cannot look into the app. */
function bridge() {
  const file = path.join(app.getPath('userData'), 'serverdeck-mcp.js');
  fs.writeFileSync(file, fs.readFileSync(path.join(__dirname, '..', 'mcp', 'stdio.js')));
  // The portable .exe and the AppImage live in a folder that changes, so they need Node.js.
  if (!app.isPackaged || process.env.PORTABLE_EXECUTABLE_FILE || process.env.APPIMAGE) return ['node', [file], {}];
  return [process.execPath, [file], { ELECTRON_RUN_AS_NODE: '1' }];
}
function aiState() { return { ok: true, on: !!mcp, problem: mcpProblem, url: `http://127.0.0.1:${store.ai.port}/mcp`, key: store.ai.key, apps: clients.list() }; }

const qrOf = new Map(); // address -> rows of the QR code
function shareList(from) {
  const all = from.snapshot();
  for (const s of Object.values(all)) {
    if (!s.url) continue;
    if (!qrOf.has(s.url)) {
      const q = qrcode(0, 'M');
      q.addData(s.url);
      q.make();
      const n = q.getModuleCount();
      qrOf.set(s.url, Array.from({ length: n }, (_, y) => Array.from({ length: n }, (__, x) => (q.isDark(y, x) ? '1' : '0')).join('')));
    }
    s.qr = qrOf.get(s.url);
  }
  return all;
}

function send(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }

// The same values as --main and --soft in style.css
function colors() {
  const [main, symbolColor] = nativeTheme.shouldUseDarkColors ? ['#26272b', '#b0b2ba'] : ['#ffffff', '#51535b'];
  return { main, overlay: { color: main, symbolColor, height: 40 } };
}

/** Shows a menu of the system and tells the window what was chosen. */
function popup(kind, id) {
  const s = store.servers.find((x) => x.id === id);
  if (kind === 'server' && !s) return null;
  return new Promise((resolve) => {
    let chosen = null;
    const item = (label, command, props = {}) => ({ label, click: () => { chosen = command; }, ...props });
    const line = { type: 'separator' };
    const status = s && engine.runtime(id).status;
    const running = status === 'running';
    const template = kind === 'server' ? [
      engine.isAlive(id) ? item('Stop', 'stop', { enabled: status !== 'stopping' }) : item('Start', 'start'),
      item('Restart', 'restart', { enabled: running && !engine.runtime(id).background }),
      line,
      item('Open in browser', 'open', { enabled: running && !!engine.portNow(s) }),
      item('Copy address', 'copyAddress', { enabled: !!engine.portNow(s) }),
      shares.map.has(id) ? item('Stop sharing', 'unshare') : item('Share online', 'share', { enabled: running }),
      wifi.map.has(id) ? item('Stop Wi-Fi link', 'unwifi') : item('Share on the Wi-Fi', 'wifi', { enabled: running }),
      line,
      item('Open folder', 'folder'),
      item('Settings', 'settings'),
      item('Duplicate', 'duplicate'),
      line,
      item('Remove…', 'remove'),
    ] : [
      item('Add server…', 'add', { accelerator: 'CmdOrCtrl+N', registerAccelerator: false }),
      item('Find projects in a folder…', 'find'),
      line,
      item('Import list…', 'import'),
      item('Export list…', 'export', { enabled: store.servers.length > 0 }),
      line,
      item('Start all', 'startAll', { enabled: store.servers.some((x) => x.command && !engine.isAlive(x.id)) }),
      item('Stop all', 'stopAll', { enabled: store.servers.some((x) => engine.isAlive(x.id)) }),
      line,
      item('Quit ServerDeck', 'quit'),
    ];
    Menu.buildFromTemplate(template).popup({ window: win, callback: () => setTimeout(() => resolve(chosen), 0) });
  });
}

function createWindow(hidden) {
  win = new BrowserWindow({
    width: 1180, height: 780, minWidth: 820, minHeight: 500, show: false,
    ...(MAC ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 16, y: 17 } } : process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: colors().overlay } : {}),
    title: 'ServerDeck', backgroundColor: colors().main, icon: path.join(UI, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.loadURL(UI_URL);
  if (!hidden) win.once('ready-to-show', () => win.show());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_w, _p, done) => done(false));
  for (const e of ['show', 'restore']) win.on(e, () => usage.soon());
  win.on('close', (e) => {
    if (quitting) return;
    if (MAC || (tray && store.settings.keepInTray)) { e.preventDefault(); win.hide(); return; }
    e.preventDefault();
    quit();
  });
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  try {
    const size = MAC ? 18 : process.platform === 'win32' ? 16 : 22;
    const image = nativeImage.createFromPath(path.join(UI, 'icon.png')).resize({ width: size, height: size, quality: 'best' });
    tray = new Tray(image);
    tray.on('click', () => { if (!MAC) showWindow(); });
    updateTray();
  } catch { tray = null; } // some Linux desktops have no tray
}

function updateTray() {
  if (!tray || quitting) return;
  const running = store.servers.filter((s) => engine.isAlive(s.id));
  const shared = new Set([...shares.map.keys(), ...wifi.map.keys()]).size;
  const label = running.length ? `${running.length} running${shared ? `, ${shared} shared` : ''}` : 'Nothing running';
  tray.setToolTip(`ServerDeck: ${label}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open ServerDeck', click: showWindow },
    { type: 'separator' },
    { label, enabled: false },
    ...running.slice(0, 15).map((s) => ({ label: s.name.replace(/&/g, '&&'), click: () => { showWindow(); send('select', s.id); } })),
    { label: 'Stop sharing', enabled: shared > 0, click: endShares },
    { label: 'Stop all', enabled: running.length > 0, click: stopEverything },
    { type: 'separator' },
    { label: 'Quit', click: quit },
  ]));
}

function endShares(id) { for (const x of [shares, wifi]) if (typeof id === 'string') x.stop(id); else x.stopAll(); }
function stopEverything() { endShares(); return engine.stopAll(); }

async function quit() {
  if (quitting) return;
  const mine = store.servers.filter((s) => engine.isAlive(s.id) && !engine.runtime(s.id).background);
  if (mine.length) {
    showWindow();
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', buttons: ['Stop servers and quit', 'Cancel'], defaultId: 0, cancelId: 1, noLink: true,
      message: mine.length === 1 ? `“${mine[0].name}” is still running.` : `${mine.length} servers are still running.`,
      detail: 'Quitting ServerDeck stops them.',
    });
    if (response !== 0) return;
  }
  let install = false;
  if (updates.state.status === 'ready' && store.settings.autoUpdate && !installing && !quitting) {
    installing = true;
    try { await updates.prepare(); install = true; } catch { /* the next start tries again */ }
  }
  shutDown({ install });
}

async function shutDown({ install = false, restart = false } = {}) {
  if (quitting) return;
  quitting = true;
  engine.unwatch();
  endShares();
  usage.close();
  updates.close();
  if (mcp) mcp.close();
  await Promise.race([engine.stopAll({ background: false }), new Promise((r) => setTimeout(r, 70000))]);
  if (tray) tray.destroy();
  if (install) { app.releaseSingleInstanceLock(); updates.finish(restart); }
  app.exit(0);
}

app.on('before-quit', (e) => {
  if (quitting || !engine) return;
  e.preventDefault();
  quit();
});
app.on('activate', showWindow);
app.on('window-all-closed', () => {});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { if (engine) shutDown(); else app.exit(0); });

function loginSettings(on) {
  if (process.platform === 'linux' || !app.isPackaged) return;
  app.setLoginItemSettings({
    openAtLogin: on,
    // the portable .exe unpacks itself to a temporary folder, so the original file must be registered
    ...(process.env.PORTABLE_EXECUTABLE_FILE ? { path: process.env.PORTABLE_EXECUTABLE_FILE } : {}),
    args: ['--hidden'],
  });
}

function registerApi() {
  const handle = (name, fn) => ipcMain.handle(name, async (event, ...args) => {
    if (!win || event.sender !== win.webContents || event.senderFrame?.url.split(/[?#]/)[0] !== UI_URL) throw new Error('Not allowed');
    try { return await fn(...args); } catch (e) { return { ok: false, error: e.message }; }
  });
  const changed = () => { engine.emit('change'); engine.pollSoon(); return store.servers; };
  const find = (id) => {
    const s = store.servers.find((x) => x.id === id);
    if (!s) throw new Error('This server no longer exists.');
    return s;
  };
  const nextPort = () => {
    const taken = new Set(store.servers.map((s) => s.port));
    return async (from) => { const p = await ports.freePort(taken, from); taken.add(p); return p; };
  };

  handle('load', () => ({
    servers: store.servers, settings: store.settings, runtime: engine.snapshot(), shares: shareList(shares), wifi: shareList(wifi), problem: store.problem, updates: updates.state, usage: usage.snapshot(), totalMemory: os.totalmem(),
    aiOn: !!mcp, version: app.getVersion(), hasTray: !!tray, platform: process.platform,
  }));
  handle('start', (id, anyway) => engine.start(id, { anyway: anyway === true }));
  handle('startMany', async (ids) => [...await engine.startMany(ids.map(String))]);
  handle('movePort', async (id) => { const r = await movePort(engine, store, id); changed(); return { ...r, servers: store.servers }; });
  handle('installPackages', async (id) => { find(id); const r = await installAndStart(engine, store, id); listChanged(); return r; });
  const door = (kind) => (kind === 'wifi' ? wifi : shares);
  handle('stop', (id) => { endShares(String(id)); return engine.stop(id); });
  handle('share', (id, kind) => { find(id); return door(kind).start(id); });
  handle('unshare', (id, kind) => door(kind).stop(id));
  handle('newCode', (id, kind) => door(kind).renew(id));
  handle('installTunnel', async () => { await shares.install(); return { ok: true }; });
  handle('restart', (id) => { find(id); return engine.restart(id); });
  handle('stopAll', stopEverything);
  handle('log', (id) => { find(id); return engine.runtime(id).lines; });
  handle('clearLog', (id) => { find(id); engine.clearLog(id); });
  handle('portOwner', (port) => ports.ownerOf(Number(port)));
  handle('freePort', (port, pid) => engine.freePort(Number(port), Number(pid)));

  handle('save', (server) => { const s = store.put(server); changed(); return { ok: true, id: s.id, servers: store.servers }; });
  handle('addMany', (list) => { const added = store.addMany(list); changed(); return { ok: true, count: added.length, id: added[0]?.id, servers: store.servers }; });
  handle('remove', async (id) => {
    find(id);
    endShares(id);
    const res = await engine.stop(id);
    if (!res.ok) return res;
    store.remove(id);
    engine.rt.delete(id);
    changed();
    return { ok: true, servers: store.servers };
  });

  handle('pickFolder', async (current) => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], ...(current ? { defaultPath: String(current) } : {}) });
    return r.canceled ? null : r.filePaths[0];
  });
  handle('detect', (dir) => detectHere(String(dir), nextPort()));
  handle('scan', async (dir) => {
    const have = new Set(store.servers.map((s) => `${path.resolve(s.cwd)}\n${s.command}`));
    const names = new Set(store.servers.map((s) => `${s.name}\n${path.resolve(s.cwd)}`));
    return (await scan(String(dir), nextPort())).map((f) => ({
      ...f, known: have.has(`${path.resolve(f.cwd)}\n${f.command}`) || names.has(`${f.name}\n${path.resolve(f.cwd)}`),
    }));
  });

  handle('exportList', async () => {
    const r = await dialog.showSaveDialog(win, { defaultPath: path.join(app.getPath('documents'), 'serverdeck-list.json'), filters: [{ name: 'ServerDeck list', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    const { text, secrets } = exportList(store.servers);
    fs.writeFileSync(r.filePath, text);
    return { ok: true, count: store.servers.length, secrets };
  });
  // Marks what is here already, so that nothing comes in twice.
  const same = (f) => store.servers.find((s) => path.resolve(s.cwd) === path.resolve(f.cwd) && (s.command === f.command || s.name === f.name));
  const marked = (list) => ({ ok: true, list: list.map((f) => ({ ...f, known: f.found && !!same(f) })) });
  handle('importRead', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'ServerDeck list', extensions: ['json'] }] });
    if (r.canceled) return null;
    if (fs.statSync(r.filePaths[0]).size > 5e6) throw new Error('This file is not a server list from ServerDeck.');
    return marked(readList(fs.readFileSync(r.filePaths[0], 'utf8')));
  });
  handle('importLocate', (list, dir) => marked(locate(list, String(dir))));
  handle('importAdd', (list, chosen) => {
    const known = new Map(list.filter((f) => f.known).map((f) => [f.key, same(f)?.id]));
    const added = store.addList(list.filter((f) => chosen.includes(f.key) && !f.known), known);
    changed();
    return { ok: true, count: added.length, id: added[0]?.id, servers: store.servers };
  });

  handle('openUrl', async (url) => {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Only web addresses can be opened.');
    await shell.openExternal(u.href);
  });
  handle('openFolder', async (id) => { const err = await shell.openPath(find(id).cwd); return err ? { ok: false, error: err } : { ok: true }; });
  handle('copy', (text) => clipboard.writeText(String(text)));
  handle('settings', (patch) => {
    store.setSettings(patch);
    nativeTheme.themeSource = store.settings.theme;
    if ('openAtLogin' in patch) loginSettings(store.settings.openAtLogin);
    return store.settings;
  });
  handle('quit', () => { quit(); });
  handle('updateCheck', () => updates.check());
  handle('updateNow', updateNow);

  handle('menu', (kind, id) => popup(kind, id));
  handle('ai', () => aiState());
  handle('aiOn', async (on) => { await setMcp(on === true); return aiState(); });
  handle('aiConnect', async (id) => {
    await setMcp(true);
    if (mcpProblem) throw new Error(mcpProblem);
    const after = await clients.connect(String(id));
    return { ...aiState(), after };
  });
  handle('aiDisconnect', async (id) => { await clients.disconnect(String(id)); return aiState(); });
}
