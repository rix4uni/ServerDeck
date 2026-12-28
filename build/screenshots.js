'use strict';
// Takes the pictures of the README, in dark mode: npm run screenshots -- FOLDER [OUTPUT]
// FOLDER holds the projects (or their .claude/launch.json). ServerDeck opens with a temporary copy of the list
// and starts a few of the servers on this computer. Nothing goes online: the shown links are examples.
const { _electron } = require('playwright-core');
const qrcode = require('qrcode-generator');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { scan } = require('../src/core/detect');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', 'WebDevelopment'));
const out = path.resolve(process.argv[3] || path.join(__dirname, '..', 'docs', 'images'));
const WIDTH = 1180;
const HEIGHT = 760;
const GROUPS = {
  KrazePlanet: ['portfolio', 'academy', 'blog', 'labs', 'krazeplanetlabs', 'kp-login', 'store', 'kzpay', 'kzwarriors'],
  Security: ['scope', 'programs', 'bugbountytips', 'writeup', 'security', 'kzctf', 'burpcollab', 'vapt-dashboard'],
  Websites: ['salon', 'jain-bakery', 'avengers-gym', 'golden-pizza', 'howlifestarted', 'tempmail'],
};
const START = ['scope', 'programs', 'labs', 'writeup', 'security', 'blog', 'jain-bakery', 'howlifestarted', 'kzwarriors', 'tempmail', 'portfolio', 'academy'];
const save = (name, data) => fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(data, 'base64'));
const get = (port) => new Promise((ok) => { http.get({ host: 'localhost', port, path: '/', timeout: 40000 }, (r) => { r.resume(); r.on('end', ok); }).on('error', ok); });

