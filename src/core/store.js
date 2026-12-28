'use strict';
// The saved list of servers and settings, one JSON file.
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');

const DEFAULTS = { keepInTray: true, openAtLogin: false, theme: 'system', notify: true, autoUpdate: true };
const valid = (k, v) => (k === 'theme' ? ['system', 'light', 'dark'].includes(v) : typeof v === 'boolean');
const text = (v, max = 4000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Returns a clean server, or throws an Error the user can read. */
function cleanServer(input) {
  const s = {
    id: text(input.id, 64) || randomUUID(),
    name: text(input.name, 80),
    group: text(input.group, 60),
    cwd: text(input.cwd),
    command: text(input.command),
    stopCommand: text(input.stopCommand),
    port: null,
    env: {},
    autoStart: input.autoStart === true,
    autoRestart: input.autoRestart === true,
    envMissing: [], // variables of an imported server that have no value yet
    after: [], // ids of the servers that have to run before this one
  };
  if (!s.name) throw new Error('Please give the server a name.');
  if (!s.cwd || !path.isAbsolute(s.cwd)) throw new Error('Please choose the project folder.');
  if (/[\r\n]/.test(s.command + s.stopCommand)) throw new Error('A command must be on one line.');
  if (input.port !== null && input.port !== undefined && input.port !== '') {
    const p = Number(input.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('The port must be a number from 1 to 65535.');
    s.port = p;
  }
  if (Array.isArray(input.after)) s.after = [...new Set(input.after.map((x) => text(x, 64)))].filter((x) => x && x !== s.id);
  for (const [k, v] of Object.entries(input.env || {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`“${k}” is not a valid variable name.`);
    s.env[k] = String(v);
  }
  if (Array.isArray(input.envMissing)) s.envMissing = [...new Set(input.envMissing)].filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !Object.hasOwn(s.env, k));
  return s;
}

/** All servers that have to run before the one with this id, also indirectly. */
function allBefore(servers, id) {
  const found = new Set();
  for (const todo = [id]; todo.length;) {
    for (const a of servers.find((s) => s.id === todo[0])?.after || []) if (!found.has(a)) { found.add(a); todo.push(a); }
    todo.shift();
  }
  return found;
}

class Store {
  constructor(file) {
    this.file = file;
    this.servers = [];
    this.settings = { ...DEFAULTS };
    this.ai = { on: false, port: 0, key: randomBytes(24).toString('hex') };
    this.problem = null;
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return; }
    try {
      const data = JSON.parse(raw);
      for (const s of data.servers || []) { try { this.servers.push(cleanServer(s)); } catch { /* skip a broken entry */ } }
      for (const s of this.servers) if (allBefore(this.servers, s.id).has(s.id)) s.after = [];
      for (const k of Object.keys(DEFAULTS)) if (valid(k, data.settings?.[k])) this.settings[k] = data.settings[k];
      const ai = data.ai || {};
      if (/^[0-9a-f]{48}$/.test(ai.key)) this.ai = { on: ai.on === true, port: Number.isInteger(ai.port) ? ai.port : 0, key: ai.key };
    } catch {
      // Never overwrite a file we could not read.
      const copy = `${file}.broken-${Date.now()}`;
      fs.copyFileSync(file, copy);
      this.problem = `The saved server list could not be read. A copy is kept at ${copy}`;
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, servers: this.servers, settings: this.settings, ai: this.ai }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  put(input) {
    const s = cleanServer(input);
    const i = this.servers.findIndex((x) => x.id === s.id);
    s.after = s.after.filter((id) => this.servers.some((x) => x.id === id));
    const others = this.servers.filter((x) => x.id !== s.id);
    const loop = s.after.find((id) => allBefore([...others, s], id).has(s.id));
    if (loop) throw new Error(`“${others.find((x) => x.id === loop).name}” already waits for “${s.name}”. They cannot wait for each other.`);
    if (i >= 0) this.servers[i] = s; else this.servers.push(s);
    this.save();
    return s;
  }

  addMany(list) {
    const clean = list.map((x) => cleanServer({ ...x, id: '', after: [] }));
    this.servers.push(...clean);
    this.save();
    return clean;
  }

  /** Entries of an imported list. `known`: key in the list -> id of a server that is here already. */
  addList(list, known = new Map()) {
    const ids = new Map(known);
    const clean = list.map((x) => { const s = cleanServer({ ...x, id: '', after: [], autoStart: false }); ids.set(x.key, s.id); return s; });
    clean.forEach((s, i) => { s.after = (list[i].after || []).map((k) => ids.get(k)).filter((id) => id && id !== s.id); });
    this.servers.push(...clean);
    for (const s of clean) if (allBefore(this.servers, s.id).has(s.id)) s.after = [];
    this.save();
    return clean;
  }

  remove(id) {
    this.servers = this.servers.filter((s) => s.id !== id);
    for (const s of this.servers) s.after = s.after.filter((x) => x !== id);
    this.save();
  }

  setSettings(patch) {
    for (const k of Object.keys(DEFAULTS)) if (valid(k, patch[k])) this.settings[k] = patch[k];
    this.save();
  }
}

module.exports = { Store, cleanServer };
