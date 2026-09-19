'use strict';

const db = require('./db');
const accounts = require('./accounts');
const nodePool = require('./nodes');

const now = () => Math.floor(Date.now() / 1000);
const today = () => new Date().toISOString().slice(0, 10);

/**
 * Records traffic a node reported for a batch of accounts.
 *
 * `report` is `{ accountId: [up, down] }` in raw bytes. The node's `rate` is a
 * billing multiplier applied here, not on the node — an expensive IEPL line can
 * bill at x2 while the node itself stays a dumb forwarder.
 *
 * Returns the accounts that crossed their quota on this batch, so the caller
 * can tell the node to drop them without waiting for the next pull.
 */
function record(nodeId, report) {
  const node = nodePool.byId(nodeId);
  if (!node) throw Object.assign(new Error('no such node'), { status: 404 });
  const rate = Number(node.rate || 1);
  const day = today();
  const ts = now();
  const exhausted = [];

  db.tx(() => {
    for (const [accountId, pair] of Object.entries(report || {})) {
      const up = Math.max(0, Math.round(Number(Array.isArray(pair) ? pair[0] : pair?.up) || 0));
      const down = Math.max(0, Math.round(Number(Array.isArray(pair) ? pair[1] : pair?.down) || 0));
      if (up === 0 && down === 0) continue;

      const account = accounts.byId(accountId);
      if (!account) continue;

      const billedUp = Math.round(up * rate);
      const billedDown = Math.round(down * rate);

      db.run(
        'INSERT INTO traffic_log (account_id, node_id, up, down, day, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        accountId, nodeId, billedUp, billedDown, day, ts
      );
      db.run(
        'UPDATE accounts SET used_up = used_up + ?, used_down = used_down + ? WHERE id = ?',
        billedUp, billedDown, accountId
      );

      const after = accounts.byId(accountId);
      if (accounts.status(after) === 'exhausted') exhausted.push(accountId);
    }
  });

  return { exhausted, rate };
}

/** Per-day totals for one account, newest first — what the portal charts. */
function dailyFor(accountId, days = 30) {
  return db.all(
    `SELECT day, SUM(up) AS up, SUM(down) AS down
     FROM traffic_log WHERE account_id = ? GROUP BY day ORDER BY day DESC LIMIT ?`,
    accountId, days
  ).map((r) => ({ day: r.day, up: Number(r.up), down: Number(r.down), total: Number(r.up) + Number(r.down) }));
}

/** Per-node totals over a window — which lines you are actually paying for. */
function byNode(days = 7) {
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  return db.all(
    `SELECT t.node_id, n.name, n.origin, SUM(t.up) AS up, SUM(t.down) AS down, COUNT(DISTINCT t.account_id) AS users
     FROM traffic_log t LEFT JOIN nodes n ON n.id = t.node_id
     WHERE t.day >= ? GROUP BY t.node_id ORDER BY (SUM(t.up) + SUM(t.down)) DESC`,
    since
  ).map((r) => ({
    nodeId: r.node_id,
    name: r.name || '(deleted)',
    origin: r.origin || 'unknown',
    up: Number(r.up),
    down: Number(r.down),
    total: Number(r.up) + Number(r.down),
    users: Number(r.users),
  }));
}

/** Whole-service totals for the admin dashboard. */
function summary(days = 30) {
  const since = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const t = db.get(
    'SELECT COALESCE(SUM(up), 0) AS up, COALESCE(SUM(down), 0) AS down FROM traffic_log WHERE day >= ?',
    since
  );
  const a = db.get('SELECT COUNT(*) AS n FROM accounts');
  const active = db.get(
    "SELECT COUNT(*) AS n FROM accounts WHERE banned = 0 AND plan_id IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)",
    now()
  );
  const nodes = db.get('SELECT COUNT(*) AS total, COALESCE(SUM(enabled), 0) AS up FROM nodes');
  return {
    windowDays: days,
    trafficUp: Number(t.up),
    trafficDown: Number(t.down),
    trafficTotal: Number(t.up) + Number(t.down),
    accounts: Number(a.n),
    activeAccounts: Number(active.n),
    nodesTotal: Number(nodes.total),
    nodesEnabled: Number(nodes.up),
  };
}

/** Drops logs older than `days`; the rolled-up counters on accounts stay. */
function prune(days = 90) {
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
  const res = db.run('DELETE FROM traffic_log WHERE day < ?', cutoff);
  db.run('DELETE FROM sub_fetch WHERE created_at < ?', now() - days * 86400);
  db.run('DELETE FROM cache WHERE expires_at < ?', now());
  db.run('DELETE FROM sessions WHERE expires_at < ?', now());
  return Number(res.changes || 0);
}

module.exports = { record, dailyFor, byNode, summary, prune, today };
