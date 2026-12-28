'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { WifiShares, WifiGate, pickNetwork, sameNetwork } = require('../src/core/wifi');
const { UNLOCK, COOKIE, TRIES } = require('../src/core/gate');

// The tests stay on this computer: 127.0.0.1 plays the Wi-Fi.
const LOCAL = { address: '127.0.0.1', netmask: '255.0.0.0' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t, options) {
  const hits = [];
  const site = http.createServer((q, r) => {
    hits.push(q);
    r.writeHead(200, { 'content-type': 'text/html' });
    r.end(`<a href="http://localhost:${q.socket.localPort}/x">ws://localhost:${q.socket.localPort} ${q.headers.origin}`);
  });
  site.on('upgrade', (q, s) => { s.on('error', () => {}); s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n'); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const log = [];
  const engine = Object.assign(new EventEmitter(), {
    s: { status: 'running' }, server: () => ({ id: 'a', port: site.address().port }), runtime() { return this.s; }, portNow: (s) => s.port, isAlive() { return this.s.status === 'running'; }, log: (_id, x) => log.push(x),
  });
  const wifi = new WifiShares(engine, { find: async () => LOCAL, has: () => true, ...options });
  t.after(() => { wifi.stopAll(); site.close(); site.closeAllConnections(); });
  const ask = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
    const { hostname, port } = new URL(wifi.snapshot().a.url);
    const q = http.request({ host: hostname, port, path: url, method, agent: false, headers }, (r) => { let b = ''; r.on('data', (d) => { b += d; }).on('end', () => ok({ status: r.statusCode, headers: r.headers, text: b })); });
    q.on('upgrade', (r, s) => { s.destroy(); ok({ status: 101 }); });
    q.on('error', no).end(body);
  });
  const type = (code, headers = {}) => ask(UNLOCK, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: `code=${code}` });
  return { engine, wifi, hits, ask, type, log, port: site.address().port };
}

test('a phone needs the code, then the site works', async (t) => {
  const { wifi, ask, type, hits, port } = await setup(t);
  assert.deepEqual(await wifi.start('a'), { ok: true });
  const { url, code, status } = wifi.snapshot().a;
  const at = url.slice(7);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual([status, code.length, wifi.map.get('a').gate.server.address().address], ['on', 8, '127.0.0.1']);
  assert.equal((await ask('/')).status, 401);
  assert.equal((await ask('/', { headers: { host: 'evil.example' } })).status, 404, 'DNS rebinding');
  assert.equal(hits.length, 0);
  const r = await type(code);
  assert.equal(r.status, 303);
  assert.match(r.headers['set-cookie'][0], /^serverdeck-\d+=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax$/, 'without Secure, or phones would drop it');
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  const page = await ask('/', { headers: { cookie: `a=1; ${cookie}; serverdeck-1=other; ${COOKIE}=x`, origin: url } });
  assert.equal(page.text, `<a href="${url}/x">ws://${at} ${url}`);
  assert.equal(hits[0].headers.cookie, 'a=1', 'the site sees none of our cookies');
  assert.equal(hits[0].headers.origin, `http://localhost:${port}`);
  assert.equal((await ask('/.env', { headers: { cookie } })).status, 403);
  const live = { cookie, connection: 'Upgrade', upgrade: 'websocket' };
  assert.equal((await ask('/', { headers: { ...live, origin: url } })).status, 101);
  assert.equal((await ask('/', { headers: { ...live, origin: 'http://evil.example' } })).status, 403);
  assert.equal(wifi.snapshot().a.visitors, 1);
  wifi.renew('a');
  assert.equal((await ask('/', { headers: { cookie } })).status, 401);
});

test('a false address in a header gives no new tries', async (t) => {
  const { wifi, type } = await setup(t);
  await wifi.start('a');
  for (let i = 1; i <= TRIES; i++) await type('AAAA2222', { 'cf-connecting-ip': `9.9.9.${i}` });
  assert.equal((await type(wifi.snapshot().a.code, { 'cf-connecting-ip': '8.8.8.8' })).status, 429);
});

