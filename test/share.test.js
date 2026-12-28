'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const makeTmp = require('./tmp');
const { EventEmitter } = require('node:events');
const { Gate, newCode, isPrivate, UNLOCK, COOKIE, TRIES, TRIES_ALL } = require('../src/core/gate');
const { Shares } = require('../src/core/share');

const HOST = 'some-words.trycloudflare.com';

async function setup(t, handler) {
  const hits = [];
  const site = http.createServer((q, r) => { hits.push(q); handler ? handler(q, r) : r.end('SECRET SITE'); });
  site.on('upgrade', (q, s) => { hits.push(q); s.on('error', () => {}); s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nhello'); });
  await new Promise((r) => site.listen(0, r));
  const port = site.address().port;
  const state = { port };
  const gate = new Gate(() => state.port);
  await gate.listen();
  gate.host = HOST;
  t.after(() => { gate.close(); site.close(); site.closeAllConnections(); });
  const ask = (url, { method = 'GET', headers = {}, body, ip = '1.2.3.4' } = {}) => new Promise((ok, no) => {
    const q = http.request({ host: '127.0.0.1', port: gate.port, path: url, method, agent: false, headers: { host: HOST, 'cf-connecting-ip': ip, ...headers } }, (r) => {
      const parts = [];
      r.on('data', (d) => parts.push(d)).on('end', () => ok({ status: r.statusCode, headers: r.headers, text: Buffer.concat(parts).toString() }));
    });
    q.on('upgrade', (r, s, head) => { s.destroy(); ok({ status: 101, text: head.toString(), headers: r.headers }); });
    q.on('error', no).end(body);
  });
  const type = (code, opt = {}) => ask(UNLOCK, { ...opt, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code, next: opt.next || '/' }).toString() });
  const enter = async () => ({ cookie: (await type(gate.code)).headers['set-cookie'][0].split(';')[0] });
  return { gate, hits, port, state, ask, type, enter };
}

test('codes: 8 characters, letters and digits, none that look alike, no repeats', () => {
  const codes = Array.from({ length: 5000 }, newCode);
  for (const c of codes) assert.match(c, /^(?=.*\d)(?=.*[A-Z])[A-HJKMNP-Z2-9]{8}$/);
  assert.equal(new Set(codes).size, codes.length);
});

test('without the code nothing reaches the site', async (t) => {
  const { ask, hits, gate } = await setup(t);
  for (const [url, opt] of [['/'], ['/style.css'], ['/api', { method: 'POST', body: 'x' }], ['/', { method: 'OPTIONS' }], ['//x'], ['/../a'], [`${UNLOCK}/../../a`],
    ['/', { headers: { cookie: `${COOKIE}=${'A'.repeat(43)}` } }], ['/', { headers: { cookie: `${COOKIE}=` } }], ['/', { headers: { cookie: `${COOKIE}=${gate.code}` } }],
    ['/', { headers: { authorization: 'Basic x', 'x-forwarded-for': '127.0.0.1', 'x-original-url': '/a' } }]]) {
    const r = await ask(url, opt);
    assert.equal(r.status, 401, url);
    assert.ok(!r.text.includes('SECRET'));
    assert.match(r.headers['cache-control'], /no-store/);
  }
  assert.equal((await ask('/', { headers: { connection: 'Upgrade', upgrade: 'websocket' } })).status, 403);
  assert.equal((await ask('/', { headers: { host: 'localhost' } })).status, 404);
  assert.equal((await ask('/', { headers: { host: 'evil.example' } })).status, 404);
  assert.equal((await ask('/a', { headers: { 'x-forwarded-proto': 'http' } })).status, 308);
  assert.equal(hits.length, 0);
});

