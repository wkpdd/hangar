'use strict';

/**
 * Turns whatever an upstream hands you into one node shape:
 *
 *   { name, type, host, port, params }
 *
 * `type` is one of shadowsocks | vmess | vless | trojan | hysteria2 | tuic,
 * and `params` holds only what that transport actually needs. Everything
 * downstream (Clash, sing-box, Shadowrocket) renders from this shape, so a new
 * upstream format costs one parser and nothing else.
 */

const TYPES = ['shadowsocks', 'vmess', 'vless', 'trojan', 'hysteria2', 'tuic'];

/** Tolerant base64: url-safe or standard, padded or not. */
function b64decode(input) {
  const s = String(input).trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  const pad = s.length % 4 === 0 ? s : s + '='.repeat(4 - (s.length % 4));
  return Buffer.from(pad, 'base64').toString('utf8');
}

function looksBase64(text) {
  const s = String(text).trim();
  if (s.length < 8 || /^[a-z0-9+]+:\/\//i.test(s)) return false;
  if (!/^[A-Za-z0-9+/\-_=\s]+$/.test(s)) return false;
  // A base64 blob only counts if it decodes to something with a proxy scheme.
  return /(ss|ssr|vmess|vless|trojan|hysteria2?|hy2|tuic):\/\//i.test(b64decode(s));
}

function decodeName(fragment, fallback) {
  if (!fragment) return fallback;
  try {
    return decodeURIComponent(fragment) || fallback;
  } catch {
    return fragment || fallback;
  }
}

/** `true`/`1`/`yes`/`on` in any of the dialects upstreams use. */
function truthy(v) {
  if (v === undefined || v === null || v === '') return false;
  return /^(1|true|yes|on)$/i.test(String(v));
}

function splitAlpn(v) {
  if (!v) return [];
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

/** Strips the query+fragment and splits `host:port`, IPv6 literals included. */
function hostPort(authority) {
  const m = /^\[(.+)\]:(\d+)$/.exec(authority) || /^([^:]+):(\d+)$/.exec(authority);
  if (!m) return null;
  return { host: m[1], port: Number(m[2]) };
}

// ------------------------------------------------------------ per-scheme

function parseShadowsocks(uri) {
  const rest = uri.slice('ss://'.length);
  const hashAt = rest.indexOf('#');
  const name = hashAt === -1 ? '' : decodeName(rest.slice(hashAt + 1), '');
  let body = hashAt === -1 ? rest : rest.slice(0, hashAt);

  let query = '';
  const qAt = body.indexOf('?');
  if (qAt !== -1) {
    query = body.slice(qAt + 1);
    body = body.slice(0, qAt);
  }

  let cipher; let password; let host; let port;
  const atAt = body.lastIndexOf('@');
  if (atAt !== -1) {
    // SIP002: ss://base64(method:password)@host:port  (userinfo may be plain)
    const userinfo = body.slice(0, atAt);
    const hp = hostPort(body.slice(atAt + 1));
    if (!hp) return null;
    ({ host, port } = hp);
    const decoded = userinfo.includes(':') ? decodeURIComponent(userinfo) : b64decode(userinfo);
    const sep = decoded.indexOf(':');
    if (sep === -1) return null;
    cipher = decoded.slice(0, sep);
    password = decoded.slice(sep + 1);
  } else {
    // Legacy: ss://base64(method:password@host:port)
    const decoded = b64decode(body);
    const at = decoded.lastIndexOf('@');
    if (at === -1) return null;
    const creds = decoded.slice(0, at);
    const hp = hostPort(decoded.slice(at + 1));
    if (!hp) return null;
    ({ host, port } = hp);
    const sep = creds.indexOf(':');
    if (sep === -1) return null;
    cipher = creds.slice(0, sep);
    password = creds.slice(sep + 1);
  }

  const params = { cipher, password };
  const q = new URLSearchParams(query);
  const plugin = q.get('plugin');
  if (plugin) {
    const [pluginName, ...opts] = plugin.split(';');
    params.plugin = pluginName;
    params.pluginOpts = opts.join(';');
  }
  return { name: name || `${host}:${port}`, type: 'shadowsocks', host, port, params };
}

function parseVmess(uri) {
  const raw = uri.slice('vmess://'.length);
  let json;
  try {
    json = JSON.parse(b64decode(raw));
  } catch {
    return null;
  }
  const port = Number(json.port);
  if (!json.add || !port) return null;
  const tls = String(json.tls || '') === 'tls' || truthy(json.tls);
  return {
    name: String(json.ps || `${json.add}:${port}`),
    type: 'vmess',
    host: String(json.add),
    port,
    params: {
      uuid: String(json.id || ''),
      alterId: Number(json.aid || 0),
      cipher: String(json.scy || 'auto'),
      network: String(json.net || 'tcp'),
      headerType: String(json.type || 'none'),
      wsHost: String(json.host || ''),
      path: String(json.path || ''),
      tls,
      sni: String(json.sni || json.host || ''),
      alpn: splitAlpn(json.alpn),
      fingerprint: String(json.fp || ''),
      allowInsecure: truthy(json.allowInsecure ?? json.verify_cert === false),
    },
  };
}

/** vless:// and trojan:// share a URL layout and almost all of their query keys. */
function parseUrlish(uri, type) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  const port = Number(u.port);
  if (!u.hostname || !port) return null;
  const q = u.searchParams;
  const security = q.get('security') || (type === 'trojan' ? 'tls' : 'none');
  const params = {
    network: q.get('type') || 'tcp',
    headerType: q.get('headerType') || 'none',
    wsHost: q.get('host') || '',
    path: q.get('path') || '',
    serviceName: q.get('serviceName') || '',
    tls: security === 'tls' || security === 'reality' || security === 'xtls',
    reality: security === 'reality',
    sni: q.get('sni') || q.get('peer') || '',
    alpn: splitAlpn(q.get('alpn')),
    fingerprint: q.get('fp') || '',
    publicKey: q.get('pbk') || '',
    shortId: q.get('sid') || '',
    spiderX: q.get('spx') || '',
    flow: q.get('flow') || '',
    allowInsecure: truthy(q.get('allowInsecure') || q.get('insecure')),
  };
  if (type === 'vless') {
    params.uuid = decodeURIComponent(u.username || '');
  } else {
    params.password = decodeURIComponent(u.username || '');
  }
  return {
    name: decodeName(u.hash.slice(1), `${u.hostname}:${port}`),
    type,
    host: u.hostname,
    port,
    params,
  };
}

function parseHysteria2(uri) {
  const normalized = uri.replace(/^hy2:\/\//i, 'hysteria2://');
  let u;
  try {
    u = new URL(normalized);
  } catch {
    return null;
  }
  const port = Number(u.port || 443);
  if (!u.hostname) return null;
  const q = u.searchParams;
  return {
    name: decodeName(u.hash.slice(1), `${u.hostname}:${port}`),
    type: 'hysteria2',
    host: u.hostname,
    port,
    params: {
      password: decodeURIComponent(u.password ? `${u.username}:${u.password}` : u.username || ''),
      sni: q.get('sni') || q.get('peer') || '',
      allowInsecure: truthy(q.get('insecure')),
      obfs: q.get('obfs') || '',
      obfsPassword: q.get('obfs-password') || '',
      upMbps: Number(q.get('up') || 0) || 0,
      downMbps: Number(q.get('down') || 0) || 0,
      alpn: splitAlpn(q.get('alpn')),
    },
  };
}

function parseTuic(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  const port = Number(u.port);
  if (!u.hostname || !port) return null;
  const q = u.searchParams;
  return {
    name: decodeName(u.hash.slice(1), `${u.hostname}:${port}`),
    type: 'tuic',
    host: u.hostname,
    port,
    params: {
      uuid: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
      sni: q.get('sni') || '',
      alpn: splitAlpn(q.get('alpn')),
      congestion: q.get('congestion_control') || q.get('congestion') || 'bbr',
      udpRelayMode: q.get('udp_relay_mode') || 'native',
      allowInsecure: truthy(q.get('allow_insecure') || q.get('insecure')),
    },
  };
}

/**
 * Parses one proxy URI. Returns null for anything unrecognised or malformed —
 * upstream lists routinely carry a stray ad line or an ssr:// node we cannot
 * speak, and one bad line must never cost the other ninety-nine.
 */
function parseUri(uri) {
  const s = String(uri || '').trim();
  if (!s) return null;
  try {
    if (/^ss:\/\//i.test(s)) return parseShadowsocks(s);
    if (/^vmess:\/\//i.test(s)) return parseVmess(s);
    if (/^vless:\/\//i.test(s)) return parseUrlish(s, 'vless');
    if (/^trojan:\/\//i.test(s)) return parseUrlish(s, 'trojan');
    if (/^(hysteria2|hy2):\/\//i.test(s)) return parseHysteria2(s);
    if (/^tuic:\/\//i.test(s)) return parseTuic(s);
  } catch {
    return null;
  }
  return null;
}

module.exports = { parseUri, b64decode, looksBase64, truthy, splitAlpn, hostPort, TYPES };
