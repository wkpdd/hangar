'use strict';

const test = require('node:test');
const assert = require('node:assert');

require('./helpers').bootstrap('proxy');

const { parseUri } = require('../src/proxy/parse');
const { parseSubscription } = require('../src/proxy/list');
const { renderUri, renderUriList } = require('../src/proxy/render');
const { renderClash } = require('../src/proxy/clash');
const { renderSingbox } = require('../src/proxy/singbox');
const { renderSurge } = require('../src/proxy/surge');
const yaml = require('../src/proxy/yaml');

const SS = `ss://${Buffer.from('aes-256-gcm:pw123').toString('base64url')}@1.2.3.4:8388#Tokyo%20A`;
const SS_LEGACY = `ss://${Buffer.from('chacha20-ietf-poly1305:pw@5.6.7.8:443').toString('base64')}#Legacy`;
const VMESS = `vmess://${Buffer.from(JSON.stringify({
  v: '2', ps: 'HK 01', add: 'hk.example.com', port: '443', id: 'b831381d-6324-4d53-ad4f-8cda48b30811',
  aid: '0', net: 'ws', path: '/ray', host: 'hk.example.com', tls: 'tls',
})).toString('base64')}`;
const VLESS = 'vless://b831381d-6324-4d53-ad4f-8cda48b30811@v.example.com:443?encryption=none&security=reality&sni=www.apple.com&fp=chrome&pbk=abc&sid=ff&type=tcp&flow=xtls-rprx-vision#Reality';
const TROJAN = 'trojan://passw0rd@tj.example.com:443?sni=tj.example.com&type=ws&path=%2Ftr#Trojan';
const HY2 = 'hysteria2://secret@hy.example.com:8443?sni=hy.example.com&insecure=1&obfs=salamander&obfs-password=xyz#HY2';
const TUIC = 'tuic://uuid-1:pw@tu.example.com:443?alpn=h3&congestion_control=bbr#TUIC';

const ALL = [SS, SS_LEGACY, VMESS, VLESS, TROJAN, HY2, TUIC];

test('parses every scheme we claim to support', () => {
  const types = ALL.map((u) => parseUri(u).type);
  assert.deepStrictEqual(types, [
    'shadowsocks', 'shadowsocks', 'vmess', 'vless', 'trojan', 'hysteria2', 'tuic',
  ]);
  const ss = parseUri(SS);
  assert.strictEqual(ss.name, 'Tokyo A');
  assert.strictEqual(ss.params.cipher, 'aes-256-gcm');
  assert.strictEqual(ss.params.password, 'pw123');
  assert.strictEqual(parseUri(SS_LEGACY).host, '5.6.7.8');
});

test('render(parse(x)) is stable for every scheme', () => {
  for (const uri of ALL) {
    const once = parseUri(uri);
    const twice = parseUri(renderUri(once));
    assert.deepStrictEqual(twice, once, `unstable round trip for ${uri.slice(0, 24)}`);
  }
});

test('rejects junk without throwing', () => {
  for (const junk of ['', '   ', 'ssr://legacy', 'not a uri', 'vmess://!!!notbase64', 'ss://@', null]) {
    assert.strictEqual(parseUri(junk), null);
  }
});

test('reads a plain list, a base64 list, clash yaml and sing-box json', () => {
  const plain = parseSubscription(ALL.join('\n'));
  assert.strictEqual(plain.format, 'uri-list');
  assert.strictEqual(plain.nodes.length, 7);

  const wrapped = parseSubscription(Buffer.from(ALL.join('\n')).toString('base64'));
  assert.deepStrictEqual(wrapped.nodes, plain.nodes);

  const clash = parseSubscription(renderClash(plain.nodes));
  assert.strictEqual(clash.format, 'clash');
  assert.deepStrictEqual(clash.nodes.map((n) => n.name), plain.nodes.map((n) => n.name));

  const sb = parseSubscription(renderSingbox(plain.nodes));
  assert.strictEqual(sb.format, 'singbox');
  assert.deepStrictEqual(sb.nodes.map((n) => n.type), plain.nodes.map((n) => n.type));
});

test('one bad line does not lose the good ones', () => {
  const mixed = [SS, 'ssr://nope', '', 'advertisement text', TROJAN].join('\n');
  const out = parseSubscription(mixed);
  assert.strictEqual(out.nodes.length, 2);
  assert.strictEqual(out.skipped, 2);
});

