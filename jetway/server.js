'use strict';

const http = require('http');
const path = require('path');

const { config, problems } = require('./src/config');
const db = require('./src/db');
const accounts = require('./src/accounts');
const billing = require('./src/billing');
const traffic = require('./src/traffic');
const upstream = require('./src/upstream');
const router = require('./src/http/routes');
const { sendJson, sendText, serveFile } = require('./src/http/router');

const WEB_ROOT = path.join(__dirname, 'web');

/** Creates the bootstrap admin the first time the panel runs, if configured. */
function bootstrapAdmin() {
  if (accounts.list({ limit: 1 }).length) return null;
  if (!config.adminEmail || !config.adminPassword) return null;
  const admin = accounts.create({
    email: config.adminEmail,
    password: config.adminPassword,
    role: 'admin',
  });
  console.log(`[jetway] created bootstrap admin ${admin.email}`);
  return admin;
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const route = router.match(req.method, url.pathname);

  if (!route) {
    if (req.method === 'GET' && serveFile(WEB_ROOT, url.pathname, res)) return;
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      if (serveFile(WEB_ROOT, '/index.html', res)) return;
    }
    sendJson(res, 404, { error: 'not found' });
    return;
  }

  try {
    await route.handler(req, res, { params: route.params, url });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[jetway]', req.method, url.pathname, err);
    if (!res.headersSent) {
      sendJson(res, status, { error: status >= 500 ? 'internal error' : err.message });
    } else {
      res.end();
    }
  }
}

function start() {
  const fatal = problems();
  if (fatal.length) {
    console.error('[jetway] refusing to start:');
    for (const p of fatal) console.error(`  - ${p}`);
    console.error('\nSee jetway/README.md → Configuration.');
    process.exit(1);
  }

  db.db();
  bootstrapAdmin();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error('[jetway] unhandled', err);
      if (!res.headersSent) sendText(res, 500, 'internal error');
      else res.end();
    });
  });

  server.listen(config.port, config.host, () => {
    console.log(`[jetway] ${config.siteName} on http://${config.host}:${config.port}`);
    console.log(`[jetway] public origin ${config.siteUrl}`);
    console.log(`[jetway] database ${config.dbFile}`);
    if (!accounts.list({ limit: 1 }).some((a) => a.role === 'admin')) {
      console.log('[jetway] no admin yet — set JETWAY_ADMIN_EMAIL/JETWAY_ADMIN_PASSWORD,');
      console.log('[jetway] or run: node scripts/make-admin.js <email>');
    }
  });

  // Housekeeping on the same clock as the panel, so there is no cron to forget.
  const hourly = setInterval(async () => {
    try {
      traffic.prune(90);
      const results = await upstream.syncAll();
      const failed = results.filter((r) => !r.ok);
      if (failed.length) console.warn('[jetway] upstream sync failures:', failed.map((f) => `${f.name}: ${f.error}`).join('; '));
    } catch (err) {
      console.error('[jetway] housekeeping failed', err);
    }
  }, 3600_000);
  hourly.unref();

  return server;
}

if (require.main === module) start();

module.exports = { start, handle, bootstrapAdmin, billing };
