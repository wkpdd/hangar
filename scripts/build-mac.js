'use strict';

/** Builds Hangar.app into dist/ and (optionally) copies it to /Applications. */

const path = require('path');
const fs = require('fs');
const { packager } = require('@electron/packager');

const root = path.join(__dirname, '..');

(async () => {
  const out = path.join(root, 'dist');
  fs.rmSync(out, { recursive: true, force: true });

  const paths = await packager({
    dir: root,
    out,
    platform: 'darwin',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    name: 'Hangar',
    appBundleId: 'dev.hangar.app',
    appVersion: require(path.join(root, 'package.json')).version,
    overwrite: true,
    prune: true,
    // The backend is spawned as a real file with the system Node, and node-pty
    // loads a native binary — neither works from inside an asar archive.
    asar: false,
    // The app spawns the backend with the system Node, so server deps must ship.
    ignore: [/^\/dist($|\/)/, /^\/\.git($|\/)/, /^\/scratch($|\/)/],
    darwinDarkModeSupport: true,
    icon: fs.existsSync(path.join(root, 'build', 'icon.icns'))
      ? path.join(root, 'build', 'icon.icns')
      : undefined,
  });

  const appPath = path.join(paths[0], 'Hangar.app');
  console.log('\nBuilt:', appPath);
  console.log('Install with:\n  cp -R "' + appPath + '" /Applications/\n');
})().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
