'use strict';

/**
 * Wraps the app that `npm run build:win` packaged (dist/Hangar-win32-x64) into
 * a normal Windows installer: dist/installer/Hangar-Setup-<version>.exe.
 * It installs per user (no admin prompt) into %LOCALAPPDATA%\Programs\Hangar,
 * adds Start menu and desktop shortcuts, and registers an uninstaller.
 */

const path = require('path');
const fs = require('fs');
const { build, Platform, Arch } = require('electron-builder');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
const prepackaged = path.join(root, 'dist', `Hangar-win32-${arch}`);

if (!fs.existsSync(path.join(prepackaged, 'Hangar.exe'))) {
  console.error(`${prepackaged}\\Hangar.exe is missing — run \`npm run build:win\` first.`);
  process.exit(1);
}

build({
  projectDir: root,
  prepackaged,
  targets: Platform.WINDOWS.createTarget('nsis', Arch[arch]),
  config: {
    appId: 'io.h47.hangar',
    productName: 'Hangar',
    copyright: 'h47.io',
    directories: { output: path.join(root, 'dist', 'installer') },
    win: {
      icon: path.join(root, 'build', 'icon.ico'),
      executableName: 'Hangar',
    },
    nsis: {
      oneClick: false,
      perMachine: false,
      allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true,
      createStartMenuShortcut: true,
      shortcutName: 'Hangar',
      runAfterFinish: true,
      artifactName: `Hangar-Setup-${pkg.version}.\${ext}`,
      installerIcon: path.join(root, 'build', 'icon.ico'),
      uninstallerIcon: path.join(root, 'build', 'icon.ico'),
    },
  },
}).then((files) => {
  const exe = files.find((f) => f.endsWith('.exe'));
  console.log('\nInstaller:', exe);
}).catch((err) => {
  console.error('Installer build failed:', err);
  process.exit(1);
});