test('clash output carries credentials and transport intact', () => {
  const nodes = [parseUri(VMESS), parseUri(HY2)];
  const doc = yaml.parse(renderClash(nodes));
  const vmess = doc.proxies[0];
  assert.strictEqual(vmess.type, 'vmess');
  assert.strictEqual(vmess.uuid, 'b831381d-6324-4d53-ad4f-8cda48b30811');
  assert.strictEqual(vmess.network, 'ws');
  assert.strictEqual(vmess['ws-opts'].path, '/ray');
  assert.strictEqual(vmess['ws-opts'].headers.Host, 'hk.example.com');
  const hy2 = doc.proxies[1];
  assert.strictEqual(hy2.obfs, 'salamander');
  assert.strictEqual(hy2['obfs-password'], 'xyz');
  assert.ok(Array.isArray(doc['proxy-groups']));
  assert.ok(doc.rules.includes('MATCH,PROXY'));
});

test('sing-box output is valid json with a selector over every node', () => {
  const nodes = [parseUri(VLESS), parseUri(TROJAN)];
  const doc = JSON.parse(renderSingbox(nodes, { siteName: 'TestWay' }));
  const selector = doc.outbounds.find((o) => o.type === 'selector');
  assert.strictEqual(selector.tag, 'TestWay');
  assert.ok(selector.outbounds.includes('Reality'));
  assert.ok(selector.outbounds.includes('Trojan'));
  const vless = doc.outbounds.find((o) => o.tag === 'Reality');
  assert.strictEqual(vless.flow, 'xtls-rprx-vision');
  assert.strictEqual(vless.tls.reality.enabled, true);
  assert.strictEqual(vless.tls.reality.public_key, 'abc');
});

test('base64 subscription body decodes to one uri per line', () => {
  const nodes = parseSubscription(ALL.join('\n')).nodes;
  const lines = Buffer.from(renderUriList(nodes), 'base64').toString('utf8').split('\n');
  assert.strictEqual(lines.length, nodes.length);
  assert.ok(lines.every((l) => /^(ss|vmess|vless|trojan|hysteria2|tuic):\/\//.test(l)));
});

test('yaml subset handles block, flow and nested maps', () => {
  const doc = yaml.parse([
    'proxies:',
    '  - name: "A B"',
    '    port: 443',
    '    tls: true',
    '    ws-opts:',
    '      path: /x',
    '      headers:',
    '        Host: h.com',
    '  - {name: C, port: 80, udp: false}',
    'rules:',
    '  - MATCH,DIRECT',
  ].join('\n'));
  assert.strictEqual(doc.proxies.length, 2);
  assert.strictEqual(doc.proxies[0].name, 'A B');
  assert.strictEqual(doc.proxies[0].tls, true);
  assert.strictEqual(doc.proxies[0]['ws-opts'].headers.Host, 'h.com');
  assert.strictEqual(doc.proxies[1].udp, false);
  assert.deepStrictEqual(doc.rules, ['MATCH,DIRECT']);
});

test('surge gets its own ini, and is told what it cannot use', () => {
  const nodes = [parseUri(SS), parseUri(VMESS), parseUri(HY2), parseUri(VLESS)];
  const conf = renderSurge(nodes, { siteName: 'TestWay' });

  assert.match(conf, /^\[Proxy\]$/m);
  assert.match(conf, /^Tokyo A = ss, 1\.2\.3\.4, 8388, encrypt-method=aes-256-gcm, password=pw123/m);
  assert.match(conf, /^HK 01 = vmess, hk\.example\.com, 443, username=b831381d/m);
  assert.match(conf, /ws=true, ws-path=\/ray, ws-headers=Host:hk\.example\.com/);
  assert.match(conf, /^HY2 = hysteria2, hy\.example\.com, 8443, password=secret/m);

  // Surge has no VLESS: say so rather than serve a list that silently omits it.
  assert.match(conf, /# Not shown — Surge cannot use these: Reality \(vless\)/);
  assert.ok(!/^Reality = /m.test(conf));

  assert.match(conf, /^TestWay = select, AUTO, Tokyo A, HK 01, HY2$/m);
  assert.match(conf, /^FINAL,TestWay$/m);
});

test('surge names never break the comma-separated format', () => {
  const conf = renderSurge([{ ...parseUri(SS), name: 'HK, 01 = fast' }]);
  assert.match(conf, /^HK  01   fast = ss,/m);
});
