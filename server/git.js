'use strict';

const { execFile } = require('child_process');

/**
 * Thin wrapper over the git CLI. Arguments are always passed as an array —
 * never interpolated into a shell string — so branch names and paths with
 * spaces or quotes can't turn into commands.
 */

const MAX_BUFFER = 8 * 1024 * 1024;

function run(cwd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, ...args], {
      maxBuffer: MAX_BUFFER,
      timeout: opts.timeout || 30000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      if (err) {
        const message = (stderr || err.message || '').trim();
        return reject(new Error(message.split('\n').slice(0, 4).join('\n') || 'git failed'));
      }
      resolve(String(stdout));
    });
  });
}

const XY = {
  M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'conflict', '?': 'untracked',
};

/** `git status --porcelain=v1 -b` parsed into something the UI can render. */
function parseStatus(out) {
  const lines = out.split('\n').filter(Boolean);
  const files = [];
  let branch = '';
  let upstream = '';
  let ahead = 0;
  let behind = 0;

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const head = line.slice(3);
      const [names, counts] = head.split(' [');
      const [local, remote] = names.split('...');
      branch = (local || '').trim();
      upstream = (remote || '').trim();
      if (counts) {
        const a = counts.match(/ahead (\d+)/);
        const b = counts.match(/behind (\d+)/);
        ahead = a ? Number(a[1]) : 0;
        behind = b ? Number(b[1]) : 0;
      }
      continue;
    }
    const index = line[0];
    const work = line[1];
    let file = line.slice(3);
    let renamedFrom = null;
    if (file.includes(' -> ')) {
      const [from, to] = file.split(' -> ');
      renamedFrom = from;
      file = to;
    }
    // Porcelain quotes paths containing special characters.
    if (file.startsWith('"') && file.endsWith('"')) {
      try { file = JSON.parse(file); } catch (_) { file = file.slice(1, -1); }
    }
    files.push({
      path: file,
      renamedFrom,
      index,
      work,
      staged: index !== ' ' && index !== '?',
      untracked: index === '?',
      conflict: index === 'U' || work === 'U',
      label: XY[index !== ' ' && index !== '?' ? index : work] || 'modified',
    });
  }
  return { branch, upstream, ahead, behind, files };
}

async function status(cwd) {
  const out = await run(cwd, ['status', '--porcelain=v1', '-b']);
  const parsed = parseStatus(out);
  let remote = '';
  try {
    remote = (await run(cwd, ['remote', 'get-url', 'origin'])).trim();
  } catch (_) {}
  return { ...parsed, remote };
}

async function diff(cwd, file, staged) {
  const args = ['diff', '--no-color'];
  if (staged) args.push('--staged');
  args.push('--', file);
  const out = await run(cwd, args);
  if (out.trim()) return out;
  // Untracked files have no diff; show the file as all-additions instead.
  try {
    const content = await run(cwd, ['show', `:${file}`]).catch(() => null);
    if (content) return content;
  } catch (_) {}
  return '';
}

async function untrackedPreview(cwd, file) {
  const out = await run(cwd, ['show', '--no-color', `HEAD:${file}`]).catch(() => '');
  return out;
}

async function log(cwd, limit = 25) {
  const fmt = '%H%x1f%h%x1f%an%x1f%ar%x1f%s';
  const out = await run(cwd, ['log', `-${limit}`, `--pretty=format:${fmt}`]);
  return out.split('\n').filter(Boolean).map((line) => {
    const [hash, short, author, when, subject] = line.split('\x1f');
    return { hash, short, author, when, subject };
  });
}

async function branches(cwd) {
  const out = await run(cwd, ['branch', '--format=%(refname:short)%09%(HEAD)']);
  return out.split('\n').filter(Boolean).map((line) => {
    const [name, head] = line.split('\t');
    return { name, current: head === '*' };
  });
}

const stage = (cwd, paths) => run(cwd, ['add', '--', ...paths]);
const unstage = (cwd, paths) => run(cwd, ['restore', '--staged', '--', ...paths]);
const stageAll = (cwd) => run(cwd, ['add', '-A']);
const commit = (cwd, message) => run(cwd, ['commit', '-m', message]);
const checkout = (cwd, branch) => run(cwd, ['checkout', branch]);
const pull = (cwd) => run(cwd, ['pull', '--ff-only'], { timeout: 120000 });
const push = (cwd) => run(cwd, ['push'], { timeout: 120000 });
const pushSetUpstream = (cwd, branch) => run(cwd, ['push', '-u', 'origin', branch], { timeout: 120000 });

module.exports = {
  run, status, diff, log, branches, stage, unstage, stageAll,
  commit, checkout, pull, push, pushSetUpstream, untrackedPreview,
};
