'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeTmp = require('./tmp');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { Engine } = require('../src/core/engine');
const { Store, cleanServer } = require('../src/core/store');
const { scan, quote, looseJson, composePort } = require('../src/core/detect');
const ports = require('../src/core/ports');

const tmp = () => makeTmp('test');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await fn()) return true;
  return false;
};
// Given by the system, so tests that run at the same time never share one.
const ownPort = () => new Promise((ok) => { const s = http.createServer().listen(0, () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const node = quote(process.execPath);
const SERVER_JS = `
const http = require('http');
const port = Number(process.argv[2]);
http.createServer((q, r) => r.end(process.env.HELLO || 'hi')).listen(port, () => console.log('ready at http://localhost:' + port + '/'));
`;

function setup(t, list) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'server.js'), SERVER_JS);
  const servers = list.map((s) => cleanServer({ cwd: dir, ...s }));
  const engine = new Engine(() => servers);
  engine.watch(500);
  t.after(async () => { await engine.stopAll(); engine.unwatch(); });
  return { engine, servers, dir, status: (i) => engine.snapshot()[servers[i].id] };
}
const get = (port) => new Promise((resolve, reject) => {
  http.get({ host: 'localhost', port, agent: false }, (r) => { let b = ''; r.on('data', (d) => { b += d; }).on('end', () => resolve(b)); }).on('error', reject);
});

test('starts, answers with its variables, stops and frees the port', async (t) => {
  const port = await ownPort();
  const { engine, servers, status } = setup(t, [{ name: 'a', command: `${node} server.js ${port}`, port, env: { HELLO: 'from env' } }]);
  assert.deepEqual(await engine.start(servers[0].id), { ok: true });
  assert.ok(await until(() => status(0).status === 'running'));
  assert.equal(await get(port), 'from env');
  assert.deepEqual(await engine.stop(servers[0].id), { ok: true });
  assert.equal(status(0).status, 'stopped');
  await assert.rejects(get(port));
});

test('stopping ends grandchildren too', async (t) => {
  const port = await ownPort();
  const { engine, servers, status, dir } = setup(t, [{ name: 'a', command: `${node} parent.js`, port }]);
  fs.writeFileSync(path.join(dir, 'parent.js'), `require('child_process').spawn(process.execPath, ['server.js', '${port}'], { stdio: 'inherit' }); setInterval(() => {}, 1000);`);
  await engine.start(servers[0].id);
  assert.ok(await until(() => status(0).status === 'running'));
  await engine.stop(servers[0].id);
  assert.ok(await engine.waitPortFree(port, 3000));
});

test('finds the port in the output when none is set, or another one is used', async (t) => {
  const [port, real, saved] = [await ownPort(), await ownPort(), await ownPort()];
  const { engine, servers, status } = setup(t, [
    { name: 'no port', command: `${node} server.js ${port}` },
    { name: 'other port', command: `${node} server.js ${real}`, port: saved },
  ]);
  await engine.start(servers[0].id);
  await engine.start(servers[1].id);
  assert.ok(await until(() => status(0).status === 'running' && status(0).port === port));
  assert.ok(await until(() => status(1).status === 'running' && status(1).port === real), engine.runtime(servers[1].id).lines.map((l) => l.text).join('\n'));
});

test('two servers on one port: the second is refused and names the first', async (t) => {
  const port = await ownPort();
  const command = `${node} server.js ${port}`;
  const { engine, servers, status } = setup(t, [{ name: 'a', command, port }, { name: 'b', command, port }]);
  await engine.start(servers[0].id);
  await until(() => status(0).status === 'running');
  const res = await engine.start(servers[1].id);
  assert.equal(res.reason, 'busy');
  assert.equal(res.by, servers[0].id);
  assert.ok(await until(() => status(1).busy?.by === servers[0].id));
});

test('a program from outside is named and can be ended, only with the right pid', async (t) => {
  const port = await ownPort();
  const { engine, servers, dir } = setup(t, [{ name: 'a', command: `${node} server.js ${port}`, port }]);
  const outside = spawn(process.execPath, ['server.js', String(port)], { cwd: dir, stdio: 'ignore' });
  t.after(() => outside.kill());
  await until(async () => (await ports.listening()).has(port));
  const res = await engine.start(servers[0].id);
  assert.equal(res.reason, 'busy');
  assert.equal(res.owner.pid, outside.pid);
  assert.match(res.owner.name, /node/i);
  assert.equal((await engine.freePort(port, outside.pid + 1)).ok, false);
  assert.deepEqual(await engine.freePort(port, outside.pid), { ok: true });
  assert.deepEqual(await engine.start(servers[0].id), { ok: true });
});

test('a wrong command fails with a reason, a missing folder too', async (t) => {
  const { engine, servers, status } = setup(t, [
    { name: 'a', command: 'no-such-program-xyz' },
    { name: 'b', command: 'node x', cwd: path.join(os.tmpdir(), 'not-there-xyz') },
  ]);
  await engine.start(servers[0].id);
  assert.ok(await until(() => status(0).status === 'failed'));
  assert.ok(engine.runtime(servers[0].id).lines.some((l) => /no-such-program-xyz/.test(l.text) && l.kind === 'err'));
  assert.match((await engine.start(servers[1].id)).error, /Folder not found/);
});

