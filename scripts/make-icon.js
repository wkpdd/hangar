'use strict';

/**
 * Renders build/icon.svg to build/icon.icns using Electron as the renderer
 * (no external image tooling needed) and macOS `iconutil`.
 *
 *   ./node_modules/.bin/electron scripts/make-icon.js
 */

const { app, BrowserWindow } = require('electron');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const svgPath = path.join(root, 'build', 'icon.svg');
const iconset = path.join(root, 'build', 'icon.iconset');

// name -> pixel size, per Apple's iconset layout
const SIZES = [
  ['icon_16x16', 16], ['icon_16x16@2x', 32],
  ['icon_32x32', 32], ['icon_32x32@2x', 64],
  ['icon_128x128', 128], ['icon_128x128@2x', 256],
  ['icon_256x256', 256], ['icon_256x256@2x', 512],
  ['icon_512x512', 512], ['icon_512x512@2x', 1024],
];

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const svg = fs.readFileSync(svgPath, 'utf8');
  fs.rmSync(iconset, { recursive: true, force: true });
  fs.mkdirSync(iconset, { recursive: true });

  const win = new BrowserWindow({
    width: 1024,
    height: 1024,
    show: false,
    transparent: true,
    frame: false,
    backgroundColor: '#00000000',
    webPreferences: { offscreen: true },
  });

  const html = `<html><body style="margin:0;background:transparent">
    <div id="art" style="width:1024px;height:1024px">${svg}</div>
  </body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await wait(900);

  const full = await win.webContents.capturePage({ x: 0, y: 0, width: 1024, height: 1024 });

  for (const [name, size] of SIZES) {
    const resized = full.resize({ width: size, height: size, quality: 'best' });
    fs.writeFileSync(path.join(iconset, `${name}.png`), resized.toPNG());
  }
  console.log(`rendered ${SIZES.length} sizes into ${iconset}`);

  const out = path.join(root, 'build', 'icon.icns');
  const res = spawnSync('iconutil', ['-c', 'icns', iconset, '-o', out], { encoding: 'utf8' });
  if (res.status !== 0) {
    console.error('iconutil failed:', res.stderr);
    app.quit();
    return;
  }
  console.log('wrote', out, fs.statSync(out).size, 'bytes');

  // Keep a 1024 PNG around for README / GitHub social preview.
  fs.writeFileSync(path.join(root, 'build', 'icon-1024.png'), full.toPNG());
  app.quit();
}).catch((err) => {
  console.error(err);
  app.quit();
});
