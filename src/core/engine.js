'use strict';
// Starts, stops and watches servers. Knows nothing about windows or Electron.
const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { StringDecoder } = require('node:string_decoder');
const fs = require('node:fs');
const ports = require('./ports');
const { missing } = require('./packages');

const WIN = process.platform === 'win32';
const MAX_LINES = 3000;
const MAX_LINE_LENGTH = 4000;
const PATIENCE = 120000; // for a server that has to run first
const STEADY = 60000; // whoever ran this long gets all tries again
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/i;

class Engine extends EventEmitter {
  /** @param getServers function returning the current list of saved servers */
  constructor(getServers, { basePath } = {}) {
    super();
    this.getServers = getServers;
    this.basePath = basePath || process.env.PATH || process.env.Path;
    this.rt = new Map();
    this.table = new Map();
    this.timer = null;
    this.retryDelays = [1000, 5000, 15000];
  }

  server(id) { return this.getServers().find((s) => s.id === id); }

  runtime(id) {
    if (!this.rt.has(id)) {
      this.rt.set(id, {
        status: 'stopped', child: null, startedAt: null, exitCode: null, error: null,
        seenPort: null, background: false, lines: [], n: 0, tries: 0, retry: null, needs: null, installed: false,
      });
    }
    return this.rt.get(id);
  }

  isAlive(id) { return ['waiting', 'installing', 'starting', 'running', 'stopping'].includes(this.runtime(id).status); }

  /** Does this server have its port now, or is it about to take it? */
  holds(id) { return ['starting', 'running', 'stopping'].includes(this.runtime(id).status); }

  /** Servers that have to run before this one and do not run yet. */
  missingBefore(s) { return (s.after || []).filter((id) => this.server(id) && this.runtime(id).status !== 'running'); }

  snapshot() {
    const out = {};
    const servers = this.getServers();
    for (const s of servers) {
      const r = this.runtime(s.id);
      const port = r.status === 'running' && r.seenPort ? r.seenPort : s.port;
      let busy = null;
      if (!this.isAlive(s.id) && s.port && this.table.has(s.port)) {
        const other = servers.find((o) => o.id !== s.id && this.holds(o.id) && this.portNow(o) === s.port);
        busy = { by: other ? other.id : null };
      }
      out[s.id] = {
        status: r.status, port: port || null, startedAt: r.startedAt, exitCode: r.exitCode,
        error: r.error, background: r.background, busy, retry: r.retry, waits: r.status === 'waiting' ? this.missingBefore(s) : null, needs: r.needs && { command: r.needs.command, venv: !!r.needs.venv },
      };
    }
    return out;
  }

  portNow(s) { return this.runtime(s.id).seenPort || s.port; }

  set(id, patch) {
    Object.assign(this.runtime(id), patch);
    this.emit('change');
  }

  log(id, text, kind) {
    const r = this.runtime(id);
    const line = { n: ++r.n, t: Date.now(), kind, text: text.length > MAX_LINE_LENGTH ? text.slice(0, MAX_LINE_LENGTH) + ' …' : text };
    r.lines.push(line);
    if (r.lines.length > MAX_LINES) r.lines.splice(0, r.lines.length - MAX_LINES);
    this.emit('log', id, line);
  }

  clearLog(id) { this.runtime(id).lines = []; }

  env(server) {
    const env = { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', FORCE_COLOR: '1' };
    for (const k of Object.keys(env)) {
      if (/^(ELECTRON_|PORTABLE_EXECUTABLE_|CHROME_CRASHPAD)/.test(k) || k === 'NODE_OPTIONS' || k === 'NO_COLOR') delete env[k];
    }
    // Windows keeps the name as "Path"; two spellings at once would hide one of them.
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k];
    env[WIN ? 'Path' : 'PATH'] = this.basePath;
    return Object.assign(env, server.env);
  }

