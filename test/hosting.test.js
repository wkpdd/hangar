'use strict';

/**
 * The Hosting tab's backend against a stand-in cPanel account and a real
 * local cpod. With HANGAR_TEST_MYSQL="127.0.0.1:33961" (a MariaDB/MySQL whose
 * root password is HANGAR_TEST_MYSQL_ROOT, default "rootpw") the database
 * steps run real SQL; without it those steps are skipped.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

// Keep the OS credential store and profiles away from the real ~/.hangar.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-hosting-test-'));
process.env.USERPROFILE = path.join(ROOT, 'user');
process.env.HOME = path.join(ROOT, 'user');
fs.mkdirSync(process.env.HOME, { recursive: true });

const { createMockCpanel } = require('./helpers/mock-cpanel');
const hosting = require('../server/hosting');
const cpanelApi = require('../server/cpanel-api');
const cpod = require('../server/cpod');
const mysqlClient = require('../cpod/src/mysql');

const MYSQL = process.env.HANGAR_TEST_MYSQL || '';
const [MY_HOST, MY_PORT] = MYSQL.split(':');
const mysqlAdmin = MYSQL ? { host: MY_HOST, port: Number(MY_PORT), user: 'root', password: process.env.HANGAR_TEST_MYSQL_ROOT || 'rootpw' } : null;
const CPOD_TOKEN = 'cpod-test-token-123';

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function waitFor(fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (_) {}
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 150));
  }
}

function get(port, host, urlPath) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: urlPath, headers: { host } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

test('hosting: cPanel account, domains, databases, cpod linking', async (t) => {
  const home = path.join(ROOT, 'cpanel-home');
  const mock = createMockCpanel({ home, mysql: mysqlAdmin });
  const cpanelUrl = await mock.listen();

  // A local cpod, with its database browser pointed at the test MySQL.
  const cpodPort = await freePort();
  const cpodProc = spawn(process.execPath, [path.join(__dirname, '..', 'cpod', 'app.js')], {
    env: {
      ...process.env,
      PORT: String(cpodPort),
      CPOD_HOME: path.join(ROOT, 'cpod-var'),
      CPOD_TOKEN,
      CPOD_IDLE_CHECK_MS: '500',
      // cPanel's command-line API, played by scripts that call the mock.
      CPOD_UAPI_BIN: path.join(__dirname, 'helpers', 'fake-uapi.js'),
      CPOD_CPAPI2_BIN: path.join(__dirname, 'helpers', 'fake-cpapi2.js'),
      FAKE_CPANEL_URL: cpanelUrl,
      FAKE_CPANEL_AUTH: 'demo:T0KEN',
      ...(MYSQL ? { CPOD_MYSQL_HOST: MY_HOST, CPOD_MYSQL_PORT: MY_PORT } : {}),
    },
    stdio: 'ignore',
  });
  const cpodServer = `http://127.0.0.1:${cpodPort}`;
  t.after(async () => {
    cpodProc.kill();
    await mock.close();
  });
  await waitFor(() => get(cpodPort, '127.0.0.1', '/_cpod/').then((r) => r.status === 200));
  cpod.saveToken(cpodServer, CPOD_TOKEN);

  // A small Node project to deploy as a pod.
  const projectDir = path.join(ROOT, 'shop');
  fs.mkdirSync(projectDir);
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'shop', main: 'server.js' }));
  fs.writeFileSync(path.join(projectDir, 'server.js'), `require('http').createServer((q, s) => s.end(JSON.stringify({
    db: process.env.DB_NAME || null, user: process.env.DB_USER || null, url: !!process.env.DATABASE_URL }))).listen(process.env.PORT);`);

  let project = {
    id: 'shop-1',
    name: 'shop',
    path: projectDir,
    hosting: { url: '', user: '', pin: '', domains: [], databases: [] },
    cpod: { server: cpodServer, dir: '.' },
  };
  const save = (next) => { project = { ...project, hosting: next }; return project; };

  await t.test('rejects a wrong token with a clear message', async () => {
    await assert.rejects(hosting.connect(project, { url: cpanelUrl, user: 'demo', token: 'wrong' }), /refused the API token/);
  });

  await t.test('connects with an API token and keeps it out of the project', async () => {
    const out = await hosting.connect(project, { url: cpanelUrl, user: 'demo', token: 'T0KEN' });
    assert.strictEqual(out.info.home.replace(/\\/g, '/'), home.replace(/\\/g, '/'));
    project.hosting = { ...project.hosting, url: out.url, user: out.user };
    assert.ok(!JSON.stringify(project).includes('T0KEN'));
    assert.strictEqual(hosting.status(project).connected, true);
  });

  await t.test('overview: account, usage, domains with SSL', async () => {
    const o = await hosting.overview(project, { fresh: true });
    assert.strictEqual(o.account.mainDomain, 'example.test');
    assert.ok(o.usage.find((u) => u.id === 'disk_usage').maximum > 0);
    assert.strictEqual(o.usage.find((u) => u.id === 'bandwidth').maximum, null);
    const main = o.domains.find((d) => d.domain === 'example.test');
    assert.strictEqual(main.type, 'main');
    assert.strictEqual(main.ssl.issuer, "Let's Encrypt");
    assert.ok(main.ssl.daysLeft >= 39);
    assert.strictEqual(o.prefix, 'demo_');
    assert.strictEqual(o.cpod.linked, true);
  });

  await t.test('subdomains and addon domains (UAPI)', async () => {
    const sub = await hosting.createDomain(project, { kind: 'sub', label: 'blog', root: 'example.test' });
    assert.strictEqual(sub.domain, 'blog.example.test');
    const addon = await hosting.createDomain(project, { kind: 'addon', domain: 'other-shop.test' });
    assert.strictEqual(addon.domain, 'other-shop.test');
    let o = await hosting.overview(project);
    assert.ok(o.domains.some((d) => d.domain === 'blog.example.test' && d.type === 'sub'));
    assert.ok(o.domains.some((d) => d.domain === 'other-shop.test' && d.type === 'addon'));
    await hosting.deleteDomain(project, { domain: 'blog.example.test' });
    await hosting.deleteDomain(project, { domain: 'other-shop.test' });
    o = await hosting.overview(project);
    assert.ok(!o.domains.some((d) => d.domain !== 'example.test'));
    assert.ok(!mock.state.calls.some((c) => c.startsWith('api2:')), 'no API 2 needed on a current server');
    await assert.rejects(hosting.deleteDomain(project, { domain: 'example.test' }), /main domain/);
    await assert.rejects(hosting.createDomain(project, { kind: 'sub', label: 'Bad_Label', root: 'example.test' }), /a–z/);
  });

  await t.test('older servers fall back to API 2 for addon domains and subdomain removal', async () => {
    const legacyHome = path.join(ROOT, 'legacy-home');
    const legacy = createMockCpanel({ home: legacyHome, legacy: true, user: 'old', token: 'OLD' });
    const url = await legacy.listen();
    try {
      let p = { id: 'legacy', path: projectDir, hosting: { url, user: 'old' }, cpod: {} };
      const out = await hosting.connect(p, { url, user: 'old', token: 'OLD' });
      p = { ...p, hosting: { url: out.url, user: 'old' } };
      await hosting.createDomain(p, { kind: 'addon', domain: 'legacy-site.test', label: 'legacy' });
      await hosting.createDomain(p, { kind: 'sub', label: 'api', root: 'example.test' });
      await hosting.deleteDomain(p, { domain: 'legacy-site.test' });
      await hosting.deleteDomain(p, { domain: 'api.example.test' });
      const o = await hosting.overview(p, { fresh: true });
      assert.deepStrictEqual(o.domains.map((d) => d.domain), ['example.test']);
      for (const c of ['api2:AddonDomain/addaddondomain', 'api2:AddonDomain/listaddondomains', 'api2:AddonDomain/deladdondomain', 'api2:SubDomain/delsubdomain']) {
        assert.ok(legacy.state.calls.includes(c), `expected ${c}`);
      }
    } finally {
      await legacy.close();
    }
  });

  await t.test('routing a domain to cpod copies the Passenger lines from cpod\'s own domain', async () => {
    // cpod "lives" on 127.0.0.1 here; give that a document root with the
    // block CloudLinux's Setup Node.js App writes.
    const appsRoot = path.join(home, 'apps-root');
    fs.mkdirSync(appsRoot, { recursive: true });
    fs.writeFileSync(path.join(appsRoot, '.htaccess'), [
      '# DO NOT REMOVE. CLOUDLINUX PASSENGER CONFIGURATION BEGIN',
      'PassengerAppRoot "/home/demo/cpod"',
      'PassengerBaseURI "/"',
      'PassengerNodejs "/home/demo/nodevenv/cpod/20/bin/node"',
      'PassengerAppType node',
      'PassengerStartupFile app.js',
      '# DO NOT REMOVE. CLOUDLINUX PASSENGER CONFIGURATION END',
      '',
    ].join('\n'));
    mock.state.domains.push({ domain: '127.0.0.1', type: 'addon_domain', documentroot: appsRoot.replace(/\\/g, '/') });

    await hosting.createDomain(project, { kind: 'sub', label: 'shop', root: 'example.test' });
    const docroot = path.join(home, 'public_html', 'shop.example.test');
    fs.writeFileSync(path.join(docroot, '.htaccess'), 'RewriteEngine On\nRewriteRule ^old$ /new [R=301,L]\n');

    const linked = await hosting.linkDomain(project, { domain: 'shop.example.test' });
    assert.strictEqual(linked.method, 'copied');
    let ht = fs.readFileSync(path.join(docroot, '.htaccess'), 'utf8');
    assert.match(ht, /PassengerAppRoot "\/home\/demo\/cpod"/);
    assert.match(ht, /PassengerNodejs "\/home\/demo\/nodevenv\/cpod\/20\/bin\/node"/);
    assert.match(ht, /RewriteRule \^old\$/, 'existing rules are kept');

    await hosting.linkDomain(project, { domain: 'shop.example.test' });
    ht = fs.readFileSync(path.join(docroot, '.htaccess'), 'utf8');
    assert.strictEqual(ht.split('# BEGIN cpod').length, 2, 'linking twice leaves one block');

    await hosting.unlinkDomain(project, { domain: 'shop.example.test' });
    ht = fs.readFileSync(path.join(docroot, '.htaccess'), 'utf8');
    assert.ok(!ht.includes('Passenger'));
    assert.match(ht, /RewriteEngine On/);

    // Another app already on the domain: refuse unless forced.
    fs.writeFileSync(path.join(docroot, '.htaccess'), 'PassengerAppRoot "/home/demo/other"\n');
    await assert.rejects(hosting.linkDomain(project, { domain: 'shop.example.test' }), /already runs another Passenger app/);
    const forced = await hosting.linkDomain(project, { domain: 'shop.example.test', force: true });
    assert.strictEqual(forced.method, 'copied');
    assert.ok(!fs.readFileSync(path.join(docroot, '.htaccess'), 'utf8').includes('/home/demo/other'));
    await hosting.deleteDomain(project, { domain: 'shop.example.test' });
  });

  await t.test('without a Setup Node.js App block, the lines come from cpod itself', async () => {
    fs.rmSync(path.join(home, 'apps-root', '.htaccess'));
    await hosting.createDomain(project, { kind: 'sub', label: 'gen', root: 'example.test' });
    const out = await hosting.linkDomain(project, { domain: 'gen.example.test' });
    assert.strictEqual(out.method, 'generated');
    const ht = fs.readFileSync(path.join(home, 'public_html', 'gen.example.test', '.htaccess'), 'utf8');
    assert.ok(ht.includes(`PassengerNodejs "${process.execPath}"`));
    assert.ok(ht.includes('PassengerStartupFile app.js'));
    await hosting.deleteDomain(project, { domain: 'gen.example.test' });
  });

  await t.test('without an API token, everything goes through cpod and the server\'s uapi', async () => {
    let p = { id: 'no-token', name: 'no-token', path: projectDir, hosting: {}, cpod: { server: cpodServer, dir: '.' } };
    const out = await hosting.connectViaCpod(p);
    assert.strictEqual(out.via, 'cpod');
    assert.strictEqual(out.user, 'demo');
    p = { ...p, hosting: { via: 'cpod', url: out.url, user: out.user } };
    assert.strictEqual(hosting.status(p).connected, true);

    const o = await hosting.overview(p, { fresh: true });
    assert.strictEqual(o.account.mainDomain, 'example.test');
    assert.ok(o.usage.length > 0);

    await hosting.createDomain(p, { kind: 'sub', label: 'bridged', root: 'example.test' });
    // Values with spaces, slashes and newlines survive the command line.
    const docroot = path.join(home, 'public_html', 'bridged.example.test');
    fs.writeFileSync(path.join(docroot, '.htaccess'), 'RewriteEngine On\n# a comment with spaces & symbols = ok\n');
    const linked = await hosting.linkDomain(p, { domain: 'bridged.example.test' });
    assert.ok(['copied', 'generated'].includes(linked.method));
    const ht = fs.readFileSync(path.join(docroot, '.htaccess'), 'utf8');
    assert.match(ht, /# BEGIN cpod/);
    assert.match(ht, /# a comment with spaces & symbols = ok/);
    await hosting.deleteDomain(p, { domain: 'bridged.example.test' });
    const after = await hosting.overview(p, { fresh: true });
    assert.ok(!after.domains.some((d) => d.domain === 'bridged.example.test'));

    // cpod only lets through what Hangar needs.
    await assert.rejects(
      require('../cpod/src/client').request(cpodServer, CPOD_TOKEN, 'POST', '/api/cpanel', { kind: 'uapi', module: 'Email', fn: 'add_pop', params: {} }),
      /not allowed through cpod/
    );
    await assert.rejects(hosting.installCpod(p, { dir: 'x', server: 'https://x.test' }), /already installed/);
  });

  await t.test('the upload package holds cpod and the token Hangar saved', () => {
    const pkg = cpod.buildPackage('https://pkg.example.test', 'cpod');
    const names = [];
    const buf = pkg.buffer;
    // Walk the central directory.
    const endAt = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    let at = buf.readUInt32LE(endAt + 16);
    for (let i = 0; i < buf.readUInt16LE(endAt + 10); i++) {
      const len = buf.readUInt16LE(at + 28);
      names.push(buf.subarray(at + 46, at + 46 + len).toString());
      at += 46 + len + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    }
    for (const n of ['cpod/app.js', 'cpod/src/cpanel.js', 'cpod/src/mysql.js', 'cpod/var/token', 'cpod/INSTALL.txt']) assert.ok(names.includes(n), n);
    assert.ok(!names.some((n) => n.includes('test/') || n.includes('examples/')));
    // The token inside is the one Hangar keeps.
    const tokenEntry = names.indexOf('cpod/var/token');
    assert.ok(tokenEntry >= 0);
    const zlib = require('zlib');
    let off = 0;
    for (;;) {
      const nameLen = buf.readUInt16LE(off + 26);
      const name = buf.subarray(off + 30, off + 30 + nameLen).toString();
      const size = buf.readUInt32LE(off + 18);
      const dataAt = off + 30 + nameLen + buf.readUInt16LE(off + 28);
      if (name === 'cpod/var/token') {
        const raw = buf.subarray(dataAt, dataAt + size);
        const text = (buf.readUInt16LE(off + 8) === 8 ? zlib.inflateRawSync(raw) : raw).toString().trim();
        assert.strictEqual(text, cpod.tokenFor('https://pkg.example.test'));
        break;
      }
      off = dataAt + size;
    }
  });

  await t.test('installs cpod through the cPanel file manager', async () => {
    const out = await hosting.installCpod(project, { dir: 'cpod', server: 'https://apps.example.test' });
    assert.ok(out.files > 10);
    for (const f of ['app.js', 'package.json', 'src/supervisor.js', 'src/mysql.js', 'bin/cpod.js']) {
      assert.ok(fs.existsSync(path.join(home, 'cpod', f)), f);
    }
    const token = fs.readFileSync(path.join(home, 'cpod', 'var', 'token'), 'utf8').trim();
    assert.strictEqual(cpod.tokenFor('https://apps.example.test'), token);
  });

  await t.test('databases', { skip: !MYSQL && 'set HANGAR_TEST_MYSQL to run against a real MySQL' }, async (tt) => {
    // Leftovers from an interrupted run would make "create" fail.
    await mysqlClient.run(mysqlAdmin, [
      'DROP DATABASE IF EXISTS `demo_shopdb`',
      'DROP DATABASE IF EXISTS `demo_store`',
      "DROP USER IF EXISTS 'demo_shopdb'@'%'",
      "DROP USER IF EXISTS 'demo_store'@'%'",
    ]);

    await tt.test('creates a database and a user with a generated password', async () => {
      const out = await hosting.createDatabase(project, { name: 'shopdb' });
      assert.strictEqual(out.database, 'demo_shopdb');
      assert.strictEqual(out.user, 'demo_shopdb');
      save(out.hosting);
      const creds = await hosting.credentials(project, { database: 'demo_shopdb' });
      assert.strictEqual(creds.password.length, 24);
      assert.match(creds.url, /^mysql:\/\/demo_shopdb:.+@localhost:3306\/demo_shopdb$/);
      // The credentials really work.
      const r = await mysqlClient.run({ host: MY_HOST, port: Number(MY_PORT), user: creds.user, password: creds.password, database: creds.database }, ['SELECT DATABASE()']);
      assert.strictEqual(r.results[0].rows[0][0], 'demo_shopdb');
      const o = await hosting.overview(project, { fresh: true });
      const row = o.databases.find((d) => d.name === 'demo_shopdb');
      assert.ok(row.mine);
      assert.deepStrictEqual(row.credentials, ['demo_shopdb']);
    });

    await tt.test('refuses names cPanel would reject, and a user whose password is unknown', async () => {
      await assert.rejects(hosting.createDatabase(project, { name: 'bad-name' }), /letters, digits/);
      mock.state.users.set('demo_legacy', 'x'.repeat(16));
      await assert.rejects(hosting.createDatabase(project, { name: 'other', user: 'legacy' }), /does not know its password/);
      mock.state.users.delete('demo_legacy');
    });

    await tt.test('stats, table browsing and queries go through cpod', async () => {
      const creds = await hosting.credentials(project, { database: 'demo_shopdb' });
      await mysqlClient.run({ host: MY_HOST, port: Number(MY_PORT), user: creds.user, password: creds.password, database: 'demo_shopdb' }, [
        'CREATE TABLE orders (id INT AUTO_INCREMENT PRIMARY KEY, customer VARCHAR(40), total DECIMAL(8,2), INDEX (customer))',
        "INSERT INTO orders (customer, total) VALUES ('ana', 12.5), ('bo', 99), ('cy', 7.25)",
      ]);
      const stats = await hosting.dbStats(project, { database: 'demo_shopdb' });
      assert.strictEqual(stats.totals.tables, 1);
      assert.strictEqual(stats.tables[0].name, 'orders');
      assert.ok(stats.status.Uptime > 0);
      assert.match(stats.server.version, /\d+\.\d+/);

      const page = await hosting.dbTable(project, { database: 'demo_shopdb', table: 'orders', limit: 2, order: 'total', dir: 'desc' });
      assert.strictEqual(page.total, 3);
      assert.deepStrictEqual(page.rows.map((r) => r[1]), ['bo', 'ana']);
      assert.ok(page.columns.some((c) => c.name === 'customer' && c.key === 'MUL'));
      assert.ok(page.indexes.some((i) => i.name === 'PRIMARY' && i.unique));
      await assert.rejects(hosting.dbTable(project, { database: 'demo_shopdb', table: 'nope`; DROP TABLE orders; --' }), /No table/);

      const q = await hosting.dbQuery(project, { database: 'demo_shopdb', sql: 'SELECT SUM(total) AS s FROM orders;' });
      assert.strictEqual(q.rows[0][0], '118.75');
      const bad = await hosting.dbQuery(project, { database: 'demo_shopdb', sql: 'SELEC 1' });
      assert.ok(bad.error);
    });

    await tt.test('a saved password is checked first', async () => {
      await assert.rejects(hosting.savePassword(project, { user: 'demo_shopdb', password: 'wrong-password', database: 'demo_shopdb' }), /Access denied/);
    });

    await tt.test('new site checks every name before changing anything', async () => {
      const before = mock.state.domains.length;
      const { jobId } = hosting.newSite(project, {
        domain: { mode: 'sub', label: 'taken', root: 'example.test' },
        database: { create: true, name: 'shopdb' }, // exists from the first database test
      }, {
        saveHosting: save,
        deployPod: () => { throw new Error('must not deploy'); },
        writeManifest: () => { throw new Error('must not write'); },
      });
      const job = await waitFor(() => { const j = hosting.getJob(jobId); return j.state !== 'running' && j; });
      assert.strictEqual(job.state, 'failed');
      assert.strictEqual(job.steps.length, 1);
      assert.match(job.error, /demo_shopdb already exists/);
      assert.strictEqual(mock.state.domains.length, before, 'no subdomain was created');
    });

    await tt.test('new site: subdomain → cpod → pod.json → database → deploy → secrets → SSL', async () => {
      const { jobId } = hosting.newSite(project, {
        domain: { mode: 'sub', label: 'store', root: 'example.test' },
        database: { create: true, name: 'store' },
      }, {
        saveHosting: save,
        deployPod: (job, p, log) => cpod.deploy(job, p, log),
        writeManifest: (p, fields) => cpod.writeManifest(p, fields),
      });
      const job = await waitFor(() => { const j = hosting.getJob(jobId); return j.state !== 'running' && j; }, 60000);
      assert.strictEqual(job.state, 'done', job.lines.join('\n'));
      assert.deepStrictEqual(job.steps.map((s) => s.state), job.steps.map(() => 'done'));
      assert.strictEqual(job.result.domain, 'store.example.test');
      assert.strictEqual(job.result.database, 'demo_store');
      assert.ok(project.hosting.domains.includes('store.example.test'));
      assert.ok(project.hosting.databases.some((d) => d.name === 'demo_store'));
      assert.ok(mock.state.autossl > 0);

      // The pod answers on the new domain with its database settings.
      const res = await waitFor(async () => {
        const r = await get(cpodPort, 'store.example.test', '/');
        return r.status === 200 && JSON.parse(r.body).db ? r : null;
      });
      assert.deepStrictEqual(JSON.parse(res.body), { db: 'demo_store', user: 'demo_store', url: true });

      const ht = fs.readFileSync(path.join(home, 'public_html', 'store.example.test', '.htaccess'), 'utf8');
      assert.match(ht, /# BEGIN cpod/);
    });

    await tt.test('deleting a database can drop its now-unused user', async () => {
      const out = await hosting.deleteDatabase(project, { name: 'demo_store', dropUsers: true });
      assert.deepStrictEqual(out.droppedUsers, ['demo_store']);
      save(out.hosting);
      assert.ok(!project.hosting.databases.some((d) => d.name === 'demo_store'));
      await hosting.deleteDatabase(project, { name: 'demo_shopdb', dropUsers: true });
    });
  });
});

test('cpanel-api: addresses and certificate pins', () => {
  assert.strictEqual(cpanelApi.normalizeUrl('server.example.com'), 'https://server.example.com:2083');
  assert.strictEqual(cpanelApi.normalizeUrl('https://server.example.com:2083/cpsess123/frontend/jupiter/index.html'), 'https://server.example.com:2083');
  assert.strictEqual(cpanelApi.normalizeUrl('https://example.com/cpanel'), 'https://example.com:2083');
  assert.throws(() => cpanelApi.normalizeUrl('http://example.com:2082'), /https/);
  assert.strictEqual(cpanelApi.normalizeUrl('http://127.0.0.1:9999'), 'http://127.0.0.1:9999');
  assert.strictEqual(cpanelApi.normalizePin('ab:cd:EF'), 'ABCDEF');
});

test('generated passwords are strong', () => {
  for (let i = 0; i < 200; i++) {
    const p = hosting.strongPassword();
    assert.strictEqual(p.length, 24);
    assert.match(p, /[A-Z]/);
    assert.match(p, /[a-z]/);
    assert.match(p, /[0-9]/);
  }
});
