'use strict';

/**
 * Dev utility: loads the Hangar UI offscreen and writes a PNG per tab.
 * Run with:  ./node_modules/.bin/electron scripts/snap.js
 * SNAP_PROJECT picks the project by name, SNAP_TABS limits which tabs.
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const OUT = process.env.SNAP_OUT || path.join(__dirname, '..', 'scratch');
const URL = `http://127.0.0.1:${process.env.HANGAR_PORT || 7788}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULT_TABS = 'code:3500,terminal:2000,claude:1200,files:1800,todo:1500,cpanel:3000,ftp:3500,settings:1500';

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    show: false,
    backgroundColor: '#14161b',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });

  await win.loadURL(URL);
  await wait(2500);

  if (process.env.SNAP_PROJECT) {
    await win.webContents.executeJavaScript(`
      (() => {
        const p = state.projects.find(p => p.name === ${JSON.stringify(process.env.SNAP_PROJECT)});
        if (p) selectProject(p.id);
        return !!p;
      })()
    `);
    await wait(1200);
  }

  for (const spec of (process.env.SNAP_TABS || DEFAULT_TABS).split(',')) {
    const [tab, settleRaw] = spec.split(':');
    await win.webContents.executeJavaScript(`showTab(${JSON.stringify(tab)}); true;`).catch(() => {});
    await wait(Number(settleRaw) || 2000);
    const file = path.join(OUT, `snap-${tab}.png`);
    fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG());
    console.log('wrote', file);
  }

  const errs = await win.webContents.executeJavaScript('window.__hangarErrors || []').catch(() => []);
  console.log('renderer errors:', JSON.stringify(errs));

  app.quit();
}).catch((err) => {
  console.error(err);
  app.quit();
});
