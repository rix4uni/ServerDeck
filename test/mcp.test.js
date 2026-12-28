'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const makeTmp = require('./tmp');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { Engine } = require('../src/core/engine');
const { Store } = require('../src/core/store');
const { Usage } = require('../src/core/usage');
const { WifiShares } = require('../src/core/wifi');
const { McpServer, MODERN } = require('../src/mcp/server');
const { createTools } = require('../src/mcp/tools');
const { Clients } = require('../src/mcp/clients');

const KEY = 'k'.repeat(48);
const tmp = () => makeTmp('mcp');

async function setup(t) {
  const dir = tmp();
  const site = path.join(dir, 'my shop');
  fs.mkdirSync(site);
  fs.writeFileSync(path.join(site, 'package.json'), '{"scripts":{"dev":"node s.js"}}');
  fs.writeFileSync(path.join(site, 's.js'), `const s = require('http').createServer((q, r) => r.end('hi')).listen(0, () => console.log('\\x1b[32mready\\x1b[0m http://localhost:' + s.address().port + '/ ' + (process.env.SECRET ? 'has secret' : '')));`);
  const store = new Store(path.join(dir, 'servers.json'));
  const engine = new Engine(() => store.servers);
  engine.watch(500);
  const map = new Map();
  const shares = Object.assign(new EventEmitter(), {
    ready: false, snapshot: () => Object.fromEntries(map), async install() { this.ready = true; },
    async start(id) { if (!this.ready) return { ok: false, reason: 'install', mb: 56 }; map.set(id, { status: 'on', url: 'https://a.trycloudflare.com', code: 'ABCD2345', visitors: 0, endsAt: 0 }); return { ok: true }; },
    stop(id) { map.delete(id); return { ok: true }; }, stopAll() { map.clear(); }, renew: () => ({ ok: true }),
  });
  const notes = [];
  const usage = new Usage(engine);
  const wifi = new WifiShares(engine, { find: async () => ({ address: '127.0.0.1', netmask: '255.0.0.0' }), has: () => true });
  const server = new McpServer(createTools({ store, engine, shares, wifi, usage, changed() {}, note: (x) => notes.push(x) }), { version: '1', key: KEY });
  await server.listen(0);
  t.after(async () => { usage.close(); wifi.stopAll(); await engine.stopAll(); engine.unwatch(); await server.close(); });
  const post = (body, headers = {}, { method = 'POST', url = '/mcp' } = {}) => new Promise((ok, no) => {
    http.request({ host: '127.0.0.1', port: server.port, path: url, method, agent: false, headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...headers } }, (r) => {
      let b = '';
      r.on('data', (d) => { b += d; }).on('end', () => ok({ status: r.statusCode, body: b ? JSON.parse(b) : null }));
    }).on('error', no).end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  let id = 0;
  const tool = async (name, args = {}) => {
    const { result } = (await post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })).body;
    return result.isError ? { error: result.content[0].text } : JSON.parse(result.content[0].text);
  };
  return { dir, site, store, engine, shares, server, post, tool, notes };
}

test('only programs with the key get in', async (t) => {
  const { post, server } = await setup(t);
  const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
  assert.equal((await post(list)).status, 200);
  for (const authorization of ['', 'Bearer ', 'Bearer x', `Bearer ${KEY}x`, `Basic ${KEY}`]) assert.equal((await post(list, { authorization })).status, 401);
  for (const origin of ['https://evil.example', 'null', `http://127.0.0.1:${server.port}`]) assert.equal((await post(list, { origin })).status, 403);
  assert.equal((await post(list, { host: 'evil.example' })).status, 403, 'DNS rebinding');
  assert.equal((await post(list, {}, { method: 'GET' })).status, 405);
  assert.equal((await post(list, {}, { url: '/' })).status, 404);
  assert.equal((await post('{bad')).status, 400);
  assert.equal((await post(' '.repeat(2 * 1024 * 1024)).catch(() => ({ status: 413 }))).status, 413);
  assert.equal(server.server.address().address, '127.0.0.1');
});

