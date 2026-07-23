'use strict';

/**
 * Every piece of user data lives inside a profile, so several people (or
 * several contexts — work, client, personal) can share one machine without
 * seeing each other's projects, todos or clips.
 *
 *   ~/.hangar/profiles.json          index + which profile is active
 *   ~/.hangar/profiles/<id>/projects.json
 *   ~/.hangar/profiles/<id>/todos/
 *   ~/.hangar/profiles/<id>/clips/
 *   ~/.hangar/code-server/           shared editor profile (not per-profile)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME_DIR = path.join(os.homedir(), '.hangar');
const LEGACY_DEVDECK = path.join(os.homedir(), '.devdeck');
const PROFILES_FILE = path.join(HOME_DIR, 'profiles.json');
const PROFILES_DIR = path.join(HOME_DIR, 'profiles');

const DEFAULT_INDEX = {
  active: 'default',
  profiles: [{ id: 'default', name: 'Default', createdAt: new Date(0).toISOString() }],
};

function readIndex() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8'));
    if (!Array.isArray(raw.profiles) || !raw.profiles.length) return { ...DEFAULT_INDEX };
    if (!raw.profiles.some((p) => p.id === raw.active)) raw.active = raw.profiles[0].id;
    return raw;
  } catch (_) {
    return { ...DEFAULT_INDEX };
  }
}

function writeIndex(index) {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  fs.writeFileSync(PROFILES_FILE, JSON.stringify(index, null, 2));
  return index;
}

function activeId() {
  return readIndex().active;
}

function profileDir(id) {
  const dir = path.join(PROFILES_DIR, id || activeId());
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function projectsFile(id) {
  return path.join(profileDir(id), 'projects.json');
}

function todosDir(id) {
  return path.join(profileDir(id), 'todos');
}

function clipsDir(id) {
  return path.join(profileDir(id), 'clips');
}

function codeServerDir() {
  return path.join(HOME_DIR, 'code-server');
}

/* ------------------------------------------------------------ migrations */

/** The app used to be called DevDeck. */
function migrateFromDevDeck() {
  try {
    if (fs.existsSync(path.join(HOME_DIR, 'projects.json'))) return;
    if (fs.existsSync(PROFILES_FILE)) return;
    if (!fs.existsSync(path.join(LEGACY_DEVDECK, 'projects.json'))) return;
    fs.mkdirSync(HOME_DIR, { recursive: true });
    fs.cpSync(LEGACY_DEVDECK, HOME_DIR, { recursive: true, force: false, errorOnExist: false });
    console.log('[hangar] migrated ~/.devdeck -> ~/.hangar');
  } catch (err) {
    console.warn('[hangar] could not migrate ~/.devdeck:', err.message);
  }
}

/** Pre-profiles layout: data sat directly in ~/.hangar. Fold it into Default. */
function migrateIntoDefaultProfile() {
  try {
    const flatProjects = path.join(HOME_DIR, 'projects.json');
    if (!fs.existsSync(flatProjects)) return;
    if (fs.existsSync(projectsFile('default'))) return;

    const dir = profileDir('default');
    fs.renameSync(flatProjects, path.join(dir, 'projects.json'));
    for (const sub of ['todos', 'clips']) {
      const from = path.join(HOME_DIR, sub);
      if (fs.existsSync(from)) fs.renameSync(from, path.join(dir, sub));
    }
    console.log('[hangar] moved existing data into the Default profile');
  } catch (err) {
    console.warn('[hangar] could not create the Default profile:', err.message);
  }
}

function init() {
  fs.mkdirSync(HOME_DIR, { recursive: true });
  migrateFromDevDeck();
  migrateIntoDefaultProfile();
  if (!fs.existsSync(PROFILES_FILE)) writeIndex(DEFAULT_INDEX);
}

init();

module.exports = {
  HOME_DIR, PROFILES_DIR, PROFILES_FILE,
  readIndex, writeIndex, activeId, profileDir,
  projectsFile, todosDir, clipsDir, codeServerDir,
};
