'use strict';

const fs = require('fs');
const path = require('path');

const bundle = require('./bundle');
const layers = require('./layers');
const manifestLib = require('./manifest');
const router = require('./router');
const { Pod, podPaths } = require('./pod');
const {
  httpError, isInside, readJson, releaseId, safeRemove, writeFileAtomic, writeJson,
} = require('./util');

/**
 * Owns every pod on this account: boot, routing table, idle reaper, memory
 * budget, deploys, rollbacks. Only the leader copy of app.js has one.
 */
class PodManager {
  constructor(cfg, log = console) {
    this.cfg = cfg;
    this.logger = log;
    this.pods = new Map();
    this.table = router.compile([]);
    this.chain = Promise.resolve();
    this.reaper = null;
    fs.mkdirSync(cfg.podsDir, { recursive: true });
    fs.mkdirSync(cfg.layersDir, { recursive: true });
  }

  /* ---------------------------------------------------------- boot */

  boot() {
    let names = [];
    try {
      names = fs.readdirSync(this.cfg.podsDir);
    } catch (_) {}
    for (const name of names) {
      if (!manifestLib.NAME_RX.test(name)) continue;
      if (!fs.existsSync(path.join(this.cfg.podsDir, name, 'current'))) continue;
      try {
        this.pods.set(name, new Pod(this, name));
      } catch (err) {
        this.logger.warn(`[cpod] could not load pod ${name}: ${err.message}`);
      }
    }
    this.rebuildRoutes();

    for (const pod of this.pods.values()) {
      if (pod.manifest && pod.desired === 'running' && pod.alwaysOn) {
        pod.start().catch((err) => {
          this.logger.warn(`[cpod] ${pod.name} failed to start at boot: ${err.message}`);
          pod.crashes++;
          pod.scheduleRestart();
        });
      }
    }

    this.reaper = setInterval(() => this.reap(), this.cfg.idleCheckMs);
    this.reaper.unref();
    this.logger.log(`[cpod] ${this.pods.size} pod(s) loaded`);
  }

  async shutdown() {
    if (this.reaper) clearInterval(this.reaper);
    await Promise.all([...this.pods.values()].map((p) => p.halt(p.state === 'stopped' ? 'stopped' : 'sleeping', 'shutdown').catch(() => {})));
  }

  rebuildRoutes() {
    this.table = router.compile([...this.pods.values()].filter((p) => p.manifest));
  }

  route(host, url) {
    return router.match(this.table, host, url);
  }

  get(name) {
    const pod = this.pods.get(name);
    if (!pod) throw httpError(404, `No pod named "${name}"`);
    return pod;
  }

  list() {
    return [...this.pods.values()].sort((a, b) => a.name.localeCompare(b.name)).map((p) => p.toJSON());
  }

  /* ---------------------------------------------------------- scale to zero */

  reap() {
    const now = Date.now();
    for (const pod of this.pods.values()) {
      if (pod.state !== 'running' || pod.alwaysOn || pod.active > 0) continue;
      if (now - pod.lastActive > pod.idleTimeout * 1000) {
        pod.sleep('idle').catch(() => {});
      }
    }
  }

  usedMemory(except) {
    let sum = 0;
    for (const pod of this.pods.values()) {
      if (pod !== except && pod.proc) sum += pod.memory;
    }
    return sum;
  }

  /** Before `pod` starts: put least-recently-used idle pods to sleep until it fits. */
  async makeRoom(pod) {
    const budget = this.cfg.memoryBudgetMb;
    while (this.usedMemory(pod) + pod.memory > budget) {
      const victim = [...this.pods.values()]
        .filter((p) => p !== pod && p.state === 'running' && !p.alwaysOn && p.active === 0)
        .sort((a, b) => a.lastActive - b.lastActive)[0];
      if (!victim) {
        this.logger.warn(`[cpod] memory budget ${budget} MB exceeded starting ${pod.name} — nothing idle to put to sleep`);
        pod.note(`warning: memory budget ${budget} MB exceeded, starting anyway`);
        return;
      }
      victim.note(`sleeping to free memory for ${pod.name}`);
      await victim.sleep('memory budget');
    }
  }

