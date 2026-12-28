'use strict';
// npm run release: builds ServerDeck for Windows, macOS and Linux, on any of them. Needs Docker.
// The files are in dist/VERSION afterwards. Nothing is uploaded.
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { version } = require('../package.json');
const IMAGE = 'node:22-bookworm-slim';
const SIGNER = {
  url: 'https://github.com/indygreg/apple-platform-rs/releases/download/apple-codesign/0.29.0/apple-codesign-0.29.0-x86_64-unknown-linux-musl.tar.gz',
  sha256: 'dbe85cedd8ee4217b64e9a0e4c2aef92ab8bcaaa41f20bde99781ff02e600002',
};

function outside() {
  if (spawnSync('docker', ['version'], { stdio: 'ignore' }).status !== 0) throw new Error('Docker is not running. Install and open Docker Desktop (on Linux: Docker), then try again: https://docs.docker.com/get-started/get-docker/');
  const out = path.join(ROOT, 'dist', version);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  console.log(`Building ServerDeck ${version} for Windows, macOS and Linux. The first time takes longer.`);
  const owner = process.getuid ? ['-e', `OWNER=${process.getuid()}:${process.getgid()}`] : [];
  const { status } = spawnSync('docker', ['run', '--rm', '--platform', 'linux/amd64', ...owner,
    '-v', `${ROOT}:/source:ro`, '-v', `${out}:/out`, '-v', 'serverdeck-build:/root/.cache', IMAGE, 'node', '/source/build/release.js', 'inside'], { stdio: 'inherit' });
  if (status !== 0) throw new Error('The build failed. The reason is above.');
  const files = fs.readdirSync(out);
  console.log(`\nDone. Upload these files from ${out}:\n${files.map((f) => `  ${f}  ${Math.round(fs.statSync(path.join(out, f)).size / 1024 / 1024)} MB`).join('\n')}`);
}

// The rest runs in the container. The project is only read there, and copied without node_modules.
async function inside() {
  for (const f of ['src', 'build', 'package.json', 'package-lock.json']) fs.cpSync(`/source/${f}`, `/app/${f}`, { recursive: true });
  const run = (name, command) => new Promise((ok) => {
    let log = '';
    const child = spawn('sh', ['-c', command], { cwd: '/app', env: { ...process.env, RCODESIGN: '/signer/rcodesign', npm_config_update_notifier: 'false' } });
    for (const out of [child.stdout, child.stderr]) out.on('data', (d) => { log += d; });
    child.on('close', (code) => { console.log(code ? `${log}\n${name}: failed` : `${name}: done`); ok(!code); });
  });
  const all = async (jobs) => { if ((await Promise.all(jobs)).includes(false)) throw new Error('Not everything worked.'); };
  await all([
    run('Tools', 'echo force-unsafe-io > /etc/dpkg/dpkg.cfg.d/fast && apt-get update -qq && apt-get install -y -qq --no-install-recommends xz-utils binutils'), // for the .deb
    run('Packages', 'npm ci --ignore-scripts --no-audit --no-fund --cache /root/.cache/npm'),
  ]);

  const pack = '/root/.cache/signer.tar.gz';
  const sum = () => crypto.createHash('sha256').update(fs.readFileSync(pack)).digest('hex');
  if (!fs.existsSync(pack) || sum() !== SIGNER.sha256) {
    const res = await fetch(SIGNER.url);
    if (!res.ok) throw new Error(`${SIGNER.url} answered with error ${res.status}.`);
    fs.writeFileSync(pack, Buffer.from(await res.arrayBuffer()));
    if (sum() !== SIGNER.sha256) throw new Error('The program that signs the Mac app is not the expected one.');
  }
  fs.mkdirSync('/signer');
  execFileSync('tar', ['-xzf', pack, '-C', '/signer', '--strip-components=1']);

  // the three systems at the same time
  const systems = { Windows: 'win', macOS: 'mac', Linux: 'linux' };
  await all(Object.entries(systems).map(([name, dir]) => run(name, `node --require ./build/no-wine.js node_modules/electron-builder/cli.js --${dir} -c.directories.output=dist/${dir} --publish never`)));
  for (const system of Object.values(systems)) {
    for (const f of fs.readdirSync(`/app/dist/${system}`)) {
      if (!/\.(exe|zip|AppImage|deb)$/.test(f)) continue;
      fs.copyFileSync(`/app/dist/${system}/${f}`, `/out/${f}`);
      if (process.env.OWNER) fs.chownSync(`/out/${f}`, ...process.env.OWNER.split(':').map(Number));
    }
  }
}

(process.argv[2] === 'inside' ? inside() : (async () => outside())()).catch((e) => { console.error(e.message); process.exitCode = 1; });
