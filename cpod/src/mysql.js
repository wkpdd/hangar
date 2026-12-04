'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');

const { httpError } = require('./util');

/**
 * A small MySQL / MariaDB client: connect, authenticate, run one text query,
 * read the result, quit. Built-ins only, like the rest of cpod.
 *
 * It exists so Hangar can show database stats and browse tables through cpod,
 * which runs next to the database on the cPanel server. That avoids opening
 * Remote MySQL / port 3306 to the internet just to look at a table.
 *
 * Supported: protocol 4.1, mysql_native_password, caching_sha2_password (fast
 * path, cleartext over a unix socket, RSA over TCP), mysql_clear_password over
 * a unix socket, auth switch requests, text result sets, OK/ERR packets, and
 * multi-result responses (stored procedures). Not supported: TLS, prepared
 * statements, LOAD DATA LOCAL, compression, multi-statements (on purpose).
 */

const CLIENT = {
  LONG_PASSWORD: 0x1,
  LONG_FLAG: 0x4,
  CONNECT_WITH_DB: 0x8,
  PROTOCOL_41: 0x200,
  TRANSACTIONS: 0x2000,
  SECURE_CONNECTION: 0x8000,
  MULTI_RESULTS: 0x20000,
  PLUGIN_AUTH: 0x80000,
  PLUGIN_AUTH_LENENC_CLIENT_DATA: 0x200000,
};

const SERVER_MORE_RESULTS_EXISTS = 0x08;
const MAX_PACKET = 0xffffff;
const CHARSET_UTF8MB4 = 45; // utf8mb4_general_ci — known to MySQL 5.5+ and every MariaDB

/** Places cPanel / Linux distributions put the MySQL socket. */
const SOCKET_CANDIDATES = [
  '/var/lib/mysql/mysql.sock',
  '/var/run/mysqld/mysqld.sock',
  '/run/mysqld/mysqld.sock',
  '/tmp/mysql.sock',
];

const TYPES = {
  DECIMAL: 0, TINY: 1, SHORT: 2, LONG: 3, FLOAT: 4, DOUBLE: 5, NULL: 6, TIMESTAMP: 7,
  LONGLONG: 8, INT24: 9, DATE: 10, TIME: 11, DATETIME: 12, YEAR: 13, VARCHAR: 15, BIT: 16,
  JSON: 245, NEWDECIMAL: 246, ENUM: 247, SET: 248, TINY_BLOB: 249, MEDIUM_BLOB: 250,
  LONG_BLOB: 251, BLOB: 252, VAR_STRING: 253, STRING: 254, GEOMETRY: 255,
};
const TYPE_NAMES = Object.fromEntries(Object.entries(TYPES).map(([k, v]) => [v, k.toLowerCase()]));
const NUMERIC = new Set([TYPES.TINY, TYPES.SHORT, TYPES.LONG, TYPES.INT24, TYPES.YEAR, TYPES.FLOAT, TYPES.DOUBLE]);
const BINARY_CHARSET = 63;

/* ------------------------------------------------------------ hashing */

const sha1 = (...parts) => { const h = crypto.createHash('sha1'); parts.forEach((p) => h.update(p)); return h.digest(); };
const sha256 = (...parts) => { const h = crypto.createHash('sha256'); parts.forEach((p) => h.update(p)); return h.digest(); };

function xor(a, b) {
  const out = Buffer.alloc(a.length);
  for (let i = 0; i < a.length; i++) out[i] = a[i] ^ b[i % b.length];
  return out;
}

/** SHA1(pw) XOR SHA1(scramble + SHA1(SHA1(pw))) */
function nativePassword(password, scramble) {
  if (!password) return Buffer.alloc(0);
  const pw = Buffer.from(password, 'utf8');
  const stage1 = sha1(pw);
  return xor(stage1, sha1(scramble, sha1(stage1)));
}

/** SHA256(pw) XOR SHA256(SHA256(SHA256(pw)) + scramble) */
function cachingSha2Password(password, scramble) {
  if (!password) return Buffer.alloc(0);
  const pw = Buffer.from(password, 'utf8');
  const stage1 = sha256(pw);
  return xor(stage1, sha256(sha256(stage1), scramble));
}

