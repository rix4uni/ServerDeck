'use strict';
// Only for automatic updates, which are off. npm run release does not need this.
// node build/sign.js setup OWNER/NAME   once: makes the secret key and enters the releases page
// node build/sign.js                    after npm run release: signs its files as update.json
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { signList, readList, hashOf } = require('../src/core/update');

const ROOT = path.join(__dirname, '..');
const PLACES = { pkg: path.join(ROOT, 'package.json'), dist: path.join(ROOT, 'dist', require('../package.json').version), key: path.join(os.homedir(), '.serverdeck', 'release-key.pem') };

const publicOf = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');

function setup(repository, { pkg, key } = PLACES) {
  if (!/^[\w-]+\/[\w.-]+$/.test(repository || '')) throw new Error('Give the public GitHub repository for the releases, for example: node build/sign.js setup OWNER/NAME');
  const data = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  const isNew = !fs.existsSync(key);
  if (isNew) {
    // With another key, all installed copies would refuse the next version.
    if (data.updates?.key) throw new Error(`package.json has a public key already, but the secret key is not at ${key}. Copy it back from your backup.`);
    fs.mkdirSync(path.dirname(key), { recursive: true, mode: 0o700 });
    fs.writeFileSync(key, crypto.generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600, flag: 'wx' });
  }
  const own = publicOf(fs.readFileSync(key));
  if (data.updates?.key && data.updates.key !== own) throw new Error('The public key in package.json belongs to another secret key.');
  data.updates = { page: `https://github.com/${repository}/releases`, key: own };
  fs.writeFileSync(pkg, `${JSON.stringify(data, null, 2)}\n`);
  return { isNew, key, page: data.updates.page };
}

async function make({ pkg, dist, key } = PLACES) {
  const { version, updates } = JSON.parse(fs.readFileSync(pkg, 'utf8'));
  if (!updates?.key) throw new Error('First run: node build/sign.js setup OWNER/NAME');
  if (!fs.existsSync(key)) throw new Error(`The secret key is not at ${key}. Copy it back from your backup.`);
  const names = {
    'win-setup-x64': `ServerDeck-Setup-${version}.exe`, 'win-portable-x64': `ServerDeck-Portable-${version}.exe`,
    'mac-zip-x64': `ServerDeck-${version}-mac-x64.zip`, 'mac-zip-arm64': `ServerDeck-${version}-mac-arm64.zip`,
    'linux-appimage-x64': `ServerDeck-${version}-linux.AppImage`, 'linux-deb-x64': `ServerDeck-${version}-linux.deb`,
  };
  const files = {};
  for (const [kind, name] of Object.entries(names)) {
    const file = path.join(dist, name);
    if (fs.existsSync(file)) files[kind] = { name, size: fs.statSync(file).size, sha512: await hashOf(file) };
  }
  if (!Object.keys(files).length) throw new Error(`There are no files of version ${version} in ${dist}. Build them first.`);
  const text = signList({ version, files }, fs.readFileSync(key));
  readList(text, updates.key); // the same check that the installed copies make
  fs.writeFileSync(path.join(dist, 'update.json'), text);
  return { version, page: updates.page, names: [...Object.values(files).map((f) => f.name), 'update.json'] };
}

if (require.main === module) {
  (async () => {
    if (process.argv[2] === 'setup') {
      const r = setup(process.argv[3]);
      console.log(`Updates come from ${r.page}\n${r.isNew ? 'New secret key' : 'Secret key'}: ${r.key}\nKeep a copy of it in a safe place and never publish it. Without it, installed copies accept no new version.`);
    } else {
      const r = await make();
      console.log(`Signed. On GitHub, make a release with the tag v${r.version} and add these files from ${PLACES.dist}:\n  ${r.names.join('\n  ')}\nPublish it only when all files are uploaded.`);
    }
  })().catch((e) => { console.error(e.message); process.exitCode = 1; });
}

module.exports = { setup, make };
