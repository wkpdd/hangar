'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const manifestLib = require('./manifest');
const sandbox = require('./sandbox');
const { PodLog } = require('./logs');
const { eachLine, httpError, isWindows, randomId, readJson, writeJson, sleep } = require('./util');

/**
 * One pod = one child process running one app.
 *
 *   sleeping  desired running, no process; the next request wakes it
 *   starting  spawned, waiting for it to listen
 *   running   listening and proxied to
 *   stopped   an admin stopped it; 503 until started again
 *   crashed   exited on its own (may be waiting out a restart backoff)
 */

/** Env a pod may inherit from the supervisor. Everything else stays behind. */
const SAFE_ENV = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USER'];

const KILL_GRACE_MS = 5000;
const STABLE_UPTIME_MS = 60000;
const MAX_BACKOFF_MS = 60000;

function podPaths(cfg, name) {
  const dir = path.join(cfg.podsDir, name);
  return {
    dir,
    releases: path.join(dir, 'releases'),
    current: path.join(dir, 'current'),
    data: path.join(dir, 'data'),
    tmp: path.join(dir, 'tmp'),
    logs: path.join(dir, 'logs'),
    env: path.join(dir, 'env.json'),
    state: path.join(dir, 'state.json'),
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function canConnect(target) {
  return new Promise((resolve) => {
    const sock = target.socketPath
      ? net.connect({ path: target.socketPath })
      : net.connect({ port: target.port, host: '127.0.0.1' });
    const done = (ok) => {
      sock.removeAllListeners();
      sock.on('error', () => {});
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(1000, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function readRssMb(pid) {
  if (process.platform !== 'linux' || !pid) return null;
  try {
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(status);
    return m ? Math.round(Number(m[1]) / 102.4) / 10 : null;
  } catch (_) {
    return null;
  }
}

class Pod {
  constructor(manager, name) {
    this.manager = manager;
    this.cfg = manager.cfg;
    this.name = name;
    this.paths = podPaths(this.cfg, name);
    for (const dir of [this.paths.releases, this.paths.data, this.paths.tmp, this.paths.logs]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.log = new PodLog(this.paths.logs);

    this.manifest = null;
    this.release = null;
    this.layer = null;
    this.desired = 'running';
    this.state = 'sleeping';

    this.proc = null;
    this.target = null;
    this.startPromise = null;
    this.startedAt = null;
    this.lastActive = Date.now();
    this.active = 0;
    this.crashes = 0;
    this.lastError = null;
    this.restartTimer = null;
    this.restartAt = null;
    this.expectExit = new WeakSet();

    this.reload();
  }

  /* ---------------------------------------------------------- disk state */

  /** Re-read current release, its manifest and the desired state. */
  reload() {
    let id = null;
    try {
      id = fs.readFileSync(this.paths.current, 'utf8').trim() || null;
    } catch (_) {}
    this.release = id;
    this.manifest = null;
    this.layer = null;
    if (id) {
      const dir = this.releaseDir(id);
      try {
        this.manifest = manifestLib.validate(readJson(path.join(dir, 'pod.json'), null), dir);
        const meta = readJson(path.join(dir, '.cpod-release.json'), {});
        this.layer = meta.layer || null;
      } catch (err) {
        this.lastError = err.message;
        this.manifest = null;
      }
    }
    const st = readJson(this.paths.state, {});
    this.desired = st.desired === 'stopped' ? 'stopped' : 'running';
    if (!this.proc) this.state = this.desired === 'stopped' ? 'stopped' : 'sleeping';
  }

  releaseDir(id = this.release) {
    return path.join(this.paths.releases, id);
  }

  /** Release ids, oldest first. Ids have 1s resolution, so ties go by createdAt. */
  releases() {
    let ids = [];
    try {
      ids = fs.readdirSync(this.paths.releases).filter((n) => /^\d{8}T\d{6}-[0-9a-f]+$/.test(n));
    } catch (_) {
      return [];
    }
    const created = new Map(ids.map((id) => [id, readJson(path.join(this.releaseDir(id), '.cpod-release.json'), {}).createdAt || '']));
    return ids.sort((a, b) => a.slice(0, 15).localeCompare(b.slice(0, 15))
      || created.get(a).localeCompare(created.get(b))
      || a.localeCompare(b));
  }

  setDesired(desired) {
    this.desired = desired;
    writeJson(this.paths.state, { desired });
  }

  secrets() {
    const raw = readJson(this.paths.env, {});
    return raw && typeof raw === 'object' ? raw : {};
  }

  get idleTimeout() {
    return this.manifest ? this.manifest.idleTimeout : 600;
  }

  get memory() {
    return this.manifest ? this.manifest.memory : 128;
  }

  get alwaysOn() {
    return this.idleTimeout === 0;
  }

  touch() {
    this.lastActive = Date.now();
  }

  note(text) {
    this.log.write('cpod', text);
  }

  /* ---------------------------------------------------------- requests */

  /** Resolve to a live target, waking the pod if it sleeps. */
  async acquire() {
    if (!this.manifest) throw httpError(503, `Pod "${this.name}" has no valid release`);
    if (this.desired === 'stopped') throw httpError(503, `Pod "${this.name}" is stopped`);
    if (this.restartTimer) throw httpError(503, `Pod "${this.name}" is restarting after a crash`, { retryAfter: Math.max(1, Math.ceil((this.restartAt - Date.now()) / 1000)) });
    if (this.state === 'running' && this.target) return this.target;
    await this.start();
    return this.target;
  }

  /* ---------------------------------------------------------- start */

  start() {
    if (this.state === 'running' && this.proc) return Promise.resolve(this.target);
    if (!this.startPromise) {
      this.startPromise = this._start().finally(() => { this.startPromise = null; });
    }
    return this.startPromise;
  }

  async _start() {
    if (!this.manifest) throw httpError(503, `Pod "${this.name}" has no valid release${this.lastError ? ': ' + this.lastError : ''}`);
    this.clearRestart();
    await this.manager.makeRoom(this);

    const m = this.manifest;
    const releaseDir = this.releaseDir();
    const target = await this.allocateTarget(m.listen);

    const read = [releaseDir, this.paths.data, this.paths.tmp, this.cfg.preload];
    if (this.layer) read.push(path.join(this.cfg.layersDir, this.layer));
    const write = [this.paths.data, this.paths.tmp];
    const args = [
      ...sandbox.nodeFlags({ read, write }, m.permissions),
      `--max-old-space-size=${m.memory}`,
      '--require', this.cfg.preload,
      path.join(releaseDir, m.entry),
      ...m.args,
    ];

    this.state = 'starting';
    this.note(`starting release ${this.release} (${m.listen === 'socket' ? 'socket' : 'port ' + target.port})`);

    let child;
    try {
      child = spawn(process.execPath, args, {
        cwd: releaseDir,
        env: this.env(target),
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
    } catch (err) {
      this.state = 'crashed';
      this.lastError = err.message;
      throw httpError(502, `Pod "${this.name}" could not be spawned: ${err.message}`);
    }

    this.proc = child;
    this.target = target;
    child.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.on('error', (err) => this.note(`process error: ${err.message}`));
    child.on('exit', (code, signal) => this.onExit(child, code, signal));
    eachLine(child.stdout, (line) => this.log.write('out', line));
    eachLine(child.stderr, (line) => this.log.write('err', line));

    const deadline = Date.now() + m.startTimeout * 1000;
    let listening = false;
    while (Date.now() < deadline) {
      if (this.proc !== child || child.exitCode !== null || child.signalCode !== null) break;
      if (await canConnect(target)) { listening = true; break; }
      await sleep(100);
    }

    if (listening && this.proc === child) {
      this.state = 'running';
      this.startedAt = Date.now();
      this.touch();
      this.lastError = null;
      this.note(`running (pid ${child.pid})`);
      return target;
    }

    const exited = child.exitCode !== null || child.signalCode !== null;
    const reason = exited
      ? `exited with code ${child.exitCode}${child.signalCode ? ' (' + child.signalCode + ')' : ''} before listening`
      : `did not listen within ${m.startTimeout}s`;
    await this.kill(child);
    this.state = 'crashed';
    this.lastError = reason;
    this.note(`failed to start: ${reason}`);
    // Let the stdio pipes drain so the tail below includes the real error.
    await sleep(50);
    const tail = this.log.tail(15).join('\n');
    throw httpError(502, `Pod "${this.name}" ${reason}`, { logTail: tail });
  }

  async allocateTarget(listen) {
    if (listen === 'socket') {
      const rand = randomId(4);
      if (isWindows) {
        const scope = crypto.createHash('sha1').update(this.cfg.home).digest('hex').slice(0, 8);
        return { socketPath: `\\\\.\\pipe\\cpod-${scope}-${this.name}-${rand}` };
      }
      const sock = path.join(this.paths.tmp, `pod-${rand}.sock`);
      // Unix socket paths are capped near 107 bytes; fall back to a port.
      if (Buffer.byteLength(sock) < 100) return { socketPath: sock };
      this.note('socket path too long for this system, using a port instead');
    }
    return { port: await freePort() };
  }

  env(target) {
    const env = {};
    for (const key of SAFE_ENV) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    env.NODE_ENV = 'production';
    Object.assign(env, this.manifest.env);
    for (const [k, v] of Object.entries(this.secrets())) env[k] = String(v);
    for (const key of Object.keys(env)) {
      if (/^CPOD_/i.test(key)) delete env[key];
    }
    env.PORT = target.socketPath || String(target.port);
    env.HOST = '127.0.0.1';
    env.DATA_DIR = this.paths.data;
    env.TMPDIR = this.paths.tmp;
    env.TEMP = this.paths.tmp;
    env.TMP = this.paths.tmp;
    env.BASE_PATH = manifestLib.basePath(this.manifest);
    env.CPOD_POD = this.name;
    env.CPOD_RELEASE = this.release || '';
    return env;
  }

  /* ---------------------------------------------------------- exit / restart */

  onExit(child, code, signal) {
    if (this.socketCleanup(child)) { /* removed stale socket */ }
    if (child !== this.proc) return;
    this.proc = null;
    this.target = null;
    if (this.expectExit.has(child)) return; // stop()/sleep() set the state
    if (this.state === 'starting') return; // _start() reports this itself

    const uptime = this.startedAt ? Date.now() - this.startedAt : 0;
    this.state = 'crashed';
    this.lastError = `exited with code ${code}${signal ? ' (' + signal + ')' : ''}`;
    this.note(`exited unexpectedly: ${this.lastError}`);
    if (uptime > STABLE_UPTIME_MS) this.crashes = 0;
    this.crashes++;

    const recentlyUsed = Date.now() - this.lastActive < this.idleTimeout * 1000;
    if (this.desired === 'running' && (this.alwaysOn || recentlyUsed)) this.scheduleRestart();
  }

  socketCleanup(child) {
    const target = child === this.proc ? this.target : null;
    if (target && target.socketPath && !isWindows) {
      try { fs.unlinkSync(target.socketPath); return true; } catch (_) {}
    }
    return false;
  }

  scheduleRestart() {
    this.clearRestart();
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.max(0, this.crashes - 1));
    this.restartAt = Date.now() + delay;
    this.note(`restarting in ${Math.round(delay / 1000)}s (crash #${this.crashes})`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.restartAt = null;
      if (this.desired !== 'running') return;
      this.start().catch((err) => {
        this.crashes++;
        this.note(`restart failed: ${err.message}`);
        if (this.desired === 'running') this.scheduleRestart();
      });
    }, delay);
  }

  clearRestart() {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.restartAt = null;
  }

  /* ---------------------------------------------------------- stop */

  /** SIGTERM, then SIGKILL after 5s. Resolves once the process is gone. */
  async kill(child = this.proc) {
    if (!child) return;
    this.expectExit.add(child);
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGTERM'); } catch (_) {}
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (_) {}
      }, KILL_GRACE_MS);
      await child.exited;
      clearTimeout(timer);
    }
    if (this.proc === child) {
      this.proc = null;
      this.target = null;
    }
  }

  /** Stop the process and land in `nextState` (stopped | sleeping). */
  async halt(nextState, why) {
    this.clearRestart();
    if (this.startPromise) await this.startPromise.catch(() => {});
    if (this.proc) {
      this.note(`${nextState === 'sleeping' ? 'sleeping' : 'stopping'}${why ? ' (' + why + ')' : ''}`);
      await this.kill();
    }
    this.state = nextState;
    this.startedAt = null;
  }

  sleep(why) {
    return this.halt('sleeping', why);
  }

  async stop() {
    this.setDesired('stopped');
    await this.halt('stopped', 'by admin');
  }

  async restart() {
    this.setDesired('running');
    this.crashes = 0;
    await this.halt('sleeping', 'restart');
    return this.start();
  }

  /* ---------------------------------------------------------- report */

  toJSON() {
    const m = this.manifest;
    return {
      name: this.name,
      state: this.state,
      desired: this.desired,
      release: this.release,
      layer: this.layer,
      pid: this.proc ? this.proc.pid : null,
      rssMb: this.proc ? readRssMb(this.proc.pid) : null,
      memory: this.memory,
      idleTimeout: this.idleTimeout,
      listen: m ? m.listen : null,
      routes: m ? m.routes : null,
      sandbox: !!(m && m.permissions.sandbox && sandbox.supported()),
      uptime: this.startedAt && this.state === 'running' ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      lastActive: new Date(this.lastActive).toISOString(),
      active: this.active,
      crashes: this.crashes,
      lastError: this.lastError,
      restartIn: this.restartAt ? Math.max(0, Math.ceil((this.restartAt - Date.now()) / 1000)) : null,
    };
  }
}

module.exports = { Pod, podPaths, SAFE_ENV };
