'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const makeTmp = require('./tmp');
const { Updates, newer, signList, readList, howInstalled } = require('../src/core/update');
const release = require('../build/release');

const tmp = () => makeTmp('update');
const pair = () => { const k = crypto.generateKeyPairSync('ed25519'); return { secret: k.privateKey, key: k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }; };
const NEW = Buffer.from('the new program '.repeat(20000));
const sha512 = (b) => crypto.createHash('sha512').update(b).digest('hex');

/** A releases page with version 2.0.0, and a copy of version 1.0.0 that is one single file */
async function setup(t, { version = '2.0.0', content = NEW, kind = 'linux-appimage', signer } = {}) {
  const dir = tmp();
  const { secret, key } = pair();
  const target = path.join(dir, 'ServerDeck.bin');
  fs.writeFileSync(target, 'old');
  const site = { list: signList({ version, files: { [`${kind}-x64`]: { name: 'new.bin', size: NEW.length, sha512: sha512(NEW) }, 'win-x': { name: 'a', size: 1, sha512: sha512('') }, 'mac-x': { name: 'a', size: 1, sha512: sha512('') }, 'linux-x': { name: 'a', size: 1, sha512: sha512('') } } }, signer || secret), content, asked: [] };
  const server = http.createServer((q, r) => {
    site.asked.push(q.url);
    if (q.url === '/releases/latest/download/update.json' && site.list) { r.end(site.list); return; }
    if (q.url === `/releases/download/v${version}/new.bin`) { r.end(site.content); return; }
    r.writeHead(404).end();
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.close(); server.closeAllConnections(); });
  const make = (more) => new Updates({ config: { page: `http://127.0.0.1:${server.address().port}/releases`, key }, version: '1.0.0', dir: path.join(dir, 'updates'), how: { kind: 'linux-appimage', target }, arch: 'x64', ...more });
  return { dir, target, site, make, updates: make() };
}

test('finds, downloads and exchanges a new version', async (t) => {
  const { updates, target, site, make, dir } = await setup(t);
  const seen = new Set();
  updates.on('change', () => seen.add(updates.state.status));
  assert.deepEqual((({ status, version, percent }) => [status, version, percent])(await updates.check()), ['ready', '2.0.0', 100]);
  assert.deepEqual([...seen], ['checking', 'downloading', 'ready']);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old', 'nothing changes before the user or the end of the app');
  await updates.check();
  const again = make();
  await again.check();
  assert.equal(again.state.status, 'ready');
  assert.equal(site.asked.filter((u) => u.endsWith('new.bin')).length, 1, 'downloaded only once, also after a new start');
  await updates.prepare();
  assert.ok(fs.readFileSync(target).equals(NEW));
  assert.ok(fs.existsSync(`${target}.old`));
  await make({ version: '2.0.0' }).check();
  assert.ok(!fs.existsSync(`${target}.old`), 'cleaned up by the new version');
  assert.ok(!fs.existsSync(path.join(dir, 'updates', 'new.bin.part')));
});

test('a false version is never used', async (t) => {
  const other = await setup(t, { signer: pair().secret });
  await other.updates.check();
  assert.match(other.updates.state.error, /not signed/);
  assert.equal(other.site.asked.length, 1, 'the file is not even downloaded');

  const { updates, site, target, dir } = await setup(t);
  const real = site.list;
  const o = JSON.parse(real);
  site.list = JSON.stringify({ ...o, data: o.data.replace('2.0.0', '9.0.0') });
  assert.match((await updates.check()).error, /not signed/);
  site.list = real;
  for (const content of [Buffer.from(NEW).fill('x', 0, 1), NEW.subarray(1), Buffer.concat([NEW, NEW])]) {
    site.content = content;
    assert.match((await updates.check()).error, /not the original/);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'updates')), []);
  }
  await assert.rejects(updates.prepare(), /no new version/);
  site.content = NEW;
  assert.equal((await updates.check()).status, 'ready');
  fs.writeFileSync(updates.file.path, 'changed later');
  await assert.rejects(updates.prepare(), /has changed/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old');
  for (const bad of ['', '{}', '[]', 'null', '{"data":"{}","signature":""}']) assert.throws(() => readList(bad, pair().key), /not signed/);
  const k = pair();
  assert.throws(() => readList(signList({ version: '2.0.0', files: { a: { name: '../x', size: 1, sha512: sha512('') } } }, k.secret), k.key), /damaged/);
});

