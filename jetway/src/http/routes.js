'use strict';

const { Router, sendJson, readJson, clientIp, parseCookies } = require('./router');
const auth = require('./auth');
const accounts = require('../accounts');
const billing = require('../billing');
const nodePool = require('../nodes');
const upstream = require('../upstream');
const traffic = require('../traffic');
const subscribe = require('../subscribe');
const ids = require('../ids');
const db = require('../db');
const { config } = require('../config');

const router = new Router();
const ok = (res, body = {}) => sendJson(res, 200, body);

// ------------------------------------------------------------ subscription

router.get('/sub/:token', (req, res, { params, url }) => {
  const built = subscribe.build(params.token, {
    userAgent: req.headers['user-agent'] || '',
    flag: url.searchParams.get('flag') || url.searchParams.get('target') || '',
    ip: clientIp(req),
  });
  if (built.status !== 200) {
    res.writeHead(built.status, { 'content-type': 'text/plain; charset=utf-8', ...built.headers });
    res.end(built.status === 429 ? 'too many requests' : 'unknown subscription');
    return;
  }
  res.writeHead(200, built.headers);
  res.end(built.body);
});

// -------------------------------------------------------------------- auth

router.post('/api/auth/register', async (req, res) => {
  const body = await readJson(req);
  // Always a plain user. Admin is granted out of band (JETWAY_ADMIN_EMAIL at
  // first boot, or scripts/make-admin.js) — promoting whoever registers first
  // hands the panel to a stranger if it is reachable before you sign up.
  const account = accounts.create({ email: body.email, password: body.password });
  const token = auth.startSession(account.id);
  sendJson(res, 201, { account: accounts.publicView(account), subUrl: subscribe.urlFor(account) },
    { 'set-cookie': auth.cookieHeader(token) });
});

router.post('/api/auth/login', async (req, res) => {
  const body = await readJson(req);
  const account = accounts.authenticate(body.email, body.password);
  if (!account) throw Object.assign(new Error('wrong email or password'), { status: 401 });
  if (account.banned) throw Object.assign(new Error('account suspended'), { status: 403 });
  const token = auth.startSession(account.id);
  sendJson(res, 200, { account: accounts.publicView(account), subUrl: subscribe.urlFor(account) },
    { 'set-cookie': auth.cookieHeader(token) });
});

router.post('/api/auth/logout', (req, res) => {
  auth.endSession(parseCookies(req.headers.cookie)[auth.COOKIE]);
  sendJson(res, 200, { ok: true }, { 'set-cookie': auth.cookieHeader('', { clear: true }) });
});

// ------------------------------------------------------------------ portal

router.get('/api/me', (req, res) => {
  const account = auth.requireUser(req);
  const rolled = accounts.rollTrafficPeriod(account) || account;
  ok(res, {
    account: accounts.publicView(rolled),
    subUrl: subscribe.urlFor(rolled),
    siteName: config.siteName,
    // Only what this account may actually use — a lapsed plan sees an empty
    // list and the portal's renew prompt, not a catalogue of live nodes.
    nodes: accounts.isActive(rolled)
      ? nodePool.forAccount(rolled).map((n) => ({
        name: n.name, type: n.type, region: n.region, rate: n.rate, group: n.group_name,
      }))
      : [],
  });
});

router.get('/api/me/traffic', (req, res) => {
  const account = auth.requireUser(req);
  ok(res, { daily: traffic.dailyFor(account.id, 30) });
});

router.get('/api/me/devices', (req, res) => {
  const account = auth.requireUser(req);
  ok(res, { devices: subscribe.recentDevices(account.id), limit: Number(account.device_limit || 0) });
});

router.post('/api/me/reset-token', (req, res) => {
  const account = auth.requireUser(req);
  const token = accounts.rotateSubToken(account.id);
  accounts.rotateSecret(account.id);
  ok(res, { subUrl: `${config.siteUrl}/sub/${token}` });
});

