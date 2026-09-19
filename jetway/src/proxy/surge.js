'use strict';

/**
 * Surge speaks neither base64 URI lists nor Clash YAML — it wants its own ini.
 * Without this, a Surge customer gets a body their client accepts and then
 * shows as empty, which reads as "your service is broken" and arrives as a
 * support ticket. Surge has no VLESS support at all, so those nodes are
 * skipped with a comment rather than dropped in silence.
 */

/** Surge separates fields with commas, so a name may not contain one. */
const clean = (name) => String(name).replace(/[,=]/g, ' ').trim();

function opts(pairs) {
  return Object.entries(pairs)
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false)
    .map(([k, v]) => `${k}=${v === true ? 'true' : v}`);
}

function transportOpts(p) {
  if (p.network === 'ws') {
    return {
      ws: true,
      'ws-path': p.path || '/',
      'ws-headers': p.wsHost ? `Host:${p.wsHost}` : undefined,
    };
  }
  return {};
}

function tlsOpts(p) {
  return {
    tls: p.tls ? true : undefined,
    sni: p.sni || undefined,
    'skip-cert-verify': p.allowInsecure ? true : undefined,
  };
}

/** One `[Proxy]` line, or null when Surge cannot express this node. */
function toSurgeProxy(node) {
  const { name, type, host, port, params: p = {} } = node;
  const head = `${clean(name)} = `;

  if (type === 'shadowsocks') {
    return head + ['ss', host, port, ...opts({
      'encrypt-method': p.cipher,
      password: p.password,
      'udp-relay': true,
    })].join(', ');
  }
  if (type === 'vmess') {
    return head + ['vmess', host, port, ...opts({
      username: p.uuid,
      ...transportOpts(p),
      ...tlsOpts(p),
      'vmess-aead': true,
    })].join(', ');
  }
  if (type === 'trojan') {
    return head + ['trojan', host, port, ...opts({
      password: p.password,
      ...transportOpts(p),
      ...tlsOpts(p),
      'udp-relay': true,
    })].join(', ');
  }
  if (type === 'hysteria2') {
    return head + ['hysteria2', host, port, ...opts({
      password: p.password,
      sni: p.sni || undefined,
      'skip-cert-verify': p.allowInsecure ? true : undefined,
      'download-bandwidth': p.downMbps || undefined,
    })].join(', ');
  }
  if (type === 'tuic') {
    return head + ['tuic', host, port, ...opts({
      uuid: p.uuid,
      password: p.password,
      sni: p.sni || undefined,
      alpn: (p.alpn && p.alpn.length) ? p.alpn[0] : undefined,
      'skip-cert-verify': p.allowInsecure ? true : undefined,
    })].join(', ');
  }
  return null; // vless and anything newer than this file
}

function renderSurge(nodes, { siteName = 'Jetway' } = {}) {
  const lines = [];
  const names = [];
  const skipped = [];

  for (const node of nodes) {
    const line = toSurgeProxy(node);
    if (line) {
      lines.push(line);
      names.push(clean(node.name));
    } else {
      skipped.push(`${clean(node.name)} (${node.type})`);
    }
  }

  const out = [
    `#!name=${siteName}`,
    `# ${siteName} subscription`,
  ];
  if (skipped.length) {
    out.push(`# Not shown — Surge cannot use these: ${skipped.join(', ')}`);
  }
  out.push(
    '',
    '[General]',
    'dns-server = 223.5.5.5, 119.29.29.29',
    'skip-proxy = 127.0.0.1, localhost, *.local',
    '',
    '[Proxy]',
    ...lines,
    '',
    '[Proxy Group]',
    `${siteName} = select, AUTO, ${names.join(', ')}`,
    `AUTO = url-test, ${names.join(', ')}, url = http://www.gstatic.com/generate_204, interval = 300`,
    '',
    '[Rule]',
    'GEOIP,CN,DIRECT',
    `FINAL,${siteName}`,
    '',
  );
  return out.join('\n');
}

module.exports = { renderSurge, toSurgeProxy };
