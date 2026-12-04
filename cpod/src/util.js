'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const isWindows = process.platform === 'win32';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function randomId(bytes = 4) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** 20260102T030405-ab12 — sorts chronologically as a plain string. */
function releaseId(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}`
    + `T${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
  return `${stamp}-${randomId(2)}`;
}

/** An error that already knows which HTTP status it should become. */
function httpError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

/** Write via a temp file + rename so a crash never leaves half a file. */
function writeFileAtomic(file, data, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomId(3)}.tmp`;
  fs.writeFileSync(tmp, data, mode ? { mode } : undefined);
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    // Windows refuses to rename over a file another process holds open.
    try { fs.writeFileSync(file, data, mode ? { mode } : undefined); } catch (_) { throw err; }
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
  if (mode && !isWindows) {
    try { fs.chmodSync(file, mode); } catch (_) {}
  }
}

function writeJson(file, value, mode) {
  writeFileAtomic(file, JSON.stringify(value, null, 2) + '\n', mode);
}

/** True when `child` is `parent` itself or somewhere beneath it. */
function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Recursive delete that never follows a link. node_modules in every release is
 * a junction into a shared layer, so a naive rm -r would wipe the layer that
 * other releases still use.
 */
function safeRemove(target) {
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (_) {
    return;
  }
  if (st.isSymbolicLink()) {
    try {
      fs.unlinkSync(target);
    } catch (_) {
      try { fs.rmdirSync(target); } catch (_) {}
    }
    return;
  }
  if (st.isDirectory()) {
    let names = [];
    try { names = fs.readdirSync(target); } catch (_) {}
    for (const name of names) safeRemove(path.join(target, name));
    try {
      fs.rmdirSync(target);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    return;
  }
  try {
    fs.unlinkSync(target);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      // Read-only files (common on Windows) need their bit cleared first.
      fs.chmodSync(target, 0o666);
      fs.unlinkSync(target);
    } else if (err.code !== 'ENOENT') {
      throw err;
    }
  }
}

/** Directory link that works without admin rights on Windows. */
function linkDir(target, linkPath) {
  safeRemove(linkPath);
  fs.symlinkSync(target, linkPath, isWindows ? 'junction' : 'dir');
}

/** Calls onLine for every complete line of a stream; flushes the tail at the end. */
function eachLine(stream, onLine) {
  let carry = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    carry += chunk;
    let idx;
    while ((idx = carry.indexOf('\n')) !== -1) {
      onLine(carry.slice(0, idx).replace(/\r$/, ''));
      carry = carry.slice(idx + 1);
    }
    if (carry.length > 64 * 1024) {
      onLine(carry);
      carry = '';
    }
  });
  stream.on('end', () => {
    if (carry) onLine(carry.replace(/\r$/, ''));
    carry = '';
  });
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest();
}

/** Constant-time comparison that does not leak the length either. */
function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(String(a)), sha256(String(b)));
}

module.exports = {
  isWindows,
  escapeHtml,
  sleep,
  randomId,
  releaseId,
  httpError,
  readJson,
  writeJson,
  writeFileAtomic,
  isInside,
  safeRemove,
  linkDir,
  eachLine,
  safeEqual,
};
