'use strict';
// How much memory and CPU each server uses, with everything it has started.
const { execFile, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const readline = require('node:readline');

const EVERY = 3000;
const DOCKER_EVERY = 10000;

// Readers. tree(): Map pid -> { ppid, start }; counters(pids): Map pid -> { cpu, memory, start }.
// cpu in ms since the process started, memory in bytes, start in ms (0: not known).

/** Windows: one hidden PowerShell that stays open, because starting one each time costs more than the measuring. */
const SCRIPT = `
$ErrorActionPreference='Stop'; $known=@{}; $out=[Console]::Out;
while (($l=[Console]::In.ReadLine()) -ne $null) { try {
  if ($l -eq 'R') { $known=@{} }
  if ($l -eq 'T') {
    $now=@{}; foreach ($p in [Diagnostics.Process]::GetProcesses()) { $now[$p.Id]=1; $p.Dispose() }
    foreach ($k in @($known.Keys)) { if (!$now[$k]) { $known.Remove($k); $out.WriteLine('G '+$k) } }
    $new=@($now.Keys | Where-Object { !$known[$_] });
    if ($new.Count) {
      $w=''; if ($new.Count -le 40) { $w=' where '+(($new | ForEach-Object { 'ProcessId='+$_ }) -join ' or ') }
      foreach ($r in ([wmisearcher]('select ProcessId,ParentProcessId,CreationDate from Win32_Process'+$w)).Get()) {
        $s=0; if ($r['CreationDate']) { $s=[long]([Management.ManagementDateTimeConverter]::ToDateTime($r['CreationDate']).ToUniversalTime().Ticks/10000) }
        $known[[int]$r['ProcessId']]=1; $out.WriteLine('P '+$r['ProcessId']+' '+$r['ParentProcessId']+' '+$s)
      }
    }
  }
  if ($l[0] -eq 'C') {
    $ids=@($l.Substring(2).Split(' ')); $m=@{};
    try { foreach ($r in ([wmisearcher]('select IDProcess,WorkingSetPrivate from Win32_PerfRawData_PerfProc_Process where '+(($ids | ForEach-Object { 'IDProcess='+$_ }) -join ' or '))).Get()) { $m[[string]$r['IDProcess']]=$r['WorkingSetPrivate'] } } catch {}
    foreach ($i in $ids) { try {
      $p=[Diagnostics.Process]::GetProcessById([int]$i); $b=$m[$i]; if (!$b) { $b=$p.PrivateMemorySize64 }
      $out.WriteLine('C '+$i+' '+[long]$p.TotalProcessorTime.TotalMilliseconds+' '+$b+' '+[long]($p.StartTime.ToUniversalTime().Ticks/10000)); $p.Dispose()
    } catch {} }
  }
} catch { $out.WriteLine('E') }
$out.WriteLine('.') }`;

class WindowsReader {
  constructor() { this.known = new Map(); this.turn = 0; }

  ask(line) {
    if (!this.child) {
      const c = this.child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT.replace(/\s*\n\s*/g, ' ')], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
      this.lines = [];
      c.stdin.on('error', () => {});
      const gone = () => { if (this.child === c) { this.child = null; this.known.clear(); } this.wait?.no(new Error('The measuring program ended.')); };
      c.on('error', gone).on('exit', gone);
      readline.createInterface({ input: c.stdout }).on('line', (l) => { if (l === '.') { const w = this.wait; const got = this.lines; this.lines = []; w?.ok(got); } else this.lines.push(l); });
    }
    return new Promise((ok, no) => {
      const timer = setTimeout(() => { this.close(); no(new Error('The measuring took too long.')); }, 15000);
      const end = (fn) => (v) => { clearTimeout(timer); this.wait = null; fn(v); };
      this.wait = { ok: end(ok), no: end(no) };
      this.child.stdin.write(`${line}\n`);
    });
  }

  async tree() {
    // Now and then from the start, in case Windows has given an old number to a new process.
    if (this.child && ++this.turn % 20 === 0) { await this.ask('R'); this.known.clear(); }
    for (const l of await this.ask('T')) {
      const [kind, pid, ppid, start] = l.split(' ');
      if (kind === 'P') this.known.set(Number(pid), { ppid: Number(ppid), start: Number(start) });
      if (kind === 'G') this.known.delete(Number(pid));
      if (kind === 'E') throw new Error('Windows did not answer.');
    }
    return this.known;
  }

  async counters(pids) {
    const out = new Map();
    for (const l of await this.ask(`C ${pids.join(' ')}`)) {
      const [kind, pid, cpu, memory, start] = l.split(' ');
      if (kind === 'C') out.set(Number(pid), { cpu: Number(cpu), memory: Number(memory), start: Number(start) });
    }
    return out;
  }

  close() { const c = this.child; this.child = null; this.known.clear(); if (c) { c.stdin.end(); c.kill(); } }
}

