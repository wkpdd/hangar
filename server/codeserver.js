'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const path = require('path');

const shell = require('./shell');

function findBinary() {
  for (const c of shell.homeBinCandidates('code-server')) {
    if (fs.existsSync(c)) return c;
  }
  return shell.which('code-server');
}

/**
 * code-server has no Windows build — it needs a POSIX system, and installing it
 * with npm on Windows fails with "Unsupported OS". WSL is the supported route,
 * and it works well here because WSL2 forwards localhost: a code-server bound
 * to 127.0.0.1 inside the distro is reachable from Windows on the same port.
 *
 * Returns the distro name to launch through, or null. Probed with a hard
 * timeout because a WSL that cannot start (no memory, VM service down) would
 * otherwise hang whoever asked.
 */
function findInWsl() {
  if (!shell.isWindows) return null;
  const wsl = shell.which('wsl');
  if (!wsl) return null;
  try {
    const res = spawnSync(wsl, ['-e', 'bash', '-lc', 'command -v code-server'], {
      encoding: 'utf8',
      timeout: 6000,
      windowsHide: true,
    });
    if (res.status !== 0) return null;
    // WSL speaks UTF-16 on some hosts; strip the NULs before reading it.
    const found = String(res.stdout || '').replace(/\0/g, '').trim().split(/\r?\n/).find(Boolean);
    return found ? { wsl, binary: found } : null;
  } catch (_) {
    return null;
  }
}

const INSTALL_HINT = shell.isWindows
  // --method standalone unpacks into ~/.local and needs no root; the default
  // path stops at a sudo password prompt nobody is there to answer.
  ? 'code-server has no Windows build. Install it inside WSL:  wsl -e bash -lc '
    + '"curl -fsSL https://code-server.dev/install.sh | sh -s -- --method standalone"'
    + '  — Hangar will then start it for you.'
  : 'code-server is not installed. Run:  brew install code-server';

function portFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

function portInUse(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ port, host: '127.0.0.1' });
    sock.setTimeout(500);
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => { sock.destroy(); resolve(false); });
  });
}

/**
 * Every project is a folder the user already owns, so the workspace-trust
 * prompt and the welcome walkthrough are pure friction here. Seed them off
 * once, but never clobber settings the user has since edited.
 */
function seedSettings(userDataDir) {
  const dir = path.join(userDataDir, 'User');
  const file = path.join(dir, 'settings.json');
  fs.mkdirSync(dir, { recursive: true });

  // Seed exactly once; after that the file belongs to the user.
  const marker = path.join(userDataDir, '.hangar-seeded');
  if (fs.existsSync(marker)) return;

  let current = {};
  try {
    current = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {}

  const defaults = {
    'security.workspace.trust.enabled': false,
    'workbench.startupEditor': 'none',
    'telemetry.telemetryLevel': 'off',
    'window.menuBarVisibility': 'compact',
    'workbench.colorTheme': 'Default Dark Modern',
    'update.mode': 'none',
  };
  try {
    fs.writeFileSync(file, JSON.stringify({ ...defaults, ...current }, null, 2));
    fs.writeFileSync(marker, new Date().toISOString());
  } catch (_) {}
}

class CodeServer {
  constructor(port) {
    this.port = port;
    this.proc = null;
    this.state = 'stopped'; // stopped | starting | running | missing | error
    this.error = null;
    this.log = [];
    this.binary = null;
    this.adopted = false;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/`;
  }

  info() {
    return {
      state: this.state,
      url: this.url,
      port: this.port,
      error: this.error,
      binary: this.binary,
      adopted: this.adopted,
      log: this.log.slice(-40),
    };
  }

  push(line) {
    this.log.push(line);
    if (this.log.length > 200) this.log.shift();
  }

  async start() {
    if (this.state === 'running' || this.state === 'starting') return this.info();

    // A code-server already listening on our port (started by hand or a previous
    // run) is reused rather than fought over.
    if (await portInUse(this.port)) {
      this.state = 'running';
      this.adopted = true;
      this.push('Adopted existing code-server on port ' + this.port);
      return this.info();
    }

    const bin = findBinary();
    const viaWsl = bin ? null : findInWsl();
    if (!bin && !viaWsl) {
      this.state = 'missing';
      this.error = INSTALL_HINT;
      return this.info();
    }

    const common = [
      '--auth', 'none',
      '--bind-addr', `127.0.0.1:${this.port}`,
      '--disable-telemetry',
      '--disable-update-check',
    ];

    let file;
    let args;
    if (viaWsl) {
      // Run inside the distro. No --user-data-dir: that path would have to be a
      // Linux path, and a Windows one silently gives code-server a directory it
      // cannot use. The distro's own default is the right home for it.
      this.binary = `${viaWsl.binary} (WSL)`;
      file = viaWsl.wsl;
      args = ['-e', viaWsl.binary, ...common];
    } else {
      this.binary = bin;
      // Shared across profiles on purpose: extensions and editor settings are a
      // per-machine concern, and swapping them would need a code-server restart.
      const userDataDir = require('./paths').codeServerDir();
      fs.mkdirSync(userDataDir, { recursive: true });
      seedSettings(userDataDir);
      file = bin;
      args = [...common, '--user-data-dir', userDataDir];
    }

    this.state = 'starting';
    this.error = null;

    this.proc = spawn(file, args, {
      env: { ...process.env, DISABLE_TELEMETRY: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // A global npm install is a .cmd shim, which Windows can only start
      // through a shell. wsl.exe is a real executable and must not be.
      shell: !viaWsl && file.toLowerCase().endsWith('.cmd'),
      windowsHide: true,
    });

    const onOut = (buf) => {
      const text = buf.toString();
      text.split('\n').filter(Boolean).forEach((l) => this.push(l));
      if (/HTTP server listening|listening on/i.test(text)) this.state = 'running';
    };
    this.proc.stdout.on('data', onOut);
    this.proc.stderr.on('data', onOut);

    this.proc.on('exit', (code, signal) => {
      this.push(`code-server exited (code=${code} signal=${signal})`);
      this.proc = null;
      if (this.state !== 'stopped') {
        this.state = 'error';
        this.error = `code-server exited with code ${code}`;
      }
    });

    // Poll the port rather than trusting log parsing alone.
    for (let i = 0; i < 60; i++) {
      if (this.state === 'error') break;
      if (await portInUse(this.port)) {
        this.state = 'running';
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (this.state === 'starting') {
      this.state = 'error';
      this.error = 'code-server did not start listening in time';
    }
    return this.info();
  }

  stop() {
    this.state = 'stopped';
    if (this.proc) {
      try { this.proc.kill(); } catch (_) {}
      this.proc = null;
    }
  }

  folderUrl(dir) {
    return `${this.url}?folder=${encodeURIComponent(dir)}`;
  }
}

module.exports = { CodeServer, findBinary, portFree };