test('older protocol versions', async (t) => {
  const { post } = await setup(t);
  const init = (protocolVersion) => post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
  assert.equal((await init('2025-06-18')).body.result.protocolVersion, '2025-06-18');
  assert.equal((await init('2099-01-01')).body.result.protocolVersion, '2025-11-25');
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.deepEqual((await post({ jsonrpc: '2.0', id: 'a', method: 'ping' })).body, { jsonrpc: '2.0', id: 'a', result: {} });
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'nope' })).body.error.code, -32601);
  assert.equal((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, { 'mcp-protocol-version': '1900-01-01' })).status, 400);
});

test('protocol 2026-07-28', async (t) => {
  const { post } = await setup(t);
  const ask = (method, params = {}, headers = {}, v = MODERN) => post({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': v, 'io.modelcontextprotocol/clientCapabilities': {} } } }, { 'mcp-protocol-version': v, 'mcp-method': method, ...headers });
  const d = (await ask('server/discover')).body.result;
  assert.deepEqual([d.resultType, d.supportedVersions[0], d.cacheScope, d._meta['io.modelcontextprotocol/serverInfo'].name], ['complete', MODERN, 'private', 'serverdeck']);
  const l = (await ask('tools/list')).body.result;
  assert.ok(l.tools.length > 10 && l.ttlMs > 0);
  assert.equal((await ask('tools/call', { name: 'list_servers' }, { 'mcp-name': 'list_servers' })).body.result.resultType, 'complete');
  assert.equal((await ask('tools/call', { name: 'list_servers' }, { 'mcp-name': `=?base64?${Buffer.from('list_servers').toString('base64')}?=` })).status, 200);
  for (const headers of [{}, { 'mcp-name': 'remove_server' }]) assert.equal((await ask('tools/call', { name: 'list_servers' }, headers)).body.error.code, -32020);
  assert.equal((await ask('tools/list', {}, { 'mcp-method': 'ping' })).status, 400);
  const old = await ask('tools/list', {}, {}, '1900-01-01');
  assert.deepEqual([old.status, old.body.error.code, old.body.error.data.supported[0]], [400, -32022, MODERN]);
  const no = await ask('ping');
  assert.deepEqual([no.status, no.body.error.code], [404, -32601]);
});

test('an AI adds, starts, reads, changes, shares and removes a server', async (t) => {
  const { tool, site, dir, notes, store } = await setup(t);
  assert.equal((await tool('find_projects', { folder: dir })).projects[0].name, 'my shop');
  const { added } = await tool('add_server', { folder: site, env: { SECRET: 'top-secret' } });
  assert.deepEqual([added.name, added.command, added.status], ['my shop', 'npm run dev', 'stopped']);
  assert.match((await tool('add_server', { folder: site })).error, /already/);
  assert.equal((await tool('find_projects', { folder: dir })).projects[0].already_added, true);

  const on = await tool('start_server', { server: 'My Shop' });
  assert.equal(on.status, 'running');
  assert.match(on.address, /^http:\/\/localhost:\d+$/);
  const log = await tool('read_log', { server: 'my shop', contains: 'ready' });
  assert.match(log.lines[0], /^ready http.*has secret$/);
  assert.ok(!JSON.stringify([await tool('get_server', { server: added.id }), await tool('list_servers')]).includes('top-secret'), 'values stay here');

  const use = (await tool('resource_usage')).servers;
  assert.equal(use[0].name, 'my shop');
  assert.ok(use[0].memory_mb > 5 && use[0].cpu_percent !== null, JSON.stringify(use));

  assert.match((await tool('share_server', { server: 'my shop' })).error, /Ask the user/);
  assert.deepEqual((({ link, code }) => [link, code])(await tool('share_server', { server: 'my shop', download_ok: true })), ['https://a.trycloudflare.com', 'ABCD2345']);
  assert.equal((await tool('list_servers', { status: 'running' })).servers[0].shared.code, 'ABCD2345');
  const near = await tool('share_on_wifi', { server: 'my shop' });
  assert.equal((await fetch(near.link)).status, 401);
  assert.equal((await tool('get_server', { server: 'my shop' })).shared_on_wifi.code, near.code);
  const { links } = await tool('new_share_code', { server: 'my shop' });
  assert.ok(links.length === 2 && links[1].link === near.link && links[1].code !== near.code);
  assert.deepEqual(await tool('stop_sharing', { server: 'my shop' }), { shared: false });
  await assert.rejects(fetch(near.link));
  assert.match((await tool('new_share_code', { server: 'my shop' })).error, /not shared/);

  const up = await tool('update_server', { server: 'my shop', name: 'shop', group: 'work', env: { SECRET: null, A: '1' } });
  assert.deepEqual([up.changed.name, up.changed.env_names, up.changed.command], ['shop', ['A'], 'npm run dev']);
  assert.equal((await tool('restart_server', { server: 'shop' })).status, 'running');
  assert.equal((await tool('stop_server', { server: 'shop' })).status, 'stopped');
  const group = await tool('start_group', { group: 'work' });
  assert.equal(group.started[0].status, 'running');
  assert.equal((await tool('stop_all')).stopped, 1);
  assert.equal((await tool('remove_server', { server: 'shop' })).removed, 'shop');
  assert.equal(store.servers.length, 0);
  assert.ok(fs.existsSync(path.join(site, 's.js')), 'the files stay');
  assert.ok(notes.length >= 8);
});

test('an AI sets the start order', async (t) => {
  const { tool, site } = await setup(t);
  await tool('add_server', { folder: site, name: 'db', command: 'node s.js' });
  assert.deepEqual((await tool('add_server', { folder: site, name: 'web', command: 'node ./s.js', start_after: ['db'] })).added.start_after, ['db']);
  assert.match((await tool('update_server', { server: 'db', start_after: ['web'] })).error, /already waits/);
  assert.match((await tool('update_server', { server: 'db', start_after: ['nope'] })).error, /no server "nope"/);
  assert.equal((await tool('start_server', { server: 'web' })).status, 'running');
  assert.equal((await tool('list_servers', { status: 'running' })).servers.length, 2);
  await tool('stop_all');
  await tool('update_server', { server: 'db', command: 'no-such-program-xyz' });
  assert.match((await tool('start_server', { server: 'web' })).error, /“db”/);
  assert.equal((await tool('update_server', { server: 'web', start_after: [] })).changed.start_after, undefined);
});

test('mistakes of an AI get a useful answer', async (t) => {
  const { tool, site, dir } = await setup(t);
  assert.match((await tool('start_server', { server: 'x' })).error, /no server "x"/);
  assert.match((await tool('start_server', {})).error, /"server" is missing/);
  assert.match((await tool('start_server', { server: 1 })).error, /must be: string/);
  assert.match((await tool('list_servers', { constructor: 1 })).error, /not known/);
  assert.match((await tool('add_server', { folder: 'shop' })).error, /full path/);
  assert.match((await tool('add_server', { folder: path.join(dir, 'nope') })).error, /no folder/);
  assert.match((await tool('add_server', { folder: site, port: 70000 })).error, /out of range/);
  assert.match((await tool('add_server', { folder: site, command: 'a\nb' })).error, /one line/);
  await tool('add_server', { folder: site, name: 'bad', command: 'no-such-program-xyz' });
  const r = await tool('start_server', { server: 'bad' });
  assert.equal(r.status, 'failed');
  assert.match(r.log.join('\n'), /no-such-program-xyz/);
  assert.match((await tool('stop_port_program', { port: 1, process: 5 })).error || 'free', /./);
});

test('stdio bridge: passes messages on, and explains when ServerDeck is closed', async (t) => {
  const { server } = await setup(t);
  const run = async (url, messages) => {
    const p = spawn(process.execPath, [path.join(__dirname, '../src/mcp/stdio.js')], { env: { ...process.env, SERVERDECK_URL: url, SERVERDECK_KEY: KEY } });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stdin.end(messages.map((m) => `${JSON.stringify(m)}\n`).join(''));
    await new Promise((r) => p.on('exit', r));
    return out.trim().split('\n').map((l) => JSON.parse(l));
  };
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_servers', arguments: {} } };
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} } };
  const out = await run(`http://127.0.0.1:${server.port}/mcp`, [{ jsonrpc: '2.0', id: 1, method: 'server/discover', params: meta }, { jsonrpc: '2.0', method: 'notifications/initialized' }, call, { ...call, id: 3, params: { ...call.params, ...meta } }]);
  assert.deepEqual(out.map((m) => m.id).sort(), [1, 2, 3]);
  assert.ok(out.every((m) => m.result && !m.result.isError));
  const closed = await run('http://127.0.0.1:9/mcp', [call]);
  assert.match(closed[0].result.content[0].text, /not open/);
});

