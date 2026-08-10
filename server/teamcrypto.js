'use strict';

/**
 * The cryptography behind team secrets. Nothing here is invented: it is
 * X25519, HKDF-SHA256, AES-256-GCM and Ed25519, all from Node's own `crypto`,
 * composed in the standard sealed-and-signed shape.
 *
 * One envelope, per recipient:
 *
 *   1. a fresh ephemeral X25519 keypair is generated for this envelope
 *   2. ECDH(ephemeral private, recipient public) → shared secret
 *   3. HKDF-SHA256 over that, bound to both public keys → a one-use AES key
 *   4. AES-256-GCM encrypts the payload, authenticating the header as AAD
 *   5. the sender's long-term Ed25519 key signs the whole envelope
 *
 * Ephemeral keys give forward secrecy: a sender's long-term key, stolen later,
 * does not decrypt envelopes already sent. The signature gives authenticity,
 * which encryption alone would not — anyone can encrypt *to* a public key, so
 * without it "from Dana" would be a claim rather than a fact.
 *
 * What this does NOT defend against, stated plainly: a compromised endpoint. If
 * a teammate's machine is owned, every secret that machine can decrypt is gone.
 * No amount of transport cryptography fixes that.
 */

const crypto = require('crypto');

const VERSION = 1;
const ALG = 'x25519-hkdf-sha256/aes-256-gcm+ed25519';
const INFO = Buffer.from('hangar-team-secret-v1', 'utf8');
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

/* ------------------------------------------------------------ key material */

/** A fresh identity: one Ed25519 key to sign with, one X25519 key to receive with. */
function generateIdentity() {
  const sign = crypto.generateKeyPairSync('ed25519');
  const box = crypto.generateKeyPairSync('x25519');
  return {
    signPublic: rawPublic(sign.publicKey),
    signPrivate: rawPrivate(sign.privateKey),
    boxPublic: rawPublic(box.publicKey),
    boxPrivate: rawPrivate(box.privateKey),
  };
}

/*
 * Keys move around as raw 32-byte values rather than DER/PEM: it keeps the
 * wire format small and unambiguous, and Node can rebuild either form from the
 * raw bytes with a fixed prefix.
 */
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');

function rawPublic(key) {
  const der = key.export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32);
}

function rawPrivate(key) {
  const der = key.export({ type: 'pkcs8', format: 'der' });
  return der.subarray(der.length - 32);
}

function publicKeyFrom(raw, kind) {
  const prefix = kind === 'ed25519' ? SPKI_ED25519 : SPKI_X25519;
  return crypto.createPublicKey({
    key: Buffer.concat([prefix, toBuffer(raw, 32, 'public key')]),
    format: 'der',
    type: 'spki',
  });
}

function privateKeyFrom(raw, kind) {
  const prefix = kind === 'ed25519' ? PKCS8_ED25519 : PKCS8_X25519;
  return crypto.createPrivateKey({
    key: Buffer.concat([prefix, toBuffer(raw, 32, 'private key')]),
    format: 'der',
    type: 'pkcs8',
  });
}

function toBuffer(value, length, what) {
  const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'base64');
  if (buf.length !== length) throw new Error(`Malformed ${what}: expected ${length} bytes, got ${buf.length}`);
  return buf;
}

const b64 = (buf) => Buffer.from(buf).toString('base64');

/* ------------------------------------------------------------ fingerprints */

/**
 * The string teammates read to each other. Both public keys go in, so swapping
 * either one changes what a person would have to say out loud — which is the
 * only thing standing between this and a machine-in-the-middle.
 */
function fingerprint(signPublic, boxPublic) {
  const digest = crypto.createHash('sha256')
    .update(Buffer.from('hangar-identity-v1'))
    .update(toBuffer(signPublic, 32, 'signing key'))
    .update(toBuffer(boxPublic, 32, 'box key'))
    .digest();
  // 80 bits, grouped for reading aloud without losing your place.
  return digest.subarray(0, 10).toString('hex').toUpperCase().match(/.{4}/g).join('-');
}

/* ------------------------------------------------------------ sealing */

function deriveKey(shared, ephemeralPublic, recipientPublic) {
  // Both public keys are bound into the salt, so a key derived for one
  // recipient cannot be replayed as if it were for another.
  const salt = Buffer.concat([Buffer.from(ephemeralPublic), Buffer.from(recipientPublic)]);
  return Buffer.from(crypto.hkdfSync('sha256', shared, salt, INFO, KEY_BYTES));
}

/** The bytes a signature covers: every field that must not be altered. */
function signedBytes(header, ciphertext) {
  return Buffer.concat([
    Buffer.from(`${header.v}|${header.alg}|`, 'utf8'),
    Buffer.from(header.fromSign, 'base64'),
    Buffer.from(header.fromBox, 'base64'),
    Buffer.from(header.to, 'base64'),
    Buffer.from(header.epk, 'base64'),
    Buffer.from(header.nonce, 'base64'),
    ciphertext,
  ]);
}

/**
 * Encrypts `plaintext` so that only the holder of `recipientBoxPublic` can read
 * it, and signs it so they can prove it came from this identity.
 */
