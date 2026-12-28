'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const makeTmp = require('./tmp');
const { Engine } = require('../src/core/engine');
const { cleanServer } = require('../src/core/store');
const { quote } = require('../src/core/detect');
const { Usage, parsePs, parseDocker, dockerStats } = require('../src/core/usage');

const node = quote(process.execPath);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = 1024 * 1024;

test('memory and CPU of a server and everything it started', async (t) => {
  const dir = makeTmp('usage');
  const w = (f, s) => fs.writeFileSync(path.join(dir, f), s);
  w('big.js', 'global.b = Buffer.alloc(200 * 1024 * 1024, 1); console.log("full"); setTimeout(() => process.exit(), 15000)');
  // It notes the CPU time it really got: on a busy computer that is less than a whole core.
  w('busy.js', 'console.log("busy"); const go = () => { const end = Date.now() + 50; while (Date.now() < end); const c = process.cpuUsage(); require("fs").appendFileSync("got.txt", Date.now() + " " + (c.user + c.system) / 1000 + "\\n"); setImmediate(go); }; go()');
  const got = () => fs.readFileSync(path.join(dir, 'got.txt'), 'utf8').split('\n').at(-2).split(' ').map(Number);
  // The one in the middle ends, as npm scripts can do. The grandchild still belongs to the server.
  w('parent.js', `const { spawn } = require('child_process'); spawn(process.execPath, ['busy.js'], { stdio: 'inherit' });
const m = spawn(process.execPath, ['-e', "require('child_process').spawn(process.execPath, ['big.js'], { stdio: 'inherit', detached: true, windowsHide: true }); setTimeout(() => process.exit(), 4000)"], { stdio: 'inherit' }); m.on('exit', () => console.log('middle gone'));`);
  w('idle.js', 'console.log("idle"); setInterval(() => {}, 1000)');
  const servers = [cleanServer({ name: 'a', cwd: dir, command: `${node} parent.js` }), cleanServer({ name: 'b', cwd: dir, command: `${node} idle.js` })];
  const engine = new Engine(() => servers);
  const usage = new Usage(engine);
  engine.watch(400);
  t.after(async () => { usage.close(); await engine.stopAll(); engine.unwatch(); });
  const printed = async (i, text) => { for (let n = 0; n < 200 && !engine.runtime(servers[i].id).lines.some((l) => l.text === text); n++) await sleep(50); };
  await Promise.all(servers.map((s) => engine.start(s.id)));
  await Promise.all([printed(0, 'full'), printed(0, 'busy'), printed(1, 'idle')]);

  await usage.sample();
  assert.equal(usage.snapshot()[servers[0].id].cpu, null, 'one look cannot tell the CPU');
  const first = got();
  await sleep(1500);
  await usage.sample();
  const last = got();
  const [a, b] = servers.map((s) => usage.snapshot()[s.id]);
  const core = 100 / os.cpus().length;
  const real = ((last[1] - first[1]) / (last[0] - first[0])) * core;
  assert.ok(a.memory > 200 * MB && a.memory < 700 * MB, `memory ${a.memory / MB}`);
  assert.ok(b.memory > 5 * MB && b.memory < 120 * MB, `memory ${b.memory / MB}`);
  assert.ok(a.cpu > real * 0.5 && a.cpu < real * 1.5 + core * 0.1, `cpu ${a.cpu}, really ${real}`);
  assert.ok(b.cpu < core * 0.2, `cpu ${b.cpu}`);
  assert.ok(a.processes >= 4 && b.processes >= 1);

  await printed(0, 'middle gone');
  await usage.sample();
  assert.ok(usage.snapshot()[servers[0].id].memory > 200 * MB, 'the grandchild is still counted');
  await engine.stop(servers[0].id);
  await usage.sample();
  assert.deepEqual(Object.keys(usage.snapshot()), [servers[1].id]);
});

test('measures only while somebody looks', async (t) => {
  const s = cleanServer({ name: 'a', cwd: os.tmpdir(), command: 'x' });
  let reads = 0; let closed = 0; let looks = false;
  const engine = { getServers: () => [s], isAlive: () => true, runtime: () => ({ child: { pid: 5 } }) };
  const usage = new Usage(engine, { async tree() { reads++; return new Map([[5, { ppid: 1, start: 9 }], [6, { ppid: 5, start: 8 }]]); }, async counters() { return new Map([[5, { cpu: 1, memory: 7, start: 9 }]]); }, close() { closed++; } });
  t.after(() => usage.close());
  usage.follow(() => looks);
  await sleep(30);
  assert.deepEqual([reads, usage.snapshot()], [0, {}]);
  looks = true;
  usage.soon();
  await sleep(30);
  assert.equal(reads, 1);
  assert.deepEqual(usage.snapshot()[s.id], { cpu: null, memory: 7, processes: 1 }, 'process 6 is older than its parent, so it is a stranger');
  looks = false;
  usage.soon();
  await sleep(30);
  assert.deepEqual([reads, usage.snapshot()], [1, {}]);
  assert.ok(closed >= 1);
});

test('answers of macOS and Docker are read correctly', () => {
  assert.deepEqual([...parsePs('  501   1  20480   0:01.50\n 77 501 10 1-02:03:04.00\nrubbish')], [
    [501, { ppid: 1, memory: 20480 * 1024, start: 0, cpu: 1500 }], [77, { ppid: 501, memory: 10240, start: 0, cpu: 93784000 }]]);
  const line = (CPUPerc, MemUsage, PIDs) => JSON.stringify({ CPUPerc, MemUsage, PIDs });
  assert.deepEqual(parseDocker(`${line('50.00%', '86.5MiB / 1GiB', '11')}\nnoise\n${line('--', '1.5GiB / 2GiB', '2')}`, 4), { cpu: 12.5, memory: 86.5 * MB + 1536 * MB, processes: 13 });
  assert.equal(parseDocker('', 4), null);
  assert.equal(dockerStats('docker compose -f "a b.yml" up -d'), 'docker compose -f "a b.yml" stats --no-stream --format json');
  assert.equal(dockerStats('docker-compose up'), 'docker-compose stats --no-stream --format json');
  assert.equal(dockerStats('docker run x'), null);
  assert.equal(dockerStats('rm x && docker compose up'), null);
});
