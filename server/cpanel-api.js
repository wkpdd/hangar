'use strict';

const crypto = require('crypto');
const http = require('http');
const tls = require('tls');

/**
 * Talks to one cPanel account through its API, authenticated with a cPanel
 * API token (cPanel » Security » Manage API Tokens) — never the password.
 *
 *   account = { url: 'https://host:2083', user: 'cpuser', token, pin? }
 *
 * TLS: a certificate the OS trusts is accepted as usual. Shared servers often
 * answer on :2083 with a self-signed or hostname-mismatched certificate; then
 * the first call fails with err.cert = { fingerprint, subject, issuer, ... }
 * and the user can pin that exact SHA-256 fingerprint (account.pin). With a
 * pin, only that certificate is accepted. The token is sent only after the
 * certificate has been checked, because the request goes out on a TLS socket
 * this module verified itself.
 *
 * Plain http:// is accepted only for localhost, which the tests use.
 */

const DEFAULT_PORT = 2083;

class CpanelError extends Error {
  constructor(message, extra) {
    super(message);
    if (extra) Object.assign(this, extra);
  }
}

/**
 * Accepts what people paste — "host", "host:2083", a cPanel URL with a
 * /cpsess…/frontend/… path — and returns the API origin.
 */
function normalizeUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) throw new CpanelError('Enter the cPanel address, e.g. https://server.example.com:2083');
  if (!/^[a-z]+:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try {
    u = new URL(raw);
  } catch (_) {
    throw new CpanelError(`"${input}" is not a valid address`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol === 'http:' && !local) {
    throw new CpanelError('Use https:// — the API token must not travel unencrypted');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new CpanelError('The address must start with https://');
  let port = u.port;
  if (!port || port === '2082') port = String(DEFAULT_PORT);
  if (u.protocol === 'http:') port = u.port || '80';
  return `${u.protocol}//${u.hostname}:${port}`;
}

function normalizePin(pin) {
  return String(pin || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
}

function describeCert(cert, reason) {
  if (!cert || !cert.fingerprint256) return null;
  return {
    fingerprint: cert.fingerprint256,
    subject: (cert.subject && cert.subject.CN) || '',
    issuer: (cert.issuer && (cert.issuer.O || cert.issuer.CN)) || '',
    validTo: cert.valid_to || '',
    altNames: cert.subjectaltname || '',
    reason: reason || '',
  };
}

/** Open a TLS connection and check it before anything is written to it. */
function secureSocket(host, port, pin, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: /^[\d.]+$|:/.test(host) ? undefined : host,
      rejectUnauthorized: false, // decided below, so the certificate can be shown
      ALPNProtocols: ['http/1.1'],
    });
    const fail = (err) => { socket.destroy(); reject(err); };
    socket.setTimeout(timeoutMs, () => fail(new CpanelError(`${host}:${port} did not answer in time`)));
    socket.once('error', (err) => reject(new CpanelError(`Cannot reach ${host}:${port}: ${err.code || err.message}`)));
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const want = normalizePin(pin);
      if (want) {
        if (normalizePin(cert.fingerprint256) === want) return resolve(socket);
        return fail(new CpanelError(
          'The server certificate changed since you trusted it. If the host renewed it, trust the new one; otherwise someone may be intercepting the connection.',
          { cert: describeCert(cert, 'changed'), certChanged: true }
        ));
      }
      if (socket.authorized) return resolve(socket);
      const reason = String(socket.authorizationError || 'untrusted');
      fail(new CpanelError(
        `The certificate on ${host}:${port} is not trusted (${reason}). Check its fingerprint and trust it if it is your server.`,
        { cert: describeCert(cert, reason) }
      ));
    });
  });
}

/**
 * One HTTP request to the account. Returns { status, json, text }.
 * Never follows redirects (a redirect usually means a login page).
 */
async function rawRequest(account, { path, method = 'GET', headers = {}, body = null, timeoutMs = 60000 }) {
  const origin = new URL(normalizeUrl(account.url));
  const port = Number(origin.port) || (origin.protocol === 'https:' ? 443 : 80);
  const host = origin.hostname.replace(/^\[|\]$/g, '');
  const sock = origin.protocol === 'https:' ? await secureSocket(host, port, account.pin, timeoutMs) : null;
  const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const allHeaders = {
    host: origin.host,
    authorization: `cpanel ${account.user}:${account.token}`,
    accept: 'application/json',
    'user-agent': 'Hangar',
    ...headers,
  };
  if (payload) allHeaders['content-length'] = payload.length;

  return new Promise((resolve, reject) => {
    const req = http.request({
      host,
      port,
      method,
      path,
      headers: allHeaders,
      // With createConnection and no agent, Node writes on the socket checked
      // above; any agent would open a fresh (plain) connection instead.
      ...(sock ? { createConnection: () => sock } : { agent: false }),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        resolve({ status: res.statusCode, json, text, headers: res.headers });
      });
    });
    req.on('error', (err) => reject(err instanceof CpanelError ? err : new CpanelError(`Request to cPanel failed: ${err.code || err.message}`)));
    req.setTimeout(timeoutMs, () => req.destroy(new CpanelError('cPanel did not answer in time')));
    req.end(payload || undefined);
  });
}

function httpFailure(res) {
  if (res.status === 401 || res.status === 403) {
    return new CpanelError('cPanel refused the API token. Check the username and token (cPanel » Security » Manage API Tokens), and that it has not expired.', { status: 401 });
  }
  if (res.status >= 300 && res.status < 400) {
    return new CpanelError(`cPanel redirected the request (HTTP ${res.status}) — is this the cPanel address on port 2083?`, { status: res.status });
  }
  const snippet = res.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  return new CpanelError(`cPanel answered HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`, { status: res.status });
}

