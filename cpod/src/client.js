'use strict';

const http = require('http');
const https = require('https');

/**
 * Talks to a cpod admin API. Used by bin/cpod.js and by anything that embeds
 * cpod as a library (Hangar does). Built-ins only.
 */

/** "https://example.com" → "https://example.com/_cpod"; an explicit path is kept. */
function adminBase(server) {
  let u;
  try {
    u = new URL(String(server).trim());
  } catch (_) {
    throw new Error(`"${server}" is not a URL (expected something like https://example.com)`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Server URL must start with http:// or https://');
  let p = u.pathname.replace(/\/+$/, '');
  if (!p) p = '/_cpod';
  return `${u.protocol}//${u.host}${p}`;
}

/** The public origin a server's pods answer on. */
function publicOrigin(server) {
  const u = new URL(adminBase(server));
  return `${u.protocol}//${u.host}`;
}

function send(server, token, method, apiPath, { body, contentType, timeoutMs = 30000, onResponse } = {}) {
  const url = new URL(adminBase(server) + apiPath);
  const mod = url.protocol === 'https:' ? https : http;
  const headers = { authorization: `Bearer ${token}`, accept: 'application/json, text/plain' };
  let payload = null;
  if (body !== undefined && body !== null) {
    payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    headers['content-type'] = contentType || 'application/json';
    headers['content-length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = mod.request(url, { method, headers }, (res) => {
      if (onResponse && res.statusCode === 200) return onResponse(res, resolve, reject);
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        if (res.statusCode >= 200 && res.statusCode < 300 && json) return resolve(json);
        const message = (json && json.error)
          || (res.statusCode === 404 ? `No cpod admin API at ${adminBase(server)} (HTTP 404)` : `HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
        const err = new Error(message);
        err.status = res.statusCode;
        if (json && json.logTail) err.logTail = json.logTail;
        reject(err);
      });
    });
    req.on('error', (err) => reject(new Error(`Cannot reach ${url.host}: ${err.code || err.message}`)));
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')));
    req.end(payload || undefined);
  });
}

function request(server, token, method, apiPath, body) {
  return send(server, token, method, apiPath, { body });
}

/**
 * Upload a bundle and follow the progress stream.
 * @returns the RESULT object (ok: false on a failed deploy, never throws for it)
 */
function deploy(server, token, buffer, onLine = () => {}) {
  return send(server, token, 'POST', '/api/deploy', {
    body: buffer,
    contentType: 'application/gzip',
    timeoutMs: 0,
    onResponse(res, resolve, reject) {
      let carry = '';
      let result = null;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        carry += chunk;
        let idx;
        while ((idx = carry.indexOf('\n')) !== -1) {
          const line = carry.slice(0, idx);
          carry = carry.slice(idx + 1);
          if (line.startsWith('RESULT ')) {
            try { result = JSON.parse(line.slice(7)); } catch (_) {}
          } else {
            onLine(line);
          }
        }
      });
      res.on('error', reject);
      res.on('end', () => {
        if (carry.startsWith('RESULT ')) {
          try { result = JSON.parse(carry.slice(7)); } catch (_) {}
        }
        if (result) resolve(result);
        else reject(new Error('The deploy stream ended without a result — check the server log'));
      });
    },
  });
}

module.exports = { adminBase, publicOrigin, request, deploy };