/* ------------------------------------------------------------ packet reading */

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  get left() { return this.buf.length - this.pos; }
  u8() { return this.buf[this.pos++]; }
  u16() { const v = this.buf.readUInt16LE(this.pos); this.pos += 2; return v; }
  u24() { const v = this.buf.readUIntLE(this.pos, 3); this.pos += 3; return v; }
  u32() { const v = this.buf.readUInt32LE(this.pos); this.pos += 4; return v; }
  bytes(n) { const v = this.buf.subarray(this.pos, this.pos + n); this.pos += n; return v; }
  rest() { return this.bytes(this.left); }
  nulBytes() {
    let end = this.buf.indexOf(0, this.pos);
    if (end === -1) end = this.buf.length;
    const v = this.buf.subarray(this.pos, end);
    this.pos = Math.min(end + 1, this.buf.length);
    return v;
  }
  nulString() { return this.nulBytes().toString('utf8'); }
  /** Length-encoded integer; null for the 0xFB NULL marker. */
  lenenc() {
    const first = this.u8();
    if (first < 0xfb) return first;
    if (first === 0xfb) return null;
    if (first === 0xfc) return this.u16();
    if (first === 0xfd) return this.u24();
    const lo = this.u32();
    const hi = this.u32();
    return hi * 0x100000000 + lo;
  }
  lenencBytes() {
    const n = this.lenenc();
    return n === null ? null : this.bytes(n);
  }
  lenencString() {
    const b = this.lenencBytes();
    return b === null ? null : b.toString('utf8');
  }
}

function lenencInt(n) {
  if (n < 0xfb) return Buffer.from([n]);
  if (n < 0x10000) { const b = Buffer.alloc(3); b[0] = 0xfc; b.writeUInt16LE(n, 1); return b; }
  if (n < 0x1000000) { const b = Buffer.alloc(4); b[0] = 0xfd; b.writeUIntLE(n, 1, 3); return b; }
  const b = Buffer.alloc(9); b[0] = 0xfe; b.writeUInt32LE(n % 0x100000000, 1); b.writeUInt32LE(Math.floor(n / 0x100000000), 5); return b;
}

function parseError(payload) {
  const r = new Reader(payload);
  r.u8(); // 0xff
  const code = r.u16();
  let state = '';
  if (r.left && payload[r.pos] === 0x23) { r.u8(); state = r.bytes(5).toString('ascii'); }
  const err = new Error(r.rest().toString('utf8') || `MySQL error ${code}`);
  err.code = code;
  err.sqlState = state;
  return err;
}

function parseOk(payload) {
  const r = new Reader(payload);
  r.u8(); // 0x00 or 0xfe
  const affectedRows = r.lenenc() || 0;
  const insertId = r.lenenc() || 0;
  const status = r.left >= 2 ? r.u16() : 0;
  const warnings = r.left >= 2 ? r.u16() : 0;
  return { affectedRows, insertId, status, warnings };
}

const isEof = (p) => p[0] === 0xfe && p.length < 9;

/* ------------------------------------------------------------ connection */

class Connection {
  constructor(socket, { overSocket, timeoutMs }) {
    this.socket = socket;
    this.overSocket = overSocket;
    this.chunks = [];
    this.buffered = 0;
    this.waiting = null;
    this.failure = null;
    this.seq = 0;
    socket.on('data', (d) => { this.chunks.push(d); this.buffered += d.length; this.pump(); });
    const fail = (err) => {
      if (!this.failure) this.failure = err;
      this.pump();
    };
    socket.on('error', (err) => fail(new Error(`MySQL connection failed: ${err.code || err.message}`)));
    socket.on('close', () => fail(new Error('MySQL closed the connection')));
    socket.setTimeout(timeoutMs, () => socket.destroy(Object.assign(new Error('MySQL did not answer in time'), { code: 'ETIMEDOUT' })));
  }

  /** One raw packet (header stripped) or null if not enough data is buffered. */
  take() {
    if (this.buffered < 4) return null;
    const buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
    this.chunks = [buf];
    const len = buf.readUIntLE(0, 3);
    if (buf.length < 4 + len) return null;
    this.seq = (buf[3] + 1) & 0xff;
    const payload = buf.subarray(4, 4 + len);
    const rest = buf.subarray(4 + len);
    this.chunks = rest.length ? [rest] : [];
    this.buffered = rest.length;
    return { payload, len };
  }

