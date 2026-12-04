'use strict';

/**
 * Runs cpod's MySQL client against real servers. Point it at them with
 *   CPOD_TEST_MYSQL="127.0.0.1:33961,127.0.0.1:33963"
 * and a database `demo_shop` that user `demo_user` / CPOD_TEST_MYSQL_PASSWORD
 * owns (the default password is the one in the docs' docker commands).
 * Without CPOD_TEST_MYSQL the suite is skipped.
 */

const test = require('node:test');
const assert = require('node:assert');

const mysql = require('../src/mysql');

const servers = String(process.env.CPOD_TEST_MYSQL || '').split(',').map((s) => s.trim()).filter(Boolean);
const password = process.env.CPOD_TEST_MYSQL_PASSWORD || 'S3cret!pw';

test('length-encoded integers round-trip', () => {
  for (const n of [0, 250, 251, 65535, 65536, 16777215, 16777216, 2 ** 40]) {
    const r = new mysql.Reader(mysql.lenencInt(n));
    assert.strictEqual(r.lenenc(), n);
  }
});

for (const server of servers) {
  const [host, port] = server.split(':');
  const opts = { host, port: Number(port), user: 'demo_user', password, database: 'demo_shop' };

  test(`mysql client against ${server}`, async (t) => {
    await t.test('logs in and reports the server version', async () => {
      const out = await mysql.run(opts, ['SELECT VERSION() AS v, 1 + 1 AS two, NULL AS nothing']);
      const r = out.results[0];
      assert.deepStrictEqual(r.columns.map((c) => c.name), ['v', 'two', 'nothing']);
      assert.match(r.rows[0][0], /^\d+\.\d+/);
      assert.strictEqual(r.rows[0][1], 2);
      assert.strictEqual(r.rows[0][2], null);
      assert.match(out.server, /^\d+\.\d+/);
    });

    await t.test('logs in again (cached / fast auth path)', async () => {
      const out = await mysql.run(opts, ['SELECT CURRENT_USER()']);
      assert.match(out.results[0].rows[0][0], /^demo_user@/);
    });

    await t.test('a wrong password is a clear error', async () => {
      await assert.rejects(mysql.run({ ...opts, password: 'nope' }, ['SELECT 1']), /Access denied/);
    });

    await t.test('writes, reads, types, unicode, NULL and binary', async () => {
      const out = await mysql.run(opts, [
        'DROP TABLE IF EXISTS cpod_probe',
        'CREATE TABLE cpod_probe (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50), price DECIMAL(10,2), big BIGINT, at DATETIME, note MEDIUMTEXT, raw VARBINARY(16), flag TINYINT) CHARSET utf8mb4',
        "INSERT INTO cpod_probe (name, price, big, at, note, raw, flag) VALUES ('Ünïcødé ☕', 19.99, 9007199254740993, '2026-01-02 03:04:05', NULL, UNHEX('DEADBEEF'), 1), ('second', 0, -1, NULL, REPEAT('x', 300000), NULL, 0)",
        'SELECT * FROM cpod_probe ORDER BY id',
      ]);
      const [, , insert, select] = out.results;
      assert.strictEqual(insert.affectedRows, 2);
      assert.ok(insert.insertId >= 1);
      assert.strictEqual(select.rows.length, 2);
      const [a, b] = select.rows;
      assert.strictEqual(a[1], 'Ünïcødé ☕');
      assert.strictEqual(a[2], '19.99'); // decimals stay exact strings
      assert.strictEqual(a[3], '9007199254740993'); // so do 64-bit integers
      assert.strictEqual(a[4], '2026-01-02 03:04:05');
      assert.strictEqual(a[5], null);
      assert.deepStrictEqual(a[6], { binary: 4, hex: 'deadbeef' });
      assert.strictEqual(a[7], 1);
      assert.strictEqual(b[5].length, 300000); // a row bigger than one TCP chunk
    });

    await t.test('one failing statement does not stop the others', async () => {
      const out = await mysql.run(opts, ['SELECT * FROM no_such_table', 'SELECT 42']);
      assert.strictEqual(out.results[0].code, 1146);
      assert.match(out.results[0].error, /doesn't exist/);
      assert.strictEqual(out.results[1].rows[0][0], 42);
    });

    await t.test('row limit keeps the connection in sync', async () => {
      const out = await mysql.run(opts, [
        'SELECT seq FROM (SELECT 1 seq UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5) t',
        'SELECT 7',
      ], { maxRows: 2 });
      assert.strictEqual(out.results[0].rows.length, 2);
      assert.strictEqual(out.results[0].total, 5);
      assert.strictEqual(out.results[0].truncated, true);
      assert.strictEqual(out.results[1].rows[0][0], 7);
    });

    await t.test('information_schema stats', async () => {
      const out = await mysql.run(opts, [
        "SELECT TABLE_NAME, ENGINE, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()",
      ]);
      const names = out.results[0].rows.map((r) => r[0]);
      assert.ok(names.includes('cpod_probe'));
    });

    await t.test('stored procedure result sets (multi-results)', async () => {
      const out = await mysql.run(opts, [
        'DROP PROCEDURE IF EXISTS cpod_proc',
        'CREATE PROCEDURE cpod_proc() SELECT COUNT(*) AS n FROM cpod_probe',
        'CALL cpod_proc()',
        'SELECT 1',
      ]);
      if (out.results[1].error) return; // the user may lack CREATE ROUTINE
      assert.strictEqual(Number(out.results[2].rows[0][0]), 2);
      assert.strictEqual(out.results[3].rows[0][0], 1);
      await mysql.run(opts, ['DROP PROCEDURE cpod_proc', 'DROP TABLE cpod_probe']);
    });

    await t.test('multi-statements are refused', async () => {
      const out = await mysql.run(opts, ['SELECT 1; SELECT 2']);
      assert.ok(out.results[0].error, 'expected a syntax error');
    });
  });
}
