'use strict';

/**
 * Stand-ins for cPanel's `uapi` and `cpapi2` commands, for tests: they parse
 * the command line the way cPanel documents it (`--output=json Module func
 * key=URI-encoded-value …`), forward the call to the mock cPanel HTTP API
 * (FAKE_CPANEL_URL, FAKE_CPANEL_AUTH = "user:token") and print what the real
 * commands print: UAPI wrapped in {result: …}, API 2 as {cpanelresult: …}.
 */

const http = require('http');

function run(kind) {
  const args = process.argv.slice(2);
  if (args[0] !== '--output=json') {
    process.stderr.write('expected --output=json first\n');
    process.exit(2);
  }
  const [, module, fn, ...pairs] = args;
  const params = new URLSearchParams();
  for (const pair of pairs) {
    const eq = pair.indexOf('=');
    params.append(pair.slice(0, eq), decodeURIComponent(pair.slice(eq + 1)));
  }
  const [user] = String(process.env.FAKE_CPANEL_AUTH || '').split(':');
  let path;
  if (kind === 'uapi') {
    path = `/execute/${module}/${fn}?${params}`;
  } else {
    params.set('cpanel_jsonapi_user', user);
    params.set('cpanel_jsonapi_apiversion', '2');
    params.set('cpanel_jsonapi_module', module);
    params.set('cpanel_jsonapi_func', fn);
    path = `/json-api/cpanel?${params}`;
  }
  const url = new URL(path, process.env.FAKE_CPANEL_URL);
  http.get(url, { headers: { authorization: `cpanel ${process.env.FAKE_CPANEL_AUTH}` } }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => {
      const json = JSON.parse(body);
      const out = kind === 'uapi' ? { apiversion: 3, module, func: fn, result: json } : json;
      process.stdout.write(JSON.stringify(out) + '\n');
    });
  }).on('error', (err) => {
    process.stderr.write(String(err.message) + '\n');
    process.exit(1);
  });
}

module.exports = { run };
if (require.main === module) run(process.env.FAKE_CPANEL_KIND || 'uapi');
