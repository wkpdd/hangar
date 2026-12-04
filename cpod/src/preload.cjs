'use strict';

/**
 * Injected into every pod with --require. Its only job: make sure a pod never
 * outlives the supervisor that started it. Shared hosts count processes, and an
 * orphaned pod would hold its port and memory forever.
 *
 * Two independent signals, because either one can be missed:
 *   1. the IPC channel closes when the parent dies (any OS);
 *   2. a 3s watchdog notices the parent pid changed or is gone.
 */

const parent = process.ppid;

if (process.channel) {
  // The channel must not keep an otherwise finished pod alive.
  try { process.channel.unref(); } catch (_) {}
  process.on('disconnect', () => process.exit(0));
}

const timer = setInterval(() => {
  if (process.ppid !== parent) process.exit(0);
  try {
    process.kill(parent, 0);
  } catch (err) {
    if (err.code === 'ESRCH') process.exit(0);
  }
}, 3000);
timer.unref();
