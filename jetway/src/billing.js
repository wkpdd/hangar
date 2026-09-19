'use strict';

const db = require('./db');
const ids = require('./ids');
const accounts = require('./accounts');

const now = () => Math.floor(Date.now() / 1000);

const PERIODS = Object.keys(accounts.PERIOD_DAYS);

function listPlans({ visibleOnly = false } = {}) {
  const sql = visibleOnly
    ? 'SELECT * FROM plans WHERE visible = 1 ORDER BY sort, price_cents'
    : 'SELECT * FROM plans ORDER BY sort, price_cents';
  return db.all(sql).map(planView);
}

const planById = (id) => {
  const p = db.get('SELECT * FROM plans WHERE id = ?', id);
  return p ? planView(p) : null;
};

function planView(p) {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    priceCents: Number(p.price_cents),
    currency: p.currency,
    period: p.period,
    quotaBytes: Number(p.quota_bytes),
    deviceLimit: Number(p.device_limit),
    speedLimit: Number(p.speed_limit),
    nodeGroups: String(p.node_groups || '').split(',').filter(Boolean),
    visible: Boolean(p.visible),
    sort: Number(p.sort),
  };
}

function savePlan(plan) {
  const id = plan.id || ids.id(6);
  if (!PERIODS.includes(plan.period || 'month')) {
    throw Object.assign(new Error(`period must be one of ${PERIODS.join(', ')}`), { status: 400 });
  }
  const args = [
    plan.name || 'Plan', plan.description || '', Number(plan.priceCents || 0),
    plan.currency || 'USD', plan.period || 'month', Number(plan.quotaBytes || 0),
    Number(plan.deviceLimit || 3), Number(plan.speedLimit || 0),
    (plan.nodeGroups || []).join(','), plan.visible === false ? 0 : 1, Number(plan.sort || 0),
  ];
  if (db.get('SELECT id FROM plans WHERE id = ?', id)) {
    db.run(
      `UPDATE plans SET name=?, description=?, price_cents=?, currency=?, period=?, quota_bytes=?,
              device_limit=?, speed_limit=?, node_groups=?, visible=?, sort=? WHERE id=?`,
      ...args, id
    );
  } else {
    db.run(
      `INSERT INTO plans (name, description, price_cents, currency, period, quota_bytes,
                          device_limit, speed_limit, node_groups, visible, sort, id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ...args, id
    );
  }
  return planById(id);
}

function removePlan(id) {
  db.run('DELETE FROM plans WHERE id = ?', id);
}

// ------------------------------------------------------------------ orders

/**
 * Payment providers plug in here. Each one turns a pending order into whatever
 * the customer must do next — a crypto address, a redirect, a QR payload — and
 * later confirms it through `settle()` (a webhook) or an admin marking it paid.
 *
 * `manual` ships working because it needs no credentials: the customer pays you
 * however you arranged, and you press the button. Every real provider is the
 * same two functions with an HTTP call inside.
 */
const providers = {
  manual: {
    label: 'Manual / bank transfer',
    async start(order) {
      return {
        kind: 'instructions',
        message: `Send ${(order.amount_cents / 100).toFixed(2)} ${order.currency} and quote order ${order.id}. Service activates once we confirm it.`,
      };
    },
    async settle() {
      throw Object.assign(new Error('manual orders are settled by an admin'), { status: 400 });
    },
  },
};

function registerProvider(name, impl) {
  providers[name] = impl;
}

function createOrder(accountId, planId, provider = 'manual') {
  const account = accounts.byId(accountId);
  const plan = planById(planId);
  if (!account) throw Object.assign(new Error('no such account'), { status: 404 });
  if (!plan) throw Object.assign(new Error('no such plan'), { status: 404 });
  if (!providers[provider]) throw Object.assign(new Error(`unknown payment provider ${provider}`), { status: 400 });

  const id = `${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${ids.id(4)}`;
  db.run(
    `INSERT INTO orders (id, account_id, plan_id, amount_cents, currency, status, provider, created_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    id, accountId, planId, plan.priceCents, plan.currency, provider, now()
  );
  return orderById(id);
}

const orderById = (id) => db.get('SELECT * FROM orders WHERE id = ?', id) || null;

const ordersFor = (accountId, limit = 50) =>
  db.all('SELECT * FROM orders WHERE account_id = ? ORDER BY created_at DESC LIMIT ?', accountId, limit);

const recentOrders = (limit = 100) =>
  db.all(`SELECT o.*, a.email FROM orders o LEFT JOIN accounts a ON a.id = o.account_id
          ORDER BY o.created_at DESC LIMIT ?`, limit);

/**
 * Marks an order paid and activates its plan, exactly once.
 *
 * The status guard is the whole point: payment webhooks retry, and a double
 * delivery must not hand out two months of service for one payment.
 */
function markPaid(orderId, { providerRef = null } = {}) {
  return db.tx(() => {
    const order = orderById(orderId);
    if (!order) throw Object.assign(new Error('no such order'), { status: 404 });
    if (order.status === 'paid') return { order, alreadyPaid: true };
    if (order.status === 'cancelled') throw Object.assign(new Error('order was cancelled'), { status: 409 });

    db.run(
      "UPDATE orders SET status = 'paid', paid_at = ?, provider_ref = ? WHERE id = ? AND status = 'pending'",
      now(), providerRef, orderId
    );
    const account = accounts.applyPlan(order.account_id, order.plan_id);
    return { order: orderById(orderId), account, alreadyPaid: false };
  });
}

function cancelOrder(orderId) {
  db.run("UPDATE orders SET status = 'cancelled' WHERE id = ? AND status = 'pending'", orderId);
  return orderById(orderId);
}

/** Revenue actually collected, by day — the only number that matters. */
function revenue(days = 30) {
  const since = now() - days * 86400;
  return db.all(
    `SELECT date(paid_at, 'unixepoch') AS day, currency,
            SUM(amount_cents) AS cents, COUNT(*) AS orders
     FROM orders WHERE status = 'paid' AND paid_at > ?
     GROUP BY day, currency ORDER BY day DESC`,
    since
  ).map((r) => ({ day: r.day, currency: r.currency, cents: Number(r.cents), orders: Number(r.orders) }));
}

module.exports = {
  listPlans, planById, savePlan, removePlan, planView,
  createOrder, orderById, ordersFor, recentOrders, markPaid, cancelOrder, revenue,
  providers, registerProvider, PERIODS,
};
