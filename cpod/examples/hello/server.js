'use strict';

// The smallest possible pod: plain http, listening wherever cpod says.
const http = require('http');

const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({
    hello: 'world',
    url: req.url,
    basePath: process.env.BASE_PATH || '',
    prefix: req.headers['x-forwarded-prefix'] || null,
    pid: process.pid,
  }));
});

// PORT is a number in "port" mode and a socket/pipe path in "socket" mode;
// listen() takes either.
const port = process.env.PORT || 3000;
if (/^\d+$/.test(String(port))) server.listen(Number(port), process.env.HOST || '127.0.0.1');
else server.listen(port);

server.on('listening', () => console.log(`hello listening on ${port}`));
