'use strict';

const path = require('path');

const ROOT = path.join(__dirname, '..');

function int(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || value === '' || value === undefined || value === null) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Every knob cpod has, read once from the environment. */
function load(env = process.env) {
  const home = path.resolve(ROOT, env.CPOD_HOME || 'var');
  let adminPath = String(env.CPOD_ADMIN_PATH || '/_cpod').trim();
  if (!adminPath.startsWith('/')) adminPath = '/' + adminPath;
  adminPath = adminPath.replace(/\/+$/, '') || '/_cpod';

  return {
    root: ROOT,
    home,
    runDir: path.join(home, 'run'),
    podsDir: path.join(home, 'pods'),
    layersDir: path.join(home, 'layers'),
    tokenFile: path.join(home, 'token'),
    token: env.CPOD_TOKEN || '',
    adminPath,
    memoryBudgetMb: int(env.CPOD_MEMORY_BUDGET_MB, 768, 32, 1024 * 1024),
    keepReleases: int(env.CPOD_KEEP_RELEASES, 3, 1, 100),
    maxBundleMb: int(env.CPOD_MAX_BUNDLE_MB, 64, 1, 4096),
    idleCheckMs: int(env.CPOD_IDLE_CHECK_MS, 15000, 50, 24 * 3600 * 1000),
    npmCli: env.CPOD_NPM_CLI || '',
    port: env.PORT || 3000,
    preload: path.join(__dirname, 'preload.cjs'),
    dashboard: path.join(__dirname, 'dashboard.html'),
  };
}

function version() {
  try {
    return require(path.join(ROOT, 'package.json')).version;
  } catch (_) {
    return '0.0.0';
  }
}

module.exports = { load, version, ROOT };
