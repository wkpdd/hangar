'use strict';

const crypto = require('crypto');
const fs = require('fs');

const cpanel = require('./cpanel');
const mysql = require('./mysql');
const { httpError, safeEqual, writeFileAtomic } = require('./util');

/**
 * The admin API under /_cpod. Everything except the dashboard page itself
 * needs the token, as `Authorization: Bearer <token>` or `x-cpod-token`.
 */

const JSON_LIMIT = 1024 * 1024;

/** CPOD_TOKEN wins; otherwise var/token, created on first boot. */
function ensureToken(cfg, log = console) {
  if (cfg.token) return cfg.token;
  try {
    const existing = fs.readFileSync(cfg.tokenFile, 'utf8').trim();
    if (existing) {
      // A token unpacked from a zip may be world-readable; keep it private.
      try { fs.chmodSync(cfg.tokenFile, 0o600); } catch (_) {}
      return existing;
    }
  } catch (_) {}
  const token = crypto.randomBytes(24).toString('base64url');
  writeFileAtomic(cfg.tokenFile, token + '\n', 0o600);
  log.log(`[cpod] generated an admin token in ${cfg.tokenFile}`);
  return token;
}

function presentedToken(req) {
  const auth = String(req.headers.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return (m ? m[1] : String(req.headers['x-cpod-token'] || '')).trim();
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    'cache-control': 'no-store',
  });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      return reject(httpError(413, `Body larger than ${Math.round(limit / 1024 / 1024)} MB`));
    }
    const chunks = [];
    let size = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > limit) {
        failed = true;
        reject(httpError(413, `Body larger than ${Math.round(limit / 1024 / 1024)} MB`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!failed) resolve(Buffer.concat(chunks)); });
    req.on('error', (err) => { if (!failed) reject(err); });
  });
}

async function readJsonBody(req) {
  const buf = await readBody(req, JSON_LIMIT);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch (_) {
    throw httpError(400, 'Body is not valid JSON');
  }
}

let dashboardCache = null;
function dashboard(cfg) {
  if (!dashboardCache) dashboardCache = fs.readFileSync(cfg.dashboard, 'utf8').replace(/__CPOD_ADMIN__/g, cfg.adminPath);
  return dashboardCache;
}

/**
 * @param ctx { cfg, token, manager, status() }
 */
