'use strict';

/**
 * End to end: real supervisors, real pods, a temp CPOD_HOME. Needs network
 * access once, for `npm install ms` in the visits example.
 */

const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { test } = require('node:test');

const bundle = require('../src/bundle');
const client = require('../src/client');
const sandbox = require('../src/sandbox');
const { safeRemove } = require('../src/util');

const ROOT = path.join(__dirname, '..');
const TOKEN = 'e2e-' + Math.random().toString(36).slice(2);
const EXAMPLES = path.join(ROOT, 'examples');

const children = [];

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(what, fn, timeoutMs = 10000, every = 150) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await sleep(every);
  }
  throw new Error(`Timed out waiting for ${what}${last ? ': ' + last.message : ''}`);
}

function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body, json });
      });
    });
    req.on('error', reject);
    req.setTimeout(20000, () => req.destroy(new Error('request timed out')));
    req.end();
  });
}

async function startSupervisor(home, extraEnv = {}) {
  const port = await freePort();
  const env = { ...process.env, CPOD_HOME: home, PORT: String(port), CPOD_TOKEN: TOKEN, CPOD_IDLE_CHECK_MS: '200', ...extraEnv };
  const child = spawn(process.execPath, [path.join(ROOT, 'app.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [];
  child.stdout.on('data', (d) => output.push(String(d)));
  child.stderr.on('data', (d) => output.push(String(d)));
  children.push(child);
  const sup = { child, port, url: `http://127.0.0.1:${port}`, output };
  await waitFor('supervisor to listen', async () => (await get(port, '/_cpod/')).status === 200, 15000);
  return sup;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function deploy(url, dir, override) {
  const lines = [];
  const { buffer } = bundle.pack(dir, override);
  const result = await client.deploy(url, TOKEN, buffer, (l) => lines.push(l));
  return { result, lines };
}

const api = (url, method, p, body) => client.request(url, TOKEN, method, p, body);

test('cpod end to end', { timeout: 240000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpod-e2e-'));
  let leader;
  let follower;

  t.after(async () => {
    for (const c of children) { try { c.kill('SIGKILL'); } catch (_) {} }
    await sleep(1500);
    try { safeRemove(home); } catch (_) {}
  });

  leader = await startSupervisor(home);

  await t.test('deploys a socket pod and strips its prefix', async () => {
    const { result, lines } = await deploy(leader.url, path.join(EXAMPLES, 'hello'));
    assert.equal(result.ok, true, lines.join('\n'));
    assert.equal(result.pod.listen, 'socket');

    const a = await get(leader.port, '/hello/x?y=1');
    assert.equal(a.status, 200, a.body);
    assert.equal(a.json.url, '/x?y=1');
    assert.equal(a.json.basePath, '/hello');
    assert.equal(a.json.prefix, '/hello');

    const b = await get(leader.port, '/hello?y');
    assert.equal(b.json.url, '/?y');
  });

  await t.test('404 for a route nobody owns', async () => {
    assert.equal((await get(leader.port, '/nothing-here')).status, 404);
    assert.equal((await get(leader.port, '/hellooo')).status, 404, 'prefixes match on segment boundaries');
  });

  let firstVisitsRelease;
  let layer;
  await t.test('installs dependencies into a shared layer', async () => {
    const { result, lines } = await deploy(leader.url, path.join(EXAMPLES, 'visits'));
    assert.equal(result.ok, true, lines.join('\n') + JSON.stringify(result));
    assert.ok(result.layer, 'a layer id');
    assert.ok(lines.some((l) => /installing layer/.test(l)), lines.join('\n'));
    assert.ok(fs.existsSync(path.join(home, 'layers', result.layer, '.ready')));
    firstVisitsRelease = result.release;
    layer = result.layer;
  });

  await t.test('the pod is sandboxed to its own folders', { skip: !sandbox.supported() && 'no permission model' }, async () => {
    const res = await get(leader.port, '/visits');
    assert.equal(res.status, 200, res.body);
    assert.equal(res.json.sandbox, 'ERR_ACCESS_DENIED');
    assert.match(res.json.uptime, /\d+s|\d+ms/);
  });

  await t.test('host routes win for their host', async () => {
    const res = await get(leader.port, '/', { host: 'visits.localhost' });
    assert.equal(res.status, 200, res.body);
    assert.ok(res.json.count >= 1);
    assert.equal(res.json.url, '/');
  });

  await t.test('secrets reach the pod and restart it', async () => {
    const before = (await get(leader.port, '/visits')).json.pid;
    const patched = await api(leader.url, 'PATCH', '/api/pods/visits/env', { set: { GREETING: 'hi there' } });
    assert.deepEqual(patched.keys, ['GREETING']);
    assert.equal(patched.restarted, true);
    const res = await get(leader.port, '/visits');
    assert.equal(res.json.greeting, 'hi there');
    assert.notEqual(res.json.pid, before);
    const keys = await api(leader.url, 'GET', '/api/pods/visits/env');
    assert.deepEqual(keys.keys, ['GREETING'], 'only keys are ever returned');
  });

  await t.test('a crash is restarted with a new pid', async () => {
    const before = (await get(leader.port, '/visits')).json.pid;
    await get(leader.port, '/visits/crash');
    const after = await waitFor('restart after crash', async () => {
      const res = await get(leader.port, '/visits');
      return res.status === 200 && res.json.pid !== before ? res.json.pid : null;
    }, 15000, 300);
    assert.ok(after);
    const { pod } = await api(leader.url, 'GET', '/api/pods/visits');
    assert.ok(pod.crashes >= 1);
  });

  await t.test('redeploy reuses the layer and keeps data', async () => {
    const countBefore = (await get(leader.port, '/visits')).json.count;
    const { result, lines } = await deploy(leader.url, path.join(EXAMPLES, 'visits'));
    assert.equal(result.ok, true, lines.join('\n'));
    assert.ok(lines.some((l) => /cache hit/.test(l)), lines.join('\n'));
    assert.equal(result.layer, layer);
    const res = await get(leader.port, '/visits');
    assert.equal(res.json.count, countBefore + 1, 'DATA_DIR survives deploys');
    assert.equal(res.json.greeting, 'hi there', 'secrets survive deploys');
    const layers = fs.readdirSync(path.join(home, 'layers')).filter((n) => !n.startsWith('.'));
    assert.deepEqual(layers, [layer], 'exactly one layer on disk');
  });

  await t.test('rollback returns to the previous release', async () => {
    const before = await api(leader.url, 'GET', '/api/pods/visits');
    assert.equal(before.releases.length, 2);
    const newer = before.pod.release;
    const res = await api(leader.url, 'POST', '/api/pods/visits/rollback');
    assert.equal(res.release, firstVisitsRelease);
    assert.equal((await get(leader.port, '/visits')).status, 200);
    const after = await api(leader.url, 'GET', '/api/pods/visits');
    assert.deepEqual(after.releases, [firstVisitsRelease]);
    assert.ok(!fs.existsSync(path.join(home, 'pods', 'visits', 'releases', newer)));
  });

  await t.test('a failed release restores the previous one', async () => {
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'cpod-broken-'));
    try {
      fs.writeFileSync(path.join(broken, 'pod.json'), JSON.stringify({ name: 'hello', entry: 'server.js', listen: 'socket', routes: { paths: ['/hello'] }, startTimeout: 5 }));
      fs.writeFileSync(path.join(broken, 'server.js'), 'console.error("boom: missing config"); process.exit(3);');
      const { result, lines } = await deploy(leader.url, broken);
      assert.equal(result.ok, false);
      assert.equal(result.restored, true, lines.join('\n'));
      assert.match(result.logTail || '', /boom: missing config/);
      const res = await get(leader.port, '/hello/again');
      assert.equal(res.status, 200, 'the old release still answers');
      assert.equal(res.json.url, '/again');
    } finally {
      safeRemove(broken);
    }
  });

  await t.test('routes cannot be claimed twice', async () => {
    const dup = fs.mkdtempSync(path.join(os.tmpdir(), 'cpod-dup-'));
    try {
      fs.writeFileSync(path.join(dup, 'pod.json'), JSON.stringify({ name: 'imposter', routes: { paths: ['/hello'] } }));
      fs.writeFileSync(path.join(dup, 'server.js'), '');
      await assert.rejects(deploy(leader.url, dup), (err) => err.status === 409);
    } finally {
      safeRemove(dup);
    }
  });

  await t.test('idle pods sleep and wake on the next request', async () => {
    const { result } = await deploy(leader.url, path.join(EXAMPLES, 'hello'), { idleTimeout: 1 });
    assert.equal(result.ok, true);
    const first = (await get(leader.port, '/hello')).json.pid;
    await waitFor('hello to fall asleep', async () => {
      const { pod } = await api(leader.url, 'GET', '/api/pods/hello');
      return pod.state === 'sleeping';
    }, 8000, 200);
    assert.equal(alive(first), false, 'a sleeping pod has no process');
    const second = (await get(leader.port, '/hello')).json.pid;
    assert.notEqual(second, first);
  });

  await t.test('the admin API rejects a wrong token', async () => {
    await assert.rejects(client.request(leader.url, 'nope', 'GET', '/api/status'), (err) => err.status === 401);
    const res = await get(leader.port, '/_cpod/');
    assert.equal(res.status, 200, 'the dashboard page itself needs no token');
    assert.equal(res.headers['x-frame-options'], 'DENY');
  });

  await t.test('a second copy follows and forwards to the leader', async () => {
    follower = await startSupervisor(home);
    const res = await get(follower.port, '/hello/via-follower');
    assert.equal(res.status, 200, res.body);
    assert.equal(res.json.url, '/via-follower');
    const status = await api(follower.url, 'GET', '/api/status');
    assert.equal(status.role, 'leader');
    assert.equal(status.pid, leader.child.pid, 'answered by the leader');
  });

  await t.test('when the leader dies its pods exit and the follower takes over', async () => {
    const podPid = (await get(leader.port, '/hello')).json.pid;
    assert.ok(alive(podPid));
    leader.child.kill('SIGKILL');
    await waitFor('the orphaned pod to exit', async () => !alive(podPid), 10000, 200);
    const res = await waitFor('the follower to serve', async () => {
      const r = await get(follower.port, '/hello/after-failover');
      return r.status === 200 ? r : null;
    }, 20000, 400);
    assert.equal(res.json.url, '/after-failover');
    const status = await api(follower.url, 'GET', '/api/status');
    assert.equal(status.pid, follower.child.pid, 'the follower is the leader now');
  });
});
