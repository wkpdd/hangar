'use strict';

const fs = require('fs');
const { execFile } = require('child_process');

const { httpError } = require('./util');

/**
 * cPanel's own command-line API, called as the account's user.
 *
 * cpod runs as the cPanel user, and cPanel ships `uapi` (and `cpapi2` for
 * the older API 2) for users to manage their own account from a shell. So on
 * hosts where API tokens are switched off, Hangar can still create domains
 * and databases: it asks cpod, cpod runs `uapi`, as you. No password or token
 * leaves the server; the request is authorised by cpod's admin token.
 *
 * Only the functions Hangar uses are allowed through.
 */

const ALLOWED = {
  uapi: new Set([
    'Variables/get_user_information',
    'DomainInfo/list_domains',
    'DomainInfo/domains_data',
    'ResourceUsage/get_usages',
    'SSL/installed_hosts',
    'SSL/start_autossl_check',
    'SubDomain/addsubdomain',
    'SubDomain/delsubdomain',
    'AddonDomain/addaddondomain',
    'AddonDomain/deladdondomain',
    'AddonDomain/listaddondomains',
    'Mysql/get_restrictions',
    'Mysql/get_server_information',
    'Mysql/list_databases',
    'Mysql/list_users',
    'Mysql/create_database',
    'Mysql/delete_database',
    'Mysql/create_user',
    'Mysql/delete_user',
    'Mysql/set_password',
    'Mysql/set_privileges_on_database',
    'Fileman/get_file_content',
    'Fileman/save_file_content',
    'PassengerApps/list_applications',
    'PassengerApps/register_application',
  ]),
  api2: new Set([
    'SubDomain/delsubdomain',
    'AddonDomain/addaddondomain',
    'AddonDomain/deladdondomain',
    'AddonDomain/listaddondomains',
  ]),
};

const CANDIDATES = {
  uapi: ['/usr/bin/uapi', '/usr/local/cpanel/bin/uapi'],
  api2: ['/usr/bin/cpapi2', '/usr/local/cpanel/bin/cpapi2'],
};

function binary(kind, env = process.env) {
  const explicit = kind === 'uapi' ? env.CPOD_UAPI_BIN : env.CPOD_CPAPI2_BIN;
  if (explicit) return explicit;
  for (const p of CANDIDATES[kind]) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch (_) {}
  }
  return null;
}

function available(env) {
  return { uapi: binary('uapi', env), api2: binary('api2', env) };
}

/**
 * The command line wants key=value pairs with URI-encoded values
 * (cPanel: "you must URI-encode values" on the command line).
 */
function argv(module, fn, params) {
  const out = ['--output=json', module, fn];
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    if (!/^[A-Za-z0-9_-]+$/.test(k)) throw httpError(400, `Bad parameter name "${k}"`);
    for (const item of Array.isArray(v) ? v : [v]) {
      out.push(`${k}=${encodeURIComponent(typeof item === 'boolean' ? (item ? '1' : '0') : String(item))}`);
    }
  }
  return out;
}

/** Run one call; resolves to cPanel's own JSON (UAPI: {result:{…}}, API 2: {cpanelresult:{…}}). */
function call({ kind, module, fn, params }, env = process.env) {
  const k = kind === 'api2' ? 'api2' : 'uapi';
  const key = `${module}/${fn}`;
  if (!ALLOWED[k].has(key)) return Promise.reject(httpError(403, `${k === 'api2' ? 'API 2' : 'UAPI'} ${key} is not allowed through cpod`));
  const bin = binary(k, env);
  if (!bin) {
    return Promise.reject(httpError(501, `cPanel's ${k === 'api2' ? 'cpapi2' : 'uapi'} command is not available to this account on the server`));
  }
  const args = argv(module, fn, params);
  // A .js stand-in (tests) runs under this Node.
  const [file, fileArgs] = /\.[cm]?js$/.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  return new Promise((resolve, reject) => {
    execFile(file, fileArgs, { timeout: 120000, maxBuffer: 32 * 1024 * 1024, env, windowsHide: true }, (err, stdout, stderr) => {
      const text = String(stdout || '').trim();
      const start = text.indexOf('{');
      if (start !== -1) {
        try {
          return resolve(JSON.parse(text.slice(start)));
        } catch (_) { /* fall through */ }
      }
      const why = String(stderr || '').trim() || (err && err.message) || 'no output';
      reject(httpError(502, `${k} ${key} failed: ${why.slice(0, 300)}`));
    });
  });
}

module.exports = { call, available, argv, ALLOWED };
