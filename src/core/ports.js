'use strict';
// Which ports are being listened on, and by which program. Reads the system's own
// table instead of connecting, so single-threaded dev servers are never disturbed.
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const net = require('node:net');

const run = (cmd, args) => new Promise((resolve, reject) => {
  execFile(cmd, args, { windowsHide: true, timeout: 8000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
    // lsof exits with 1 when it finds nothing, which is not a failure
    if (err && !(cmd === 'lsof' && err.code === 1)) reject(err); else resolve(String(out));
  });
});

const portOf = (address) => Number(address.slice(address.lastIndexOf(':') + 1));

// The state word ("LISTENING") is translated on non-English Windows, the remote port 0 is not.
function parseNetstat(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    const c = line.trim().split(/\s+/);
    if (c[0] !== 'TCP' || c.length < 4 || !c[2].endsWith(':0')) continue;
    const port = portOf(c[1]);
    if (port && !map.has(port)) map.set(port, Number(c[c.length - 1]) || null);
  }
  return map;
}

function parseLsof(text) {
  const map = new Map();
  let pid = null;
  for (const line of text.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n') {
      const port = portOf(line);
      if (port && !map.has(port)) map.set(port, pid);
    }
  }
  return map;
}

// Linux: port -> socket inode. The owner is looked up only when somebody asks for it.
function parseProcNet(text) {
  const map = new Map();
  for (const line of text.split('\n').slice(1)) {
    const c = line.trim().split(/\s+/);
    if (c[3] !== '0A') continue;
    map.set(parseInt(c[1].split(':').pop(), 16), c[9]);
  }
  return map;
}

async function readProcNet() {
  const map = new Map();
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const text = await fs.readFile(f, 'utf8').catch(() => '');
    for (const [p, inode] of parseProcNet(text)) if (!map.has(p)) map.set(p, inode);
  }
  return map;
}

async function pidOfInode(inode) {
  const want = `socket:[${inode}]`;
  for (const pid of await fs.readdir('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    const fds = await fs.readdir(`/proc/${pid}/fd`).catch(() => []);
    for (const fd of fds) {
      if (await fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '') === want) return Number(pid);
    }
  }
  return null;
}

/** Windows does not list ports that Docker or WSL publish. Only an attempt to connect shows them. */
const answers = (port) => new Promise((resolve) => {
  const s = net.connect({ port, host: '127.0.0.1' });
  const end = (yes) => { s.destroy(); resolve(yes); };
  s.setTimeout(400, () => end(false));
  s.once('connect', () => end(true)).once('error', () => end(false));
});

/** Map of port -> pid (null when the pid is not known). `check`: ports the caller cares about. */
async function listening(check = []) {
  if (process.platform === 'win32') {
    const map = parseNetstat(await run('netstat', ['-ano']));
    await Promise.all([...new Set(check)].filter((p) => p && !map.has(p)).map(async (p) => { if (await answers(p)) map.set(p, null); }));
    return map;
  }
  if (process.platform === 'linux') {
    return new Map([...await readProcNet()].map(([port]) => [port, null]));
  }
  return parseLsof(await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']));
}

async function processName(pid) {
  try {
    if (process.platform === 'win32') {
      const out = await run('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']);
      return (out.match(/^"([^"]+)"/m) || [])[1] || null;
    }
    if (process.platform === 'linux') return (await fs.readFile(`/proc/${pid}/comm`, 'utf8')).trim() || null;
    return (await run('ps', ['-p', String(pid), '-o', 'comm='])).trim().split('/').pop() || null;
  } catch { return null; }
}

const DOCKER = /^(com\.docker|docker|vpnkit|wslrelay|rootlesskit)/i;

/** Who holds this port: null, or { pid, name, docker, system }. */
async function ownerOf(port) {
  const table = await listening([port]);
  if (!table.has(port)) return null;
  if (process.platform === 'win32' && table.get(port) === null) return { pid: null, name: 'Docker or WSL', docker: true, system: true };
  let pid = table.get(port);
  if (process.platform === 'linux') {
    const inode = (await readProcNet()).get(port);
    pid = inode ? await pidOfInode(inode) : null;
  }
  const name = pid ? await processName(pid) : null;
  return {
    pid, name,
    docker: DOCKER.test(name || ''),
    system: !pid || pid <= 4 || pid === process.pid,
  };
}

/** A port nothing uses now and that is not in `taken`. */
async function freePort(taken, from = 5500) {
  const used = await listening().catch(() => new Map());
  for (let p = from; p < 65535; p++) {
    if (taken.has(p) || used.has(p)) continue;
    const ok = await new Promise((resolve) => {
      const s = net.createServer().once('error', () => resolve(false));
      s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
    });
    if (ok) return p;
  }
  return null;
}

module.exports = { processName, listening, ownerOf, freePort, parseNetstat, parseLsof, parseProcNet };
