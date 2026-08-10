'use strict';

const { spawn } = require('child_process');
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

const INSTALL_HINT = shell.isWindows
  ? 'code-server is not installed. Run:  npm install -g code-server'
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
    if (!bin) {
      this.state = 'missing';
      this.error = INSTALL_HINT;
      return this.info();
    }
    this.binary = bin;
    this.state = 'starting';
    this.error = null;

    // Shared across profiles on purpose: extensions and editor settings are a
    // per-machine concern, and swapping them would need a code-server restart.
    const userDataDir = require('./paths').codeServerDir();
    fs.mkdirSync(userDataDir, { recursive: true });
    seedSettings(userDataDir);

    this.proc = spawn(bin, [
      '--auth', 'none',
      '--bind-addr', `127.0.0.1:${this.port}`,
      '--disable-telemetry',
      '--disable-update-check',
      '--user-data-dir', userDataDir,
    ], {
      env: { ...process.env, DISABLE_TELEMETRY: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // The npm global install is a .cmd shim, which Windows can only start
      // through a shell.
      shell: bin.toLowerCase().endsWith('.cmd'),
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
