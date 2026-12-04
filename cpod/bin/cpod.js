#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const bundle = require('../src/bundle');
const client = require('../src/client');
const manifestLib = require('../src/manifest');

const RC = path.join(os.homedir(), '.cpodrc');

const HELP = `cpod — Docker-like pods for shared cPanel hosting

  cpod login <url> <token>        verify and save the server (~/.cpodrc)
  cpod init [dir]                 write a pod.json from package.json
  cpod pack [dir] [-o file]       build a .cpod bundle
  cpod deploy [dir|file.cpod]     upload and start a release
  cpod ls                         list pods
  cpod logs <pod> [-n 200]        recent log lines
  cpod start|stop|sleep|restart|rollback <pod>
  cpod env <pod> [K=V ...] [--unset K]
  cpod rm <pod>                   delete a pod and all its data
  cpod server                     run the supervisor here

Options: --server <url>  --token <token>  (or CPOD_SERVER / CPOD_TOKEN)`;

function parseArgs(argv) {
  const positional = [];
  const opts = { unset: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--server') opts.server = argv[++i];
    else if (a === '--token') opts.token = argv[++i];
    else if (a === '-o' || a === '--out') opts.out = argv[++i];
    else if (a === '-n') opts.n = Number(argv[++i]);
    else if (a === '--unset') opts.unset.push(argv[++i]);
    else if (a === '-h' || a === '--help') opts.help = true;
    else positional.push(a);
  }
  return { positional, opts };
}

function readRc() {
  try {
    return JSON.parse(fs.readFileSync(RC, 'utf8'));
  } catch (_) {
    return {};
  }
}

function connection(opts) {
  const rc = readRc();
  const server = opts.server || process.env.CPOD_SERVER || rc.server;
  const token = opts.token || process.env.CPOD_TOKEN || rc.token;
  if (!server || !token) throw new Error('Not logged in — run "cpod login <url> <token>" or pass --server/--token');
  return { server, token };
}

function table(rows, columns) {
  const widths = columns.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? '').length)));
  const line = (cells) => cells.map((v, i) => String(v ?? '').padEnd(widths[i])).join('  ').trimEnd();
  console.log(line(columns.map((c) => c.toUpperCase())));
  for (const r of rows) console.log(line(columns.map((c) => r[c])));
}

function routeText(routes) {
  if (!routes) return '';
  return [...routes.hosts, ...routes.paths, ...(routes.default ? ['(default)'] : [])].join(' ');
}

