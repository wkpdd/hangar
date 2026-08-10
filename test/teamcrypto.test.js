'use strict';

/**
 * Adversarial tests for the team envelope. Round-tripping is the easy half;
 * what matters is that every way of cheating fails loudly.
 *
 *   node --test test/
 */

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const tc = require('../server/teamcrypto');

const alice = tc.generateIdentity();
const bob = tc.generateIdentity();
const mallory = tc.generateIdentity();

const SECRET = 'hunter2 — with ünicode, "quotes" and \n newlines';

test('a sealed envelope round-trips for its recipient', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  const opened = tc.open(bob, env, alice.signPublic);
  assert.strictEqual(opened.plaintext, SECRET);
});

test('the plaintext never appears in the envelope', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  assert.ok(!JSON.stringify(env).includes('hunter2'));
});

test('every envelope differs, even for identical input', () => {
  const a = tc.seal(alice, bob.boxPublic, SECRET);
  const b = tc.seal(alice, bob.boxPublic, SECRET);
  assert.notStrictEqual(a.ct, b.ct, 'ciphertext repeated');
  assert.notStrictEqual(a.epk, b.epk, 'ephemeral key reused');
  assert.notStrictEqual(a.nonce, b.nonce, 'nonce reused');
});

test('a third party cannot open it', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  assert.throws(() => tc.open(mallory, env, alice.signPublic), /different recipient/);
});

test('the sender cannot open their own envelope', () => {
  // Forward secrecy: the ephemeral private key is gone once seal() returns.
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  assert.throws(() => tc.open(alice, env, alice.signPublic), /different recipient/);
});

test('a tampered ciphertext is rejected', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  const ct = Buffer.from(env.ct, 'base64');
  ct[0] ^= 0xff;
  assert.throws(() => tc.open(bob, { ...env, ct: ct.toString('base64') }, alice.signPublic), /altered|forged/);
});

test('a tampered header is rejected', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  assert.throws(() => tc.open(bob, { ...env, nonce: Buffer.alloc(12).toString('base64') }, alice.signPublic),
    /altered|forged/);
});

test('re-addressing an envelope to another recipient is rejected', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  const rerouted = { ...env, to: Buffer.from(mallory.boxPublic).toString('base64') };
  assert.throws(() => tc.open(mallory, rerouted, alice.signPublic), /altered|forged/);
});

test('claiming to be someone else is rejected', () => {
  // Mallory seals her own message but stamps Alice's name on the outside.
  const env = tc.seal(mallory, bob.boxPublic, 'trust me, it is Alice');
  const impersonated = { ...env, fromSign: Buffer.from(alice.signPublic).toString('base64') };
  assert.throws(() => tc.open(bob, impersonated, alice.signPublic), /altered|forged/);
});

test('a validly signed envelope from an unexpected peer is rejected', () => {
  // Mallory's envelope is internally consistent — it is simply not from Alice.
  const env = tc.seal(mallory, bob.boxPublic, 'trust me');
  assert.throws(() => tc.open(bob, env, alice.signPublic), /different key than the peer you verified/);
});

test('a stripped signature is rejected', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  assert.throws(() => tc.open(bob, { ...env, sig: '' }, alice.signPublic), /Signature/);
});

test('an unknown version or algorithm is refused rather than guessed', () => {
  const env = tc.seal(alice, bob.boxPublic, SECRET);
  assert.throws(() => tc.open(bob, { ...env, v: 99 }, alice.signPublic), /version/);
  assert.throws(() => tc.open(bob, { ...env, alg: 'rot13' }, alice.signPublic), /algorithm/);
});

test('malformed input throws instead of misbehaving', () => {
  for (const bad of [null, undefined, 42, 'nope', {}, { v: 1, alg: tc.ALG }]) {
    assert.throws(() => tc.open(bob, bad, alice.signPublic));
  }
  assert.throws(() => tc.seal(alice, Buffer.alloc(8), SECRET), /Malformed/);
});

test('fingerprints are stable, readable, and sensitive to either key', () => {
  const fp = tc.fingerprint(alice.signPublic, alice.boxPublic);
  assert.match(fp, /^[0-9A-F]{4}(-[0-9A-F]{4}){4}$/);
  assert.strictEqual(fp, tc.fingerprint(alice.signPublic, alice.boxPublic));
  assert.notStrictEqual(fp, tc.fingerprint(alice.signPublic, bob.boxPublic));
  assert.notStrictEqual(fp, tc.fingerprint(bob.signPublic, alice.boxPublic));
});

test('every generated identity is distinct', () => {
  const seen = new Set();
  for (let i = 0; i < 50; i++) {
    const id = tc.generateIdentity();
    seen.add(tc.fingerprint(id.signPublic, id.boxPublic));
  }
  assert.strictEqual(seen.size, 50);
});

test('vault encryption round-trips and rejects the wrong key', () => {
  const key = tc.newVaultKey();
  const blob = tc.encryptAtRest(key, JSON.stringify({ hello: 'world' }));
  assert.ok(!JSON.stringify(blob).includes('world'));
  assert.strictEqual(tc.decryptAtRest(key, blob), '{"hello":"world"}');
  assert.throws(() => tc.decryptAtRest(tc.newVaultKey(), blob));
});

test('a tampered vault blob is rejected', () => {
  const key = tc.newVaultKey();
  const blob = tc.encryptAtRest(key, 'payload');
  const ct = Buffer.from(blob.ct, 'base64');
  ct[1] ^= 0x01;
  assert.throws(() => tc.decryptAtRest(key, { ...blob, ct: ct.toString('base64') }));
});

test('large payloads survive intact', () => {
  const big = crypto.randomBytes(256 * 1024).toString('base64');
  const env = tc.seal(alice, bob.boxPublic, big);
  assert.strictEqual(tc.open(bob, env, alice.signPublic).plaintext, big);
});
