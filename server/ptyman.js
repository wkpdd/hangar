'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { defaultShell } = require('./shell');

/**
 * npm may skip node-pty's postinstall (allow-scripts policy), which leaves
 * spawn-helper without its execute bit and makes every spawn fail with
 * "posix_spawnp failed". Restore it before the module is loaded. Windows uses
 * ConPTY and has no spawn-helper, so there is nothing to heal there.
 */
function healSpawnHelper() {
  if (process.platform === 'win32') return;
  const base = path.join(require.resolve('node-pty/package.json'), '..');
  const candidates = [
    path.join(base, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
    path.join(base, 'build', 'Release', 'spawn-helper'),
  ];
  for (const file of candidates) {
    try {
      const st = fs.statSync(file);
      if (!(st.mode & 0o111)) fs.chmodSync(file, 0o755);
    } catch (_) {}
  }
}
healSpawnHelper();

const pty = require('node-pty');

const SCROLLBACK_LIMIT = 256 * 1024; // bytes of replay buffer per session

class Session {
  constructor(key, opts) {
    this.key = key;
    this.opts = opts;
    this.buffer = '';
    this.clients = new Set();
    this.exited = false;
    this.exitInfo = null;
    this.cols = opts.cols || 100;
    this.rows = opts.rows || 30;
    this.startedAt = Date.now();

    this.proc = pty.spawn(opts.file, opts.args || [], {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: opts.cwd,
      env: opts.env,
    });

    this.proc.onData((data) => {
      this.sniffUrl(data);
      this.buffer += data;
      if (this.buffer.length > SCROLLBACK_LIMIT) {
        this.buffer = this.buffer.slice(-SCROLLBACK_LIMIT);
      }
      this.broadcast({ type: 'data', data });
    });

    this.proc.onExit(({ exitCode, signal }) => {
      this.exited = true;
      this.exitInfo = { exitCode, signal };
      this.broadcast({ type: 'exit', exitCode, signal });
    });
  }

  /** Dev servers announce their address on startup; remember the first one. */
  sniffUrl(data) {
    if (this.url) return;
    const clean = data.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
    const match = clean.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?[^\s"'<>)\]]*/);
    if (match) {
      this.url = match[0].replace('0.0.0.0', 'localhost').replace(/[.,]$/, '');
    }
  }

  broadcast(msg) {
    const payload = JSON.stringify(msg);
    for (const ws of this.clients) {
      if (ws.readyState === 1) ws.send(payload);
    }
  }

  attach(ws) {
    this.clients.add(ws);
    ws.send(JSON.stringify({ type: 'attached', key: this.key, replay: this.buffer, exited: this.exited }));
  }

  /**
   * Full-screen TUIs (Claude Code, vim, top) paint by cursor address, so a
   * replayed byte stream lands in a fresh terminal as garbage. Bouncing the
   * width by one column makes the app redraw itself from scratch, which is the
   * only reliable way to resync it after a reattach.
   */
  nudge() {
    if (this.exited) return;
    try {
      this.proc.resize(Math.max(2, this.cols - 1), this.rows);
      setTimeout(() => {
        if (!this.exited) {
          try { this.proc.resize(this.cols, this.rows); } catch (_) {}
        }
      }, 90);
    } catch (_) {}
  }

  detach(ws) {
    this.clients.delete(ws);
  }

  write(data) {
    if (!this.exited) this.proc.write(data);
  }

  resize(cols, rows) {
    if (this.exited) return;
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    try { this.proc.resize(cols, rows); } catch (_) {}
  }

  kill() {
    try { this.proc.kill(); } catch (_) {}
  }
}

class PtyManager {
  constructor() {
    this.sessions = new Map();
  }

  get(key) {
    return this.sessions.get(key);
  }

  has(key) {
    const s = this.sessions.get(key);
    return !!s && !s.exited;
  }

  /** Returns the live session for key, creating it only if absent or dead. */
  ensure(key, opts) {
    const existing = this.sessions.get(key);
    if (existing && !existing.exited) return existing;
    if (existing) existing.kill();
    const session = new Session(key, opts);
    this.sessions.set(key, session);
    return session;
  }

  restart(key, opts) {
    const existing = this.sessions.get(key);
    if (existing) {
      existing.kill();
      this.sessions.delete(key);
    }
    return this.ensure(key, opts);
  }

  close(key) {
    const s = this.sessions.get(key);
    if (s) {
      s.kill();
      this.sessions.delete(key);
    }
  }

  killAll() {
    for (const s of this.sessions.values()) s.kill();
    this.sessions.clear();
  }

  status() {
    const out = {};
    for (const [key, s] of this.sessions) {
      out[key] = { alive: !s.exited, startedAt: s.startedAt, clients: s.clients.size, url: s.url || null };
    }
    return out;
  }
}

/** Login-shell environment so PATH matches what the user sees in their terminal. */
function shellEnv(extra) {
  const env = { ...process.env, ...extra };
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  if (process.platform !== 'win32') env.LANG = env.LANG || 'en_US.UTF-8';
  // Electron injects these; they confuse child tooling.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  return env;
}

module.exports = { PtyManager, shellEnv, defaultShell, healSpawnHelper };
