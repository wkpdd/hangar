'use strict';

/**
 * Passwords live in the OS credential store, never in projects.json.
 *
 * macOS  — the Keychain, via the `security` CLI.
 * Windows — DPAPI, via PowerShell's SecureString conversions. The ciphertext is
 *   bound to the logged-in Windows account, so another user on the same machine
 *   cannot read it, and it is written under ~/.hangar/secrets/.
 * Linux  — the desktop keyring (KWallet or GNOME Keyring) through the Secret
 *   Service API, via `secret-tool` (package libsecret-tools).
 *
 * Note: on macOS `security` takes the password as an argv value, so it is
 * briefly visible to `ps` on this machine. That is the same exposure as the
 * `security` CLI itself and acceptable for a local single-user tool. The
 * Windows and Linux paths pass secrets on stdin instead.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const paths = require('./paths');
const shell = require('./shell');

const SERVICE_PREFIX = 'hangar.ftp.';

function service(projectId) {
  return SERVICE_PREFIX + projectId;
}

/* ------------------------------------------------------------ macOS Keychain */

function keychainSet(serviceName, account, password) {
  const res = spawnSync('security', [
    'add-generic-password',
    '-a', account,
    '-s', serviceName,
    '-w', password,
    '-U', // update if it already exists
  ], { encoding: 'utf8' });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || 'Keychain write failed').trim() };
  }
  return { ok: true };
}

function keychainRead(serviceName, account) {
  const res = spawnSync('security', [
    'find-generic-password',
    '-a', account,
    '-s', serviceName,
    '-w',
  ], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  return (res.stdout || '').replace(/\n$/, '');
}

function keychainDelete(serviceName, account) {
  spawnSync('security', ['delete-generic-password', '-a', account, '-s', serviceName], { encoding: 'utf8' });
}

/* ------------------------------------------------------------ Linux Secret Service */

const isLinux = process.platform === 'linux';

function secretToolArgs(serviceName, account) {
  return ['application', 'hangar', 'service', serviceName, 'account', account];
}

function secretToolSet(serviceName, account, password) {
  const res = spawnSync('secret-tool', [
    'store', '--label', `Hangar: ${serviceName} (${account})`,
    ...secretToolArgs(serviceName, account),
  ], { input: password, encoding: 'utf8' });
  if (res.error && res.error.code === 'ENOENT') {
    return { ok: false, error: 'secret-tool is missing: install the libsecret-tools package' };
  }
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || 'Could not save to the keyring').trim() };
  }
  return { ok: true };
}

function secretToolRead(serviceName, account) {
  const res = spawnSync('secret-tool', ['lookup', ...secretToolArgs(serviceName, account)], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  return res.stdout || '';
}

function secretToolDelete(serviceName, account) {
  spawnSync('secret-tool', ['clear', ...secretToolArgs(serviceName, account)], { encoding: 'utf8' });
}

/* ------------------------------------------------------------ Windows DPAPI */

const VAULT_DIR = path.join(paths.HOME_DIR, 'secrets');

/** One file per (service, account), with the pair encoded so it is a safe name. */
function vaultFile(serviceName, account) {
  const key = Buffer.from(`${serviceName}\u0000${account}`, 'utf8').toString('base64url');
  return path.join(VAULT_DIR, `${key}.dpapi`);
}

function dpapiSet(serviceName, account, password) {
  const res = shell.powershell(
    'ConvertTo-SecureString -String ([Console]::In.ReadToEnd()) -AsPlainText -Force | ConvertFrom-SecureString',
    password
  );
  const blob = res.stdout.trim();
  if (res.status !== 0 || !blob) {
    return { ok: false, error: (res.stderr || 'Could not encrypt the password').trim() };
  }
  try {
    fs.mkdirSync(VAULT_DIR, { recursive: true });
    fs.writeFileSync(vaultFile(serviceName, account), blob, { mode: 0o600 });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return { ok: true };
}

function dpapiRead(serviceName, account) {
  let blob;
  try {
    blob = fs.readFileSync(vaultFile(serviceName, account), 'utf8').trim();
  } catch (_) {
    return null;
  }
  if (!blob) return null;
  const res = shell.powershell(
    '$sec = [Console]::In.ReadToEnd().Trim() | ConvertTo-SecureString;' +
    '$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec);' +
    'try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)) }' +
    'finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }',
    blob
  );
  if (res.status !== 0) return null;
  return res.stdout;
}

function dpapiDelete(serviceName, account) {
  try { fs.rmSync(vaultFile(serviceName, account), { force: true }); } catch (_) {}
}

/* ------------------------------------------------------------ generic store */

/**
 * Any (service, account) pair, kept wherever this OS keeps secrets. FTP
 * passwords and the linked GitHub token are both just entries in here.
 */
function setSecret(serviceName, account, value) {
  if (!account) return { ok: false, error: 'An account name is required' };
  if (shell.isWindows) return dpapiSet(serviceName, account, value);
  if (isLinux) return secretToolSet(serviceName, account, value);
  return keychainSet(serviceName, account, value);
}

function getSecret(serviceName, account) {
  const read = shell.isWindows ? dpapiRead : isLinux ? secretToolRead : keychainRead;
  return read(serviceName, account);
}

function deleteSecret(serviceName, account) {
  if (shell.isWindows) dpapiDelete(serviceName, account);
  else if (isLinux) secretToolDelete(serviceName, account);
  else keychainDelete(serviceName, account);
  return { ok: true };
}

/* ------------------------------------------------------------ FTP passwords */

function setPassword(projectId, account, password) {
  if (!account) return { ok: false, error: 'A username is required' };
  return setSecret(service(projectId), account, password);
}

function getPassword(projectId, account) {
  const current = getSecret(service(projectId), account);
  if (current !== null) return current;
  // Passwords saved while the app was still called DevDeck.
  return getSecret('devdeck.ftp.' + projectId, account);
}

function hasPassword(projectId, account) {
  if (!account) return false;
  return getPassword(projectId, account) !== null;
}

function deletePassword(projectId, account) {
  return deleteSecret(service(projectId), account);
}

module.exports = {
  setSecret, getSecret, deleteSecret,
  setPassword, getPassword, hasPassword, deletePassword,
};
