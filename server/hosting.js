'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const cp = require('./cpanel-api');
const cpod = require('./cpod');
const client = require('../cpod/src/client');
const secrets = require('./secrets');

/**
 * The Hosting tab: a project's cPanel account, managed from Hangar.
 *
 *   project.hosting = {
 *     url, user, pin,          // the account (token in the OS store)
 *     domains: ['shop.example.com'],                     // what this project uses
 *     databases: [{ name: 'cpuser_shop', user: 'cpuser_shop' }],
 *   }
 *
 * Everything goes through the cPanel API with an API token. Database browsing
 * and stats go through cpod (it runs next to MySQL on the server), so Remote
 * MySQL never has to be opened.
 */

const TOKEN_SERVICE = 'hangar.cpanel';
const DB_SERVICE = 'hangar.cpanel.db';
const OVERVIEW_TTL_MS = 30000;
const MANAGED_BEGIN = '# BEGIN cpod (managed by Hangar — routes this domain to cpod)';
const MANAGED_END = '# END cpod';

/* ------------------------------------------------------------ secrets */

const cache = new Map();

function cached(service, key) {
  const k = `${service}\u0000${key}`;
  if (cache.has(k)) return cache.get(k);
  let value = null;
  try { value = secrets.getSecret(service, key); } catch (_) {}
  if (value) cache.set(k, value);
  return value;
}

function store(service, key, value) {
  const saved = secrets.setSecret(service, key, value);
  if (!saved.ok) throw new Error(saved.error || 'Could not save to the OS credential store');
  cache.set(`${service}\u0000${key}`, value);
}

function unstore(service, key) {
  cache.delete(`${service}\u0000${key}`);
  try { secrets.deleteSecret(service, key); } catch (_) {}
}

const accountKey = (url, user) => `${cp.normalizeUrl(url)}|${user}`;
/** One key per account and way in: cpod-bridged accounts are keyed by the cpod server. */
const keyOf = (a) => (a.via === 'cpod' ? `cpod:${a.url}|${a.user}` : accountKey(a.url, a.user));
const dbKey = (account, dbUser) => `${keyOf(account)}|${dbUser}`;

/* ------------------------------------------------------------ account */

function settings(project) {
  const h = project.hosting || {};
  return {
    via: h.via === 'cpod' ? 'cpod' : 'token',
    url: h.url || '',
    user: h.user || '',
    pin: h.pin || '',
    domains: Array.isArray(h.domains) ? h.domains : [],
    databases: Array.isArray(h.databases) ? h.databases : [],
  };
}

/** The address to suggest: the project's cPanel URL if it has one. */
function suggestedUrl(project) {
  try {
    return project.cpanel ? cp.normalizeUrl(project.cpanel) : '';
  } catch (_) {
    return '';
  }
}

function account(project) {
  const s = settings(project);
  if (!s.url || !s.user) throw new Error('Connect this project to its cPanel account first (Hosting tab).');
  if (s.via === 'cpod') return bridgedAccount(project, s);
  const token = cached(TOKEN_SERVICE, accountKey(s.url, s.user));
  if (!token) throw new Error(`No API token saved for ${s.user} on ${s.url} — reconnect in the Hosting tab.`);
  return { url: s.url, user: s.user, token, pin: s.pin };
}

/**
 * No API token: cPanel calls go to cpod, which runs the server's own `uapi`
 * as the account user. The cpod admin token authorises them.
 */
function bridgedAccount(project, s) {
  const { server } = cpod.link(project);
  const token = server && cpod.tokenFor(server);
  if (!token) throw new Error('This account is reached through cpod, but cpod is not linked — link it in the Pods tab.');
  return {
    via: 'cpod',
    url: server,
    user: s.user,
    bridge: (kind, module, fn, params) => client.request(server, token, 'POST', '/api/cpanel', { kind, module, fn, params }),
  };
}

function status(project) {
  const s = settings(project);
  let connected = false;
  try {
    connected = s.via === 'cpod'
      ? !!(s.user && cpodReady(project))
      : !!(s.url && s.user && cached(TOKEN_SERVICE, accountKey(s.url, s.user)));
  } catch (_) {}
  const cpodLink = cpod.link(project);
  return {
    via: s.via,
    url: s.url,
    user: s.user,
    pinned: !!s.pin,
    connected,
    suggestedUrl: suggestedUrl(project),
    domains: s.domains,
    databases: s.databases,
    cpod: { server: cpodLink.server, connected: !!(cpodLink.server && cpod.tokenFor(cpodLink.server)) },
  };
}

/**
 * Check the token and save it. A certificate the OS does not trust is
 * reported back (err.cert) so the user can compare and pin its fingerprint.
 */
async function connect(project, { url, user, token, pin }) {
  const origin = cp.normalizeUrl(url);
  const username = String(user || '').trim();
  if (!/^[a-z0-9_.-]{1,32}$/i.test(username)) throw new Error('Enter the cPanel username (not your email)');
  const tok = String(token || '').trim() || cached(TOKEN_SERVICE, accountKey(origin, username));
  if (!tok) throw new Error('Paste an API token — cPanel » Security » Manage API Tokens » Create');
  const acct = { url: origin, user: username, token: tok, pin: cp.normalizePin(pin) };
  const info = await cp.uapi(acct, 'Variables', 'get_user_information');
  if (info && info.user && info.user !== username) throw new Error(`That token belongs to "${info.user}", not "${username}"`);
  store(TOKEN_SERVICE, accountKey(origin, username), tok);
  overviewCache.delete(accountKey(origin, username));
  return { url: origin, user: username, pin: acct.pin, info: summarizeInfo(info) };
}

/**
 * Use cpod as the way in. Checks that the server lets this account run
 * `uapi`, and reads the account through it.
 */
