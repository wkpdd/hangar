'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const { bootstrap, GB } = require('./helpers');

bootstrap('api');

const { handle } = require('../server');
const db = require('../src/db');
const accounts = require('../src/accounts');
const billing = require('../src/billing');
const nodes = require('../src/nodes');

const AGENT_TOKEN = process.env.JETWAY_AGENT_TOKEN;

let base;
let server;

/** Minimal cookie-keeping client, so sessions behave like a real browser's. */
function makeClient() {
  let cookie = '';
  return async function call(method, path, body, headers = {}) {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie ? { cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const setCookie = res.headers.getSetCookie?.() || [];
    for (const c of setCookie) cookie = c.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, headers: res.headers, text, json };
  };
}

test.before(async () => {
  server = http.createServer((req, res) => {
    handle(req, res).catch(() => { res.statusCode = 500; res.end(); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  billing.savePlan({ id: 'pro', name: 'Pro', priceCents: 799, period: 'month', quotaBytes: 10 * GB, deviceLimit: 2, nodeGroups: ['default'] });
  nodes.upsert({ id: 'own-hk', name: 'HK 01', type: 'vless', host: 'hk.example.com', port: 443, params: { network: 'ws', path: '/w', tls: true, sni: 'hk.example.com' }, origin: 'own', group_name: 'default', region: 'HK' });
  nodes.upsert({ id: 'resold-jp', name: 'JP resold', type: 'trojan', host: 'jp.up.com', port: 443, params: { password: 'WHOLESALE', tls: true, sni: 'jp.up.com' }, origin: 'upstream', group_name: 'default', region: 'JP', rate: 2 });
});

test.after(() => server.close());

test('health is public', async () => {
  const api = makeClient();
  const res = await api('GET', '/api/health');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.json.ok, true);
});

test('portal endpoints need a session', async () => {
  const api = makeClient();
  assert.strictEqual((await api('GET', '/api/me')).status, 401);
  assert.strictEqual((await api('GET', '/api/admin/summary')).status, 401);
});

test('registering never grants admin', async () => {
  const api = makeClient();
  const res = await api('POST', '/api/auth/register', { email: 'first@example.com', password: 'password123' });
  assert.strictEqual(res.status, 201);
  assert.strictEqual(res.json.account.role, 'user', 'a public registration must not become an admin');
  assert.strictEqual((await api('GET', '/api/admin/summary')).status, 403);
});

test('login sets a working session cookie', async () => {
  const api = makeClient();
  await api('POST', '/api/auth/register', { email: 'login@example.com', password: 'password123' });
  const fresh = makeClient();
  assert.strictEqual((await fresh('POST', '/api/auth/login', { email: 'login@example.com', password: 'wrong' })).status, 401);
  const good = await fresh('POST', '/api/auth/login', { email: 'login@example.com', password: 'password123' });
  assert.strictEqual(good.status, 200);
  assert.ok(good.json.subUrl.includes('/sub/'));
  assert.strictEqual((await fresh('GET', '/api/me')).status, 200);
  await fresh('POST', '/api/auth/logout');
  assert.strictEqual((await fresh('GET', '/api/me')).status, 401);
});

test('an unentitled account is shown no nodes', async () => {
  const api = makeClient();
  await api('POST', '/api/auth/register', { email: 'unpaid@example.com', password: 'password123' });
  const me = await api('GET', '/api/me');
  assert.strictEqual(me.json.account.status, 'no-plan');
  assert.deepStrictEqual(me.json.nodes, [], 'a lapsed account must not be handed a node catalogue');

  const sub = await fetch(me.json.subUrl.replace(/^http:\/\/127\.0\.0\.1:0/, base), {
    headers: { 'user-agent': 'Shadowrocket/2.2' },
  });
  const body = Buffer.from(await sub.text(), 'base64').toString('utf8');
  assert.ok(/No active plan/.test(decodeURIComponent(body)), 'should serve the renew notice, not nodes');
  assert.ok(!body.includes('hk.example.com'));
});

test('a paid customer gets personalised nodes in their client format', async () => {
  const api = makeClient();
  await api('POST', '/api/auth/register', { email: 'paid@example.com', password: 'password123' });
  const order = await api('POST', '/api/orders', { planId: 'pro' });
  assert.strictEqual(order.status, 201);

  billing.markPaid(order.json.order.id, { providerRef: 'test' });

  const me = await api('GET', '/api/me');
  assert.strictEqual(me.json.account.status, 'active');
  assert.strictEqual(me.json.nodes.length, 2);

  const subPath = new URL(me.json.subUrl).pathname;
  const account = accounts.byEmail('paid@example.com');
  const expectedUuid = require('../src/ids').deriveUuid(account.secret);

  const rocket = await fetch(base + subPath, { headers: { 'user-agent': 'Shadowrocket/2.2' } });
  assert.strictEqual(rocket.headers.get('subscription-userinfo'), `upload=0; download=0; total=${10 * GB}; expire=${account.expires_at}`);
  const uris = Buffer.from(await rocket.text(), 'base64').toString('utf8');
  assert.ok(uris.includes(expectedUuid), 'our own node must carry this customer credential');
  assert.ok(uris.includes('WHOLESALE'), 'a resold node keeps the wholesale credential');
  assert.ok(uris.includes('%5Bx2.0%5D'), 'a x2 node is labelled');

  const clash = await fetch(base + subPath, { headers: { 'user-agent': 'clash-verge/1.5' } });
  assert.match(clash.headers.get('content-type'), /yaml/);
  const yamlBody = await clash.text();
  assert.ok(yamlBody.includes(expectedUuid));

  const sing = await fetch(base + subPath, { headers: { 'user-agent': 'SFI/1.9 sing-box' } });
  const doc = JSON.parse(await sing.text());
  assert.ok(doc.outbounds.some((o) => o.uuid === expectedUuid));

  const forced = await fetch(`${base}${subPath}?flag=clash`, { headers: { 'user-agent': 'Shadowrocket/2.2' } });
  assert.match(forced.headers.get('content-type'), /yaml/);
});

test('a surge client gets a surge config, not a broken base64 body', async () => {
  const account = accounts.byEmail('paid@example.com');
  const res = await fetch(`${base}/sub/${account.sub_token}`, {
    headers: { 'user-agent': 'Surge iOS/2800' },
  });
  const body = await res.text();
  assert.match(body, /^\[Proxy\]$/m);
  assert.match(body, /= trojan, jp\.up\.com, 443/m);
  assert.ok(!/^[A-Za-z0-9+/=]{200,}$/.test(body.trim()), 'must not be a base64 blob');
});

test('two customers never share credentials', async () => {
  const a = accounts.byEmail('paid@example.com');
  const b = accounts.create({ email: 'other@example.com', password: 'password123' });
  const ids = require('../src/ids');
  assert.notStrictEqual(ids.deriveUuid(a.secret), ids.deriveUuid(b.secret));
  assert.notStrictEqual(ids.derivePassword(a.secret), ids.derivePassword(b.secret));
  assert.strictEqual(ids.deriveUuid(a.secret), ids.deriveUuid(a.secret), 'derivation must be stable');
});

test('rotating the token kills the old subscription url', async () => {
  const api = makeClient();
  await api('POST', '/api/auth/login', { email: 'paid@example.com', password: 'password123' });
  const before = new URL((await api('GET', '/api/me')).json.subUrl).pathname;
  const after = new URL((await api('POST', '/api/me/reset-token')).json.subUrl).pathname;
  assert.notStrictEqual(before, after);
  assert.strictEqual((await fetch(base + before)).status, 404);
  assert.strictEqual((await fetch(base + after)).status, 200);
});

test('an unknown subscription token is a 404', async () => {
  assert.strictEqual((await fetch(`${base}/sub/nope-not-a-token`)).status, 404);
});

test('the node agent needs its token and serves only entitled users', async () => {
  const bad = await fetch(`${base}/api/agent/v1/users?token=wrong&node_id=own-hk`);
  assert.strictEqual(bad.status, 401);

  const res = await fetch(`${base}/api/agent/v1/users?token=${AGENT_TOKEN}&node_id=own-hk`);
  const { users } = await res.json();
  const emails = users.map((u) => accounts.byId(u.id).email);
  assert.ok(emails.includes('paid@example.com'));
  assert.ok(!emails.includes('unpaid@example.com'), 'unpaid accounts must not reach the node');

  const cfg = await (await fetch(`${base}/api/agent/v1/config?token=${AGENT_TOKEN}&node_id=own-hk`)).json();
  assert.strictEqual(cfg.server_port, 443);
  assert.strictEqual(cfg.node_type, 'vless');
});

test('reported traffic bills at the node rate and then cuts service', async () => {
  const account = accounts.byEmail('paid@example.com');
  await fetch(`${base}/api/agent/v1/traffic?token=${AGENT_TOKEN}&node_id=resold-jp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ [account.id]: [GB, GB] }),
  });
  assert.strictEqual(accounts.used(accounts.byId(account.id)), 4 * GB, 'x2 node bills double');

  const res = await fetch(`${base}/api/agent/v1/traffic?token=${AGENT_TOKEN}&node_id=resold-jp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ [account.id]: [0, 4 * GB] }),
  });
  assert.deepStrictEqual((await res.json()).exhausted, [account.id]);

  const subPath = `/sub/${accounts.byId(account.id).sub_token}`;
  const body = Buffer.from(await (await fetch(base + subPath, { headers: { 'user-agent': 'Shadowrocket/2.2' } })).text(), 'base64').toString('utf8');
  assert.ok(/allowance used up/.test(decodeURIComponent(body)));

  const { users } = await (await fetch(`${base}/api/agent/v1/users?token=${AGENT_TOKEN}&node_id=own-hk`)).json();
  assert.ok(!users.some((u) => u.id === account.id), 'an exhausted account is dropped from the node');
});