test('restart, double start and stop while starting', async (t) => {
  const port = await ownPort();
  const { engine, servers, status } = setup(t, [{ name: 'a', command: `${node} server.js ${port}`, port }]);
  const id = servers[0].id;
  await Promise.all([engine.start(id), engine.start(id)]);
  assert.equal(engine.runtime(id).lines.filter((l) => l.text.startsWith('$ ')).length, 1);
  assert.ok(await until(() => status(0).status === 'running'));
  assert.deepEqual(await engine.restart(id), { ok: true });
  assert.ok(await until(() => status(0).status === 'running'));
  await engine.stop(id);
  const starting = engine.start(id);
  await engine.stop(id);
  await starting;
  await sleep(1000);
  assert.equal(status(0).status, 'stopped');
  assert.ok(await engine.waitPortFree(port, 2000));
});

test('the stop command runs before the program is ended', async (t) => {
  const { engine, servers, dir, status } = setup(t, [{ name: 'a', command: `${node} -e "setInterval(()=>{},1000)"`, stopCommand: `${node} -e "require('fs').writeFileSync('stopped.txt','x')"` }]);
  await engine.start(servers[0].id);
  assert.ok(await until(() => status(0).status === 'running'));
  assert.deepEqual(await engine.stop(servers[0].id), { ok: true });
  assert.ok(fs.existsSync(path.join(dir, 'stopped.txt')));
});

test('quoted arguments reach the program unchanged', () => {
  const args = ['plain', 'with space', 'D:/a b/c', 'x=1&y=2', 'quo"te', 'C:\\dir with space\\', '(a)'];
  const cmd = [node, '-e', quote('console.log(JSON.stringify(process.argv.slice(1)))'), '--', ...args.map((a) => quote(a))].join(' ');
  assert.deepEqual(JSON.parse(execFileSync(cmd, { shell: true, encoding: 'utf8' })), args);
});

test('system tables are read correctly', () => {
  const win = ports.parseNetstat('  TCP    0.0.0.0:135   0.0.0.0:0   ABHÖREN   1044\r\n  TCP    [::1]:8000   [::]:0   LISTENING   77\r\n  TCP    127.0.0.1:5000   127.0.0.1:61000   ESTABLISHED   9\r\n  UDP    0.0.0.0:53   *:*   12');
  assert.deepEqual([...win], [[135, 1044], [8000, 77]]);
  assert.deepEqual([...ports.parseLsof('p501\nf12\nn*:3000\nf13\nn[::1]:3001\np9\nf1\nn127.0.0.1:22\n')], [[3000, 501], [3001, 501], [22, 9]]);
  const linux = '  sl  local_address rem_address   st tx rx tr tm retr uid timeout inode\n 0: 0100007F:1F90 00000000:0000 0A 00:00 00:00 00 1000 0 4242 1\n 1: 0100007F:0050 0100007F:9999 01 00:00 00:00 00 1000 0 77 1';
  assert.deepEqual([...ports.parseProcNet(linux).keys()], [8080]);
});

test('scan finds launch.json entries and projects', async () => {
  const root = tmp();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
  w('.claude/launch.json', '{ // note\n "configurations": [{"name":"site","runtimeExecutable":"python","runtimeArgs":["-m","http.server","5510","-d","Jain Bakery"],"port":5510,"url":"http://x//y"},{"name":"dash","url":"http://localhost:5670","port":5670},]}');
  w('web/package.json', '{"scripts":{"dev":"next dev -p 4010"}}'); w('web/pnpm-lock.yaml', '');
  w('api/manage.py', ''); w('site/index.html', ''); w('site/blog/index.html', ''); w('php/index.php', '');
  w('stack/compose.yaml', 'services:\n  app:\n    ports: ["127.0.0.1:${PORT:-5670}:8000"]');
  w('node_modules/x/package.json', '{"scripts":{"start":"x"}}');
  let p = 9000;
  const found = await scan(root, async () => ++p);
  const by = (name) => found.filter((f) => f.name === name);
  assert.equal(by('site').length, 2);
  assert.equal(by('site')[0].command, `python -m http.server 5510 -d ${quote('Jain Bakery')}`);
  assert.equal(by('web')[0].command, 'pnpm run dev');
  assert.equal(by('web')[0].port, 4010);
  assert.match(by('api')[0].command, /manage\.py runserver 90/);
  assert.equal(by('stack').length, 0, 'joined with the entry that has only an address');
  assert.equal(by('dash')[0].command, 'docker compose up');
  assert.equal(by('dash')[0].cwd, path.join(root, 'stack'));
  assert.equal(by('dash')[0].stopCommand, 'docker compose stop');
  assert.equal(by('blog').length, 0);
  assert.equal(by('x').length, 0);
  assert.equal(composePort('ports:\n      - "8080:80"'), 8080);
  assert.deepEqual(looseJson('{"a":"x // ,] y",}'), { a: 'x // ,] y' });
});

test('the list is saved, checked, and a broken file is kept', () => {
  const file = path.join(tmp(), 'servers.json');
  const store = new Store(file);
  const cwd = os.tmpdir();
  store.put({ name: 'a', cwd, command: 'x', port: '3000' });
  assert.equal(new Store(file).servers[0].port, 3000);
  assert.throws(() => store.put({ name: '', cwd, command: 'x' }), /name/);
  assert.throws(() => store.put({ name: 'a', cwd, command: 'x', port: 70000 }), /port/);
  assert.throws(() => store.put({ name: 'a', cwd: 'relative', command: 'x' }), /folder/);
  fs.writeFileSync(file, '{broken');
  const again = new Store(file);
  assert.match(again.problem, /could not be read/);
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.includes('.broken-')).length, 1);
});
