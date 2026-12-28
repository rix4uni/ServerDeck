'use strict';
// Puts a running server on a trycloudflare.com address, behind the code (gate.js).
const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const dns = require('node:dns/promises');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { Gate } = require('./gate');
const { processName } = require('./ports');

const WIN = process.platform === 'win32';
const MAX_HOURS = 8;
const GONE_MS = 10000; // a restart may take this long before the link is closed

// Cloudflare's own program. The checksums are the ones GitHub lists for this release.
const VERSION = '2026.12.2';
const FILES = {
  'win32-x64': ['cloudflared-windows-amd64.exe', '6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264', 56],
  'darwin-x64': ['cloudflared-darwin-amd64.tgz', 'f64432dc7b116f78f70853900cc2bb2fd8bc2d9b38acd704b23dcdce2cacfa97', 22],
  'darwin-arm64': ['cloudflared-darwin-arm64.tgz', '9a01239dc2fbdb1af4b7ea7230db612069ae2e6a2ca4466ee70e18b04b7156e3', 20],
  'linux-x64': ['cloudflared-linux-amd64', '758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2', 41],
  'linux-arm64': ['cloudflared-linux-arm64', '4dcab96c353485a9b7f3919c2762f2875560553469460c821a696b6f16e2d947', 38],
};
FILES['win32-arm64'] = FILES['win32-x64'];

class Shares extends EventEmitter {
  /** @param dir folder for the tunnel program  @param bin use this program instead (tests) */
  constructor(engine, dir, { bin } = {}) {
    super();
    this.engine = engine;
    this.dir = dir;
    this.map = new Map();
    this.fixedBin = bin;
    this.bin = bin || path.join(dir, `cloudflared-${VERSION}${WIN ? '.exe' : ''}`);
    this.pidFile = path.join(dir, 'tunnels.json');
    engine.on('change', () => this.check());
  }

  ready() { return fs.existsSync(this.bin); }
  need() { const f = FILES[`${process.platform}-${process.arch}`]; return f ? { version: VERSION, mb: f[2] } : null; }

  async install() {
    if (this.ready()) return;
    if (!this.installing) this.installing = this.download().finally(() => { this.installing = null; });
    await this.installing;
  }

  async download() {
    const f = FILES[`${process.platform}-${process.arch}`];
    if (!f) throw new Error('Sharing does not work on this kind of computer.');
    const [name, sum] = f;
    fs.mkdirSync(this.dir, { recursive: true });
    const part = path.join(this.dir, `${name}.part`);
    try {
      let res;
      try { res = await fetch(`https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/${name}`, { signal: AbortSignal.timeout(600000) }); } catch { throw new Error('The download did not work. Please check your internet connection.'); }
      if (!res.ok) throw new Error(`The download did not work (error ${res.status}).`);
      const hash = crypto.createHash('sha256');
      await pipeline(Readable.fromWeb(res.body), async function* (src) { for await (const c of src) { hash.update(c); yield c; } }, fs.createWriteStream(part));
      if (hash.digest('hex') !== sum) throw new Error('The downloaded file is not the original one from Cloudflare. It was deleted.');
      if (name.endsWith('.tgz')) {
        await new Promise((ok, no) => execFile('tar', ['-xzf', part, '-C', this.dir, 'cloudflared'], (e) => (e ? no(e) : ok())));
        fs.renameSync(path.join(this.dir, 'cloudflared'), this.bin);
      } else fs.renameSync(part, this.bin);
      if (!WIN) fs.chmodSync(this.bin, 0o755);
    } finally { fs.rmSync(part, { force: true }); }
  }

  portOf(id) {
    const s = this.engine.server(id);
    const r = this.engine.runtime(id);
    return s && r.status === 'running' ? this.engine.portNow(s) : null;
  }

  snapshot() {
    const out = {};
    for (const [id, s] of this.map) out[id] = { status: s.status, url: s.url, code: s.gate.code, visitors: s.gate.visitors, endsAt: s.endsAt };
    return out;
  }

  async start(id) {
    if (this.map.has(id)) return { ok: true };
    if (!this.portOf(id)) return { ok: false, error: 'Start the server first. Then you can share it.' };
    if (!this.ready()) return { ok: false, reason: 'install', ...this.need() };
    const log = (text, kind = 'info') => this.engine.log(id, text, kind);
    const share = { status: 'starting', url: null, gate: this.listenTo(id, new Gate(() => this.portOf(id))), child: null, endsAt: Date.now() + MAX_HOURS * 3600000, timers: [] };
    this.map.set(id, share);
    this.emit('change');
    share.timers.push(setTimeout(() => this.stop(id, `Sharing ended by itself after ${MAX_HOURS} hours.`), MAX_HOURS * 3600000));
    try {
      await this.open(id, share);
      if (this.map.get(id) !== share) return { ok: false };
      share.status = 'on';
      this.emit('change');
      log(`Shared at ${share.url}. Visitors need the code.`);
      return { ok: true };
    } catch (e) {
      if (this.map.get(id) !== share) return { ok: false };
      this.stop(id, `Sharing did not work: ${e.message}`);
      return { ok: false, error: `Sharing did not work: ${e.message}` };
    }
  }

