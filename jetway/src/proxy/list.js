'use strict';

const { parseUri, b64decode, looksBase64, splitAlpn } = require('./parse');
const yaml = require('./yaml');

/** Clash type names → ours. */
const CLASH_TYPES = {
  ss: 'shadowsocks',
  shadowsocks: 'shadowsocks',
  vmess: 'vmess',
  vless: 'vless',
  trojan: 'trojan',
  hysteria2: 'hysteria2',
  hy2: 'hysteria2',
  tuic: 'tuic',
};

function wsBits(p) {
  const ws = p['ws-opts'] || {};
  const headers = ws.headers || {};
  return {
    path: ws.path || p['ws-path'] || '',
    wsHost: headers.Host || headers.host || p['ws-headers']?.Host || '',
  };
}

/** One Clash `proxies:` entry → our node shape, or null if we cannot speak it. */
function fromClashProxy(p) {
  if (!p || typeof p !== 'object') return null;
  const type = CLASH_TYPES[String(p.type || '').toLowerCase()];
  const port = Number(p.port);
  if (!type || !p.server || !port) return null;

  const tls = p.tls === true || type === 'trojan' || type === 'hysteria2' || type === 'tuic';
  const common = {
    network: p.network || 'tcp',
    headerType: 'none',
    tls,
    sni: p.sni || p.servername || '',
    alpn: Array.isArray(p.alpn) ? p.alpn : splitAlpn(p.alpn),
    fingerprint: p['client-fingerprint'] || '',
    allowInsecure: p['skip-cert-verify'] === true,
    serviceName: p['grpc-opts']?.['grpc-service-name'] || '',
    ...wsBits(p),
  };

  let params;
  if (type === 'shadowsocks') {
    params = { cipher: p.cipher || 'aes-256-gcm', password: String(p.password ?? '') };
    if (p.plugin) {
      params.plugin = p.plugin;
      const o = p['plugin-opts'] || {};
      params.pluginOpts = Object.entries(o).map(([k, v]) => `${k}=${v}`).join(';');
    }
  } else if (type === 'vmess') {
    params = { ...common, uuid: String(p.uuid || ''), alterId: Number(p.alterId || 0), cipher: p.cipher || 'auto' };
  } else if (type === 'vless') {
    const reality = p['reality-opts'] || {};
    params = {
      ...common,
      uuid: String(p.uuid || ''),
      flow: p.flow || '',
      reality: Boolean(reality['public-key']),
      publicKey: reality['public-key'] || '',
      shortId: reality['short-id'] || '',
    };
  } else if (type === 'trojan') {
    params = { ...common, password: String(p.password ?? ''), sni: p.sni || p.servername || '' };
  } else if (type === 'hysteria2') {
    params = {
      ...common,
      password: String(p.password ?? p.auth ?? ''),
      obfs: p.obfs || '',
      obfsPassword: p['obfs-password'] || '',
      upMbps: Number(p.up || 0) || 0,
      downMbps: Number(p.down || 0) || 0,
    };
  } else {
    params = {
      ...common,
      uuid: String(p.uuid || ''),
      password: String(p.password ?? ''),
      congestion: p['congestion-controller'] || 'bbr',
      udpRelayMode: p['udp-relay-mode'] || 'native',
    };
  }

  return { name: String(p.name || `${p.server}:${port}`), type, host: String(p.server), port, params };
}

/** Pulls `outbounds` out of a sing-box config an upstream might hand back. */
function fromSingbox(doc) {
  const out = [];
  for (const o of doc.outbounds || []) {
    const type = CLASH_TYPES[String(o.type || '').toLowerCase()];
    if (!type || !o.server || !o.server_port) continue;
    const tlsOpts = o.tls || {};
    const transport = o.transport || {};
    const common = {
      network: transport.type || 'tcp',
      headerType: 'none',
      path: transport.path || '',
      wsHost: transport.headers?.Host || '',
      serviceName: transport.service_name || '',
      tls: Boolean(tlsOpts.enabled) || type === 'hysteria2' || type === 'tuic',
      sni: tlsOpts.server_name || '',
      alpn: Array.isArray(tlsOpts.alpn) ? tlsOpts.alpn : [],
      fingerprint: tlsOpts.utls?.fingerprint || '',
      allowInsecure: Boolean(tlsOpts.insecure),
      reality: Boolean(tlsOpts.reality?.enabled),
      publicKey: tlsOpts.reality?.public_key || '',
      shortId: tlsOpts.reality?.short_id || '',
    };
    const params = type === 'shadowsocks'
      ? { cipher: o.method || 'aes-256-gcm', password: String(o.password ?? '') }
      : { ...common, uuid: o.uuid || '', password: String(o.password ?? ''), flow: o.flow || '', alterId: Number(o.alter_id || 0), cipher: o.security || 'auto' };
    out.push({ name: String(o.tag || `${o.server}:${o.server_port}`), type, host: String(o.server), port: Number(o.server_port), params });
  }
  return out;
}

/**
 * Accepts every shape a wholesale subscription arrives in — a base64 blob, a
 * plain list of proxy URIs, a Clash YAML config, or a sing-box JSON config —
 * and returns `{ format, nodes, skipped }`. `skipped` counts lines we could
 * not parse, which is the number worth showing an operator when an import
 * looks thinner than the upstream's advertised node count.
 */
function parseSubscription(text) {
  let body = String(text || '').trim();
  if (!body) return { format: 'empty', nodes: [], skipped: 0 };

  if (looksBase64(body)) body = b64decode(body).trim();

  if (body.startsWith('{')) {
    try {
      const doc = JSON.parse(body);
      if (Array.isArray(doc.outbounds)) return { format: 'singbox', nodes: fromSingbox(doc), skipped: 0 };
    } catch { /* fall through to the line scanner */ }
  }

  if (/^\s*(proxies|port|mixed-port|mode|proxy-groups)\s*:/m.test(body)) {
    let doc;
    try {
      doc = yaml.load(body);
    } catch {
      doc = null;
    }
    if (doc && Array.isArray(doc.proxies)) {
      const nodes = [];
      let skipped = 0;
      for (const p of doc.proxies) {
        const n = fromClashProxy(p);
        if (n) nodes.push(n); else skipped += 1;
      }
      return { format: 'clash', nodes, skipped };
    }
  }

  const nodes = [];
  let skipped = 0;
  for (const line of body.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    const n = parseUri(s);
    if (n) nodes.push(n); else skipped += 1;
  }
  return { format: 'uri-list', nodes, skipped };
}

module.exports = { parseSubscription, fromClashProxy, fromSingbox };