class LinuxReader {
  async stat(pid) {
    const text = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
    if (!text) return null;
    const f = text.slice(text.lastIndexOf(')') + 2).split(' '); // the name before may contain spaces
    return { ppid: Number(f[1]), cpu: (Number(f[11]) + Number(f[12])) * 10, start: Number(f[19]) * 10 }; // 100 ticks per second
  }

  async tree() {
    const map = new Map();
    await Promise.all((await fs.readdir('/proc')).filter((n) => /^\d+$/.test(n)).map(async (n) => { const s = await this.stat(n); if (s) map.set(Number(n), s); }));
    return map;
  }

  async counters(pids) {
    const map = new Map();
    await Promise.all(pids.map(async (pid) => {
      const s = await this.stat(pid);
      // Pss shares out memory that several processes have in common, so nothing is counted twice.
      const kb = (await fs.readFile(`/proc/${pid}/smaps_rollup`, 'utf8').catch(() => '')).match(/^Pss:\s+(\d+)/m)
        || (await fs.readFile(`/proc/${pid}/status`, 'utf8').catch(() => '')).match(/^VmRSS:\s+(\d+)/m);
      if (s && kb) map.set(pid, { ...s, memory: Number(kb[1]) * 1024 });
    }));
    return map;
  }

  close() {}
}

function parsePs(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)$/);
    if (m) map.set(Number(m[1]), { ppid: Number(m[2]), memory: Number(m[3]) * 1024, start: 0, cpu: Math.round((((Number(m[4] || 0) * 24 + Number(m[5] || 0)) * 60 + Number(m[6])) * 60 + Number(m[7])) * 1000) });
  }
  return map;
}
class MacReader {
  async tree() {
    this.last = parsePs(await new Promise((ok, no) => { execFile('ps', ['-axo', 'pid=,ppid=,rss=,time='], { timeout: 8000, maxBuffer: 1 << 24, env: { ...process.env, LC_ALL: 'C' } }, (e, o) => (e ? no(e) : ok(o))); }));
    return this.last;
  }

  async counters(pids) { return new Map(pids.filter((p) => this.last.has(p)).map((p) => [p, this.last.get(p)])); }
  close() {}
}

