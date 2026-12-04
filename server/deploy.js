'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const cpod = require('./cpod');
const ftp = require('./ftp');
const git = require('./git');
const paths = require('./paths');
const { commandShell } = require('./shell');

/**
 * One "Deploy" button, four engines:
 *   ftp     — sync a local folder to the server (shared hosting / cPanel)
 *   cpod    — ship a Node app as a pod to cpod on a cPanel account (see cpod.js)
 *   git     — build, then push the current branch
 *   command — whatever the project already uses
 *
 * FTP deploys always compute a plan first, so a dry run and a real run take
 * exactly the same code path and you can see what would change before it does.
 */

const DEFAULT_EXCLUDES = [
  '.git', 'node_modules', '.DS_Store', '.env', '.env.local',
  '*.log', '.vscode', '.idea', '.hangar', 'vendor/bin',
];

const MAX_FILES = 5000;

/* ------------------------------------------------------------ job registry */

const jobs = new Map();
let jobSeq = 0;

function newJob(project, type, dryRun) {
  const id = `job${++jobSeq}`;
  const job = {
    id,
    projectId: project.id,
    type,
    dryRun: !!dryRun,
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    log: [],
    files: [],
    stats: { upload: 0, skip: 0, done: 0, failed: 0, deleted: 0 },
    error: null,
    cancelled: false,
  };
  jobs.set(id, job);
  // Keep the registry small.
  if (jobs.size > 40) {
    const oldest = [...jobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
    if (oldest) jobs.delete(oldest.id);
  }
  return job;
}

function log(job, line) {
  job.log.push(String(line).replace(/\s+$/, ''));
  if (job.log.length > 1200) job.log.shift();
}

function getJob(id) {
  return jobs.get(id) || null;
}

function cancel(id) {
  const job = jobs.get(id);
  if (job && job.status === 'running') {
    job.cancelled = true;
    log(job, '— cancel requested —');
  }
  return job;
}

/* ------------------------------------------------------------ history */

function historyFile(projectId) {
  return path.join(paths.profileDir(), 'deploys', `${projectId}.json`);
}

/**
 * What we last uploaded, keyed by path -> {size, mtime}. Comparing against this
 * — not against the server's mtimes — is what makes "unchanged" reliable:
 * FTP LIST reports minute-resolution timestamps in the server's timezone, so a
 * file uploaded seconds ago always looks stale next time.
 */
function manifestFile(projectId) {
  return path.join(paths.profileDir(), 'deploys', `${projectId}.manifest.json`);
}

function readManifest(projectId) {
  try {
    return JSON.parse(fs.readFileSync(manifestFile(projectId), 'utf8')).files || {};
  } catch (_) {
    return {};
  }
}

function writeManifest(projectId, files) {
  const file = manifestFile(projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ files }, null, 2));
}

function readHistory(projectId) {
  try {
    return JSON.parse(fs.readFileSync(historyFile(projectId), 'utf8')).items || [];
  } catch (_) {
    return [];
  }
}

