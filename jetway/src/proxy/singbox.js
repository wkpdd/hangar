'use strict';

/** Node model → one sing-box outbound. */
function toOutbound(node) {
  const { name, type, host, port, params: p = {} } = node;
  const base = { type, tag: name, server: host, server_port: port };

  const tls = () => {
    if (!p.tls) return {};
    const out = { enabled: true };
    if (p.sni) out.server_name = p.sni;
    if (p.allowInsecure) out.insecure = true;
    if (p.alpn && p.alpn.length) out.alpn = p.alpn;
    if (p.fingerprint) out.utls = { enabled: true, fingerprint: p.fingerprint };
    if (p.reality && p.publicKey) {
      out.reality = { enabled: true, public_key: p.publicKey, ...(p.shortId ? { short_id: p.shortId } : {}) };
    }
    return { tls: out };
  };

  const transport = () => {
    if (p.network === 'ws' || p.network === 'httpupgrade') {
      return {
        transport: {
          type: p.network,
          path: p.path || '/',
          ...(p.wsHost ? { headers: { Host: p.wsHost } } : {}),
        },
      };
    }
    if (p.network === 'grpc' && p.serviceName) {
      return { transport: { type: 'grpc', service_name: p.serviceName } };
    }
    return {};
  };

  if (type === 'shadowsocks') return { ...base, method: p.cipher, password: p.password };
  if (type === 'vmess') {
    return { ...base, uuid: p.uuid, security: p.cipher || 'auto', alter_id: p.alterId || 0, ...tls(), ...transport() };
  }
  if (type === 'vless') {
    return { ...base, uuid: p.uuid, ...(p.flow ? { flow: p.flow } : {}), ...tls(), ...transport() };
  }
  if (type === 'trojan') return { ...base, password: p.password, ...tls(), ...transport() };
  if (type === 'hysteria2') {
    const out = { ...base, password: p.password, ...tls() };
    if (p.obfs) out.obfs = { type: p.obfs, password: p.obfsPassword || '' };
    if (p.upMbps) out.up_mbps = p.upMbps;
    if (p.downMbps) out.down_mbps = p.downMbps;
    return out;
  }
  if (type === 'tuic') {
    return {
      ...base, uuid: p.uuid, password: p.password,
      congestion_control: p.congestion || 'bbr',
      udp_relay_mode: p.udpRelayMode || 'native',
      ...tls(),
    };
  }
  return null;
}

/** A complete sing-box 1.9+ config with a selector, a urltest and CN bypass. */
function renderSingbox(nodes, { siteName = 'Jetway' } = {}) {
  const outbounds = nodes.map(toOutbound).filter(Boolean);
  const tags = outbounds.map((o) => o.tag);

  const doc = {
    log: { level: 'info', timestamp: true },
    dns: {
      servers: [
        { tag: 'remote', address: 'https://1.1.1.1/dns-query', detour: siteName },
        { tag: 'local', address: 'https://223.5.5.5/dns-query', detour: 'direct' },
      ],
      rules: [{ rule_set: 'geosite-cn', server: 'local' }],
      final: 'remote',
      strategy: 'ipv4_only',
    },
    inbounds: [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 2080 }],
    outbounds: [
      { type: 'selector', tag: siteName, outbounds: ['auto', ...tags], default: 'auto' },
      { type: 'urltest', tag: 'auto', outbounds: tags, url: 'http://www.gstatic.com/generate_204', interval: '5m' },
      ...outbounds,
      { type: 'direct', tag: 'direct' },
      { type: 'block', tag: 'block' },
    ],
    route: {
      rules: [
        { action: 'sniff' },
        { protocol: 'dns', action: 'hijack-dns' },
        { ip_is_private: true, outbound: 'direct' },
        { rule_set: ['geosite-cn', 'geoip-cn'], outbound: 'direct' },
      ],
      rule_set: [
        { type: 'remote', tag: 'geosite-cn', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geosite/rule-set/geosite-cn.srs' },
        { type: 'remote', tag: 'geoip-cn', format: 'binary', url: 'https://raw.githubusercontent.com/SagerNet/sing-geoip/rule-set/geoip-cn.srs' },
      ],
      final: siteName,
      auto_detect_interface: true,
    },
  };

  return JSON.stringify(doc, null, 2);
}

module.exports = { renderSingbox, toOutbound };
