'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bundle = require('../cpod/src/bundle');
const client = require('../cpod/src/client');
const manifestLib = require('../cpod/src/manifest');
const ftp = require('./ftp');
const secrets = require('./secrets');

/**
 * Hangar's side of cpod: a project is linked to the cpod server running on a
 * cPanel account, so it can be deployed there in one click and managed from
 * the Pods tab.
 *
 *   project.cpod.server  public URL of the cPanel Node app (admin API under /_cpod)
 *   project.cpod.dir     folder holding pod.json, relative to the project
 *
 * The admin token is never written to projects.json: it lives in the OS
 * credential store, keyed by the server, so every project on the same cPanel
 * account shares one entry.
 */

const SERVICE = 'hangar.cpod';
const CPOD_ROOT = path.join(__dirname, '..', 'cpod');

/** What gets uploaded when installing cpod on a server — no tests, no examples. */
const RUNTIME_FILES = [
  'app.js',
  'package.json',
  'README.md',
  'bin/cpod.js',
  ...fs.readdirSync(path.join(CPOD_ROOT, 'src')).map((f) => `src/${f}`),
];

function link(project) {
  const c = project.cpod || {};
  return { server: c.server || '', dir: c.dir || '.' };
}

function accountKey(server) {
  return client.adminBase(server);
}

/**
 * Reading the OS store costs a process spawn (PowerShell on Windows, `security`
 * on macOS), and the Pods tab polls every few seconds — so tokens are cached
 * for the life of the backend and only re-read after a change.
 */
const tokenCache = new Map();

function tokenFor(server) {
  if (!server) return null;
  let key;
  try {
    key = accountKey(server);
  } catch (_) {
    return null;
  }
  if (tokenCache.has(key)) return tokenCache.get(key);
  let token = null;
  try {
    token = secrets.getSecret(SERVICE, key);
  } catch (_) {}
  if (token) tokenCache.set(key, token);
  return token;
}

function saveToken(server, token) {
  const key = accountKey(server);
  const saved = secrets.setSecret(SERVICE, key, token);
  if (saved.ok) tokenCache.set(key, token);
  return saved;
}

/** Throws a message meant for a person when the project is not linked yet. */
function connection(project) {
  const { server } = link(project);
  if (!server) throw new Error('This project is not linked to a cpod server yet — set it up in the Pods tab.');
  const token = tokenFor(server);
  if (!token) throw new Error(`No admin token saved for ${server} — reconnect it in the Pods tab.`);
  return { server, token };
}

