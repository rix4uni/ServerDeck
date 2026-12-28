// Draws icon.svg into the .png files the app and the installers use: npx electron build/make-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false });
  await win.loadURL('about:blank');
  const svg = fs.readFileSync(path.join(__dirname, 'icon.svg')).toString('base64');
  for (const [size, file] of [[512, path.join(__dirname, 'icon.png')], [256, path.join(__dirname, '../src/ui/icon.png')]]) {
    const url = await win.webContents.executeJavaScript(`new Promise((ok, no) => { const i = new Image(); i.onerror = no; i.onload = () => {
      const c = document.createElement('canvas'); c.width = c.height = ${size};
      c.getContext('2d').drawImage(i, 0, 0, ${size}, ${size}); ok(c.toDataURL('image/png')); };
      i.src = 'data:image/svg+xml;base64,${svg}'; })`);
    fs.writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
  }
  app.exit(0);
});
