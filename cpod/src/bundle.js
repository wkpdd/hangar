'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { httpError } = require('./util');

/**
 * The .cpod image: gzip(JSON{ v: 1, manifest, files: [[path, base64, mode]] }).
 * Plain JSON on purpose — readable with any language, no tar parser needed,
 * and a bundle is small because node_modules never travels.
 */

const MAX_FILES = 20000;
const ALWAYS_IGNORED = ['node_modules', '.git', '.env', '.cpod', '*.cpod', '.DS_Store', 'Thumbs.db'];

function globToRegex(glob) {
  let rx = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { rx += '.*'; i++; } else rx += '[^/]*';
    } else if (c === '?') rx += '[^/]';
    else rx += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${rx}$`);
}

function readIgnore(dir) {
  let lines = [];
  try {
    lines = fs.readFileSync(path.join(dir, '.cpodignore'), 'utf8').split(/\r?\n/);
  } catch (_) {}
  const patterns = [...ALWAYS_IGNORED];
  for (const line of lines) {
    const t = line.trim();
    if (t && !t.startsWith('#')) patterns.push(t.replace(/^\/+|\/+$/g, ''));
  }
  return patterns.map(globToRegex);
}

/** A pattern matches the whole relative path or any single segment of it. */
function ignored(rel, rules) {
  const segments = rel.split('/');
  return rules.some((rx) => rx.test(rel) || segments.some((s) => rx.test(s)));
}

function listFiles(dir) {
  const rules = readIgnore(dir);
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (ignored(childRel, rules)) continue;
      if (entry.isDirectory()) stack.push(childRel);
      else if (entry.isFile()) {
        out.push(childRel);
        if (out.length > MAX_FILES) throw httpError(413, `More than ${MAX_FILES} files — add a .cpodignore`);
      }
    }
  }
  return out.sort();
}

/**
 * @param dir       folder containing pod.json
 * @param override  merged over pod.json (e.g. a different idleTimeout)
 * @returns {{ buffer, manifest, files }}
 */
function pack(dir, override) {
  const root = path.resolve(dir);
  const manifestFile = path.join(root, 'pod.json');
  if (!fs.existsSync(manifestFile)) throw httpError(400, `No pod.json in ${root} — run "cpod init" first`);
  let manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (override) manifest = { ...manifest, ...override };

  const files = [];
  for (const rel of listFiles(root)) {
    const abs = path.join(root, rel);
    const st = fs.statSync(abs);
    const data = rel === 'pod.json'
      ? Buffer.from(JSON.stringify(manifest, null, 2) + '\n')
      : fs.readFileSync(abs);
    files.push([rel, data.toString('base64'), st.mode & 0o777]);
  }
  const buffer = zlib.gzipSync(Buffer.from(JSON.stringify({ v: 1, manifest, files })), { level: 9 });
  return { buffer, manifest, files: files.length };
}

function unsafePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 1024) return true;
  const p = rel.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.includes('\0')) return true;
  const segments = p.split('/');
  return segments.some((s) => s === '..' || s === '.' || s === '' || s === 'node_modules');
}

/**
 * Validate and decode a bundle. Nothing touches the disk here.
 * @returns {{ manifest, files: Array<{path, data, mode}> }}
 */
function unpack(buffer, maxBytes) {
  let json;
  try {
    json = zlib.gunzipSync(buffer, { maxOutputLength: Math.max(1, maxBytes * 4) });
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE' || /Cannot create a Buffer larger|maxOutputLength/i.test(err.message)) {
      throw httpError(413, 'Bundle expands to more than 4x the size limit');
    }
    throw httpError(400, 'Not a cpod bundle (gzip expected)');
  }
  let doc;
  try {
    doc = JSON.parse(json.toString('utf8'));
  } catch (_) {
    throw httpError(400, 'Not a cpod bundle (bad JSON)');
  }
  if (!doc || doc.v !== 1 || !Array.isArray(doc.files)) throw httpError(400, 'Unsupported bundle version');
  if (doc.files.length > MAX_FILES) throw httpError(413, `Bundle has more than ${MAX_FILES} files`);

  const seen = new Set();
  const files = [];
  for (const item of doc.files) {
    if (!Array.isArray(item) || item.length < 2) throw httpError(400, 'Malformed file entry');
    const [rel, b64, mode] = item;
    if (unsafePath(rel)) throw httpError(400, `Refusing unsafe path in bundle: ${String(rel).slice(0, 120)}`);
    const norm = rel.replace(/\\/g, '/');
    if (seen.has(norm.toLowerCase())) throw httpError(400, `Duplicate path in bundle: ${norm}`);
    seen.add(norm.toLowerCase());
    files.push({ path: norm, data: Buffer.from(String(b64), 'base64'), mode: Number(mode) & 0o777 || 0o644 });
  }

  const podJson = files.find((f) => f.path === 'pod.json');
  if (!podJson) throw httpError(400, 'Bundle has no pod.json');
  let manifest;
  try {
    manifest = JSON.parse(podJson.data.toString('utf8'));
  } catch (_) {
    throw httpError(400, 'pod.json in the bundle is not valid JSON');
  }
  return { manifest, files };
}

module.exports = { pack, unpack, listFiles, MAX_FILES };
