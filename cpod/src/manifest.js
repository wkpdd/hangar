'use strict';

const fs = require('fs');
const path = require('path');

const { httpError, isInside } = require('./util');

/**
 * pod.json — the "Dockerfile". validate() turns whatever the user wrote into a
 * complete, clamped manifest, or throws a 400 that says what is wrong.
 */

const NAME_RX = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ENV_KEY_RX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HOST_RX = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;

const WEEK = 7 * 24 * 3600;

function clamp(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function bad(message) {
  return httpError(400, `pod.json: ${message}`);
}

/** '/blog/' → '/blog', 'blog' → '/blog', '/' stays '/'. */
function normalizePath(p) {
  let out = '/' + String(p).trim().replace(/^\/+/, '');
  out = out.replace(/\/{2,}/g, '/');
  if (out.length > 1) out = out.replace(/\/+$/, '');
  if (/[?#\s]/.test(out)) throw bad(`route path "${p}" may not contain ?, # or spaces`);
  return out;
}

function normalizeHost(h) {
  const host = String(h).trim().toLowerCase().replace(/\.$/, '');
  if (!HOST_RX.test(host)) throw bad(`"${h}" is not a valid host name`);
  return host;
}

function normalizeRoutes(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const hosts = [];
  for (const h of Array.isArray(r.hosts) ? r.hosts : []) {
    const host = normalizeHost(h);
    if (!hosts.includes(host)) hosts.push(host);
  }
  const paths = [];
  for (const entry of Array.isArray(r.paths) ? r.paths : []) {
    const text = String(entry).trim();
    if (!text) continue;
    let value;
    if (text.startsWith('/')) {
      value = normalizePath(text);
    } else {
      // "example.com/docs" — that host AND that prefix.
      const slash = text.indexOf('/');
      const host = normalizeHost(slash === -1 ? text : text.slice(0, slash));
      value = host + normalizePath(slash === -1 ? '/' : text.slice(slash));
    }
    if (!paths.includes(value)) paths.push(value);
  }
  return { hosts, paths, default: !!r.default };
}

function normalizeEnv(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    if (!ENV_KEY_RX.test(key)) throw bad(`env key "${key}" is not a valid variable name`);
    // cpod's own settings never reach a pod, even when a manifest asks.
    if (/^CPOD_/i.test(key)) continue;
    out[key] = String(value);
  }
  return out;
}

/**
 * @param raw     parsed pod.json
 * @param baseDir when given, `entry` must exist inside it
 */
function validate(raw, baseDir) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('must be a JSON object');

  const name = String(raw.name || '').trim();
  if (!NAME_RX.test(name)) {
    throw bad(`name "${name}" must be 1-40 characters of a-z, 0-9 and "-", starting with a letter or digit`);
  }

  const entry = String(raw.entry || 'server.js').trim().replace(/\\/g, '/');
  if (!entry || path.isAbsolute(entry) || /^[a-z]:/i.test(entry) || entry.split('/').includes('..')) {
    throw bad(`entry "${entry}" must be a relative path inside the pod`);
  }
  if (baseDir) {
    const abs = path.resolve(baseDir, entry);
    if (!isInside(baseDir, abs)) throw bad(`entry "${entry}" escapes the pod`);
    if (!fs.existsSync(abs)) throw bad(`entry "${entry}" does not exist`);
  }

  const listen = raw.listen === undefined ? 'port' : String(raw.listen);
  if (listen !== 'port' && listen !== 'socket') throw bad('listen must be "port" or "socket"');

  const perms = raw.permissions && typeof raw.permissions === 'object' ? raw.permissions : {};

  return {
    name,
    entry,
    args: (Array.isArray(raw.args) ? raw.args : []).map(String),
    env: normalizeEnv(raw.env),
    memory: clamp(raw.memory, 128, 32, 4096),
    idleTimeout: clamp(raw.idleTimeout, 600, 0, WEEK),
    listen,
    routes: normalizeRoutes(raw.routes),
    stripPath: raw.stripPath === undefined ? true : !!raw.stripPath,
    startTimeout: clamp(raw.startTimeout, 30, 1, 600),
    permissions: {
      childProcess: !!perms.childProcess,
      worker: !!perms.worker,
      addons: !!perms.addons,
      sandbox: perms.sandbox === undefined ? true : !!perms.sandbox,
    },
  };
}

/**
 * Keys that identify a route slot. Two pods may not claim the same one.
 *   hosts: ["a.com"]       → "a.com|/"
 *   paths: ["/blog"]       → "*|/blog"
 *   paths: ["a.com/docs"]  → "a.com|/docs"
 *   default: true          → "*|*"
 */
function routeKeys(manifest) {
  const keys = [];
  const r = manifest.routes || {};
  for (const host of r.hosts || []) keys.push(`${host}|/`);
  for (const p of r.paths || []) {
    if (p.startsWith('/')) keys.push(`*|${p}`);
    else {
      const slash = p.indexOf('/');
      keys.push(`${p.slice(0, slash)}|${p.slice(slash)}`);
    }
  }
  if (r.default) keys.push('*|*');
  return keys;
}

/** The first path prefix, used as BASE_PATH when the prefix is stripped. */
function basePath(manifest) {
  if (!manifest.stripPath) return '';
  for (const p of manifest.routes.paths) {
    const prefix = p.startsWith('/') ? p : p.slice(p.indexOf('/'));
    if (prefix !== '/') return prefix;
  }
  return '';
}

/** Public URLs a pod answers on, for humans. */
function urlsFor(manifest, serverUrl) {
  const out = [];
  let origin = '';
  try {
    const u = new URL(serverUrl);
    origin = `${u.protocol}//${u.host}`;
  } catch (_) {}
  const proto = origin.startsWith('https') ? 'https' : 'http';
  for (const host of manifest.routes.hosts) {
    if (!host.startsWith('*.')) out.push(`${proto}://${host}/`);
  }
  for (const p of manifest.routes.paths) {
    if (p.startsWith('/')) {
      if (origin) out.push(origin + (p === '/' ? '/' : p + '/'));
    } else {
      out.push(`${proto}://${p}${p.endsWith('/') ? '' : '/'}`);
    }
  }
  if (manifest.routes.default && origin) out.push(origin + '/');
  return out;
}

/** A starting pod.json for a folder, derived from its package.json. */
function initial(dir) {
  let pkg = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch (_) {}
  let name = String(pkg.name || path.basename(path.resolve(dir)))
    .toLowerCase()
    .replace(/^@[^/]+\//, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'app';
  if (!/^[a-z0-9]/.test(name)) name = 'app-' + name;

  let entry = pkg.main || 'server.js';
  const start = pkg.scripts && pkg.scripts.start;
  const m = start && /^node\s+([^\s&|;]+)/.exec(start.trim());
  if (m) entry = m[1];
  for (const guess of [entry, 'server.js', 'app.js', 'index.js', 'dist/server.js', 'build/server.js']) {
    if (fs.existsSync(path.join(dir, guess))) { entry = guess; break; }
  }

  return {
    name,
    entry: entry.replace(/^\.\//, ''),
    env: { NODE_ENV: 'production' },
    memory: 128,
    idleTimeout: 600,
    listen: 'port',
    routes: { hosts: [], paths: [`/${name}`], default: false },
    stripPath: true,
  };
}

module.exports = { validate, routeKeys, basePath, urlsFor, initial, normalizeHost, ENV_KEY_RX, NAME_RX };