  pump() {
    if (!this.waiting) return;
    const { resolve, reject, parts } = this.waiting;
    for (;;) {
      const pkt = this.take();
      if (!pkt) break;
      parts.push(pkt.payload);
      if (pkt.len < MAX_PACKET) {
        this.waiting = null;
        return resolve(parts.length === 1 ? parts[0] : Buffer.concat(parts));
      }
    }
    if (this.failure) {
      this.waiting = null;
      reject(this.failure);
    }
  }

  read() {
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject, parts: [] };
      this.pump();
    });
  }

  write(payload) {
    if (this.failure) throw this.failure;
    let offset = 0;
    do {
      const len = Math.min(MAX_PACKET, payload.length - offset);
      const head = Buffer.alloc(4);
      head.writeUIntLE(len, 0, 3);
      head[3] = this.seq;
      this.seq = (this.seq + 1) & 0xff;
      this.socket.write(Buffer.concat([head, payload.subarray(offset, offset + len)]));
      offset += len;
      if (len === MAX_PACKET && offset === payload.length) {
        const empty = Buffer.alloc(4); empty[3] = this.seq; this.seq = (this.seq + 1) & 0xff; this.socket.write(empty);
      }
    } while (offset < payload.length);
  }

  async handshake({ user, password, database }) {
    const first = await this.read();
    if (first[0] === 0xff) throw parseError(first);
    const r = new Reader(first);
    const protocol = r.u8();
    if (protocol !== 10) throw new Error(`Unsupported MySQL protocol version ${protocol}`);
    this.serverVersion = r.nulString();
    this.connectionId = r.u32();
    const part1 = r.bytes(8);
    r.u8(); // filler
    let caps = r.u16();
    let part2 = Buffer.alloc(0);
    let plugin = 'mysql_native_password';
    if (r.left) {
      r.u8(); // charset
      r.u16(); // status
      caps |= r.u16() << 16;
      const authLen = r.u8();
      r.bytes(10); // reserved
      if (caps & CLIENT.SECURE_CONNECTION) {
        const n = Math.max(13, authLen - 8);
        part2 = r.bytes(Math.min(n, r.left));
        if (part2[part2.length - 1] === 0) part2 = part2.subarray(0, part2.length - 1);
      }
      if (caps & CLIENT.PLUGIN_AUTH) plugin = r.nulString() || plugin;
    }
    if (!(caps & CLIENT.PROTOCOL_41)) throw new Error('The MySQL server is too old (no protocol 4.1)');
    let scramble = Buffer.concat([part1, part2]).subarray(0, 20);

    const flags = CLIENT.LONG_PASSWORD | CLIENT.LONG_FLAG | CLIENT.PROTOCOL_41 | CLIENT.TRANSACTIONS
      | CLIENT.SECURE_CONNECTION | CLIENT.MULTI_RESULTS | CLIENT.PLUGIN_AUTH
      | (caps & CLIENT.PLUGIN_AUTH_LENENC_CLIENT_DATA)
      | (database ? CLIENT.CONNECT_WITH_DB : 0);

    if (!['mysql_native_password', 'caching_sha2_password'].includes(plugin)) plugin = 'mysql_native_password';
    let auth = this.authFor(plugin, password, scramble);

    const head = Buffer.alloc(32);
    head.writeUInt32LE(flags >>> 0, 0);
    head.writeUInt32LE(MAX_PACKET, 4);
    head[8] = CHARSET_UTF8MB4;
    const parts = [head, Buffer.from(String(user), 'utf8'), Buffer.from([0])];
    if (flags & CLIENT.PLUGIN_AUTH_LENENC_CLIENT_DATA) parts.push(lenencInt(auth.length), auth);
    else parts.push(Buffer.from([auth.length]), auth);
    if (database) parts.push(Buffer.from(String(database), 'utf8'), Buffer.from([0]));
    parts.push(Buffer.from(plugin, 'ascii'), Buffer.from([0]));
    this.write(Buffer.concat(parts));

    for (let round = 0; round < 6; round++) {
      const pkt = await this.read();
      if (pkt[0] === 0x00) return; // OK — authenticated
      if (pkt[0] === 0xff) throw parseError(pkt);
      if (pkt[0] === 0xfe) {
        // Auth switch request: another plugin, maybe a fresh scramble.
        const sr = new Reader(pkt);
        sr.u8();
        plugin = sr.nulString();
        let data = sr.rest();
        if (data.length && data[data.length - 1] === 0) data = data.subarray(0, data.length - 1);
        if (data.length) scramble = data;
        if (plugin === 'mysql_clear_password') {
          if (!this.overSocket) throw new Error('The server asked for a cleartext password over TCP; refusing (use the unix socket)');
          this.write(Buffer.from(String(password || '') + '\0', 'utf8'));
        } else if (plugin === 'mysql_native_password' || plugin === 'caching_sha2_password') {
          this.write(this.authFor(plugin, password, scramble));
        } else {
          throw new Error(`MySQL asked for the "${plugin}" auth plugin, which cpod does not support`);
        }
        continue;
      }
      if (pkt[0] === 0x01 && plugin === 'caching_sha2_password') {
        const status = pkt[1];
        if (status === 0x03) continue; // fast auth OK, the OK packet follows
        if (status === 0x04) {
          // Full authentication: cleartext is fine over a unix socket; over TCP
          // the password is RSA-encrypted with the server's public key.
          if (this.overSocket) {
            this.write(Buffer.from(String(password || '') + '\0', 'utf8'));
          } else {
            this.write(Buffer.from([0x02]));
            const keyPkt = await this.read();
            if (keyPkt[0] === 0xff) throw parseError(keyPkt);
            const pem = keyPkt.subarray(1).toString('ascii');
            const secret = xor(Buffer.from(String(password || '') + '\0', 'utf8'), scramble);
            this.write(crypto.publicEncrypt({ key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING }, secret));
          }
          continue;
        }
        if (pkt.length > 1 && pkt.subarray(1, 11).toString('ascii').startsWith('-----BEGIN')) continue;
      }
      throw new Error(`Unexpected MySQL auth packet 0x${pkt[0].toString(16)}`);
    }
    throw new Error('MySQL authentication did not finish');
  }

  authFor(plugin, password, scramble) {
    return plugin === 'caching_sha2_password' ? cachingSha2Password(password, scramble) : nativePassword(password, scramble);
  }

  /**
   * Run one statement. Returns the last result set (or OK info) with at most
   * maxRows rows kept; the rest is read and dropped so the connection stays
   * in sync.
   */
  async query(sql, { maxRows = 500, maxBytes = 8 * 1024 * 1024 } = {}) {
    this.seq = 0;
    this.write(Buffer.concat([Buffer.from([0x03]), Buffer.from(String(sql), 'utf8')]));
    const results = [];
    for (;;) {
      const first = await this.read();
      if (first[0] === 0xff) throw parseError(first);
      if (first[0] === 0x00) {
        const ok = parseOk(first);
        results.push({ columns: [], rows: [], affectedRows: ok.affectedRows, insertId: ok.insertId, warnings: ok.warnings });
        if (ok.status & SERVER_MORE_RESULTS_EXISTS) continue;
        break;
      }
      if (first[0] === 0xfb) throw new Error('LOAD DATA LOCAL is not supported');

      const count = new Reader(first).lenenc();
      const columns = [];
      for (let i = 0; i < count; i++) {
        const r = new Reader(await this.read());
        r.lenencString(); // catalog
        const schema = r.lenencString();
        const table = r.lenencString();
        r.lenencString(); // org_table
        const name = r.lenencString();
        r.lenencString(); // org_name
        r.lenenc(); // length of fixed fields
        const charset = r.u16();
        const length = r.u32();
        const type = r.u8();
        const flags = r.u16();
        columns.push({ name, table, schema, type: TYPE_NAMES[type] || String(type), typeId: type, charset, length, flags });
      }
      let pkt = await this.read();
      if (isEof(pkt)) pkt = await this.read(); // classic EOF after column definitions

      const rows = [];
      let bytes = 0;
      let total = 0;
      let status = 0;
      for (;;) {
        if (pkt[0] === 0xff) throw parseError(pkt);
        if (isEof(pkt)) {
          status = pkt.length >= 5 ? pkt.readUInt16LE(3) : 0;
          break;
        }
        total++;
        if (rows.length < maxRows && bytes < maxBytes) {
          bytes += pkt.length;
          const r = new Reader(pkt);
          rows.push(columns.map((col) => decode(col, r.lenencBytes())));
        }
        pkt = await this.read();
      }
      results.push({ columns: columns.map(({ name, table, type }) => ({ name, table, type })), rows, total, truncated: total > rows.length });
      if (status & SERVER_MORE_RESULTS_EXISTS) continue;
      break;
    }
    // A CALL returns its result sets followed by an OK; the data is the interesting part.
    const withRows = results.filter((r) => r.columns.length);
    return withRows.length ? withRows[withRows.length - 1] : results[results.length - 1];
  }

  close() {
    try {
      this.seq = 0;
      if (!this.failure) this.write(Buffer.from([0x01])); // COM_QUIT
    } catch (_) {}
    this.socket.end();
    setTimeout(() => this.socket.destroy(), 200).unref();
  }
}

