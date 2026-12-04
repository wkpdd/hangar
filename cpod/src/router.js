'use strict';

/**
 * Which pod answers a request. Routes inside one pod are alternatives (OR):
 *   hosts: ["blog.example.com", "*.example.com"] → that host, any path
 *   paths: ["/blog"]                             → any host, under /blog
 *   paths: ["example.com/docs"]                  → that host AND /docs
 *   default: true                                → anything nothing else took
 *
 * Precedence: exact host > wildcard host > no host; then the longest prefix.
 * Prefixes match on segment boundaries, so /blog never catches /blogger.
 */

function hostOf(req) {
  const raw = String(req.headers.host || '').trim().toLowerCase();
  // Strip the port, but leave IPv6 brackets intact.
  if (raw.startsWith('[')) return raw.slice(0, raw.indexOf(']') + 1);
  return raw.replace(/:\d+$/, '').replace(/\.$/, '');
}

function compile(pods) {
  const rules = [];
  for (const pod of pods) {
    const m = pod.manifest;
    if (!m) continue;
    for (const host of m.routes.hosts) {
      rules.push({ pod, host, prefix: '/', strip: false });
    }
    for (const p of m.routes.paths) {
      if (p.startsWith('/')) {
        rules.push({ pod, host: null, prefix: p, strip: m.stripPath && p !== '/' });
      } else {
        const slash = p.indexOf('/');
        const prefix = p.slice(slash);
        rules.push({ pod, host: p.slice(0, slash), prefix, strip: m.stripPath && prefix !== '/' });
      }
    }
  }
  for (const r of rules) {
    r.hostRank = r.host === null ? 0 : r.host.startsWith('*.') ? 1 : 2;
  }
  rules.sort((a, b) => (b.hostRank - a.hostRank) || (b.prefix.length - a.prefix.length));
  const fallback = pods.find((p) => p.manifest && p.manifest.routes.default) || null;
  return { rules, fallback };
}

function hostMatches(rule, host) {
  if (rule.host === null) return true;
  if (rule.hostRank === 2) return rule.host === host;
  const suffix = rule.host.slice(1); // ".example.com"
  return host.endsWith(suffix) && host.length > suffix.length;
}

function prefixMatches(prefix, pathname) {
  if (prefix === '/') return true;
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

/**
 * @returns {{pod, prefix, path}|null} where `path` is what the pod should see.
 */
function match(table, host, url) {
  const q = url.indexOf('?');
  const pathname = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? '' : url.slice(q);

  for (const rule of table.rules) {
    if (!hostMatches(rule, host) || !prefixMatches(rule.prefix, pathname)) continue;
    if (!rule.strip) return { pod: rule.pod, prefix: '', path: url };
    const rest = pathname.slice(rule.prefix.length) || '/';
    return { pod: rule.pod, prefix: rule.prefix, path: rest + query };
  }
  if (table.fallback) return { pod: table.fallback, prefix: '', path: url };
  return null;
}

module.exports = { compile, match, hostOf };