test('devices from other networks are cut off', async (t) => {
  const gate = new WifiGate(() => 1, { address: '127.0.0.1', netmask: '255.255.255.255' });
  await gate.listen();
  t.after(() => gate.close());
  const got = (localAddress) => new Promise((ok) => {
    let b = '';
    net.connect({ host: '127.0.0.1', port: gate.port, localAddress }, function up() { this.write(`GET / HTTP/1.1\r\nHost: ${gate.host}\r\nConnection: close\r\n\r\n`); })
      .on('data', (d) => { b += d; }).on('error', () => {}).on('close', () => ok(b));
  });
  assert.match(await got('127.0.0.1'), /^HTTP\/1\.1 401/);
  assert.equal(await got('127.0.0.2'), '');
  assert.ok(sameNetwork('192.168.1.7', '192.168.1.65', '255.255.255.0') && sameNetwork('172.17.31.1', '172.17.16.1', '255.255.240.0'));
  assert.ok(!sameNetwork('192.168.2.7', '192.168.1.65', '255.255.255.0') && !sameNetwork('8.8.8.8', '192.168.1.65', '255.255.255.0') && !sameNetwork('::1', '192.168.1.65', '255.255.255.0'));
});

test('the link ends when the computer leaves the network, or without one', async (t) => {
  let there = true;
  const { wifi, log, engine } = await setup(t, { has: () => there });
  wifi.lookMs = 20;
  await wifi.start('a');
  await sleep(150);
  assert.ok(wifi.snapshot().a);
  const { server } = wifi.map.get('a').gate;
  there = false;
  await sleep(300);
  assert.deepEqual([wifi.snapshot(), server.listening], [{}, false]);
  assert.match(log.at(-1), /left the network/);
  wifi.find = async () => null;
  assert.match((await wifi.start('a')).error, /not connected/);
  wifi.find = async () => { await sleep(50); return LOCAL; };
  const starting = wifi.start('a');
  wifi.stop('a');
  assert.equal((await starting).ok, false);
  assert.equal(wifi.map.size, 0);
  engine.s.status = 'stopped';
  assert.match((await wifi.start('a')).error, /Start the server first/);
});

test('chooses the real network, not the one of a virtual machine', () => {
  const v4 = (address, mac = '2c:f0:5d:00:00:01', more) => ({ family: 'IPv4', address, netmask: '255.255.255.0', internal: false, mac, ...more });
  const pc = {
    'vEthernet (Default Switch)': [v4('172.17.16.1', '00:15:5d:00:00:01')], 'VMware Network Adapter VMnet8': [v4('192.168.70.1', '00:50:56:c0:00:08')], Unknown: [v4('192.168.71.1', '00:50:56:c0:00:09')],
    Ethernet: [{ family: 'IPv6', address: 'fe80::1' }, v4('192.168.1.65')], 'Wi-Fi': [v4('192.168.1.66')], tun0: [v4('10.8.0.2')], Mobile: [v4('100.70.1.1'), v4('169.254.3.3'), v4('8.8.4.4')], lo: [v4('127.0.0.1', '', { internal: true })],
  };
  assert.equal(pickNetwork(pc).address, '192.168.1.65');
  assert.equal(pickNetwork(pc, '192.168.1.66').address, '192.168.1.66');
  assert.equal(pickNetwork(pc, '10.8.0.2').address, '192.168.1.65', 'a VPN is not the Wi-Fi');
  assert.equal(pickNetwork({ en0: [v4('10.0.0.5')], bridge100: [v4('192.168.64.1')], utun3: [v4('10.9.0.1')] }).address, '10.0.0.5');
  assert.equal(pickNetwork({ docker0: [v4('172.17.0.1')] }), null);
});