function decode(col, raw) {
  if (raw === null) return null;
  if (col.charset === BINARY_CHARSET && [TYPES.TINY_BLOB, TYPES.MEDIUM_BLOB, TYPES.LONG_BLOB, TYPES.BLOB,
    TYPES.STRING, TYPES.VAR_STRING, TYPES.GEOMETRY, TYPES.BIT].includes(col.typeId)) {
    if (col.typeId === TYPES.BIT && raw.length <= 6) return raw.readUIntBE(0, raw.length);
    return { binary: raw.length, hex: raw.subarray(0, 32).toString('hex') };
  }
  const text = raw.toString('utf8');
  if (NUMERIC.has(col.typeId)) {
    const n = Number(text);
    return Number.isFinite(n) ? n : text;
  }
  if (col.typeId === TYPES.LONGLONG) {
    // MySQL 8 types even `SELECT 1` as BIGINT; keep only unsafe values as text.
    const n = Number(text);
    return Number.isSafeInteger(n) ? n : text;
  }
  return text;
}

/* ------------------------------------------------------------ public API */

function findSocket(explicit) {
  if (explicit) return explicit;
  for (const p of SOCKET_CANDIDATES) {
    try {
      if (fs.statSync(p).isSocket()) return p;
    } catch (_) {}
  }
  return null;
}