  listenTo(id, gate) {
    gate.on('entered', (who) => { this.engine.log(id, `Share: someone typed the right code (${who}).`, 'info'); this.emit('change'); });
    gate.on('wrong', (who, blocked) => this.engine.log(id, `Share: wrong code from ${who}.${blocked ? ' Blocked for 15 minutes.' : ''}`, 'fail'));
    return gate;
  }

  /** Makes the way to the gate and sets share.url. The share may be stopped meanwhile (share.closed). */
  async open(id, share) {
    await share.gate.listen();
    if (share.closed) { share.gate.close(); return; }
    await this.tunnel(id, share);
    if (!this.fixedBin) await this.published(share);
  }

  /**
   * A new address needs some seconds until the world knows it. A phone that asks too early
   * remembers "does not exist" for a while, so the link is shown only when it is known.
   * Only the name servers in charge are asked; all others would remember a "no" as well.
   */
  async published(share) {
    const direct = new dns.Resolver({ timeout: 2000, tries: 1 });
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    const end = Date.now() + 12000; // some networks block these questions: then the link is shown after this time
    try {
      const r = await fetch('https://cloudflare-dns.com/dns-query?type=NS&name=trycloudflare.com', { headers: { accept: 'application/dns-json' }, signal: AbortSignal.timeout(4000) });
      const names = (await r.json()).Answer.map((a) => a.data.replace(/\.$/, ''));
      direct.setServers((await Promise.all(names.map((n) => dns.lookup(n, { family: 4 })))).map((a) => a.address));
    } catch {
      while (Date.now() < end && !share.closed) await pause(200);
      return;
    }
    while (Date.now() < end && !share.closed) {
      if ((await direct.resolve4(share.gate.host).catch(() => [])).length) return;
      await pause(700);
    }
  }

  tunnel(id, share) {
    // An own, empty config: a config of the user would switch these free tunnels off.
    const config = path.join(this.dir, 'empty.yml');
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(config, '');
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(TUNNEL_|ELECTRON_)|^NO_AUTOUPDATE$/.test(k)) delete env[k];
    const args = ['tunnel', '--config', config, '--no-autoupdate', '--url', `http://127.0.0.1:${share.gate.port}`];
    const child = this.fixedBin?.endsWith('.js') ? spawn(process.env.NODE_BIN || process.execPath, [this.fixedBin, ...args], { env, windowsHide: true }) : spawn(this.bin, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    share.child = child;
    this.savePids();
    return new Promise((ok, no) => {
      let text = '';
      let done = false;
      const fail = (m) => { if (!done) { done = true; no(new Error(m)); } };
      share.timers.push(setTimeout(() => fail('Cloudflare did not answer in time. Please try again.'), 45000));
      const read = (d) => {
        if (done) return;
        text = (text + d).slice(-20000);
        if (/429 Too Many|error code: 1015/i.test(text)) { fail('Cloudflare asks to wait a few minutes before the next share.'); return; }
        const m = text.match(/https:\/\/((?!api\.)[a-z0-9-]+\.trycloudflare\.com)/);
        if (m && /Registered tunnel connection/.test(text)) {
          done = true;
          share.gate.host = m[1];
          share.url = `https://${m[1]}`;
          ok();
        }
      };
      child.stdout.on('data', read);
      child.stderr.on('data', read);
      child.on('error', (e) => fail(e.message));
      child.on('exit', () => {
        fail('the tunnel program ended. Please check your internet connection.');
        if (this.map.get(id) === share && share.url) this.stop(id, 'Sharing ended: the connection to Cloudflare was lost.');
      });
    });
  }

  renew(id) {
    const s = this.map.get(id);
    if (!s) return { ok: false, error: 'This server is not shared.' };
    s.gate.renew();
    this.engine.log(id, 'Share: new code. Everybody has to type it again.', 'info');
    this.emit('change');
    return { ok: true };
  }

  stop(id, why = 'Sharing stopped.') {
    const s = this.map.get(id);
    if (!s) return { ok: true };
    this.map.delete(id);
    s.closed = true;
    s.timers.forEach(clearTimeout);
    clearTimeout(s.gone);
    s.gate.close();
    if (s.child) s.child.kill();
    this.savePids();
    if (this.engine.server(id)) this.engine.log(id, why, 'info');
    this.emit('change');
    return { ok: true };
  }

  stopAll() { for (const id of [...this.map.keys()]) this.stop(id); }

  /** The link lives through a restart, but not longer than its server. */
  check() {
    for (const [id, s] of this.map) {
      if (this.engine.isAlive(id) || this.engine.runtime(id).retry) { clearTimeout(s.gone); s.gone = null; } else if (!s.gone) s.gone = setTimeout(() => this.stop(id, 'Sharing stopped, because the server stopped.'), GONE_MS);
    }
  }

  // If ServerDeck itself is killed, its tunnels are ended at the next start.
  savePids() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this.pidFile, JSON.stringify([...this.map.values()].map((s) => s.child?.pid).filter(Boolean)));
    } catch { /* only a safety net */ }
  }
  async endLeftovers() {
    let pids = [];
    try { pids = JSON.parse(fs.readFileSync(this.pidFile, 'utf8')); } catch { return; }
    for (const pid of pids) {
      if (Number.isInteger(pid) && pid > 4 && /^cloudflared-20/.test(await processName(pid) || '')) { try { process.kill(pid); } catch { /* gone */ } }
    }
    this.savePids();
  }
}

module.exports = { Shares };
