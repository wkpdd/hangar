'use strict';

/**
 * One place that knows how to reach a shell, on either OS.
 *
 * On macOS everything runs through a login shell so nvm/asdf-managed tools and
 * Homebrew paths resolve exactly as they do in Terminal.app. Windows has no
 * login-shell concept — PowerShell reads its profile on every start — so the
 * equivalent is simply PowerShell with the right flags.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const isWindows = process.platform === 'win32';

/** Absolute path to the user's shell, or a sane default. */
function defaultShell() {
  if (!isWindows) {
    if (process.env.SHELL && fs.existsSync(process.env.SHELL)) return process.env.SHELL;
    // macOS defaults to zsh; most Linux systems have only bash.
    return ['/bin/zsh', '/bin/bash', '/bin/sh'].find((s) => fs.existsSync(s));
  }

  const root = process.env.SystemRoot || 'C:\\Windows';
  const candidates = [
    // Windows Terminal's default on modern installs.
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return process.env.ComSpec || path.join(root, 'System32', 'cmd.exe');
}

function isPowerShell(file) {
  return /\b(pwsh|powershell)(\.exe)?$/i.test(file || '');
}

/** Args that start an interactive shell for a terminal tab. */
function loginShellArgs(file) {
  if (!isWindows) return ['-l'];
  return isPowerShell(file) ? ['-NoLogo'] : [];
}

/**
 * How to run a command *string* — a project's run task, a deploy step — in a
 * shell. Returns the argv the caller should spawn.
 */
function commandShell(command) {
  const file = defaultShell();
  if (!isWindows) return { file, args: ['-lc', command] };
  // No -NoProfile on purpose: like `zsh -lc`, the profile is what puts
  // nvm/Scoop/npm-global tools such as `claude` on PATH.
  if (isPowerShell(file)) return { file, args: ['-NoLogo', '-Command', command] };
  return { file, args: ['/d', '/s', '/c', command] };
}

/** An interactive shell for a plain terminal tab. */
function interactiveShell() {
  const file = defaultShell();
  return { file, args: loginShellArgs(file) };
}

/**
 * Quotes one argument for the shell `commandShell` picked, so a command built
 * from user settings survives spaces and quotes intact.
 */
function quoteArg(value) {
  const arg = String(value);
  if (!isWindows) return `'${arg.replace(/'/g, "'\\''")}'`;
  if (isPowerShell(defaultShell())) return `'${arg.replace(/'/g, "''")}'`;
  return `"${arg.replace(/"/g, '""')}"`;
}

/**
 * Where a CLI lives, or null when it is not installed.
 *
 * macOS goes through a login shell, because that is the only place `.zshrc`
 * PATH edits (nvm, asdf) exist. Windows keeps PATH in the environment itself,
 * which this process already inherited, so `where` sees Scoop and npm-global
 * shims without paying for a PowerShell start on every lookup — and this runs
 * on every /api/state poll.
 */
function which(name) {
  try {
    if (isWindows) {
      const res = spawnSync('where', [name], { encoding: 'utf8', windowsHide: true });
      const first = (res.stdout || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
      return first && fs.existsSync(first) ? first : null;
    }
    // The user's login shell (zsh on macOS, usually bash on Linux), so profile PATH edits count.
    const res = spawnSync(defaultShell(), ['-lc', `command -v ${name}`], { encoding: 'utf8' });
    const found = (res.stdout || '').trim();
    return found && fs.existsSync(found) ? found : null;
  } catch (_) {
    return null;
  }
}

/**
 * A command string that runs an executable given by absolute path. PowerShell
 * treats a quoted path on its own as a string literal, so it needs the call
 * operator to run it.
 */
function invocation(binPath, argString) {
  const call = isWindows && isPowerShell(defaultShell()) ? '& ' : '';
  return `${call}${quoteArg(binPath)} ${argString}`;
}

/** `<name> <args…>` captured as text, via the same resolution as which(). */
function runCapture(name, argString) {
  const bin = which(name);
  if (!bin) return null;
  try {
    const { file, args } = commandShell(invocation(bin, argString));
    const res = spawnSync(file, args, { encoding: 'utf8', windowsHide: true });
    return (res.stdout || '').trim() || null;
  } catch (_) {
    return null;
  }
}

/**
 * Runs a PowerShell snippet and returns { status, stdout, stderr }. Windows
 * only — it is how the platform exposes the clipboard and DPAPI. `input` is
 * fed on stdin so secrets never appear in a command line.
 */
function powershell(script, input) {
  const root = process.env.SystemRoot || 'C:\\Windows';
  const exe = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const res = spawnSync(
    fs.existsSync(exe) ? exe : 'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', input: input === undefined ? undefined : String(input), windowsHide: true }
  );
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/** Per-user install dirs worth checking before falling back to PATH lookup. */
function homeBinCandidates(name) {
  const home = os.homedir();
  if (!isWindows) {
    return [`/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`, path.join(home, '.local/bin', name)];
  }
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm', `${name}.cmd`),
    path.join(local, 'Programs', name, `${name}.exe`),
    path.join(home, 'scoop', 'shims', `${name}.exe`),
  ];
}

module.exports = {
  isWindows,
  defaultShell,
  isPowerShell,
  interactiveShell,
  commandShell,
  quoteArg,
  which,
  invocation,
  runCapture,
  powershell,
  homeBinCandidates,
};
