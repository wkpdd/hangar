'use strict';

/** Promotes an existing account to admin: node scripts/make-admin.js <email> */

const db = require('../src/db');
const accounts = require('../src/accounts');

const email = process.argv[2];
if (!email) {
  console.error('usage: node scripts/make-admin.js <email>');
  process.exit(1);
}

const account = accounts.byEmail(email);
if (!account) {
  console.error(`no account with email ${email} — register in the portal first`);
  process.exit(1);
}

db.run("UPDATE accounts SET role = 'admin' WHERE id = ?", account.id);
console.log(`${account.email} is now an admin`);
