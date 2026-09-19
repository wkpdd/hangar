'use strict';

const crypto = require('crypto');

const { config } = require('./config');

/** URL-safe random id. Used for account ids, node ids, order numbers. */
function id(bytes = 12) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Subscription token. Long enough that guessing one is not a business risk. */
function subToken() {
  return crypto.randomBytes(24).toString('base64url');
}

/**
 * Proxy credentials are derived, never stored: one account secret in, the same
 * uuid/password out forever. Rotating an account's secret invalidates every
 * node credential at once without touching the nodes.
 */
function deriveUuid(accountSecret) {
  const h = crypto.createHmac('sha256', config.appSecret).update(`uuid:${accountSecret}`).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x40; // version 4
  b[8] = (b[8] & 0x3f) | 0x80; // variant 1
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Shadowsocks / trojan style secret for the same account. */
function derivePassword(accountSecret) {
  return crypto
    .createHmac('sha256', config.appSecret)
    .update(`pass:${accountSecret}`)
    .digest('base64url')
    .slice(0, 22);
}

function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(plain), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

function verifyPassword(plain, stored) {
  if (typeof stored !== 'string') return false;
  const [scheme, saltB64, keyB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, 'base64');
  let got;
  try {
    got = crypto.scryptSync(String(plain), Buffer.from(saltB64, 'base64'), expected.length, {
      N: 16384, r: 8, p: 1,
    });
  } catch {
    return false;
  }
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}

/** Constant-time compare for tokens arriving from the network. */
function tokenEquals(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

module.exports = {
  id, subToken, deriveUuid, derivePassword, hashPassword, verifyPassword, tokenEquals,
};
