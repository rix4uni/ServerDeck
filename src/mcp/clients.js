'use strict';
// Writes ServerDeck into the settings of AI apps, so that nobody has to edit files.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { quote, looseJson } = require('../core/detect');

const NAME = 'serverdeck';
const WIN = process.platform === 'win32';
const exists = (p) => fs.existsSync(p);

function readJson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch {
    let commented = false;
    try { looseJson(raw); commented = true; } catch { /* broken */ }
    const e = new Error(commented ? `${file} contains comments, which would get lost. Please add ServerDeck by hand, with “Another AI app” below.` : `${file} is not valid. Please repair it first.`);
    if (commented) e.data = looseJson(raw);
    throw e;
  }
}

/** Keeps the old file next to it and never leaves a half-written one. */
function writeSafe(file, text) {
  const target = exists(file) ? fs.realpathSync(file) : file;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (exists(target)) fs.copyFileSync(target, `${target}.before-serverdeck`);
  const tmp = `${target}.serverdeck-tmp`;
  fs.writeFileSync(tmp, text, { mode: exists(target) ? fs.statSync(target).mode : 0o600 });
  fs.renameSync(tmp, target);
}

class Clients {
  /** @param o { url, key, userData, basePath, bridge: [command, args, env], home, appData, localAppData } */
  constructor(o) {
    this.o = { home: os.homedir(), appData: process.env.APPDATA, localAppData: process.env.LOCALAPPDATA, ...o };
    const h = (...p) => path.join(this.o.home, ...p);
    const roaming = (...p) => (WIN ? path.join(this.o.appData || h('AppData', 'Roaming'), ...p) : process.platform === 'darwin' ? h('Library', 'Application Support', ...p) : h('.config', ...p));
    const auth = () => ({ Authorization: `Bearer ${this.o.key()}` });
    const url = () => this.o.url();

    this.all = [
      {
        id: 'claude-code', name: 'Claude Code', found: () => exists(h('.claude')) || exists(h('.claude.json')), after: 'Start a new Claude Code session to use it.',
        // Claude Code writes its own file all the time, so it is asked to make the change itself.
        entry: () => readJson(process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : h('.claude.json')).mcpServers?.[NAME],
        connect: async () => {
          await this.cli('claude', ['mcp', 'remove', '--scope', 'user', NAME]).catch(() => {});
          await this.cli('claude', ['mcp', 'add', '--scope', 'user', '--transport', 'http', NAME, url(), '--header', `Authorization: Bearer ${this.o.key()}`]);
        },
        disconnect: () => this.cli('claude', ['mcp', 'remove', '--scope', 'user', NAME]),
      },
      this.json('claude-desktop', 'Claude Desktop', () => this.desktopFile(roaming), ['mcpServers'], () => {
        const [command, args, env] = this.o.bridge();
        return { command, args, env: { ...env, SERVERDECK_URL: url(), SERVERDECK_KEY: this.o.key() } };
      }, 'Quit Claude Desktop completely and open it again.'),
      this.json('opencode', 'opencode', () => ['opencode.json', 'opencode.jsonc'].map((f) => h('.config', 'opencode', f)).find(exists) || h('.config', 'opencode', 'opencode.json'),
        (data) => this.opencodePath(data), () => ({ type: 'remote', url: url(), headers: auth(), oauth: false }), 'Start opencode again to use it.', () => exists(h('.config', 'opencode'))),
      this.json('antigravity', 'Antigravity', () => (exists(h('.gemini', 'config')) || !exists(h('.gemini', 'antigravity', 'mcp_config.json')) ? h('.gemini', 'config', 'mcp_config.json') : h('.gemini', 'antigravity', 'mcp_config.json')),
        ['mcpServers'], () => ({ serverUrl: url(), headers: auth() }), 'Refresh the MCP servers in Antigravity, or open it again.', () => exists(h('.gemini', 'config')) || exists(h('.gemini', 'antigravity'))),
      this.json('cursor', 'Cursor', () => h('.cursor', 'mcp.json'), ['mcpServers'], () => ({ url: url(), headers: auth() }), 'Open Cursor again to use it.'),
      this.json('vscode', 'VS Code (Copilot)', () => roaming('Code', 'User', 'mcp.json'), ['servers'], () => ({ type: 'http', url: url(), headers: auth() }), 'Open VS Code again to use it.'),
      {
        id: 'codex', name: 'Codex', found: () => exists(h('.codex')), after: 'Start Codex again to use it.',
        entry: () => { const m = this.toml(h('.codex', 'config.toml')).match(TOML); return m && { text: m[0] }; },
        connect: () => {
          const rest = this.toml(h('.codex', 'config.toml')).replace(TOML, '').trimEnd();
          if (rest.includes(`mcp_servers.${NAME}`)) throw new Error('Codex already has a “serverdeck” entry that ServerDeck did not write. Please remove it first.');
          writeSafe(h('.codex', 'config.toml'), `${rest}${rest ? '\n\n' : ''}[mcp_servers.${NAME}]\nurl = "${url()}"\nhttp_headers = { Authorization = "Bearer ${this.o.key()}" }\n`);
        },
        disconnect: () => { writeSafe(h('.codex', 'config.toml'), `${this.toml(h('.codex', 'config.toml')).replace(TOML, '').trimEnd()}\n`); },
      },
    ];
  }

