'use strict';
// Crashes, ports in conflict and missing packages
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const makeTmp = require('./tmp');
const http = require('node:http');
const { Engine } = require('../src/core/engine');
const { Store, cleanServer } = require('../src/core/store');
const { quote } = require('../src/core/detect');
const { missing, installAndStart } = require('../src/core/packages');
const { planMove, movePort } = require('../src/core/move');

const WIN = process.platform === 'win32';
const node = quote(process.execPath);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (await fn()) return true; return false; };
const ownPort = () => new Promise((ok) => { const s = http.createServer().listen(0, () => { const { port } = s.address(); s.close(() => ok(port)); }); });

function setup(t) {
  const dir = makeTmp('help');
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), typeof s === 'string' ? s : JSON.stringify(s)); };
  const store = new Store(path.join(dir, 'data', 'servers.json'));
  const engine = new Engine(() => store.servers);
  engine.retryDelays = [50, 50, 50];
  engine.watch(300);
  const crashes = [];
  engine.on('crash', (id, c) => crashes.push(c));
  t.after(async () => { await engine.stopAll(); engine.unwatch(); });
  w('server.js', `const port = Number(process.argv[2] || process.env.PORT);
require('http').createServer((q, r) => { if (q.url === '/die') process.exit(3); r.end('hi'); }).listen(port, () => console.log('ready at http://localhost:' + port + '/'));`);
  return { dir, w, store, engine, crashes, add: (s) => store.put({ name: 'x', cwd: dir, ...s }), st: (s) => engine.snapshot()[s.id] };
}
const get = (port, url = '/') => new Promise((ok) => { http.get({ host: 'localhost', port, path: url, agent: false }, (r) => { r.resume(); ok(true); }).on('error', () => ok(false)); });

test('a crash is reported, and the server starts again only if wanted', async (t) => {
  const { engine, add, st, crashes, store } = setup(t);
  const port = await ownPort();
  const s = add({ command: `${node} server.js ${port}`, port });
  await engine.start(s.id);
  assert.ok(await until(() => st(s).status === 'running'));
  await get(port, '/die');
  assert.ok(await until(() => st(s).status === 'failed'));
  await sleep(400);
  assert.equal(st(s).status, 'failed');
  assert.deepEqual(crashes, [{ retry: null, gaveUp: false }]);

  store.put({ ...s, autoRestart: true });
  await engine.start(s.id);
  assert.ok(await until(() => st(s).status === 'running'));
  await get(port, '/die');
  assert.ok(await until(() => crashes.length === 2 && st(s).status === 'running'));
  assert.deepEqual(crashes[1], { retry: { try: 1, of: 3 } });
  assert.ok(await get(port));
  await engine.stop(s.id);
  await sleep(400);
  assert.equal(st(s).status, 'stopped', 'a stop is no crash');
  assert.equal(crashes.length, 2);
});

test('gives up after three tries, and never repeats a command that cannot work', async (t) => {
  const { engine, add, st, crashes, w } = setup(t);
  // runs long enough to count as running the first time, however busy the computer is, and then ends at once
  w('short.js', `const fs = require('fs'); const again = fs.existsSync('ran'); fs.writeFileSync('ran', ''); setTimeout(() => process.exit(1), again ? 0 : 5000);`);
  const bad = add({ command: 'no-such-program-xyz', autoRestart: true });
  const short = add({ command: `${node} short.js`, autoRestart: true });
  await engine.start(bad.id);
  await engine.start(short.id);
  assert.ok(await until(() => crashes.some((c) => c.gaveUp), 20000));
  assert.equal(engine.runtime(short.id).lines.filter((l) => l.text.startsWith('$ ')).length, 4);
  assert.equal(engine.runtime(bad.id).lines.filter((l) => l.text.startsWith('$ ')).length, 1);
  assert.equal(st(short).retry, null);
});

test('stopping while it waits for the next try', async (t) => {
  const { engine, add, st } = setup(t);
  engine.retryDelays = [600];
  const port = await ownPort();
  const s = add({ command: `${node} server.js ${port}`, port, autoRestart: true });
  await engine.start(s.id);
  assert.ok(await until(() => st(s).status === 'running'));
  await get(port, '/die');
  assert.ok(await until(() => st(s).retry));
  assert.deepEqual(await engine.stop(s.id), { ok: true });
  await sleep(1200);
  assert.equal(st(s).status, 'stopped');
  assert.equal(await get(port), false);
});