async function connectViaCpod(project) {
  const { server } = cpod.link(project);
  if (!cpodReady(project)) throw new Error('Link cpod in the Pods tab first (the cpod package needs no API token or FTP).');
  let caps;
  try {
    caps = await cpod.call(project, 'GET', '/api/cpanel');
  } catch (err) {
    if (err.status === 404) throw new Error('This cpod is too old to reach cPanel — download a new cpod package from the Pods tab and extract it over the old one.');
    throw err;
  }
  if (!caps.uapi) {
    throw new Error(`cpod cannot run cPanel's "uapi" command on this server (account ${caps.user}). Your host has switched it off for this account; ask them for API tokens or for uapi access.`);
  }
  const acct = { via: 'cpod', url: server, user: caps.user, bridge: bridgedAccount(project, { user: caps.user }).bridge };
  const info = await cp.uapi(acct, 'Variables', 'get_user_information');
  overviewCache.delete(keyOf(acct));
  return { via: 'cpod', url: server, user: (info && info.user) || caps.user, info: summarizeInfo(info), api2: caps.api2 };
}

function forget(project) {
  const s = settings(project);
  if (s.via === 'cpod') {
    if (s.url && s.user) overviewCache.delete(keyOf(s));
    return;
  }
  if (s.url && s.user) {
    unstore(TOKEN_SERVICE, accountKey(s.url, s.user));
    overviewCache.delete(accountKey(s.url, s.user));
  }
}

function summarizeInfo(info) {
  const i = info || {};
  return {
    user: i.user || '',
    home: i.home || '',
    mainDomain: i.domain || '',
    plan: i.plan || '',
    ip: i.ip || '',
    owner: i.owner || '',
    contact: i.contact_email || '',
    created: i.created || null,
    limits: {
      addonDomains: i.maximum_addon_domains ?? null,
      subdomains: i.maximum_subdomains ?? null,
      databases: i.maximum_databases ?? null,
      passengerApps: i.maximum_passenger_apps ?? null,
    },
  };
}

/* ------------------------------------------------------------ overview */

const overviewCache = new Map();

function invalidate(project) {
  const s = settings(project);
  if (s.url && s.user) overviewCache.delete(keyOf(s));
}

async function settle(promises) {
  const keys = Object.keys(promises);
  const out = await Promise.allSettled(keys.map((k) => promises[k]));
  const values = {};
  const errors = {};
  out.forEach((r, i) => {
    if (r.status === 'fulfilled') values[keys[i]] = r.value;
    else errors[keys[i]] = r.reason && r.reason.message;
  });
  // A token or certificate problem breaks every call: report it once.
  const fatal = out.find((r) => r.status === 'rejected' && (r.reason.status === 401 || r.reason.cert));
  if (fatal) throw fatal.reason;
  return { values, errors };
}

function matchesHost(pattern, host) {
  if (pattern === host) return true;
  if (pattern.startsWith('*.')) {
    const rest = pattern.slice(1);
    return host.endsWith(rest) && host.slice(0, -rest.length).indexOf('.') === -1;
  }
  return false;
}

function sslFor(domain, hosts) {
  for (const h of hosts || []) {
    const c = h.certificate || {};
    const names = c.domains || h.domains || [];
    if (!names.some((n) => matchesHost(String(n).toLowerCase(), domain))) continue;
    const notAfter = Number(c.not_after) * 1000 || null;
    return {
      issuer: (c.issuer && (c.issuer.organizationName || c.issuer.commonName)) || '',
      selfSigned: Number(c.is_self_signed) === 1,
      autossl: Number(c.is_autossl) === 1,
      notAfter,
      daysLeft: notAfter ? Math.floor((notAfter - Date.now()) / 86400000) : null,
    };
  }
  return null;
}

async function cpodPods(project) {
  const { server } = cpod.link(project);
  if (!server || !cpod.tokenFor(server)) return null;
  try {
    const res = await cpod.call(project, 'GET', '/api/pods');
    return res.pods || [];
  } catch (_) {
    return null;
  }
}

async function overview(project, { fresh } = {}) {
  const acct = account(project);
  const key = keyOf(acct);
  const hit = overviewCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < OVERVIEW_TTL_MS) return decorate(project, hit.data);

  const { values: v, errors } = await settle({
    info: cp.uapi(acct, 'Variables', 'get_user_information'),
    domains: cp.uapi(acct, 'DomainInfo', 'domains_data', { format: 'list' }),
    usage: cp.uapi(acct, 'ResourceUsage', 'get_usages'),
    ssl: cp.uapi(acct, 'SSL', 'installed_hosts'),
    databases: cp.uapi(acct, 'Mysql', 'list_databases'),
    dbUsers: cp.uapi(acct, 'Mysql', 'list_users'),
    restrictions: cp.uapi(acct, 'Mysql', 'get_restrictions'),
    dbServer: cp.uapi(acct, 'Mysql', 'get_server_information'),
  });

  const domainRows = Array.isArray(v.domains) ? v.domains : flattenDomains(v.domains);
  const data = {
    fetchedAt: Date.now(),
    account: summarizeInfo(v.info),
    usage: (v.usage || []).map((u) => ({
      id: u.id,
      label: String(u.description || u.id).replace(/®/g, ''),
      usage: Number(u.usage) || 0,
      maximum: u.maximum === null || u.maximum === undefined || u.maximum === 'unlimited' ? null : Number(u.maximum),
      formatter: u.formatter || null,
      error: u.error || null,
    })),
    domains: domainRows
      .map((d) => ({
        domain: String(d.domain || d.servername || '').toLowerCase(),
        type: String(d.type || '').replace(/_domain$/, '') || 'domain',
        docroot: String(d.documentroot || d.docroot || '').replace(/\/+$/, ''),
        ssl: null,
      }))
      .filter((d) => d.domain),
    ssl: v.ssl || [],
    databases: (v.databases || []).map((d) => ({
      name: d.database,
      size: Number(d.disk_usage) || 0,
      users: d.users || [],
    })),
    dbUsers: (v.dbUsers || []).map((u) => ({ user: u.user, short: u.shortuser || u.user, databases: u.databases || [] })),
    prefix: (v.restrictions && v.restrictions.prefix) || '',
    limits: {
      dbName: Number(v.restrictions && v.restrictions.max_database_name_length) || 64,
      dbUser: Number(v.restrictions && v.restrictions.max_username_length) || 32,
    },
    dbServer: v.dbServer ? { version: v.dbServer.version || '', host: v.dbServer.host || 'localhost', remote: Number(v.dbServer.is_remote) === 1 } : null,
    errors,
  };
  for (const d of data.domains) d.ssl = sslFor(d.domain, data.ssl);
  delete data.ssl;
  data.domains.sort((a, b) => typeOrder(a.type) - typeOrder(b.type) || a.domain.localeCompare(b.domain));
  overviewCache.set(key, { at: Date.now(), data });
  return decorate(project, data);
}

