'use strict';

const crypto = require('crypto');

const db = require('./db');
const ids = require('./ids');

const now = () => Math.floor(Date.now() / 1000);

/**
 * Imported nodes get a deterministic id from what actually identifies them, so
 * re-syncing an upstream keeps the same rows — traffic history, sort order and
 * any manual enable/disable survive a refresh instead of being orphaned.
 */
function importedId(sourceId, node) {
  return crypto.createHash('sha256')
    .update(`${sourceId}|${node.type}|${node.host}|${node.port}|${node.params?.path || ''}`)
    .digest('base64url')
    .slice(0, 16);
}

function row(node) {
  return {
    ...node,
    port: Number(node.port),
    params: JSON.parse(node.params || '{}'),
    rate: Number(node.rate || 1),
    enabled: Boolean(node.enabled),
  };
}

function list({ group = null, enabled = null, sourceId = null } = {}) {
  const where = [];
  const args = [];
  if (group) { where.push('group_name = ?'); args.push(group); }
  if (enabled !== null) { where.push('enabled = ?'); args.push(enabled ? 1 : 0); }
  if (sourceId) { where.push('source_id = ?'); args.push(sourceId); }
  const sql = `SELECT * FROM nodes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY sort, name`;
  return db.all(sql, ...args).map(row);
}

const byId = (id) => {
  const r = db.get('SELECT * FROM nodes WHERE id = ?', id);
  return r ? row(r) : null;
};

/** Creates or updates one node. Own nodes keep whatever id you hand them. */
function upsert(node) {
  const id = node.id || ids.id(8);
  const existing = db.get('SELECT id FROM nodes WHERE id = ?', id);
  const params = JSON.stringify(node.params || {});
  if (existing) {
    db.run(
      `UPDATE nodes SET name = ?, type = ?, host = ?, port = ?, params = ?, group_name = ?,
              origin = ?, source_id = ?, rate = ?, region = ?, sort = ?, enabled = ?
       WHERE id = ?`,
      node.name, node.type, node.host, Number(node.port), params,
      node.group_name || 'default', node.origin || 'own', node.source_id || null,
      Number(node.rate ?? 1), node.region || '', Number(node.sort || 0),
      node.enabled === false ? 0 : 1, id
    );
  } else {
    db.run(
      `INSERT INTO nodes (id, name, type, host, port, params, group_name, origin, source_id,
                          rate, region, sort, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, node.name, node.type, node.host, Number(node.port), params,
      node.group_name || 'default', node.origin || 'own', node.source_id || null,
      Number(node.rate ?? 1), node.region || '', Number(node.sort || 0),
      node.enabled === false ? 0 : 1, now()
    );
  }
  return byId(id);
}

function remove(id) {
  db.run('DELETE FROM nodes WHERE id = ?', id);
}

/**
 * Replaces everything a source supplies with a freshly parsed list.
 *
 * Nodes that vanished upstream are disabled rather than deleted: an upstream
 * that hiccups and returns half its list should not destroy traffic history or
 * silently shrink a customer's node list forever. Re-appearing re-enables them.
 */
function replaceSourceNodes(sourceId, parsed, { group = 'default', rate = 1 } = {}) {
  return db.tx(() => {
    const seen = new Set();
    let added = 0;
    let updated = 0;
    parsed.forEach((node, index) => {
      const id = importedId(sourceId, node);
      seen.add(id);
      const existed = Boolean(db.get('SELECT id FROM nodes WHERE id = ?', id));
      upsert({
        ...node,
        id,
        group_name: group,
        origin: 'upstream',
        source_id: sourceId,
        rate,
        region: regionOf(node.name),
        sort: index,
        enabled: true,
      });
      if (existed) updated += 1; else added += 1;
    });

    const stale = db.all('SELECT id FROM nodes WHERE source_id = ?', sourceId)
      .map((r) => r.id)
      .filter((id) => !seen.has(id));
    for (const id of stale) db.run('UPDATE nodes SET enabled = 0 WHERE id = ?', id);

    db.run('UPDATE sources SET node_count = ?, last_fetch_at = ?, last_error = NULL WHERE id = ?',
      parsed.length, now(), sourceId);

    return { added, updated, disabled: stale.length, total: parsed.length };
  });
}

const REGION_HINTS = [
  [/香港|HK|Hong ?Kong|🇭🇰/i, 'HK'],
  [/台湾|台灣|TW|Taiwan|🇹🇼/i, 'TW'],
  [/日本|JP|Japan|Tokyo|Osaka|🇯🇵/i, 'JP'],
  [/新加坡|狮城|SG|Singapore|🇸🇬/i, 'SG'],
  [/韩国|韓國|KR|Korea|Seoul|🇰🇷/i, 'KR'],
  [/美国|美國|\bUS\b|United ?States|Los ?Angeles|San ?Jose|🇺🇸/i, 'US'],
  [/英国|UK|London|🇬🇧/i, 'UK'],
  [/德国|DE|Germany|Frankfurt|🇩🇪/i, 'DE'],
  [/土耳其|TR|Turkey|🇹🇷/i, 'TR'],
  [/马来|MY|Malaysia|🇲🇾/i, 'MY'],
];

/** Best-effort region tag from a node name, for auto-built client groups. */
function regionOf(name) {
  for (const [re, code] of REGION_HINTS) {
    if (re.test(String(name || ''))) return code;
  }
  return '';
}

/** The nodes one account is entitled to, honouring plan groups and enablement. */
function forAccount(account) {
  const groups = String(account.node_groups || '').split(',').map((s) => s.trim()).filter(Boolean);
  const all = list({ enabled: true });
  if (!groups.length) return all;
  return all.filter((n) => groups.includes(n.group_name));
}

/** Distinct group names in use, so the admin UI never invents one by typo. */
function groups() {
  return db.all('SELECT group_name, COUNT(*) AS n FROM nodes GROUP BY group_name ORDER BY group_name')
    .map((r) => ({ name: r.group_name, count: Number(r.n) }));
}

function markSeen(nodeId, onlineUsers) {
  db.run('UPDATE nodes SET last_seen_at = ?, online_users = ? WHERE id = ?', now(), Number(onlineUsers || 0), nodeId);
}

module.exports = {
  list, byId, upsert, remove, replaceSourceNodes, forAccount, groups, markSeen,
  regionOf, importedId,
};