  /* ---------------------------------------------------------- deploys */

  /** Deploys, rollbacks and removals run one at a time. */
  serial(fn) {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => {});
    return run;
  }

  /** Decode + validate before anything is written; throws 4xx for the client. */
  inspect(buffer) {
    const maxBytes = this.cfg.maxBundleMb * 1024 * 1024;
    const { manifest: raw, files } = bundle.unpack(buffer, maxBytes);
    const manifest = manifestLib.validate(raw);
    if (!files.some((f) => f.path === manifest.entry)) {
      throw httpError(400, `pod.json: entry "${manifest.entry}" is not in the bundle`);
    }
    this.assertRoutesFree(manifest);
    return { manifest, files };
  }

  assertRoutesFree(manifest) {
    const mine = new Set(manifestLib.routeKeys(manifest));
    for (const other of this.pods.values()) {
      if (other.name === manifest.name || !other.manifest) continue;
      for (const key of manifestLib.routeKeys(other.manifest)) {
        if (mine.has(key)) {
          const [host, p] = key.split('|');
          const what = p === '*' ? 'the default route' : `${host === '*' ? '' : host}${p}`;
          throw httpError(409, `Route ${what} is already used by pod "${other.name}"`);
        }
      }
    }
  }

  deploy(plan, progress = () => {}) {
    return this.serial(() => this.doDeploy(plan, progress));
  }

  async doDeploy({ manifest, files }, progress) {
    const name = manifest.name;
    this.assertRoutesFree(manifest);
    const paths = podPaths(this.cfg, name);
    const id = releaseId();
    const dir = path.join(paths.releases, id);

    progress(`Release ${name}@${id}: writing ${files.length} file(s)`);
    fs.mkdirSync(dir, { recursive: true });
    try {
      for (const file of files) {
        const abs = path.join(dir, file.path);
        if (!isInside(dir, abs)) throw httpError(400, `Unsafe path ${file.path}`);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, file.data, { mode: file.mode | 0o600 });
      }
      manifestLib.validate(manifest, dir);
      const layer = await layers.ensure(this.cfg, dir, progress);
      writeJson(path.join(dir, '.cpod-release.json'), { id, layer, createdAt: new Date().toISOString() });
    } catch (err) {
      safeRemove(dir);
      throw err;
    }

    let pod = this.pods.get(name);
    const previous = pod ? pod.release : null;
    writeFileAtomic(paths.current, id + '\n');

    if (pod) {
      progress(`Stopping ${name}@${previous}`);
      await pod.halt('sleeping', 'new release');
    } else {
      pod = new Pod(this, name);
      this.pods.set(name, pod);
    }
    pod.reload();
    pod.setDesired('running');
    pod.crashes = 0;
    this.rebuildRoutes();

    progress(`Starting ${name}@${id}`);
    try {
      await pod.start();
    } catch (err) {
      progress(`! ${err.message}`);
      if (err.logTail) err.logTail.split('\n').forEach((l) => progress(`  | ${l}`));
      if (previous && fs.existsSync(path.join(paths.releases, previous))) {
        progress(`Restoring previous release ${previous}`);
        writeFileAtomic(paths.current, previous + '\n');
        safeRemove(dir);
        pod.reload();
        this.rebuildRoutes();
        try {
          await pod.start();
          progress(`Previous release ${previous} is running again`);
        } catch (err2) {
          progress(`! Previous release failed too: ${err2.message}`);
        }
      } else {
        pod.setDesired('stopped');
        pod.state = 'crashed';
      }
      this.cleanup(name, progress);
      throw httpError(502, `Deploy failed: ${err.message}`, { restored: !!previous, logTail: err.logTail });
    }

    progress(`Running (pid ${pod.proc ? pod.proc.pid : '?'})`);
    this.cleanup(name, progress);
    return { ok: true, pod: pod.toJSON(), release: id, previous, layer: pod.layer };
  }

  /** Keep the newest N releases plus current; drop layers nobody uses. */
  cleanup(name, progress = () => {}) {
    const pod = this.pods.get(name);
    if (pod) {
      const keep = new Set(pod.releases().slice(-this.cfg.keepReleases));
      if (pod.release) keep.add(pod.release);
      for (const id of pod.releases()) {
        if (!keep.has(id)) {
          safeRemove(pod.releaseDir(id));
          progress(`Pruned release ${id}`);
        }
      }
    }
    layers.gc(this.cfg, this.referencedLayers(), progress);
  }

  referencedLayers() {
    const used = new Set();
    for (const pod of this.pods.values()) {
      for (const id of pod.releases()) {
        const meta = readJson(path.join(pod.releaseDir(id), '.cpod-release.json'), {});
        if (meta.layer) used.add(meta.layer);
      }
    }
    return used;
  }

  rollback(name) {
    return this.serial(async () => {
      const pod = this.get(name);
      const all = pod.releases();
      const idx = all.indexOf(pod.release);
      const target = idx > 0 ? all[idx - 1] : null;
      if (!target) throw httpError(409, `Pod "${name}" has no earlier release to roll back to`);
      const failed = pod.release;
      pod.note(`rolling back ${failed} → ${target}`);
      await pod.halt('sleeping', 'rollback');
      writeFileAtomic(pod.paths.current, target + '\n');
      safeRemove(pod.releaseDir(failed));
      pod.reload();
      pod.crashes = 0;
      this.rebuildRoutes();
      if (pod.desired === 'running') await pod.start();
      this.cleanup(name);
      return { ok: true, pod: pod.toJSON(), release: target, removed: failed };
    });
  }

  remove(name) {
    return this.serial(async () => {
      const pod = this.get(name);
      await pod.halt('stopped', 'removed');
      this.pods.delete(name);
      this.rebuildRoutes();
      safeRemove(pod.paths.dir);
      layers.gc(this.cfg, this.referencedLayers());
      return { ok: true, removed: name };
    });
  }

  /* ---------------------------------------------------------- actions */

  async action(name, verb) {
    const pod = this.get(name);
    switch (verb) {
      case 'start':
        pod.setDesired('running');
        pod.crashes = 0;
        pod.clearRestart();
        await pod.start();
        break;
      case 'stop':
        await pod.stop();
        break;
      case 'sleep':
        if (pod.desired === 'stopped') throw httpError(409, `Pod "${name}" is stopped, not running`);
        await pod.sleep('by admin');
        break;
      case 'restart':
        await pod.restart();
        break;
      case 'rollback':
        return this.rollback(name);
      default:
        throw httpError(404, `Unknown action "${verb}"`);
    }
    return { ok: true, pod: pod.toJSON() };
  }

  /* ---------------------------------------------------------- secrets */

  envKeys(name) {
    return Object.keys(this.get(name).secrets()).sort();
  }

  async patchEnv(name, body) {
    const pod = this.get(name);
    const set = body && typeof body.set === 'object' && body.set ? body.set : {};
    const unset = Array.isArray(body && body.unset) ? body.unset : [];
    for (const key of [...Object.keys(set), ...unset]) {
      if (!manifestLib.ENV_KEY_RX.test(String(key))) throw httpError(400, `"${key}" is not a valid variable name`);
      if (/^CPOD_/i.test(key)) throw httpError(400, 'CPOD_* variables are reserved for cpod itself');
    }
    const env = pod.secrets();
    for (const [k, v] of Object.entries(set)) env[k] = String(v);
    for (const k of unset) delete env[k];
    writeJson(pod.paths.env, env, 0o600);
    pod.note(`secrets changed: ${[...Object.keys(set).map((k) => '+' + k), ...unset.map((k) => '-' + k)].join(' ')}`);
    const wasRunning = !!pod.proc;
    if (wasRunning) await pod.restart();
    return { ok: true, keys: Object.keys(env).sort(), restarted: wasRunning };
  }
}

module.exports = { PodManager };