/** domains_data format=hash, in case a server ignores format=list. */
function flattenDomains(hash) {
  if (!hash || typeof hash !== 'object') return [];
  const out = [];
  const add = (d, type) => { if (d && typeof d === 'object') out.push({ ...d, type: d.type || type }); };
  add(hash.main_domain, 'main_domain');
  for (const [k, type] of [['addon_domains', 'addon_domain'], ['sub_domains', 'sub_domain'], ['parked_domains', 'parked_domain']]) {
    for (const d of hash[k] || []) add(typeof d === 'string' ? { domain: d } : d, type);
  }
  return out;
}

function typeOrder(t) {
  return { main: 0, addon: 1, sub: 2, parked: 3 }[t] ?? 4;
}

/** Per-project facts layered on the (shared, cached) account data. */
async function decorate(project, data) {
  const s = settings(project);
  const pods = await cpodPods(project);
  const podsByHost = new Map();
  for (const pod of pods || []) {
    for (const host of (pod.routes && pod.routes.hosts) || []) {
      const list = podsByHost.get(host) || [];
      list.push(pod.name);
      podsByHost.set(host, list);
    }
  }
  const acct = { url: s.url, user: s.user };
  return {
    ...data,
    domains: data.domains.map((d) => ({
      ...d,
      pods: podsByHost.get(d.domain) || [],
      mine: s.domains.includes(d.domain),
    })),
    databases: data.databases.map((d) => ({
      ...d,
      mine: s.databases.some((x) => x.name === d.name),
      credentials: d.users.filter((u) => !!cached(DB_SERVICE, dbKey(acct, u))),
    })),
    cpod: { linked: pods !== null, server: cpod.link(project).server },
  };
}

/* ------------------------------------------------------------ domains */

const LABEL_RX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOMAIN_RX = /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function cleanDir(dir) {
  const d = String(dir || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!d) return undefined;
  if (d.split('/').some((seg) => seg === '..' || seg === '')) throw new Error('The folder may not contain ".." or empty parts');
  return d;
}

/** UAPI on cPanel 138+, API 2 on older servers. */
async function withFallback(acct, uapiCall, api2Call) {
  try {
    return await uapiCall();
  } catch (err) {
    if (!err.unknownFunction) throw err;
    return api2Call();
  }
}

async function createDomain(project, { kind, label, root, domain, dir }) {
  const acct = account(project);
  let fqdn;
  if (kind === 'sub') {
    const l = String(label || '').trim().toLowerCase();
    const r = String(root || '').trim().toLowerCase();
    if (!LABEL_RX.test(l)) throw new Error('The subdomain may use a–z, 0–9 and "-" (e.g. "shop")');
    if (!DOMAIN_RX.test(r)) throw new Error('Pick the domain to put it under');
    fqdn = `${l}.${r}`;
    await cp.uapi(acct, 'SubDomain', 'addsubdomain', { domain: l, rootdomain: r, dir: cleanDir(dir) || `public_html/${fqdn}`, disallowdot: 1 });
  } else if (kind === 'addon') {
    const d = String(domain || '').trim().toLowerCase().replace(/^www\./, '');
    if (!DOMAIN_RX.test(d)) throw new Error('Enter a domain like example.org (it must already point to this server)');
    const l = String(label || d.split('.')[0]).toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 30) || 'site';
    const params = { newdomain: d, subdomain: l, dir: cleanDir(dir) || `public_html/${d}` };
    await withFallback(acct,
      () => cp.uapi(acct, 'AddonDomain', 'addaddondomain', params),
      () => cp.api2(acct, 'AddonDomain', 'addaddondomain', params));
    fqdn = d;
  } else {
    throw new Error('Choose a subdomain or an addon domain');
  }
  invalidate(project);
  return { domain: fqdn };
}

async function deleteDomain(project, { domain }) {
  const acct = account(project);
  const d = String(domain || '').toLowerCase();
  const data = await overview(project, { fresh: true });
  const row = data.domains.find((x) => x.domain === d);
  if (!row) throw new Error(`${d} is not on this account`);
  if (row.type === 'main') throw new Error('The main domain of a cPanel account cannot be removed');
  if (row.type === 'sub') {
    await withFallback(acct,
      () => cp.uapi(acct, 'SubDomain', 'delsubdomain', { domain: d }),
      () => cp.api2(acct, 'SubDomain', 'delsubdomain', { domain: d }));
  } else if (row.type === 'addon') {
    const list = await withFallback(acct,
      () => cp.uapi(acct, 'AddonDomain', 'listaddondomains'),
      () => cp.api2(acct, 'AddonDomain', 'listaddondomains'));
    const entry = (list || []).find((x) => String(x.domain).toLowerCase() === d);
    if (!entry || !entry.domainkey) throw new Error(`Could not find the internal name of ${d}`);
    const params = { domain: d, subdomain: entry.domainkey };
    await withFallback(acct,
      () => cp.uapi(acct, 'AddonDomain', 'deladdondomain', params),
      () => cp.api2(acct, 'AddonDomain', 'deladdondomain', params));
  } else {
    throw new Error(`Removing ${row.type} domains is not supported here — use cPanel`);
  }
  invalidate(project);
  return { removed: d, docroot: row.docroot, pods: row.pods };
}

