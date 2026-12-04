'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const api = require('./api');
const config = require('./config');
const proxy = require('./proxy');
const router = require('./router');
const mysql = require('./mysql');
const sandbox = require('./sandbox');
const { PodManager } = require('./manager');
const { isWindows, sleep } = require('./util');

/**
 * The process cPanel runs. It may run several times at once — Passenger starts
 * extra copies under load — so exactly one copy (the leader) owns the pods and
 * every other copy (a follower) forwards its traffic to the leader over a
 * private control socket. No TCP port is ever used for that: other customers
 * on a shared host can reach 127.0.0.1 too.
 */

const FOLLOWER_RETRY_MS = 5000;

/** Where the database browser would connect, for display ("socket /var/lib/mysql/mysql.sock"). */
function mysqlTarget() {
  const t = mysql.target();
  return t.socket ? `socket ${t.socket}` : `${t.host}:${t.port}`;
}
const LOCK_STALE_MS = 10000;

function controlPathFor(cfg) {
  if (isWindows) {
    const id = crypto.createHash('sha1').update(cfg.home.toLowerCase()).digest('hex');
    return `\\\\.\\pipe\\cpod-${id}`;
  }
  return path.join(cfg.runDir, 'control.sock');
}

function probe(socketPath) {
  return new Promise((resolve) => {
    const sock = net.connect({ path: socketPath });
    const done = (alive) => {
      sock.removeAllListeners();
      sock.on('error', () => {});
      sock.destroy();
      resolve(alive);
    };
    sock.setTimeout(1500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

class Supervisor {
  constructor(cfg = config.load(), logger = console) {
    this.cfg = cfg;
    this.log = logger;
    this.role = 'starting';
    this.manager = null;
    this.token = null;
    this.control = null;
    this.retryTimer = null;
    this.startedAt = Date.now();
    this.controlPath = controlPathFor(cfg);
    fs.mkdirSync(cfg.runDir, { recursive: true });
  }

  /* ---------------------------------------------------------- lifecycle */

  async start() {
    await this.elect();
    this.public = http.createServer((req, res) => this.onRequest(req, res, false));
    this.public.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head, false));
    this.public.on('clientError', (err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    this.public.keepAliveTimeout = 65000;

    if (typeof PhusionPassenger !== 'undefined') {
      // eslint-disable-next-line no-undef
      PhusionPassenger.configure({ autoInstall: false });
      this.public.listen('passenger');
      this.log.log(`[cpod] ${this.role} pid ${process.pid} listening via Passenger`);
    } else {
      await new Promise((resolve, reject) => {
        this.public.once('error', reject);
        this.public.listen(this.cfg.port, () => resolve());
      });
      const addr = this.public.address();
      this.log.log(`[cpod] ${this.role} pid ${process.pid} listening on ${typeof addr === 'string' ? addr : 'port ' + addr.port}`);
    }
    return this;
  }

  async stop() {
    if (this.retryTimer) clearInterval(this.retryTimer);
    if (this.manager) await this.manager.shutdown();
    await new Promise((resolve) => (this.public ? this.public.close(() => resolve()) : resolve()));
    if (this.control) {
      await new Promise((resolve) => this.control.close(() => resolve()));
      if (!isWindows) { try { fs.unlinkSync(this.controlPath); } catch (_) {} }
    }
    if (this.public && this.public.closeAllConnections) this.public.closeAllConnections();
  }

  /* ---------------------------------------------------------- election */

  async elect() {
    const srv = await this.tryLead();
    if (srv) this.becomeLeader(srv);
    else this.becomeFollower();
  }

  controlServer() {
    const srv = http.createServer((req, res) => this.onRequest(req, res, true));
    srv.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head, true));
    srv.keepAliveTimeout = 65000;
    return srv;
  }

  listenControl() {
    return new Promise((resolve) => {
      const srv = this.controlServer();
      srv.once('error', (err) => resolve({ err }));
      srv.listen(this.controlPath, () => {
        if (!isWindows) { try { fs.chmodSync(this.controlPath, 0o600); } catch (_) {} }
        resolve({ srv });
      });
    });
  }

  /** Listen on the control socket, clearing a dead leader's socket if needed. */
  async tryLead() {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { srv, err } = await this.listenControl();
      if (srv) return srv;
      if (err.code !== 'EADDRINUSE') {
        this.log.warn(`[cpod] control socket unavailable (${err.code || err.message}); running as follower`);
        return null;
      }
      if (await probe(this.controlPath)) return null; // a live leader exists
      if (isWindows) {
        await sleep(200); // a pipe frees itself when its owner exits
        continue;
      }
      // Stale socket. Only one copy may clear it, or two could each unlink
      // the other's fresh socket and both believe they lead.
      const lock = this.controlPath + '.lock';
      try {
        fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      } catch (_) {
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock);
        } catch (_) {}
        await sleep(300 + Math.random() * 300);
        continue;
      }
      try {
        if (!(await probe(this.controlPath))) {
          try { fs.unlinkSync(this.controlPath); } catch (_) {}
          const second = await this.listenControl();
          if (second.srv) return second.srv;
        }
      } finally {
        try { fs.unlinkSync(lock); } catch (_) {}
      }
    }
    return null;
  }

  becomeLeader(srv) {
    this.role = 'leader';
    this.control = srv;
    if (this.retryTimer) clearInterval(this.retryTimer);
    this.retryTimer = null;
    this.token = api.ensureToken(this.cfg, this.log);
    this.manager = new PodManager(this.cfg, this.log);
    this.manager.boot();
    this.log.log(`[cpod] pid ${process.pid} is the leader (sandbox: ${sandbox.mode()})`);
  }

  becomeFollower() {
    this.role = 'follower';
    this.log.log(`[cpod] pid ${process.pid} is a follower; forwarding to the leader`);
    let busy = false;
    this.retryTimer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const srv = await this.tryLead();
        if (srv) this.becomeLeader(srv);
      } finally {
        busy = false;
      }
    }, FOLLOWER_RETRY_MS);
    this.retryTimer.unref();
  }

  /* ---------------------------------------------------------- traffic */

  isAdmin(url) {
    const p = this.cfg.adminPath;
    return url === p || url.startsWith(p + '/') || url.startsWith(p + '?');
  }

  clientIp(req, trusted) {
    if (trusted) return String(req.headers[proxy.CLIENT_HEADER] || '');
    return req.socket.remoteAddress || '';
  }

  status() {
    return {
      version: config.version(),
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      sandbox: sandbox.supported(),
      sandboxMode: sandbox.mode(),
      budget: { mb: this.cfg.memoryBudgetMb, usedMb: this.manager ? this.manager.usedMemory(null) : 0 },
      uptime: Math.round((Date.now() - this.startedAt) / 1000),
      pid: process.pid,
      role: this.role,
      adminPath: this.cfg.adminPath,
      root: this.cfg.root,
      execPath: process.execPath,
      mysql: mysqlTarget(),
      pods: this.manager ? this.manager.list() : [],
    };
  }

  onRequest(req, res, trusted) {
    const clientIp = this.clientIp(req, trusted);
    if (!trusted) delete req.headers[proxy.CLIENT_HEADER];

    if (this.role !== 'leader') return proxy.toLeader(req, res, this.controlPath, clientIp);

    if (this.isAdmin(req.url)) {
      api.handle(req, res, {
        cfg: this.cfg,
        token: this.token,
        manager: this.manager,
        status: () => this.status(),
      }).catch((err) => {
        this.log.error('[cpod] admin error:', err);
        proxy.sendError(res, 500, 'Internal error', '');
      });
      return;
    }

    const hit = this.manager.route(router.hostOf(req), req.url);
    if (!hit) {
      req.resume();
      return proxy.sendError(res, 404, 'Not found', 'No app is deployed at this address.');
    }

    const pod = hit.pod;
    pod.active++;
    pod.touch();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      pod.active--;
      pod.touch();
    };

    pod.acquire()
      .then((target) => proxy.toPod(req, res, target, { path: hit.path, prefix: hit.prefix, clientIp, onDone: release }))
      .catch((err) => {
        release();
        req.resume();
        const status = err.status || 502;
        proxy.sendError(
          res,
          status,
          status === 503 ? 'Service unavailable' : 'The app failed to start',
          err.message,
          err.retryAfter ? { 'retry-after': String(err.retryAfter) } : null
        );
      });
  }

  onUpgrade(req, socket, head, trusted) {
    const clientIp = this.clientIp(req, trusted);
    if (!trusted) delete req.headers[proxy.CLIENT_HEADER];
    socket.on('error', () => {});

    if (this.role !== 'leader') return proxy.upgradeToLeader(req, socket, head, this.controlPath, clientIp);

    const hit = this.isAdmin(req.url) ? null : this.manager.route(router.hostOf(req), req.url);
    if (!hit) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    const pod = hit.pod;
    pod.active++;
    pod.touch();
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      pod.active--;
      pod.touch();
    };
    pod.acquire()
      .then((target) => proxy.upgradeToPod(req, socket, head, target, { path: hit.path, prefix: hit.prefix, clientIp, onDone: release }))
      .catch((err) => {
        release();
        const status = err.status || 502;
        socket.end(`HTTP/1.1 ${status} ${status === 503 ? 'Service Unavailable' : 'Bad Gateway'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      });
  }
}

function main() {
  const sup = new Supervisor();
  let stopping = false;
  const shutdown = (signal) => {
    if (stopping) return;
    stopping = true;
    sup.log.log(`[cpod] ${signal}: stopping`);
    const force = setTimeout(() => process.exit(0), 8000);
    force.unref();
    sup.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  sup.start().catch((err) => {
    sup.log.error('[cpod] failed to start:', err);
    process.exit(1);
  });
  return sup;
}

module.exports = { Supervisor, main, controlPathFor };
