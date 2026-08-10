'use strict';

/**
 * Two machines, one vault each, exchanging a bundle — plus the refusals that
 * make the exchange worth anything.
 *
 * `team.js` reads its identity from the OS credential store and its files from
 * the active profile, so each simulated machine gets its own HOME and its own
 * module instance.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tc = require('../server/teamcrypto');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hangar-team-test-'));

/**
 * Loads a private copy of team.js with its own home directory, so two
 * "machines" never share an identity, a vault, or a credential store.
 */
function machine(label, reuse) {
  const home = path.join(ROOT, label);
  fs.mkdirSync(home, { recursive: true });

  // Passing a previous machine's store models a restart: same disk, same
  // credential store, but nothing cached in memory.
  const store = reuse || new Map();
  const fakeSecrets = {
    setSecret: (service, account, value) => { store.set(`${service}:${account}`, value); return { ok: true }; },
    getSecret: (service, account) => (store.has(`${service}:${account}`) ? store.get(`${service}:${account}`) : null),
    deleteSecret: (service, account) => { store.delete(`${service}:${account}`); return { ok: true }; },
  };

  const dir = path.join(home, 'profile');
  fs.mkdirSync(dir, { recursive: true });
  const fakePaths = { profileDir: () => dir, HOME_DIR: home };

  // Resolve team.js fresh, with its two collaborators swapped out.
  const teamPath = require.resolve('../server/team');
  delete require.cache[teamPath];
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (parent && parent.filename === teamPath) {
      if (request === './secrets') return fakeSecrets;
      if (request === './paths') return fakePaths;
    }
    return originalLoad.apply(this, arguments);
  };
  let team;
  try {
    team = require(teamPath);
  } finally {
    Module._load = originalLoad;
  }
  delete require.cache[teamPath];
  return { team, store, dir };
}

const alice = machine('alice');
const bob = machine('bob');
const mallory = machine('mallory');

test('each machine gets its own identity', () => {
  const a = alice.team.me();
  const b = bob.team.me();
  assert.match(a.fingerprint, /^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/);
  assert.notStrictEqual(a.fingerprint, b.fingerprint);
  assert.notStrictEqual(a.signPublic, b.signPublic);
});

test('the identity is stable across calls', () => {
  assert.strictEqual(alice.team.me().fingerprint, alice.team.me().fingerprint);
});

test('an invite carries public keys only', () => {
  const invite = alice.team.invite();
  const text = JSON.stringify(invite);
  const stored = JSON.parse(alice.store.get('hangar.team:identity'));
  assert.ok(!text.includes(stored.signPrivate), 'signing private key leaked into the invite');
  assert.ok(!text.includes(stored.boxPrivate), 'box private key leaked into the invite');
});

test('secrets are encrypted on disk', () => {
  alice.team.saveSecret({ name: 'DB password', value: 'sup3r-s3cret', note: 'staging' });
  const onDisk = fs.readFileSync(path.join(alice.dir, 'vault.json'), 'utf8');
  assert.ok(!onDisk.includes('sup3r-s3cret'), 'plaintext found in vault.json');
  assert.ok(!onDisk.includes('DB password'), 'secret name found in vault.json');
  assert.strictEqual(alice.team.listSecrets().length, 1);
});

test('listing secrets does not hand out their values', () => {
  const listed = alice.team.listSecrets();
  assert.ok(!('value' in listed[0]));
  assert.strictEqual(alice.team.revealSecret(listed[0].id).value, 'sup3r-s3cret');
});

test('a peer starts unverified and cannot be shared with', () => {
  const added = bob.team.addPeer({ ...alice.team.invite(), name: 'Alice' });
  assert.strictEqual(added.peer.verified, false);
  alice.team.addPeer({ ...bob.team.invite(), name: 'Bob' });

  const secretId = alice.team.listSecrets()[0].id;
  const bobPeerId = alice.team.listPeers()[0].id;
  assert.throws(
    () => alice.team.makeBundle({ secretIds: [secretId], peerIds: [bobPeerId] }),
    /Verify Bob before sharing/,
  );
});

test('verification requires the fingerprint, not a click', () => {
  const peer = alice.team.listPeers()[0];
  assert.throws(() => alice.team.verifyPeer(peer.id, 'AAAA-BBBB-CCCC-DDDD-EEEE'), /does not match/);
  assert.strictEqual(alice.team.listPeers()[0].verified, false);

  // Formatting is forgiven; the value is not.
  const ok = alice.team.verifyPeer(peer.id, peer.fingerprint.toLowerCase().replace(/-/g, ' '));
  assert.strictEqual(ok.verified, true);
});