(async () => {
  let n = 9000;
  const found = (await scan(root, async () => n++)).filter((f) => f.kind === 'launch.json');
  if (!found.length) throw new Error(`No .claude/launch.json in ${root}`);
  const list = found.map(({ kind, ...f }) => ({ ...f, id: f.name, group: Object.keys(GROUPS).find((g) => GROUPS[g].includes(f.name)) || '' }));
  Object.assign(list.find((s) => s.id === 'academy'), { after: ['kp-login'], autoRestart: true });

  fs.mkdirSync(out, { recursive: true });
  const base = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'serverdeck-pictures-'));
  const write = (f, text) => { const to = path.join(base, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, text); };
  for (const f of ['.cursor', '.claude', '.codex']) fs.mkdirSync(path.join(base, 'home', f), { recursive: true });
  write('home/.claude.json', '{}');
  write('tunnel.js', `console.error('https://your-link-appears-here.trycloudflare.com'); console.error('Registered tunnel connection'); setInterval(() => {}, 1000);`);

  const open = async (data, servers) => {
    write(`${data}/servers.json`, JSON.stringify({ servers, settings: { theme: 'dark' } }));
    const app = await _electron.launch({ args: [path.join(__dirname, '..')], env: { ...process.env, SERVERDECK_DATA: path.join(base, data), SERVERDECK_TUNNEL: path.join(base, 'tunnel.js'), SERVERDECK_HOME: path.join(base, 'home'), SERVERDECK_WIFI: '127.0.0.1', NODE_BIN: process.execPath } });
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    await app.evaluate(({ BrowserWindow, dialog }, o) => {
      BrowserWindow.getAllWindows()[0].setContentSize(o.w, o.h);
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [o.root] });
      dialog.showMessageBox = async () => ({ response: 0 });
    }, { w: WIDTH, h: HEIGHT, root });
    await page.emulateMedia({ colorScheme: 'dark' });
    const sharp = await page.context().newCDPSession(page);
    const size = (height) => sharp.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height, deviceScaleFactor: 2, mobile: false });
    await size(HEIGHT);
    const shot = async (name, height = HEIGHT) => {
      await size(height);
      await page.evaluate(() => document.getElementById('toasts').replaceChildren());
      await page.mouse.move(700, height - 12);
      await page.waitForTimeout(250);
      save(name, (await sharp.send('Page.captureScreenshot', { format: 'png' })).data);
      await size(HEIGHT);
    };
    return { app, page, shot };
  };
  const quit = async ({ app, page }) => { const end = app.waitForEvent('close'); await page.evaluate(() => { window.deck.quit(); }).catch(() => {}); await end; };

  let now;
  try {
    now = await open('empty', []);
    await now.page.click('#welcomeScan');
    await now.page.waitForSelector('#scanList');
    await now.shot('find-projects');
    await quit(now);

    now = await open('data', list);
    const { app, page, shot } = now;
    const show = async (name, tab) => { await page.click(`.pick >> text="${name}"`); if (tab) await page.click(`[role=tab] >> text=${tab}`); };
    for (const id of START) { await show(id); await page.click('.tools >> text=Start'); }
    const wait = START.length + 1; // academy also starts kp-login
    await page.waitForFunction((c) => document.querySelectorAll('.pick').length && new RegExp(`Running\\s*${c}\\b`).test(document.body.innerText) && !/Starting\n|Waiting\n/.test(document.body.innerText), wait, { timeout: 60000 });
    for (let i = 0; i < 3; i++) await get(list.find((s) => s.id === 'academy').port);
    await page.waitForTimeout(3000); // so that the numbers are those of the running server
    await page.waitForFunction(() => /CPU/.test(document.getElementById('use')?.textContent), null, { timeout: 20000 });
    await shot('servers', 1080);

    await show('academy', 'Settings');
    await shot('server-settings');

    // two of the projects use the same port
    await show('avengers-gym', 'Log');
    await page.click('.tools >> text=Start');
    await page.waitForSelector('#askDlg[open]');
    await shot('port-taken');
    await page.click('#askNo');

    await show('portfolio', 'Share');
    await page.click('[data-key="wifi create"]');
    await page.waitForSelector('.way.wifi .code');
    const door = await page.textContent('.way.wifi .value .link');
    await page.click('[data-key="online create"]');
    await page.waitForSelector('.way.online .code');
    // an example address, not the one of this network
    await page.evaluate(({ url, qr, id }) => { wifi[id] = { ...wifi[id], url, qr }; updateHead(); }, (() => {
      const url = 'http://192.168.1.20:49210'; const q = qrcode(0, 'M'); q.addData(url); q.make();
      const c = q.getModuleCount();
      return { id: 'portfolio', url, qr: Array.from({ length: c }, (_, y) => Array.from({ length: c }, (_, x) => (q.isDark(y, x) ? '1' : '0')).join('')) };
    })());
    await shot('share');

    // what a visitor sees
    const second = app.waitForEvent('window');
    await app.evaluate(({ BrowserWindow }, url) => { new BrowserWindow({ width: 400, height: 700, show: false }).loadURL(url); }, door);
    const visitor = await second;
    await visitor.waitForSelector('#code', { timeout: 8000 });
    await visitor.emulateMedia({ colorScheme: 'dark' });
    const phone = await visitor.context().newCDPSession(visitor);
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 700, deviceScaleFactor: 2, mobile: true });
    save('visitor', (await phone.send('Page.captureScreenshot', { format: 'png' })).data);
    await app.evaluate(({ BrowserWindow }, url) => { for (const w of BrowserWindow.getAllWindows()) if (w.webContents.getURL().startsWith(url)) w.destroy(); }, door);

    await page.click('#useBtn');
    await page.waitForFunction((c) => document.querySelectorAll('.uses tbody tr').length >= c, wait, { timeout: 20000 });
    await shot('memory');
    await page.click('#aiBtn');
    await page.waitForSelector('#aiOn');
    await shot('ai');
    await quit(now);
    console.log(`Saved in ${out}`);
  } catch (e) {
    console.error(e.message);
    console.error('The window shows:', await now?.page.innerText('body').catch(() => 'nothing'));
    process.exitCode = 1;
    if (now) await quit(now).catch(() => {}); // also stops the servers it started
  }
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
