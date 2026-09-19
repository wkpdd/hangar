'use strict';

/** Node model → proxy URI, the format Shadowrocket / v2rayN / Quantumult read. */

function q(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : '';
}

/** IPv6 literals need brackets in an authority. */
function authority(host, port) {
  return `${host.includes(':') ? `[${host}]` : host}:${port}`;
}

function tlsQuery(p) {
  return {
    security: p.reality ? 'reality' : (p.tls ? 'tls' : 'none'),
    sni: p.sni || undefined,
    alpn: (p.alpn && p.alpn.length) ? p.alpn.join(',') : undefined,
    fp: p.fingerprint || undefined,
    pbk: p.publicKey || undefined,
    sid: p.shortId || undefined,
    spx: p.spiderX || undefined,
    allowInsecure: p.allowInsecure ? 1 : undefined,
  };
}

function transportQuery(p) {
  const out = { type: p.network || 'tcp' };
  if (p.network === 'ws' || p.network === 'httpupgrade') {
    out.path = p.path || '/';
    out.host = p.wsHost || undefined;
  } else if (p.network === 'grpc') {
    out.serviceName = p.serviceName || undefined;
  } else if (p.headerType && p.headerType !== 'none') {
    out.headerType = p.headerType;
    out.host = p.wsHost || undefined;
    out.path = p.path || undefined;
  }
  return out;
}

function renderUri(node) {
  const { type, host, port, params: p = {}, name } = node;
  const tag = `#${encodeURIComponent(name || `${host}:${port}`)}`;

  if (type === 'shadowsocks') {
    const userinfo = Buffer.from(`${p.cipher}:${p.password}`).toString('base64url');
    const extra = p.plugin ? q({ plugin: [p.plugin, p.pluginOpts].filter(Boolean).join(';') }) : '';
    return `ss://${userinfo}@${authority(host, port)}${extra}${tag}`;
  }

  if (type === 'vmess') {
    const json = {
      v: '2',
      ps: name || `${host}:${port}`,
      add: host,
      port: String(port),
      id: p.uuid,
      aid: String(p.alterId || 0),
      scy: p.cipher || 'auto',
      net: p.network || 'tcp',
      type: p.headerType || 'none',
      host: p.wsHost || '',
      path: p.path || '',
      tls: p.tls ? 'tls' : '',
      sni: p.sni || '',
      alpn: (p.alpn || []).join(','),
      fp: p.fingerprint || '',
    };
    return `vmess://${Buffer.from(JSON.stringify(json)).toString('base64')}`;
  }

  if (type === 'vless') {
    const query = q({
      encryption: 'none',
      flow: p.flow || undefined,
      ...tlsQuery(p),
      ...transportQuery(p),
    });
    return `vless://${encodeURIComponent(p.uuid)}@${authority(host, port)}${query}${tag}`;
  }

  if (type === 'trojan') {
    const query = q({ ...tlsQuery(p), ...transportQuery(p) });
    return `trojan://${encodeURIComponent(p.password)}@${authority(host, port)}${query}${tag}`;
  }

  if (type === 'hysteria2') {
    const query = q({
      sni: p.sni || undefined,
      insecure: p.allowInsecure ? 1 : undefined,
      obfs: p.obfs || undefined,
      'obfs-password': p.obfsPassword || undefined,
      up: p.upMbps || undefined,
      down: p.downMbps || undefined,
      alpn: (p.alpn && p.alpn.length) ? p.alpn.join(',') : undefined,
    });
    return `hysteria2://${encodeURIComponent(p.password)}@${authority(host, port)}${query}${tag}`;
  }

  if (type === 'tuic') {
    const query = q({
      sni: p.sni || undefined,
      alpn: (p.alpn && p.alpn.length) ? p.alpn.join(',') : undefined,
      congestion_control: p.congestion || undefined,
      udp_relay_mode: p.udpRelayMode || undefined,
      allow_insecure: p.allowInsecure ? 1 : undefined,
    });
    const creds = `${encodeURIComponent(p.uuid)}:${encodeURIComponent(p.password || '')}`;
    return `tuic://${creds}@${authority(host, port)}${query}${tag}`;
  }

  return null;
}

/** The whole subscription body Shadowrocket and v2rayN expect: base64 of a URI list. */
function renderUriList(nodes, { base64 = true } = {}) {
  const body = nodes.map(renderUri).filter(Boolean).join('\n');
  return base64 ? Buffer.from(body).toString('base64') : body;
}

module.exports = { renderUri, renderUriList };