function recordHistory(job) {
  if (job.dryRun) return;
  const file = historyFile(job.projectId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const items = readHistory(job.projectId);
  items.unshift({
    at: new Date(job.startedAt).toISOString(),
    type: job.type,
    status: job.status,
    seconds: Math.round(((job.finishedAt || Date.now()) - job.startedAt) / 100) / 10,
    stats: job.stats,
    error: job.error,
  });
  fs.writeFileSync(file, JSON.stringify({ items: items.slice(0, 25) }, null, 2));
}

/* ------------------------------------------------------------ local scan */

function matchesExclude(rel, name, patterns) {
  for (const raw of patterns) {
    const pattern = raw.trim();
    if (!pattern) continue;
    if (pattern.includes('*')) {
      const rx = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      if (rx.test(name) || rx.test(rel)) return true;
    } else if (name === pattern || rel === pattern || rel.startsWith(pattern + '/')) {
      return true;
    }
  }
  return false;
}

function walkLocal(root, excludes) {
  const out = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop();
    const abs = path.join(root, rel);
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (matchesExclude(childRel, entry.name, excludes)) continue;
      if (entry.isDirectory()) {
        stack.push(childRel);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(path.join(root, childRel));
          out.push({ rel: childRel, size: st.size, mtime: st.mtimeMs });
        } catch (_) {}
        if (out.length >= MAX_FILES) return out;
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------ remote scan */

async function walkRemote(client, baseDir, job) {
  const found = new Map();
  const stack = [''];
  while (stack.length) {
    if (job.cancelled) break;
    const rel = stack.pop();
    const dir = rel ? `${baseDir}/${rel}` : baseDir;
    let entries;
    try {
      entries = await client.list(dir);
    } catch (err) {
      log(job, `! could not list ${dir}: ${err.message}`);
      continue;
    }
    for (const entry of entries) {
      if (entry.name === '.' || entry.name === '..') continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.dir) stack.push(childRel);
      else found.set(childRel, { size: entry.size, mtime: entry.mtime });
    }
  }
  return found;
}

/* ------------------------------------------------------------ engines */

function runCommand(job, cwd, command, label) {
  return new Promise((resolve, reject) => {
    log(job, `$ ${command}`);
    const { file, args } = commandShell(command);
    const child = spawn(file, args, {
      cwd,
      env: { ...process.env, CI: '1' },
      windowsHide: true,
    });
    job.child = child;
    child.stdout.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => log(job, l)));
    child.stderr.on('data', (d) => String(d).split('\n').filter(Boolean).forEach((l) => log(job, l)));
    child.on('error', reject);
    child.on('exit', (code) => {
      job.child = null;
      if (code === 0) return resolve();
      reject(new Error(`${label} failed with exit code ${code}`));
    });
  });
}

async function deployFtp(job, project, opts) {
  const cfg = project.deploy || {};
  const sourceDir = path.resolve(project.path, cfg.sourceDir || '.');
  if (!fs.existsSync(sourceDir)) throw new Error(`Source folder not found: ${sourceDir}`);

  const excludes = [...DEFAULT_EXCLUDES, ...(cfg.excludes || [])];
  log(job, `Scanning ${sourceDir}`);
  const local = walkLocal(sourceDir, excludes);
  log(job, `${local.length} local file${local.length === 1 ? '' : 's'} after exclusions`);
  if (local.length >= MAX_FILES) log(job, `! capped at ${MAX_FILES} files`);

  const manifest = readManifest(project.id);
  const nextManifest = {};

  await ftp.withConnection(project, async (client, conn) => {
    const baseDir = ftp.safeRemote(conn, cfg.remoteDir || '.');
    log(job, `Remote root ${baseDir}`);

    // A remote listing is only needed to find files to delete. When we're not
    // deleting, skip it — it's the slow part on big trees.
    let remote = new Map();
    if (opts.deleteExtra) {
      log(job, 'Listing remote files…');
      remote = await walkRemote(client, baseDir, job);
      log(job, `${remote.size} remote file${remote.size === 1 ? '' : 's'}`);
    }

    // Decide what needs sending by comparing against the last-deployed manifest.
    for (const file of local) {
      const prev = manifest[file.rel];
      let action = 'upload';
      let reason = 'new';
      if (prev && prev.size === file.size && prev.mtime === file.mtime) {
        action = 'skip';
        reason = 'unchanged';
      } else if (prev) {
        reason = prev.size !== file.size ? 'size differs' : 'modified';
      }
      job.files.push({ rel: file.rel, size: file.size, action, reason, status: 'pending', mtime: file.mtime });
      job.stats[action === 'skip' ? 'skip' : 'upload']++;
    }

    const extras = opts.deleteExtra
      ? [...remote.keys()].filter((rel) => !local.some((f) => f.rel === rel))
      : [];
    if (opts.deleteExtra) {
      for (const rel of extras) {
        job.files.push({ rel, size: 0, action: 'delete', reason: 'not present locally', status: 'pending' });
      }
    } else if (remote.size) {
      log(job, `${extras.length} remote file(s) exist that aren't local — left alone (enable "delete extras" to remove).`);
    }

    if (job.dryRun) {
      log(job, `Dry run: would upload ${job.stats.upload}, skip ${job.stats.skip}${opts.deleteExtra ? `, delete ${extras.length}` : ''}.`);
      return;
    }

    // Files proven present on the server keep their manifest entry, so a failed
    // deploy doesn't make the next one think everything is already up there.
    for (const [rel, prev] of Object.entries(manifest)) {
      if (local.some((f) => f.rel === rel)) nextManifest[rel] = prev;
    }

    const madeDirs = new Set();
    for (const item of job.files) {
      if (job.cancelled) { item.status = 'cancelled'; continue; }
      if (item.action === 'skip') { item.status = 'skipped'; continue; }

      try {
        if (item.action === 'delete') {
          await client.removeFile(ftp.joinRemote(baseDir, item.rel));
          item.status = 'deleted';
          job.stats.deleted++;
          log(job, `- ${item.rel}`);
          continue;
        }
        const dir = path.posix.dirname(item.rel);
        if (dir && dir !== '.' && !madeDirs.has(dir)) {
          await client.mkdir(ftp.joinRemote(baseDir, dir));
          madeDirs.add(dir);
        }
        await client.upload(path.join(sourceDir, item.rel), ftp.joinRemote(baseDir, item.rel));
        item.status = 'done';
        job.stats.done++;
        nextManifest[item.rel] = { size: item.size, mtime: item.mtime };
        log(job, `↑ ${item.rel}`);
      } catch (err) {
        item.status = 'failed';
        item.error = err.message;
        job.stats.failed++;
        delete nextManifest[item.rel];
        log(job, `! ${item.rel}: ${err.message}`);
      }
    }

    writeManifest(project.id, nextManifest);
  });
}