async function autossl(project) {
  await cp.uapi(account(project), 'SSL', 'start_autossl_check');
  invalidate(project);
  return { ok: true };
}

/* ------------------------------------------------------------ databases */

const NAME_RX = /^[A-Za-z0-9_]+$/;

function strongPassword(length = 24) {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789'];
  const all = sets.join('');
  const pick = (chars) => chars[crypto.randomInt(chars.length)];
  const out = sets.map(pick);
  while (out.length < length) out.push(pick(all));
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out.join('');
}

function withPrefix(prefix, name) {
  const n = String(name || '').trim();
  return prefix && !n.startsWith(prefix) ? prefix + n : n;
}

async function restrictions(acct) {
  const r = await cp.uapi(acct, 'Mysql', 'get_restrictions');
  return {
    prefix: (r && r.prefix) || '',
    dbName: Number(r && r.max_database_name_length) || 64,
    dbUser: Number(r && r.max_username_length) || 32,
  };
}

function link(project, mutate) {
  // Saved by the caller (index.js) through config; here we only compute.
  const h = { ...(project.hosting || {}) };
  h.domains = [...(h.domains || [])];
  h.databases = [...(h.databases || [])];
  mutate(h);
  h.domains = [...new Set(h.domains)];
  const seen = new Set();
  h.databases = h.databases.filter((d) => d && d.name && !seen.has(d.name) && seen.add(d.name));
  return h;
}

/** Full (prefixed) names, checked against the server's rules. Throws the first problem. */
function dbNames(r, name, user) {
  const dbName = withPrefix(r.prefix, name);
  const dbUser = withPrefix(r.prefix, user || name);
  for (const [label, value, max] of [['Database name', dbName, r.dbName], ['User name', dbUser, r.dbUser]]) {
    const short = r.prefix ? value.slice(r.prefix.length) : value;
    if (!short || !NAME_RX.test(short)) throw new Error(`${label}: use letters, digits and "_" only`);
    if (value.length > max) throw new Error(`${label} "${value}" is longer than this server allows (${max} characters including "${r.prefix}")`);
  }
  return { dbName, dbUser };
}

async function createDatabase(project, { name, user, privileges }) {
  const acct = account(project);
  const r = await restrictions(acct);
  const { dbName, dbUser } = dbNames(r, name, user);

  const users = await cp.uapi(acct, 'Mysql', 'list_users');
  const existingUser = (users || []).some((u) => u.user === dbUser);
  if (existingUser && !cached(DB_SERVICE, dbKey(acct, dbUser))) {
    throw new Error(`The user ${dbUser} already exists and Hangar does not know its password — pick another user name, or save its password first`);
  }

  await cp.uapi(acct, 'Mysql', 'create_database', { name: dbName });
  let password = null;
  try {
    if (!existingUser) {
      password = strongPassword();
      await cp.uapi(acct, 'Mysql', 'create_user', { name: dbUser, password });
      store(DB_SERVICE, dbKey(acct, dbUser), password);
    }
    await cp.uapi(acct, 'Mysql', 'set_privileges_on_database', {
      user: dbUser,
      database: dbName,
      privileges: privileges || 'ALL PRIVILEGES',
    });
  } catch (err) {
    // Leave nothing half-made behind.
    await cp.uapi(acct, 'Mysql', 'delete_database', { name: dbName }).catch(() => {});
    if (password) {
      await cp.uapi(acct, 'Mysql', 'delete_user', { name: dbUser }).catch(() => {});
      unstore(DB_SERVICE, dbKey(acct, dbUser));
    }
    throw err;
  }
  invalidate(project);
  return {
    database: dbName,
    user: dbUser,
    newUser: !existingUser,
    hosting: link(project, (h) => h.databases.push({ name: dbName, user: dbUser })),
  };
}

async function deleteDatabase(project, { name, dropUsers }) {
  const acct = account(project);
  const list = await cp.uapi(acct, 'Mysql', 'list_databases');
  const db = (list || []).find((d) => d.database === name);
  if (!db) throw new Error(`${name} is not on this account`);
  await cp.uapi(acct, 'Mysql', 'delete_database', { name });
  const dropped = [];
  if (dropUsers) {
    const users = await cp.uapi(acct, 'Mysql', 'list_users');
    for (const u of db.users || []) {
      const entry = (users || []).find((x) => x.user === u);
      if (entry && (entry.databases || []).filter((d) => d !== name).length) continue; // still used elsewhere
      await cp.uapi(acct, 'Mysql', 'delete_user', { name: u }).catch(() => {});
      unstore(DB_SERVICE, dbKey(acct, u));
      dropped.push(u);
    }
  }
  invalidate(project);
  return { removed: name, droppedUsers: dropped, hosting: link(project, (h) => { h.databases = h.databases.filter((d) => d.name !== name); }) };
}

async function resetPassword(project, { user }) {
  const acct = account(project);
  const password = strongPassword();
  await cp.uapi(acct, 'Mysql', 'set_password', { user, password });
  store(DB_SERVICE, dbKey(acct, user), password);
  invalidate(project);
  return { user };
}

/** For a user made outside Hangar: remember its password (checked through cpod when possible). */
async function savePassword(project, { user, password, database }) {
  const acct = account(project);
  if (!user || !password) throw new Error('User and password are required');
  let verified = false;
  if (database && cpodReady(project)) {
    await dbRun(project, { database, user, password }, ['SELECT 1']);
    verified = true;
  }
  store(DB_SERVICE, dbKey(acct, user), String(password));
  invalidate(project);
  return { user, verified };
}

