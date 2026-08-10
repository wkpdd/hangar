'use strict';

/**
 * Team secrets: a vault of your own, and a way to hand entries from it to a
 * teammate without anything in between being able to read them.
 *
 * Deliberately separate from the FTP passwords in secrets.js. Those are
 * per-machine credentials for one person; these are meant to leave the machine,
 * and mixing the two would quietly widen what a single share exposes.
 *
 * Layout:
 *   OS credential store   the identity's private keys, and the vault key
 *   <profile>/team.json   peers and their public keys — public data only
 *   <profile>/vault.json  the secrets, encrypted; unreadable without the key
 *
 * Trust comes from fingerprints compared out of band, not from the network. A
 * peer is only usable once someone has confirmed the fingerprint by another
 * channel, because a public key handed over by an attacker is exactly what a
 * machine-in-the-middle looks like.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const paths = require('./paths');
const secrets = require('./secrets');
const tc = require('./teamcrypto');

const SERVICE = 'hangar.team';
const IDENTITY_ACCOUNT = 'identity';
const VAULTKEY_ACCOUNT = 'vault-key';

const BUNDLE_KIND = 'hangar.team.bundle';
const BUNDLE_VERSION = 1;

/* ------------------------------------------------------------ identity */

let cachedIdentity = null;

function decodeIdentity(json) {
  const raw = JSON.parse(json);
  return {
    signPublic: Buffer.from(raw.signPublic, 'base64'),
    signPrivate: Buffer.from(raw.signPrivate, 'base64'),
    boxPublic: Buffer.from(raw.boxPublic, 'base64'),
    boxPrivate: Buffer.from(raw.boxPrivate, 'base64'),
  };
}

function encodeIdentity(id) {
  return JSON.stringify({
    signPublic: id.signPublic.toString('base64'),
    signPrivate: id.signPrivate.toString('base64'),
    boxPublic: id.boxPublic.toString('base64'),
    boxPrivate: id.boxPrivate.toString('base64'),
  });
}

/**
 * This install's identity, created on first use. The private half only ever
 * lives in the OS credential store — losing it means losing the vault, which is
 * the intended failure mode for something nobody else should be able to read.
 */
function identity() {
  if (cachedIdentity) return cachedIdentity;

  const stored = secrets.getSecret(SERVICE, IDENTITY_ACCOUNT);
  if (stored) {
    try {
      cachedIdentity = decodeIdentity(stored);
      return cachedIdentity;
    } catch (err) {
      throw new Error('The stored team identity is unreadable. Reset it in Settings to start over.');
    }
  }

  const fresh = tc.generateIdentity();
  const written = secrets.setSecret(SERVICE, IDENTITY_ACCOUNT, encodeIdentity(fresh));
  if (!written.ok) throw new Error(written.error || 'Could not save the team identity');
  cachedIdentity = fresh;
  return cachedIdentity;
}

/** The public half, safe to show, print, or send to anyone. */
function me() {
  const id = identity();
  const state = readTeam();
  return {
    name: state.name || '',
    signPublic: id.signPublic.toString('base64'),
    boxPublic: id.boxPublic.toString('base64'),
    fingerprint: tc.fingerprint(id.signPublic, id.boxPublic),
  };
}

function setName(name) {
  const state = readTeam();
  state.name = String(name || '').slice(0, 60);
  writeTeam(state);
  return me();
}

/* ------------------------------------------------------------ vault key */

let cachedVaultKey = null;

function vaultKey() {
  if (cachedVaultKey) return cachedVaultKey;
  const stored = secrets.getSecret(SERVICE, VAULTKEY_ACCOUNT);
  if (stored) {
    cachedVaultKey = Buffer.from(stored, 'base64');
    if (cachedVaultKey.length === 32) return cachedVaultKey;
  }
  const fresh = tc.newVaultKey();
  const written = secrets.setSecret(SERVICE, VAULTKEY_ACCOUNT, fresh.toString('base64'));
  if (!written.ok) throw new Error(written.error || 'Could not save the vault key');
  cachedVaultKey = fresh;
  return cachedVaultKey;
}

/* ------------------------------------------------------------ files */

const teamFile = () => path.join(paths.profileDir(), 'team.json');
const vaultFile = () => path.join(paths.profileDir(), 'vault.json');

function readTeam() {
  try {
    const raw = JSON.parse(fs.readFileSync(teamFile(), 'utf8'));
    return { name: raw.name || '', peers: Array.isArray(raw.peers) ? raw.peers : [] };
  } catch (_) {
    return { name: '', peers: [] };
  }
}

function writeTeam(state) {
  fs.writeFileSync(teamFile(), JSON.stringify(state, null, 2));
  return state;
}

function readVault() {
  let blob;
  try {
    blob = JSON.parse(fs.readFileSync(vaultFile(), 'utf8'));
  } catch (_) {
    return { secrets: [] };
  }
  try {
    const json = tc.decryptAtRest(vaultKey(), blob);
    const parsed = JSON.parse(json);
    return { secrets: Array.isArray(parsed.secrets) ? parsed.secrets : [] };
  } catch (_) {
    // Never silently start a fresh vault over the top of one we cannot read —
    // that would turn a key problem into data loss.
    throw new Error('The vault could not be decrypted. Its key is missing or it belongs to another machine.');
  }
}