test('alive reports flag accounts over their device limit', async () => {
  const account = accounts.byEmail('paid@example.com');
  const res = await fetch(`${base}/api/agent/v1/alive?token=${AGENT_TOKEN}&node_id=own-hk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ [account.id]: ['1.1.1.1', '2.2.2.2', '3.3.3.3'] }),
  });
  const body = await res.json();
  assert.deepStrictEqual(body.over_limit, [{ accountId: account.id, count: 3, limit: 2 }]);
});

test('admins can see the panel, users cannot', async () => {
  db.run("UPDATE accounts SET role = 'admin' WHERE email = 'first@example.com'");
  const admin = makeClient();
  await admin('POST', '/api/auth/login', { email: 'first@example.com', password: 'password123' });
  const summary = await admin('GET', '/api/admin/summary');
  assert.strictEqual(summary.status, 200);
  assert.ok(summary.json.summary.accounts >= 4);

  const user = makeClient();
  await user('POST', '/api/auth/login', { email: 'login@example.com', password: 'password123' });
  assert.strictEqual((await user('GET', '/api/admin/accounts')).status, 403);
  assert.strictEqual((await user('POST', '/api/admin/plans', { name: 'Hack' })).status, 403);
  assert.strictEqual((await user('DELETE', '/api/admin/nodes/own-hk')).status, 403);
});

test('an admin can import a pasted wholesale list', async () => {
  const admin = makeClient();
  await admin('POST', '/api/auth/login', { email: 'first@example.com', password: 'password123' });
  const created = await admin('POST', '/api/admin/sources', { name: 'Wholesale A', url: '', group: 'default' });
  assert.strictEqual(created.status, 201);

  const text = [
    `ss://${Buffer.from('aes-256-gcm:up-pw').toString('base64url')}@up1.example.com:8388#香港 IEPL 01`,
    'trojan://up-pw@up2.example.com:443?sni=up2.example.com#Japan 02',
  ].join('\n');
  const res = await admin('POST', `/api/admin/sources/${created.json.source.id}/import`, { text });
  assert.strictEqual(res.json.added, 2);
  assert.strictEqual(res.json.format, 'uri-list');

  const imported = nodes.list({ sourceId: created.json.source.id });
  assert.deepStrictEqual(imported.map((n) => n.region).sort(), ['HK', 'JP']);
  assert.ok(imported.every((n) => n.origin === 'upstream'));
});

test('a malformed body is rejected, not crashed on', async () => {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
  });
  assert.strictEqual(res.status, 400);
  assert.strictEqual((await fetch(`${base}/api/does-not-exist`)).status, 404);
});
