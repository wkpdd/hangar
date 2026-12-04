'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const paths = require('./paths');

const CONFIG_DIR = paths.HOME_DIR;
const DEV_ROOT = path.join(os.homedir(), 'Documents', 'dev');

/** Resolved per call — it moves when the active profile changes. */
function configFile() {
  return paths.projectsFile();
}

const DEFAULTS = {
  devRoot: DEV_ROOT,
  projects: [],
};

function slugify(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'project';
}

function load() {
  const file = configFile();
  if (!fs.existsSync(file)) {
    save(DEFAULTS);
    return { ...DEFAULTS };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      devRoot: raw.devRoot || DEV_ROOT,
      projects: Array.isArray(raw.projects) ? raw.projects : [],
    };
  } catch (err) {
    // Never lose a broken config: keep a backup and start clean.
    const backup = file + '.broken-' + Date.now();
    try { fs.copyFileSync(file, backup); } catch (_) {}
    return { ...DEFAULTS };
  }
}

function save(cfg) {
  fs.writeFileSync(configFile(), JSON.stringify(cfg, null, 2));
  return cfg;
}

/** cPanel exposes these on fixed ports, so a base URL is enough to reach them. */
function defaultCpanelTabs(base) {
  if (!base) return [];
  let origin;
  try {
    const u = new URL(base);
    origin = `${u.protocol}//${u.hostname}`;
  } catch (_) {
    return [{ label: 'cPanel', url: base }];
  }
  return [
    { label: 'cPanel', url: base },
    { label: 'Webmail', url: `${origin}:2096` },
    { label: 'phpMyAdmin', url: `${base.replace(/\/$/, '')}/3rdparty/phpMyAdmin/index.php` },
  ];
}

function normalizeProject(p, existing) {
  const dir = p.path ? p.path.replace(/^~/, os.homedir()) : '';
  const cpanel = p.cpanel || '';
  const tabs = Array.isArray(p.cpanelTabs) ? p.cpanelTabs : existing?.cpanelTabs;
  const ftp = p.ftp || existing?.ftp || {};
  return {
    id: p.id || existing?.id || slugify(p.name || path.basename(dir)) + '-' + Math.random().toString(36).slice(2, 7),
    name: p.name || path.basename(dir),
    path: dir,
    cpanel,
    cpanelTabs: (tabs && tabs.length ? tabs : defaultCpanelTabs(cpanel))
      .filter((t) => t && t.url)
      .map((t) => ({ label: t.label || 'Tab', url: t.url })),
    color: p.color || '',
    claude: {
      model: p.claude?.model || 'default',
      customModel: p.claude?.customModel || '',
      effort: p.claude?.effort || 'default',
      permissionMode: p.claude?.permissionMode || 'default',
      extraArgs: p.claude?.extraArgs || '',
      version: p.claude?.version || 'installed',
      customVersion: p.claude?.customVersion || '',
      resume: !!p.claude?.resume,
    },
    deploy: {
      type: p.deploy?.type || existing?.deploy?.type || '',
      buildCommand: p.deploy?.buildCommand ?? existing?.deploy?.buildCommand ?? '',
      sourceDir: p.deploy?.sourceDir ?? existing?.deploy?.sourceDir ?? '.',
      remoteDir: p.deploy?.remoteDir ?? existing?.deploy?.remoteDir ?? '.',
      command: p.deploy?.command ?? existing?.deploy?.command ?? '',
      excludes: Array.isArray(p.deploy?.excludes)
        ? p.deploy.excludes
        : (existing?.deploy?.excludes || []),
    },
    // cpod on the project's cPanel account; the admin token is in the OS store.
    cpod: {
      server: String(p.cpod?.server ?? existing?.cpod?.server ?? '').trim().replace(/\/+$/, ''),
      dir: p.cpod?.dir ?? existing?.cpod?.dir ?? '.',
    },
    // The project's cPanel account for the Hosting tab; the API token is in the OS store.
    hosting: normalizeHosting(p.hosting ?? existing?.hosting),
    // Explicit tab overrides; anything absent falls back to auto-detection.
    tabs: p.tabs && typeof p.tabs === 'object' ? p.tabs : (existing?.tabs || {}),
    // User-defined commands surfaced in the Run tab.
    runCommands: (Array.isArray(p.runCommands) ? p.runCommands : existing?.runCommands || [])
      .filter((c) => c && c.command)
      .map((c, i) => ({
        id: c.id || `c${i + 1}`,
        label: c.label || c.command,
        command: c.command,
      })),
    ftp: {
      protocol: ftp.protocol || 'ftp',
      host: ftp.host || '',
      port: Number(ftp.port) || 0,
      user: ftp.user || '',
      rootPath: ftp.rootPath || '/',
    },
  };
}

function normalizeHosting(h) {
  const x = h && typeof h === 'object' ? h : {};
  const str = (v) => String(v || '').trim();
  return {
    via: x.via === 'cpod' ? 'cpod' : 'token',
    url: str(x.url).replace(/\/+$/, ''),
    user: str(x.user),
    pin: str(x.pin).replace(/[^0-9a-f]/gi, '').toUpperCase(),
    domains: (Array.isArray(x.domains) ? x.domains : []).map((d) => str(d).toLowerCase()).filter(Boolean),
    databases: (Array.isArray(x.databases) ? x.databases : [])
      .filter((d) => d && d.name)
      .map((d) => ({ name: str(d.name), user: str(d.user) })),
  };
}

/** Directories under devRoot that are not already registered as projects. */
function scan(cfg) {
  const root = cfg.devRoot;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    return [];
  }
  const known = new Set(cfg.projects.map((p) => p.path));
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => path.join(root, e.name))
    .filter((p) => !known.has(p))
    .map((p) => {
      let mtime = 0;
      try { mtime = fs.statSync(p).mtimeMs; } catch (_) {}
      return { name: path.basename(p), path: p, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

module.exports = { load, save, scan, normalizeProject, defaultCpanelTabs, configFile, CONFIG_DIR };
