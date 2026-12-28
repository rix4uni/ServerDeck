'use strict';
// New versions from the releases page. Only files that are signed with the key of the maker are used:
// whoever gets into the page, but does not have that key, cannot give anybody a false version.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');

const APP = 'ServerDeck';
const EVERY = 6 * 3600000;
const FIRST = 20000;
const MAX_FILE = 600 * 1024 * 1024;

const parts = (v) => (/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(v) ? v.split('.').map(Number) : null);
function newer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return false;
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

/** The content of update.json. files: kind -> { name, size, sha512 } */
function signList({ version, files }, privateKey) {
  const data = JSON.stringify({ app: APP, version, files });
  return `${JSON.stringify({ data, signature: crypto.sign(null, Buffer.from(data), privateKey).toString('base64') }, null, 1)}\n`;
}
function readList(text, publicKey) {
  let list = null;
  try {
    const { data, signature } = JSON.parse(text);
    const key = crypto.createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(data), key, Buffer.from(signature, 'base64'))) list = JSON.parse(data);
  } catch { /* not ours */ }
  if (!list || list.app !== APP || !parts(list.version) || typeof list.files !== 'object') throw new Error('The information about the new version is not signed by KrazePlanet. Nothing was installed.');
  for (const f of Object.values(list.files)) if (!/^[\w-][\w.-]*$/.test(f.name) || !(f.size > 0 && f.size <= MAX_FILE) || !/^[0-9a-f]{128}$/.test(f.sha512)) throw new Error('The information about the new version is damaged.');
  return list;
}

function hashOf(file) {
  return new Promise((ok, no) => {
    const h = crypto.createHash('sha512');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('error', no).on('end', () => ok(h.digest('hex')));
  });
}

/** How this copy can be updated. `page`: only by hand, because the system asks for a password or a paid signature. */
function howInstalled({ platform = process.platform, env = process.env, exe = process.execPath } = {}) {
  if (platform === 'win32') {
    if (env.PORTABLE_EXECUTABLE_FILE) return { kind: 'win-portable', target: env.PORTABLE_EXECUTABLE_FILE };
    if (fs.existsSync(path.join(path.dirname(exe), `Uninstall ${path.basename(exe)}`))) return { kind: 'win-setup' };
  }
  if (platform === 'linux' && env.APPIMAGE) return { kind: 'linux-appimage', target: env.APPIMAGE };
  return { kind: 'page' };
}
const PREFIX = { win32: 'win-', darwin: 'mac-', linux: 'linux-' };

class Updates extends EventEmitter {
  /** @param config { page: address of the releases page, key: public key }  @param dir folder for downloads, used by nothing else */
  constructor({ config, version, dir, how = howInstalled(), arch = process.arch, get = fetch }) {
    super();
    const ok = config?.key && /^(https:\/\/|http:\/\/127\.0\.0\.1:)/.test(config?.page || '');
    Object.assign(this, { page: ok ? config.page.replace(/\/+$/, '') : null, key: config?.key, current: version, dir, how, arch, get });
    this.state = { status: ok ? 'idle' : 'off', version: null, percent: 0, error: null, checkedAt: null };
  }

  /** off, idle, checking, latest, manual (new, but only by hand), downloading, ready, failed */
  set(change) { Object.assign(this.state, change); this.emit('change'); }

  check() {
    if (!this.page) return Promise.resolve(this.state);
    return (this.job ||= this.look().catch((e) => this.set({ status: 'failed', error: e.message })).then(() => this.state).finally(() => { this.job = null; }));
  }

  async ask(url, ms) {
    let res;
    try { res = await this.get(url, { signal: AbortSignal.timeout(ms), cache: 'no-store' }); } catch { throw new Error('The page with new versions cannot be reached. Please check your internet connection.'); }
    if (!res.ok) throw new Error(res.status === 404 ? 'No version has been published yet.' : `The page with new versions answered with error ${res.status}.`);
    return res;
  }

