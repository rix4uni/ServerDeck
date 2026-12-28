'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const made = [];
process.on('exit', () => {
  for (const dir of made) try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* a program may still hold it */ }
});

/** A temporary folder that is deleted when the test file ends. The space in its name is on purpose. */
module.exports = function tmp(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `serverdeck ${name} `));
  made.push(dir);
  return dir;
};