router.get('/api/plans', (req, res) => ok(res, { plans: billing.listPlans({ visibleOnly: true }) }));

router.get('/api/me/orders', (req, res) => {
  const account = auth.requireUser(req);
  ok(res, { orders: billing.ordersFor(account.id) });
});

router.post('/api/orders', async (req, res) => {
  const account = auth.requireUser(req);
  const body = await readJson(req);
  const order = billing.createOrder(account.id, body.planId, body.provider || 'manual');
  const provider = billing.providers[order.provider];
  const next = await provider.start(order);
  sendJson(res, 201, { order, next });
});

// ------------------------------------------------------------------- admin

router.get('/api/admin/summary', (req, res) => {
  auth.requireAdmin(req);
  ok(res, {
    summary: traffic.summary(30),
    revenue: billing.revenue(30),
    topNodes: traffic.byNode(7).slice(0, 10),
    sources: upstream.listSources(),
  });
});

router.get('/api/admin/accounts', (req, res, { url }) => {
  auth.requireAdmin(req);
  const list = accounts.list({
    q: url.searchParams.get('q') || '',
    limit: Math.min(500, Number(url.searchParams.get('limit') || 100)),
  });
  ok(res, { accounts: list.map(accounts.publicView) });
});

router.post('/api/admin/accounts/:id', async (req, res, { params }) => {
  auth.requireAdmin(req);
  const body = await readJson(req);
  const account = accounts.byId(params.id);
  if (!account) throw Object.assign(new Error('no such account'), { status: 404 });

  if (body.planId) accounts.applyPlan(params.id, body.planId, { resetTraffic: body.resetTraffic !== false });
  if (body.banned !== undefined) {
    db.run('UPDATE accounts SET banned = ? WHERE id = ?', body.banned ? 1 : 0, params.id);
  }
  if (body.resetToken) { accounts.rotateSubToken(params.id); accounts.rotateSecret(params.id); }
  if (body.clearTraffic) {
    db.run('UPDATE accounts SET used_up = 0, used_down = 0 WHERE id = ?', params.id);
  }
  ok(res, { account: accounts.publicView(accounts.byId(params.id)) });
});

router.get('/api/admin/plans', (req, res) => {
  auth.requireAdmin(req);
  ok(res, { plans: billing.listPlans() });
});

router.post('/api/admin/plans', async (req, res) => {
  auth.requireAdmin(req);
  ok(res, { plan: billing.savePlan(await readJson(req)) });
});

router.delete('/api/admin/plans/:id', (req, res, { params }) => {
  auth.requireAdmin(req);
  billing.removePlan(params.id);
  ok(res, { ok: true });
});

router.get('/api/admin/orders', (req, res) => {
  auth.requireAdmin(req);
  ok(res, { orders: billing.recentOrders() });
});

router.post('/api/admin/orders/:id/paid', async (req, res, { params }) => {
  auth.requireAdmin(req);
  const body = await readJson(req);
  ok(res, billing.markPaid(params.id, { providerRef: body.ref || 'admin' }));
});

router.post('/api/admin/orders/:id/cancel', (req, res, { params }) => {
  auth.requireAdmin(req);
  ok(res, { order: billing.cancelOrder(params.id) });
});

router.get('/api/admin/sources', (req, res) => {
  auth.requireAdmin(req);
  ok(res, { sources: upstream.listSources(), groups: nodePool.groups() });
});

router.post('/api/admin/sources', async (req, res) => {
  auth.requireAdmin(req);
  const body = await readJson(req);
  const source = body.id ? upstream.updateSource(body.id, body) : upstream.addSource(body);
  sendJson(res, body.id ? 200 : 201, { source });
});

router.delete('/api/admin/sources/:id', (req, res, { params }) => {
  auth.requireAdmin(req);
  upstream.removeSource(params.id);
  ok(res, { ok: true });
});