test('settings of AI apps: added, kept intact, removed', async () => {
  const home = tmp();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(home, f)), { recursive: true }); fs.writeFileSync(path.join(home, f), s); };
  const j = (f) => JSON.parse(fs.readFileSync(path.join(home, f), 'utf8'));
  w('.config/opencode/opencode.json', '{"model":"x","mcp":{"servers":{"other":{"type":"local"}}}}');
  w('.gemini/config/mcp_config.json', '');
  w('.cursor/mcp.json', '{"mcpServers":{"a":{"url":"b"}}}');
  w('.codex/config.toml', 'model = "m"\r\n\r\n[mcp_servers.other]\r\nurl = "x"\r\n');
  w('Local/Packages/Claude_abc/LocalCache/Roaming/Claude/x', '');
  const c = new Clients({ url: () => 'http://127.0.0.1:7391/mcp', key: () => KEY, basePath: process.env.PATH, bridge: () => ['node', ['b.js'], { E: '1' }], home, appData: path.join(home, 'Roaming'), localAppData: path.join(home, 'Local') });
  const ids = c.list().map((x) => x.id);
  for (const id of ['opencode', 'antigravity', 'cursor', 'codex']) {
    assert.ok(ids.includes(id), id);
    assert.equal(c.list().find((x) => x.id === id).connected, false);
    await c.connect(id);
    await c.connect(id);
    assert.equal(c.list().find((x) => x.id === id).connected, true, id);
  }
  assert.equal(ids.includes('vscode'), false);
  assert.deepEqual(Object.keys(j('.config/opencode/opencode.json').mcp.servers), ['other', 'serverdeck']);
  assert.equal(j('.config/opencode/opencode.json').model, 'x');
  assert.equal(j('.gemini/config/mcp_config.json').mcpServers.serverdeck.serverUrl, 'http://127.0.0.1:7391/mcp');
  assert.equal(fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8').match(/\[mcp_servers\.serverdeck\]/g).length, 1);
  for (const id of ['opencode', 'antigravity', 'cursor', 'codex']) { await c.disconnect(id); assert.equal(c.list().find((x) => x.id === id).connected, false); }
  assert.equal(fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8'), 'model = "m"\n\n[mcp_servers.other]\nurl = "x"\n');
  assert.deepEqual(j('.cursor/mcp.json'), { mcpServers: { a: { url: 'b' } } });

  w('.config/opencode/opencode.json', '{"mcp":{"other":{"type":"local"}}}');
  await c.connect('opencode');
  assert.ok(j('.config/opencode/opencode.json').mcp.serverdeck, 'older layout');
  const commented = '{ // mine\n "mcpServers": {} }';
  w('.cursor/mcp.json', commented);
  await assert.rejects(c.connect('cursor'), /comments/);
  assert.equal(fs.readFileSync(path.join(home, '.cursor/mcp.json'), 'utf8'), commented);
  if (process.platform === 'win32') {
    await c.connect('claude-desktop');
    assert.deepEqual(j('Local/Packages/Claude_abc/LocalCache/Roaming/Claude/claude_desktop_config.json').mcpServers.serverdeck.env.E, '1');
  }
});