  spawnShell(server, command) {
    const opts = { cwd: server.cwd, env: this.env(server), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] };
    // Windows: cmd.exe. Elsewhere: sh in its own process group, so the whole family can be stopped.
    const child = WIN ? spawn(command, { ...opts, shell: true }) : spawn('/bin/sh', ['-c', command], { ...opts, detached: true });
    child.stdin.on('error', () => {}); // stays open: some dev servers quit when their input closes
    return child;
  }

  pipe(id, stream, kind) {
    const dec = new StringDecoder('utf8');
    let rest = '';
    let timer = null;
    const out = (raw) => {
      const text = raw.replace(/\r+$/, '').split('\r').pop(); // progress bars rewrite their line
      this.log(id, text, kind);
      this.noticeUrl(id, text);
    };
    const flush = () => { if (rest) { out(rest); rest = ''; } };
    stream.on('data', (chunk) => {
      clearTimeout(timer);
      const parts = (rest + dec.write(chunk)).split('\n');
      rest = parts.pop();
      parts.forEach(out);
      if (rest) timer = setTimeout(flush, 400);
    });
    stream.on('end', () => { clearTimeout(timer); flush(); });
    stream.on('error', () => {});
  }

  noticeUrl(id, text) {
    const r = this.runtime(id);
    if (r.seenPort || !['starting', 'running'].includes(r.status)) return;
    const m = stripAnsi(text).match(LOCAL_URL);
    if (m) { r.seenPort = Number(m[1]); this.emit('change'); this.pollSoon(); }
  }

  /**
   * Result: { ok:true } or { ok:false, error } or { ok:false, reason:'busy', port, owner, by }
   * or { ok:false, reason:'install', command, file, venv }
   * or { ok:false, reason:'before', before, error }: the server `before` has to run first and does not start. `anyway` does not look for missing packages.
   */
  async start(id, { anyway = false, again = false } = {}) {
    let s = this.server(id);
    if (!s) return { ok: false, error: 'This server no longer exists.' };
    if (this.isAlive(id)) return { ok: true };
    if (!s.command) return { ok: false, error: `“${s.name}” has no start command yet.` };
    if (!fs.existsSync(s.cwd)) {
      const error = `Folder not found: ${s.cwd}`;
      this.set(id, { status: 'failed', error, exitCode: null, retry: null, needs: null });
      return { ok: false, error };
    }
    const need = !anyway && !this.runtime(id).installed && missing(s);
    if (need) return { ok: false, reason: 'install', command: need.command, file: need.file, venv: !!need.venv };
    this.dropRetry(id);
    if (!again) this.runtime(id).tries = 0;
    // Claim it before the first await, so a double click cannot start it twice.
    const token = this.runtime(id).token = Symbol('start');
    if (!again && this.missingBefore(s).length) {
      const bad = await this.startBefore(id, s, token);
      if (this.runtime(id).token !== token || this.runtime(id).status !== 'waiting') return { ok: false, error: 'Stopped before it could start.' };
      s = this.server(id);
      if (bad || !s) {
        if (!s) return { ok: false, error: 'This server no longer exists.' };
        const error = `“${s.name}” was not started, because “${this.server(bad.id)?.name}” ${bad.why}.`;
        this.log(id, error, 'fail');
        this.set(id, bad.ask ? { status: 'stopped' } : { status: 'failed', error });
        return { ok: false, reason: 'before', before: bad.id, ask: !!bad.ask, error };
      }
    }
    this.set(id, { status: 'starting', error: null, exitCode: null, needs: null, seenPort: null, background: false, startedAt: Date.now() });

    if (s.port) {
      const by = this.getServers().find((o) => o.id !== id && this.holds(o.id) && this.portNow(o) === s.port);
      const owner = by ? null : await ports.ownerOf(s.port).catch(() => null);
      if (this.runtime(id).token !== token || this.runtime(id).status !== 'starting') return { ok: false, error: 'Stopped before it could start.' };
      if (owner && owner.docker && s.stopCommand) {
        // Its containers are already up, for example since the computer started.
        this.log(id, 'Already running in Docker.', 'info');
        this.set(id, { status: 'running', background: true, startedAt: null });
        return { ok: true };
      }
      if (by || owner) {
        this.set(id, { status: 'stopped', startedAt: null });
        this.pollSoon();
        return { ok: false, reason: 'busy', port: s.port, owner, by: by ? by.id : null };
      }
    }

    this.log(id, `$ ${s.command}`, 'info');
    let child;
    try { child = this.spawnShell(s, s.command); } catch (e) {
      this.set(id, { status: 'failed', error: e.message });
      return { ok: false, error: e.message };
    }
    const r = this.runtime(id);
    r.child = child;
    this.pipe(id, child.stdout, 'out');
    this.pipe(id, child.stderr, 'err');
    child.on('error', (e) => this.log(id, e.message, 'fail'));
    child.on('close', (code, signal) => this.ended(id, child, code, signal));
    child.on('exit', (code, signal) => setTimeout(() => this.ended(id, child, code, signal), 500));
    this.pollSoon();
    return { ok: true };
  }

  /** Starts what has to run first and waits until all of it answers. Result: null or { id, why, ask }. */
  async startBefore(id, s, token) {
    const first = this.missingBefore(s);
    this.log(id, `Waiting for ${first.map((x) => this.server(x).name).join(', ')}.`, 'info');
    this.set(id, { status: 'waiting', error: null, exitCode: null, needs: null, seenPort: null, background: false, startedAt: null });
    const waiting = () => this.runtime(id).token === token && this.runtime(id).status === 'waiting';
    const results = await Promise.all(first.map(async (x) => {
      const r = this.runtime(x);
      if (r.status === 'stopping') await this.waitEnd(x, 65000);
      const res = await this.start(x);
      // A question to the user (port, packages) is asked for the server that has the problem.
      if (!res.ok) return { id: x, why: 'did not start', ask: ['busy', 'install'].includes(res.reason) || res.ask };
      for (let end = Date.now() + PATIENCE; waiting(); await sleep(100)) {
        if (r.status === 'running') return null;
        if (!this.server(x) || (['failed', 'stopped'].includes(r.status) && !r.retry)) return { id: x, why: r.status === 'failed' ? 'failed' : 'was stopped' };
        if (r.status !== 'starting') end = Date.now() + PATIENCE; // it waits itself
        else if (Date.now() > end) return { id: x, why: 'does not answer' };
      }
      return null;
    }));
    return results.find(Boolean) || null;
  }

  /** Starts several servers. Those that wait for others do not hold up the rest. Result: Map id -> result of start(). */
  async startMany(ids, options) {
    const out = new Map();
    const later = [];
    for (const id of ids) {
      const s = this.server(id);
      if (s && this.missingBefore(s).length) later.push(id); else out.set(id, await this.start(id, options));
    }
    await Promise.all(later.map(async (id) => { out.set(id, await this.start(id, options)); }));
    return out;
  }

  ended(id, child, code, signal) {
    const r = this.runtime(id);
    if (r.child !== child) return;
    r.child = null;
    const wanted = r.status === 'stopping';
    const s = this.server(id);
    for (const p of [s?.port, r.seenPort]) this.table.delete(p); // its own; the next look tells if somebody else has it
    if (wanted) this.log(id, 'Stopped.', 'info');
    else if (code === 0 && s && s.stopCommand) {
      // e.g. "docker compose up -d": the command is done, the server goes on in the background
      this.log(id, 'The command finished. The server goes on in the background.', 'info');
      this.set(id, { status: 'running', background: true });
      return;
    } else this.log(id, `The program ended by itself (${signal ? `signal ${signal}` : `exit code ${code}`}).`, code === 0 ? 'info' : 'fail');
    const failed = !wanted && code !== 0;
    const ran = r.status === 'running';
    if (r.startedAt && Date.now() - r.startedAt > STEADY) r.tries = 0;
    this.set(id, {
      status: failed ? 'failed' : 'stopped', exitCode: wanted ? null : code, startedAt: null,
      error: failed ? `The program ended by itself (${signal ? `signal ${signal}` : `exit code ${code}`}).` : null,
      needs: failed && s && !r.installed ? missing(s, this.printed(id)) : null,
    });
    if (failed && s) this.crashed(id, s, ran);
    this.pollSoon();
  }

  /** What the server printed since its last start. */
  printed(id) {
    const { lines } = this.runtime(id);
    return stripAnsi(lines.slice(lines.findLastIndex((l) => l.kind === 'info' && l.text.startsWith('$ ')) + 1).slice(-200).map((l) => l.text).join('\n'));
  }

  // ---- after a crash ----
  /** A server that never ran is not tried again: its command is wrong, and trying does not help. */
  crashed(id, s, ran) {
    const r = this.runtime(id);
    const again = s.autoRestart && !r.needs && (ran || r.tries > 0);
    if (again && r.tries < this.retryDelays.length) {
      const wait = this.retryDelays[r.tries++];
      const retry = { try: r.tries, of: this.retryDelays.length };
      this.set(id, { retry });
      this.log(id, `Starting again in ${Math.ceil(wait / 1000)} s (try ${retry.try} of ${retry.of}).`, 'info');
      r.retryTimer = setTimeout(() => this.tryAgain(id, retry), wait);
      this.emit('crash', id, { retry });
    } else {
      if (again) this.log(id, `It crashed after ${r.tries} tries. ServerDeck does not try again.`, 'fail');
      this.emit('crash', id, { retry: null, gaveUp: !!again });
    }
  }

  async tryAgain(id, retry) {
    const r = this.runtime(id);
    const s = this.server(id);
    if (s && s.port) await this.waitPortFree(s.port, 3000);
    if (r.retry !== retry) return; // stopped or started in the meantime
    if (!s || !s.autoRestart) { this.dropRetry(id); this.emit('change'); return; }
    const res = await this.start(id, { anyway: true, again: true });
    if (res.ok || res.reason !== 'busy') return;
    this.set(id, { status: 'failed', error: `It crashed, and now another program uses port ${res.port}.` });
    this.emit('crash', id, { retry: null, gaveUp: true });
  }

  dropRetry(id) { const r = this.runtime(id); clearTimeout(r.retryTimer); r.retry = null; }

  // ---- packages ----
  /** Runs what `missing` found. Result: { ok:true, oldCommand, startCommand } or { ok:false, error }. */
  async install(id) {
    const s = this.server(id);
    if (!s) return { ok: false, error: 'This server no longer exists.' };
    if (this.isAlive(id)) return { ok: false, error: 'Stop the server first.' };
    const r = this.runtime(id);
    const need = missing(s, r.status === 'failed' ? this.printed(id) : '');
    if (!need) return { ok: true };
    this.dropRetry(id);
    this.set(id, { status: 'installing', error: null, exitCode: null, needs: null, startedAt: Date.now() });
    this.log(id, `$ ${need.command}`, 'info');
    let child;
    const code = await new Promise((resolve) => {
      try { child = r.child = this.spawnShell({ ...s, cwd: need.dir }, need.command); } catch (e) { this.log(id, e.message, 'fail'); resolve(-1); return; }
      this.pipe(id, child.stdout, 'out');
      this.pipe(id, child.stderr, 'err');
      child.on('error', (e) => { this.log(id, e.message, 'fail'); resolve(-1); });
      child.on('close', (c) => resolve(c));
      child.on('exit', (c) => setTimeout(() => resolve(c), 500));
    });
    r.child = null;
    if (r.status !== 'installing') { this.log(id, 'Stopped.', 'info'); this.set(id, { status: 'stopped', startedAt: null }); return { ok: false }; }
    if (code !== 0) {
      const error = `Installing the packages did not work (exit code ${code}).`;
      this.log(id, error, 'fail');
      this.set(id, { status: 'failed', error, startedAt: null });
      return { ok: false, error };
    }
    this.log(id, 'The packages are installed.', 'info');
    this.set(id, { status: 'stopped', startedAt: null, installed: true });
    return { ok: true, oldCommand: s.command, startCommand: need.startCommand };
  }

  async runStopCommand(id, s) {
    this.log(id, `$ ${s.stopCommand}`, 'info');
    return new Promise((resolve) => {
      let child;
      try { child = this.spawnShell(s, s.stopCommand); } catch (e) { this.log(id, e.message, 'fail'); return resolve(false); }
      this.pipe(id, child.stdout, 'out');
      this.pipe(id, child.stderr, 'err');
      const timer = setTimeout(() => { this.log(id, 'The stop command took too long.', 'fail'); killTree(child, true); resolve(false); }, 60000);
      child.on('error', (e) => this.log(id, e.message, 'fail'));
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) this.log(id, `The stop command failed (exit code ${code}).`, 'fail');
        resolve(code === 0);
      });
    });
  }

  async stop(id) {
    const s = this.server(id);
    const r = this.runtime(id);
    if (!s) return { ok: false, error: 'This server no longer exists.' };
    if (r.status === 'stopping') { await this.waitEnd(id, 65000); return { ok: !this.isAlive(id) }; }
    if (r.retry) { this.dropRetry(id); this.log(id, 'Stopped.', 'info'); this.set(id, { status: 'stopped', error: null }); }
    if (!this.isAlive(id)) return { ok: true };
    const child = r.child;
    const wasBackground = r.background;
    const installing = r.status === 'installing' || r.status === 'waiting';
    this.set(id, { status: 'stopping' });
    const stopped = s.stopCommand && !installing ? await this.runStopCommand(id, s) : true;
    if (wasBackground || !child) {
      this.set(id, stopped
        ? { status: 'stopped', background: false, startedAt: null }
        : { status: 'running' });
      this.pollSoon();
      return stopped ? { ok: true } : { ok: false, error: `The stop command of “${s.name}” failed. See its log.` };
    }
    if (r.child === child) await killTree(child, WIN);
    if (!await this.waitEnd(id, 5000)) {
      await killTree(child, true);
      if (!await this.waitEnd(id, 5000)) {
        this.set(id, { status: 'running' });
        return { ok: false, error: `“${s.name}” did not stop.` };
      }
    }
    return { ok: true };
  }

  async waitEnd(id, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (this.runtime(id).status !== 'stopping') return true;
    return false;
  }

  async restart(id) {
    const port = this.portNow(this.server(id));
    const res = await this.stop(id);
    if (!res.ok) return res;
    if (port) await this.waitPortFree(port);
    return this.start(id, { anyway: true });
  }

  async waitPortFree(port, ms = 5000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
      if (!(await ports.listening([port]).catch(() => new Map())).has(port)) return true;
    }
    return false;
  }

  /** Ends a program that was not started here. The caller has asked the user and passes the pid the user saw. */
  async freePort(port, pid) {
    const owner = await ports.ownerOf(port);
    if (!owner) return { ok: true };
    if (owner.pid !== pid) return { ok: false, error: 'Another program is using the port now. Please try again.' };
    if (owner.system || owner.docker) return { ok: false, error: `${owner.name || 'This program'} cannot be stopped from here.` };
    if (WIN) await new Promise((r) => execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => r()));
    else {
      try { process.kill(pid, 'SIGTERM'); } catch { /* reported below */ }
      if (!await this.waitPortFree(port, 3000)) try { process.kill(pid, 'SIGKILL'); } catch { /* reported below */ }
    }
    const ok = await this.waitPortFree(port);
    this.pollSoon();
    return ok ? { ok: true } : { ok: false, error: `Port ${port} is still in use. The program may need administrator rights to stop.` };
  }

  /** On quit, servers that live on in the background (Docker) are left alone. */
  async stopAll({ background = true } = {}) {
    const ids = this.getServers().filter((s) => (this.isAlive(s.id) || this.runtime(s.id).retry) && (background || !this.runtime(s.id).background)).map((s) => s.id);
    // The other way round: first those that need another one.
    const jobs = new Map();
    const job = (id) => {
      if (!jobs.has(id)) jobs.set(id, Promise.all(ids.filter((o) => this.server(o)?.after?.includes(id)).map(job)).then(() => this.stop(id)));
      return jobs.get(id);
    };
    return Promise.all(ids.map(job));
  }

  // ---- watching ports ----
  watch(intervalMs = 4000) { this.interval = intervalMs; this.pollSoon(); }
  unwatch() { clearTimeout(this.timer); this.interval = null; }
  pollSoon() {
    if (!this.interval) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.poll(), 250);
  }

  async poll() {
    if (this.polling) { this.again = true; return; }
    this.polling = true;
    try { this.table = await ports.listening(this.getServers().flatMap((s) => [s.port, this.runtime(s.id).seenPort])); this.apply(); } catch { /* keep the last table */ }
    this.polling = false;
    if (!this.interval) return;
    const starting = this.getServers().some((s) => this.runtime(s.id).status === 'starting');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.poll(), this.again || starting ? 700 : this.interval);
    this.again = false;
  }

  apply() {
    for (const s of this.getServers()) {
      const r = this.runtime(s.id);
      if (r.status !== 'starting' || !r.child) continue;
      if (s.port && this.table.has(s.port)) Object.assign(r, { status: 'running', seenPort: s.port });
      else if (r.seenPort && this.table.has(r.seenPort)) r.status = 'running';
      else if (!s.port && Date.now() - r.startedAt > 1500) r.status = 'running';
    }
    const now = JSON.stringify(this.snapshot());
    if (now !== this.last) { this.last = now; this.emit('change'); }
  }
}

/** Ends a process and everything it started. */
function killTree(child, force) {
  if (!child.pid) return Promise.resolve();
  if (WIN) return new Promise((r) => execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => r()));
  try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already gone */ }
  return Promise.resolve();
}

module.exports = { Engine };