test('no older version, no page, no settings', async (t) => {
  assert.deepEqual([['1.10.0', '1.9.9'], ['2.0.0', '1.99.0'], ['1.0.0', '1.0.0'], ['1.0.0', '1.0.1'], ['x', '1.0.0'], ['2.0.0-beta', '1.0.0']].map(([a, b]) => newer(a, b)), [true, true, false, false, false, false]);
  const { make, site } = await setup(t);
  assert.equal((await make({ version: '2.0.0' }).check()).status, 'latest');
  assert.equal((await make({ version: '3.0.0' }).check()).status, 'latest');
  assert.deepEqual((({ status, version }) => [status, version])(await make({ how: { kind: 'page' } }).check()), ['manual', '2.0.0']);
  site.list = null;
  assert.match((await make().check()).error, /No version has been published/);
  assert.match((await make({ config: { page: 'http://127.0.0.1:1/x', key: 'x' } }).check()).error, /cannot be reached/);
  for (const config of [undefined, {}, { page: 'https://a.example' }, { page: 'http://a.example', key: 'x' }]) assert.equal((await make({ config }).check()).status, 'off');
});

test('knows how it was installed', () => {
  const dir = tmp();
  const exe = path.join(dir, 'ServerDeck.exe');
  assert.equal(howInstalled({ platform: 'win32', env: {}, exe }).kind, 'page');
  fs.writeFileSync(path.join(dir, 'Uninstall ServerDeck.exe'), '');
  assert.equal(howInstalled({ platform: 'win32', env: {}, exe }).kind, 'win-setup');
  assert.deepEqual(howInstalled({ platform: 'win32', env: { PORTABLE_EXECUTABLE_FILE: 'D:\\x.exe' }, exe }), { kind: 'win-portable', target: 'D:\\x.exe' });
  assert.equal(howInstalled({ platform: 'linux', env: { APPIMAGE: '/a' }, exe }).kind, 'linux-appimage');
  assert.equal(howInstalled({ platform: 'darwin', env: {}, exe }).kind, 'page');
});

test('making a release', async () => {
  const dir = tmp();
  const places = { pkg: path.join(dir, 'package.json'), dist: dir, key: path.join(dir, 'secret', 'key.pem') };
  fs.writeFileSync(places.pkg, '{"version":"2.0.0"}');
  await assert.rejects(release.make(places), /First run/);
  assert.throws(() => release.setup('nothing', places), /OWNER\/NAME/);
  assert.equal(release.setup('some/repo', places).isNew, true);
  const { updates } = JSON.parse(fs.readFileSync(places.pkg, 'utf8'));
  assert.equal(updates.page, 'https://github.com/some/repo/releases');
  assert.equal(release.setup('other/repo', places).isNew, false);
  assert.equal(JSON.parse(fs.readFileSync(places.pkg, 'utf8')).updates.key, updates.key, 'the key stays');
  await assert.rejects(release.make(places), /no files of version/);
  fs.writeFileSync(path.join(dir, 'ServerDeck-Setup-2.0.0.exe'), NEW);
  fs.writeFileSync(path.join(dir, 'ServerDeck-Setup-1.0.0.exe'), 'older');
  assert.deepEqual((await release.make(places)).names, ['ServerDeck-Setup-2.0.0.exe', 'update.json']);
  assert.deepEqual(readList(fs.readFileSync(path.join(dir, 'update.json'), 'utf8'), updates.key).files['win-setup-x64'], { name: 'ServerDeck-Setup-2.0.0.exe', size: NEW.length, sha512: sha512(NEW) });
  fs.rmSync(places.key);
  assert.throws(() => release.setup('some/repo', places), /backup/, 'a lost key is not silently replaced');
});