function seal(identity, recipientBoxPublic, plaintext) {
  const recipient = toBuffer(recipientBoxPublic, 32, 'recipient key');
  const ephemeral = crypto.generateKeyPairSync('x25519');
  const ephemeralPublic = rawPublic(ephemeral.publicKey);

  const shared = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: publicKeyFrom(recipient, 'x25519'),
  });
  const key = deriveKey(shared, ephemeralPublic, recipient);
  const nonce = crypto.randomBytes(NONCE_BYTES);

  const header = {
    v: VERSION,
    alg: ALG,
    fromSign: b64(identity.signPublic),
    fromBox: b64(identity.boxPublic),
    to: b64(recipient),
    epk: b64(ephemeralPublic),
    nonce: b64(nonce),
  };

  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  // The header is authenticated but not encrypted: changing who this claims to
  // be from, or who it is for, breaks decryption rather than going unnoticed.
  cipher.setAAD(Buffer.from(JSON.stringify(header), 'utf8'));
  const body = Buffer.concat([
    cipher.update(Buffer.from(plaintext, 'utf8')),
    cipher.final(),
  ]);
  const ciphertext = Buffer.concat([body, cipher.getAuthTag()]);

  const signature = crypto.sign(null, signedBytes(header, ciphertext),
    privateKeyFrom(identity.signPrivate, 'ed25519'));

  key.fill(0);
  shared.fill(0);

  return { ...header, ct: b64(ciphertext), sig: b64(signature) };
}

/**
 * Reverses seal(). Throws if the envelope was altered, was meant for someone
 * else, or was not signed by `expectedSignPublic` — which the caller must pass
 * to get any authenticity guarantee at all.
 */
function open(identity, envelope, expectedSignPublic) {
  if (!envelope || typeof envelope !== 'object') throw new Error('Not an envelope');
  if (envelope.v !== VERSION) throw new Error(`Unsupported envelope version: ${envelope.v}`);
  if (envelope.alg !== ALG) throw new Error(`Unsupported algorithm: ${envelope.alg}`);

  const header = {
    v: envelope.v,
    alg: envelope.alg,
    fromSign: envelope.fromSign,
    fromBox: envelope.fromBox,
    to: envelope.to,
    epk: envelope.epk,
    nonce: envelope.nonce,
  };
  for (const [field, value] of Object.entries(header)) {
    if (value === undefined || value === null) throw new Error(`Envelope is missing ${field}`);
  }

  const ciphertext = Buffer.from(String(envelope.ct || ''), 'base64');
  if (ciphertext.length <= 16) throw new Error('Envelope has no ciphertext');

  // Signature first: never spend key material on bytes of unknown origin.
  const senderSign = toBuffer(header.fromSign, 32, 'sender signing key');
  if (expectedSignPublic) {
    const expected = toBuffer(expectedSignPublic, 32, 'expected signing key');
    if (!crypto.timingSafeEqual(senderSign, expected)) {
      throw new Error('This envelope was signed by a different key than the peer you verified');
    }
  }
  const signatureOk = crypto.verify(
    null,
    signedBytes(header, ciphertext),
    publicKeyFrom(senderSign, 'ed25519'),
    Buffer.from(String(envelope.sig || ''), 'base64'),
  );
  if (!signatureOk) throw new Error('Signature does not match — the envelope was altered or forged');

  const mine = Buffer.from(identity.boxPublic);
  if (!crypto.timingSafeEqual(toBuffer(header.to, 32, 'recipient key'), mine)) {
    throw new Error('This envelope was sealed for a different recipient');
  }

  const shared = crypto.diffieHellman({
    privateKey: privateKeyFrom(identity.boxPrivate, 'x25519'),
    publicKey: publicKeyFrom(toBuffer(header.epk, 32, 'ephemeral key'), 'x25519'),
  });
  const key = deriveKey(shared, Buffer.from(header.epk, 'base64'), mine);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(header.nonce, 'base64'));
  decipher.setAAD(Buffer.from(JSON.stringify(header), 'utf8'));
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));

  let plaintext;
  try {
    plaintext = Buffer.concat([
      decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
      decipher.final(),
    ]).toString('utf8');
  } catch (_) {
    throw new Error('Could not decrypt — the envelope was altered');
  } finally {
    key.fill(0);
    shared.fill(0);
  }

  return { plaintext, fromSign: header.fromSign, fromBox: header.fromBox };
}

/* ------------------------------------------------------------ at rest */

/** Symmetric encryption for the local vault file, under a key we already hold. */
function encryptAtRest(key, plaintext) {
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(Buffer.from(plaintext, 'utf8')), cipher.final()]);
  return { v: VERSION, nonce: b64(nonce), ct: b64(Buffer.concat([body, cipher.getAuthTag()])) };
}

function decryptAtRest(key, blob) {
  const ciphertext = Buffer.from(String(blob.ct || ''), 'base64');
  if (ciphertext.length <= 16) throw new Error('Vault is empty or corrupt');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(String(blob.nonce), 'base64'));
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  return Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]).toString('utf8');
}

module.exports = {
  VERSION, ALG,
  generateIdentity, fingerprint,
  seal, open,
  encryptAtRest, decryptAtRest,
  newVaultKey: () => crypto.randomBytes(KEY_BYTES),
};