test('the right code opens it, with a safe cookie, also in small letters and with a space', async (t) => {
  const { ask, type, gate, hits } = await setup(t);
  const r = await type(`${gate.code.slice(0, 4).toLowerCase()} ${gate.code.slice(4)}`, { next: '/shop?a=1' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '/shop?a=1');
  assert.match(r.headers['set-cookie'][0], /; Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  const page = await ask('/shop', { headers: { cookie: `a=1; ${cookie}; b=2`, 'x-forwarded-host': 'x' } });
  assert.equal(page.text, 'SECRET SITE');
  assert.equal(page.headers['cdn-cache-control'], 'no-store');
  assert.equal(page.headers['cache-control'], 'private, no-cache');
  assert.equal(hits[0].headers.cookie, 'a=1; b=2', 'the site never sees our cookie');
  assert.match(hits[0].headers.host, /^localhost:\d+$/);
  assert.equal(hits[0].headers['x-forwarded-host'], undefined);
  for (const next of ['//evil.example', '/\\evil.example', 'https://evil.example', '/\t/evil.example', '/\r\nX: y']) assert.equal((await type(gate.code, { next })).headers.location, '/');
});

test('guessing is stopped per visitor and for everybody together', async (t) => {
  const { type, gate } = await setup(t);
  for (let i = 1; i <= TRIES; i++) assert.equal((await type('AAAA2222')).status, i < TRIES ? 401 : 429);
  assert.equal((await type(gate.code)).status, 429, 'even the right code waits');
  assert.equal((await type(gate.code, { ip: '5.6.7.8' })).status, 303, 'others are not affected');
  for (let i = 0; i < TRIES; i++) await type('x', { ip: `2001:db8:1:2::${i + 1}` });
  assert.equal((await type(gate.code, { ip: '2001:db8:1:2:9:9:9:9' })).status, 429, 'one IPv6 network counts as one');
  assert.equal((await type(gate.code, { ip: '2001:db8:1:3::1' })).status, 303);
  await Promise.all(Array.from({ length: TRIES_ALL + 20 }, (_, i) => type('x', { ip: `9.9.9.${i}` })));
  assert.ok(gate.recent.length <= TRIES_ALL, 'many addresses do not help');
});

test('a new code sends everybody out', async (t) => {
  const { ask, enter, gate, type } = await setup(t);
  const headers = await enter();
  const old = gate.code;
  assert.equal((await ask('/', { headers })).status, 200);
  gate.renew();
  assert.equal((await ask('/', { headers })).status, 401);
  assert.equal((await type(old)).status, 401);
});

test('hidden project files stay private, even with the code', async (t) => {
  const { ask, enter, hits } = await setup(t);
  const headers = await enter();
  for (const u of ['/.env', '/.env.local', '/a/.git/config', '/%2egit/config', '/%252eenv', '/a%5c.env', '/.ENV', '/.env.', '/.git::$INDEX_ALLOCATION/config', '/.env%20', '/%zz']) assert.equal((await ask(u, { headers })).status, 403, u);
  assert.equal(hits.length, 0);
  for (const u of ['/', '/node_modules/.vite/deps/react.js', '/.well-known/x', '/environment', '/a.env.html', '/_next/static/a.js?x=.env']) assert.ok(!isPrivate(u), u);
});

test('addresses of this computer are changed to the public one', async (t) => {
  const { ask, enter, port, hits } = await setup(t, (q, r) => {
    const local = `localhost:${q.socket.localPort}`;
    if (q.url === '/go') { r.writeHead(302, { location: `http://${local}/end`, 'set-cookie': ['a=1; Domain=localhost; Path=/', `${COOKIE}=x`] }); r.end(); return; }
    if (q.url === '/bin') { r.writeHead(200, { 'content-type': 'image/png' }); r.end(`http://${local}/`); return; }
    if (q.url === '/echo') { q.pipe(r); return; }
    r.writeHead(200, { 'content-type': 'text/html' });
    r.end(`é <a href="http://${local}/x">, "http:\\/\\/${local}\\/y" ws://127.0.0.1:${q.socket.localPort}/z http://${local}9 ${q.headers.origin}`);
  });
  const headers = await enter();
  const r = await ask('/', { headers: { ...headers, origin: `https://${HOST}` } });
  assert.equal(r.text, `é <a href="https://${HOST}/x">, "https:\\/\\/${HOST}\\/y" wss://${HOST}/z http://localhost:${port}9 https://${HOST}`);
  assert.equal(hits[0].headers.origin, `http://localhost:${port}`);
  const go = await ask('/go', { headers });
  assert.equal(go.headers.location, `https://${HOST}/end`);
  assert.deepEqual(go.headers['set-cookie'], ['a=1; Path=/']);
  assert.equal((await ask('/bin', { headers })).text, `http://localhost:${port}/`);
  const big = 'x'.repeat(300000);
  assert.equal((await ask('/echo', { headers, method: 'POST', body: big })).text, big);
});

test('live connections work with the code, only from the site itself', async (t) => {
  const { ask, enter } = await setup(t);
  const headers = { ...await enter(), connection: 'Upgrade', upgrade: 'websocket' };
  assert.equal((await ask('/', { headers: { ...headers, origin: `https://${HOST}` } })).status, 101);
  assert.equal((await ask('/', { headers: { ...headers, origin: 'https://evil.example' } })).status, 403);
});

test('while the server is not running, nothing else on its port is shown', async (t) => {
  const { ask, enter, state, hits } = await setup(t);
  const headers = await enter();
  state.port = null;
  assert.equal((await ask('/', { headers })).status, 502);
  assert.equal(hits.length, 0);
});

test('sharing: address, end with the server, no leftovers', async (t) => {
  const dir = makeTmp('share');
  const bin = path.join(dir, 'fake.js');
  fs.writeFileSync(bin, `console.error('INF |  https://some-words.trycloudflare.com  |'); setTimeout(() => console.error('INF Registered tunnel connection connIndex=0'), 100); setInterval(() => {}, 1000);`);
  const engine = Object.assign(new EventEmitter(), {
    s: { status: 'stopped' }, server: () => ({ id: 'a', port: 1 }), runtime() { return this.s; }, portNow: (s) => s.port, isAlive() { return this.s.status === 'running'; }, log() {},
  });
  const shares = new Shares(engine, dir, { bin });
  t.after(() => shares.stopAll());
  assert.match((await shares.start('a')).error, /Start the server first/);
  engine.s.status = 'running';
  assert.deepEqual(await shares.start('a'), { ok: true });
  const { url, code, status } = shares.snapshot().a;
  assert.deepEqual([url, status, code.length], [`https://${HOST}`, 'on', 8]);
  const { child, gate } = shares.map.get('a');
  const gone = new Promise((r) => child.on('exit', r));
  shares.stop('a');
  await gone;
  assert.deepEqual(shares.snapshot(), {});
  assert.equal(gate.server.listening, false);
  // stopped while it is still starting
  const starting = shares.start('a');
  shares.stop('a');
  assert.equal((await starting).ok, false);
  assert.equal(shares.map.size, 0);
  // the program ends at once
  fs.writeFileSync(bin, 'process.exit(1)');
  assert.match((await shares.start('a')).error, /did not work/);
  assert.equal(shares.map.size, 0);
});