/**
 * Where to connect: an explicit host wins, then CPOD_MYSQL_SOCKET /
 * CPOD_MYSQL_HOST, then the usual socket paths, then 127.0.0.1:3306.
 */
function target(opts = {}, env = process.env) {
  const host = String(opts.host || '').trim();
  if (host && host !== 'localhost') return { host, port: Number(opts.port) || 3306 };
  if (env.CPOD_MYSQL_HOST && !opts.socket) return { host: env.CPOD_MYSQL_HOST, port: Number(env.CPOD_MYSQL_PORT) || 3306 };
  const socket = findSocket(opts.socket || env.CPOD_MYSQL_SOCKET);
  if (socket) return { socket };
  return { host: '127.0.0.1', port: Number(opts.port) || 3306 };
}

function open(where, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = where.socket ? net.connect(where.socket) : net.connect(where.port, where.host);
    const onError = (err) => reject(new Error(`Cannot reach MySQL at ${where.socket || `${where.host}:${where.port}`}: ${err.code || err.message}`));
    socket.once('error', onError);
    socket.once('connect', () => {
      socket.off('error', onError);
      resolve(socket);
    });
    socket.setTimeout(timeoutMs, () => socket.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
  });
}

async function connect(opts) {
  if (!opts || !opts.user) throw httpError(400, 'A database user is required');
  const timeoutMs = Math.min(120000, Math.max(1000, Number(opts.timeoutMs) || 20000));
  const where = target(opts);
  const socket = await open(where, timeoutMs);
  const conn = new Connection(socket, { overSocket: !!where.socket, timeoutMs });
  try {
    await conn.handshake(opts);
  } catch (err) {
    conn.close();
    throw err;
  }
  conn.where = where;
  return conn;
}

/**
 * Connect, run each statement in order, disconnect. A failing statement gives
 * its error in place of a result; the others still run.
 */
async function run(opts, statements, queryOpts) {
  const started = Date.now();
  const conn = await connect(opts);
  const results = [];
  try {
    for (const sql of statements) {
      const t = Date.now();
      try {
        const out = await conn.query(sql, queryOpts);
        results.push({ ...out, ms: Date.now() - t });
      } catch (err) {
        if (err.code === undefined || typeof err.code !== 'number') throw err; // connection-level failure
        results.push({ error: err.message, code: err.code, sqlState: err.sqlState, ms: Date.now() - t });
      }
    }
  } finally {
    conn.close();
  }
  return {
    server: conn.serverVersion,
    via: conn.where.socket ? 'socket' : `${conn.where.host}:${conn.where.port}`,
    ms: Date.now() - started,
    results,
  };
}

module.exports = { connect, run, target, nativePassword, cachingSha2Password, Reader, lenencInt, SOCKET_CANDIDATES };