/** The user to connect as for a database: the linked one, else any whose password Hangar has. */
async function credentials(project, { database, user }) {
  const acct = account(project);
  const s = settings(project);
  let dbUser = user || (s.databases.find((d) => d.name === database) || {}).user;
  if (!dbUser) {
    const list = await cp.uapi(acct, 'Mysql', 'list_databases');
    const db = (list || []).find((d) => d.database === database);
    if (!db) throw new Error(`${database} is not on this account`);
    dbUser = (db.users || []).find((u) => cached(DB_SERVICE, dbKey(acct, u))) || (db.users || [])[0];
  }
  if (!dbUser) throw new Error(`${database} has no user yet — add one (Databases » Create) or in cPanel`);
  const password = cached(DB_SERVICE, dbKey(acct, dbUser));
  if (!password) {
    const err = new Error(`Hangar does not know the password of ${dbUser}. Save it once, or reset it.`);
    err.needsPassword = dbUser;
    throw err;
  }
  const host = 'localhost';
  const port = 3306;
  return {
    host,
    port,
    database,
    user: dbUser,
    password,
    url: `mysql://${encodeURIComponent(dbUser)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`,
  };
}

function envFor(creds, prefix = 'DB_') {
  const p = String(prefix || '').toUpperCase().replace(/[^A-Z0-9_]/g, '');
  return {
    [`${p}HOST`]: creds.host,
    [`${p}PORT`]: String(creds.port),
    [`${p}NAME`]: creds.database,
    [`${p}USER`]: creds.user,
    [`${p}PASSWORD`]: creds.password,
    [p === 'DB_' ? 'DATABASE_URL' : `${p}URL`]: creds.url,
  };
}

/** Put a database's connection settings into a pod's secrets (it restarts if running). */
async function pushToPod(project, { database, user, pod, prefix }) {
  if (!/^[a-z0-9-]+$/.test(String(pod || ''))) throw new Error('Pick a pod');
  const creds = await credentials(project, { database, user });
  const set = envFor(creds, prefix || 'DB_');
  const res = await cpod.call(project, 'PATCH', `/api/pods/${pod}/env`, { set });
  return { pod, keys: Object.keys(set), restarted: !!res.restarted };
}

/* ------------------------------------------------------------ database browser (through cpod) */

function cpodReady(project) {
  const { server } = cpod.link(project);
  return !!(server && cpod.tokenFor(server));
}

async function dbRun(project, conn, statements, maxRows) {
  const { server } = cpod.link(project);
  if (!cpodReady(project)) {
    throw new Error('Database stats and browsing run through cpod on the server — link cpod in the Pods tab first.');
  }
  return client.request(server, cpod.tokenFor(server), 'POST', '/api/db/query', {
    user: conn.user,
    password: conn.password,
    database: conn.database,
    statements,
    maxRows: maxRows || 500,
  });
}

const qid = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const qstr = (s) => "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";

function rowsToObjects(result) {
  if (!result || result.error) return [];
  return result.rows.map((row) => Object.fromEntries(result.columns.map((c, i) => [c.name, row[i]])));
}

async function dbStats(project, { database, user }) {
  const creds = await credentials(project, { database, user });
  const out = await dbRun(project, creds, [
    'SELECT VERSION() AS version, @@character_set_database AS charset, @@collation_database AS collation, NOW() AS now',
    `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rows_estimate,
            DATA_LENGTH AS data_bytes, INDEX_LENGTH AS index_bytes, DATA_FREE AS free_bytes,
            AUTO_INCREMENT AS auto_increment, CREATE_TIME AS created, UPDATE_TIME AS updated,
            TABLE_COLLATION AS collation
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
      ORDER BY DATA_LENGTH + INDEX_LENGTH DESC, TABLE_NAME`,
    "SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime','Threads_connected','Questions','Slow_queries','Max_used_connections')",
    'SELECT @@max_connections AS max_connections, @@max_user_connections AS max_user_connections',
    `SELECT (SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()) AS routines,
            (SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE()) AS triggers,
            (SELECT COUNT(*) FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE()) AS events`,
  ]);
  const [server, tables, status, limits, objects] = out.results;
  const statusMap = Object.fromEntries(rowsToObjects(status).map((r) => [r.Variable_name, Number(r.Value)]));
  const tableRows = rowsToObjects(tables).map((t) => ({
    ...t,
    rows_estimate: Number(t.rows_estimate) || 0,
    data_bytes: Number(t.data_bytes) || 0,
    index_bytes: Number(t.index_bytes) || 0,
    free_bytes: Number(t.free_bytes) || 0,
  }));
  return {
    database,
    user: creds.user,
    via: out.via,
    ms: out.ms,
    server: rowsToObjects(server)[0] || {},
    status: statusMap,
    limits: rowsToObjects(limits)[0] || {},
    objects: rowsToObjects(objects)[0] || {},
    tables: tableRows,
    totals: {
      tables: tableRows.filter((t) => t.type !== 'VIEW').length,
      views: tableRows.filter((t) => t.type === 'VIEW').length,
      rows: tableRows.reduce((n, t) => n + t.rows_estimate, 0),
      bytes: tableRows.reduce((n, t) => n + t.data_bytes + t.index_bytes, 0),
    },
    errors: out.results.filter((r) => r.error).map((r) => r.error),
  };
}

async function dbTable(project, { database, user, table, offset, limit, order, dir }) {
  const creds = await credentials(project, { database, user });
  const lim = Math.min(500, Math.max(1, Number(limit) || 50));
  const off = Math.max(0, Number(offset) || 0);
  const out = await dbRun(project, creds, [
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS \`key\`,
            COLUMN_DEFAULT AS \`default\`, EXTRA AS extra
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${qstr(table)}
      ORDER BY ORDINAL_POSITION`,
  ]);
  const columns = rowsToObjects(out.results[0]);
  if (!columns.length) throw new Error(`No table ${table} in ${database}`);
  const orderCol = columns.find((c) => c.name === order);
  const orderSql = orderCol ? ` ORDER BY ${qid(orderCol.name)} ${dir === 'desc' ? 'DESC' : 'ASC'}` : '';
  const data = await dbRun(project, creds, [
    `SELECT * FROM ${qid(table)}${orderSql} LIMIT ${lim} OFFSET ${off}`,
    `SELECT COUNT(*) AS n FROM ${qid(table)}`,
    `SHOW INDEX FROM ${qid(table)}`,
  ], lim);
  const [rows, count, indexes] = data.results;
  if (rows.error) throw new Error(rows.error);
  return {
    table,
    columns,
    rows: rows.rows,
    rowColumns: rows.columns.map((c) => c.name),
    total: count.error ? null : Number(count.rows[0][0]),
    offset: off,
    limit: lim,
    indexes: rowsToObjects(indexes).map((i) => ({ name: i.Key_name, column: i.Column_name, unique: Number(i.Non_unique) === 0, seq: i.Seq_in_index })),
    ms: data.ms,
  };
}