  async look() {
    if (this.state.status !== 'ready') this.set({ status: 'checking', error: null });
    this.clean();
    const text = await (await this.ask(`${this.page}/latest/download/update.json`, 20000)).text();
    const list = readList(text, this.key);
    const checkedAt = Date.now();
    if (this.state.status === 'ready' && list.version === this.state.version) { this.set({ checkedAt }); return; }
    const { kind } = this.how;
    const file = list.files[`${kind}-${this.arch}`];
    const byHand = !file && Object.keys(list.files).some((k) => k.startsWith(PREFIX[process.platform]));
    if (!newer(list.version, this.current) || (!file && !byHand)) { this.file = null; this.set({ status: 'latest', version: null, checkedAt }); return; }
    if (byHand) { this.set({ status: 'manual', version: list.version, checkedAt }); return; }
    this.set({ status: 'downloading', version: list.version, percent: 0, checkedAt });
    await this.download(list.version, file);
    this.set({ status: 'ready' });
  }

  async download(version, file) {
    fs.mkdirSync(this.dir, { recursive: true });
    const to = path.join(this.dir, file.name);
    for (const f of fs.readdirSync(this.dir)) if (f !== file.name) fs.rmSync(path.join(this.dir, f), { force: true });
    if (!fs.existsSync(to) || await hashOf(to) !== file.sha512) {
      const part = `${to}.part`;
      const res = await this.ask(`${this.page}/download/v${version}/${file.name}`, 3600000);
      const out = await fs.promises.open(part, 'w');
      let size = 0;
      try {
        for await (const d of res.body) {
          size += d.length;
          if (size > file.size) break;
          await out.write(d);
          const percent = Math.floor((size / file.size) * 100);
          if (percent !== this.state.percent) this.set({ percent });
        }
      } catch { throw new Error('The download of the new version was interrupted.'); } finally { await out.close(); }
      if (size !== file.size || await hashOf(part) !== file.sha512) { fs.rmSync(part, { force: true }); throw new Error('The downloaded file is not the original one. It was deleted.'); }
      fs.renameSync(part, to);
    }
    this.file = { path: to, sha512: file.sha512 };
  }

  /** Last check, and for a single file the exchange. Afterwards the app has to end and call finish(). */
  async prepare() {
    if (this.state.status !== 'ready') throw new Error('There is no new version to install.');
    const { path: from, sha512 } = this.file;
    if (!fs.existsSync(from) || await hashOf(from) !== sha512) { this.file = null; this.set({ status: 'idle', version: null }); throw new Error('The downloaded file has changed. Please check for updates again.'); }
    const { kind, target } = this.how;
    if (kind === 'win-setup') return;
    const old = `${target}.old`;
    try {
      fs.rmSync(old, { force: true });
      fs.renameSync(target, old); // possible while it runs, deleting is not
      try { fs.copyFileSync(from, target); fs.chmodSync(target, 0o755); } catch (e) { fs.rmSync(target, { force: true }); fs.renameSync(old, target); throw e; }
    } catch (e) { throw new Error(`ServerDeck cannot replace ${target} (${e.code || e.message}). Download the new version by hand.`); }
  }

  /** Called as the very last thing. */
  finish(restart) {
    const { kind, target } = this.how;
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(PORTABLE_EXECUTABLE_|APPIMAGE$|APPDIR$|ARGV0$|OWD$)/.test(k)) delete env[k];
    const run = (file, args) => spawn(file, args, { detached: true, stdio: 'ignore', env, cwd: path.dirname(file) }).on('error', () => {}).unref();
    if (kind === 'win-setup') run(this.file.path, ['--updated', '/S', ...(restart ? ['--force-run'] : [])]);
    else if (restart) run(target, []);
  }

  /** The file that was exchanged last time */
  clean() { if (this.how.target) { try { fs.rmSync(`${this.how.target}.old`, { force: true }); } catch { /* still in use, next time */ } } }

  follow(wanted, first = FIRST) {
    if (!this.page) return;
    const turn = async () => { if (wanted()) await this.check(); if (!this.closed) this.timer = setTimeout(turn, EVERY); };
    this.timer = setTimeout(turn, first);
  }

  close() { this.closed = true; clearTimeout(this.timer); }
}

module.exports = { Updates, newer, signList, readList, hashOf, howInstalled };
