'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { eachLine, httpError, linkDir, randomId, safeRemove } = require('./util');

/**
 * Dependency layers. Shared hosting caps disk *and* inodes, and node_modules is
 * where both go. So dependencies are installed once per distinct
 * (dependencies, lockfile, Node ABI, platform, arch) and every release that
 * matches links to the same folder.
 *
 *   var/layers/<hash16>/node_modules   the install
 *   var/layers/<hash16>/.ready         written last; no marker = not usable
 *   release/node_modules → junction to the layer's node_modules
 */

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json'];
const TMP_PREFIX = '.tmp-';
const TMP_GRACE_MS = 3600 * 1000;

function readPkg(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch (_) {
    return null;
  }
}

function hasDeps(pkg) {
  return !!(pkg && (
    (pkg.dependencies && Object.keys(pkg.dependencies).length)
    || (pkg.optionalDependencies && Object.keys(pkg.optionalDependencies).length)
  ));
}

function layerHash(dir, pkg) {
  let lock = null;
  for (const name of LOCKFILES) {
    try {
      lock = { name, body: fs.readFileSync(path.join(dir, name), 'utf8') };
      break;
    } catch (_) {}
  }
  const key = JSON.stringify({
    deps: pkg.dependencies || {},
    optional: pkg.optionalDependencies || {},
    overrides: pkg.overrides || {},
    lockfile: lock ? crypto.createHash('sha256').update(lock.body).digest('hex') : null,
    modules: process.versions.modules,
    platform: process.platform,
    arch: process.arch,
  });
  return { hash: crypto.createHash('sha256').update(key).digest('hex').slice(0, 16), lock };
}

/** npm's JS entry, run with this same node binary. */
function findNpmCli(cfg) {
  if (cfg.npmCli && fs.existsSync(cfg.npmCli)) return cfg.npmCli;
  const bin = path.dirname(process.execPath);
  const candidates = [
    path.join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Windows
    path.join(bin, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Linux/macOS
    path.join(bin, '..', 'lib64', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(bin, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  return candidates.find((c) => fs.existsSync(c)) || null;
}

function runNpm(cfg, cwd, args, progress) {
  const cli = findNpmCli(cfg);
  if (!cli) {
    return Promise.reject(httpError(500, 'npm not found next to node — set CPOD_NPM_CLI to npm-cli.js'));
  }
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^CPOD_/i.test(k)) env[k] = v;
  }
  env.NODE_ENV = 'production';
  env.npm_config_update_notifier = 'false';
  return new Promise((resolve, reject) => {
    progress(`$ npm ${args.join(' ')}`);
    const child = spawn(process.execPath, [cli, ...args], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const tail = [];
    const onLine = (line) => {
      if (!line.trim()) return;
      tail.push(line);
      if (tail.length > 30) tail.shift();
      progress(`  ${line}`);
    };
    eachLine(child.stdout, onLine);
    eachLine(child.stderr, onLine);
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(httpError(500, `npm exited with code ${code}`, { logTail: tail.join('\n') }));
    });
  });
}

/**
 * Make sure the release's dependencies exist and link them in.
 * @returns layer id, or null when the release needs none
 */
async function ensure(cfg, releaseDir, progress) {
  const pkg = readPkg(releaseDir);
  if (!hasDeps(pkg)) return null;
  if (fs.existsSync(path.join(releaseDir, 'node_modules'))) return null;

  const { hash, lock } = layerHash(releaseDir, pkg);
  const layerDir = path.join(cfg.layersDir, hash);
  fs.mkdirSync(cfg.layersDir, { recursive: true });

  if (fs.existsSync(path.join(layerDir, '.ready'))) {
    progress(`Dependencies: layer ${hash} (cache hit)`);
  } else {
    progress(`Dependencies: installing layer ${hash}…`);
    safeRemove(layerDir); // a half-built layer from a crashed deploy
    const tmp = path.join(cfg.layersDir, `${TMP_PREFIX}${hash}-${randomId(3)}`);
    fs.mkdirSync(tmp, { recursive: true });
    try {
      fs.copyFileSync(path.join(releaseDir, 'package.json'), path.join(tmp, 'package.json'));
      if (lock) fs.writeFileSync(path.join(tmp, lock.name), lock.body);
      const common = ['--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'];
      await runNpm(cfg, tmp, lock ? ['ci', ...common] : ['install', ...common], progress);
      if (!fs.existsSync(path.join(tmp, 'node_modules'))) fs.mkdirSync(path.join(tmp, 'node_modules'));
      fs.writeFileSync(path.join(tmp, '.ready'), new Date().toISOString() + '\n');
      try {
        fs.renameSync(tmp, layerDir);
      } catch (err) {
        // Another deploy finished the same layer first; theirs is as good.
        if (!fs.existsSync(path.join(layerDir, '.ready'))) throw err;
        safeRemove(tmp);
      }
      progress(`Dependencies: layer ${hash} ready`);
    } catch (err) {
      safeRemove(tmp);
      throw err;
    }
  }

  linkDir(path.join(layerDir, 'node_modules'), path.join(releaseDir, 'node_modules'));
  return hash;
}

/** Delete layers no release points at any more. */
function gc(cfg, referenced, log) {
  let names = [];
  try {
    names = fs.readdirSync(cfg.layersDir);
  } catch (_) {
    return [];
  }
  const removed = [];
  for (const name of names) {
    const dir = path.join(cfg.layersDir, name);
    if (name.startsWith(TMP_PREFIX)) {
      // Possibly an install in progress — only clear ones clearly abandoned.
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs < TMP_GRACE_MS) continue;
      } catch (_) {
        continue;
      }
    } else if (referenced.has(name)) {
      continue;
    }
    try {
      safeRemove(dir);
      removed.push(name);
      if (log) log(`Removed unused layer ${name}`);
    } catch (_) {}
  }
  return removed;
}

module.exports = { ensure, gc, findNpmCli, layerHash };