router.post('/api/admin/sources/:id/sync', async (req, res, { params }) => {
  auth.requireAdmin(req);
  ok(res, await upstream.syncSource(params.id, { force: true }));
});

router.post('/api/admin/sources/:id/import', async (req, res, { params }) => {
  auth.requireAdmin(req);
  const body = await readJson(req);
  ok(res, upstream.importText(params.id, body.text || ''));
});

router.post('/api/admin/sync-all', async (req, res) => {
  auth.requireAdmin(req);
  ok(res, { results: await upstream.syncAll({ force: true }) });
});

router.get('/api/admin/nodes', (req, res) => {
  auth.requireAdmin(req);
  ok(res, { nodes: nodePool.list(), groups: nodePool.groups() });
});

router.post('/api/admin/nodes', async (req, res) => {
  auth.requireAdmin(req);
  const body = await readJson(req);
  if (!body.type || !body.host || !body.port) {
    throw Object.assign(new Error('type, host and port are required'), { status: 400 });
  }
  ok(res, { node: nodePool.upsert({ ...body, origin: body.origin || 'own' }) });
});

router.delete('/api/admin/nodes/:id', (req, res, { params }) => {
  auth.requireAdmin(req);
  nodePool.remove(params.id);
  ok(res, { ok: true });
});

router.get('/api/admin/traffic', (req, res, { url }) => {
  auth.requireAdmin(req);
  const days = Math.min(90, Number(url.searchParams.get('days') || 7));
  ok(res, { byNode: traffic.byNode(days), summary: traffic.summary(days) });
});

// -------------------------------------------------------------- node agent

/**
 * What a node needs to serve this account set. Shaped after the UniProxy API
 * that XrayR / V2bX already speak, so an off-the-shelf agent is a config file
 * away rather than a program you have to write and keep alive.
 */
router.get('/api/agent/v1/config', (req, res, { url }) => {
  auth.requireAgent(url);
  const node = nodePool.byId(url.searchParams.get('node_id'));
  if (!node) throw Object.assign(new Error('no such node'), { status: 404 });
  ok(res, {
    node_id: node.id,
    node_type: node.type,
    server_port: node.port,
    host: node.host,
    ...node.params,
    base_config: { push_interval: 60, pull_interval: 60 },
  });
});

router.get('/api/agent/v1/users', (req, res, { url }) => {
  auth.requireAgent(url);
  const nodeId = url.searchParams.get('node_id');
  const node = nodePool.byId(nodeId);
  if (!node) throw Object.assign(new Error('no such node'), { status: 404 });

  const users = accounts.entitledFor(node.group_name)
    .map((a) => ({
      id: a.id,
      uuid: ids.deriveUuid(a.secret),
      password: ids.derivePassword(a.secret),
      speed_limit: Number(a.speed_limit || 0),
      device_limit: Number(a.device_limit || 0),
    }));

  nodePool.markSeen(nodeId, users.length);
  ok(res, { users });
});

router.post('/api/agent/v1/traffic', async (req, res, { url }) => {
  auth.requireAgent(url);
  const nodeId = url.searchParams.get('node_id');
  const body = await readJson(req);
  const result = traffic.record(nodeId, body.data || body);
  ok(res, { ok: true, ...result });
});

router.post('/api/agent/v1/alive', async (req, res, { url }) => {
  auth.requireAgent(url);
  const body = await readJson(req);
  const online = body.data || body || {};
  nodePool.markSeen(url.searchParams.get('node_id'), Object.keys(online).length);
  const over = [];
  for (const [accountId, seen] of Object.entries(online)) {
    const account = accounts.byId(accountId);
    if (!account || !account.device_limit) continue;
    const count = Array.isArray(seen) ? seen.length : Number(seen) || 0;
    if (count > account.device_limit) over.push({ accountId, count, limit: account.device_limit });
  }
  ok(res, { ok: true, over_limit: over });
});

router.get('/api/health', (req, res) => ok(res, { ok: true, name: config.siteName, time: Date.now() }));

module.exports = router;
