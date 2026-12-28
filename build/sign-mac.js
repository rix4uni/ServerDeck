'use strict';
// Called by electron-builder for each system. Macs with an Apple chip call an app "damaged" when its
// signature does not fit its content, so the Mac app gets a new one. No Apple account is needed for this.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

module.exports = async ({ electronPlatformName, appOutDir, packager }) => {
  if (electronPlatformName !== 'darwin' || !process.env.RCODESIGN) return;
  execFileSync(process.env.RCODESIGN, ['sign', path.join(appOutDir, `${packager.appInfo.productFilename}.app`)], { stdio: 'pipe' });
};
