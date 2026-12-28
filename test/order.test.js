'use strict';
// Servers that have to run before others
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const makeTmp = require('./tmp');
const http = require('node:http');
const { Engine } = require('../src/core/engine');
const { Store } = require('../src/core/store');
const { quote } = require('../src/core/detect');

const node = quote(process.execPath);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (await fn()) return true; return false; };
const ownPort = () => new Promise((ok) => { const s = http.createServer().listen(0, () => { const { port } = s.address(); s.close(() => ok(port)); }); });

function setup(t) {
  const dir = makeTmp('order');
  // Listens after a while, and refuses to live without the server it needs.
  fs.writeFileSync(path.join(dir, 's.js'), `const [port, wait, needs] = process.argv.slice(2).map(Number); const http = require('http');
const up = () => setTimeout(() => http.createServer((q, r) => r.end('x')).listen(port, () => console.log('up')), wait);
if (needs) http.get({ host: 'localhost', port: needs }, (r) => { r.resume(); up(); }).on('error', () => process.exit(4)); else up();`);
  const store = new Store(path.join(dir, 'servers.json'));
  const engine = new Engine(() => store.servers);
  engine.watch(300);
  t.after(async () => { await engine.stopAll(); engine.unwatch(); });
  const add = (name, command, port, after = [], more) => store.put({ name, cwd: dir, command: `${node} ${command}`, port, after: after.map((x) => x.id), ...more });
  return { dir, store, engine, add, st: (s) => engine.snapshot()[s.id].status };
}

test('starts what is needed first and waits until it answers', async (t) => {
  const { engine, add, st } = setup(t);
  const [p1, p2, p3] = [await ownPort(), await ownPort(), await ownPort()];
  const db = add('db', `s.js ${p1} 900`, p1);
  const api = add('api', `s.js ${p2} 300 ${p1}`, p2, [db]);
  const web = add('web', `s.js ${p3} 0 ${p2}`, p3, [api, db]);
  const starting = engine.start(web.id);
  assert.deepEqual([st(web), engine.snapshot()[web.id].waits], ['waiting', [api.id, db.id]]);
  assert.deepEqual(await starting, { ok: true });
  assert.deepEqual([st(db), st(api)], ['running', 'running']);
  assert.ok(await until(() => st(web) === 'running'), 'it would have ended with code 4 if it came too early');

  const order = [];
  engine.on('change', () => { for (const s of [db, api, web]) if (st(s) === 'stopped' && !order.includes(s.name)) order.push(s.name); });
  await engine.stopAll();
  assert.deepEqual(order, ['web', 'api', 'db'], 'stops the other way round');
});

test('start several: the order is kept, and nobody waits without need', async (t) => {
  const { engine, add, st } = setup(t);
  const [p1, p2, p3] = [await ownPort(), await ownPort(), await ownPort()];
  const web = { id: '' };
  const db = add('db', `s.js ${p2} 1500`, p2);
  Object.assign(web, add('web', `s.js ${p1} 0 ${p2}`, p1, [db]));
  const other = add('other', `s.js ${p3} 0`, p3);
  const all = engine.startMany([web.id, other.id, db.id]);
  assert.ok(await until(() => st(other) === 'running'));
  assert.notEqual(st(web), 'running', 'other did not wait for db');
  assert.ok([...(await all).values()].every((r) => r.ok));
  assert.ok(await until(() => st(web) === 'running'));
});

test('when the first one cannot start, the second says why', async (t) => {
  const { engine, add, st } = setup(t);
  const port = await ownPort();
  const bad = add('bad', '-e "process.exit(1)"', port);
  const web = add('web', `s.js ${await ownPort()} 0`, null, [bad]);
  const r = await engine.start(web.id);
  assert.deepEqual([r.ok, r.reason, r.before, r.ask, st(web)], [false, 'before', bad.id, false, 'failed']);
  assert.match(r.error, /“web” was not started, because “bad” failed/);

  const holder = http.createServer().listen(0);
  t.after(() => holder.close());
  await new Promise((ok) => holder.once('listening', ok));
  const taken = add('taken', 's.js 1 0', holder.address().port);
  const web2 = add('web2', `s.js ${await ownPort()} 0`, null, [taken]);
  const r2 = await engine.start(web2.id);
  assert.deepEqual([r2.reason, r2.before, r2.ask, st(web2)], ['before', taken.id, true, 'stopped'], 'the window can ask about the port');
});

test('stopping while it waits', async (t) => {
  const { engine, add, st } = setup(t);
  const port = await ownPort();
  const slow = add('slow', `s.js ${port} 60000`, port);
  const web = add('web', `s.js ${await ownPort()} 0`, null, [slow], { stopCommand: 'no-such-program-xyz' });
  const starting = engine.start(web.id);
  assert.ok(await until(() => st(slow) === 'starting'));
  assert.deepEqual(await engine.stop(web.id), { ok: true });
  assert.equal((await starting).ok, false);
  assert.equal(st(web), 'stopped');
  assert.equal(engine.runtime(web.id).lines.some((l) => l.text.startsWith('$ ')), false, 'never started');
});

test('circles are refused, and a removed server is forgotten', (t) => {
  const { store, add } = setup(t);
  const a = add('a', 'x', null);
  const b = add('b', 'x', null, [a]);
  const c = add('c', 'x', null, [b]);
  assert.throws(() => store.put({ ...a, after: [c.id] }), /“c” already waits for “a”/);
  assert.deepEqual(store.put({ ...a, after: [a.id, 'unknown'] }).after, []);
  store.remove(b.id);
  assert.deepEqual(new Store(store.file).servers.find((s) => s.id === c.id).after, []);
  const raw = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  raw.servers[0].after = [c.id];
  raw.servers[1].after = [a.id];
  fs.writeFileSync(store.file, JSON.stringify(raw));
  assert.ok(new Store(store.file).servers.some((s) => !s.after.length), 'a circle written by hand is opened');
});
