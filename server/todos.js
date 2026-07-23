'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const paths = require('./paths');

function fileFor(projectId) {
  return path.join(paths.todosDir(), `${projectId}.json`);
}

function load(projectId) {
  try {
    const raw = JSON.parse(fs.readFileSync(fileFor(projectId), 'utf8'));
    return Array.isArray(raw.items) ? raw.items : [];
  } catch (_) {
    return [];
  }
}

function save(projectId, items) {
  fs.mkdirSync(paths.todosDir(), { recursive: true });
  fs.writeFileSync(fileFor(projectId), JSON.stringify({ items }, null, 2));
  return items;
}

function nextId(items) {
  return items.reduce((max, t) => Math.max(max, Number(t.id) || 0), 0) + 1;
}

function add(projectId, text, priority) {
  const items = load(projectId);
  const item = {
    id: nextId(items),
    text: String(text || '').trim(),
    done: false,
    priority: !!priority,
    createdAt: new Date().toISOString(),
    doneAt: null,
  };
  if (!item.text) return { items, item: null };
  items.push(item);
  save(projectId, items);
  return { items, item };
}

function update(projectId, id, patch) {
  const items = load(projectId);
  const item = items.find((t) => String(t.id) === String(id));
  if (!item) return items;
  if (typeof patch.text === 'string') item.text = patch.text.trim() || item.text;
  if (typeof patch.done === 'boolean') {
    item.done = patch.done;
    item.doneAt = patch.done ? new Date().toISOString() : null;
  }
  if (typeof patch.priority === 'boolean') item.priority = patch.priority;
  return save(projectId, items);
}

function remove(projectId, id) {
  const items = load(projectId).filter((t) => String(t.id) !== String(id));
  return save(projectId, items);
}

function clearDone(projectId) {
  return save(projectId, load(projectId).filter((t) => !t.done));
}

/** Open-item counts for every project, for the sidebar badges. */
function counts(projectIds) {
  const out = {};
  for (const id of projectIds) {
    const items = load(id);
    out[id] = { open: items.filter((t) => !t.done).length, total: items.length };
  }
  return out;
}

function reorder(projectId, orderedIds) {
  const items = load(projectId);
  const byId = new Map(items.map((t) => [String(t.id), t]));
  const next = [];
  for (const id of orderedIds) {
    const item = byId.get(String(id));
    if (item) {
      next.push(item);
      byId.delete(String(id));
    }
  }
  for (const leftover of byId.values()) next.push(leftover);
  return save(projectId, next);
}

module.exports = { load, add, update, remove, clearDone, counts, reorder };
