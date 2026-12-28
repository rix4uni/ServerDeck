'use strict';
// Gives a server another port, in its start command or in the way its tool expects.
const fs = require('node:fs');
const path = require('node:path');
const { projectDir } = require('./packages');
const ports = require('./ports');

const read = (...p) => { try { return fs.readFileSync(path.join(...p), 'utf8'); } catch { return ''; } };

// Tools with an option for the port. They only match when no port is given yet.
const OPTIONS = [
  [/\brunserver(?=\s*$|\s+-)/, (n) => `runserver ${n}`],
  [/\bhttp\.server(?=\s*$|\s+-)/, (n) => `http.server ${n}`],
  [/\b(artisan serve|hugo serve(?:r)?|flask run|jekyll serve)\b/, (n, m) => `${m} --port ${n}`],
  [/\brails (?:server|s)\b/, (n, m) => `${m} -p ${n}`],
  [/\buvicorn\b/, (n, m) => `${m} --port ${n}`],
];
// Node tools, when they are the last thing a script does. Options go to the end of the line.
const NODE_TOOL = /(?:^|\s)(vite|next (?:dev|start)|astro (?:dev|preview)|nuxt|nuxi|ng serve|vue-cli-service serve|webpack serve|webpack-dev-server|gatsby develop|http-server)(?=\s|$)[^&|;]*$/;
const HAS_PORT = /(--port|\s-p)[ =]?\d/;

/** Returns { command, env, sure } or throws an Error the user can read. */
function planMove(s, to) {
  const from = s.port;
  const env = { ...s.env };
  let named = false;
  for (const [k, v] of Object.entries(env)) {
    if (v === String(from) && /port/i.test(k)) { env[k] = String(to); named = true; } else env[k] = v.replace(new RegExp(`((?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0):)${from}(?!\\d)`, 'g'), `$1${to}`);
  }
  const swap = (text, after) => text.replace(new RegExp(`(^|[\\s:="']|\\s-p)${from}(?=${after})`, 'g'), `$1${to}`);
  const { command } = s;

  if (/(^|[\\/\s"])docker(-compose)?(\.exe)?"?\s/i.test(command)) {
    const published = swap(command, ':\\d'); // docker run -p 8080:80
    if (published !== command) return { command: published, env, sure: true };
    if (named) return { command, env, sure: true };
    const file = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'].find((f) => read(s.cwd, f));
    const variable = file && read(s.cwd, file).match(new RegExp(`\\$\\{(\\w+):?-${from}\\}`));
    if (variable) return { command, env: { ...env, [variable[1]]: String(to) }, sure: true };
    throw new Error(`The port is written in ${file || 'the Docker files'}. Change it there, then in the settings of this server.`);
  }

  const moved = swap(command, `$|[\\s"'/,]`);
  if (moved !== command) return { command: moved, env, sure: true };
  if (named) return { command, env, sure: true };
  for (const [find, put] of OPTIONS) {
    const m = command.match(find);
    if (m && !HAS_PORT.test(command)) return { command: command.replace(find, () => put(to, m[0])), env, sure: true };
  }

  const pm = command.match(/^"?(?:.*[\\/])?(npm|pnpm|yarn|bun)(?:\.cmd|\.exe)?"?\s/i)?.[1].toLowerCase();
  let runs = command;
  if (pm) {
    let scripts = {};
    try { scripts = JSON.parse(read(projectDir(s), 'package.json').replace(/^\uFEFF/, '')).scripts || {}; } catch { /* unknown script */ }
    const words = command.split(/\s+--(?:\s|$)/)[0].split(/\s+/).slice(1);
    const name = words.find((w) => Object.hasOwn(scripts, w));
    runs = name ? scripts[name] : '';
  }
  const tool = runs.match(NODE_TOOL)?.[1];
  if (tool) {
    const option = tool === 'http-server' ? `-p ${to}` : `--port ${to}`;
    const between = pm === 'npm' && !/\s--(\s|$)/.test(command) ? ' -- ' : ' ';
    return { command: command + between + option, env, sure: true };
  }
  if (pm && (new RegExp(`(^|\\D)${from}(\\D|$)`).test(runs) || /\bPORT=/.test(runs))) throw new Error('The port is written in package.json. Change it there, then in the settings of this server.');
  // Most other programs read PORT, but not all.
  return { command, env: { ...env, PORT: String(to) }, sure: /react-scripts start/.test(runs) };
}

async function movePort(engine, store, id, wanted) {
  const s = store.servers.find((x) => x.id === id);
  if (!s) throw new Error('This server no longer exists.');
  if (!s.port) throw new Error('This server has no fixed port.');
  if (engine.isAlive(id)) throw new Error('Stop the server first.');
  const taken = new Set(store.servers.map((x) => x.port));
  if (wanted && taken.has(wanted)) throw new Error(`Another server uses port ${wanted}.`);
  const to = wanted || await ports.freePort(taken, s.port + 1);
  if (!to) throw new Error('No free port was found.');
  const { sure, ...change } = planMove(s, to);
  store.put({ ...s, ...change, port: to });
  engine.runtime(id).seenPort = null;
  engine.log(id, `Moved from port ${s.port} to ${to}.`, 'info');
  return { ok: true, port: to, sure };
}

module.exports = { planMove, movePort };