function query(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) v.forEach((item) => q.append(k, String(item)));
    else q.append(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
  return q.toString();
}

/** cPanel's own JSON for a UAPI call → `data`, or a CpanelError with its error text. */
function parseUapi(json, module, fn) {
  // The HTTP body is the result itself; the command line wraps it in `result`.
  const r = json && json.result && typeof json.result === 'object' && 'status' in json.result ? json.result : json;
  if (!r || typeof r !== 'object' || !('status' in r)) return null;
  if (Number(r.status) !== 1) {
    const errors = (r.errors || []).filter(Boolean);
    const message = errors.join(' ').trim() || `${module}::${fn} failed`;
    throw new CpanelError(message, { module, fn, unknownFunction: /unknown|could not find|not (?:a )?valid function|no such function|failed to load module/i.test(message) });
  }
  return { data: r.data };
}

function parseApi2(json, module, fn) {
  if (!json || !json.cpanelresult) return null;
  const r = json.cpanelresult;
  const rows = Array.isArray(r.data) ? r.data : [];
  const failed = rows.find((row) => row && typeof row === 'object' && 'result' in row && Number(row.result) === 0);
  if (r.error || (r.event && Number(r.event.result) === 0) || failed) {
    throw new CpanelError(String((failed && failed.reason) || r.error || (r.event && r.event.reason) || `${module}::${fn} failed`).replace(/<[^>]+>/g, '').trim());
  }
  return { data: rows };
}

/**
 * An account reached through cpod instead of a token: `account.bridge(kind,
 * module, fn, params)` returns cPanel's JSON from the server's own `uapi`.
 */
async function viaBridge(account, kind, module, fn, params) {
  const json = await account.bridge(kind, module, fn, params || {});
  const parsed = kind === 'api2' ? parseApi2(json, module, fn) : parseUapi(json, module, fn);
  if (!parsed) throw new CpanelError(`cpod returned something that is not a cPanel answer for ${module}::${fn}`);
  return parsed.data;
}

/** UAPI: /execute/Module/function. Resolves to `data`; throws with cPanel's own error text. */
async function uapi(account, module, fn, params, { post = false, timeoutMs } = {}) {
  if (account.bridge) return viaBridge(account, 'uapi', module, fn, params);
  const qs = query(params);
  const res = post
    ? await rawRequest(account, {
      path: `/execute/${module}/${fn}`,
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: qs,
      timeoutMs,
    })
    : await rawRequest(account, { path: `/execute/${module}/${fn}${qs ? '?' + qs : ''}`, timeoutMs });
  if (!res.json || res.status === 401 || res.status === 403) throw httpFailure(res);
  const parsed = parseUapi(res.json, module, fn);
  if (!parsed) throw httpFailure(res);
  return parsed.data;
}

/** cPanel API 2 — only for what older servers lack in UAPI (domain management before v138). */
async function api2(account, module, fn, params, { timeoutMs } = {}) {
  if (account.bridge) return viaBridge(account, 'api2', module, fn, params);
  const qs = query({
    cpanel_jsonapi_user: account.user,
    cpanel_jsonapi_apiversion: 2,
    cpanel_jsonapi_module: module,
    cpanel_jsonapi_func: fn,
    ...params,
  });
  const res = await rawRequest(account, { path: `/json-api/cpanel?${qs}`, timeoutMs });
  const parsed = res.json ? parseApi2(res.json, module, fn) : null;
  if (!parsed) throw httpFailure(res);
  return parsed.data;
}

/**
 * Fileman::upload_files. Field names differ between the spec (file-0…) and
 * cPanel's own tutorial (file-1…); cPanel takes any "file-N", so start at 1
 * and send `dir`/`overwrite` both in the query and the body.
 */
async function upload(account, dir, files, { overwrite = true, permissions } = {}) {
  const boundary = '----hangar' + crypto.randomBytes(12).toString('hex');
  const parts = [];
  const field = (name, value) => parts.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
  ));
  field('dir', dir);
  field('overwrite', overwrite ? '1' : '0');
  if (permissions) field('permissions', permissions);
  files.forEach((f, i) => {
    const safeName = String(f.name).replace(/["\r\n\\/]/g, '_');
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file-${i + 1}"; filename="${safeName}"\r\n`
      + 'Content-Type: application/octet-stream\r\n\r\n'
    ));
    parts.push(Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content)));
    parts.push(Buffer.from('\r\n'));
  });
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  const res = await rawRequest(account, {
    path: `/execute/Fileman/upload_files?${query({ dir, overwrite: overwrite ? 1 : 0, permissions })}`,
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: Buffer.concat(parts),
    timeoutMs: 120000,
  });
  if (!res.json) throw httpFailure(res);
  const r = res.json.result && 'status' in res.json.result ? res.json.result : res.json;
  if (Number(r.status) !== 1) throw new CpanelError((r.errors || []).join(' ') || 'Upload failed');
  const failed = ((r.data && r.data.uploads) || []).filter((u) => Number(u.status) !== 1);
  if (failed.length) throw new CpanelError(`Upload failed for ${failed.map((u) => `${u.file}: ${u.reason}`).join('; ')}`);
  return r.data;
}

module.exports = { uapi, api2, upload, normalizeUrl, normalizePin, CpanelError, DEFAULT_PORT };
