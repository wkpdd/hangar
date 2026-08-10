'use strict';

/**
 * Finding teammates on the same network, and handing them a bundle directly.
 *
 * This is transport only. It moves bundles that are *already* sealed for a
 * named recipient and signed by their sender, so nothing here has to be
 * trusted: an attacker who joins the multicast group, spoofs an announcement,
 * or intercepts the delivery still holds ciphertext they cannot read and cannot
 * convincingly replace.
 *
 * Two rules keep it that way:
 *
 *   Discovery never grants trust. A machine appearing on the network is a
 *   candidate, nothing more — it still has to be added and its fingerprint
 *   verified out of band, exactly as if it had been pasted in by hand.
 *
 *   Delivery never widens who may send. Incoming bundles go through the same
 *   openBundle() as a pasted one, which refuses anything not signed by an
 *   already-verified peer.
 *
 * Off until switched on, because it opens a listening socket on the local
 * network and that should be a decision, not a default.
 */

const dgram = require('dgram');
const http = require('http');

const team = require('./team');

const GROUP = '239.255.90.7';
const DISCOVERY_PORT = 47701;
const DELIVERY_PORT = 47702;
const ANNOUNCE_EVERY = 4000;
const PEER_TTL = 15000;
const MAX_BODY = 1024 * 1024;

let socket = null;
let server = null;
let timer = null;
let enabled = false;
let lastError = null;

/** fingerprint → { name, address, port, lastSeen } */
const seen = new Map();

/* ------------------------------------------------------------ discovery */

function announcement() {
  const me = team.me();
  return Buffer.from(JSON.stringify({
    kind: 'hangar.team.announce',
    v: 1,
    fingerprint: me.fingerprint,
    name: me.name || '',
    port: DELIVERY_PORT,
  }), 'utf8');
}

function onAnnouncement(buf, rinfo) {
  let msg;
  try {
    msg = JSON.parse(buf.toString('utf8'));
  } catch (_) {
    return;
  }
  if (!msg || msg.kind !== 'hangar.team.announce' || msg.v !== 1) return;
  if (typeof msg.fingerprint !== 'string' || !/^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/.test(msg.fingerprint)) return;
  if (msg.fingerprint === team.me().fingerprint) return; // our own echo

  seen.set(msg.fingerprint, {
    fingerprint: msg.fingerprint,
    // The announced name is a label chosen by a stranger. It is displayed
    // alongside the fingerprint and never instead of it.
    name: String(msg.name || '').slice(0, 60),
    address: rinfo.address,
    port: Number(msg.port) || DELIVERY_PORT,
    lastSeen: Date.now(),
  });
}

/* ------------------------------------------------------------ delivery */

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function startDelivery() {
  server = http.createServer(async (req, res) => {
    const reply = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/hangar/team/deliver') return reply(404, { error: 'Not found' });

    try {
      const bundle = JSON.parse(await readBody(req));
      const result = team.openBundle(bundle);
      reply(200, { ok: true, imported: result.imported.length, from: result.from });
    } catch (err) {
      // The sender is told plainly why, because the usual reason is "you have
      // not been verified yet" and that is theirs to fix.
      reply(400, { error: err.message });
    }
  });
  server.on('error', (err) => { lastError = err.message; });
  server.listen(DELIVERY_PORT, '0.0.0.0');
}

/* ------------------------------------------------------------ control */

function start() {
  if (enabled) return status();
  lastError = null;

  try {
    socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('error', (err) => { lastError = err.message; stop(); });
    socket.on('message', onAnnouncement);
    socket.bind(DISCOVERY_PORT, () => {
      try {
        socket.addMembership(GROUP);
        socket.setMulticastTTL(1); // this subnet only; never routed onward
      } catch (err) {
        lastError = `Could not join the discovery group: ${err.message}`;
      }
      const beat = () => {
        try { socket.send(announcement(), DISCOVERY_PORT, GROUP); } catch (_) {}
      };
      beat();
      timer = setInterval(beat, ANNOUNCE_EVERY);
      if (timer.unref) timer.unref();
    });

    startDelivery();
    enabled = true;
  } catch (err) {
    lastError = err.message;
    stop();
  }
  return status();
}

function stop() {
  enabled = false;
  clearInterval(timer);
  timer = null;
  seen.clear();
  if (socket) {
    try { socket.close(); } catch (_) {}
    socket = null;
  }
  if (server) {
    try { server.close(); } catch (_) {}
    server = null;
  }
  return status();
}

/** Discovered machines, cross-referenced with who is already a known peer. */
function status() {
  const now = Date.now();
  for (const [fp, peer] of seen) {
    if (now - peer.lastSeen > PEER_TTL) seen.delete(fp);
  }
  const known = new Map(team.listPeers().map((p) => [p.fingerprint, p]));
  return {
    enabled,
    error: lastError,
    port: DELIVERY_PORT,
    found: [...seen.values()].map((p) => {
      const peer = known.get(p.fingerprint);
      return {
        ...p,
        peerId: peer ? peer.id : null,
        peerName: peer ? peer.name : null,
        verified: !!(peer && peer.verified),
      };
    }),
  };
}

/**
 * Hands a bundle to a discovered machine. The fingerprint decides where it
 * goes — never an address supplied by the caller, so a stale or forged
 * announcement cannot redirect a delivery somewhere new.
 */
function send(fingerprint, bundle) {
  const target = seen.get(fingerprint);
  if (!target) throw new Error('That machine is not on the network right now');

  const payload = Buffer.from(JSON.stringify(bundle), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.address,
      port: target.port,
      path: '/hangar/team/deliver',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
      timeout: 10000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let parsed = {};
        try { parsed = JSON.parse(body); } catch (_) {}
        if (res.statusCode === 200) resolve(parsed);
        else reject(new Error(parsed.error || `Delivery failed (${res.statusCode})`));
      });
    });
    req.on('timeout', () => req.destroy(new Error('That machine did not answer')));
    req.on('error', (err) => reject(new Error(err.message)));
    req.end(payload);
  });
}

module.exports = { start, stop, status, send, DELIVERY_PORT, DISCOVERY_PORT };
