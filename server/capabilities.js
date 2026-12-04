'use strict';

const fs = require('fs');
const path = require('path');

/**
 * What a project actually is, decided by what's on disk. Drives which tabs
 * appear, so a static cPanel site doesn't carry a Docker tab it will never use
 * and a Vite app doesn't carry FTP.
 */

const RUNNABLE_HINTS = ['dev', 'start', 'serve', 'watch', 'build', 'preview', 'test'];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function exists(dir, name) {
  try {
    return fs.existsSync(path.join(dir, name));
  } catch (_) {
    return false;
  }
}

/** package.json scripts, most useful first. */
function nodeScripts(dir) {
  const pkg = readJson(path.join(dir, 'package.json'));
  if (!pkg || !pkg.scripts) return [];
  const names = Object.keys(pkg.scripts);
  return names
    .sort((a, b) => {
      const ai = RUNNABLE_HINTS.indexOf(a);
      const bi = RUNNABLE_HINTS.indexOf(b);
      if (ai !== bi) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      return a.localeCompare(b);
    })
    .map((name) => ({
      id: `npm:${name}`,
      label: `npm run ${name}`,
      command: `npm run ${name}`,
      kind: 'node',
    }));
}

function phpTasks(dir) {
  const out = [];
  if (exists(dir, 'artisan')) {
    out.push({ id: 'php:serve', label: 'php artisan serve', command: 'php artisan serve', kind: 'php' });
    out.push({ id: 'php:queue', label: 'php artisan queue:work', command: 'php artisan queue:work', kind: 'php' });
  }
  return out;
}

function dockerTasks(dir) {
  const file = ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml']
    .find((f) => exists(dir, f));
  if (!file) return [];
  return [
    { id: 'docker:up', label: 'docker compose up', command: 'docker compose up', kind: 'docker' },
    { id: 'docker:down', label: 'docker compose down', command: 'docker compose down', kind: 'docker' },
    { id: 'docker:logs', label: 'docker compose logs -f', command: 'docker compose logs -f', kind: 'docker' },
  ];
}

function detect(project) {
  const dir = project.path;
  let present = false;
  try {
    present = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch (_) {}

  if (!present) {
    return { missing: true, git: false, tasks: [], node: false, docker: false, php: false, env: false, pod: false };
  }

  const tasks = [...nodeScripts(dir), ...phpTasks(dir), ...dockerTasks(dir)];

  return {
    missing: false,
    git: exists(dir, '.git'),
    node: exists(dir, 'package.json'),
    php: exists(dir, 'composer.json') || exists(dir, 'artisan'),
    docker: dockerTasks(dir).length > 0,
    env: exists(dir, '.env') || exists(dir, '.env.example'),
    pod: exists(dir, 'pod.json'),
    tasks,
  };
}

/**
 * Effective tab visibility: detection decides by default, an explicit
 * per-project override always wins.
 */
const ALWAYS_ON = ['code', 'terminal', 'claude', 'files', 'todo', 'settings'];

function visibleTabs(project, caps) {
  const overrides = (project && project.tabs) || {};
  const auto = {
    run: caps.tasks.length > 0 || (project.runCommands || []).length > 0,
    git: caps.git,
    cpanel: !!(project.cpanelTabs && project.cpanelTabs.length),
    ftp: !!(project.ftp && project.ftp.host),
    // Deploy is opt-in: only when a deploy target is explicitly configured.
    // FTP alone gives you the manual two-pane transfer, not a Deploy tab.
    deploy: !!(project.deploy && project.deploy.type),
    // Pods: linked to a cpod server, has a pod.json, or is a Node app that
    // already lives on a cPanel account.
    pods: !!(project.cpod && project.cpod.server) || !!caps.pod
      || (!!caps.node && !!(project.cpanelTabs && project.cpanelTabs.length)),
    // Hosting: the project has a cPanel account (address or API link).
    hosting: !!(project.cpanelTabs && project.cpanelTabs.length) || !!(project.hosting && project.hosting.user),
  };

  const out = {};
  for (const tab of ALWAYS_ON) out[tab] = true;
  for (const [tab, on] of Object.entries(auto)) {
    out[tab] = typeof overrides[tab] === 'boolean' ? overrides[tab] : on;
  }
  return out;
}

module.exports = { detect, visibleTabs, ALWAYS_ON };
