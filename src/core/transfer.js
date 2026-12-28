'use strict';
// The server list as a file for another computer. Values of environment variables stay here.
const fs = require('node:fs');
const path = require('node:path');

const FORMAT = 1;
const SECRET = /(pass(word|wd)?|token|secret|api[-_]?key)["']?\s*[=: ]\s*[^\s-]/i;
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Returns { text, secrets }: the file, and the names of servers whose command looks as if it holds a secret. */
function exportList(servers) {
  const list = servers.map((s) => ({
    name: s.name, group: s.group || undefined, folder: s.cwd, command: s.command, stopCommand: s.stopCommand || undefined, port: s.port || undefined,
    // The port is no secret, and without it the server would start somewhere else.
    env: Object.fromEntries([...Object.entries(s.env).map(([k, v]) => [k, /port/i.test(k) && v === String(s.port) ? v : null]), ...s.envMissing.map((k) => [k, null])]),
    autoRestart: s.autoRestart || undefined,
    after: s.after.length ? s.after.map((id) => servers.findIndex((x) => x.id === id)).filter((i) => i >= 0) : undefined,
  }));
  return {
    text: `${JSON.stringify({ app: 'ServerDeck', format: FORMAT, servers: list }, null, 2)}\n`,
    secrets: servers.filter((s) => SECRET.test(`${s.command}\n${s.stopCommand}`)).map((s) => s.name),
  };
}

const str = (v) => (typeof v === 'string' ? v : '');
/** Reads such a file. The entries keep their number as `key`, because others refer to it. */
function readList(text) {
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { data = null; }
  if (!data || data.app !== 'ServerDeck' || !Array.isArray(data.servers)) throw new Error('This file is not a server list from ServerDeck.');
  if (data.format > FORMAT) throw new Error('This list was made with a newer version of ServerDeck. Please update first.');
  return data.servers.slice(0, 1000).map((s, key) => {
    const env = s?.env && typeof s.env === 'object' ? Object.entries(s.env) : [];
    return {
      key, name: str(s?.name), group: str(s?.group), cwd: str(s?.folder), command: str(s?.command), stopCommand: str(s?.stopCommand), port: s?.port ?? null,
      env: Object.fromEntries(env.filter(([, v]) => typeof v === 'string')), envMissing: env.filter(([, v]) => v === null).map(([k]) => k),
      autoRestart: s?.autoRestart === true, after: Array.isArray(s?.after) ? s.after.filter(Number.isInteger) : [],
    };
  }).filter((s) => s.name && s.cwd && !/[\r\n]/.test(s.command + s.stopCommand)).map(check);
}
const check = (s) => ({ ...s, found: path.isAbsolute(s.cwd) && isDir(s.cwd), possible: path.isAbsolute(s.cwd) });

/** D:\Github\shop, now at E:\Code\shop: everything from D:\Github is at E:\Code. */
function rule(from, to) {
  const a = from.split(/[\\/]+/);
  const b = to.split(/[\\/]+/);
  while (a.length > 1 && b.length > 1 && a.at(-1).toLowerCase() === b.at(-1).toLowerCase()) { a.pop(); b.pop(); }
  return a.join('') ? { a, b } : null;
}
const pattern = (r) => new RegExp(`${r.a.map(escape).join('[\\\\/]+')}(?=[\\\\/]|$)`, /^[a-z]:$/i.test(r.a[0]) ? 'i' : '');
const join = (parts, sep) => parts.join(sep) || sep;
function moveCommand(command, r) {
  const find = pattern(r);
  return command.replace(/"[^"]*"|'[^']*'|[^\s"']+/g, (word) => {
    const quoted = /^["']/.test(word);
    const inner = quoted ? word.slice(1, -1) : word;
    const m = inner.match(find);
    // Only a whole path, not the end of a longer one
    if (!m || /[\w\\/.-]$/.test(inner.slice(0, m.index).replace(/^-\w$/, ''))) return word;
    const out = inner.slice(0, m.index) + join(r.b, m[0].includes('\\') ? '\\' : '/') + inner.slice(m.index + m[0].length);
    return quoted ? word[0] + out + word[0] : /\s/.test(out) ? `"${out}"` : out;
  });
}

/** Looks for the folders that are missing here, below (or at) the folder that the user chose. */
function locate(list, base) {
  const rules = [];
  const place = (s, cwd) => {
    const r = rule(s.cwd, cwd);
    if (r && !rules.some((x) => x.a.join('/') === r.a.join('/'))) rules.push(r);
    return { ...s, cwd, r };
  };
  const first = list.map((s) => {
    if (s.found) return s;
    const parts = s.cwd.split(/[\\/]+/).filter((p) => p && !/^[a-z]:$/i.test(p) && p !== '..');
    for (let n = parts.length; n > 0; n--) {
      const cwd = path.join(base, ...parts.slice(-n));
      if (isDir(cwd)) return place(s, cwd);
    }
    return parts.length && parts.at(-1).toLowerCase() === path.basename(base).toLowerCase() ? place(s, base) : s;
  });
  return first.map((s) => {
    let out = s;
    if (!s.found && !s.r) {
      for (const r of rules) { // moved together with another one
        const cwd = s.cwd.replace(pattern(r), () => join(r.b, path.sep)).split(/[\\/]+/).join(path.sep);
        if (cwd !== s.cwd && isDir(cwd)) { out = { ...s, cwd, r }; break; }
      }
    }
    const { r, ...rest } = out;
    if (r) for (const x of [r, ...rules.filter((y) => y !== r)]) { rest.command = moveCommand(rest.command, x); rest.stopCommand = moveCommand(rest.stopCommand, x); if (pattern(x).test(s.command)) break; }
    return check(rest);
  });
}

module.exports = { exportList, readList, locate, moveCommand, rule };
