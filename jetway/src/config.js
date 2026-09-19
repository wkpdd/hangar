'use strict';

const os = require('os');
const path = require('path');

const HOME_DIR = process.env.JETWAY_HOME || path.join(os.homedir(), '.jetway');

/**
 * Everything tunable lives here. Secrets come from the environment only — the
 * database file and the repo must stay safe to copy around.
 */
const config = {
  homeDir: HOME_DIR,
  dbFile: process.env.JETWAY_DB || path.join(HOME_DIR, 'jetway.db'),
  port: Number(process.env.JETWAY_PORT || 8420),
  host: process.env.JETWAY_HOST || '127.0.0.1',

  /** Public origin used to build subscription URLs handed to customers. */
  siteUrl: (process.env.JETWAY_SITE_URL || 'http://127.0.0.1:8420').replace(/\/+$/, ''),
  siteName: process.env.JETWAY_SITE_NAME || 'Jetway',

  /** Signs session cookies and derives per-user proxy credentials. */
  appSecret: process.env.JETWAY_SECRET || '',

  /** Shared secret every node agent presents on the agent API. */
  agentToken: process.env.JETWAY_AGENT_TOKEN || '',

  /** Bootstrap admin, only used when the accounts table is empty. */
  adminEmail: process.env.JETWAY_ADMIN_EMAIL || '',
  adminPassword: process.env.JETWAY_ADMIN_PASSWORD || '',

  /** How long a fetched upstream subscription is reused before refetching. */
  upstreamTtlSec: Number(process.env.JETWAY_UPSTREAM_TTL || 300),

  /** Subscription fetches allowed per token per hour before 429. */
  subRateLimit: Number(process.env.JETWAY_SUB_RATE_LIMIT || 60),

  sessionTtlSec: Number(process.env.JETWAY_SESSION_TTL || 60 * 60 * 24 * 14),
};

/** Fatal misconfiguration, checked once at boot so it fails loudly not subtly. */
function problems() {
  const out = [];
  if (!config.appSecret || config.appSecret.length < 16) {
    out.push('JETWAY_SECRET must be set to at least 16 characters');
  }
  if (!config.agentToken || config.agentToken.length < 16) {
    out.push('JETWAY_AGENT_TOKEN must be set to at least 16 characters');
  }
  if (config.siteUrl.startsWith('http://') && !/127\.0\.0\.1|localhost/.test(config.siteUrl)) {
    out.push('JETWAY_SITE_URL is plain http — subscription tokens would travel in the clear');
  }
  return out;
}

module.exports = { config, problems };
