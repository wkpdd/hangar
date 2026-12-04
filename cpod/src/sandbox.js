'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Node's permission model, in whichever flavour this Node has:
 *   stable        --permission                (Node >= 22.13 / 23.5)
 *   experimental  --experimental-permission   (Node 20–22.12; dirs need "/*")
 *   none          older or stripped builds — pods run unsandboxed
 */

const flags = process.allowedNodeEnvironmentFlags;

function mode() {
  if (flags.has('--permission')) return 'stable';
  if (flags.has('--experimental-permission')) return 'experimental';
  return 'none';
}

function supported() {
  return mode() !== 'none';
}

function real(p) {
  try {
    return fs.realpathSync(p);
  } catch (_) {
    return path.resolve(p);
  }
}

/**
 * Flags that confine a pod to the folders it owns.
 * @param read   directories (or files) it may read
 * @param write  directories it may write
 * @param perms  manifest.permissions
 */
function nodeFlags({ read, write }, perms) {
  const m = perms && perms.sandbox === false ? 'none' : mode();
  if (m === 'none') return [];

  const out = [];
  const isFile = (p) => {
    try { return fs.statSync(p).isFile(); } catch (_) { return false; }
  };

  // One flag per path in both modes: a path may contain a comma, and Node 20
  // only honours the first entry of a comma-separated list.
  if (m === 'stable') {
    out.push('--permission');
    for (const p of read) out.push(`--allow-fs-read=${real(p)}`);
    for (const p of write) out.push(`--allow-fs-write=${real(p)}`);
  } else {
    // Experimental mode matches by prefix and needs a trailing "*": "dir/*"
    // for a folder, "file*" for a single file (an exact file path is refused).
    out.push('--experimental-permission');
    const wild = (p) => (isFile(p) ? real(p) + '*' : path.join(real(p), '*'));
    for (const p of read) out.push(`--allow-fs-read=${wild(p)}`);
    for (const p of write) out.push(`--allow-fs-write=${wild(p)}`);
  }

  if (perms && perms.childProcess) out.push('--allow-child-process');
  if (perms && perms.worker) out.push('--allow-worker');
  if (perms && perms.addons && flags.has('--allow-addons')) out.push('--allow-addons');
  // Newer Node gates the network behind the permission model too. A pod has
  // to listen, so keep it open; the network was never part of the sandbox.
  if (flags.has('--allow-net')) out.push('--allow-net');
  return out;
}

module.exports = { mode, supported, nodeFlags };
