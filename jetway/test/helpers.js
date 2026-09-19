'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Every test file gets its own database and its own secrets, set before any
 * app module is required — config is read once at load time.
 */
function bootstrap(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `jetway-${name}-`));
  process.env.JETWAY_DB = path.join(dir, 'test.db');
  process.env.JETWAY_HOME = dir;
  process.env.JETWAY_SECRET = 'test-secret-value-0123456789';
  process.env.JETWAY_AGENT_TOKEN = 'test-agent-token-0123456789';
  process.env.JETWAY_SITE_URL = 'http://127.0.0.1:0';
  process.env.JETWAY_SITE_NAME = 'TestWay';
  return dir;
}

const GB = 1024 ** 3;

module.exports = { bootstrap, GB };
