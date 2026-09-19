'use strict';

const db = require('../db');
const ids = require('../ids');
const accounts = require('../accounts');
const { config } = require('../config');
const { parseCookies } = require('./router');

const COOKIE = 'jw_session';
const now = () => Math.floor(Date.now() / 1000);

function startSession(accountId) {
  const token = ids.id(32);
  db.run('INSERT INTO sessions (token, account_id, expires_at) VALUES (?, ?, ?)',
    token, accountId, now() + config.sessionTtlSec);
  return token;
}

function endSession(token) {
  if (token) db.run('DELETE FROM sessions WHERE token = ?', token);
}

/** The account behind a request's cookie, or null. Expired rows are swept here. */
function currentAccount(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const row = db.get('SELECT account_id, expires_at FROM sessions WHERE token = ?', token);
  if (!row) return null;
  if (row.expires_at < now()) {
    endSession(token);
    return null;
  }
  return accounts.byId(row.account_id);
}

function cookieHeader(token, { clear = false, secure = config.siteUrl.startsWith('https://') } = {}) {
  const bits = [
    `${COOKIE}=${clear ? '' : token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : `Max-Age=${config.sessionTtlSec}`,
  ];
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

function requireUser(req) {
  const account = currentAccount(req);
  if (!account) throw Object.assign(new Error('sign in first'), { status: 401 });
  if (account.banned) throw Object.assign(new Error('account suspended'), { status: 403 });
  return account;
}

function requireAdmin(req) {
  const account = requireUser(req);
  if (account.role !== 'admin') throw Object.assign(new Error('admins only'), { status: 403 });
  return account;
}

/** Node agents authenticate with one shared token, compared in constant time. */
function requireAgent(url) {
  const token = url.searchParams.get('token') || '';
  if (!ids.tokenEquals(token, config.agentToken)) {
    throw Object.assign(new Error('bad agent token'), { status: 401 });
  }
}

module.exports = { COOKIE, startSession, endSession, currentAccount, cookieHeader, requireUser, requireAdmin, requireAgent };