async function deployGit(job, project) {
  const cfg = project.deploy || {};
  const status = await git.status(project.path);
  log(job, `Branch ${status.branch}${status.upstream ? ` → ${status.upstream}` : ' (no upstream yet)'}`);
  if (status.files.length) {
    log(job, `! ${status.files.length} uncommitted change(s) — these will NOT be deployed.`);
  }
  if (job.dryRun) {
    log(job, `Dry run: would push ${status.branch}${status.ahead ? ` (${status.ahead} commit(s) ahead)` : ' (nothing ahead)'}.`);
    return;
  }
  try {
    log(job, await git.push(project.path));
  } catch (err) {
    if (/no upstream branch/i.test(err.message)) {
      log(job, 'No upstream set — pushing with -u origin ' + status.branch);
      log(job, await git.pushSetUpstream(project.path, status.branch));
    } else {
      throw err;
    }
  }
  job.stats.done++;
}

async function deployCommand(job, project) {
  const cfg = project.deploy || {};
  if (!cfg.command) throw new Error('No deploy command configured');
  if (job.dryRun) {
    log(job, `Dry run: would run "${cfg.command}" in ${project.path}`);
    return;
  }
  await runCommand(job, project.path, cfg.command, 'Deploy command');
  job.stats.done++;
}

/* ------------------------------------------------------------ entry point */

function start(project, opts = {}) {
  const cfg = project.deploy || {};
  // The Pods tab deploys with cpod whatever the project's usual engine is.
  const type = opts.engine === 'cpod' ? 'cpod' : cfg.type || (project.ftp && project.ftp.host ? 'ftp' : 'command');
  const job = newJob(project, type, opts.dryRun);

  (async () => {
    try {
      if (cfg.buildCommand && !job.dryRun) {
        await runCommand(job, project.path, cfg.buildCommand, 'Build');
      } else if (cfg.buildCommand) {
        log(job, `Dry run: would build with "${cfg.buildCommand}"`);
      }
      if (job.cancelled) throw new Error('Cancelled');

      if (type === 'ftp') await deployFtp(job, project, opts);
      else if (type === 'cpod') await cpod.deploy(job, project, (line) => log(job, line));
      else if (type === 'git') await deployGit(job, project);
      else await deployCommand(job, project);

      job.status = job.cancelled ? 'cancelled' : (job.stats.failed ? 'failed' : 'done');
      if (job.stats.failed) job.error = `${job.stats.failed} file(s) failed`;
      log(job, job.dryRun ? 'Dry run finished.' : `Finished: ${job.status}.`);
    } catch (err) {
      job.status = 'failed';
      job.error = err.message;
      log(job, `! ${err.message}`);
    } finally {
      job.finishedAt = Date.now();
      if (job.child) { try { job.child.kill(); } catch (_) {} }
      recordHistory(job);
    }
  })();

  return job;
}

module.exports = { start, getJob, cancel, readHistory, DEFAULT_EXCLUDES };
