'use strict';

const db = require('./db');
const ids = require('./ids');
const nodes = require('./nodes');
const { config } = require('./config');
const { parseSubscription } = require('./proxy/list');

const now = () => Math.floor(Date.now() / 1000);

/**
 * Wholesale panels serve different bodies to different clients — a Clash UA
 * gets YAML, a v2rayN UA gets base64. We ask as v2rayN by default because a
 * URI list is the lossless one: every field survives, and we can render it back
 * out as anything. A source can override this when its upstream disagrees.
 */
const DEFAULT_UA = 'v2rayN/6.45';

function listSources() {
  return db.all('SELECT * FROM sources ORDER BY name').map((s) => ({
    ...s,
    enabled: Boolean(s.enabled),
    rate: Number(s.rate || 1),
  }));
}

const sourceById = (id) => {
  const s = db.get('SELECT * FROM sources WHERE id = ?', id);
  return s ? { ...s, enabled: Boolean(s.enabled), rate: Number(s.rate || 1) } : null;
};

function addSource({ name, url, group = 'default', ua = '', rate = 1 }) {
  const id = ids.id(8);
  db.run(
    `INSERT INTO sources (id, name, kind, url, ua, group_name, rate, enabled, created_at)
     VALUES (?, ?, 'subscription', ?, ?, ?, ?, 1, ?)`,
    id, String(name || 'upstream'), String(url || ''), String(ua || ''),
    String(group || 'default'), Number(rate || 1), now()
  );
  return sourceById(id);
}

function updateSource(id, patch) {
  const s = sourceById(id);
  if (!s) throw Object.assign(new Error('no such source'), { status: 404 });
  db.run(
    'UPDATE sources SET name = ?, url = ?, ua = ?, group_name = ?, rate = ?, enabled = ? WHERE id = ?',
    patch.name ?? s.name, patch.url ?? s.url, patch.ua ?? s.ua,
    patch.group ?? s.group_name, Number(patch.rate ?? s.rate),
    (patch.enabled ?? s.enabled) ? 1 : 0, id
  );
  return sourceById(id);
}

function removeSource(id) {
  db.tx(() => {
    db.run('DELETE FROM nodes WHERE source_id = ?', id);
    db.run('DELETE FROM sources WHERE id = ?', id);
  });
}

function cacheGet(key) {
  const row = db.get('SELECT value, expires_at FROM cache WHERE key = ?', key);
  if (!row || row.expires_at < now()) return null;
  return row.value;
}

function cacheSet(key, value, ttl) {
  db.run(
    'INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at',
    key, value, now() + ttl
  );
}

/** Raw body of an upstream subscription, cached for `upstreamTtlSec`. */
async function fetchBody(url, { ua = '', ttl = config.upstreamTtlSec, force = false, timeoutMs = 20000 } = {}) {
  const key = `sub:${url}:${ua}`;
  if (!force) {
    const hit = cacheGet(key);
    if (hit !== null) return { body: hit, cached: true };
  }
  const res = await fetch(url, {
    headers: { 'user-agent': ua || DEFAULT_UA, accept: '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`upstream returned HTTP ${res.status}`);
  const body = await res.text();
  if (ttl > 0) cacheSet(key, body, ttl);
  return { body, cached: false, headers: res.headers };
}

/**
 * Upstreams report the reseller's own remaining quota in this header. Worth
 * surfacing: it is the only warning you get before a wholesale plan runs dry
 * and every one of your customers goes dark at once.
 */
function parseUserInfo(headers) {
  const raw = headers && headers.get && headers.get('subscription-userinfo');
  if (!raw) return null;
  const out = {};
  for (const part of String(raw).split(';')) {
    const [k, v] = part.split('=').map((s) => (s || '').trim());
    if (k && v !== undefined) out[k] = Number(v);
  }
  return Object.keys(out).length ? out : null;
}

/** Fetch → parse → replace this source's nodes. Errors are recorded, not thrown. */
async function syncSource(id, { force = false } = {}) {
  const source = sourceById(id);
  if (!source) throw Object.assign(new Error('no such source'), { status: 404 });
  if (!source.url) throw Object.assign(new Error('source has no url'), { status: 400 });

  try {
    const { body, cached, headers } = await fetchBody(source.url, { ua: source.ua, force });
    const parsed = parseSubscription(body);
    if (!parsed.nodes.length) {
      throw new Error(`upstream parsed as ${parsed.format} but yielded no usable nodes`);
    }
    const result = nodes.replaceSourceNodes(id, parsed.nodes, {
      group: source.group_name,
      rate: source.rate,
    });
    return { ok: true, cached, format: parsed.format, skipped: parsed.skipped, upstreamQuota: parseUserInfo(headers), ...result };
  } catch (err) {
    db.run('UPDATE sources SET last_error = ?, last_fetch_at = ? WHERE id = ?', String(err.message), now(), id);
    return { ok: false, error: String(err.message) };
  }
}

/** Import a list pasted straight into the admin UI, no HTTP involved. */
function importText(id, text) {
  const source = sourceById(id);
  if (!source) throw Object.assign(new Error('no such source'), { status: 404 });
  const parsed = parseSubscription(text);
  if (!parsed.nodes.length) {
    throw Object.assign(new Error(`parsed as ${parsed.format} but found no usable nodes`), { status: 400 });
  }
  const result = nodes.replaceSourceNodes(id, parsed.nodes, {
    group: source.group_name,
    rate: source.rate,
  });
  return { ok: true, format: parsed.format, skipped: parsed.skipped, ...result };
}

async function syncAll({ force = false } = {}) {
  const out = [];
  for (const source of listSources()) {
    if (!source.enabled || !source.url) continue;
    // Sequential on purpose: hitting six upstreams at once is how a reseller
    // gets rate-limited off the one supply chain the whole business rests on.
    out.push({ id: source.id, name: source.name, ...(await syncSource(source.id, { force })) });
  }
  return out;
}

module.exports = {
  listSources, sourceById, addSource, updateSource, removeSource,
  fetchBody, syncSource, syncAll, importText, parseUserInfo, DEFAULT_UA,
};
