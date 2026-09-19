'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { bootstrap, GB } = require('./helpers');

bootstrap('billing');

const db = require('../src/db');
const accounts = require('../src/accounts');
const billing = require('../src/billing');
const traffic = require('../src/traffic');
const nodes = require('../src/nodes');

function fresh(email = 'a@example.com') {
  return accounts.create({ email, password: 'password123' });
}

test('an account with no plan is not entitled to anything', () => {
  const a = fresh('noplan@example.com');
  assert.strictEqual(accounts.status(a), 'no-plan');
  assert.strictEqual(accounts.isActive(a), false);
});

test('paying an order activates the plan exactly once', () => {
  const plan = billing.savePlan({ name: 'Pro', priceCents: 799, period: 'month', quotaBytes: 10 * GB, nodeGroups: ['default'] });
  const a = fresh('buyer@example.com');
  const order = billing.createOrder(a.id, plan.id);
  assert.strictEqual(order.status, 'pending');

  const first = billing.markPaid(order.id, { providerRef: 'ref-1' });
  assert.strictEqual(first.alreadyPaid, false);
  assert.strictEqual(accounts.status(first.account), 'active');
  const expiry = first.account.expires_at;

  const replay = billing.markPaid(order.id, { providerRef: 'ref-1' });
  assert.strictEqual(replay.alreadyPaid, true, 'a retried webhook must not grant a second period');
  assert.strictEqual(accounts.byId(a.id).expires_at, expiry);
});

test('renewing while still in date extends rather than restarts', () => {
  const plan = billing.savePlan({ id: 'ext', name: 'Ext', period: 'month', quotaBytes: GB, nodeGroups: [] });
  const a = fresh('renew@example.com');
  const first = accounts.applyPlan(a.id, plan.id);
  const second = accounts.applyPlan(a.id, plan.id);
  const days = Math.round((second.expires_at - first.expires_at) / 86400);
  assert.strictEqual(days, 30);
});

test('an expired account loses entitlement', () => {
  const plan = billing.savePlan({ id: 'exp', name: 'Exp', period: 'month', quotaBytes: GB, nodeGroups: [] });
  const a = fresh('expired@example.com');
  accounts.applyPlan(a.id, plan.id);
  db.run('UPDATE accounts SET expires_at = ? WHERE id = ?', accounts.now() - 60, a.id);
  assert.strictEqual(accounts.status(accounts.byId(a.id)), 'expired');
});

test('traffic bills at the node rate and cuts off at the quota', () => {
  const plan = billing.savePlan({ id: 'q', name: 'Q', period: 'month', quotaBytes: 10 * GB, nodeGroups: [] });
  const a = fresh('quota@example.com');
  accounts.applyPlan(a.id, plan.id);
  nodes.upsert({ id: 'cheap', name: 'Cheap', type: 'vless', host: 'a', port: 1, params: {}, rate: 1 });
  nodes.upsert({ id: 'iepl', name: 'IEPL', type: 'vless', host: 'b', port: 1, params: {}, rate: 3 });

  traffic.record('cheap', { [a.id]: [GB, GB] });
  assert.strictEqual(accounts.used(accounts.byId(a.id)), 2 * GB);

  traffic.record('iepl', { [a.id]: [GB, 0] });
  assert.strictEqual(accounts.used(accounts.byId(a.id)), 5 * GB, 'x3 node must bill triple');

  const out = traffic.record('iepl', { [a.id]: [2 * GB, 0] });
  assert.deepStrictEqual(out.exhausted, [a.id]);
  assert.strictEqual(accounts.status(accounts.byId(a.id)), 'exhausted');
});

test('reports for unknown accounts and zero bytes are ignored', () => {
  nodes.upsert({ id: 'n0', name: 'N', type: 'vless', host: 'a', port: 1, params: {} });
  const before = db.get('SELECT COUNT(*) AS n FROM traffic_log').n;
  traffic.record('n0', { 'does-not-exist': [GB, GB], another: [0, 0] });
  assert.strictEqual(db.get('SELECT COUNT(*) AS n FROM traffic_log').n, before);
});

test('the monthly counter rolls over on its own', () => {
  const plan = billing.savePlan({ id: 'roll', name: 'Roll', period: 'month', quotaBytes: GB, nodeGroups: [] });
  const a = fresh('roll@example.com');
  accounts.applyPlan(a.id, plan.id);
  db.run('UPDATE accounts SET used_down = ?, reset_at = ? WHERE id = ?', 5 * GB, accounts.now() - 10, a.id);
  assert.strictEqual(accounts.status(accounts.byId(a.id)), 'exhausted');
  const rolled = accounts.rollTrafficPeriod(accounts.byId(a.id));
  assert.strictEqual(accounts.used(rolled), 0);
  assert.strictEqual(accounts.status(rolled), 'active');
  assert.ok(rolled.reset_at > accounts.now());
});

test('cancelled orders cannot be paid', () => {
  const plan = billing.savePlan({ id: 'c', name: 'C', period: 'month', quotaBytes: GB, nodeGroups: [] });
  const a = fresh('cancel@example.com');
  const order = billing.createOrder(a.id, plan.id);
  billing.cancelOrder(order.id);
  assert.throws(() => billing.markPaid(order.id), /cancelled/);
});

test('rejects duplicate emails, weak passwords and unknown plans', () => {
  fresh('dup@example.com');
  assert.throws(() => fresh('dup@example.com'), /already registered/);
  assert.throws(() => accounts.create({ email: 'x@y.com', password: 'short' }), /at least 8/);
  assert.throws(() => accounts.create({ email: 'nope', password: 'password123' }), /invalid email/);
  assert.throws(() => billing.createOrder(fresh('p@example.com').id, 'ghost'), /no such plan/);
});
