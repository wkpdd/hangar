'use strict';

/**
 * `git clone` as a watchable job.
 *
 * The clone runs in the background and the UI polls for phase and percent, the
 * same shape the Deploy tab already uses. Git reports progress on stderr, so
 * that is where the numbers come from.
 *
 * The URL is only ever passed to git as an argv value — never through a shell —
 * so a repository name cannot turn into a command.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const jobs = new Map();
let seq = 0;

const MAX_LOG = 300;
const TIMEOUT_MS = 15 * 60 * 1000;

/* ------------------------------------------------------------ url handling */

/** `owner/repo` if the path looks like exactly that, otherwise null. */
function slugOf(pathname) {
  const parts = pathname.replace(/^\/+|\/+$/g, '').split('/');
  return parts.length === 2 && parts.every(Boolean) ? parts.join('/') : null;
}

/**
 * Accepts what people actually paste: a full https or ssh URL, or the
 * `owner/repo` shorthand from GitHub's UI. Returns { url, name, host, slug },
 * or throws with a message meant for the user. `host` and `slug` are what let
 * the caller decide whether the GitHub CLI can clone this one.
 */
function parseRepo(input) {
  const raw = String(input || '').trim().replace(/\.git$/, '').replace(/\/+$/, '');
  if (!raw) throw new Error('Paste a repository URL');

  // owner/repo → GitHub, the overwhelmingly common case for this shorthand.
  if (/^[\w.-]+\/[\w.-]+$/.test(raw)) {
    return {
      url: `https://github.com/${raw}.git`,
      name: raw.split('/')[1],
      host: 'github.com',
      slug: raw,
    };
  }

  // git@host:owner/repo
  const scp = /^([\w.-]+@)?([\w.-]+):(.+)$/.exec(raw);
  if (scp && !raw.includes('://')) {
    return {
      url: `${raw}.git`,
      name: path.posix.basename(scp[3]),
      host: scp[2].toLowerCase(),
      slug: slugOf(scp[3]),
    };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch (_) {
    throw new Error('That does not look like a repository URL');
  }
  if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported protocol: ${parsed.protocol.replace(':', '')}`);
  }
  const name = path.posix.basename(parsed.pathname.replace(/\/+$/, ''));
  if (!name) throw new Error('That URL has no repository name in it');
  return {
    url: `${raw}.git`,
    name,
    host: parsed.hostname.toLowerCase(),
    slug: slugOf(parsed.pathname),
  };
}

/** Keeps a folder name to something safe to create inside the dev root. */
function safeFolderName(name) {
  const clean = String(name || '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/^\.+/, '');
  if (!clean || clean === '.' || clean === '..') throw new Error('Invalid folder name');
  return clean;
}

/** True when the path is missing, or an empty directory we may clone into. */
function isFreeTarget(dir) {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch (err) {
    return err.code === 'ENOENT';
  }
}

/* ------------------------------------------------------------ progress */

/*
 * Git's phases each count 0-100% on their own, so replaying them raw makes the
 * bar jump backwards three times. Give each phase a slice of the whole instead.
 */
const PHASES = [
  { match: /^Counting objects/i, label: 'Counting objects', from: 0, to: 8 },
  { match: /^Compressing objects/i, label: 'Compressing', from: 8, to: 18 },
  { match: /^Receiving objects/i, label: 'Receiving objects', from: 18, to: 92 },
  { match: /^Resolving deltas/i, label: 'Resolving deltas', from: 92, to: 99 },
  { match: /^Updating files/i, label: 'Checking out', from: 92, to: 99 },
];

function readProgress(line) {
  const clean = line.replace(/^remote:\s*/i, '').trim();
  const pct = /(\d+)%/.exec(clean);
  if (!pct) return null;
  const phase = PHASES.find((p) => p.match.test(clean));
  if (!phase) return null;
  const within = Math.min(100, Number(pct[1])) / 100;
  return { label: phase.label, percent: Math.round(phase.from + (phase.to - phase.from) * within) };
}

/* ------------------------------------------------------------ jobs */

function log(job, line) {
  job.log.push(line);
  if (job.log.length > MAX_LOG) job.log.shift();
}

function view(job) {
  return {
    id: job.id,
    url: job.url,
    dir: job.dir,
    name: job.name,
    status: job.status,
    percent: job.percent,
    phase: job.phase,
    authenticated: job.authenticated,
    error: job.error,
    project: job.project,
    log: job.log.slice(-40),
  };
}

/**
 * How to fetch this repository, given whether the user asked for their account
 * to be used and whether the GitHub CLI can oblige.
 *
 * `gh repo clone` is the only path that reaches a private repo without Hangar
 * ever handling a token — gh hands its own credential to git. Everything else
 * falls back to plain git, and the environment differs only in whether a
 * credential helper is allowed to answer.
 */
function fetchPlan(repo, dir, { useAccount, ghBin, token }) {
  const isGithubHttps = repo.host === 'github.com' && /^https:/i.test(repo.url);

  // A linked token: handed to git through a credential helper that reads it
  // from the environment. Putting it in the URL or in argv would leak it to
  // every process listing on the machine and into git's own remote config.
  if (useAccount && token && isGithubHttps) {
    const helper = '!f() { test "$1" = get && echo username=x-access-token && echo "password=$HANGAR_GH_TOKEN"; }; f';
    return {
      bin: 'git',
      args: [
        // Empty first, to drop any system helper that would answer ahead of ours.
        '-c', 'credential.helper=',
        '-c', `credential.helper=${helper}`,
        'clone', '--progress', repo.url, dir,
      ],
      authenticated: true,
      env: { GIT_TERMINAL_PROMPT: '0', HANGAR_GH_TOKEN: token },
    };
  }

  const viaGh = !!(useAccount && ghBin && repo.slug && repo.host === 'github.com');
  if (viaGh) {
    return {
      bin: ghBin,
      args: ['repo', 'clone', repo.slug, dir, '--', '--progress'],
      authenticated: true,
      // gh supplies the credential itself; no helper needs to be consulted.
      env: { GIT_TERMINAL_PROMPT: '0' },
    };
  }
  /*
   * Plain git. Note this is not "anonymous": git still consults whatever
   * credential.helper the user's own gitconfig names — Git Credential Manager,
   * osxkeychain, an SSH agent — so a private repo may well clone here too.
   * That is the user's existing setup doing its job, and overriding it would be
   * presumptuous.
   *
   * What both variants refuse is an *interactive* prompt. There is no terminal
   * attached to this process, so a prompt cannot be answered and would only
   * hang the job until it times out.
   */
  return {
    bin: 'git',
    args: ['clone', '--progress', repo.url, dir],
    authenticated: false,
    env: useAccount
      ? { GIT_TERMINAL_PROMPT: '0' }
      // Also silence the GUI askpass helpers, so a repo that nothing has
      // credentials for fails immediately instead of popping a window behind
      // the app.
      : { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' },
  };
}

/**
 * Starts a clone. `onDone(job)` runs once the working tree is on disk, and is
 * where the caller registers the new project.
 */
function start({ url, name, devRoot, useAccount, ghBin, token }, onDone) {
  const repo = parseRepo(url);
  const folder = safeFolderName(name || repo.name);
  const dir = path.join(devRoot, folder);

  if (!isFreeTarget(dir)) {
    throw new Error(`${dir} already exists and is not empty`);
  }
  fs.mkdirSync(devRoot, { recursive: true });

  const plan = fetchPlan(repo, dir, { useAccount, ghBin, token });

  const job = {
    id: `clone-${++seq}-${Date.now().toString(36)}`,
    url: repo.url,
    name: folder,
    dir,
    status: 'running',
    percent: 0,
    phase: 'Contacting the remote',
    authenticated: plan.authenticated,
    error: null,
    project: null,
    log: [],
    child: null,
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);

  const child = spawn(plan.bin, plan.args, {
    env: { ...process.env, ...plan.env },
    windowsHide: true,
  });
  job.child = child;

  const timer = setTimeout(() => {
    if (job.status === 'running') {
      log(job, 'Timed out after 15 minutes.');
      cancel(job.id, 'Timed out after 15 minutes');
    }
  }, TIMEOUT_MS);

  // Git redraws progress with \r, so split on both carriage returns and newlines.
  const onProgress = (buf) => {
    for (const line of String(buf).split(/[\r\n]+/)) {
      const text = line.trim();
      if (!text) continue;
      const step = readProgress(text);
      if (step) {
        // Never let the bar go backwards, whatever order git reports in.
        job.percent = Math.max(job.percent, step.percent);
        job.phase = step.label;
      } else {
        log(job, text);
      }
    }
  };
  child.stdout.on('data', onProgress);
  child.stderr.on('data', onProgress);

  child.on('error', (err) => {
    clearTimeout(timer);
    job.status = 'error';
    job.error = err.code === 'ENOENT'
      ? `${plan.bin === 'git' ? 'git' : 'The GitHub CLI'} is not installed, or not on PATH`
      : err.message;
  });

  child.on('exit', (code) => {
    clearTimeout(timer);
    job.child = null;
    if (job.status === 'cancelled') {
      cleanupPartial(job);
      return;
    }
    if (code !== 0) {
      job.status = 'error';
      job.error = job.error || failureReason(job) || `Clone failed with exit code ${code}`;
      // GitHub answers "not found" for private repos you are not authorised to
      // see, so the honest read of that error is usually "sign in".
      if (!plan.authenticated && /not found|authentication failed|could not read/i.test(job.error)) {
        job.error += ' — if it is private, connect a GitHub account and try again.';
      }
      cleanupPartial(job);
      return;
    }
    job.percent = 100;
    job.phase = 'Done';
    job.status = 'done';
    try {
      job.project = onDone ? onDone(job) : null;
    } catch (err) {
      job.status = 'error';
      job.error = err.message;
    }
  });

  return job;
}

/**
 * What actually went wrong, out of git's chatter. `fatal:` and `remote:` lines
 * carry the reason — a 404, a rejected credential, an unreachable host — while
 * "Cloning into ..." is just noise that happens to be printed last.
 */
function failureReason(job) {
  const blamed = job.log.filter((l) => /^(fatal|error|remote):/i.test(l));
  const lines = (blamed.length ? blamed : job.log.slice(-2))
    .map((l) => l.replace(/^(fatal|error|remote):\s*/i, '').trim())
    .filter(Boolean);
  return [...new Set(lines)].join(' — ') || null;
}

/**
 * A half-written clone is not a project; take the folder back out.
 *
 * The retries matter on Windows: git's helper processes (git-remote-https,
 * index-pack) outlive the parent by a moment and keep handles open inside the
 * folder, so the first unlink loses a race it wins a few milliseconds later.
 */
function cleanupPartial(job) {
  try {
    if (!fs.existsSync(job.dir)) return;
    fs.rmSync(job.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  } catch (err) {
    log(job, `Could not remove the partial clone at ${job.dir}: ${err.message}`);
  }
}

function getJob(id) {
  return jobs.get(id) || null;
}

/**
 * Stopping a clone means stopping git *and* the transport helpers it spawned —
 * killing only the parent on Windows leaves them running, still writing into
 * the folder we are about to delete.
 */
function killTree(child) {
  if (process.platform !== 'win32') {
    try { child.kill(); } catch (_) {}
    return;
  }
  const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  killer.on('error', () => { try { child.kill(); } catch (_) {} });
}

function cancel(id, reason) {
  const job = jobs.get(id);
  if (!job || job.status !== 'running') return false;
  job.status = 'cancelled';
  job.error = reason || 'Cancelled';
  if (job.child) killTree(job.child);
  else cleanupPartial(job);
  return true;
}

/** Finished jobs are only interesting until the UI has read them. */
function sweep() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, job] of jobs) {
    if (job.status !== 'running' && job.startedAt < cutoff) jobs.delete(id);
  }
}
setInterval(sweep, 60 * 1000).unref();

module.exports = { start, getJob, cancel, view, parseRepo, safeFolderName };