function ago(seconds) {
  if (!seconds) return '-';
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

async function main() {
  const { positional, opts } = parseArgs(process.argv.slice(2));
  const [cmd, ...rest] = positional;
  if (!cmd || opts.help || cmd === 'help') {
    console.log(HELP);
    return;
  }

  switch (cmd) {
    case 'login': {
      const [server, token] = rest;
      if (!server || !token) throw new Error('Usage: cpod login <url> <token>');
      const status = await client.request(server, token, 'GET', '/api/status');
      fs.writeFileSync(RC, JSON.stringify({ server, token }, null, 2), { mode: 0o600 });
      console.log(`Logged in to ${client.adminBase(server)} — cpod ${status.version}, Node ${status.node}, ${status.pods.length} pod(s)`);
      return;
    }

    case 'init': {
      const dir = path.resolve(rest[0] || '.');
      const file = path.join(dir, 'pod.json');
      if (fs.existsSync(file)) throw new Error(`${file} already exists`);
      const manifest = manifestLib.initial(dir);
      fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
      console.log(`Wrote ${file} (pod "${manifest.name}", entry ${manifest.entry}, route /${manifest.name})`);
      return;
    }

    case 'pack': {
      const dir = path.resolve(rest[0] || '.');
      const { buffer, manifest, files } = bundle.pack(dir);
      const out = path.resolve(opts.out || `${manifest.name}.cpod`);
      fs.writeFileSync(out, buffer);
      console.log(`Packed ${files} file(s) into ${out} (${(buffer.length / 1024).toFixed(1)} KB)`);
      return;
    }

    case 'deploy': {
      const { server, token } = connection(opts);
      const target = path.resolve(rest[0] || '.');
      let buffer;
      if (fs.statSync(target).isFile()) {
        buffer = fs.readFileSync(target);
      } else {
        const packed = bundle.pack(target);
        buffer = packed.buffer;
        console.log(`Packed ${packed.files} file(s), ${(buffer.length / 1024).toFixed(1)} KB`);
      }
      const result = await client.deploy(server, token, buffer, (line) => console.log(line));
      if (!result.ok) {
        const err = new Error(result.error || 'Deploy failed');
        err.logTail = result.logTail;
        throw err;
      }
      const urls = result.pod && result.pod.routes
        ? manifestLib.urlsFor({ routes: result.pod.routes }, client.publicOrigin(server))
        : [];
      console.log(`\nDeployed ${result.pod.name}@${result.release}`);
      for (const u of urls) console.log(`  ${u}`);
      return;
    }

    case 'ls': {
      const { server, token } = connection(opts);
      const { pods } = await client.request(server, token, 'GET', '/api/pods');
      if (!pods.length) return console.log('No pods yet. Deploy one with "cpod deploy".');
      table(pods.map((p) => ({
        name: p.name,
        state: p.state,
        routes: routeText(p.routes),
        memory: `${p.rssMb ?? '-'}/${p.memory}MB`,
        uptime: ago(p.uptime),
        release: p.release,
        crashes: p.crashes || '',
      })), ['name', 'state', 'routes', 'memory', 'uptime', 'release', 'crashes']);
      return;
    }

    case 'logs': {
      const { server, token } = connection(opts);
      if (!rest[0]) throw new Error('Usage: cpod logs <pod> [-n 200]');
      const n = opts.n || 200;
      const { lines } = await client.request(server, token, 'GET', `/api/pods/${encodeURIComponent(rest[0])}/logs?n=${n}`);
      console.log(lines.join('\n'));
      return;
    }

    case 'start': case 'stop': case 'sleep': case 'restart': case 'rollback': {
      const { server, token } = connection(opts);
      if (!rest[0]) throw new Error(`Usage: cpod ${cmd} <pod>`);
      const res = await client.request(server, token, 'POST', `/api/pods/${encodeURIComponent(rest[0])}/${cmd}`);
      console.log(`${res.pod.name}: ${res.pod.state}${res.release ? ` (release ${res.release})` : ''}`);
      return;
    }

    case 'env': {
      const { server, token } = connection(opts);
      const [pod, ...pairs] = rest;
      if (!pod) throw new Error('Usage: cpod env <pod> [K=V ...] [--unset K]');
      const base = `/api/pods/${encodeURIComponent(pod)}/env`;
      if (!pairs.length && !opts.unset.length) {
        const { keys } = await client.request(server, token, 'GET', base);
        console.log(keys.length ? keys.join('\n') : '(no secrets set)');
        return;
      }
      const set = {};
      for (const pair of pairs) {
        const eq = pair.indexOf('=');
        if (eq < 1) throw new Error(`Expected KEY=value, got "${pair}"`);
        set[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      const res = await client.request(server, token, 'PATCH', base, { set, unset: opts.unset });
      console.log(`Secrets for ${pod}: ${res.keys.join(', ') || '(none)'}${res.restarted ? ' — restarted' : ''}`);
      return;
    }

    case 'rm': {
      const { server, token } = connection(opts);
      if (!rest[0]) throw new Error('Usage: cpod rm <pod>');
      await client.request(server, token, 'DELETE', `/api/pods/${encodeURIComponent(rest[0])}`);
      console.log(`Removed ${rest[0]}`);
      return;
    }

    case 'server':
      require('../src/supervisor').main();
      return;

    default:
      throw new Error(`Unknown command "${cmd}"\n\n${HELP}`);
  }
}

main().catch((err) => {
  console.error(`cpod: ${err.message}`);
  if (err.logTail) console.error(err.logTail);
  process.exit(1);
});