function writeVault(data) {
  fs.writeFileSync(vaultFile(), JSON.stringify(tc.encryptAtRest(vaultKey(), JSON.stringify(data)), null, 2), {
    mode: 0o600,
  });
  return data;
}

/* ------------------------------------------------------------ peers */

function shapePeer(p) {
  return {
    id: p.id,
    name: p.name,
    fingerprint: p.fingerprint,
    verified: !!p.verified,
    addedAt: p.addedAt,
    signPublic: p.signPublic,
    boxPublic: p.boxPublic,
  };
}

function listPeers() {
  return readTeam().peers.map(shapePeer);
}

/**
 * Records a teammate's public keys. Always lands unverified: the fingerprint
 * still has to be confirmed by a human over another channel before the peer can
 * be sent anything.
 */
function addPeer({ name, signPublic, boxPublic }) {
  const sign = Buffer.from(String(signPublic || ''), 'base64');
  const box = Buffer.from(String(boxPublic || ''), 'base64');
  if (sign.length !== 32 || box.length !== 32) throw new Error('That invite does not contain valid keys');

  const fingerprint = tc.fingerprint(sign, box);
  const mine = me();
  if (fingerprint === mine.fingerprint) throw new Error('That is this machine’s own identity');

  const state = readTeam();
  const existing = state.peers.find((p) => p.signPublic === sign.toString('base64'));
  if (existing) {
    // Same key, already known: update the label, keep the verification.
    existing.name = String(name || existing.name).slice(0, 60);
    writeTeam(state);
    return { peer: shapePeer(existing), changed: false };
  }

  // A known name arriving with different keys is the shape of an impersonation
  // attempt, so it is surfaced rather than quietly accepted alongside the old one.
  const sameName = state.peers.find((p) => p.name && p.name === name);

  const peer = {
    id: 'peer-' + crypto.randomBytes(5).toString('hex'),
    name: String(name || 'Teammate').slice(0, 60),
    signPublic: sign.toString('base64'),
    boxPublic: box.toString('base64'),
    fingerprint,
    verified: false,
    addedAt: new Date().toISOString(),
  };
  state.peers.push(peer);
  writeTeam(state);
  return {
    peer: shapePeer(peer),
    changed: true,
    warning: sameName
      ? `You already have a peer called "${peer.name}" with a different fingerprint (${sameName.fingerprint}). `
        + 'Confirm which one is genuine before sharing anything.'
      : null,
  };
}

/** Marks a peer verified, but only if the human retyped the fingerprint correctly. */
function verifyPeer(id, confirmedFingerprint) {
  const state = readTeam();
  const peer = state.peers.find((p) => p.id === id);
  if (!peer) throw new Error('Unknown peer');

  const typed = String(confirmedFingerprint || '').toUpperCase().replace(/[^0-9A-F]/g, '');
  const actual = peer.fingerprint.replace(/-/g, '');
  if (typed !== actual) {
    throw new Error('That fingerprint does not match. Check it with them again — do not guess.');
  }
  peer.verified = true;
  peer.verifiedAt = new Date().toISOString();
  writeTeam(state);
  return shapePeer(peer);
}

function removePeer(id) {
  const state = readTeam();
  state.peers = state.peers.filter((p) => p.id !== id);
  writeTeam(state);
  return { ok: true };
}

/* ------------------------------------------------------------ vault */

/** Secret metadata only — values never leave without being asked for by id. */
function listSecrets() {
  return readVault().secrets.map((s) => ({
    id: s.id,
    name: s.name,
    note: s.note || '',
    updatedAt: s.updatedAt,
    from: s.from || null,
  }));
}

function revealSecret(id) {
  const found = readVault().secrets.find((s) => s.id === id);
  if (!found) throw new Error('Unknown secret');
  return { id: found.id, name: found.name, value: found.value };
}

function saveSecret({ id, name, value, note }) {
  const label = String(name || '').trim();
  if (!label) throw new Error('Give the secret a name');
  if (typeof value !== 'string' || !value.length) throw new Error('The secret is empty');
  if (value.length > 64 * 1024) throw new Error('That secret is too large (64 KB limit)');

  const data = readVault();
  const now = new Date().toISOString();
  const existing = id && data.secrets.find((s) => s.id === id);
  if (existing) {
    Object.assign(existing, { name: label, value, note: String(note || ''), updatedAt: now });
  } else {
    data.secrets.push({
      id: 'sec-' + crypto.randomBytes(5).toString('hex'),
      name: label,
      value,
      note: String(note || ''),
      createdAt: now,
      updatedAt: now,
    });
  }
  writeVault(data);
  return listSecrets();
}

function removeSecret(id) {
  const data = readVault();
  data.secrets = data.secrets.filter((s) => s.id !== id);
  writeVault(data);
  return listSecrets();
}

/* ------------------------------------------------------------ sharing */

