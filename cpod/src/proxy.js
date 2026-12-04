'use strict';

const http = require('http');
const net = require('net');

const { escapeHtml } = require('./util');

/**
 * Reverse proxy, built on http.request + net.connect only.
 *
 * Two flavours:
 *   toPod      — public request → a pod. Hop-by-hop headers dropped,
 *                x-forwarded-* added, path possibly rewritten.
 *   toLeader   — a follower copy of app.js → the leader over the control
 *                socket. Headers go across raw; only the client address is
 *                added, in a header the leader trusts from that socket alone.
 */

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

const CLIENT_HEADER = 'x-cpod-client';

function stripHopByHop(headers) {
  const listed = String(headers.connection || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(key) || listed.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

function forwardedHeaders(req, headers, opts) {
  const ip = opts.clientIp || '';
  const prior = req.headers['x-forwarded-for'];
  headers['x-forwarded-for'] = prior ? `${prior}, ${ip}` : ip;
  headers['x-forwarded-host'] = req.headers['x-forwarded-host'] || req.headers.host || '';
  headers['x-forwarded-proto'] = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  if (opts.prefix) headers['x-forwarded-prefix'] = opts.prefix;
  else delete headers['x-forwarded-prefix'];
  delete headers[CLIENT_HEADER];
  return headers;
}

function connectOptions(target) {
  return target.socketPath ? { socketPath: target.socketPath } : { host: '127.0.0.1', port: target.port };
}

function sendError(res, status, title, detail, extraHeaders) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = `<!doctype html><meta charset="utf-8"><title>${status} ${escapeHtml(title)}</title>`
    + '<style>body{font:15px/1.5 system-ui,sans-serif;max-width:640px;margin:12vh auto;padding:0 16px;color:#333}'
    + 'h1{font-size:20px}p{color:#666}@media(prefers-color-scheme:dark){body{background:#111;color:#ddd}p{color:#999}}</style>'
    + `<h1>${status} · ${escapeHtml(title)}</h1>${detail ? `<p>${escapeHtml(detail)}</p>` : ''}`
    + '<p><small>cpod</small></p>';
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

/** Call fn once, however many times the caller tries. */
function once(fn) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (fn) fn();
  };
}

/* ------------------------------------------------------------ to a pod */

function toPod(req, res, target, opts) {
  const done = once(opts.onDone);
  const headers = forwardedHeaders(req, stripHopByHop(req.headers), opts);
  const upstream = http.request({
    ...connectOptions(target),
    method: req.method,
    path: opts.path,
    headers,
  });

  upstream.on('response', (pres) => {
    if (res.headersSent) return;
    res.writeHead(pres.statusCode, pres.statusMessage, stripHopByHop(pres.headers));
    pres.pipe(res);
    pres.on('error', () => res.destroy());
  });
  upstream.on('error', (err) => {
    sendError(res, 502, 'Bad gateway', `The app did not answer: ${err.code || err.message}`);
    done();
  });
  res.on('close', () => {
    if (!res.writableFinished) upstream.destroy();
    done();
  });
  req.on('error', () => upstream.destroy());
  req.pipe(upstream);
}

function rawHead(method, path, httpVersion, headerPairs) {
  let head = `${method} ${path} HTTP/${httpVersion}\r\n`;
  for (const [k, v] of headerPairs) {
    if (Array.isArray(v)) for (const item of v) head += `${k}: ${item}\r\n`;
    else head += `${k}: ${v}\r\n`;
  }
  return head + '\r\n';
}

function pipeSockets(client, upstream, head, firstWrite, onDone) {
  const done = once(onDone);
  let connected = false;
  upstream.on('connect', () => {
    connected = true;
    upstream.write(firstWrite);
    if (head && head.length) upstream.write(head);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.on('error', () => {
    if (!connected && client.writable) {
      client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    } else {
      client.destroy();
    }
  });
  client.on('error', () => upstream.destroy());
  upstream.on('close', () => { client.destroy(); done(); });
  client.on('close', () => { upstream.destroy(); done(); });
}

/** WebSocket (or any Upgrade) to a pod: re-send the head, then splice. */
function upgradeToPod(req, socket, head, target, opts) {
  // Upgrade must keep Connection/Upgrade, so only the forwarded set changes.
  const headers = forwardedHeaders(req, { ...req.headers }, opts);
  const upstream = target.socketPath
    ? net.connect({ path: target.socketPath })
    : net.connect({ port: target.port, host: '127.0.0.1' });
  pipeSockets(socket, upstream, head, rawHead(req.method, opts.path, req.httpVersion, Object.entries(headers)), opts.onDone);
}

/* ------------------------------------------------------------ to the leader */

function rawPairs(req, clientIp) {
  const pairs = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === CLIENT_HEADER) continue;
    pairs.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
  }
  pairs.push([CLIENT_HEADER, clientIp || '']);
  return pairs;
}

function toLeader(req, res, controlPath, clientIp) {
  const headers = {};
  for (const [k, v] of rawPairs(req, clientIp)) {
    const key = k.toLowerCase();
    headers[key] = headers[key] === undefined ? v : [].concat(headers[key], v);
  }
  const upstream = http.request({ socketPath: controlPath, method: req.method, path: req.url, headers, agent: false });
  upstream.on('response', (pres) => {
    res.writeHead(pres.statusCode, pres.statusMessage, pres.rawHeaders);
    pres.pipe(res);
  });
  upstream.on('error', () => sendError(res, 502, 'Bad gateway', 'The cpod leader is not answering. Retry in a few seconds.'));
  res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
  req.pipe(upstream);
}

function upgradeToLeader(req, socket, head, controlPath, clientIp) {
  const upstream = net.connect({ path: controlPath });
  pipeSockets(socket, upstream, head, rawHead(req.method, req.url, req.httpVersion, rawPairs(req, clientIp)));
}

module.exports = {
  toPod,
  upgradeToPod,
  toLeader,
  upgradeToLeader,
  sendError,
  CLIENT_HEADER,
};
