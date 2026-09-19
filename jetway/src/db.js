'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const { config } = require('./config');

/**
 * Schema is applied in order and tracked with `user_version`, so upgrading an
 * existing deployment is just starting the new build.
 */
const MIGRATIONS = [
  `
  CREATE TABLE accounts (
    id            TEXT PRIMARY KEY,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL DEFAULT 'user',
    secret        TEXT NOT NULL,
    sub_token     TEXT NOT NULL UNIQUE,
    plan_id       TEXT,
    quota_bytes   INTEGER NOT NULL DEFAULT 0,
    used_up       INTEGER NOT NULL DEFAULT 0,
    used_down     INTEGER NOT NULL DEFAULT 0,
    expires_at    INTEGER,
    device_limit  INTEGER NOT NULL DEFAULT 3,
    speed_limit   INTEGER NOT NULL DEFAULT 0,
    node_groups   TEXT NOT NULL DEFAULT '',
    banned        INTEGER NOT NULL DEFAULT 0,
    reset_at      INTEGER,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE plans (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    description  TEXT NOT NULL DEFAULT '',
    price_cents  INTEGER NOT NULL DEFAULT 0,
    currency     TEXT NOT NULL DEFAULT 'USD',
    period       TEXT NOT NULL DEFAULT 'month',
    quota_bytes  INTEGER NOT NULL DEFAULT 0,
    device_limit INTEGER NOT NULL DEFAULT 3,
    speed_limit  INTEGER NOT NULL DEFAULT 0,
    node_groups  TEXT NOT NULL DEFAULT '',
    visible      INTEGER NOT NULL DEFAULT 1,
    sort         INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE orders (
    id           TEXT PRIMARY KEY,
    account_id   TEXT NOT NULL,
    plan_id      TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    currency     TEXT NOT NULL DEFAULT 'USD',
    status       TEXT NOT NULL DEFAULT 'pending',
    provider     TEXT NOT NULL DEFAULT 'manual',
    provider_ref TEXT,
    created_at   INTEGER NOT NULL,
    paid_at      INTEGER
  );
  CREATE INDEX idx_orders_account ON orders(account_id, created_at DESC);

  CREATE TABLE sources (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    kind           TEXT NOT NULL DEFAULT 'subscription',
    url            TEXT NOT NULL DEFAULT '',
    ua             TEXT NOT NULL DEFAULT '',
    group_name     TEXT NOT NULL DEFAULT 'default',
    rate           REAL NOT NULL DEFAULT 1.0,
    enabled        INTEGER NOT NULL DEFAULT 1,
    last_fetch_at  INTEGER,
    last_error     TEXT,
    node_count     INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL
  );

  CREATE TABLE nodes (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    type         TEXT NOT NULL,
    host         TEXT NOT NULL,
    port         INTEGER NOT NULL,
    params       TEXT NOT NULL DEFAULT '{}',
    group_name   TEXT NOT NULL DEFAULT 'default',
    origin       TEXT NOT NULL DEFAULT 'own',
    source_id    TEXT,
    rate         REAL NOT NULL DEFAULT 1.0,
    region       TEXT NOT NULL DEFAULT '',
    sort         INTEGER NOT NULL DEFAULT 0,
    enabled      INTEGER NOT NULL DEFAULT 1,
    last_seen_at INTEGER,
    online_users INTEGER NOT NULL DEFAULT 0,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX idx_nodes_group ON nodes(group_name, sort);
  CREATE INDEX idx_nodes_source ON nodes(source_id);

  CREATE TABLE traffic_log (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    node_id    TEXT NOT NULL,
    up         INTEGER NOT NULL DEFAULT 0,
    down       INTEGER NOT NULL DEFAULT 0,
    day        TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_traffic_account_day ON traffic_log(account_id, day);

  CREATE TABLE sub_fetch (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id TEXT NOT NULL,
    ip         TEXT NOT NULL DEFAULT '',
    ua         TEXT NOT NULL DEFAULT '',
    format     TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_sub_fetch_account ON sub_fetch(account_id, created_at DESC);

  CREATE TABLE sessions (
    token      TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE cache (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  `,
];

let handle = null;

function db() {
  if (handle) return handle;
  fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });
  handle = new DatabaseSync(config.dbFile);
  handle.exec('PRAGMA journal_mode = WAL');
  handle.exec('PRAGMA foreign_keys = ON');
  handle.exec('PRAGMA busy_timeout = 5000');
  migrate(handle);
  return handle;
}

function migrate(conn) {
  const row = conn.prepare('PRAGMA user_version').get();
  let version = Number(row.user_version || 0);
  while (version < MIGRATIONS.length) {
    conn.exec('BEGIN');
    try {
      conn.exec(MIGRATIONS[version]);
      version += 1;
      conn.exec(`PRAGMA user_version = ${version}`);
      conn.exec('COMMIT');
    } catch (err) {
      conn.exec('ROLLBACK');
      throw new Error(`migration ${version + 1} failed: ${err.message}`);
    }
  }
}

/** Test hook: point at a fresh file and forget the old handle. */
function reset(file) {
  if (handle) {
    try { handle.close(); } catch { /* already closed */ }
  }
  handle = null;
  if (file) config.dbFile = file;
  return db();
}

const all = (sql, ...args) => db().prepare(sql).all(...args);
const get = (sql, ...args) => db().prepare(sql).get(...args);
const run = (sql, ...args) => db().prepare(sql).run(...args);

/** Runs `fn` inside a transaction; nested calls join the outer one. */
function tx(fn) {
  const conn = db();
  if (conn.isTransaction) return fn();
  conn.exec('BEGIN');
  try {
    const out = fn();
    conn.exec('COMMIT');
    return out;
  } catch (err) {
    conn.exec('ROLLBACK');
    throw err;
  }
}

module.exports = { db, reset, all, get, run, tx };
