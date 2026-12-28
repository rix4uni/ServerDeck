'use strict';
// Drives the real window: npm run test:app  (or with the path of a built program as argument)
const { _electron } = require('playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ports = require('../src/core/ports');

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'serverdeck app '));
  const project = path.join(base, 'my project');
  fs.mkdirSync(project);
  const port = await new Promise((ok) => { const s = require('node:net').createServer().listen(0, () => { const { port: p } = s.address(); s.close(() => ok(p)); }); });
  fs.writeFileSync(path.join(project, 'server.js'), `require('http').createServer((q, r) => r.end('hi')).listen(${port}, () => console.log('\\x1b[32mready\\x1b[0m http://localhost:${port}/ <b>x</b>'));`);
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: `node server.js --port ${port}` } }));
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(base, f)), { recursive: true }); fs.writeFileSync(path.join(base, f), s); };
  w('dep/package.json', '{"name":"dep","version":"1.0.0"}');
  w('needs/package.json', '{"scripts":{"dev":"node s.js"},"dependencies":{"dep":"file:../dep"}}');
  w('needs/s.js', `require('http').createServer((q, r) => r.end('x')).listen(0, function up() { console.log('http://localhost:' + this.address().port); });`);
  const exe = process.argv[2];
  const home = path.join(base, 'home');
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
  const tunnel = path.join(base, 'tunnel.js');
  fs.writeFileSync(tunnel, `require('fs').writeFileSync(require('path').join(__dirname, 'gate.txt'), process.argv.at(-1));
console.error('https://some-words.trycloudflare.com'); console.error('Registered tunnel connection'); setInterval(() => {}, 1000);`);
  // a page with a new version. The app runs from its source here, so it only tells about it.
  const keys = require('node:crypto').generateKeyPairSync('ed25519');
  const { signList } = require('../src/core/update');
  let offered = '0.0.1';
  const pageServer = require('node:http').createServer((q, r) => r.end(signList({ version: offered, files: { [`${{ win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform]}-other`]: { name: 'x', size: 1, sha512: '0'.repeat(128) } } }, keys.privateKey)));
  await new Promise((ok) => pageServer.listen(0, '127.0.0.1', ok));
  const app = await _electron.launch({
    ...(exe ? { executablePath: path.resolve(exe), args: [] } : { args: [path.join(__dirname, '..')] }),
    env: { ...process.env, SERVERDECK_DATA: path.join(base, 'data'), SERVERDECK_TUNNEL: tunnel, SERVERDECK_HOME: home, SERVERDECK_WIFI: '127.0.0.1', SERVERDECK_UPDATES: JSON.stringify({ page: `http://127.0.0.1:${pageServer.address().port}`, key: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }), NODE_BIN: process.execPath },
  });
  const errors = [];
  try {
    const page = await app.firstWindow();
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.setDefaultTimeout(8000);
    await app.evaluate(({ dialog }, dir) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] }); }, project);

    // the menus belong to the system, so the test chooses an entry by its name
    await app.evaluate(({ Menu }) => {
      Menu.prototype.popup = function popup(o) { const i = this.items.find((x) => x.label === globalThis.choose); if (i?.enabled) i.click(); o.callback(); };
    });
    const menu = async (button, label) => { await app.evaluate((_, l) => { globalThis.choose = l; }, label); await page.click(button); };

    // add by choosing a folder
    await page.click('#welcomeAdd');
    await page.click('#fBrowse');
    await page.waitForFunction(() => document.getElementById('fCommand').value !== '');
    assert.equal(await page.inputValue('#fCommand'), 'npm run dev');
    assert.equal(await page.inputValue('#fName'), 'my project');
    assert.equal(await page.inputValue('#fPort'), String(port));
    await page.fill('#fPort', '99999');
    await page.click('#editSave');
    await page.waitForSelector('#editError:not([hidden])');
    await page.fill('#fPort', String(port));
    await page.click('#editSave');

    // start, log, stop
    await page.click('.tools >> text=Start');
    await page.waitForSelector('.state.running');
    assert.equal(await (await fetch(`http://localhost:${port}/`)).text(), 'hi');
    await page.waitForSelector('.log .c2');
    assert.ok((await page.textContent('.log')).includes('<b>x</b>'), 'the log is shown as text');
    await page.click('.tools >> text=Restart');
    await page.waitForFunction(() => document.querySelectorAll('.log .c2').length === 2);
    await page.waitForSelector('.state.running');

    // memory and CPU
    await page.waitForFunction(() => /^\d+ MB, .*% CPU$/.test(document.getElementById('use')?.textContent), null, { timeout: 15000 });
    await page.click('#useBtn');
    await page.waitForSelector('.uses >> text=my project');
    assert.match(await page.textContent('.sum'), /^Your servers use \d+ MB of [\d.]+ GB memory/);
    await page.click('.uses .link');

    // Never remove the next two "if (!exe)": the finished app ignores the stand-ins. It would use
    // the real Cloudflare and the real Wi-Fi, and write into the settings of the AI apps on this computer.
    // share it with a stand-in for Cloudflare: a visitor needs the code
    if (!exe) {
      await page.click('.tools >> text=Share online');
      await page.waitForSelector('.shared .code');
      const gatePort = Number(fs.readFileSync(path.join(base, 'gate.txt'), 'utf8').match(/:(\d+)$/)[1]);
      const visit = (method, url, body, cookie) => new Promise((ok, no) => require('node:http').request({ port: gatePort, host: '127.0.0.1', method, path: url, headers: { host: 'some-words.trycloudflare.com', ...(cookie ? { cookie } : {}) } }, (r) => { let b = ''; r.on('data', (d) => { b += d; }).on('end', () => ok({ status: r.statusCode, body: b, headers: r.headers })); }).on('error', no).end(body));
      assert.equal((await visit('GET', '/')).status, 401);
      const code = (await page.textContent('.shared .code')).replace(' ', '');
      const cookie = (await visit('POST', '/__serverdeck/unlock', `code=${code}`)).headers['set-cookie'][0].split(';')[0];
      assert.equal((await visit('GET', '/', null, cookie)).body, 'hi');
      await page.waitForSelector('text=Code used once.');
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
      await page.click('.shared >> text=New code');
      await page.waitForSelector('text=Code not used yet.');
      assert.equal((await visit('GET', '/', null, cookie)).status, 401);
      await menu('[aria-label="More actions"]', 'Stop sharing');
      await page.waitForSelector('.shared', { state: 'detached' });
      await assert.rejects(visit('GET', '/'));

      // the same for the Wi-Fi, here played by this computer
      const shot = async (n) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${n}.png`) }); };
      await shot('share-none');
      await page.click('text=Create Wi-Fi link');
      await page.waitForSelector('.way.wifi .shared .code');
      const link = await page.textContent('.way.wifi .value .link');
      assert.match(link, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal((await fetch(link)).status, 401);
      const body = `code=${(await page.textContent('.way.wifi .code')).replace(' ', '')}`;
      await shot('share-wifi');
      const got = await fetch(`${link}/__serverdeck/unlock`, { method: 'POST', body, redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
      assert.equal(await (await fetch(link, { headers: { cookie: got.headers.get('set-cookie').split(';')[0] } })).text(), 'hi');
      await page.waitForSelector('text=Code used once.');
      await page.click('.tools >> text=Share online');
      await page.waitForSelector('.way.online .shared .code');
      await shot('share-both');
      await page.click('.way.online >> text=Stop sharing');
      await page.waitForSelector('.way.online .shared', { state: 'detached' });
      await menu('[aria-label="More actions"]', 'Stop Wi-Fi link');
      await page.waitForSelector('.shared', { state: 'detached' });
      await assert.rejects(fetch(link));
    }

    // an AI app is connected and changes the list while the window is open
    if (!exe) {
      await page.click('#aiBtn');
      if (process.env.SHOT_AI) await page.screenshot({ path: process.env.SHOT_AI });
      await page.click('[aria-label="Connect Cursor"]');
      await page.waitForSelector('[aria-label="Disconnect Cursor"]');
      const conf = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'), 'utf8')).mcpServers.serverdeck;
      const tool = async (name, args) => JSON.parse((await (await fetch(conf.url, { method: 'POST', headers: conf.headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()).result.content[0].text);
      assert.equal((await tool('list_servers', {})).servers[0].status, 'running');
      if (process.env.SHOT_AI2) await page.screenshot({ path: process.env.SHOT_AI2 });
      await page.click('.pick >> text=my project');
      await tool('add_server', { folder: project, name: 'from the AI', command: 'node x.js' });
      await page.waitForSelector('.item >> text=from the AI');
      await tool('remove_server', { server: 'from the AI' });
      await page.waitForSelector('.item >> text=from the AI', { state: 'detached' });
      await page.click('#aiBtn');
      await page.uncheck('#aiOn');
      await page.waitForSelector('text=access is off');
      await assert.rejects(fetch(conf.url));
      await page.click('.pick >> text=my project');
    }

    // changes that are not saved yet survive a look at another page
    await page.click('[role=tab] >> text=Settings');
    await page.fill('#fGroup', 'work');
    await page.click('#settingsBtn');
    await page.click('text=Dark');
    await page.waitForFunction(() => matchMedia('(prefers-color-scheme: dark)').matches || document.querySelector('.seg [aria-pressed=true]').textContent === 'Dark');
    await page.click('.pick >> text=my project');
    assert.equal(await page.inputValue('#fGroup'), 'work');
    await page.click('#editSave');
    await page.waitForSelector('.group >> text=work');
    const saved = JSON.parse(fs.readFileSync(path.join(base, 'data', 'servers.json'), 'utf8'));
    assert.deepEqual([saved.servers[0].group, saved.settings.theme], ['work', 'dark']);

    // a second server on the same port: the app offers to switch
    await menu('[aria-label="More actions"]', 'Duplicate');
    await page.waitForFunction(() => document.getElementById('fName').value === 'my project copy');
    await page.click('#editSave');
    await page.click('.tools >> text=Start');
    await page.click('#askYes');
    await page.waitForSelector('.state.running');
    assert.equal(await page.textContent('#nRun'), '1');
    await page.click('.tools >> text=Stop');
    await page.waitForSelector('.state:not(.running):not(.stopping)');
    assert.ok(!(await ports.listening()).has(port), 'the port is free again');

    // one server waits for another: only the second is started by hand
    {
      fs.writeFileSync(path.join(project, 'db.js'), `setTimeout(() => require('http').createServer((q, r) => r.end('db')).listen(0, function up() { console.log('http://localhost:' + this.address().port); }), 1200);`);
      const db = await page.evaluate((x) => window.deck.save(x), { name: 'db', cwd: project, command: 'node db.js', env: {} });
      const shop = await page.evaluate((x) => window.deck.save(x), { name: 'shop', cwd: project, command: 'node db.js', env: {} });
      await app.evaluate(({ BrowserWindow }, l) => BrowserWindow.getAllWindows()[0].webContents.send('servers', l), shop.servers);
      await page.click('.pick >> text=shop');
      // the window learns something new exactly while the mouse button is down: the click must still count
      const { runtime } = await page.evaluate(() => window.deck.load());
      const news = (data) => app.evaluate(({ BrowserWindow }, d) => BrowserWindow.getAllWindows()[0].webContents.send('runtime', d), data);
      await page.hover('[role=tab] >> text=Settings');
      await page.mouse.down();
      await news({ ...runtime, [shop.id]: { ...runtime[shop.id], status: 'starting' } });
      await page.waitForTimeout(150);
      await page.mouse.up();
      await page.waitForSelector('#fAfter');
      await news(runtime);
      await page.selectOption('#fAfter', { label: 'db' });
      if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'order.png') });
      await page.click('#editSave');
      await page.click('.pick >> text=db');
      await page.click('[role=tab] >> text=Settings');
      assert.ok(!(await page.textContent('#fAfter')).includes('shop'), 'no circle can be chosen');
      await page.click('.pick >> text=shop');
      await page.click('[role=tab] >> text=Log');
      await page.click('.tools >> text=Start');
      await page.waitForSelector('.state >> text=Waiting for db');
      if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'waiting.png') });
      await page.waitForSelector('.state.running');
      assert.equal(await page.evaluate((id) => window.deck.load().then((d) => d.runtime[id].status), db.id), 'running');
      for (const s of [shop, db]) await page.evaluate((id) => window.deck.remove(id), s.id);
      const list = await page.evaluate(() => window.deck.load().then((d) => d.servers));
      await app.evaluate(({ BrowserWindow }, l) => BrowserWindow.getAllWindows()[0].webContents.send('servers', l), list);
      await page.click('.pick >> text=my project copy');
    }

    // on another port both run; a crash while the window is closed gives a message, and the server comes back
    {
      const shot = async (n) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${n}.png`) }); };
      fs.writeFileSync(path.join(project, 'two.js'), `require('http').createServer((q, r) => { if (q.url === '/die') process.exit(3); r.end('two'); }).listen(process.argv[2], () => console.log('up'));`);
      const add = (s) => page.evaluate((x) => window.deck.save(x), { cwd: project, port, env: {}, ...s });
      const dead = await add({ name: 'needs', command: 'npm run dev', cwd: path.join(base, 'needs'), port: null });
      const two = await add({ name: 'two', command: `node two.js ${port}`, autoRestart: true });
      assert.ok(dead.ok && two.ok);
      await app.evaluate(({ BrowserWindow }, list) => BrowserWindow.getAllWindows()[0].webContents.send('servers', list), two.servers);
      await page.click('.tools >> text=Start');
      await page.waitForSelector('.state.running');
      await page.click('.pick >> text=two');
      await page.waitForSelector('.notice >> text=Start on another port');
      await page.click('.tools >> text=Start');
      await page.waitForSelector('#askOther:not([hidden])');
      await shot('port');
      await page.click('#askOther');
      await page.waitForSelector('.state.running');
      const moved = JSON.parse(fs.readFileSync(path.join(base, 'data', 'servers.json'), 'utf8')).servers.find((s) => s.name === 'two');
      assert.ok(moved.port !== port && moved.command === `node two.js ${moved.port}`);
      const die = () => fetch(`http://localhost:${moved.port}/die`).catch(() => {});
      await app.evaluate(({ Tray, Notification, BrowserWindow }) => {
        globalThis.told = [];
        Tray.prototype.displayBalloon = (o) => globalThis.told.push(o.title);
        Notification.prototype.show = function show() { globalThis.told.push(this.title); };
        BrowserWindow.getAllWindows()[0].hide();
      });
      await die();
      await page.waitForSelector('.state >> text=Crashed, starting again');
      await page.waitForSelector('.state.running');
      assert.deepEqual(await app.evaluate(() => globalThis.told), ['two crashed']);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
      await die();
      await page.waitForSelector('text=try 2 of 3');
      await shot('crash');
      await page.click('text=Do not restart');
      await page.waitForFunction(() => document.querySelector('.state').textContent === 'Stopped');

      // missing packages: asked first, then installed (from a folder, without internet)
      await page.click('.pick >> text=needs');
      await page.click('.tools >> text=Start');
      await page.waitForSelector('#askTitle >> text=needs its packages');
      await shot('packages');
      await page.click('#askYes');
      await page.waitForSelector('.state.running', { timeout: 20000 });
      assert.ok(fs.existsSync(path.join(base, 'needs', 'node_modules', 'dep')));
      await shot('installed');
      for (const s of [dead, two]) await page.evaluate((id) => window.deck.remove(id), s.id);
      const list = await page.evaluate(() => window.deck.load().then((d) => d.servers));
      await app.evaluate(({ BrowserWindow }, l) => BrowserWindow.getAllWindows()[0].webContents.send('servers', l), list);
      await page.click('.pick >> text=my project copy');
      await page.click('.tools >> text=Stop').catch(() => {});
    }

    // remove
    await menu('[aria-label="More actions"]', 'Remove…');
    await page.click('#askYes');
    await page.waitForFunction(() => document.getElementById('nAll').textContent === '1');
    assert.equal(JSON.parse(fs.readFileSync(path.join(base, 'data', 'servers.json'), 'utf8')).servers.length, 1);

    // the list goes to "another computer", where the project is in another folder
    {
      const file = path.join(base, 'list.json');
      await app.evaluate(({ dialog }, f) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: f.file });
        dialog.showOpenDialog = async (_w, o) => ({ canceled: false, filePaths: [o.properties[0] === 'openFile' ? f.file : f.base] });
      }, { file, base });
      await page.click('#settingsBtn');
      await page.click('.join >> text=Export');
      await page.waitForSelector('text=1 server exported.');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      data.servers.push({ ...data.servers[0], name: 'moved', folder: 'X:\\old\\my project', command: 'node X:/old/dep/s.js', env: { API_KEY: null } });
      fs.writeFileSync(file, JSON.stringify(data));
      await page.click('.join >> text=Import');
      await page.waitForSelector('#importTable >> text=Already added');
      await page.waitForSelector('#importTable >> text=Not found');
      if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'import.png') });
      await page.click('text=Locate projects');
      await page.waitForSelector('text=All folders found.');
      await page.click('#importAdd');
      await page.waitForSelector('.notice >> text=API_KEY');
      if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, 'imported.png') });
      const got = JSON.parse(fs.readFileSync(path.join(base, 'data', 'servers.json'), 'utf8')).servers.at(-1);
      assert.equal(got.cwd, project);
      assert.ok(got.command.includes('dep/s.js') && !got.command.includes('X:'));
      await page.click('.notice >> text=Fill in');
      assert.equal(await page.inputValue('#fEnv'), 'API_KEY=');
      await page.fill('#fEnv', 'API_KEY=1');
      await page.click('#editSave');
      await page.waitForSelector('.notice', { state: 'detached' });
      await menu('[aria-label="More actions"]', 'Remove…');
      await page.click('#askYes');
      await page.waitForFunction(() => document.getElementById('nAll').textContent === '1');
    }

    if (!exe) {
      const shot = async (n) => { if (process.env.SHOTS) await page.screenshot({ path: path.join(process.env.SHOTS, `${n}.png`) }); };
      await page.click('#settingsBtn');
      await page.click('text=Check for updates');
      await page.waitForSelector('text=Up to date.');
      assert.ok(await page.isHidden('#updateBtn'));
      offered = '99.0.0';
      await page.click('text=Check for updates');
      await page.waitForSelector('#updateBtn >> text=Update to 99.0.0');
      await shot('update');
      await app.evaluate(({ shell }) => { shell.openExternal = async (u) => { globalThis.opened = u; }; });
      await page.click('#updateBtn');
      await page.waitForTimeout(200);
      assert.match(await app.evaluate(() => globalThis.opened), /^http:\/\/127\.0\.0\.1:\d+\/latest$/);
      await page.click('.pick >> text=my project');
    }

    // quitting stops what is running
    await page.click('.tools >> text=Start');
    await page.waitForSelector('.state.running');
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 0 }); });
    const closed = app.waitForEvent('close');
    await app.evaluate(() => { globalThis.choose = 'Quit ServerDeck'; });
    await page.click('#moreBtn').catch(() => {});
    await closed;
    assert.ok(!(await ports.listening()).has(port), 'quitting stops the servers');
    assert.deepEqual(errors, []);
    console.log('App test passed.');
  } catch (e) {
    console.error(e.message, errors);
    console.error('The window shows:', await app.windows()[0]?.innerText('body').catch(() => 'nothing'));
    process.exitCode = 1;
    await app.close().catch(() => {});
  }
  pageServer.close();
  pageServer.closeAllConnections();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
})();
