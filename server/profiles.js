'use strict';

const fs = require('fs');
const path = require('path');

const paths = require('./paths');

function slug(name) {
  return String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40) || 'profile';
}

function countProjects(id) {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.projectsFile(id), 'utf8'));
    return Array.isArray(raw.projects) ? raw.projects.length : 0;
  } catch (_) {
    return 0;
  }
}

function list() {
  const index = paths.readIndex();
  return {
    active: index.active,
    profiles: index.profiles.map((p) => ({ ...p, projects: countProjects(p.id) })),
  };
}

function create(name, copyFromId) {
  const index = paths.readIndex();
  const label = String(name || '').trim() || 'New profile';
  let id = slug(label);
  let n = 2;
  while (index.profiles.some((p) => p.id === id)) id = `${slug(label)}-${n++}`;

  const dir = paths.profileDir(id);
  if (copyFromId) {
    const from = paths.profileDir(copyFromId);
    fs.cpSync(from, dir, { recursive: true, force: true });
  } else {
    fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify({ projects: [] }, null, 2));
  }

  index.profiles.push({ id, name: label, createdAt: new Date().toISOString() });
  paths.writeIndex(index);
  return { id, name: label };
}

function rename(id, name) {
  const index = paths.readIndex();
  const profile = index.profiles.find((p) => p.id === id);
  if (!profile) throw new Error('Unknown profile');
  profile.name = String(name || '').trim() || profile.name;
  paths.writeIndex(index);
  return profile;
}

function activate(id) {
  const index = paths.readIndex();
  if (!index.profiles.some((p) => p.id === id)) throw new Error('Unknown profile');
  index.active = id;
  paths.writeIndex(index);
  return index;
}

function remove(id) {
  const index = paths.readIndex();
  if (index.profiles.length <= 1) throw new Error('The last profile cannot be removed');
  if (!index.profiles.some((p) => p.id === id)) throw new Error('Unknown profile');

  index.profiles = index.profiles.filter((p) => p.id !== id);
  if (index.active === id) index.active = index.profiles[0].id;
  paths.writeIndex(index);

  // Keep the data on disk under a .removed suffix rather than deleting it.
  try {
    const dir = path.join(paths.PROFILES_DIR, id);
    if (fs.existsSync(dir)) fs.renameSync(dir, dir + '.removed-' + Date.now());
  } catch (_) {}
  return index;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

function readDirJson(dir) {
  const out = {};
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      out[name.replace(/\.json$/, '')] = readJson(path.join(dir, name), null);
    }
  } catch (_) {}
  return out;
}

/** A portable bundle another machine (or person) can import. */
function exportProfile(id) {
  const index = paths.readIndex();
  const profile = index.profiles.find((p) => p.id === id);
  if (!profile) throw new Error('Unknown profile');
  return {
    hangarProfile: 1,
    name: profile.name,
    exportedAt: new Date().toISOString(),
    projects: readJson(paths.projectsFile(id), { projects: [] }),
    todos: readDirJson(paths.todosDir(id)),
    clips: readDirJson(paths.clipsDir(id)),
  };
}

function importProfile(bundle, name) {
  if (!bundle || bundle.hangarProfile !== 1) {
    throw new Error('That file is not a Hangar profile export');
  }
  const { id } = create(name || bundle.name || 'Imported');
  const dir = paths.profileDir(id);

  fs.writeFileSync(
    path.join(dir, 'projects.json'),
    JSON.stringify(bundle.projects || { projects: [] }, null, 2)
  );
  for (const [key, sub] of [['todos', paths.todosDir(id)], ['clips', paths.clipsDir(id)]]) {
    const entries = bundle[key] || {};
    if (!Object.keys(entries).length) continue;
    fs.mkdirSync(sub, { recursive: true });
    for (const [file, data] of Object.entries(entries)) {
      fs.writeFileSync(path.join(sub, `${file}.json`), JSON.stringify(data, null, 2));
    }
  }
  return { id };
}

module.exports = { list, create, rename, activate, remove, exportProfile, importProfile };
