'use strict';

/** Builds Hangar for Windows into dist/, and zips it for handing around. */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { packager } = require('@electron/packager');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));

/** dist/, .git/ and scratch/ at the top level never belong in the app. */
function ignore(filePath) {
  return /^\/(dist|\.git|scratch)($|\/)/.test(filePath.replace(/\\/g, '/'));
}

function zip(dir) {
  const out = `${dir}.zip`;
  fs.rmSync(out, { force: true });
  const res = spawnSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    `Compress-Archive -Path '${dir}\\*' -DestinationPath '${out}' -CompressionLevel Optimal`,
  ], { encoding: 'utf8', windowsHide: true });
  if (res.status !== 0) {
    console.warn('Could not zip the build:', (res.stderr || '').trim());
    return null;
  }
  return out;
}

(async () => {
  const out = path.join(root, 'dist');
  try {
    // A previously built Hangar.exe that is still running holds its own files
    // open, and Windows answers EPERM rather than waiting.
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EBUSY') throw err;
    console.error(`Could not clear ${out}: ${err.code}.`);
    console.error('A previous build is probably still running — quit Hangar.exe and try again.');
    process.exit(1);
  }

  const icon = path.join(root, 'build', 'icon.ico');
  if (!fs.existsSync(icon)) {
    console.warn('build/icon.ico is missing — run `npm run icon:win` first. Building without it.');
  }

  const paths = await packager({
    dir: root,
    out,
    platform: 'win32',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    name: 'Hangar',
    appVersion: pkg.version,
    overwrite: true,
    prune: true,
    // The backend is spawned as a real file with the system Node, and node-pty
    // loads a native binary — neither works from inside an asar archive.
    asar: false,
    // The app spawns the backend with the system Node, so server deps must ship.
    ignore,
    icon: fs.existsSync(icon) ? icon : undefined,
    win32metadata: {
      CompanyName: 'h47.io',
      ProductName: 'Hangar',
      FileDescription: pkg.description,
      OriginalFilename: 'Hangar.exe',
    },
  });

  const appDir = paths[0];
  const exe = path.join(appDir, 'Hangar.exe');
  console.log('\nBuilt:', exe);

  const archive = zip(appDir);
  if (archive) console.log('Zipped:', archive);
  console.log('\nRun it with:\n  "' + exe + '"\n');
})().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});
