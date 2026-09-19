'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

require('./helpers').bootstrap('upstream');

const upstream = require('../src/upstream');
const nodes = require('../src/nodes');
const db = require('../src/db');

const URIS = [
  `ss://${Buffer.from('aes-256-gcm:wholesale').toString('base64url')}@hk1.up.net:8388#🇭🇰 香港 01`,
  'trojan://wholesale@jp1.up.net:443?sni=jp1.up.net#🇯🇵 日本 02',
  'vless://uu-1@sg1.up.net:443?security=tls&sni=sg1.up.net&type=ws&path=%2Fx#🇸🇬 新加坡 03',
];

/** Stands in for a wholesale panel, including its per-UA body switching. */
let served = { body: Buffer.from(URIS.join('\n')).toString('base64'), status: 200, userinfo: null };
let hits = 0;
let server;
let origin;

test.before(async () => {
  server = http.createServer((req, res) => {
    hits += 1;
    if (served.status !== 200) {
      res.writeHead(served.status);
      res.end('nope');
      return;
    }
    const headers = { 'content-type': 'text/plain' };
    if (served.userinfo) headers['subscription-userinfo'] = served.userinfo;
    res.writeHead(200, headers);
    res.end(typeof served.body === 'function' ? served.body(req) : served.body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => server.close());

test('syncs a base64 wholesale link into the node pool', async () => {
  const source = upstream.addSource({ name: 'Wholesale', url: `${origin}/sub`, group: 'standard', rate: 1.5 });
  const out = await upstream.syncSource(source.id, { force: true });

  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.format, 'uri-list');
  assert.strictEqual(out.added, 3);

  const imported = nodes.list({ sourceId: source.id });
  assert.strictEqual(imported.length, 3);
  assert.ok(imported.every((n) => n.origin === 'upstream'));
  assert.ok(imported.every((n) => n.group_name === 'standard'));
  assert.ok(imported.every((n) => n.rate === 1.5), 'the source rate must reach its nodes');
  assert.deepStrictEqual(imported.map((n) => n.region).sort(), ['HK', 'JP', 'SG']);
});

test('caches, so a busy panel does not hammer its own supplier', async () => {
  const source = upstream.addSource({ name: 'Cached', url: `${origin}/sub`, group: 'standard' });
  const before = hits;
  await upstream.syncSource(source.id, { force: true });
  assert.strictEqual(hits, before + 1);
  const second = await upstream.syncSource(source.id);
  assert.strictEqual(hits, before + 1, 'a cached body must not refetch');
  assert.strictEqual(second.cached, true);
});

test('reads the reseller quota the upstream reports', async () => {
  served = { ...served, userinfo: 'upload=10; download=90; total=1000; expire=1893456000' };
  const source = upstream.addSource({ name: 'Quota', url: `${origin}/quota`, group: 'standard' });
  const out = await upstream.syncSource(source.id, { force: true });
  assert.deepStrictEqual(out.upstreamQuota, { upload: 10, download: 90, total: 1000, expire: 1893456000 });
  served = { ...served, userinfo: null };
});

test('takes clash yaml from an upstream that answers a clash UA', async () => {
  const { renderClash } = require('../src/proxy/clash');
  const { parseSubscription } = require('../src/proxy/list');
  const clashBody = renderClash(parseSubscription(URIS.join('\n')).nodes);
  served = { ...served, body: (req) => (/clash/i.test(req.headers['user-agent'] || '') ? clashBody : served.base64) , base64: Buffer.from(URIS.join('\n')).toString('base64') };

  const source = upstream.addSource({ name: 'Clash upstream', url: `${origin}/clash`, group: 'standard', ua: 'clash-verge/1.5' });
  const out = await upstream.syncSource(source.id, { force: true });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.format, 'clash');
  assert.strictEqual(out.total, 3);
});

test('a broken upstream is recorded, not thrown, and keeps the old nodes', async () => {
  const source = upstream.addSource({ name: 'Flaky', url: `${origin}/flaky`, group: 'standard' });
  await upstream.syncSource(source.id, { force: true });
  const good = nodes.list({ sourceId: source.id }).length;
  assert.strictEqual(good, 3);

  served = { ...served, status: 502 };
  const out = await upstream.syncSource(source.id, { force: true });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /HTTP 502/);

  assert.strictEqual(nodes.list({ sourceId: source.id, enabled: true }).length, good,
    'a failed fetch must not take working nodes away from customers');
  assert.match(db.get('SELECT last_error FROM sources WHERE id = ?', source.id).last_error, /502/);
  served = { ...served, status: 200 };
});

test('an upstream that returns nothing usable is a failure, not an empty service', async () => {
  const source = upstream.addSource({ name: 'Empty', url: `${origin}/empty`, group: 'standard' });
  await upstream.syncSource(source.id, { force: true });
  const had = nodes.list({ sourceId: source.id, enabled: true }).length;

  served = { ...served, body: 'your account has been suspended' };
  const out = await upstream.syncSource(source.id, { force: true });
  assert.strictEqual(out.ok, false);
  assert.match(out.error, /no usable nodes/);
  assert.strictEqual(nodes.list({ sourceId: source.id, enabled: true }).length, had);
  served = { ...served, body: Buffer.from(URIS.join('\n')).toString('base64') };
});

test('deleting a source takes its nodes with it', async () => {
  const source = upstream.addSource({ name: 'Doomed', url: `${origin}/doomed`, group: 'standard' });
  await upstream.syncSource(source.id, { force: true });
  assert.strictEqual(nodes.list({ sourceId: source.id }).length, 3);
  upstream.removeSource(source.id);
  assert.strictEqual(nodes.list({ sourceId: source.id }).length, 0);
  assert.strictEqual(upstream.sourceById(source.id), null);
});
