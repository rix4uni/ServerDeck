'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const calls = ['updateCheck', 'updateNow', 'load', 'start', 'startMany', 'stop', 'restart', 'stopAll', 'log', 'clearLog', 'portOwner', 'freePort', 'save', 'addMany',
  'remove', 'pickFolder', 'detect', 'scan', 'openUrl', 'openFolder', 'copy', 'settings', 'quit',
  'share', 'unshare', 'newCode', 'installTunnel', 'movePort', 'installPackages', 'exportList', 'importRead', 'importLocate', 'importAdd', 'menu', 'ai', 'aiOn', 'aiConnect', 'aiDisconnect'];
const events = ['runtime', 'logs', 'select', 'shares', 'wifi', 'servers', 'note', 'crash', 'usage', 'updates'];

contextBridge.exposeInMainWorld('deck', {
  ...Object.fromEntries(calls.map((c) => [c, (...args) => ipcRenderer.invoke(c, ...args)])),
  on: (event, fn) => { if (events.includes(event)) ipcRenderer.on(event, (_e, data) => fn(data)); },
});
