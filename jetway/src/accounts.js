'use strict';

const db = require('./db');
const ids = require('./ids');

const GB = 1024 ** 3;
const DAY = 86400;

const PERIOD_DAYS = { month: 30, quarter: 90, halfyear: 180, year: 365, once: 0 };

function now() {
  return Math.floor(Date.now() / 1000);
}

function create({ email, password, role = 'user' }) {
  const mail = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) throw Object.assign(new Error('invalid email'), { status: 400 });
  if (String(password || '').length < 8) throw Object.assign(new Error('password must be at least 8 characters'), { status: 400 });
  if (db.get('SELECT id FROM accounts WHERE email = ?', mail)) {
    throw Object.assign(new Error('email already registered'), { status: 409 });
  }
  const account = {
    id: ids.id(),
    email: mail,
    password_hash: ids.hashPassword(password),
    role,
    secret: ids.id(24),
    sub_token: ids.subToken(),
    created_at: now(),
  };
  db.run(
    `INSERT INTO accounts (id, email, password_hash, role, secret, sub_token, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    account.id, account.email, account.password_hash, account.role,
    account.secret, account.sub_token, account.created_at
  );
  return byId(account.id);
}

const byId = (id) => db.get('SELECT * FROM accounts WHERE id = ?', id) || null;
const byEmail = (email) => db.get('SELECT * FROM accounts WHERE email = ?', String(email).trim().toLowerCase()) || null;
const bySubToken = (token) => db.get('SELECT * FROM accounts WHERE sub_token = ?', String(token || '')) || null;

function authenticate(email, password) {
  const account = byEmail(email);
  if (!account) {
    ids.verifyPassword(password, 'scrypt$AAAA$AAAA'); // keep the timing flat
    return null;
  }
  return ids.verifyPassword(password, account.password_hash) ? account : null;
}

/** New token, old subscription URL dead. The customer's clients must re-import. */
function rotateSubToken(accountId) {
  const token = ids.subToken();
  db.run('UPDATE accounts SET sub_token = ? WHERE id = ?', token, accountId);
  return token;
}

/** New secret, so every derived uuid/password changes at once. */
function rotateSecret(accountId) {
  db.run('UPDATE accounts SET secret = ? WHERE id = ?', ids.id(24), accountId);
}

const used = (a) => Number(a.used_up || 0) + Number(a.used_down || 0);

/**
 * Why an account may or may not have service right now. Every gate in the app
 * asks this one question so the portal, the subscription endpoint and the node
 * agent can never disagree about whether someone is entitled.
 */
function status(account) {
  if (!account) return 'unknown';
  if (account.banned) return 'banned';
  if (!account.plan_id) return 'no-plan';
  if (account.expires_at && account.expires_at < now()) return 'expired';
  if (account.quota_bytes > 0 && used(account) >= account.quota_bytes) return 'exhausted';
  return 'active';
}

const isActive = (account) => status(account) === 'active';

/**
 * Activates a plan. A renewal bought while still in date extends from the old
 * expiry rather than from today, so renewing early never costs the customer
 * days — the single most common support complaint on panels that get it wrong.
 */
function applyPlan(accountId, planId, { resetTraffic = true } = {}) {
  return db.tx(() => {
    const account = byId(accountId);
    const plan = db.get('SELECT * FROM plans WHERE id = ?', planId);
    if (!account) throw Object.assign(new Error('no such account'), { status: 404 });
    if (!plan) throw Object.assign(new Error('no such plan'), { status: 404 });

    const days = PERIOD_DAYS[plan.period] ?? 30;
    const base = account.expires_at && account.expires_at > now() && account.plan_id === plan.id
      ? account.expires_at
      : now();
    const expiresAt = days === 0 ? null : base + days * DAY;

    db.run(
      `UPDATE accounts SET plan_id = ?, quota_bytes = ?, device_limit = ?, speed_limit = ?,
              node_groups = ?, expires_at = ?, reset_at = ?
       WHERE id = ?`,
      plan.id, plan.quota_bytes, plan.device_limit, plan.speed_limit, plan.node_groups,
      expiresAt, expiresAt, accountId
    );
    if (resetTraffic) db.run('UPDATE accounts SET used_up = 0, used_down = 0 WHERE id = ?', accountId);
    return byId(accountId);
  });
}

/**
 * Monthly plans reset the traffic counter each period. Called on every
 * subscription fetch and by the agent, so it needs no scheduler to be correct —
 * an account that nobody touches simply resets the next time it is looked at.
 */
function rollTrafficPeriod(account) {
  if (!account || !account.plan_id) return account;
  const plan = db.get('SELECT period FROM plans WHERE id = ?', account.plan_id);
  if (!plan || plan.period === 'once') return account;
  if (!account.reset_at || account.reset_at > now()) return account;
  const days = PERIOD_DAYS[plan.period] ?? 30;
  let next = account.reset_at;
  while (next <= now()) next += days * DAY;
  db.run('UPDATE accounts SET used_up = 0, used_down = 0, reset_at = ? WHERE id = ?', next, account.id);
  return byId(account.id);
}

/**
 * Rolls every account whose traffic period is due, in one pass.
 *
 * `rollTrafficPeriod` is the lazy, per-account version used on the portal path.
 * Nodes pull their whole user list every minute, so doing it one account at a
 * time there would be thousands of round trips a minute; this finds only the
 * accounts that are actually due.
 */
function rollDuePeriods() {
  const due = db.all(
    'SELECT * FROM accounts WHERE plan_id IS NOT NULL AND reset_at IS NOT NULL AND reset_at <= ?',
    now()
  );
  for (const account of due) rollTrafficPeriod(account);
  return due.length;
}

/**
 * Everyone a node in `group` should currently serve, filtered in SQL.
 *
 * An account with no groups on its plan reaches every node — that is the
 * convention for "no restriction", and it is why a plan meant to be limited
 * must name its groups explicitly.
 */
function entitledFor(group) {
  rollDuePeriods();
  return db.all(
    `SELECT * FROM accounts
     WHERE banned = 0
       AND plan_id IS NOT NULL
       AND (expires_at IS NULL OR expires_at > ?)
       AND (quota_bytes = 0 OR used_up + used_down < quota_bytes)
       AND (node_groups = '' OR (',' || node_groups || ',') LIKE ?)
     ORDER BY created_at`,
    now(), `%,${group},%`
  );
}

function list({ limit = 100, offset = 0, q = '' } = {}) {
  if (q) {
    return db.all(
      'SELECT * FROM accounts WHERE email LIKE ? ORDER BY created_at DESC LIMIT ? OFFSET ?',
      `%${q}%`, limit, offset
    );
  }
  return db.all('SELECT * FROM accounts ORDER BY created_at DESC LIMIT ? OFFSET ?', limit, offset);
}

/** The shape the portal and admin see — never the password hash or raw secret. */
function publicView(account) {
  const plan = account.plan_id ? db.get('SELECT name, period FROM plans WHERE id = ?', account.plan_id) : null;
  return {
    id: account.id,
    email: account.email,
    role: account.role,
    status: status(account),
    plan: plan ? plan.name : null,
    period: plan ? plan.period : null,
    quotaBytes: Number(account.quota_bytes || 0),
    usedBytes: used(account),
    usedUp: Number(account.used_up || 0),
    usedDown: Number(account.used_down || 0),
    expiresAt: account.expires_at || null,
    resetAt: account.reset_at || null,
    deviceLimit: Number(account.device_limit || 0),
    speedLimit: Number(account.speed_limit || 0),
    nodeGroups: String(account.node_groups || '').split(',').filter(Boolean),
    banned: Boolean(account.banned),
    createdAt: account.created_at,
  };
}

module.exports = {
  create, byId, byEmail, bySubToken, authenticate, rotateSubToken, rotateSecret,
  status, isActive, used, applyPlan, rollTrafficPeriod, rollDuePeriods, entitledFor, list, publicView,
  now, GB, DAY, PERIOD_DAYS,
};
