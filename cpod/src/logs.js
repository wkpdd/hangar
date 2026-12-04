'use strict';

const fs = require('fs');
const path = require('path');

const RING = 500;
const MAX_FILE = 5 * 1024 * 1024;

/**
 * A pod's log: the last 500 lines in memory for the dashboard, everything on
 * disk in logs/pod.log (rotated to pod.log.1 at 5 MB). Writes are batched and
 * asynchronous, and nothing in here is allowed to throw — a full disk must
 * never take the supervisor down with it.
 */
class PodLog {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'pod.log');
    this.lines = [];
    this.queue = [];
    this.flushing = false;
    this.size = 0;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.size = fs.statSync(this.file).size;
    } catch (_) {}
    this.loadTail();
  }

  /** Seed the ring from disk so logs survive a supervisor restart. */
  loadTail() {
    try {
      const fd = fs.openSync(this.file, 'r');
      try {
        const len = Math.min(this.size, 64 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, this.size - len);
        const lines = buf.toString('utf8').split('\n').filter(Boolean);
        if (len < this.size) lines.shift(); // probably a partial line
        this.lines = lines.slice(-RING);
      } finally {
        fs.closeSync(fd);
      }
    } catch (_) {}
  }

  write(stream, text) {
    try {
      const line = `${new Date().toISOString()} ${stream} ${String(text).replace(/[\r\n]+/g, ' ')}`;
      this.lines.push(line);
      if (this.lines.length > RING) this.lines.splice(0, this.lines.length - RING);
      this.queue.push(line + '\n');
      if (!this.flushing) setImmediate(() => this.flush());
      this.flushing = true;
    } catch (_) {}
  }

  flush() {
    if (!this.queue.length) {
      this.flushing = false;
      return;
    }
    const data = this.queue.join('');
    this.queue = [];
    try {
      if (this.size + data.length > MAX_FILE) {
        try { fs.renameSync(this.file, this.file + '.1'); } catch (_) {}
        this.size = 0;
      }
    } catch (_) {}
    fs.appendFile(this.file, data, (err) => {
      if (!err) this.size += Buffer.byteLength(data);
      else if (err.code === 'ENOENT') {
        try { fs.mkdirSync(this.dir, { recursive: true }); } catch (_) {}
      }
      setImmediate(() => this.flush());
    });
  }

  tail(n = 100) {
    const count = Math.max(1, Math.min(RING, Number(n) || 100));
    return this.lines.slice(-count);
  }
}

module.exports = { PodLog, RING };