test('another port: every kind of command', (t) => {
  const { dir, w } = setup(t);
  const plan = (command, extra) => { const { sure, ...r } = planMove(cleanServer({ name: 'x', cwd: dir, port: 5520, command, ...extra }), 5521); return sure ? (Object.keys(r.env).length ? [r.command, r.env] : r.command) : ['?', r.command, r.env]; };
  assert.equal(plan('python -m http.server 5520 -d D:/a/site-5520'), 'python -m http.server 5521 -d D:/a/site-5520');
  assert.equal(plan('php -S localhost:5520 -t "my site"'), 'php -S localhost:5521 -t "my site"');
  assert.equal(plan('hugo server --port 5520 --baseURL http://localhost:5520/'), 'hugo server --port 5521 --baseURL http://localhost:5521/');
  assert.equal(plan('npm --prefix D:/web run dev -- --port=5520 --strictPort'), 'npm --prefix D:/web run dev -- --port=5521 --strictPort');
  assert.equal(plan('node a.js 15520 5520.5 -p5520'), 'node a.js 15520 5520.5 -p5521');
  assert.equal(plan('docker run -p 5520:5520 img'), 'docker run -p 5521:5520 img');
  assert.equal(plan('python manage.py runserver'), 'python manage.py runserver 5521');
  assert.equal(plan('php artisan serve'), 'php artisan serve --port 5521');
  assert.deepEqual(plan('node server.js', { env: { PORT: '5520', URL: 'http://localhost:5520/x' } }), ['node server.js', { PORT: '5521', URL: 'http://localhost:5521/x' }]);
  assert.deepEqual(plan('go run .'), ['?', 'go run .', { PORT: '5521' }]);

  w('package.json', { scripts: { dev: 'vite', start: 'node s.js', fixed: 'PORT=5520 node s.js', build: 'tsc && next dev', serve: 'http-server dist' } });
  assert.equal(plan('npm run dev'), 'npm run dev -- --port 5521');
  assert.equal(plan('npm run dev -- --host'), 'npm run dev -- --host --port 5521');
  assert.equal(plan('pnpm run build'), 'pnpm run build --port 5521');
  assert.equal(plan('npm run serve'), 'npm run serve -- -p 5521');
  assert.deepEqual(plan('npm start'), ['?', 'npm start', { PORT: '5521' }]);
  assert.throws(() => plan('npm run fixed'), /package\.json/);

  w('compose.yaml', 'ports: ["${WEB:-5520}:80"]');
  assert.deepEqual(plan('docker compose up'), ['docker compose up', { WEB: '5521' }]);
  w('compose.yaml', 'ports: ["5520:80"]');
  assert.throws(() => plan('docker compose up'), /compose\.yaml/);
});

test('two servers with one port run together after a move', async (t) => {
  const { engine, store, add, st } = setup(t);
  const port = await ownPort();
  const a = add({ name: 'a', command: `${node} server.js ${port}`, port });
  const b = add({ name: 'b', command: `${node} server.js ${port}`, port });
  await engine.start(a.id);
  assert.ok(await until(() => st(a).status === 'running'));
  await assert.rejects(movePort(engine, store, a.id), /Stop/);
  assert.equal((await engine.start(b.id)).reason, 'busy');
  const r = await movePort(engine, store, b.id);
  assert.ok(r.sure && r.port !== port);
  assert.deepEqual(await engine.start(b.id), { ok: true });
  assert.ok(await until(() => st(b).status === 'running'));
  assert.ok(await get(port) && await get(r.port));
  assert.equal(new Store(store.file).servers[1].port, r.port, 'saved');
});