  toml(file) { try { return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } }

  json(id, name, file, where, value, after, found) {
    const keys = (data) => (typeof where === 'function' ? where(data) : where);
    return {
      id, name, after,
      found: found || (() => exists(path.dirname(file()))),
      entry: () => {
        let data;
        try { data = readJson(file()); } catch (e) { data = e.data || {}; }
        return (typeof where === 'function' ? where(data, true) : where).reduce((o, k) => o?.[k], data)?.[NAME];
      },
      connect: async () => {
        const data = readJson(file());
        let o = data;
        for (const k of await keys(data)) o = o[k] ??= {};
        o[NAME] = value();
        writeSafe(file(), `${JSON.stringify(data, null, 2)}\n`);
      },
      disconnect: async () => {
        const data = readJson(file());
        const o = (await keys(data)).reduce((x, k) => x?.[k], data);
        if (!o?.[NAME]) return;
        delete o[NAME];
        writeSafe(file(), `${JSON.stringify(data, null, 2)}\n`);
      },
    };
  }

  /** The Store version of Claude has its own private copy of %APPDATA%. */
  desktopFile(roaming) {
    if (WIN && this.o.localAppData) {
      const root = path.join(this.o.localAppData, 'Packages');
      let names = [];
      try { names = fs.readdirSync(root).filter((n) => /^Claude_/.test(n)); } catch { /* no Store apps */ }
      for (const n of names) {
        const dir = path.join(root, n, 'LocalCache', 'Roaming', 'Claude');
        if (exists(dir)) return path.join(dir, 'claude_desktop_config.json');
      }
    }
    return roaming('Claude', 'claude_desktop_config.json');
  }

  /** opencode 2 keeps the servers one level deeper than opencode 1. */
  opencodePath(data, quick) {
    if (data.mcp?.servers && !data.mcp.servers.type) return ['mcp', 'servers'];
    if (data.mcp && Object.keys(data.mcp).some((k) => data.mcp[k]?.type)) return ['mcp'];
    if (quick) return ['mcp', 'servers'];
    return this.cli('opencode', ['--version']).then((v) => (/(^|\D)[01]\.\d+\.\d+/.test(v) ? ['mcp'] : ['mcp', 'servers']), () => ['mcp', 'servers']);
  }

  cli(cmd, args) {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH' || k.startsWith('ELECTRON_')) delete env[k];
    env[WIN ? 'Path' : 'PATH'] = this.o.basePath;
    return new Promise((ok, no) => {
      const line = [cmd, ...args].map((a) => quote(a)).join(' ');
      const [sh, flags] = WIN ? [process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`]] : ['/bin/sh', ['-c', line]];
      execFile(sh, flags, { env, cwd: this.o.home, windowsHide: true, timeout: 30000, windowsVerbatimArguments: WIN }, (e, out, err) => {
        if (!e) { ok(String(out)); return; }
        no(new Error(e.code === 127 || e.code === 9009 || /not recognized|not found/i.test(err) ? `The command “${cmd}” was not found on this computer. Please use “Another AI app” below.` : `“${cmd}” said: ${String(err || out || e.message).trim().slice(0, 300)}`));
      });
    });
  }

  list() {
    return this.all.filter((c) => c.found()).map((c) => {
      let entry;
      try { entry = c.entry(); } catch { /* unreadable: not connected */ }
      const t = entry ? JSON.stringify(entry) : '';
      return { id: c.id, name: c.name, connected: t.includes(this.o.key()) && t.includes(this.o.url()) };
    });
  }

  async connect(id) { const c = this.all.find((x) => x.id === id); await c.connect(); return c.after; }
  async disconnect(id) { await this.all.find((x) => x.id === id).disconnect(); }
}

const TOML = new RegExp(`^\\[mcp_servers\\.${NAME}\\]\\nurl = "[^"\\n]*"\\nhttp_headers = \\{ Authorization = "[^"\\n]*" \\}\\n?`, 'm');

module.exports = { Clients };
