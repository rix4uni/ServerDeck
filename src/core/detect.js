'use strict';
// Looks into a folder and works out how its projects are started.
const fs = require('node:fs');
const path = require('node:path');

const WIN = process.platform === 'win32';
const SKIP = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'venv', 'env', '__pycache__', 'coverage', 'bower_components', 'site-packages', 'public', 'static', 'assets']);
const PY = WIN ? 'python' : 'python3';

const has = (dir, ...f) => fs.existsSync(path.join(dir, ...f));
const read = (dir, f) => { try { return fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, ''); } catch { return ''; } };

/** One argument, written so that the system's shell reads it back unchanged. */
function quote(arg, win = WIN) {
  if (/^[\w@%+=:,./\\-]+$/.test(arg) && (win || !arg.includes('\\'))) return arg;
  if (win) return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** JSON as editors allow it: with comments and trailing commas. Strings are left alone. */
function looseJson(raw) {
  const noComments = raw.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '"' ? m : ''));
  return JSON.parse(noComments.replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, (m) => (m[0] === '"' ? m : '')));
}

function fromLaunchJson(dir) {
  const raw = read(dir, path.join('.claude', 'launch.json'));
  if (!raw) return [];
  let data;
  try { data = looseJson(raw); } catch { return []; }
  return (Array.isArray(data.configurations) ? data.configurations : []).filter((c) => c && c.name).map((c) => {
    const args = Array.isArray(c.runtimeArgs) ? c.runtimeArgs.map(String) : [];
    return {
      name: String(c.name),
      cwd: c.cwd ? path.resolve(dir, String(c.cwd)) : dir,
      command: c.runtimeExecutable ? [String(c.runtimeExecutable), ...args].map((a) => quote(a)).join(' ') : '',
      port: Number.isInteger(c.port) ? c.port : null,
      env: c.env && typeof c.env === 'object' ? c.env : {},
      kind: 'launch.json',
    };
  });
}

function composePort(yaml) {
  // "8080:80", 127.0.0.1:8080:80 and ${PORT:-8080}:80
  const plain = yaml.replace(/#.*$/gm, '').replace(/\$\{\w+:?-([^}]*)\}/g, '$1');
  const m = plain.match(/ports:\s*(?:\[\s*|\n\s*-\s*)["']?(?:[\d.]+:)?(\d{2,5}):\d+/);
  return m ? Number(m[1]) : null;
}

/** Suggestions for exactly this folder. `next()` gives a free port number. */
async function detectHere(dir, next) {
  const found = [];
  const name = path.basename(dir) || dir;
  const add = (kind, command, port, extra) => found.push({ name, cwd: dir, command, port: port || null, env: {}, kind, ...extra });

  if (has(dir, 'package.json')) {
    let pkg = {};
    try { pkg = JSON.parse(read(dir, 'package.json')); } catch { /* not readable, no suggestion */ }
    const scripts = pkg.scripts || {};
    const script = ['dev', 'develop', 'start', 'serve'].find((k) => scripts[k]);
    if (script) {
      const pm = has(dir, 'pnpm-lock.yaml') ? 'pnpm' : has(dir, 'yarn.lock') ? 'yarn' : has(dir, 'bun.lockb') || has(dir, 'bun.lock') ? 'bun' : 'npm';
      const m = scripts[script].match(/(?:--port[ =]|-p[ =]?|\bPORT=)(\d{2,5})\b/);
      add('Node.js', `${pm} run ${script}`, m && Number(m[1]));
    }
  }
  if (has(dir, 'manage.py')) {
    const venv = ['.venv', 'venv', 'env'].map((v) => path.join(v, WIN ? 'Scripts\\python.exe' : 'bin/python')).find((p) => has(dir, p));
    const port = await next(8000);
    add('Django', `${venv ? quote(WIN ? venv : `./${venv}`) : PY} manage.py runserver ${port}`, port);
  }
  if (has(dir, 'artisan')) { const port = await next(8000); add('Laravel', `php artisan serve --port=${port}`, port); }
  const compose = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].find((f) => has(dir, f));
  if (compose) add('Docker Compose', 'docker compose up', composePort(read(dir, compose)), { stopCommand: 'docker compose stop' });
  if (has(dir, 'hugo.toml') || has(dir, 'hugo.yaml') || (has(dir, 'config.toml') && has(dir, 'archetypes'))) {
    const port = await next(1313); add('Hugo', `hugo server --port ${port}`, port);
  }
  if (has(dir, 'Gemfile') && has(dir, '_config.yml')) { const port = await next(4000); add('Jekyll', `bundle exec jekyll serve --port ${port}`, port); }
  if (has(dir, 'Gemfile') && has(dir, 'bin', 'rails')) { const port = await next(3000); add('Rails', `ruby bin/rails server -p ${port}`, port); }
  if (has(dir, 'go.mod') && has(dir, 'main.go')) add('Go', 'go run .');
  if (has(dir, 'Cargo.toml') && has(dir, 'src', 'main.rs')) add('Rust', 'cargo run');

  if (!found.length) {
    const webRoot = has(dir, 'public', 'index.php') ? 'public' : '.';
    if (has(dir, webRoot, 'index.php')) {
      const port = await next(8000); add('PHP', `php -S localhost:${port} -t ${webRoot}`, port);
    } else if (has(dir, 'index.html')) {
      const port = await next(5500); add('Static site', `${PY} -m http.server ${port}`, port);
    }
  }
  return found;
}

/**
 * Suggestions for a folder and the projects inside it.
 * @param nextPort async (from) => free port
 */
async function scan(root, nextPort, { depth = 2, maxDirs = 400 } = {}) {
  const launch = [];
  const projects = [];
  let visited = 0;
  const walk = async (dir, level) => {
    if (++visited > maxDirs) return;
    launch.push(...fromLaunchJson(dir));
    const here = await detectHere(dir, nextPort);
    projects.push(...here);
    // Inside a static or PHP site every folder has an index file; those are pages, not projects.
    if (level >= depth || here.some((h) => h.kind === 'Static site' || h.kind === 'PHP')) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name.toLowerCase())) await walk(path.join(dir, e.name), level + 1);
    }
  };
  await walk(path.resolve(root), 0);
  // An entry that only names an address gets the command of the project on the same port.
  for (const l of launch.filter((x) => !x.command && x.port)) {
    const i = projects.findIndex((p) => p.port === l.port);
    if (i >= 0) Object.assign(l, { ...projects.splice(i, 1)[0], name: l.name, kind: l.kind });
  }
  return [...launch, ...projects];
}

module.exports = { scan, detectHere, quote, looseJson, composePort };
