'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const paths = require('./paths');
const shell = require('./shell');

const MAX_TEXT = 256 * 1024;

function fileFor(projectId) {
  return path.join(paths.clipsDir(), `${projectId}.json`);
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
  fs.mkdirSync(paths.clipsDir(), { recursive: true });
  fs.writeFileSync(fileFor(projectId), JSON.stringify({ items }, null, 2));
  return items;
}

function nextId(items) {
  return items.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1;
}

/** First non-empty line, trimmed — used when the clip has no label. */
function autoLabel(text) {
  const line = String(text).split('\n').find((l) => l.trim()) || '';
  return line.trim().slice(0, 60);
}

function add(projectId, text, label) {
  const items = load(projectId);
  const body = String(text || '').slice(0, MAX_TEXT);
  if (!body.trim()) return { items, item: null };
  const item = {
    id: nextId(items),
    label: (label || '').trim(),
    text: body,
    pinned: false,
    createdAt: new Date().toISOString(),
  };
  items.unshift(item); // newest first; pinned float above on render
  save(projectId, items);
  return { items, item };
}

function update(projectId, id, patch) {
  const items = load(projectId);
  const item = items.find((c) => String(c.id) === String(id));
  if (!item) return items;
  if (typeof patch.label === 'string') item.label = patch.label.trim();
  if (typeof patch.text === 'string' && patch.text.trim()) item.text = patch.text.slice(0, MAX_TEXT);
  if (typeof patch.pinned === 'boolean') item.pinned = patch.pinned;
  return save(projectId, items);
}

function remove(projectId, id) {
  return save(projectId, load(projectId).filter((c) => String(c.id) !== String(id)));
}

function counts(projectIds) {
  const out = {};
  for (const id of projectIds) out[id] = load(id).length;
  return out;
}

/* ------------------------------------------------------------ system clipboard */

function readSystem() {
  if (shell.isWindows) {
    const res = shell.powershell('Get-Clipboard -Raw');
    return res.status === 0 ? res.stdout.replace(/\r\n/g, '\n').replace(/\n$/, '') : '';
  }
  const res = spawnSync('pbpaste', { encoding: 'utf8', maxBuffer: MAX_TEXT * 2 });
  if (res.status !== 0) return '';
  return res.stdout || '';
}

function writeSystem(text) {
  if (shell.isWindows) {
    // Via stdin rather than an argument, so the text survives quotes and newlines.
    const res = shell.powershell('Set-Clipboard -Value ([Console]::In.ReadToEnd())', String(text));
    return res.status === 0;
  }
  const res = spawnSync('pbcopy', { input: String(text), encoding: 'utf8' });
  return res.status === 0;
}

module.exports = { load, add, update, remove, counts, readSystem, writeSystem, autoLabel };
