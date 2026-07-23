'use strict';

/**
 * Passwords live in the macOS Keychain, never in projects.json.
 *
 * Note: `security` takes the password as an argv value, so it is briefly
 * visible to `ps` on this machine. That is the same exposure as the `security`
 * CLI itself and acceptable for a local single-user tool; the value is never
 * written to disk by Hangar.
 */

const { spawnSync } = require('child_process');

const SERVICE_PREFIX = 'hangar.ftp.';

function service(projectId) {
  return SERVICE_PREFIX + projectId;
}

function setPassword(projectId, account, password) {
  if (!account) return { ok: false, error: 'A username is required' };
  const res = spawnSync('security', [
    'add-generic-password',
    '-a', account,
    '-s', service(projectId),
    '-w', password,
    '-U', // update if it already exists
  ], { encoding: 'utf8' });
  if (res.status !== 0) {
    return { ok: false, error: (res.stderr || 'Keychain write failed').trim() };
  }
  return { ok: true };
}

function readFrom(serviceName, account) {
  const res = spawnSync('security', [
    'find-generic-password',
    '-a', account,
    '-s', serviceName,
    '-w',
  ], { encoding: 'utf8' });
  if (res.status !== 0) return null;
  return (res.stdout || '').replace(/\n$/, '');
}

function getPassword(projectId, account) {
  const current = readFrom(service(projectId), account);
  if (current !== null) return current;
  // Passwords saved while the app was still called DevDeck.
  return readFrom('devdeck.ftp.' + projectId, account);
}

function hasPassword(projectId, account) {
  if (!account) return false;
  return getPassword(projectId, account) !== null;
}

function deletePassword(projectId, account) {
  spawnSync('security', ['delete-generic-password', '-a', account, '-s', service(projectId)], { encoding: 'utf8' });
  return { ok: true };
}

module.exports = { setPassword, getPassword, hasPassword, deletePassword };
