'use strict';

/**
 * npm's allow-scripts policy can skip node-pty's postinstall and Electron's
 * binary download. Both failures are silent and only show up at runtime, so
 * repair them here.
 */

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');

function fixSpawnHelper() {
  const dirs = [
    path.join(root, 'node_modules/node-pty/prebuilds', `${process.platform}-${process.arch}`),
    path.join(root, 'node_modules/node-pty/build/Release'),
  ];
  for (const dir of dirs) {
    const file = path.join(dir, 'spawn-helper');
    try {
      const st = fs.statSync(file);
      if (!(st.mode & 0o111)) {
        fs.chmodSync(file, 0o755);
        console.log('[fix-native] chmod +x', file);
      }
    } catch (_) {}
  }
}

function fixElectron() {
  const marker = path.join(root, 'node_modules/electron/path.txt');
  const installer = path.join(root, 'node_modules/electron/install.js');
  if (fs.existsSync(marker) || !fs.existsSync(installer)) return;
  console.log('[fix-native] downloading Electron binary…');
  try {
    require(installer);
  } catch (err) {
    console.warn('[fix-native] Electron download failed:', err.message);
  }
}

fixSpawnHelper();
fixElectron();