const UNIT = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4 };
/** Output of "docker compose stats": the containers of one project, added up. */
function parseDocker(text, cores) {
  const out = { cpu: 0, memory: 0, processes: 0 };
  let any = false;
  for (const line of text.split('\n')) {
    let c;
    try { c = JSON.parse(line); } catch { continue; }
    const m = String(c.MemUsage).match(/^([\d.]+)\s*([kKMGT]?i?B)/);
    if (!m) continue;
    any = true;
    out.memory += Number(m[1]) * UNIT[m[2].toUpperCase()];
    out.cpu += (parseFloat(c.CPUPerc) || 0) / cores; // Docker counts one core as 100 %
    out.processes += Number(c.PIDs) || 0;
  }
  return any ? out : null;
}
const IN_DOCKER = /(^|[\\/\s"])docker(-compose)?(\.exe)?"?\s/i;
/** "docker compose -f x up -d" -> "docker compose -f x stats ..." */
function dockerStats(command) {
  const m = command.match(/^(.*?docker(?:\.exe)?"?\s+compose\b.*?|.*?docker-compose(?:\.exe)?"?.*?)\s+up\b/i);
  return m && !/[&|;]/.test(m[1]) ? `${m[1]} stats --no-stream --format json` : null;
}

class Usage extends EventEmitter {
  constructor(engine, reader) {
    super();
    this.engine = engine;
    this.reader = reader || (process.platform === 'win32' ? new WindowsReader() : process.platform === 'linux' ? new LinuxReader() : new MacReader());
    this.cores = os.cpus().length || 1;
    this.data = {};
    this.docker = new Map(); // id -> { at, value, busy }
    this.members = new Map(); // id -> Map pid -> start
    this.before = null; // { at, counters }
    this.failures = 0;
  }

  /** { id: { cpu, memory, processes } }. cpu in % of the whole computer, null until it is known; docker: true when only Docker knows it. */
  snapshot() { return this.data; }

  sample() { return (this.running ||= this.measure().finally(() => { this.running = null; })); }

  async measure() {
    const alive = this.engine.getServers().filter((s) => this.engine.isAlive(s.id));
    const own = alive.filter((s) => !IN_DOCKER.test(s.command) && this.engine.runtime(s.id).child?.pid);
    for (const id of this.members.keys()) if (!own.some((s) => s.id === id)) this.members.delete(id);
    const data = {};
    if (own.length) {
      const tree = await this.reader.tree();
      const children = new Map();
      for (const [pid, p] of tree) children.set(p.ppid, [...(children.get(p.ppid) || []), pid]);
      const sets = own.map((s) => {
        const root = this.engine.runtime(s.id).child?.pid;
        // Those found before stay, also when the process between them and the server has ended.
        const old = [...(this.members.get(s.id) || [])].filter(([pid, start]) => tree.get(pid)?.start === start).map(([pid]) => pid);
        const set = new Map();
        for (const todo = [root, ...old]; todo.length;) {
          const pid = todo.pop();
          const p = tree.get(pid);
          if (!p || set.has(pid)) continue;
          set.set(pid, p.start);
          // A child is never older than its parent; if so, the number was used again.
          for (const c of children.get(pid) || []) if (tree.get(c).start >= p.start) todo.push(c);
        }
        this.members.set(s.id, set);
        return [s.id, set];
      });
      const pids = [...new Set(sets.flatMap(([, set]) => [...set.keys()]))];
      const at = performance.now();
      const now = pids.length ? await this.reader.counters(pids) : new Map();
      const { before } = this;
      for (const [id, set] of sets) {
        const sum = { cpu: before?.ids.has(id) ? 0 : null, memory: 0, processes: 0 };
        for (const [pid, start] of set) {
          const c = now.get(pid);
          if (!c || Math.abs(c.start - start) > 1500) continue;
          sum.memory += c.memory;
          sum.processes++;
          if (sum.cpu === null) continue;
          const was = before.counters.get(pid);
          sum.cpu += Math.max(0, c.cpu - (was && was.start === c.start ? was.cpu : 0));
        }
        if (sum.cpu !== null) sum.cpu = Math.min(100, (sum.cpu / (at - before.at) / this.cores) * 100);
        if (sum.processes) data[id] = sum;
      }
      this.before = { at, counters: now, ids: new Set(sets.map(([id]) => id)) };
    } else this.before = null;
    for (const s of alive) if (IN_DOCKER.test(s.command)) data[s.id] = this.fromDocker(s);
    this.data = data;
    this.emit('change');
  }

  /** Docker needs about two seconds for an answer, so the last one is shown until then. */
  fromDocker(s) {
    const command = dockerStats(s.command);
    const d = this.docker.get(s.id) || { at: 0, value: null, asking: null };
    this.docker.set(s.id, d);
    if (command && !d.asking && Date.now() - d.at > DOCKER_EVERY) {
      d.asking = new Promise((resolve) => {
        let out = '';
        let child;
        const end = () => { clearTimeout(timer); d.at = Date.now(); d.value = parseDocker(out, this.cores); d.asking = null; resolve(); };
        const timer = setTimeout(() => { child?.kill(); end(); }, 15000);
        try { child = this.engine.spawnShell(s, command); } catch { end(); return; }
        child.stdout.on('data', (x) => { out += x; });
        child.stderr.resume();
        child.on('error', end).on('close', end);
      });
    }
    return { cpu: null, memory: null, processes: null, ...d.value, docker: true };
  }

  /** Measures again and again while `wanted()` says that somebody looks. */
  follow(wanted) {
    this.wanted = wanted;
    const turn = async () => {
      this.timer = null;
      let next = EVERY;
      if (this.isWanted()) {
        try {
          await this.sample();
          this.failures = 0;
          if (Object.values(this.data).some((d) => d.cpu === null && !d.docker)) next = 1000;
        } catch { this.failures++; }
      } else this.rest();
      if (this.wanted) this.timer = setTimeout(turn, next);
    };
    this.turn = turn;
    turn();
  }

  isWanted() { return this.failures < 5 && !!this.wanted?.() && this.engine.getServers().some((s) => this.engine.isAlive(s.id)); }
  soon() { if (this.timer) { clearTimeout(this.timer); this.turn(); } }
  rest() {
    if (this.running) return;
    this.reader.close();
    this.before = null;
    if (Object.keys(this.data).length) { this.data = {}; this.emit('change'); }
  }

  /** One complete measurement, for somebody who asks once. */
  async once() {
    if (!this.isWanted() || !this.before) {
      await this.sample();
      await Promise.all([new Promise((r) => setTimeout(r, 1000)), ...[...this.docker.values()].map((d) => d.asking)]);
      await this.sample();
    }
    const { data } = this;
    if (!this.isWanted()) this.reader.close();
    return data;
  }

  close() { this.wanted = null; clearTimeout(this.timer); this.reader.close(); }
}

module.exports = { Usage, parsePs, parseDocker, dockerStats };