test('missing packages are noticed, and only then', (t) => {
  const { dir, w } = setup(t);
  const need = (command, printed, cwd = dir) => missing(cleanServer({ name: 'x', cwd, command }), printed);
  assert.equal(need('node server.js'), null);
  w('web/package.json', { dependencies: { express: '1', '@a/b': '1' }, devDependencies: { vite: '1' } });
  const web = path.join(dir, 'web');
  assert.deepEqual(need('npm run dev', '', web), { dir: web, command: 'npm install', file: 'package.json' });
  assert.equal(need('npm --prefix web run dev').dir, web);
  assert.equal(need('pnpm --dir "web" dev').command, 'pnpm install');
  assert.equal(need('python -m http.server', '', web), null);
  assert.equal(need('npm install && npm start', '', web), null);
  w('web/node_modules/x', '');
  assert.equal(need('npm run dev', '', web), null);
  assert.equal(need('npm run dev', "Error: Cannot find module '@a/b'\n", web).command, 'npm install');
  assert.equal(need('npm run dev', "'vite' is not recognized as an internal", web).command, 'npm install');
  assert.equal(need('npm run dev', "Cannot find module './config'", web), null);
  assert.equal(need('npm run dev', "Cannot find module 'not-listed'", web), null);
  w('mono/package.json', { workspaces: ['a'] }); w('mono/node_modules/x', ''); w('mono/a/package.json', { dependencies: { x: '1' } });
  assert.equal(need('npm run dev', '', path.join(dir, 'mono', 'a')), null);

  w('api/composer.json', { require: { php: '>=8', 'laravel/framework': '1' } }); w('api/public/index.php', '');
  assert.deepEqual(need('php -S localhost:1 -t api/public'), { dir: path.join(dir, 'api'), command: 'composer install', file: 'composer.json' });
  w('api/vendor/autoload.php', '');
  assert.equal(need('php -S localhost:1 -t api/public'), null);

  w('py/requirements.txt', 'flask'); w('py/manage.py', '');
  const py = path.join(dir, 'py');
  assert.equal(need('python manage.py runserver', '', py), null);
  const p = need('python manage.py runserver', "ModuleNotFoundError: No module named 'flask'", py);
  assert.match(p.command, /^python -m venv \.venv && .*python(\.exe)?["']? -m pip install -r requirements\.txt$/);
  assert.match(p.startCommand, /\.venv.* manage\.py runserver$/);
  assert.equal(p.venv, true);
});

test('installs, then starts; a failed or stopped installation says so', async (t) => {
  const { dir, w, engine, store, add, st } = setup(t);
  // A stand-in for npm, so the test needs no internet. It is found first in PATH.
  const bin = path.join(dir, 'bin');
  w('bin/fake.js', `const fs = require('fs'); if (process.argv[2] === 'install') { if (fs.existsSync('slow')) { setInterval(() => {}, 1000); console.log('working'); } else if (fs.existsSync('bad')) { console.error('no network'); process.exit(9); } else fs.mkdirSync('node_modules/dep', { recursive: true }); } else require(process.cwd() + '/s.js');`);
  if (WIN) w('bin/npm.cmd', `@"${process.execPath}" "%~dp0fake.js" %*`); else { w('bin/npm', `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake.js" "$@"`); fs.chmodSync(path.join(bin, 'npm'), 0o755); }
  engine.basePath = bin + path.delimiter + engine.basePath;
  const port = await ownPort();
  w('app/package.json', { dependencies: { dep: '1' } });
  w('app/s.js', `require('http').createServer((q, r) => r.end('x')).listen(${port})`);
  const s = add({ cwd: path.join(dir, 'app'), command: 'npm run dev', port });

  const first = await engine.start(s.id);
  assert.deepEqual([first.reason, first.command, first.file], ['install', 'npm install', 'package.json']);
  assert.equal(st(s).status, 'stopped');

  w('app/slow', '');
  const slow = installAndStart(engine, store, s.id);
  assert.ok(await until(() => engine.runtime(s.id).lines.some((l) => l.text === 'working')));
  assert.equal(st(s).status, 'installing');
  assert.deepEqual(await engine.stop(s.id), { ok: true });
  assert.equal((await slow).ok, false);
  assert.equal(st(s).status, 'stopped');
  fs.rmSync(path.join(dir, 'app', 'slow'));

  w('app/bad', '');
  assert.match((await installAndStart(engine, store, s.id)).error, /exit code 9/);
  assert.equal(st(s).status, 'failed');
  fs.rmSync(path.join(dir, 'app', 'bad'));

  assert.deepEqual(await installAndStart(engine, store, s.id), { ok: true });
  assert.ok(await until(() => st(s).status === 'running'));
  assert.ok(await get(port));
});
