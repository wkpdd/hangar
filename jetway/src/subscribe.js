'use strict';

const db = require('./db');
const accounts = require('./accounts');
const nodePool = require('./nodes');
const ids = require('./ids');
const { config } = require('./config');
const { renderUriList } = require('./proxy/render');
const { renderClash } = require('./proxy/clash');
const { renderSingbox } = require('./proxy/singbox');
const { renderSurge } = require('./proxy/surge');

const now = () => Math.floor(Date.now() / 1000);

/**
 * Which body to serve. Clients announce themselves in the User-Agent and each
 * one only understands its own dialect — hand Shadowrocket a Clash YAML and it
 * shows an empty list with no error, which is the single most common "your
 * service is broken" ticket a panel gets.
 */
function formatFor(userAgent, override) {
  const flag = String(override || '').toLowerCase();
  if (flag) {
    if (/clash|meta|mihomo|stash/.test(flag)) return 'clash';
    if (/sing|sfa|sfi|sfm/.test(flag)) return 'singbox';
    if (/surge/.test(flag)) return 'surge';
    if (/shadowrocket|v2ray|quan|base64|sub/.test(flag)) return 'base64';
  }
  const ua = String(userAgent || '').toLowerCase();
  if (/clash|mihomo|meta|stash|flclash/.test(ua)) return 'clash';
  if (/sing-box|sfa|sfi|sfm|sft|karing|hiddify/.test(ua)) return 'singbox';
  if (/surge/.test(ua)) return 'surge';
  if (/shadowrocket|quantumult|loon|v2ray|nekobox|nekoray|v2box|streisand/.test(ua)) return 'base64';
  return 'base64';
}

const CONTENT_TYPE = {
  base64: 'text/plain; charset=utf-8',
  clash: 'text/yaml; charset=utf-8',
  singbox: 'application/json; charset=utf-8',
  surge: 'text/plain; charset=utf-8',
};

/**
 * A node the customer cannot connect through, whose *name* is the message.
 * Clients render the node list verbatim, so this is the only reliable channel
 * for telling someone their plan lapsed — an HTTP error just looks like an
 * outage and generates a support ticket instead of a renewal.
 */
function noticeNode(text) {
  return {
    name: text,
    type: 'trojan',
    host: '127.0.0.1',
    port: 1,
    params: { password: 'expired', tls: true, sni: 'expired.invalid', network: 'tcp' },
  };
}

const NOTICES = {
  'no-plan': ['No active plan — visit the portal to subscribe'],
  expired: ['Subscription expired — renew to restore service'],
  exhausted: ['Data allowance used up — top up or wait for reset'],
  banned: ['Account suspended — contact support'],
  unknown: ['Unknown subscription token'],
};

/**
 * Stamps this customer's own credentials onto nodes we operate.
 *
 * Upstream (resold) nodes are passed through untouched: their credentials
 * belong to the wholesale account, are shared by every customer on them, and
 * cannot be per-user. That is the real ceiling on pure reselling — you cannot
 * meter or revoke one customer without rotating the whole upstream line.
 */
function personalise(node, account) {
  if (node.origin !== 'own') return node;
  const uuid = ids.deriveUuid(account.secret);
  const password = ids.derivePassword(account.secret);
  const params = { ...node.params };
  if (node.type === 'vmess' || node.type === 'vless') params.uuid = uuid;
  else if (node.type === 'tuic') { params.uuid = uuid; params.password = password; }
  else params.password = password;
  return { ...node, params };
}

/** `HK 01` becomes `HK 01 [x2.0]` when the node bills at a multiplier. */
function decorate(node) {
  const rate = Number(node.rate || 1);
  if (rate === 1) return node;
  return { ...node, name: `${node.name} [x${rate.toFixed(1)}]` };
}

/** Clients show this above the node list: used, total and expiry. */
function userInfoHeader(account) {
  const expire = account.expires_at || 0;
  return [
    `upload=${Number(account.used_up || 0)}`,
    `download=${Number(account.used_down || 0)}`,
    `total=${Number(account.quota_bytes || 0)}`,
    `expire=${expire}`,
  ].join('; ');
}

/** Cheap per-token throttle so a looping client cannot hammer the upstream. */
function rateLimited(accountId) {
  if (config.subRateLimit <= 0) return false;
  const since = now() - 3600;
  const row = db.get('SELECT COUNT(*) AS n FROM sub_fetch WHERE account_id = ? AND created_at > ?', accountId, since);
  return Number(row.n || 0) >= config.subRateLimit;
}

function logFetch(accountId, { ip = '', ua = '', format = '' }) {
  db.run(
    'INSERT INTO sub_fetch (account_id, ip, ua, format, created_at) VALUES (?, ?, ?, ?, ?)',
    accountId, String(ip).slice(0, 64), String(ua).slice(0, 200), format, now()
  );
}

/** Distinct source IPs in the last day — what a device limit is really policing. */
function recentDevices(accountId, windowSec = 86400) {
  return db.all(
    'SELECT ip, MAX(created_at) AS last, COUNT(*) AS hits FROM sub_fetch WHERE account_id = ? AND created_at > ? GROUP BY ip ORDER BY last DESC',
    accountId, now() - windowSec
  ).map((r) => ({ ip: r.ip, last: Number(r.last), hits: Number(r.hits) }));
}

/** Nodes grouped by detected region, for the client-side group menus. */
function regionsOf(list) {
  const out = {};
  for (const node of list) {
    if (!node.region) continue;
    (out[node.region] ||= []).push(node.name);
  }
  return out;
}

/**
 * Builds the subscription body for one token.
 *
 * Returns `{ status, format, body, headers }` — always 200-able. The only
 * hard failures are an unknown token and a throttled client.
 */
function build(token, { userAgent = '', flag = '', ip = '' } = {}) {
  let account = accounts.bySubToken(token);
  if (!account) {
    return { status: 404, format: 'base64', body: '', headers: {}, state: 'unknown' };
  }
  if (rateLimited(account.id)) {
    return { status: 429, format: 'base64', body: '', headers: { 'retry-after': '600' }, state: 'throttled' };
  }

  account = accounts.rollTrafficPeriod(account) || account;
  const format = formatFor(userAgent, flag);
  const state = accounts.status(account);

  let list;
  if (state === 'active') {
    list = nodePool.forAccount(account).map((n) => decorate(personalise(n, account)));
    if (!list.length) list = [noticeNode('No nodes available right now — we are on it')];
  } else {
    list = NOTICES[state].map(noticeNode);
  }

  logFetch(account.id, { ip, ua: userAgent, format });

  const render = {
    clash: () => renderClash(list, { siteName: config.siteName, regions: regionsOf(list) }),
    singbox: () => renderSingbox(list, { siteName: config.siteName }),
    surge: () => renderSurge(list, { siteName: config.siteName }),
    base64: () => renderUriList(list),
  };
  const body = render[format]();

  return {
    status: 200,
    format,
    state,
    body,
    account,
    headers: {
      'content-type': CONTENT_TYPE[format],
      'subscription-userinfo': userInfoHeader(account),
      'profile-update-interval': '12',
      'profile-web-page-url': config.siteUrl,
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(config.siteName)}`,
      'cache-control': 'no-store',
    },
  };
}

const urlFor = (account) => `${config.siteUrl}/sub/${account.sub_token}`;

module.exports = {
  build, formatFor, userInfoHeader, personalise, noticeNode,
  recentDevices, regionsOf, urlFor, NOTICES,
};
