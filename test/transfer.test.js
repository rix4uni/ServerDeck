'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeTmp = require('./tmp');
const { Store } = require('../src/core/store');
const { exportList, readList, locate, moveCommand, rule } = require('../src/core/transfer');

const tmp = () => makeTmp('move');
const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return d; };

test('from one computer to another', () => {
  const a = tmp();
  const b = tmp();
  const old = new Store(path.join(a, 'servers.json'));
  const shop = mk(a, 'Github', 'shop');
  const sites = mk(a, 'Github', 'sites', 'blog');
  const slash = (p) => p.replace(/\\/g, '/');
  const db = old.put({ name: 'db', cwd: shop, command: 'docker compose up', stopCommand: 'docker compose stop', port: 5432, env: { POSTGRES_PASSWORD: 'hunter2', DB_PORT: '5432' } });
  old.put({ name: 'blog', group: 'Web', cwd: shop, command: `python -m http.server 5510 -d "${slash(sites)}"`, port: 5510, after: [db.id], autoStart: true, autoRestart: true });
  old.put({ name: 'login', cwd: shop, command: 'mysql --password=abc', port: null });

  const { text, secrets } = exportList(old.servers);
  assert.ok(!text.includes('hunter2'), 'no values');
  assert.ok(!text.includes(db.id) && !text.includes(old.ai.key));
  assert.deepEqual(secrets, ['login']);

  // the other computer: same projects, other place
  fs.rmSync(path.join(a, 'Github'), { recursive: true });
  const newShop = mk(b, 'my code', 'shop');
  const newBlog = mk(b, 'my code', 'sites', 'blog');
  const read = readList(`\uFEFF${text}`);
  assert.deepEqual(read.map((s) => s.found), [false, false, false]);
  const list = locate(read, path.join(b, 'my code'));
  assert.deepEqual(list.map((s) => [s.found, s.cwd]), Array(3).fill([true, newShop]));
  assert.equal(list[1].command, `python -m http.server 5510 -d "${slash(newBlog)}"`);

  const store = new Store(path.join(b, 'servers.json'));
  store.addList(list);
  const [d, w] = new Store(store.file).servers;
  assert.deepEqual([d.env, d.envMissing, d.port, d.stopCommand], [{ DB_PORT: '5432' }, ['POSTGRES_PASSWORD'], 5432, 'docker compose stop']);
  assert.deepEqual([w.after, w.group, w.autoRestart], [[d.id], 'Web', true]);
  assert.equal(w.autoStart, false, 'nothing from a file starts by itself');
  assert.notEqual(d.id, db.id);
  assert.deepEqual(store.put({ ...d, env: { ...d.env, POSTGRES_PASSWORD: 'new' } }).envMissing, []);
  assert.ok(exportList(store.servers).text.includes('POSTGRES_PASSWORD'));
});

test('a server that is there already keeps its place in the order', () => {
  const dir = tmp();
  const store = new Store(path.join(dir, 'servers.json'));
  const db = store.put({ name: 'db', cwd: dir, command: 'x' });
  const base = { cwd: dir, command: 'y', env: {}, envMissing: [] };
  store.addList([{ ...base, key: 1, name: 'web', after: [0, 2, 9] }, { ...base, key: 2, name: 'loop', after: [1] }], new Map([[0, db.id]]));
  const [, web, loop] = store.servers;
  assert.ok(web.after.includes(db.id) || !web.after.length);
  assert.ok(!(web.after.includes(loop.id) && loop.after.includes(web.id)), 'no circle comes in');
});

test('paths in commands', () => {
  const move = (command, from, to) => moveCommand(command, rule(from, to));
  assert.equal(move('php -S localhost:1 -t D:/Github/a/b D:/Github/a/r.php', 'D:\\Github\\x', 'E:\\Code\\x'), 'php -S localhost:1 -t E:/Code/a/b E:/Code/a/r.php');
  assert.equal(move('npm --prefix=d:\\github\\web run dev', 'D:\\Github\\x', 'E:\\My Code\\x'), 'npm "--prefix=E:\\My Code\\web" run dev');
  assert.equal(move('"D:/Github/a b/py.exe" D:/Githubs/x C:/D:/Github/y', 'D:\\Github\\x', 'E:\\C\\x'), '"E:/C/a b/py.exe" D:/Githubs/x C:/D:/Github/y');
  assert.equal(move('hugo --source /home/a/code/blog -d /x/home/a/code', '/home/a/code/x', '/Users/b/x'), 'hugo --source /Users/b/blog -d /x/home/a/code');
  assert.equal(move('node D:/Github/s.js', 'D:\\Github\\x', '/home/me/x'), 'node /home/me/s.js');
  assert.equal(move('npm run dev', 'D:\\a', 'E:\\a'), 'npm run dev');
});

test('only lists from ServerDeck are read', () => {
  for (const bad of ['', '{', '[]', '{"servers":[]}', '{"app":"Other","servers":[]}']) assert.throws(() => readList(bad), /not a server list/);
  assert.throws(() => readList('{"app":"ServerDeck","format":2,"servers":[]}'), /newer/);
  const list = readList(JSON.stringify({ app: 'ServerDeck', format: 1, servers: [null, { name: 'a' }, { name: 'b', folder: os.tmpdir(), command: 'x\ny' }, { name: 'c', folder: os.tmpdir(), command: 'x', env: { A: 1, B: null, C: 'v' }, after: ['x', 0] }] }));
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].name, list[0].key, list[0].env, list[0].envMissing, list[0].after, list[0].found], ['c', 3, { C: 'v' }, ['B'], [0], true]);
});
