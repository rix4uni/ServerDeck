'use strict';
// Loaded before electron-builder by release.js. To take the uninstaller out of the Windows installer,
// electron-builder starts it with Wine on Linux, but on a Mac it only reads the file. That works here too.
require('app-builder-lib/out/util/macosVersion').isMacOsCatalina = () => true;
