'use strict';

/**
 * A stand-in cPanel account for tests: the UAPI (/execute/…) and API 2
 * (/json-api/cpanel) calls Hangar's Hosting tab makes, with the response
 * shapes from the cPanel docs. Files live in a real temp "home" directory.
 *
 * MySQL functions run real SQL when `mysql` is given ({ host, port, user,
 * password } of an admin account), so databases, users and grants made
 * through the "cPanel API" exist and can be browsed afterwards.
 *
 * `legacy: true` behaves like a server older than cPanel 138: no UAPI for
 * addon domains or for deleting subdomains, so callers must use API 2.
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const mysqlClient = require('../../cpod/src/mysql');

function createMockCpanel({ user = 'demo', token = 'T0KEN', home, mainDomain = 'example.test', legacy = false, mysql = null, prefix = true }) {
  fs.mkdirSync(path.join(home, 'public_html'), { recursive: true });
  const state = {
    calls: [],
    domains: [{ domain: mainDomain, type: 'main_domain', documentroot: path.posix.join(toPosix(home), 'public_html'), homedir: toPosix(home) }],
    addons: [],
    databases: new Map(), // name -> Set(users)
    users: new Map(), // name -> password
    autossl: 0,
  };
  const dbPrefix = prefix ? `${user.slice(0, 8)}_` : null;

  function toPosix(p) {
    return p.replace(/\\/g, '/');
  }
  /** Map a server path (/home/...) back to the temp dir. */
  function local(p) {
    const s = toPosix(String(p));
    const h = toPosix(home);
    const abs = s.startsWith(h) ? s : path.posix.join(h, s.replace(/^\/+/, ''));
    return abs;
  }

  async function sql(statements) {
    if (!mysql) return null;
    const out = await mysqlClient.run(mysql, statements);
    const failed = out.results.find((r) => r.error);
    if (failed) throw new Error(failed.error);
    return out;
  }

  const ok = (data, extra) => ({ status: 1, errors: null, messages: null, warnings: null, metadata: {}, data, ...extra });
  const fail = (msg) => ({ status: 0, errors: [msg], messages: null, warnings: null, metadata: {}, data: null });

  const uapi = {
    'Variables/get_user_information': () => ok({
      user, home: toPosix(home), domain: mainDomain, plan: 'test_plan', ip: '127.0.0.1', owner: 'root',
      contact_email: 'owner@example.test', maximum_addon_domains: 'unlimited', maximum_subdomains: 50, maximum_databases: 10,
    }),
    'DomainInfo/domains_data': (q) => {
      if (q.get('format') !== 'list') throw new Error('test expects format=list');
      return ok(state.domains);
    },
    'ResourceUsage/get_usages': () => ok([
      { id: 'disk_usage', description: 'Disk Usage', usage: 734003200, maximum: 5368709120, formatter: 'format_bytes', error: null, url: 'quota' },
      { id: 'bandwidth', description: 'Bandwidth', usage: 1234567890, maximum: null, formatter: 'format_bytes', error: null, url: 'stats' },
      { id: 'subdomains', description: 'Subdomains', usage: state.domains.filter((d) => d.type === 'sub_domain').length, maximum: 50, formatter: null, error: null },
      { id: 'mysql_databases', description: 'MySQL® Databases', usage: state.databases.size, maximum: 10, formatter: null, error: null },
    ]),
    'SSL/installed_hosts': () => ok([{
      servername: mainDomain,
      domains: [mainDomain, `www.${mainDomain}`],
      certificate: {
        domains: [mainDomain, `www.${mainDomain}`],
        not_after: Math.floor(Date.now() / 1000) + 40 * 86400,
        is_self_signed: 0,
        is_autossl: 1,
        issuer: { organizationName: "Let's Encrypt", commonName: 'R11' },
      },
    }]),
    'SSL/start_autossl_check': () => { state.autossl++; return ok(null); },
    'SubDomain/addsubdomain': (q) => {
      const label = q.get('domain');
      const root = q.get('rootdomain');
      const fqdn = `${label}.${root}`;
      if (!state.domains.some((d) => d.domain === root)) return fail(`The domain “${root}” does not exist.`);
      if (state.domains.some((d) => d.domain === fqdn)) return fail(`The subdomain “${fqdn}” already exists.`);
      const dir = q.get('dir') || `public_html/${label}`;
      const docroot = local(dir);
      fs.mkdirSync(docroot, { recursive: true });
      state.domains.push({ domain: fqdn, type: 'sub_domain', documentroot: docroot, homedir: toPosix(home) });
      return ok(null);
    },
    'SubDomain/delsubdomain': (q) => {
      if (legacy) return fail('Could not find function “delsubdomain” in module “SubDomain”');
      return removeDomain(q.get('domain'), 'sub_domain') ? ok(null) : fail('No such subdomain');
    },
    'AddonDomain/addaddondomain': (q) => (legacy ? fail('Failed to load module “AddonDomain”: Can\'t locate Cpanel/API/AddonDomain.pm') : addAddon(q) && ok({ domain: q.get('newdomain') })),
    'AddonDomain/listaddondomains': () => (legacy ? fail('Failed to load module “AddonDomain”') : ok(state.addons)),
    'AddonDomain/deladdondomain': (q) => (legacy ? fail('Failed to load module “AddonDomain”') : delAddon(q) ? ok(null) : fail('No such addon')),
    'Mysql/get_restrictions': () => ok({ prefix: dbPrefix, max_database_name_length: 64, max_username_length: 47 }),
    'Mysql/get_server_information': () => ok({ host: 'localhost', is_remote: 0, version: '10.6.0-MariaDB' }),
    'Mysql/list_databases': () => ok([...state.databases].map(([name, users]) => ({ database: name, disk_usage: 16384, users: [...users] }))),
    'Mysql/list_users': () => ok([...state.users.keys()].map((u) => ({
      user: u,
      shortuser: dbPrefix ? u.slice(dbPrefix.length) : u,
      databases: [...state.databases].filter(([, users]) => users.has(u)).map(([n]) => n),
    }))),
    'Mysql/create_database': async (q) => {
      const name = q.get('name');
      if (dbPrefix && !name.startsWith(dbPrefix)) return fail(`The name must start with “${dbPrefix}”.`);
      if (state.databases.has(name)) return fail(`The database “${name}” already exists.`);
      await sql([`CREATE DATABASE \`${name}\``]);
      state.databases.set(name, new Set());
      return ok(null);
    },
    'Mysql/delete_database': async (q) => {
      const name = q.get('name');
      if (!state.databases.has(name)) return fail(`The database “${name}” does not exist.`);
      await sql([`DROP DATABASE \`${name}\``]);
      state.databases.delete(name);
      return ok(null);
    },
    'Mysql/create_user': async (q) => {
      const name = q.get('name');
      const password = q.get('password');
      if (dbPrefix && !name.startsWith(dbPrefix)) return fail(`The name must start with “${dbPrefix}”.`);
      if (state.users.has(name)) return fail(`The user “${name}” already exists.`);
      if (!password || password.length < 12) return fail('The password is too weak.');
      await sql([`CREATE USER '${name}'@'%' IDENTIFIED BY '${password.replace(/'/g, "''")}'`]);
      state.users.set(name, password);
      return ok(null);
    },
    'Mysql/delete_user': async (q) => {
      const name = q.get('name');
      if (!state.users.has(name)) return fail('No such user');
      await sql([`DROP USER '${name}'@'%'`]);
      state.users.delete(name);
      for (const users of state.databases.values()) users.delete(name);
      return ok(null);
    },
    'Mysql/set_password': async (q) => {
      const name = q.get('user');
      if (!state.users.has(name)) return fail('No such user');
      await sql([`ALTER USER '${name}'@'%' IDENTIFIED BY '${q.get('password').replace(/'/g, "''")}'`]);
      state.users.set(name, q.get('password'));
      return ok({ failures: [] });
    },
    'Mysql/set_privileges_on_database': async (q) => {
      const u = q.get('user');
      const d = q.get('database');
      if (!state.users.has(u) || !state.databases.has(d)) return fail('Unknown user or database');
      await sql([`GRANT ${q.get('privileges')} ON \`${d}\`.* TO '${u}'@'%'`]);
      state.databases.get(d).add(u);
      return ok(null);
    },
    'Fileman/get_file_content': (q) => {
      const file = path.join(local(q.get('dir')), q.get('file'));
      if (!fs.existsSync(file)) return fail(`The file “${q.get('file')}” does not exist.`);
      return ok({ content: fs.readFileSync(file, 'utf8'), dir: q.get('dir'), filename: q.get('file') });
    },
    'Fileman/save_file_content': (q) => {
      const dir = local(q.get('dir'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, q.get('file')), q.get('content') || '');
      return ok({ path: path.join(dir, q.get('file')) });
    },
    'PassengerApps/list_applications': () => ok({}),
  };

  function removeDomain(fqdn, type) {
    const i = state.domains.findIndex((d) => d.domain === fqdn && d.type === type);
    if (i === -1) return false;
    state.domains.splice(i, 1);
    return true;
  }

  function addAddon(q) {
    const d = q.get('newdomain');
    const label = q.get('subdomain');
    const docroot = local(q.get('dir') || label);
    fs.mkdirSync(docroot, { recursive: true });
    state.domains.push({ domain: d, type: 'addon_domain', documentroot: docroot, homedir: toPosix(home) });
    state.addons.push({ domain: d, domainkey: `${label}_${mainDomain}`, subdomain: label, rootdomain: mainDomain, dir: docroot });
    return true;
  }

  function delAddon(q) {
    const d = q.get('domain');
    const entry = state.addons.find((a) => a.domain === d);
    if (!entry || entry.domainkey !== q.get('subdomain')) return false;
    state.addons = state.addons.filter((a) => a !== entry);
    return removeDomain(d, 'addon_domain');
  }

  const api2 = {
    'SubDomain/delsubdomain': (q) => (removeDomain(q.get('domain'), 'sub_domain') ? [{ result: 1 }] : [{ result: 0, reason: 'No such subdomain' }]),
    'AddonDomain/addaddondomain': (q) => (addAddon(q) ? [{ result: 1, reason: 'added' }] : [{ result: 0, reason: 'failed' }]),
    'AddonDomain/listaddondomains': () => state.addons,
    'AddonDomain/deladdondomain': (q) => (delAddon(q) ? [{ result: 1 }] : [{ result: 0, reason: 'No such addon' }]),
  };

  function parseMultipart(buf, boundary) {
    const files = [];
    const fields = {};
    const sep = Buffer.from(`--${boundary}`);
    let pos = buf.indexOf(sep);
    while (pos !== -1) {
      const next = buf.indexOf(sep, pos + sep.length);
      if (next === -1) break;
      const part = buf.subarray(pos + sep.length + 2, next - 2);
      const headEnd = part.indexOf('\r\n\r\n');
      const head = part.subarray(0, headEnd).toString();
      const body = part.subarray(headEnd + 4);
      const name = /name="([^"]+)"/.exec(head)[1];
      const filename = /filename="([^"]+)"/.exec(head);
      if (filename) files.push({ field: name, name: filename[1], body });
      else fields[name] = body.toString();
      pos = next;
    }
    return { files, fields };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `cpanel ${user}:${token}`) {
      res.writeHead(401, { 'content-type': 'text/html' });
      return res.end('<html>Access denied</html>');
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    try {
      if (url.pathname.startsWith('/execute/')) {
        const key = url.pathname.slice('/execute/'.length);
        state.calls.push(key);
        let q = url.searchParams;
        if (key === 'Fileman/upload_files') {
          const boundary = /boundary=(.+)$/.exec(req.headers['content-type'])[1];
          const { files, fields } = parseMultipart(body, boundary);
          const dir = local(fields.dir || q.get('dir'));
          fs.mkdirSync(dir, { recursive: true });
          for (const f of files) fs.writeFileSync(path.join(dir, f.name), f.body);
          return send(200, ok({ uploads: files.map((f) => ({ file: f.name, status: 1, size: f.body.length })), succeeded: files.length, failed: 0 }));
        }
        if (req.method === 'POST' && /x-www-form-urlencoded/.test(req.headers['content-type'] || '')) {
          q = new URLSearchParams(body.toString());
        }
        const fn = uapi[key];
        if (!fn) {
          const [mod, func] = key.split('/');
          return send(200, fail(`Could not find function “${func}” in module “${mod}”`));
        }
        return send(200, await fn(q));
      }
      if (url.pathname === '/json-api/cpanel') {
        const q = url.searchParams;
        const key = `${q.get('cpanel_jsonapi_module')}/${q.get('cpanel_jsonapi_func')}`;
        state.calls.push(`api2:${key}`);
        const fn = api2[key];
        if (!fn) return send(200, { cpanelresult: { error: `No such function ${key}`, event: { result: 0 }, data: [] } });
        const data = fn(q);
        return send(200, { cpanelresult: { apiversion: 2, module: q.get('cpanel_jsonapi_module'), func: q.get('cpanel_jsonapi_func'), data, event: { result: 1 } } });
      }
      send(404, { error: 'not found' });
    } catch (err) {
      send(200, fail(err.message));
    }
  });

  return {
    state,
    server,
    listen: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { createMockCpanel };
