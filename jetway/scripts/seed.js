'use strict';

/** Fills a fresh database with a demo plan, a demo node and a demo customer. */

const accounts = require('../src/accounts');
const billing = require('../src/billing');
const nodes = require('../src/nodes');
const subscribe = require('../src/subscribe');

const GB = 1024 ** 3;

const plans = [
  { id: 'starter', name: 'Starter', priceCents: 299, period: 'month', quotaBytes: 100 * GB, deviceLimit: 2, nodeGroups: ['default'], sort: 1, description: '100 GB / month, standard nodes' },
  { id: 'pro', name: 'Pro', priceCents: 799, period: 'month', quotaBytes: 500 * GB, deviceLimit: 5, nodeGroups: ['default', 'premium'], sort: 2, description: '500 GB / month, premium lines included' },
  { id: 'year', name: 'Pro Annual', priceCents: 7900, period: 'year', quotaBytes: 500 * GB, deviceLimit: 5, nodeGroups: ['default', 'premium'], sort: 3, description: 'Pro, two months free' },
];

for (const plan of plans) billing.savePlan(plan);

nodes.upsert({
  id: 'demo-hk', name: 'HK 01 Demo', type: 'vless', host: 'hk1.example.com', port: 443,
  params: { network: 'ws', path: '/jw', tls: true, sni: 'hk1.example.com', wsHost: 'hk1.example.com' },
  origin: 'own', group_name: 'default', region: 'HK', sort: 1,
});
nodes.upsert({
  id: 'demo-jp', name: 'JP 01 Premium IEPL', type: 'trojan', host: 'jp1.example.com', port: 443,
  params: { tls: true, sni: 'jp1.example.com', network: 'tcp' },
  origin: 'own', group_name: 'premium', region: 'JP', rate: 2, sort: 2,
});

const email = process.argv[2] || 'demo@example.com';
let account = accounts.byEmail(email);
if (!account) account = accounts.create({ email, password: 'demo-password' });
accounts.applyPlan(account.id, 'pro');

console.log(`seeded ${plans.length} plans, 2 nodes`);
console.log(`demo customer ${email} / demo-password`);
console.log(`subscription: ${subscribe.urlFor(accounts.byId(account.id))}`);