function podDir(project) {
  const dir = path.resolve(project.path, link(project).dir);
  const rel = path.relative(project.path, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('The pod folder must be inside the project');
  return dir;
}

/* ------------------------------------------------------------ pod.json */

function readManifest(project) {
  const dir = podDir(project);
  const file = path.join(dir, 'pod.json');
  if (!fs.existsSync(file)) {
    return { exists: false, dir, suggested: manifestLib.initial(dir) };
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { exists: true, dir, valid: false, error: `pod.json is not valid JSON: ${err.message}` };
  }
  try {
    const manifest = manifestLib.validate(raw, dir);
    return { exists: true, dir, valid: true, raw, manifest };
  } catch (err) {
    return { exists: true, dir, valid: false, raw, error: err.message };
  }
}

/** Create or update pod.json. Unknown keys a user added by hand are kept. */
function writeManifest(project, fields) {
  const dir = podDir(project);
  const file = path.join(dir, 'pod.json');
  let raw = {};
  if (fs.existsSync(file)) {
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (_) {
      throw new Error('pod.json is not valid JSON — fix it in the editor first');
    }
  } else {
    raw = manifestLib.initial(dir);
  }
  const next = { ...raw };
  const f = fields || {};
  if (f.name !== undefined) next.name = String(f.name).trim();
  if (f.entry !== undefined) next.entry = String(f.entry).trim();
  if (f.memory !== undefined) next.memory = Number(f.memory);
  if (f.idleTimeout !== undefined) next.idleTimeout = Number(f.idleTimeout);
  if (f.listen !== undefined) next.listen = f.listen === 'socket' ? 'socket' : 'port';
  if (f.hosts !== undefined || f.paths !== undefined || f.default !== undefined) {
    const routes = { ...(raw.routes || {}) };
    if (f.hosts !== undefined) routes.hosts = list(f.hosts);
    if (f.paths !== undefined) routes.paths = list(f.paths);
    if (f.default !== undefined) routes.default = !!f.default;
    next.routes = routes;
  }
  manifestLib.validate(next, dir); // refuse to write something cpod would reject
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
  return readManifest(project);
}

function list(value) {
  const items = Array.isArray(value) ? value : String(value || '').split(/[,\s]+/);
  return items.map((s) => String(s).trim()).filter(Boolean);
}

/* ------------------------------------------------------------ server link */

async function connect(project, server, token) {
  const url = String(server || '').trim().replace(/\/+$/, '');
  const tok = String(token || '').trim() || tokenFor(url);
  if (!url) throw new Error('Enter the URL of your cPanel Node app, e.g. https://apps.example.com');
  if (!tok) throw new Error('Paste the admin token (var/token on the server, or CPOD_TOKEN)');
  const status = await client.request(url, tok, 'GET', '/api/status');
  const saved = saveToken(url, tok);
  if (!saved.ok) throw new Error(saved.error || 'Could not save the token');
  return { server: url, status };
}

function forget(server) {
  if (!server) return;
  tokenCache.delete(accountKey(server));
  secrets.deleteSecret(SERVICE, accountKey(server));
}

/** Only these admin endpoints may be reached through Hangar's passthrough. */
const ALLOWED = [
  ['GET', /^\/api\/status$/],
  ['GET', /^\/api\/cpanel$/],
  ['GET', /^\/api\/pods$/],
  ['GET', /^\/api\/pods\/[a-z0-9-]+$/],
  ['DELETE', /^\/api\/pods\/[a-z0-9-]+$/],
  ['GET', /^\/api\/pods\/[a-z0-9-]+\/logs(\?n=\d+)?$/],
  ['GET', /^\/api\/pods\/[a-z0-9-]+\/env$/],
  ['PATCH', /^\/api\/pods\/[a-z0-9-]+\/env$/],
  ['POST', /^\/api\/pods\/[a-z0-9-]+\/(start|stop|sleep|restart|rollback)$/],
];

async function call(project, method, apiPath, body) {
  const verb = String(method || 'GET').toUpperCase();
  if (!ALLOWED.some(([m, rx]) => m === verb && rx.test(apiPath))) {
    throw new Error(`Not an allowed cpod call: ${verb} ${apiPath}`);
  }
  const { server, token } = connection(project);
  return client.request(server, token, verb, apiPath, body);
}

/* ------------------------------------------------------------ deploy */

/**
 * The "cpod" deploy engine: pack the pod folder, stream it to the server, and
 * relay every progress line into the job log.
 */
async function deploy(job, project, log) {
  const { server, token } = connection(project);
  const info = readManifest(project);
  if (!info.exists) throw new Error('No pod.json yet — create one in the Pods tab');
  if (!info.valid) throw new Error(info.error);

  const packed = bundle.pack(info.dir);
  const kb = (packed.buffer.length / 1024).toFixed(1);
  log(`Packed ${packed.files} file(s) from ${path.relative(project.path, info.dir) || '.'} — ${kb} KB`);
  job.stats.upload = packed.files;

  if (job.dryRun) {
    log(`Dry run: would deploy pod "${info.manifest.name}" to ${client.adminBase(server)}`);
    for (const u of manifestLib.urlsFor(info.manifest, client.publicOrigin(server))) log(`  would answer on ${u}`);
    return;
  }
  if (job.cancelled) throw new Error('Cancelled');

  log(`Uploading to ${client.adminBase(server)}`);
  const result = await client.deploy(server, token, packed.buffer, (line) => log(line));
  if (!result.ok) {
    if (result.logTail) result.logTail.split('\n').forEach((l) => log(`! ${l}`));
    throw new Error(result.error + (result.restored ? ' — the previous release is still serving' : ''));
  }
  job.stats.done = packed.files;
  job.result = {
    release: result.release,
    urls: manifestLib.urlsFor(info.manifest, client.publicOrigin(server)),
  };
  log(`Deployed ${result.pod.name}@${result.release}`);
  for (const u of job.result.urls) log(`→ ${u}`);
}

/* ------------------------------------------------------------ install */

/**
 * Put the cpod runtime on the cPanel account over the project's FTP/SFTP
 * connection, with a fresh admin token, and link the project to it. Creating
 * the Node.js app itself stays a cPanel step — there is no API for that on
 * shared hosting without the user's cPanel password.
 */
async function install(project, { server, remoteDir }) {
  const url = String(server || '').trim().replace(/\/+$/, '');
  client.adminBase(url); // validates the URL
  const dir = String(remoteDir || 'cpod').trim().replace(/^\/+|\/+$/g, '') || 'cpod';
  if (dir.split('/').includes('..')) throw new Error('The remote folder may not contain ".."');

  const token = crypto.randomBytes(24).toString('base64url');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-cpod-'));
  const tokenFile = path.join(tmp, 'token');
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });

  const uploaded = [];
  try {
    await ftp.withConnection(project, async (conn, cfg) => {
      const base = ftp.safeRemote(cfg, dir);
      for (const sub of ['', 'src', 'bin', 'var']) await conn.mkdir(ftp.joinRemote(base, sub));
      for (const rel of RUNTIME_FILES) {
        await conn.upload(path.join(CPOD_ROOT, rel), ftp.joinRemote(base, rel));
        uploaded.push(rel);
      }
      await conn.upload(tokenFile, ftp.joinRemote(base, 'var', 'token'));
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }

  const saved = saveToken(url, token);
  if (!saved.ok) throw new Error(saved.error || 'Uploaded, but the token could not be saved locally');
  return { server: url, remoteDir: dir, files: uploaded.length };
}

/* ------------------------------------------------------------ upload package */

function installText(dir, host) {
  return [
    'cpod — install on cPanel',
    '========================',
    '',
    'This package already contains a fresh admin token (var/token). Hangar kept',
    'a copy in your OS credential store, so it can connect without you typing it.',
    '',
    `1. cPanel » File Manager: open your home folder, Upload this zip, then`,
    `   right-click it » Extract (to your home folder). You get ~/${dir}/.`,
    '2. cPanel » Setup Node.js App » Create Application:',
    '     Node.js version   20 or newer',
    '     Application mode  Production',
    `     Application root  ${dir}`,
    `     Application URL   ${host}   (the root of the domain, not a sub-path)`,
    '     Startup file      app.js',
    '   Create it. There is nothing to npm-install: cpod has no dependencies.',
    '   If cpod was already running there, press Restart so it reads the new token.',
    '3. In Hangar » Pods, press Test connection.',
    '',
    'You can delete the zip afterwards. Keep var/ — your pods, data and token live there.',
    '',
  ].join('\n');
}

/**
 * A .zip to upload through cPanel's File Manager and Extract: the cpod
 * runtime in one top folder, a new admin token in var/token, and these steps.
 * The token is saved for `server` so Pods can connect straight away.
 */
function buildPackage(server, dir) {
  const url = String(server || '').trim().replace(/\/+$/, '');
  if (!url) throw new Error('Enter the address cpod will answer on, e.g. https://apps.example.com');
  const host = new URL(client.adminBase(url)).host;
  const folder = String(dir || 'cpod').trim().replace(/^\/+|\/+$/g, '') || 'cpod';
  if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(folder) || folder.split('/').includes('..')) {
    throw new Error('The folder name may use letters, digits, ".", "_" and "-"');
  }
  const token = crypto.randomBytes(24).toString('base64url');
  const entries = [{ name: `${folder}/`, dir: true }];
  for (const sub of ['src', 'bin', 'var']) entries.push({ name: `${folder}/${sub}/`, dir: true });
  for (const rel of RUNTIME_FILES) {
    entries.push({ name: `${folder}/${rel}`, data: fs.readFileSync(path.join(CPOD_ROOT, rel)), mode: rel.startsWith('bin/') ? 0o755 : 0o644 });
  }
  entries.push({ name: `${folder}/var/token`, data: token + '\n', mode: 0o600 });
  entries.push({ name: `${folder}/INSTALL.txt`, data: installText(folder, host) });
  const buffer = require('./zip').build(entries);

  const saved = saveToken(url, token);
  if (!saved.ok) throw new Error(saved.error || 'Could not save the token');
  return { buffer, server: url, dir: folder, host, files: entries.filter((e) => !e.dir).length };
}

/** Write the package to Downloads (or the home folder) and return where. */
function writePackage(server, dir) {
  const pkg = buildPackage(server, dir);
  const downloads = path.join(os.homedir(), 'Downloads');
  const target = fs.existsSync(downloads) ? downloads : os.homedir();
  const file = path.join(target, `cpod-${pkg.host.replace(/[^a-z0-9.-]+/gi, '_')}.zip`);
  fs.writeFileSync(file, pkg.buffer);
  return { file, server: pkg.server, dir: pkg.dir, files: pkg.files, size: pkg.buffer.length };
}

module.exports = {
  buildPackage,
  writePackage,
  link,
  tokenFor,
  saveToken,
  RUNTIME_FILES,
  CPOD_ROOT,
  podDir,
  readManifest,
  writeManifest,
  connect,
  forget,
  call,
  deploy,
  install,
  adminBase: client.adminBase,
  publicOrigin: client.publicOrigin,
};
