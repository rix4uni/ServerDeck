'use strict';
// Notices that the packages of a project are not installed yet, and installs them.
const fs = require('node:fs');
const path = require('node:path');
const { quote } = require('./detect');

const WIN = process.platform === 'win32';
const has = (...p) => fs.existsSync(path.join(...p));
const json = (...p) => { try { return JSON.parse(fs.readFileSync(path.join(...p), 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const uses = (command, ...names) => names.some((n) => new RegExp(`(^|[\\\\/\\s"&])${n}(\\.exe|\\.cmd)?"?(\\s|$)`, 'i').test(command));
const unquote = (s) => s.replace(/^"(.*)"$|^'(.*)'$/, '$1$2');

/** The folder a command works in: "npm --prefix ../web run dev" */
function projectDir(s) {
  const m = s.command.match(/\s(?:--prefix|--cwd|--dir|-C)[ =]("[^"]+"|'[^']+'|\S+)/);
  return m ? path.resolve(s.cwd, unquote(m[1])) : s.cwd;
}

function node(s, printed) {
  if (!uses(s.command, 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'node', 'nodemon', 'vite', 'next', 'tsx')) return null;
  const dir = projectDir(s);
  const pkg = json(dir, 'package.json');
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  if (!Object.keys(deps).length) return null;
  // In a workspace the packages can be in a folder above.
  let there = has(dir, 'node_modules') || has(dir, '.pnp.cjs');
  for (let d = path.dirname(dir); !there && d !== path.dirname(d); d = path.dirname(d)) {
    there = (has(d, 'pnpm-workspace.yaml') || !!json(d, 'package.json')?.workspaces) && (has(d, 'node_modules') || has(d, '.pnp.cjs'));
  }
  if (there) { // a new one may have been added to package.json since
    const m = printed.match(/Cannot find (?:module|package) '((?:@[\w.-]+\/)?[\w.-]+)|'([\w-]+)' is not recognized|(?:^|\s)([\w-]+): (?:command )?not found/m);
    if (!m || !(Object.hasOwn(deps, m[1] || '') || ['vite', 'next', 'astro', 'nuxt', 'tsx', 'nodemon'].some((t) => t === (m[2] || m[3]) && Object.hasOwn(deps, t)))) return null;
  }
  const pm = ['pnpm', 'yarn', 'bun'].find((n) => uses(s.command, n))
    || (uses(s.command, 'npm') ? 'npm' : has(dir, 'pnpm-lock.yaml') ? 'pnpm' : has(dir, 'yarn.lock') ? 'yarn' : has(dir, 'bun.lockb') || has(dir, 'bun.lock') ? 'bun' : 'npm');
  return { dir, command: `${pm} install`, file: 'package.json' };
}

function php(s) {
  if (!uses(s.command, 'php')) return null;
  const root = s.command.match(/\s-t\s*("[^"]+"|'[^']+'|\S+)/);
  const web = root && path.resolve(s.cwd, unquote(root[1]));
  for (const dir of new Set([s.cwd, ...(web ? [web, path.dirname(web)] : [])])) {
    const c = json(dir, 'composer.json');
    if (!c || c.config?.['vendor-dir'] || !Object.keys(c.require || {}).some((k) => k.includes('/'))) continue;
    return has(dir, 'vendor', 'autoload.php') ? null : { dir, command: 'composer install', file: 'composer.json' };
  }
  return null;
}

// Python has no fixed place for packages, so only an error tells that one is missing.
function python(s, printed) {
  if (!/ModuleNotFoundError|No module named/.test(printed)) return null;
  const m = s.command.match(/^("[^"]+"|'[^']+'|\S+)/);
  const exe = m && unquote(m[1]);
  if (!exe || !/^(python[\d.]*|py)(\.exe)?$/i.test(path.basename(exe.replace(/\\/g, '/')))) return null;
  const script = s.command.match(/("[^"]+\.py"|'[^']+\.py'|\S+\.py)(\s|$)/);
  const dir = [s.cwd, script && path.dirname(path.resolve(s.cwd, unquote(script[1])))].find((d) => d && has(d, 'requirements.txt'));
  if (!dir) return null;
  const install = '-m pip install -r requirements.txt';
  const full = path.resolve(s.cwd, exe);
  if (/[\\/]/.test(exe) && has(path.dirname(full), '..', 'pyvenv.cfg')) return { dir, command: `${quote(full)} ${install}`, file: 'requirements.txt' };
  // Into the project, never into the Python of the whole computer.
  const own = path.join(dir, '.venv', ...(WIN ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const create = fs.existsSync(own) ? '' : `${m[1]} -m venv .venv && `;
  return { dir, command: `${create}${quote(own)} ${install}`, file: 'requirements.txt', venv: true, startCommand: quote(own) + s.command.slice(m[1].length) };
}

/**
 * What has to be installed before this server can run: null or { dir, command, file, venv, startCommand }.
 * @param printed what the server printed before it failed
 */
function missing(s, printed = '') {
  if (/\b(install|ci)\b/.test(s.command)) return null; // does it itself
  return node(s, printed) || php(s) || python(s, printed);
}

/** Installs, keeps the changed start command, and starts the server. */
async function installAndStart(engine, store, id) {
  const r = await engine.install(id);
  if (!r.ok) return r;
  const s = store.servers.find((x) => x.id === id);
  if (!s) return { ok: false, error: 'This server no longer exists.' };
  if (r.startCommand && s.command === r.oldCommand) store.put({ ...s, command: r.startCommand });
  return engine.start(id, { anyway: true });
}

module.exports = { missing, projectDir, installAndStart };
