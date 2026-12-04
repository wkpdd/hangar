'use strict';

const { app, BrowserWindow, shell, Menu, dialog, session, ipcMain } = require('electron');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const PORT = Number(process.env.HANGAR_PORT || 7788);
const URL = `http://127.0.0.1:${PORT}`;
const isMac = process.platform === 'darwin';
const isWindows = process.platform === 'win32';

let serverProc = null;
let win = null;

/**
 * The server runs under the user's own Node, not Electron's, so node-pty
 * loads the prebuild it was installed for and `claude`/`npx` resolve exactly
 * as they do in the user's own terminal.
 */
function findNode() {
  const candidates = isWindows
    ? [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe'),
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'nodejs', 'node.exe'),
        path.join(os.homedir(), 'scoop', 'shims', 'node.exe'),
      ]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;

  const which = isWindows
    ? spawnSync('where', ['node'], { encoding: 'utf8', windowsHide: true })
    : spawnSync(['/bin/zsh', '/bin/bash', '/bin/sh'].find((s) => fs.existsSync(s)), ['-lc', 'command -v node'], { encoding: 'utf8' });
  const found = (which.stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return found && fs.existsSync(found) ? found : null;
}

const INSTALL_NODE_HINT = isWindows
  ? 'Hangar needs Node.js to run its backend.\n\nInstall it from https://nodejs.org and restart Hangar.'
  : 'Hangar needs Node.js to run its backend.\n\nInstall it with:  brew install node';

function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.setTimeout(400);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
  });
}

async function waitForServer(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await portInUse(PORT)) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function startServer() {
  if (await portInUse(PORT)) return { adopted: true };

  const nodeBin = findNode();
  if (!nodeBin) {
    dialog.showErrorBox('Node.js not found', INSTALL_NODE_HINT);
    app.quit();
    return { failed: true };
  }

  const serverEntry = path.join(__dirname, 'server', 'index.js');
  serverProc = spawn(nodeBin, [serverEntry], {
    cwd: __dirname,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined, HANGAR_PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  serverProc.stdout.on('data', (d) => process.stdout.write(`[server] ${d}`));
  serverProc.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  serverProc.on('exit', (code) => {
    serverProc = null;
    if (!app.isQuitting && code !== 0) {
      dialog.showErrorBox('Hangar backend stopped', `The backend exited with code ${code}.`);
    }
  });

  const up = await waitForServer(15000);
  if (!up) {
    dialog.showErrorBox('Hangar failed to start', 'The backend did not start listening on port ' + PORT + '.');
    app.quit();
    return { failed: true };
  }
  return { started: true };
}

/**
 * cPanel (and most hosting panels) send X-Frame-Options: SAMEORIGIN, which
 * would leave the cPanel tab permanently blank. Strip the framing headers, but
 * only for hosts the user actually configured as a cPanel URL — everything else
 * keeps its protections.
 */
const CPANEL_HOSTS = { hosts: new Set(), readAt: 0 };

function cpanelHosts() {
  if (Date.now() - CPANEL_HOSTS.readAt < 5000) return CPANEL_HOSTS.hosts;
  CPANEL_HOSTS.readAt = Date.now();
  const hosts = new Set();
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.hangar', 'projects.json'), 'utf8'));
    for (const p of cfg.projects || []) {
      for (const url of [p.cpanel, ...(p.cpanelTabs || []).map((t) => t.url)]) {
        if (!url) continue;
        try { hosts.add(new URL(url).hostname); } catch (_) {}
      }
    }
  } catch (_) {}
  CPANEL_HOSTS.hosts = hosts;
  return hosts;
}

function allowFramingForPanels() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    let host = '';
    try { host = new URL(details.url).hostname; } catch (_) {}
    if (!host || !cpanelHosts().has(host)) return callback({});

    const headers = { ...details.responseHeaders };
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === 'x-frame-options') delete headers[key];
      if (lower === 'content-security-policy' || lower === 'content-security-policy-report-only') {
        const stripped = []
          .concat(headers[key])
          .map((v) => String(v).replace(/frame-ancestors[^;]*;?/gi, ''))
          .filter(Boolean);
        if (stripped.length) headers[key] = stripped;
        else delete headers[key];
      }
    }
    callback({ responseHeaders: headers });
  });
}

/**
 * Both title bars are hidden so the app can draw its own. The UI already
 * reserves a 22px strip across the top for that: on macOS the traffic lights
 * sit in it at the left, on Windows the Controls Overlay fills the same strip
 * at the right, so neither covers the toolbar underneath.
 */
const TITLEBAR_INSET = 22;

function chromeOptions() {
  if (isMac) {
    return {
      // Transparent + vibrancy so the Glass theme can show the macOS frosted
      // backdrop. Every other theme paints an opaque background in CSS, so this
      // is invisible unless Glass is active.
      transparent: true,
      backgroundColor: '#00000000',
      vibrancy: 'under-window',
      visualEffectState: 'active',
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 12, y: TITLEBAR_INSET / 2 + 3 },
    };
  }
  if (isWindows) {
    return {
      backgroundColor: '#0f1216',
      // A visible menu bar would sit inside the client area and fight the
      // overlay for the top strip; Alt still summons it, and the accelerators
      // keep working while it is hidden.
      autoHideMenuBar: true,
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#0f1216',
        symbolColor: '#8b95a5',
        height: TITLEBAR_INSET,
      },
    };
  }
  return { backgroundColor: '#0f1216' };
}

/**
 * The page asks for a folder; the OS chooser answers. Parented to the window so
 * it behaves as a real sheet on macOS and a modal dialog on Windows, which is
 * the whole reason this goes through Electron rather than the backend.
 */
ipcMain.handle('hangar:pick-folder', async (_event, opts) => {
  const result = await dialog.showOpenDialog(win, {
    title: (opts && opts.title) || 'Choose a project folder',
    defaultPath: (opts && opts.defaultPath) || undefined,
    buttonLabel: (opts && opts.buttonLabel) || undefined,
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    ...chromeOptions(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  win.loadURL(URL);
  win.once('ready-to-show', () => {
    // HANGAR_SNAP pins the window to a known rect so screenshots are reproducible.
    if (process.env.HANGAR_SNAP) win.setBounds({ x: 0, y: 0, width: 1440, height: 900 });
    win.show();
    app.focus({ steal: true });
  });

  // Anything that wants a new window (cPanel, docs links) goes to the real browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url) && !url.startsWith(URL)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('closed', () => { win = null; });
}

app.setAboutPanelOptions({
  applicationName: 'Hangar',
  applicationVersion: app.getVersion(),
  credits: 'Made by h47.io — source of ideas',
  copyright: '© h47.io',
});

function buildMenu() {
  const appMenu = isMac
    ? {
        label: 'Hangar',
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      }
    : {
        // hide/hideOthers/unhide are macOS-only roles.
        label: '&File',
        submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'quit' }],
      };

  const template = [
    appMenu,
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  buildMenu();
  allowFramingForPanels();
  const result = await startServer();
  if (result.failed) return;
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}).catch((err) => {
  dialog.showErrorBox('Hangar failed to start', String(err && err.stack ? err.stack : err));
  app.quit();
});

app.on('before-quit', () => { app.isQuitting = true; });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('quit', () => {
  if (serverProc) {
    try { serverProc.kill(); } catch (_) {}
  }
});
