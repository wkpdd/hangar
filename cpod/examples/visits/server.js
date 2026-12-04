'use strict';

// A pod with a dependency (installed once into a shared layer), persistent
// data in DATA_DIR, a secret, and a sandbox self-check.
const fs = require('fs');
const http = require('http');
const path = require('path');
const ms = require('ms');

const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const file = path.join(dataDir, 'visits.json');
const startedAt = Date.now();

function readCount() {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).count || 0;
  } catch (_) {
    return 0;
  }
}

/** Two levels above DATA_DIR is the pods folder — other tenants. It must be off limits. */
function sandboxCheck() {
  try {
    fs.readdirSync(path.join(dataDir, '..', '..'));
    return 'NOT SANDBOXED (could list the pods folder)';
  } catch (err) {
    return err.code;
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/crash') {
    res.end('crashing\n');
    setTimeout(() => process.exit(1), 20);
    return;
  }
  if (req.url === '/favicon.ico') {
    res.statusCode = 404;
    return res.end();
  }
  const count = readCount() + 1;
  fs.writeFileSync(file, JSON.stringify({ count }));
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({
    count,
    greeting: process.env.GREETING || null,
    uptime: ms(Date.now() - startedAt + 1000),
    sandbox: sandboxCheck(),
    url: req.url,
    pid: process.pid,
  }));
});

const port = process.env.PORT || 3000;
if (/^\d+$/.test(String(port))) server.listen(Number(port), process.env.HOST || '127.0.0.1');
else server.listen(port);
server.on('listening', () => console.log(`visits listening on ${port}`));