async function dbQuery(project, { database, user, sql }) {
  const text = String(sql || '').trim().replace(/;\s*$/, '');
  if (!text) throw new Error('Write a query first');
  const creds = await credentials(project, { database, user });
  const out = await dbRun(project, creds, [text], 500);
  const r = out.results[0];
  return { ...r, via: out.via, server: out.server };
}

/* ------------------------------------------------------------ point a domain at cpod */

function passengerLines(text) {
  return String(text || '').split(/\r?\n/).filter((l) => /^\s*Passenger[A-Za-z]+\s/.test(l));
}

function stripManaged(text) {
  const rx = new RegExp(`${escapeRx(MANAGED_BEGIN.split(' (')[0])}[^\\n]*\\n[\\s\\S]*?${escapeRx(MANAGED_END)}[^\\n]*\\n?`, 'g');
  return String(text || '').replace(rx, '');
}

function escapeRx(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function readFile(acct, dir, file) {
  try {
    const r = await cp.uapi(acct, 'Fileman', 'get_file_content', { dir, file, from_charset: 'UTF-8', to_charset: 'UTF-8' });
    return { exists: true, content: String((r && r.content) || '') };
  } catch (err) {
    if (/no such file|does not exist|not found|ENOENT|cannot open|could not open/i.test(err.message)) return { exists: false, content: '' };
    throw err;
  }
}

async function writeFile(acct, dir, file, content) {
  return cp.uapi(acct, 'Fileman', 'save_file_content', { dir, file, content, from_charset: 'UTF-8', to_charset: 'UTF-8' }, { post: true });
}

/**
 * Make `domain` serve cpod. cPanel's "Setup Node.js App" (CloudLinux)
 * configures Passenger with a few lines in the app domain's .htaccess; the
 * same lines in another domain's document root send that domain to the very
 * same app — cpod — which then routes by Host to the right pod.
 *
 * Order of preference: copy the Passenger lines from cpod's own domain; else
 * register the domain in Application Manager when cpod lives there; else
 * write the lines from what cpod reports about itself.
 */
async function linkDomain(project, { domain, force }) {
  const acct = account(project);
  const { server } = cpod.link(project);
  if (!cpodReady(project)) throw new Error('Link cpod in the Pods tab first — the domain will be routed to it');
  const d = String(domain || '').toLowerCase();
  const cpodHost = new URL(client.publicOrigin(server)).hostname.toLowerCase();
  if (d === cpodHost) return { domain: d, method: 'already', note: `${d} is cpod's own address` };

  const data = await overview(project, { fresh: true });
  const target = data.domains.find((x) => x.domain === d);
  if (!target) throw new Error(`${d} is not on this account`);
  if (!target.docroot) throw new Error(`cPanel did not report a document root for ${d}`);
  const home = data.account.home;
  const status = await cpod.call(project, 'GET', '/api/status');

  // 1. The Passenger lines cpod's own domain already uses.
  let lines = [];
  let method = '';
  const own = data.domains.find((x) => x.domain === cpodHost)
    || data.domains.find((x) => cpodHost.endsWith('.' + x.domain) && x.type === 'main');
  if (own && own.docroot) {
    const ht = await readFile(acct, own.docroot, '.htaccess');
    lines = passengerLines(ht.content).filter((l) => !/^\s*PassengerBaseURI\s/i.test(l));
    if (lines.length && lines.some((l) => /PassengerAppRoot/i.test(l))) method = 'copied';
    else lines = [];
  }

  // 2. Application Manager.
  if (!lines.length && status.root) {
    let apps = null;
    try { apps = await cp.uapi(acct, 'PassengerApps', 'list_applications'); } catch (_) {}
    const mine = apps && Object.values(apps).find((a) => a && String(a.path).replace(/\/+$/, '') === String(status.root).replace(/\/+$/, ''));
    if (mine) {
      const name = `cpod-${d.replace(/[^a-z0-9]+/g, '-')}`.slice(0, 50);
      const rel = home && status.root.startsWith(home) ? status.root.slice(home.length) || '/' : status.root;
      await cp.uapi(acct, 'PassengerApps', 'register_application', {
        name, path: rel, domain: d, base_uri: '/', deployment_mode: 'production', enabled: 1,
      });
      invalidate(project);
      return { domain: d, method: 'application-manager', app: name, check: await probe(d, server) };
    }
  }

  // 3. Generated from cpod's own report.
  if (!lines.length) {
    if (!status.root || !status.execPath) throw new Error('cpod did not report where it runs; update cpod on the server');
    lines = [
      `PassengerAppRoot "${status.root}"`,
      `PassengerNodejs "${status.execPath}"`,
      'PassengerAppType node',
      'PassengerStartupFile app.js',
    ];
    method = 'generated';
  }

  const ht = await readFile(acct, target.docroot, '.htaccess');
  const rest = stripManaged(ht.content);
  const foreign = passengerLines(rest);
  if (foreign.length && !force) {
    const err = new Error(`${d} already runs another Passenger app (its .htaccess has ${foreign[0].trim()}). Linking would replace it.`);
    err.conflict = true;
    throw err;
  }
  const cleaned = force
    ? rest.split(/\r?\n/).filter((l) => !/^\s*Passenger[A-Za-z]+\s/.test(l)).join('\n')
    : rest;
  const block = [MANAGED_BEGIN, ...lines.map((l) => l.trim()), 'PassengerBaseURI "/"', MANAGED_END].join('\n');
  const content = `${block}\n${cleaned.replace(/^\n+/, '')}`;
  await writeFile(acct, target.docroot, '.htaccess', content);
  invalidate(project);
  return { domain: d, method, check: await probe(d, server) };
}

async function unlinkDomain(project, { domain }) {
  const acct = account(project);
  const data = await overview(project, { fresh: true });
  const target = data.domains.find((x) => x.domain === String(domain || '').toLowerCase());
  if (!target) throw new Error(`${domain} is not on this account`);
  const ht = await readFile(acct, target.docroot, '.htaccess');
  if (!ht.content.includes(MANAGED_BEGIN.split(' (')[0])) return { domain: target.domain, changed: false };
  await writeFile(acct, target.docroot, '.htaccess', stripManaged(ht.content));
  invalidate(project);
  return { domain: target.domain, changed: true };
}

/**
 * Where each domain's traffic goes, from its .htaccess: 'cpod' (our block),
 * 'app' (another Passenger app, e.g. the Setup Node.js App that is cpod
 * itself), or 'files' (plain hosting).
 */
async function domainRoutes(project) {
  const acct = account(project);
  const data = await overview(project);
  const out = {};
  await Promise.all(data.domains.map(async (d) => {
    if (!d.docroot) return;
    try {
      const ht = await readFile(acct, d.docroot, '.htaccess');
      if (ht.content.includes(MANAGED_BEGIN.split(' (')[0])) out[d.domain] = 'cpod';
      else if (passengerLines(ht.content).some((l) => /PassengerAppRoot/i.test(l))) out[d.domain] = 'app';
      else out[d.domain] = 'files';
    } catch (_) {
      out[d.domain] = null;
    }
  }));
  return { routes: out };
}

/** Ask cpod through the new domain itself; proves DNS + Passenger + cpod. */
async function probe(domain, server) {
  const token = cpod.tokenFor(server);
  for (const scheme of ['https', 'http']) {
    try {
      const s = await client.request(`${scheme}://${domain}`, token, 'GET', '/api/status');
      return { ok: true, url: `${scheme}://${domain}/`, cpod: s.version };
    } catch (err) {
      if (scheme === 'http') return { ok: false, error: err.message };
    }
  }
  return { ok: false };
}

/* ------------------------------------------------------------ install cpod through the API */

/**
 * Upload the cpod runtime into the account's home with Fileman, plus a fresh
 * admin token. The Node.js app itself is then created once in cPanel
 * ("Setup Node.js App"); after that every domain can be linked from here.
 */
async function installCpod(project, { dir, server }) {
  const acct = account(project);
  if (acct.via === 'cpod') throw new Error('cpod is already installed — this account is reached through it');
  const folder = cleanDir(dir) || 'cpod';
  const url = String(server || '').trim().replace(/\/+$/, '');
  client.adminBase(url); // validates the URL
  const groups = new Map();
  for (const rel of cpod.RUNTIME_FILES) {
    const sub = path.posix.dirname(rel);
    const target = sub === '.' ? folder : `${folder}/${sub}`;
    if (!groups.has(target)) groups.set(target, []);
    groups.get(target).push({ name: path.posix.basename(rel), content: fs.readFileSync(path.join(cpod.CPOD_ROOT, rel)) });
  }
  let files = 0;
  for (const [target, list] of groups) {
    await cp.upload(acct, target, list);
    files += list.length;
  }
  const token = crypto.randomBytes(24).toString('base64url');
  await cp.upload(acct, `${folder}/var`, [{ name: 'token', content: token + '\n' }], { permissions: '0600' });
  cpod.saveToken(url, token);
  return { dir: folder, files: files + 1, server: url };
}

/* ------------------------------------------------------------ new site wizard */

const jobs = new Map();

function job() {
  const id = crypto.randomBytes(6).toString('hex');
  const j = { id, lines: [], state: 'running', steps: [], result: {}, error: null, startedAt: Date.now() };
  jobs.set(id, j);
  setTimeout(() => jobs.delete(id), 3600 * 1000).unref();
  return j;
}

function getJob(id) {
  const j = jobs.get(id);
  if (!j) return null;
  return { id: j.id, state: j.state, lines: j.lines, steps: j.steps, result: j.result, error: j.error };
}

/**
 * Everything "New site" would trip over, found before it changes anything:
 * names taken or invalid, a missing root domain, cpod or pod.json not ready.
 */
async function preflight(project, o) {
  const problems = [];
  const data = await overview(project, { fresh: true });
  const has = (d) => data.domains.some((x) => x.domain === d);
  const dm = o.domain || {};
  if (dm.mode === 'sub') {
    const l = String(dm.label || '').trim().toLowerCase();
    const r = String(dm.root || '').trim().toLowerCase();
    if (!LABEL_RX.test(l)) problems.push('The subdomain may use a–z, 0–9 and "-"');
    else if (!has(r)) problems.push(`${r || 'The parent domain'} is not on this account`);
    else if (has(`${l}.${r}`)) problems.push(`${l}.${r} already exists — choose "A domain already on the account" to use it`);
  } else if (dm.mode === 'addon') {
    const d = String(dm.name || '').trim().toLowerCase().replace(/^www\./, '');
    if (!DOMAIN_RX.test(d)) problems.push('Enter a domain like example.org');
    else if (has(d)) problems.push(`${d} is already on this account — choose "A domain already on the account"`);
  } else if (dm.mode === 'existing') {
    if (!has(String(dm.name || '').toLowerCase())) problems.push(`${dm.name} is not on this account`);
  }

  if (o.database && o.database.create) {
    try {
      const { dbName, dbUser } = dbNames({ prefix: data.prefix, ...data.limits }, o.database.name, o.database.user);
      if (data.databases.some((d) => d.name === dbName)) problems.push(`The database ${dbName} already exists — pick another name, or connect it from Databases`);
      const u = data.dbUsers.find((x) => x.user === dbUser);
      if (u && !cached(DB_SERVICE, dbKey(account(project), dbUser))) problems.push(`The database user ${dbUser} already exists and Hangar does not know its password`);
    } catch (err) {
      problems.push(err.message);
    }
  }

  if (o.deploy !== false && cpodReady(project)) {
    try {
      await cpod.call(project, 'GET', '/api/status');
    } catch (err) {
      problems.push(`cpod does not answer: ${err.message}`);
    }
    const info = cpod.readManifest(project);
    if (info.exists && !info.valid) problems.push(`pod.json: ${info.error}`);
  }
  return problems;
}

/**
 * One click: domain → route to cpod → pod.json → database → deploy →
 * secrets → SSL. Every step is logged; a failing step stops the run and the
 * finished steps stay (each can also be done again from the tabs).
 *
 * @param saveHosting (hosting) => project  persists project.hosting
 * @param deployPod   (job, project, log) => Promise  the cpod deploy engine
 */
function newSite(project, opts, { saveHosting, deployPod, writeManifest }) {
  const j = job();
  const log = (line) => j.lines.push(`${new Date().toISOString().slice(11, 19)}  ${line}`);
  const step = async (title, fn) => {
    const s = { title, state: 'running' };
    j.steps.push(s);
    log(`▸ ${title}`);
    try {
      const out = await fn();
      s.state = 'done';
      return out;
    } catch (err) {
      s.state = 'failed';
      s.error = err.message;
      throw err;
    }
  };

  (async () => {
    let current = project;
    const o = opts || {};
    let domain = null;

    await step('Check everything first', async () => {
      const problems = await preflight(current, o);
      if (problems.length) throw new Error(problems.join(' · '));
      log('  names are free, the account and cpod answer — nothing changed yet');
    });

    if (o.domain && o.domain.mode && o.domain.mode !== 'none') {
      if (o.domain.mode === 'existing') {
        domain = String(o.domain.name || '').toLowerCase();
        log(`Using ${domain}`);
      } else {
        const made = await step(o.domain.mode === 'sub' ? 'Create the subdomain' : 'Add the domain', () => createDomain(current, {
          kind: o.domain.mode, label: o.domain.label, root: o.domain.root, domain: o.domain.name, dir: o.domain.dir,
        }));
        domain = made.domain;
        log(`  ${domain} created`);
      }
      current = saveHosting(link(current, (h) => h.domains.push(domain)));
      j.result.domain = domain;
    }

    if (domain && o.route !== false && cpodReady(current)) {
      const linked = await step('Route the domain to cpod', () => linkDomain(current, { domain, force: !!o.force }));
      log(`  ${linked.method === 'copied' ? 'Passenger lines copied from cpod\'s own domain' : linked.method === 'application-manager' ? 'Registered in Application Manager' : linked.method === 'generated' ? 'Passenger lines written from cpod\'s own report' : linked.note || 'done'}`);
      if (linked.check) log(linked.check.ok ? `  cpod answers on ${linked.check.url}` : `  Not answering yet (${linked.check.error}) — DNS or SSL may still be on its way`);
    }

    if (domain && o.deploy !== false && cpodReady(current)) {
      await step('Add the domain to pod.json', async () => {
        const info = cpod.readManifest(current);
        const hosts = new Set(((info.raw && info.raw.routes && info.raw.routes.hosts) || []));
        hosts.add(domain);
        const res = writeManifest(current, { hosts: [...hosts] });
        log(`  pod "${(res.manifest && res.manifest.name) || ''}" answers on ${[...hosts].join(', ')}`);
      });
    }

    let db = null;
    if (o.database && o.database.create) {
      db = await step('Create the database and its user', () => createDatabase(current, { name: o.database.name, user: o.database.user }));
      current = saveHosting(db.hosting);
      log(`  ${db.database} with user ${db.user}${db.newUser ? ' (password saved in your OS keychain)' : ''}`);
      j.result.database = db.database;
    }

    if (o.deploy !== false && cpodReady(current)) {
      const fake = { stats: {}, dryRun: false, cancelled: false, result: null };
      await step('Deploy the pod', () => deployPod(fake, current, (line) => log(`  ${line}`)));
      j.result.urls = (fake.result && fake.result.urls) || [];
      const podName = (cpod.readManifest(current).manifest || {}).name;
      j.result.pod = podName;

      if (db && podName) {
        const pushed = await step('Give the pod its database settings', () => pushToPod(current, { database: db.database, user: db.user, pod: podName }));
        log(`  set ${pushed.keys.join(', ')}${pushed.restarted ? ' — pod restarted' : ''}`);
      }
    }

    if (domain && o.ssl !== false) {
      await step('Ask AutoSSL for a certificate', async () => {
        try {
          await autossl(current);
          log('  AutoSSL check started; the certificate usually arrives within a few minutes');
        } catch (err) {
          log(`  AutoSSL is not available on this account (${err.message})`);
        }
      });
    }

    j.state = 'done';
    log('✔ Done');
  })().catch((err) => {
    j.state = 'failed';
    j.error = err.message;
    log(`✖ ${err.message}`);
  });

  return { jobId: j.id };
}

module.exports = {
  settings,
  status,
  connect,
  connectViaCpod,
  forget,
  overview,
  invalidate,
  createDomain,
  deleteDomain,
  autossl,
  createDatabase,
  deleteDatabase,
  resetPassword,
  savePassword,
  credentials,
  envFor,
  pushToPod,
  dbStats,
  dbTable,
  dbQuery,
  linkDomain,
  unlinkDomain,
  domainRoutes,
  installCpod,
  newSite,
  getJob,
  link,
  strongPassword,
  stripManaged,
  passengerLines,
  MANAGED_BEGIN,
};