/**
 * Seals the chosen secrets for the chosen peers — one envelope per secret per
 * recipient, so no recipient learns anything about the others' copies.
 *
 * Unverified peers are refused outright. Sharing with a key nobody has checked
 * is the one mistake this whole design exists to prevent.
 */
function makeBundle({ secretIds, peerIds }) {
  const wantedSecrets = new Set(secretIds || []);
  const wantedPeers = new Set(peerIds || []);
  if (!wantedSecrets.size) throw new Error('Pick at least one secret to share');
  if (!wantedPeers.size) throw new Error('Pick at least one teammate');

  const state = readTeam();
  const peers = state.peers.filter((p) => wantedPeers.has(p.id));
  if (!peers.length) throw new Error('Unknown teammate');

  const unverified = peers.filter((p) => !p.verified);
  if (unverified.length) {
    throw new Error(`Verify ${unverified.map((p) => p.name).join(', ')} before sharing — `
      + 'compare the fingerprint with them directly first.');
  }

  const chosen = readVault().secrets.filter((s) => wantedSecrets.has(s.id));
  if (!chosen.length) throw new Error('Unknown secret');

  const id = identity();
  const mine = me();
  const envelopes = [];
  for (const peer of peers) {
    for (const secret of chosen) {
      envelopes.push({
        for: peer.fingerprint,
        name: secret.name,
        note: secret.note || '',
        envelope: tc.seal(id, Buffer.from(peer.boxPublic, 'base64'),
          JSON.stringify({ name: secret.name, value: secret.value, note: secret.note || '' })),
      });
    }
  }

  return {
    kind: BUNDLE_KIND,
    v: BUNDLE_VERSION,
    from: { name: mine.name, fingerprint: mine.fingerprint, signPublic: mine.signPublic, boxPublic: mine.boxPublic },
    createdAt: new Date().toISOString(),
    envelopes,
  };
}

/**
 * Opens a bundle addressed to this machine.
 *
 * The sender must already be a verified peer: a bundle carries its own claimed
 * public key, and believing that claim would let anyone hand over secrets under
 * any name they liked.
 */
function openBundle(bundle) {
  if (!bundle || bundle.kind !== BUNDLE_KIND) throw new Error('That is not a Hangar team bundle');
  if (bundle.v !== BUNDLE_VERSION) throw new Error(`Unsupported bundle version: ${bundle.v}`);
  if (!Array.isArray(bundle.envelopes) || !bundle.envelopes.length) throw new Error('That bundle is empty');

  const claimed = bundle.from || {};
  const state = readTeam();
  const peer = state.peers.find((p) => p.signPublic === claimed.signPublic);
  if (!peer) {
    throw new Error(`This bundle claims to be from ${claimed.name || 'someone'} `
      + `(${claimed.fingerprint || 'unknown fingerprint'}), who is not a peer yet. `
      + 'Add and verify them first.');
  }
  if (!peer.verified) {
    throw new Error(`${peer.name} is not verified yet. Confirm their fingerprint before trusting this bundle.`);
  }

  const id = identity();
  const data = readVault();
  const imported = [];
  const skipped = [];

  for (const item of bundle.envelopes) {
    let opened;
    try {
      opened = tc.open(id, item.envelope, Buffer.from(peer.signPublic, 'base64'));
    } catch (err) {
      // Envelopes for other recipients are expected in a multi-peer bundle.
      skipped.push({ name: item.name || 'unnamed', reason: err.message });
      continue;
    }

    let payload;
    try {
      payload = JSON.parse(opened.plaintext);
    } catch (_) {
      skipped.push({ name: item.name || 'unnamed', reason: 'Unreadable payload' });
      continue;
    }

    const now = new Date().toISOString();
    const existing = data.secrets.find((s) => s.name === payload.name && s.from === peer.name);
    if (existing) {
      Object.assign(existing, { value: payload.value, note: payload.note || '', updatedAt: now });
    } else {
      data.secrets.push({
        id: 'sec-' + crypto.randomBytes(5).toString('hex'),
        name: payload.name,
        value: payload.value,
        note: payload.note || '',
        from: peer.name,
        createdAt: now,
        updatedAt: now,
      });
    }
    imported.push(payload.name);
  }

  if (imported.length) writeVault(data);
  return { imported, skipped, from: peer.name, secrets: listSecrets() };
}

/** An invite is just this machine's public identity — nothing secret in it. */
function invite() {
  const mine = me();
  return { kind: 'hangar.team.invite', v: 1, ...mine };
}

/** Wipes the identity, its vault, and every peer. Irreversible on purpose. */
function reset() {
  secrets.deleteSecret(SERVICE, IDENTITY_ACCOUNT);
  secrets.deleteSecret(SERVICE, VAULTKEY_ACCOUNT);
  cachedIdentity = null;
  cachedVaultKey = null;
  try { fs.rmSync(vaultFile(), { force: true }); } catch (_) {}
  try { fs.rmSync(teamFile(), { force: true }); } catch (_) {}
  return { ok: true };
}

module.exports = {
  me, setName, invite, reset,
  listPeers, addPeer, verifyPeer, removePeer,
  listSecrets, revealSecret, saveSecret, removeSecret,
  makeBundle, openBundle,
};
