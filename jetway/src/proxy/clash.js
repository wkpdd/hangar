'use strict';

const yaml = require('./yaml');

/** Node model → one `proxies:` entry for Clash.Meta / mihomo. */
function toClashProxy(node) {
  const { name, type, host, port, params: p = {} } = node;
  const base = { name, server: host, port, udp: true };

  const transport = () => {
    const out = {};
    if (p.network && p.network !== 'tcp') out.network = p.network;
    if (p.network === 'ws' || p.network === 'httpupgrade') {
      out['ws-opts'] = { path: p.path || '/', ...(p.wsHost ? { headers: { Host: p.wsHost } } : {}) };
    } else if (p.network === 'grpc' && p.serviceName) {
      out['grpc-opts'] = { 'grpc-service-name': p.serviceName };
    }
    return out;
  };

  const tls = () => {
    const out = {};
    if (p.tls) out.tls = true;
    if (p.sni) out.servername = p.sni;
    if (p.allowInsecure) out['skip-cert-verify'] = true;
    if (p.fingerprint) out['client-fingerprint'] = p.fingerprint;
    if (p.alpn && p.alpn.length) out.alpn = p.alpn;
    return out;
  };

  if (type === 'shadowsocks') {
    const out = { ...base, type: 'ss', cipher: p.cipher, password: p.password };
    if (p.plugin) {
      out.plugin = p.plugin;
      out['plugin-opts'] = Object.fromEntries(
        String(p.pluginOpts || '').split(';').filter(Boolean).map((kv) => {
          const i = kv.indexOf('=');
          return i === -1 ? [kv, true] : [kv.slice(0, i), kv.slice(i + 1)];
        })
      );
    }
    return out;
  }

  if (type === 'vmess') {
    return {
      ...base, type: 'vmess', uuid: p.uuid, alterId: p.alterId || 0,
      cipher: p.cipher && p.cipher !== 'none' ? p.cipher : 'auto',
      ...tls(), ...transport(),
    };
  }

  if (type === 'vless') {
    const out = { ...base, type: 'vless', uuid: p.uuid, ...tls(), ...transport() };
    if (p.flow) out.flow = p.flow;
    if (p.reality && p.publicKey) {
      out.tls = true;
      out['reality-opts'] = { 'public-key': p.publicKey, ...(p.shortId ? { 'short-id': p.shortId } : {}) };
    }
    return out;
  }

  if (type === 'trojan') {
    const out = { ...base, type: 'trojan', password: p.password, ...tls(), ...transport() };
    delete out.servername;
    if (p.sni) out.sni = p.sni;
    return out;
  }

  if (type === 'hysteria2') {
    const out = { ...base, type: 'hysteria2', password: p.password };
    if (p.sni) out.sni = p.sni;
    if (p.allowInsecure) out['skip-cert-verify'] = true;
    if (p.obfs) { out.obfs = p.obfs; if (p.obfsPassword) out['obfs-password'] = p.obfsPassword; }
    if (p.upMbps) out.up = `${p.upMbps} Mbps`;
    if (p.downMbps) out.down = `${p.downMbps} Mbps`;
    if (p.alpn && p.alpn.length) out.alpn = p.alpn;
    return out;
  }

  if (type === 'tuic') {
    const out = { ...base, type: 'tuic', uuid: p.uuid, password: p.password, 'congestion-controller': p.congestion || 'bbr', 'udp-relay-mode': p.udpRelayMode || 'native' };
    if (p.sni) out.sni = p.sni;
    if (p.allowInsecure) out['skip-cert-verify'] = true;
    if (p.alpn && p.alpn.length) out.alpn = p.alpn;
    return out;
  }

  return null;
}

const DEFAULT_RULES = [
  'GEOIP,LAN,DIRECT,no-resolve',
  'GEOIP,CN,DIRECT',
  'MATCH,PROXY',
];

/**
 * A complete Clash.Meta config. Groups are built per region prefix so a
 * fifty-node list still lands as something a customer can navigate: one
 * auto-select over everything, then one urltest per region we can detect.
 */
function renderClash(nodes, { siteName = 'Jetway', rules = DEFAULT_RULES, regions = {} } = {}) {
  const proxies = nodes.map(toClashProxy).filter(Boolean);
  const names = proxies.map((p) => p.name);

  const groups = [
    { name: 'PROXY', type: 'select', proxies: ['AUTO', ...Object.keys(regions), ...names].filter(Boolean) },
    { name: 'AUTO', type: 'url-test', proxies: names, url: 'http://www.gstatic.com/generate_204', interval: 300, tolerance: 50 },
  ];
  for (const [region, members] of Object.entries(regions)) {
    if (!members.length) continue;
    groups.push({ name: region, type: 'url-test', proxies: members, url: 'http://www.gstatic.com/generate_204', interval: 300, tolerance: 50 });
  }

  const doc = {
    'mixed-port': 7890,
    'allow-lan': false,
    mode: 'rule',
    'log-level': 'info',
    'external-controller': '127.0.0.1:9090',
    dns: {
      enable: true,
      ipv6: false,
      'enhanced-mode': 'fake-ip',
      'fake-ip-range': '198.18.0.1/16',
      nameserver: ['223.5.5.5', '119.29.29.29'],
      fallback: ['https://1.1.1.1/dns-query', 'https://dns.google/dns-query'],
    },
    proxies,
    'proxy-groups': groups,
    rules,
  };

  return `# ${siteName} subscription\n${yaml.stringify(doc)}`;
}

module.exports = { renderClash, toClashProxy, DEFAULT_RULES };