async function handle(req, res, ctx) {
  const { cfg } = ctx;
  const url = new URL(req.url, 'http://cpod.local');
  const rel = url.pathname.slice(cfg.adminPath.length) || '';

  if (rel === '' && req.method === 'GET') {
    res.writeHead(302, { location: cfg.adminPath + '/' });
    return res.end();
  }
  if (rel === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
    const html = dashboard(cfg);
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': Buffer.byteLength(html),
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    });
    return res.end(req.method === 'HEAD' ? undefined : html);
  }

  if (!rel.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
  if (!safeEqual(presentedToken(req), ctx.token)) {
    req.resume();
    return sendJson(res, 401, { error: 'Missing or wrong admin token' });
  }

  const parts = rel.slice('/api/'.length).split('/').filter(Boolean).map(decodeURIComponent);
  const m = ctx.manager;

  try {
    // GET /api/status
    if (parts[0] === 'status' && parts.length === 1 && req.method === 'GET') {
      return sendJson(res, 200, ctx.status());
    }

    // POST /api/deploy — raw bundle in, progress lines out.
    if (parts[0] === 'deploy' && parts.length === 1 && req.method === 'POST') {
      const body = await readBody(req, cfg.maxBundleMb * 1024 * 1024);
      const plan = m.inspect(body); // 4xx happen here, before streaming starts
      return streamDeploy(res, m, plan);
    }

    // POST /api/db/query — run SQL against a database on this server (MySQL / MariaDB).
    if (parts[0] === 'db' && parts[1] === 'query' && parts.length === 2 && req.method === 'POST') {
      return sendJson(res, 200, await dbQuery(await readJsonBody(req)));
    }

    // GET /api/cpanel — can this account run cPanel's command-line API?
    // POST /api/cpanel — {kind: 'uapi'|'api2', module, fn, params}: run one call as this account.
    if (parts[0] === 'cpanel' && parts.length === 1) {
      if (req.method === 'GET') {
        const bins = cpanel.available();
        return sendJson(res, 200, { uapi: !!bins.uapi, api2: !!bins.api2, user: require('os').userInfo().username });
      }
      if (req.method === 'POST') return sendJson(res, 200, await cpanel.call(await readJsonBody(req)));
    }

    if (parts[0] !== 'pods') throw httpError(404, 'Not found');

    // GET /api/pods
    if (parts.length === 1 && req.method === 'GET') return sendJson(res, 200, { pods: m.list() });

    const name = parts[1];
    const pod = m.get(name);

    if (parts.length === 2) {
      if (req.method === 'GET') {
        let manifest = null;
        try {
          manifest = JSON.parse(fs.readFileSync(require('path').join(pod.releaseDir(), 'pod.json'), 'utf8'));
        } catch (_) {}
        return sendJson(res, 200, { pod: pod.toJSON(), releases: pod.releases(), manifest });
      }
      if (req.method === 'DELETE') return sendJson(res, 200, await m.remove(name));
    }

    if (parts.length === 3 && parts[2] === 'logs' && req.method === 'GET') {
      const n = Math.min(500, Math.max(1, Number(url.searchParams.get('n')) || 200));
      return sendJson(res, 200, { name, lines: pod.log.tail(n) });
    }

    if (parts.length === 3 && parts[2] === 'env') {
      if (req.method === 'GET') return sendJson(res, 200, { name, keys: m.envKeys(name) });
      if (req.method === 'PATCH' || req.method === 'POST') {
        return sendJson(res, 200, await m.patchEnv(name, await readJsonBody(req)));
      }
    }

    if (parts.length === 3 && req.method === 'POST'
      && ['start', 'stop', 'sleep', 'restart', 'rollback'].includes(parts[2])) {
      req.resume();
      return sendJson(res, 200, await m.action(name, parts[2]));
    }

    throw httpError(404, 'Not found');
  } catch (err) {
    req.resume();
    if (res.headersSent) return res.destroy();
    const status = err.status || 500;
    if (status >= 500) console.error('[cpod] api error:', err.stack || err.message);
    return sendJson(res, status, { error: err.message, logTail: err.logTail || undefined });
  }
}

/**
 * Statements arrive as `sql` (one) or `statements` (several, run in order on
 * one connection). Database errors come back per statement; a failure to
 * connect or log in is a 400 with MySQL's own message.
 */
async function dbQuery(body) {
  const statements = Array.isArray(body.statements) ? body.statements : [body.sql];
  if (!statements.length || statements.length > 50 || statements.some((s) => typeof s !== 'string' || !s.trim())) {
    throw httpError(400, 'Send "sql" or "statements" (1–50 non-empty strings)');
  }
  const maxRows = Math.min(5000, Math.max(1, Number(body.maxRows) || 500));
  try {
    return await mysql.run({
      user: body.user,
      password: body.password,
      database: body.database,
      host: body.host,
      port: body.port,
      timeoutMs: body.timeoutMs,
    }, statements, { maxRows });
  } catch (err) {
    if (err.status) throw err;
    throw httpError(400, err.message, { code: err.code });
  }
}

/**
 * npm installs can take minutes; proxies in front of Passenger drop quiet
 * connections much sooner. Streaming plain-text lines keeps the request alive
 * and shows progress. The final line is always `RESULT <json>`.
 */
function streamDeploy(res, manager, plan) {
  res.writeHead(200, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
    'x-content-type-options': 'nosniff',
  });
  const line = (text) => { if (!res.destroyed) res.write(String(text).replace(/\r?\n/g, ' ') + '\n'); };
  const heartbeat = setInterval(() => line('… still working'), 15000);
  line(`Received ${plan.manifest.name}: ${plan.files.length} file(s)`);

  return manager.deploy(plan, line)
    .then((result) => line('RESULT ' + JSON.stringify(result)))
    .catch((err) => line('RESULT ' + JSON.stringify({
      ok: false,
      status: err.status || 500,
      error: err.message,
      restored: !!err.restored,
      logTail: err.logTail || undefined,
    })))
    .finally(() => {
      clearInterval(heartbeat);
      res.end();
    });
}

module.exports = { handle, ensureToken, sendJson };