test('a verified peer can be sent a bundle, and only they can open it', () => {
  const secretId = alice.team.listSecrets()[0].id;
  const bobPeer = alice.team.listPeers()[0];
  const bundle = alice.team.makeBundle({ secretIds: [secretId], peerIds: [bobPeer.id] });

  assert.ok(!JSON.stringify(bundle).includes('sup3r-s3cret'), 'plaintext travelled in the bundle');

  // Bob has not verified Alice yet, so he refuses it.
  assert.throws(() => bob.team.openBundle(bundle), /not verified yet/);

  const alicePeer = bob.team.listPeers()[0];
  bob.team.verifyPeer(alicePeer.id, alicePeer.fingerprint);

  const result = bob.team.openBundle(bundle);
  assert.deepStrictEqual(result.imported, ['DB password']);
  const got = bob.team.listSecrets().find((s) => s.name === 'DB password');
  assert.strictEqual(bob.team.revealSecret(got.id).value, 'sup3r-s3cret');
  assert.strictEqual(got.from, 'Alice');
});

test('a stranger cannot open a bundle meant for someone else', () => {
  const secretId = alice.team.listSecrets()[0].id;
  const bobPeer = alice.team.listPeers()[0];
  const bundle = alice.team.makeBundle({ secretIds: [secretId], peerIds: [bobPeer.id] });

  // Mallory has never met Alice.
  assert.throws(() => mallory.team.openBundle(bundle), /not a peer yet/);

  // Even after adding and verifying Alice, the envelope is not addressed to her.
  const added = mallory.team.addPeer({ ...alice.team.invite(), name: 'Alice' });
  mallory.team.verifyPeer(added.peer.id, added.peer.fingerprint);
  const result = mallory.team.openBundle(bundle);
  assert.deepStrictEqual(result.imported, []);
  assert.strictEqual(result.skipped.length, 1);
});

test('a bundle wearing someone else’s name is rejected', () => {
  const secretId = mallory.team.saveSecret({ name: 'Backdoor', value: 'malicious' })
    .find((s) => s.name === 'Backdoor').id;
  const alicePeer = mallory.team.listPeers()[0];
  const forged = mallory.team.makeBundle({ secretIds: [secretId], peerIds: [alicePeer.id] });

  // Mallory relabels her bundle as Alice's, keeping Alice's real public keys.
  forged.from = { ...alice.team.invite(), name: 'Alice' };

  const result = bob.team.openBundle(forged);
  assert.deepStrictEqual(result.imported, [], 'a forged bundle was imported');
  assert.ok(result.skipped.length >= 1);
});

test('a peer reappearing with different keys is flagged, not merged', () => {
  const impostor = machine('impostor');
  const added = bob.team.addPeer({ ...impostor.team.invite(), name: 'Alice' });
  assert.ok(added.warning && /different fingerprint/.test(added.warning));
  assert.strictEqual(added.peer.verified, false);
});

test('re-adding the same key keeps the existing verification', () => {
  const before = bob.team.listPeers().find((p) => p.name === 'Alice' && p.verified);
  const again = bob.team.addPeer({ ...alice.team.invite(), name: 'Alice (laptop)' });
  assert.strictEqual(again.changed, false);
  assert.strictEqual(again.peer.id, before.id);
  assert.strictEqual(again.peer.verified, true);
});

test('a vault whose key is gone reports it instead of starting empty', () => {
  const victim = machine('victim');
  victim.team.saveSecret({ name: 'keep me', value: 'value' });
  victim.store.delete('hangar.team:vault-key');

  // Restarted: the key is not in memory any more either.
  const restarted = machine('victim', victim.store);
  assert.throws(() => restarted.team.listSecrets(), /could not be decrypted/);
});

test('reset clears identity, peers and vault', () => {
  const doomed = machine('doomed');
  doomed.team.saveSecret({ name: 'temp', value: 'x' });
  const before = doomed.team.me().fingerprint;
  doomed.team.reset();
  assert.strictEqual(doomed.team.listSecrets().length, 0);
  assert.strictEqual(doomed.team.listPeers().length, 0);
  assert.notStrictEqual(doomed.team.me().fingerprint, before);
});

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
