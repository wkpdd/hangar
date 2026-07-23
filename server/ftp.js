'use strict';

const path = require('path');
const fs = require('fs');
const { Client: FtpClient } = require('basic-ftp');
const SftpClient = require('ssh2-sftp-client');

const secrets = require('./secrets');

/**
 * One short-lived connection per request. FTP control channels time out when
 * idle, and a pooled connection that silently died is worse than reconnecting.
 */

function ftpConfig(project) {
  const f = project.ftp || {};
  return {
    protocol: f.protocol || 'ftp',
    host: f.host || '',
    port: Number(f.port) || (f.protocol === 'sftp' ? 22 : 21),
    user: f.user || '',
    rootPath: f.rootPath || '/',
  };
}

function assertConfigured(cfg) {
  if (!cfg.host) throw new Error('No FTP host configured for this project. Add one in Settings.');
  if (!cfg.user) throw new Error('No FTP username configured for this project. Add one in Settings.');
}

async function withConnection(project, fn) {
  const cfg = ftpConfig(project);
  assertConfigured(cfg);
  const password = secrets.getPassword(project.id, cfg.user);
  if (password === null) {
    throw new Error('No saved password for this FTP account. Add it in Settings.');
  }

  if (cfg.protocol === 'sftp') {
    const client = new SftpClient();
    try {
      await client.connect({ host: cfg.host, port: cfg.port, username: cfg.user, password, readyTimeout: 15000 });
      return await fn(sftpAdapter(client), cfg);
    } finally {
      try { await client.end(); } catch (_) {}
    }
  }

  const client = new FtpClient(20000);
  client.ftp.verbose = false;
  try {
    await client.access({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password,
      secure: cfg.protocol === 'ftps',
      secureOptions: { rejectUnauthorized: false },
    });
    return await fn(ftpAdapter(client), cfg);
  } finally {
    client.close();
  }
}

/** Normalises both clients to the same small surface the routes use. */
function ftpAdapter(client) {
  return {
    kind: 'ftp',
    async list(dir) {
      const entries = await client.list(dir);
      return entries.map((e) => ({
        name: e.name,
        dir: e.isDirectory,
        size: e.size,
        mtime: e.modifiedAt ? new Date(e.modifiedAt).getTime() : 0,
      }));
    },
    async download(remote, local) {
      await client.downloadTo(local, remote);
    },
    async upload(local, remote) {
      await client.uploadFrom(local, remote);
    },
    async mkdir(dir) {
      await client.ensureDir(dir);
    },
    async removeFile(file) {
      await client.remove(file);
    },
    async removeDir(dir) {
      await client.removeDir(dir);
    },
    async rename(from, to) {
      await client.rename(from, to);
    },
  };
}

function sftpAdapter(client) {
  return {
    kind: 'sftp',
    async list(dir) {
      const entries = await client.list(dir);
      return entries.map((e) => ({
        name: e.name,
        dir: e.type === 'd',
        size: e.size,
        mtime: e.modifyTime || 0,
      }));
    },
    async download(remote, local) {
      await client.fastGet(remote, local);
    },
    async upload(local, remote) {
      await client.fastPut(local, remote);
    },
    async mkdir(dir) {
      await client.mkdir(dir, true);
    },
    async removeFile(file) {
      await client.delete(file);
    },
    async removeDir(dir) {
      await client.rmdir(dir, true);
    },
    async rename(from, to) {
      await client.rename(from, to);
    },
  };
}

function joinRemote(base, ...parts) {
  const joined = [base, ...parts].join('/').replace(/\/{2,}/g, '/');
  return joined.startsWith('/') ? joined : '/' + joined;
}

/** Remote paths must stay under the project's configured root. */
function safeRemote(cfg, rel) {
  const root = joinRemote(cfg.rootPath || '/');
  const target = path.posix.normalize(joinRemote(root, rel || '.'));
  if (target !== root && !target.startsWith(root.endsWith('/') ? root : root + '/')) {
    throw new Error('Path escapes the configured FTP root');
  }
  return target;
}

async function testConnection(project) {
  const started = Date.now();
  return withConnection(project, async (client, cfg) => {
    const entries = await client.list(safeRemote(cfg, '.'));
    return {
      ok: true,
      protocol: cfg.protocol,
      host: cfg.host,
      root: cfg.rootPath,
      entries: entries.length,
      ms: Date.now() - started,
    };
  });
}

/** All files under a local dir, as posix-relative paths. Capped for safety. */
function walkLocalFiles(absRoot, cap = 8000) {
  const out = [];
  const stack = [''];
  while (stack.length && out.length < cap) {
    const rel = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(path.join(absRoot, rel), { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const e of entries) {
      if (e.name === '.DS_Store') continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) stack.push(childRel);
      else if (e.isFile()) out.push(childRel);
    }
  }
  return out;
}

/** All files under a remote dir, as posix-relative paths. */
async function walkRemoteFiles(client, absRoot, cap = 8000) {
  const out = [];
  const stack = [''];
  while (stack.length && out.length < cap) {
    const rel = stack.pop();
    const dir = rel ? `${absRoot}/${rel}` : absRoot;
    let entries;
    try {
      entries = await client.list(dir);
    } catch (_) {
      continue;
    }
    for (const e of entries) {
      if (e.name === '.' || e.name === '..') continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.dir) stack.push(childRel);
      else out.push(childRel);
    }
  }
  return out;
}

module.exports = {
  withConnection, safeRemote, joinRemote, ftpConfig, testConnection,
  walkLocalFiles, walkRemoteFiles,
};
