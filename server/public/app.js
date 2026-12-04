'use strict';

window.__hangarErrors = [];
window.addEventListener('error', (e) => window.__hangarErrors.push(String(e.message)));
window.addEventListener('unhandledrejection', (e) => window.__hangarErrors.push('promise: ' + String(e.reason)));

/* --------------------------------------------------------------- platform */

const IS_MAC = /mac/i.test((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform);

/**
 * The app's own shortcut modifier. On macOS that is ⌘, which leaves every Ctrl
 * combo to the terminal. Windows has no free single modifier — Ctrl belongs to
 * the terminal and plain Alt opens the menu bar — so the app takes Ctrl+Alt,
 * which keeps the whole keymap identical on both platforms.
 */
const MOD_LABEL = IS_MAC ? '⌘' : 'Ctrl+Alt+';
const SHIFT_LABEL = IS_MAC ? '⇧' : 'Shift+';
const FILE_MANAGER = IS_MAC ? 'Finder' : 'File Explorer';

/** Rewrites a shortcut written in macOS notation for the current platform. */
function keyHint(mac) {
  if (IS_MAC) return mac;
  return mac.replace(/⌘/g, MOD_LABEL).replace(/⇧/g, SHIFT_LABEL);
}

/**
 * The "…but in the other pane" qualifier. Alt is already part of the modifier
 * on Windows, so that platform uses Shift for it instead.
 */
function otherPane(e) {
  return IS_MAC ? e.altKey : e.shiftKey;
}

/**
 * Marks a field whose value arrived from somewhere other than the keyboard.
 * The ring is drawn on the wrapper because an <input> cannot host a pseudo
 * element, and fading a wrapper beats repainting the input's own border.
 */
function flashField(input) {
  const host = input.parentElement;
  if (!host) return;
  host.classList.remove('flash-ring');
  void host.offsetWidth; // restart it even if one is already playing
  host.classList.add('flash-ring');
  setTimeout(() => host.classList.remove('flash-ring'), 600);
}

/** True when the event carries the app modifier and nothing that outranks it. */
function hasMod(e) {
  if (IS_MAC) return e.metaKey && !e.ctrlKey;
  // AltGr reports as Ctrl+Alt on Windows; on layouts that have it, that is the
  // user typing a character, not reaching for a shortcut.
  return e.ctrlKey && e.altKey && !e.metaKey && !e.getModifierState('AltGraph');
}

/* --------------------------------------------------------------- clipboard */

/**
 * The system clipboard, preferring the browser API and falling back to the
 * backend.
 *
 * The fallback is not belt-and-braces: inside a packaged Electron window a
 * clipboard read is often refused outright, and there is no permission prompt
 * to fall back on. The backend reads it through the OS instead — the same path
 * the Clipboard tab already uses.
 */
async function clipboardWrite(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    try {
      await api('/api/clips/copy', { method: 'POST', body: { text } });
      return true;
    } catch (_) {
      return false;
    }
  }
}

async function clipboardRead() {
  try {
    const text = await navigator.clipboard.readText();
    if (text) return text;
  } catch (_) { /* fall through to the backend */ }
  try {
    return (await api('/api/clipboard')).text || '';
  } catch (_) {
    return '';
  }
}

/* --------------------------------------------------------------- helpers */

const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

async function api(path, opts) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer = null;
function toast(message, bad) {
  const node = $('#toast');
  node.textContent = message;
  node.className = bad ? 'bad' : '';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.add('hidden'), bad ? 6000 : 2600);
}

function humanSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)}${units[i]}`;
}

function tildePath(p) {
  const home = state.home;
  return home && p && p.startsWith(home) ? '~' + p.slice(home.length) : p || '';
}

function parentRel(rel) {
  if (!rel || rel === '.' || rel === '') return '.';
  return rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.';
}

const ANSI = {
  red: '#e06c75', green: '#4ec9a4', yellow: '#e0a458', magenta: '#c678dd', cyan: '#56b6c2',
  brightRed: '#ef8b93', brightGreen: '#77dcbb', brightYellow: '#f0c07a',
  brightMagenta: '#d79bea', brightCyan: '#7ecfd9',
};

// Terminal colours per theme — xterm takes a JS object, so it can't read the
// CSS variables and needs its own copy that stays in sync.
const TERM_THEMES = {
  slate: {
    background: '#14161b', foreground: '#d7dce5', cursor: '#6aa9ff', selectionBackground: '#2f3a4d',
    black: '#20242c', blue: '#6aa9ff', white: '#c6ccd6',
    brightBlack: '#5a626f', brightBlue: '#8dbcff', brightWhite: '#f0f3f8', ...ANSI,
  },
  grey: {
    background: '#1a1a1c', foreground: '#dcdcdf', cursor: '#a7b0bd', selectionBackground: '#3a3b3f',
    black: '#2a2b2e', blue: '#9aa7bd', white: '#c4c5c9',
    brightBlack: '#63646a', brightBlue: '#b6c0d0', brightWhite: '#eeeef0', ...ANSI,
  },
  light: {
    background: '#f4f5f5', foreground: '#23262b', cursor: '#3f74c4', selectionBackground: '#c9dcf6',
    black: '#3a3d42', blue: '#3f74c4', white: '#4a4d52',
    brightBlack: '#8b919a', brightBlue: '#2f66bd', brightWhite: '#23262b',
    red: '#c24a52', green: '#2f9c7a', yellow: '#b9791f', magenta: '#9a52c6', cyan: '#2f8fa0',
    brightRed: '#d05a62', brightGreen: '#37a888', brightYellow: '#c98a2f',
    brightMagenta: '#a962d6', brightCyan: '#3f9fb0',
  },
};

const THEMES = [
  { id: 'slate', label: 'Slate (blue)' },
  { id: 'grey', label: 'Grey' },
  { id: 'glass', label: 'Glass (futuristic)' },
  { id: 'midnight', label: 'Midnight' },
  { id: 'nord', label: 'Nord' },
  { id: 'dracula', label: 'Dracula' },
  { id: 'solarized', label: 'Solarized Dark' },
  { id: 'gruvbox', label: 'Gruvbox' },
  { id: 'forest', label: 'Forest' },
  { id: 'rose', label: 'Rose' },
  { id: 'mono', label: 'Mono' },
  { id: 'coffee', label: 'Coffee' },
  { id: 'paper', label: 'Solarized Light' },
  { id: 'light', label: 'Light grey' },
];

/**
 * For themes without a hand-tuned terminal palette, derive one from the CSS
 * variables now in effect — keeps the terminal in step with any theme.
 */
function derivedTermTheme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => (cs.getPropertyValue(name) || '').trim() || fallback;
  const fg = v('--text', '#d7dce5');
  return {
    background: v('--term-bg', '#14161b'),
    foreground: fg,
    cursor: v('--accent', '#6aa9ff'),
    selectionBackground: v('--panel-2', '#2f3a4d'),
    black: v('--bg-sink', '#20242c'), blue: v('--accent', '#6aa9ff'), white: v('--muted', '#c6ccd6'),
    brightBlack: v('--dim', '#5a626f'), brightBlue: v('--accent', '#8dbcff'), brightWhite: fg,
    red: v('--bad', '#e06c75'), green: v('--good', '#4ec9a4'), yellow: v('--warn', '#e0a458'),
    magenta: '#c678dd', cyan: '#56b6c2',
    brightRed: v('--bad', '#ef8b93'), brightGreen: v('--good', '#77dcbb'), brightYellow: v('--warn', '#f0c07a'),
    brightMagenta: '#d79bea', brightCyan: '#7ecfd9',
  };
}

function currentThemeId() {
  return localStorage.getItem('hangar.theme') || 'slate';
}

function termTheme() {
  return TERM_THEMES[currentThemeId()] || derivedTermTheme();
}

function applyTheme(id) {
  const theme = THEMES.some((t) => t.id === id) ? id : 'slate';
  localStorage.setItem('hangar.theme', theme);
  // 'slate' is the bare :root default, so it carries no attribute.
  if (theme === 'slate') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.dataset.theme = theme;
  // Re-colour every live terminal.
  const t = termTheme();
  for (const entry of state.terms.values()) {
    try { entry.term.options.theme = t; } catch (_) {}
  }
}

const ICONS = {
  code: 'm9 18-6-6 6-6M15 6l6 6-6 6',
  terminal: 'm4 17 6-5-6-5M12 19h8',
  claude: 'M12 2.5 14 9l6.5 3-6.5 3-2 6.5-2-6.5L3.5 12 10 9z',
  run: 'M7 4.5 19 12 7 19.5z',
  deploy: 'M12 20V6m0 0-5.5 5.5M12 6l5.5 5.5M5 21h14',
  git: 'M6.5 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M6.5 15.5v-7M6.5 8.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M17.5 11.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5M17.5 11.5c0 4.5-5 3-5 6.5',
  files: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  todo: 'm3 7 2.5 2.5L10 5M3 17l2.5 2.5L10 15M13 8h8M13 18h8',
  cpanel: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M3.5 12h17M12 3c2.6 2.8 2.6 15.2 0 18M12 3c-2.6 2.8-2.6 15.2 0 18',
  ftp: 'M7 20V5m0 0L3.5 8.5M7 5l3.5 3.5M17 4v15m0 0 3.5-3.5M17 19l-3.5-3.5',
  pods: 'M12 2.8 20 7.2v9.6l-8 4.4-8-4.4V7.2zM4 7.2l8 4.5 8-4.5M12 11.7v9.5',
  hosting: 'M4 4.5h16v6H4zM4 13.5h16v6H4zM7.5 7.5h.01M7.5 16.5h.01M11 7.5h5M11 16.5h5',
  settings: 'M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4M19.3 12c0-.5-.06-1-.16-1.46l2-1.55-2-3.46-2.36.95a7.4 7.4 0 0 0-2.53-1.46L13.9 2.5h-4l-.35 2.52a7.4 7.4 0 0 0-2.53 1.46L4.66 5.53l-2 3.46 2 1.55a7.6 7.6 0 0 0 0 2.92l-2 1.55 2 3.46 2.36-.95a7.4 7.4 0 0 0 2.53 1.46l.35 2.52h4l.35-2.52a7.4 7.4 0 0 0 2.53-1.46l2.36.95 2-3.46-2-1.55c.1-.47.16-.96.16-1.46Z',
};

const TABS = [
  { id: 'code', label: 'Editor' },
  { id: 'terminal', label: 'Terminal' },
  { id: 'claude', label: 'Claude' },
  { id: 'run', label: 'Run' },
  { id: 'git', label: 'Git' },
  { id: 'deploy', label: 'Deploy' },
  { id: 'files', label: 'Files' },
  { id: 'todo', label: 'Todo' },
  { id: 'cpanel', label: 'cPanel' },
  { id: 'ftp', label: 'FTP' },
  // After FTP on purpose: ⌘1…⌘9 address TABS by position, so new tabs go last.
  { id: 'pods', label: 'Pods' },
  { id: 'hosting', label: 'Hosting' },
  { id: 'settings', label: 'Settings' },
];

/** Tabs the current project actually needs, decided by what's on disk. */
function tabsFor(projectId) {
  const meta = state.meta[projectId];
  if (!meta) return TABS.map((t) => t.id);
  return TABS.filter((t) => meta.tabs[t.id]).map((t) => t.id);
}

function tabVisible(tabId) {
  return tabsFor(state.activeId).includes(tabId);
}

function svgIcon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name] || '');
  svg.appendChild(path);
  return svg;
}

/* --------------------------------------------------------------- state */

const state = {
  projects: [],
  claude: { models: [], versions: [] },
  codeServer: null,
  sessions: {},
  todoCounts: {},
  ftpSaved: {},
  home: '',
  devRoot: '',
  activeId: null,
  activeTab: 'code',
  split: localStorage.getItem('hangar.split') === '1',
  slotA: localStorage.getItem('hangar.slotA') || 'code',
  slotB: localStorage.getItem('hangar.slotB') || 'terminal',
  focusedSlot: 'a',
  splitPos: Number(localStorage.getItem('hangar.splitPos')) || 55,
  filter: '',
  collapsed: localStorage.getItem('hangar.collapsed') === '1',
  terms: new Map(),
  codeHosts: new Map(),
  cpanelHosts: new Map(),
  files: { rel: '.', hidden: false },
  todo: { items: [], showDone: true },
  clips: { items: [], collapsed: localStorage.getItem('hangar.clipsCollapsed') === '1' },
  clipCounts: {},
  profiles: { active: 'default', profiles: [] },
  meta: {},
  git: { status: null, selected: null, staged: false },
  run: { tasks: [], activeId: null },
  deploy: { jobId: null, timer: null },
  pods: { info: null, status: null, projectId: null, selected: null, timer: null, jobId: null, justInstalled: null },
  cpanel: { activeIndex: 0 },
  hosting: { projectId: null, view: 'overview', data: null, status: null, db: null, dbTab: 'tables', table: null, offset: 0, order: null, dir: 'asc', sql: '', jobId: null },
  ftp: { localRel: '.', remoteRel: '.', localSel: new Set(), remoteSel: new Set(), localItems: [], remoteItems: [], busy: false },
};

/* --------------------------------------------------------------- boot */

async function boot() {
  relabelChrome();
  applyTheme(currentThemeId());
  renderTabBar();
  await refreshState();
  wireUi();
  applyCollapsed();
  applySplit();

  const remembered = localStorage.getItem('hangar.activeId');
  if (remembered && state.projects.some((p) => p.id === remembered)) selectProject(remembered);
  else if (state.projects.length) selectProject(state.projects[0].id);
  else renderEmpty();

  setInterval(pollBackground, 4000);
}

/**
 * index.html is written in macOS notation because that is where Hangar started.
 * Rewrite the handful of fixed labels for whatever platform is actually running.
 */
function relabelChrome() {
  if (IS_MAC) return;
  for (const node of document.querySelectorAll('[title]')) node.title = keyHint(node.title);
  const palette = $('#btn-palette');
  if (palette) palette.textContent = keyHint('⌘K');
  const reveal = $('#btn-finder');
  if (reveal) reveal.title = `Reveal in ${FILE_MANAGER}`;
}

async function refreshState() {
  const data = await api('/api/state');
  state.projects = data.projects;
  state.claude = data.claude;
  state.codeServer = data.codeServer;
  state.home = data.home;
  state.devRoot = data.devRoot;
  state.configFile = data.configFile;
  state.sessions = data.sessions || {};
  state.meta = data.meta || {};
  state.todoCounts = data.todoCounts || {};
  state.clipCounts = data.clipCounts || {};
  state.profiles = data.profiles || { active: 'default', profiles: [] };
  renderProfileButton();
  state.ftpSaved = data.ftpSaved || {};
  renderSidebar();
  renderCodeServerPill();
  fillClaudeSelectors();
}

async function pollBackground() {
  try {
    const was = state.codeServer && state.codeServer.state;
    state.codeServer = await api('/api/codeserver');
    if (state.codeServer.state !== was) {
      renderCodeServerPill();
      if (state.codeServer.state === 'running') refreshCodeHost(state.activeId, true);
    }
  } catch (_) {}
}

/* --------------------------------------------------------------- chrome */

function renderTabBar() {
  const bar = $('#tabs');
  bar.innerHTML = '';
  const allowed = tabsFor(state.activeId);
  for (const tab of TABS.filter((t) => allowed.includes(t.id))) {
    const btn = el('button', 'tab');
    btn.dataset.tab = tab.id;
    btn.title = tab.label;
    btn.appendChild(svgIcon(tab.id));
    btn.appendChild(el('span', 'tab-label', tab.label));
    // Alt-click sends a tab to the other pane without moving the focus.
    btn.onclick = (e) => showTab(tab.id, e.altKey ? otherSlot() : state.focusedSlot);
    bar.appendChild(btn);
  }
}

function otherSlot() {
  return state.focusedSlot === 'a' ? 'b' : 'a';
}

function slotTab(slot) {
  return slot === 'a' ? state.slotA : state.slotB;
}

function setSlotTab(slot, tabId) {
  if (slot === 'a') state.slotA = tabId;
  else state.slotB = tabId;
  localStorage.setItem('hangar.slotA', state.slotA);
  localStorage.setItem('hangar.slotB', state.slotB);
}

function applySplit() {
  const panes = $('#panes');
  panes.classList.toggle('split', state.split);
  panes.style.setProperty('--split', state.splitPos + '%');
  $('#split-divider').classList.toggle('hidden', !state.split);
  $('#btn-swap').classList.toggle('hidden', !state.split);
  $('#btn-split').style.color = state.split ? 'var(--accent)' : '';
  refitTerminals();
}

function refitTerminals() {
  setTimeout(() => {
    for (const entry of state.terms.values()) {
      if (entry.host.classList.contains('active')) {
        try {
          entry.fit.fit();
          if (entry.ws.readyState === 1) {
            entry.ws.send(JSON.stringify({ type: 'resize', cols: entry.term.cols, rows: entry.term.rows }));
          }
        } catch (_) {}
      }
    }
  }, 60);
}

function toggleSplit() {
  state.split = !state.split;
  localStorage.setItem('hangar.split', state.split ? '1' : '0');
  if (state.split && state.slotB === state.slotA) {
    setSlotTab('b', TABS.find((t) => t.id !== state.slotA).id);
  }
  applySplit();
  showTab(slotTab(state.focusedSlot), state.focusedSlot);
}

function swapSlots() {
  const a = state.slotA;
  setSlotTab('a', state.slotB);
  setSlotTab('b', a);
  showTab(slotTab(state.focusedSlot), state.focusedSlot);
}

/** Small status dots on the tab icons: live sessions, open todos. */
function renderTabDots() {
  const p = activeProject();
  document.querySelectorAll('.tab .tab-dot').forEach((d) => d.remove());
  if (!p) return;

  const add = (tabId, cls) => {
    const btn = document.querySelector(`.tab[data-tab="${tabId}"]`);
    if (btn && !btn.querySelector('.tab-dot')) btn.appendChild(el('span', 'tab-dot ' + cls));
  };
  if (sessionLive(p.id, 'terminal')) add('terminal', '');
  if (sessionLive(p.id, 'claude')) add('claude', 'claude');
  const counts = state.todoCounts[p.id];
  if (counts && counts.open > 0) add('todo', 'warn');
  if ((state.run.tasks || []).some((t) => t.running)) add('run', '');
  if (state.git.status && state.git.status.files.length) add('git', 'warn');
}

function applyCollapsed() {
  $('#app').classList.toggle('collapsed', state.collapsed);
  $('#btn-collapse').textContent = state.collapsed ? '»' : '«';
  for (const entry of state.terms.values()) {
    setTimeout(() => { try { entry.fit.fit(); } catch (_) {} }, 160);
  }
}

function sessionLive(projectId, kind) {
  const key = `${projectId}:${kind}`;
  const local = state.terms.get(key);
  if (local) return !local.exited;
  const remote = state.sessions && state.sessions[key];
  return !!(remote && remote.alive);
}

function renderSidebar() {
  const list = $('#project-list');
  list.innerHTML = '';
  const needle = state.filter.toLowerCase();
  const shown = state.projects.filter((p) => !needle || p.name.toLowerCase().includes(needle));

  if (!shown.length) {
    list.appendChild(el('div', 'preview-empty', state.projects.length ? 'No match' : 'No projects'));
    return;
  }

  for (const p of shown) {
    const row = el('div', 'project-item'
      + (p.id === state.activeId ? ' active' : '')
      + (p.id === state.justAdded ? ' just-added' : ''));
    row.appendChild(el('span', 'p-initial', p.name.slice(0, 2).toUpperCase()));
    row.appendChild(el('span', 'p-name', p.name));

    const counts = state.todoCounts[p.id];
    if (counts && counts.open > 0) {
      row.appendChild(el('span', 'p-badge has', String(counts.open)));
    }

    const dots = el('div', 'p-dots');
    dots.appendChild(el('span', 'dot term' + (sessionLive(p.id, 'terminal') ? ' on' : '')));
    dots.appendChild(el('span', 'dot claude' + (sessionLive(p.id, 'claude') ? ' on' : '')));
    row.appendChild(dots);

    row.title = `${p.name} — ${tildePath(p.path)}`;
    row.onclick = () => selectProject(p.id);
    row.oncontextmenu = (e) => { e.preventDefault(); selectProject(p.id); showTab('settings'); };
    list.appendChild(row);
  }
  renderTabDots();
}

function renderCodeServerPill() {
  const pill = $('#cs-status');
  const cs = state.codeServer || {};
  pill.className = 'pill ' + (cs.state === 'running' ? 'ok' : cs.state === 'stopped' ? '' : 'bad');
  pill.textContent = state.collapsed ? 'cs' : 'code-server: ' + (cs.state || '?');
  pill.title = cs.error || cs.url || '';
  pill.style.cursor = cs.state === 'running' ? 'default' : 'pointer';
  pill.onclick = async () => {
    if (cs.state === 'running') return;
    pill.textContent = 'starting…';
    state.codeServer = await api('/api/codeserver/start', { method: 'POST' });
    renderCodeServerPill();
    if (state.codeServer.state === 'running') refreshCodeHost(state.activeId, true);
  };
}

/* --------------------------------------------------------------- project + tabs */

function activeProject() {
  return state.projects.find((p) => p.id === state.activeId) || null;
}

function selectProject(id) {
  state.activeId = id;
  localStorage.setItem('hangar.activeId', id);
  const p = activeProject();
  $('#empty-state').classList.remove('active');
  $('#crumb-name').textContent = p ? p.name : 'No project';
  $('#crumb-name').title = p ? tildePath(p.path) : '';

  state.files.rel = '.';
  state.ftp = { localRel: '.', remoteRel: '.', localSel: new Set(), remoteSel: new Set(), localItems: [], remoteItems: [], busy: false };
  state.cpanel.activeIndex = 0;
  state.git = { status: null, selected: null, staged: false };
  state.run = { tasks: [], activeId: null };

  // The tab set changes per project; fall back to the editor if a slot points
  // at a tab this project doesn't have.
  renderTabBar();
  const allowed = tabsFor(id);
  if (!allowed.includes(state.slotA)) setSlotTab('a', 'code');
  if (state.split && !allowed.includes(state.slotB)) {
    setSlotTab('b', allowed.find((t) => t !== state.slotA) || 'terminal');
  }

  renderSidebar();
  loadClaudePrefs();
  loadClips();
  showTab(slotTab(state.focusedSlot), state.focusedSlot, true);
}

function renderEmpty() {
  $('#empty-state').classList.add('active');
  document.querySelectorAll('.pane').forEach((n) => n.classList.remove('active'));
}

function showTab(tab, slot, force) {
  const p = activeProject();
  state.activeTab = tab;
  if (!p) return renderEmpty();

  const target = state.split ? (slot || state.focusedSlot) : 'a';
  const before = { a: state.slotA, b: state.slotB };

  if (state.split) {
    const other = target === 'a' ? 'b' : 'a';
    // The same tab can't live in both panes — asking for it just swaps them.
    if (slotTab(other) === tab) setSlotTab(other, slotTab(target));
  }
  setSlotTab(target, tab);
  state.focusedSlot = target;

  renderPanes();

  if (force || before.a !== state.slotA) activateTab(state.slotA);
  if (state.split && (force || before.b !== state.slotB)) activateTab(state.slotB);
}

/** Loads whatever the tab needs. Safe to call again; cheap when already warm. */
function activateTab(tab) {
  const p = activeProject();
  if (!p) return;
  if (tab === 'code') refreshCodeHost(p.id);
  if (tab === 'terminal') ensureTerminal(p, 'terminal');
  if (tab === 'claude') showClaudePane(p);
  if (tab === 'run') loadRunTasks();
  if (tab === 'git') loadGitStatus();
  if (tab === 'deploy') showDeploy(p);
  if (tab === 'pods') showPods(p);
  if (tab === 'hosting') showHosting(p);
  if (tab === 'files') loadFiles(state.files.rel);
  if (tab === 'todo') loadTodos();
  if (tab === 'cpanel') showCpanel(p);
  if (tab === 'ftp') showFtp(p);
  if (tab === 'settings') renderSettings();
  refitTerminals();
}

function renderPanes() {
  $('#empty-state').classList.remove('active');
  const a = state.slotA;
  const b = state.split ? state.slotB : null;

  document.querySelectorAll('.pane').forEach((n) => {
    const id = n.dataset.pane;
    const isA = id === a;
    const isB = !!b && id === b;
    n.classList.remove('slot-a', 'slot-b', 'focused');
    n.classList.toggle('active', isA || isB);
    if (isA) n.classList.add('slot-a');
    if (isB) n.classList.add('slot-b');
    if (state.split && ((state.focusedSlot === 'a' && isA) || (state.focusedSlot === 'b' && isB))) {
      n.classList.add('focused');
    }
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    const id = btn.dataset.tab;
    const isA = id === a;
    const isB = !!b && id === b;
    btn.querySelectorAll('.tab-slot').forEach((s) => s.remove());
    btn.classList.toggle('active', isA || isB);
    btn.classList.toggle('focused', state.split && ((state.focusedSlot === 'a' && isA) || (state.focusedSlot === 'b' && isB)));
    if (state.split && (isA || isB)) btn.appendChild(el('span', 'tab-slot', isA ? 'A' : 'B'));
  });

  renderTabDots();
}

/* --------------------------------------------------------------- editor */

function refreshCodeHost(projectId, force) {
  const p = state.projects.find((x) => x.id === projectId);
  const stack = $('#code-hosts');
  if (!p) return;

  const cs = state.codeServer || {};
  stack.querySelectorAll('.host').forEach((h) => h.classList.remove('active'));

  if (cs.state !== 'running') {
    let notice = stack.querySelector('.cs-notice');
    if (!notice) {
      notice = el('div', 'host cs-notice');
      const box = el('div', 'empty active');
      box.appendChild(el('h1', null, 'Editor not running'));
      const msg = el('p', null, cs.error || 'code-server has not started yet.');
      box.appendChild(msg);
      const btn = el('button', 'primary-btn', 'Start code-server');
      btn.onclick = async () => {
        msg.textContent = 'Starting…';
        state.codeServer = await api('/api/codeserver/start', { method: 'POST' });
        renderCodeServerPill();
        refreshCodeHost(projectId, true);
      };
      box.appendChild(btn);
      notice.appendChild(box);
      stack.appendChild(notice);
    }
    notice.classList.add('active');
    return;
  }

  const notice = stack.querySelector('.cs-notice');
  if (notice) notice.remove();

  let host = state.codeHosts.get(p.id);
  if (host && force) {
    host.remove();
    state.codeHosts.delete(p.id);
    host = null;
  }
  if (!host) {
    host = el('div', 'host');
    const frame = document.createElement('iframe');
    frame.src = `${cs.url}?folder=${encodeURIComponent(p.path)}`;
    frame.allow = 'clipboard-read; clipboard-write';
    host.appendChild(frame);
    stack.appendChild(host);
    state.codeHosts.set(p.id, host);
  }
  host.classList.add('active');
}

/* --------------------------------------------------------------- terminals */

function termKey(id, kind) { return `${id}:${kind}`; }

function ensureTerminal(project, kind, launch, restart) {
  const key = termKey(project.id, kind);
  const stack = $(kind === 'claude' ? '#claude-hosts' : '#terminal-hosts');
  stack.querySelectorAll('.host').forEach((h) => h.classList.remove('active'));

  let entry = state.terms.get(key);
  if (entry && !restart) {
    entry.host.classList.add('active');
    requestAnimationFrame(() => { entry.fit.fit(); entry.term.focus(); });
    return entry;
  }
  if (entry && restart) {
    try { entry.ws.close(); } catch (_) {}
    entry.term.dispose();
    entry.host.remove();
    state.terms.delete(key);
  }

  const host = el('div', 'host term-host active');
  stack.appendChild(host);

  const term = new Terminal({
    theme: termTheme(),
    fontFamily: '"SF Mono", ui-monospace, Menlo, monospace',
    fontSize: 12.5,
    lineHeight: 1.25,
    cursorBlink: true,
    scrollback: 10000,
    allowProposedApi: true,
    allowTransparency: true, // lets the Glass theme's translucent term bg show
    // Left false so Option+e still types é/à/œ; turning it on hijacks Option
    // for Meta and breaks accented input.
    macOptionIsMeta: false,
    rightClickSelectsWord: true,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  try { term.loadAddon(new WebLinksAddon.WebLinksAddon()); } catch (_) {}

  /*
   * Copy and paste, which xterm does not bind for you.
   *
   * Ctrl+C cannot be copy in a terminal — it is how you interrupt what is
   * running — so Windows and Linux use Ctrl+Shift+C/V, the same as Windows
   * Terminal and GNOME Terminal. macOS keeps ⌘C/⌘V, since ⌘ is free there.
   *
   * Returning false tells xterm to leave the key alone, so nothing reaches the
   * shell as input.
   */
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown') return true;

    /*
     * Ctrl+Insert / Shift+Insert as well, because Chromium claims Ctrl+Shift+C
     * for inspect-element and can take it before the page ever sees it. The
     * Insert pair is the older Windows terminal binding and nothing competes
     * for it.
     */
    if (!IS_MAC && e.key === 'Insert' && (e.ctrlKey || e.shiftKey) && !e.altKey) {
      if (e.ctrlKey) {
        const selection = term.getSelection();
        if (!selection) return false;
        e.preventDefault();
        clipboardWrite(selection).then((ok) => {
          if (ok) term.clearSelection();
          else toast('Could not reach the clipboard', true);
        });
        return false;
      }
      e.preventDefault();
      clipboardRead().then((text) => { if (text) term.paste(text); });
      return false;
    }

    const combo = IS_MAC ? (e.metaKey && !e.ctrlKey && !e.altKey) : (e.ctrlKey && e.shiftKey && !e.altKey);
    if (!combo) return true;

    const key = e.key.toLowerCase();
    if (key === 'c') {
      const selection = term.getSelection();
      // With nothing selected, ⌘C has nothing to copy and Ctrl+Shift+C is not
      // an interrupt — either way, do nothing rather than send a stray byte.
      if (!selection) return false;
      e.preventDefault();
      clipboardWrite(selection).then((ok) => {
        if (ok) term.clearSelection();
        else toast('Could not reach the clipboard', true);
      });
      return false;
    }
    if (key === 'v') {
      e.preventDefault();
      // term.paste() rather than writing the bytes ourselves: it applies
      // bracketed-paste mode, which is what stops an editor from treating a
      // pasted newline as "run this".
      clipboardRead().then((text) => { if (text) term.paste(text); });
      return false;
    }
    return true;
  });

  term.open(host);
  fit.fit();

  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws?project=${encodeURIComponent(project.id)}&kind=${kind}`);

  entry = { term, fit, ws, host, kind, projectId: project.id };
  state.terms.set(key, entry);

  ws.onopen = () => ws.send(JSON.stringify({
    type: 'attach', cols: term.cols, rows: term.rows, launch, restart: !!restart,
  }));

  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === 'attached') {
      if (msg.replay) term.write(msg.replay);
      renderSidebar();
      syncClaudeBar();
    } else if (msg.type === 'data') {
      term.write(msg.data);
    } else if (msg.type === 'exit') {
      term.writeln(`\r\n\x1b[90m[process exited${msg.exitCode != null ? ' — code ' + msg.exitCode : ''}]\x1b[0m`);
      entry.exited = true;
      renderSidebar();
      syncClaudeBar();
    } else if (msg.type === 'error') {
      term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`);
    }
  };

  ws.onclose = () => { entry.closed = true; };
  term.onData((data) => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'input', data })); });

  const ro = new ResizeObserver(() => {
    if (!host.classList.contains('active')) return;
    try {
      fit.fit();
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    } catch (_) {}
  });
  ro.observe(host);

  requestAnimationFrame(() => { fit.fit(); term.focus(); });
  renderSidebar();
  return entry;
}

/* --------------------------------------------------------------- claude */

function fillClaudeSelectors() {
  const modelSel = $('#claude-model');
  const verSel = $('#claude-version');
  const effortSel = $('#claude-effort');
  const permSel = $('#claude-perm');
  if (modelSel.options.length && verSel.options.length && effortSel.options.length && permSel.options.length) return;
  modelSel.innerHTML = '';
  verSel.innerHTML = '';
  effortSel.innerHTML = '';
  permSel.innerHTML = '';
  for (const m of state.claude.models || []) modelSel.appendChild(new Option(m.label, m.id));
  for (const v of state.claude.versions || []) verSel.appendChild(new Option(v.label, v.id));
  for (const e of state.claude.efforts || []) effortSel.appendChild(new Option(e.label, e.id));
  for (const m of state.claude.permissionModes || []) permSel.appendChild(new Option(m.label, m.id));
}

/** "Permissions: plan mode" → "plan mode", for messages and the running badge. */
function permissionLabel(mode) {
  const m = (state.claude.permissionModes || []).find((x) => x.id === mode);
  return m ? m.label.replace(/^Permissions:\s*/, '') : mode;
}

/**
 * Start Claude in this project's terminal with a given permission mode. The
 * mode becomes the project's default, like every other launcher choice. A live
 * session is restarted — after asking, since that ends the conversation.
 */
async function startClaudeWithMode(mode) {
  const p = activeProject();
  if (!p) return;
  const label = permissionLabel(mode);
  if (mode === 'bypassPermissions' && !confirm(
    `Start Claude with permissions bypassed in ${p.name}?\n\n`
    + 'Claude will run every command and edit any file without asking first. '
    + 'Only do this in a project you trust, ideally one under version control.'
  )) return;
  const entry = state.terms.get(termKey(p.id, 'claude'));
  const live = (entry && !entry.exited) || (!entry && sessionLive(p.id, 'claude'));
  if (live && !confirm(
    `Restart Claude in ${label}?\n\nThe running session ends. Tick "continue" in the Claude bar to pick the conversation back up.`
  )) return;
  showTab('claude');
  fillClaudeSelectors();
  p.claude = { ...(p.claude || {}), permissionMode: mode };
  $('#claude-perm').value = mode;
  await startClaude(true);
  toast(`Claude started in ${label}`);
}

function loadClaudePrefs() {
  const p = activeProject();
  if (!p) return;
  const c = p.claude || {};
  $('#claude-model').value = c.model || 'default';
  $('#claude-model-custom').value = c.customModel || '';
  $('#claude-model-custom').classList.toggle('hidden', $('#claude-model').value !== 'custom');
  $('#claude-effort').value = c.effort || 'default';
  $('#claude-perm').value = c.permissionMode || 'default';
  $('#claude-version').value = c.version || 'installed';
  $('#claude-custom').value = c.customVersion || '';
  $('#claude-custom').classList.toggle('hidden', $('#claude-version').value !== 'custom');
  $('#claude-resume').checked = !!c.resume;
}

function showClaudePane(project) {
  const stack = $('#claude-hosts');
  stack.querySelectorAll('.host').forEach((h) => h.classList.remove('active'));
  if (state.terms.get(termKey(project.id, 'claude')) || sessionLive(project.id, 'claude')) {
    hideClaudeHint();
    ensureTerminal(project, 'claude');
  } else {
    showClaudeHint();
  }
  syncClaudeBar();
}

function showClaudeHint() {
  const stack = $('#claude-hosts');
  let hint = stack.querySelector('.claude-hint');
  if (!hint) {
    hint = el('div', 'host claude-hint');
    const box = el('div', 'empty active');
    box.appendChild(el('h1', null, 'Claude is not running here'));
    box.appendChild(el('p', null, 'Pick a model and version above, then press Start. The session keeps running while you work in other projects.'));
    hint.appendChild(box);
    stack.appendChild(hint);
  }
  hint.classList.add('active');
}

function hideClaudeHint() {
  const hint = $('#claude-hosts').querySelector('.claude-hint');
  if (hint) hint.classList.remove('active');
}

function syncClaudeBar() {
  const p = activeProject();
  if (!p) return;
  const entry = state.terms.get(termKey(p.id, 'claude'));
  const running = (entry && !entry.exited) || (!entry && sessionLive(p.id, 'claude'));
  const badge = $('#claude-running');
  badge.classList.toggle('hidden', !running);
  if (running) {
    const c = p.claude || {};
    const mode = c.permissionMode && c.permissionMode !== 'default' ? ' · ' + permissionLabel(c.permissionMode) : '';
    badge.textContent = `running · ${c.model || 'default'}${c.version && c.version !== 'installed' ? ' · ' + c.version : ''}${mode}`;
    badge.className = 'pill ok';
  }
  $('#claude-start').textContent = running ? 'Focus' : 'Start';
  renderTabDots();
}

function currentLaunch() {
  const p = activeProject();
  return {
    model: $('#claude-model').value,
    customModel: $('#claude-model-custom').value.trim(),
    effort: $('#claude-effort').value,
    version: $('#claude-version').value,
    customVersion: $('#claude-custom').value.trim(),
    resume: $('#claude-resume').checked,
    permissionMode: $('#claude-perm').value || (p && p.claude && p.claude.permissionMode) || 'default',
    // Set in Settings; carried through so the launcher bar doesn't drop them.
    extraArgs: (p && p.claude && p.claude.extraArgs) || '',
  };
}

async function persistClaudePrefs() {
  const p = activeProject();
  if (!p) return;
  p.claude = currentLaunch();
  await api('/api/projects', { method: 'POST', body: { projects: state.projects } });
}

async function startClaude(restart) {
  const p = activeProject();
  if (!p) return;
  await persistClaudePrefs();
  const entry = state.terms.get(termKey(p.id, 'claude'));
  if (entry && !entry.exited && !restart) {
    entry.host.classList.add('active');
    entry.term.focus();
    return;
  }
  hideClaudeHint();
  ensureTerminal(p, 'claude', currentLaunch(), true);
  syncClaudeBar();
}

/* --------------------------------------------------------------- files */

async function loadFiles(rel) {
  const p = activeProject();
  if (!p) return;
  state.files.rel = rel || '.';
  const list = $('#file-list');
  list.innerHTML = '';
  let data;
  try {
    data = await api(`/api/files?id=${encodeURIComponent(p.id)}&rel=${encodeURIComponent(state.files.rel)}&hidden=${state.files.hidden ? 1 : 0}`);
  } catch (err) {
    list.appendChild(el('div', 'preview-empty', err.message));
    return;
  }
  $('#files-crumb').textContent = data.rel || p.name;
  $('#files-up').disabled = !data.rel;

  for (const item of data.items) {
    const row = el('div', 'file-row' + (item.dir ? ' is-dir' : '') + (item.skip ? ' skip' : ''));
    row.appendChild(el('span', 'fname', (item.dir ? '📁 ' : '📄 ') + item.name));
    if (!item.dir) row.appendChild(el('span', 'fsize', humanSize(item.size)));
    row.onclick = () => {
      if (item.dir) return loadFiles(item.rel);
      list.querySelectorAll('.file-row').forEach((r) => r.classList.remove('active'));
      row.classList.add('active');
      previewFile(item);
    };
    row.ondblclick = () => api('/api/reveal', { method: 'POST', body: { id: p.id, rel: item.rel } });
    list.appendChild(row);
  }
}

async function previewFile(item) {
  const p = activeProject();
  const box = $('#file-preview');
  box.innerHTML = '';
  const head = el('div', 'preview-head');
  head.appendChild(el('strong', null, item.name));
  head.appendChild(el('span', null, humanSize(item.size)));
  const revealBtn = el('button', 'ghost-btn', 'Reveal');
  revealBtn.onclick = () => api('/api/reveal', { method: 'POST', body: { id: p.id, rel: item.rel } });
  head.appendChild(revealBtn);
  box.appendChild(head);

  try {
    const data = await api(`/api/file?id=${encodeURIComponent(p.id)}&rel=${encodeURIComponent(item.rel)}`);
    if (data.tooLarge) box.appendChild(el('div', 'preview-note', `File is ${humanSize(data.size)} — too large to preview.`));
    else if (data.binary) box.appendChild(el('div', 'preview-note', 'Binary file.'));
    else box.appendChild(el('pre', null, data.content));
  } catch (err) {
    box.appendChild(el('div', 'preview-note', err.message));
  }
}

/* --------------------------------------------------------------- todo */

async function loadTodos() {
  const p = activeProject();
  if (!p) return;
  try {
    const data = await api(`/api/todos?id=${encodeURIComponent(p.id)}`);
    state.todo.items = data.items;
    renderTodos();
  } catch (err) {
    toast(err.message, true);
  }
}

function renderTodos() {
  const p = activeProject();
  const list = $('#todo-list');
  list.innerHTML = '';
  const items = state.todo.items;
  const open = items.filter((t) => !t.done).length;

  state.todoCounts[p.id] = { open, total: items.length };
  $('#todo-count').textContent = `${open} open · ${items.length} total`;
  renderSidebar();

  const visible = state.todo.showDone ? items : items.filter((t) => !t.done);
  if (!visible.length) {
    list.appendChild(el('div', 'todo-empty', items.length ? 'Nothing left to show.' : 'No tasks yet — add the first one above.'));
    return;
  }

  // Starred first, then open before done, otherwise insertion order.
  const sorted = [...visible].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.priority !== b.priority) return a.priority ? -1 : 1;
    return 0;
  });

  for (const item of sorted) {
    const row = el('div', 'todo-row' + (item.done ? ' done' : '') + (item.priority && !item.done ? ' starred' : ''));

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = item.done;
    box.onchange = () => patchTodo(item.id, { done: box.checked });
    row.appendChild(box);

    const text = el('div', 'todo-text', item.text);
    text.title = 'Double-click to edit';
    text.ondblclick = () => {
      text.contentEditable = 'true';
      text.focus();
      document.execCommand('selectAll', false, null);
    };
    const commit = () => {
      text.contentEditable = 'false';
      const next = text.textContent.trim();
      if (next && next !== item.text) patchTodo(item.id, { text: next });
      else text.textContent = item.text;
    };
    text.onblur = commit;
    text.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); text.blur(); }
      if (e.key === 'Escape') { text.textContent = item.text; text.blur(); }
    };
    row.appendChild(text);

    if (item.createdAt) {
      const d = new Date(item.createdAt);
      row.appendChild(el('span', 'todo-date', `${d.getMonth() + 1}/${d.getDate()}`));
    }

    const star = el('button', 'todo-star' + (item.priority ? ' on' : ''), item.priority ? '★' : '☆');
    star.title = 'Priority';
    star.onclick = () => patchTodo(item.id, { priority: !item.priority });
    row.appendChild(star);

    const del = el('button', 'todo-del', '✕');
    del.title = 'Delete';
    del.onclick = async () => {
      const data = await api(`/api/todos/${item.id}?id=${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      state.todo.items = data.items;
      renderTodos();
    };
    row.appendChild(del);

    list.appendChild(row);
  }
  renderTabDots();
}

async function patchTodo(todoId, patch) {
  const p = activeProject();
  try {
    const data = await api(`/api/todos/${todoId}`, { method: 'PATCH', body: { id: p.id, ...patch } });
    state.todo.items = data.items;
    renderTodos();
  } catch (err) {
    toast(err.message, true);
  }
}

async function addTodo() {
  const p = activeProject();
  const input = $('#todo-input');
  const text = input.value.trim();
  if (!p || !text) return;
  try {
    const data = await api('/api/todos', { method: 'POST', body: { id: p.id, text } });
    state.todo.items = data.items;
    input.value = '';
    renderTodos();
  } catch (err) {
    toast(err.message, true);
  }
}

/* --------------------------------------------------------------- run */

async function loadRunTasks() {
  const p = activeProject();
  if (!p) return;
  try {
    const data = await api(`/api/run/tasks?id=${encodeURIComponent(p.id)}`);
    state.run.tasks = data.tasks;
    if (!state.run.activeId || !data.tasks.some((t) => t.id === state.run.activeId)) {
      const running = data.tasks.find((t) => t.running);
      state.run.activeId = (running || data.tasks[0] || {}).id || null;
    }
    renderRunBar();
    showRunTask();
  } catch (err) {
    toast(err.message, true);
  }
}

function activeRunTask() {
  return state.run.tasks.find((t) => t.id === state.run.activeId) || null;
}

function renderRunBar() {
  const strip = $('#run-tasks');
  strip.innerHTML = '';
  for (const task of state.run.tasks) {
    const btn = el('button', 'subtab' + (task.id === state.run.activeId ? ' active' : ''));
    btn.appendChild(document.createTextNode(task.label));
    if (task.running) btn.appendChild(el('span', 'st-dot'));
    btn.title = task.command;
    btn.onclick = () => {
      state.run.activeId = task.id;
      renderRunBar();
      showRunTask();
    };
    strip.appendChild(btn);
  }

  const task = activeRunTask();
  const url = task && task.url;
  $('#run-url').classList.toggle('hidden', !url);
  $('#run-open').classList.toggle('hidden', !url);
  if (url) $('#run-url').textContent = url;
  $('#run-start').textContent = task && task.running ? 'Restart' : 'Start';
  $('#run-stop').disabled = !(task && task.running);
}

function showRunTask() {
  const p = activeProject();
  const task = activeRunTask();
  const stack = $('#run-hosts');
  stack.querySelectorAll('.host').forEach((h) => h.classList.remove('active'));

  if (!task) {
    let hint = stack.querySelector('.run-hint');
    if (!hint) {
      hint = el('div', 'host run-hint');
      const box = el('div', 'empty active');
      box.appendChild(el('h1', null, 'Nothing to run here'));
      box.appendChild(el('p', null, 'No package.json scripts, artisan or compose file was found. Add your own command in Settings → Run commands.'));
      hint.appendChild(box);
      stack.appendChild(hint);
    }
    hint.classList.add('active');
    return;
  }
  const hint = stack.querySelector('.run-hint');
  if (hint) hint.classList.remove('active');

  const kind = `run:${task.id}`;
  const existing = state.terms.get(termKey(p.id, kind));
  if (existing) {
    existing.host.classList.add('active');
    requestAnimationFrame(() => { existing.fit.fit(); });
  } else if (task.running) {
    ensureTerminal(p, kind);
  } else {
    let idle = stack.querySelector('.run-idle');
    if (!idle) {
      idle = el('div', 'host run-idle');
      const box = el('div', 'empty active');
      box.appendChild(el('h1', null, 'Not running'));
      box.appendChild(el('p', null, 'Press Start to run this command. It keeps going while you work elsewhere.'));
      idle.appendChild(box);
      stack.appendChild(idle);
    }
    idle.classList.add('active');
  }
}

async function startRunTask(restart) {
  const p = activeProject();
  const task = activeRunTask();
  if (!p || !task) return;
  const idle = $('#run-hosts').querySelector('.run-idle');
  if (idle) idle.classList.remove('active');
  ensureTerminal(p, `run:${task.id}`, null, !!restart || task.running);
  setTimeout(loadRunTasks, 1500);
  setTimeout(loadRunTasks, 5000); // give the server time to announce its URL
}

async function stopRunTask() {
  const p = activeProject();
  const task = activeRunTask();
  if (!p || !task) return;
  try {
    await api('/api/run/stop', { method: 'POST', body: { id: p.id, taskId: task.id } });
    const entry = state.terms.get(termKey(p.id, `run:${task.id}`));
    if (entry) {
      try { entry.ws.close(); } catch (_) {}
      entry.term.dispose();
      entry.host.remove();
      state.terms.delete(termKey(p.id, `run:${task.id}`));
    }
    await loadRunTasks();
    toast('Stopped');
  } catch (err) {
    toast(err.message, true);
  }
}

/* --------------------------------------------------------------- deploy */

function deployTargetLabel(p) {
  const d = p.deploy || {};
  const type = d.type || (p.ftp && p.ftp.host ? 'ftp' : '');
  if (type === 'ftp') {
    const f = p.ftp || {};
    if (!f.host) return { text: 'FTP not configured', bad: true };
    const src = d.sourceDir && d.sourceDir !== '.' ? d.sourceDir : './';
    return { text: `${src} → ${f.protocol}://${f.host}${d.remoteDir && d.remoteDir !== '.' ? '/' + d.remoteDir.replace(/^\//, '') : ''}` };
  }
  if (type === 'cpod') {
    const server = p.cpod && p.cpod.server;
    if (!server) return { text: 'cpod: link a server in the Pods tab', bad: true };
    let host = server;
    try { host = new URL(server).host; } catch (_) {}
    return { text: `pod → ${host}` + (d.buildCommand ? ` (after ${d.buildCommand})` : '') };
  }
  if (type === 'git') return { text: 'git push' + (d.buildCommand ? ` (after ${d.buildCommand})` : '') };
  if (type === 'command') return { text: d.command || 'no command set', bad: !d.command };
  return { text: 'Not configured — set a target in Settings', bad: true };
}

function showDeploy(project) {
  const target = deployTargetLabel(project);
  const pill = $('#deploy-target');
  pill.textContent = target.text;
  pill.className = 'pill ' + (target.bad ? 'bad' : 'ok');
  const isFtp = (project.deploy?.type || (project.ftp?.host ? 'ftp' : '')) === 'ftp';
  $('#deploy-delete').parentElement.classList.toggle('hidden', !isFtp);
  loadDeployHistory();
}

async function loadDeployHistory() {
  const p = activeProject();
  if (!p) return;
  const box = $('#deploy-history');
  box.innerHTML = '';
  try {
    const data = await api(`/api/deploy/history?id=${encodeURIComponent(p.id)}`);
    if (!data.items.length) {
      box.appendChild(el('div', null, 'No deploys yet.'));
      return;
    }
    for (const item of data.items.slice(0, 8)) {
      const row = el('div', 'dh ' + (item.status === 'done' ? 'ok' : item.status === 'failed' ? 'failed' : ''));
      const when = new Date(item.at);
      row.appendChild(el('span', null, when.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
      row.appendChild(el('b', null, item.status));
      row.appendChild(el('span', null, item.type));
      const s = item.stats || {};
      row.appendChild(el('span', null, `${s.done || 0} sent${s.skip ? `, ${s.skip} unchanged` : ''}${s.failed ? `, ${s.failed} failed` : ''}${s.deleted ? `, ${s.deleted} deleted` : ''}`));
      row.appendChild(el('span', null, `${item.seconds}s`));
      box.appendChild(row);
    }
  } catch (err) {
    box.appendChild(el('div', null, err.message));
  }
}

async function startDeploy(dryRun) {
  const p = activeProject();
  if (!p) return;
  const deleteExtra = $('#deploy-delete').checked;

  if (!dryRun) {
    const target = deployTargetLabel(p);
    let warning = `Deploy ${p.name}?\n\n${target.text}`;
    if (deleteExtra) warning += '\n\nRemote files that no longer exist locally WILL BE DELETED.';
    if (!confirm(warning)) return;
  }

  $('#deploy-files').innerHTML = '';
  $('#deploy-log').innerHTML = '';
  $('#deploy-stats').classList.add('hidden');

  try {
    const { jobId } = await api('/api/deploy/run', { method: 'POST', body: { id: p.id, dryRun, deleteExtra } });
    state.deploy.jobId = jobId;
    $('#deploy-cancel').classList.remove('hidden');
    $('#deploy-go').disabled = true;
    $('#deploy-dry').disabled = true;
    pollDeploy();
  } catch (err) {
    toast(err.message, true);
  }
}

async function pollDeploy() {
  const p = activeProject();
  const jobId = state.deploy.jobId;
  if (!p || !jobId) return;
  let job;
  try {
    job = await api(`/api/deploy/job?jobId=${encodeURIComponent(jobId)}&id=${encodeURIComponent(p.id)}`);
  } catch (err) {
    return toast(err.message, true);
  }
  renderDeployJob(job);

  if (job.status === 'running') {
    state.deploy.timer = setTimeout(pollDeploy, 700);
  } else {
    state.deploy.jobId = null;
    $('#deploy-cancel').classList.add('hidden');
    $('#deploy-go').disabled = false;
    $('#deploy-dry').disabled = false;
    loadDeployHistory();
    toast(job.dryRun
      ? `Dry run: ${job.stats.upload} to send, ${job.stats.skip} unchanged`
      : job.status === 'done'
        ? (job.result && job.result.urls && job.result.urls[0] ? `Deployed — ${job.result.urls[0]}` : `Deployed — ${job.stats.done} file(s)`)
        : `Deploy ${job.status}${job.error ? ': ' + job.error : ''}`,
      job.status === 'failed');
  }
}

function renderDeployJob(job) {
  const stats = $('#deploy-stats');
  stats.classList.remove('hidden');
  stats.textContent = job.dryRun
    ? `plan: ${job.stats.upload} to send · ${job.stats.skip} unchanged`
    : `${job.stats.done}/${job.stats.upload} sent${job.stats.failed ? ` · ${job.stats.failed} failed` : ''}${job.stats.skip ? ` · ${job.stats.skip} unchanged` : ''}`;
  stats.className = 'pill ' + (job.status === 'failed' ? 'bad' : job.status === 'done' ? 'ok' : '');

  const list = $('#deploy-files');
  list.innerHTML = '';
  const shown = job.files.filter((f) => f.action !== 'skip').slice(0, 400);
  if (!shown.length && job.files.length) {
    list.appendChild(el('div', 'clips-empty', 'Everything is already up to date.'));
  }
  for (const file of shown) {
    const row = el('div', 'file-row dep-row ' + file.status);
    row.appendChild(el('span', 'dep-act ' + file.action, file.action));
    row.appendChild(el('span', 'fname', file.rel));
    row.title = `${file.reason}${file.error ? ' — ' + file.error : ''}`;
    if (file.size) row.appendChild(el('span', 'fsize', humanSize(file.size)));
    list.appendChild(row);
  }

  const logBox = $('#deploy-log');
  logBox.innerHTML = '';
  for (const line of job.log) {
    let cls = 'dline';
    if (line.startsWith('!')) cls += ' err';
    else if (line.startsWith('↑') || line.startsWith('-')) cls += ' up';
    else if (line.startsWith('$')) cls += ' cmd';
    logBox.appendChild(el('div', cls, line));
  }
  logBox.scrollTop = logBox.scrollHeight;
}

/* --------------------------------------------------------------- pods (cpod on cPanel) */

/*
 * The Pods tab links a project to cpod running on a cPanel account: one
 * "Setup Node.js App" slot hosting many Node apps. From here the project is
 * deployed as a pod and every pod on that account can be managed.
 */

function podsShown() {
  return state.slotA === 'pods' || (state.split && state.slotB === 'pods');
}

function podsApiBase() {
  const p = activeProject();
  return `/api/cpod/${encodeURIComponent(p.id)}`;
}

function podsCall(method, path, body) {
  return api(`${podsApiBase()}/call`, { method: 'POST', body: { method, path, body } });
}

function replaceProject(updated) {
  if (!updated) return;
  const idx = state.projects.findIndex((x) => x.id === updated.id);
  if (idx !== -1) state.projects[idx] = updated;
}

function podManifestName(info) {
  const m = info && info.manifest;
  if (!m) return '';
  return (m.manifest && m.manifest.name) || (m.raw && m.raw.name) || '';
}

/** "/blog" → https://host/blog/, "a.com" → https://a.com/, "a.com/x" → https://a.com/x/ */
function podRouteUrl(route, origin) {
  const proto = origin && origin.startsWith('https') ? 'https:' : 'http:';
  if (route.startsWith('/')) return origin ? origin + (route === '/' ? '/' : route + '/') : null;
  if (route.startsWith('*.')) return null;
  return `${proto}//${route.replace(/\/+$/, '')}/`;
}

function openUrl(url) {
  if (url) api('/api/open-external', { method: 'POST', body: { url } }).catch((e) => toast(e.message, true));
}

async function showPods(project) {
  clearTimeout(state.pods.timer);
  const body = $('#pods-body');
  let info;
  try {
    info = await api(`/api/cpod/${encodeURIComponent(project.id)}`);
  } catch (err) {
    body.innerHTML = '';
    body.appendChild(el('div', 'pods-card', err.message));
    return;
  }
  const current = activeProject();
  if (!current || current.id !== project.id) return;
  if (state.pods.projectId !== project.id) state.pods.selected = null;
  state.pods.info = info;
  state.pods.projectId = project.id;

  const linked = !!(info.server && info.connected);
  const pill = $('#pods-server');
  let host = '';
  try { host = info.origin ? new URL(info.origin).host : ''; } catch (_) {}
  pill.textContent = host || 'not linked';
  pill.className = 'pill ' + (linked ? 'ok' : info.server ? 'bad' : '');
  pill.title = info.server ? info.admin : 'This project is not linked to a cpod server';
  $('#pods-meta').textContent = '';
  for (const id of ['#pods-refresh', '#pods-dashboard', '#pods-deploy']) $(id).classList.toggle('hidden', !linked);
  syncPodsDeployButton();

  if (!linked) return renderPodsSetup(project, info);
  renderPodsLinked(project, info);
  await refreshPods();
}

function syncPodsDeployButton() {
  const info = state.pods.info;
  const ok = !!(info && info.manifest && info.manifest.valid);
  const btn = $('#pods-deploy');
  btn.disabled = !ok || !!state.pods.jobId;
  btn.title = ok ? 'Pack this project and deploy it as a pod' : 'Create a valid pod.json first';
}

/* --- not linked yet ------------------------------------------------------- */

function installSteps(remoteDir, server) {
  let host = 'your domain';
  try { host = new URL(server).host; } catch (_) {}
  const ol = el('ol', 'pods-steps');
  const step = (parts) => {
    const li = el('li');
    for (const part of parts) li.appendChild(typeof part === 'string' ? document.createTextNode(part) : part);
    ol.appendChild(li);
  };
  step(['In cPanel open ', el('b', null, 'Setup Node.js App'), ' → ', el('b', null, 'Create Application'), '.']);
  step(['Node.js version ', el('b', null, '20 or newer'), ', application mode ', el('b', null, 'Production'), '.']);
  step(['Application root ', el('code', null, remoteDir || 'cpod'), ', application URL ', el('code', null, host), ' (its root, not a sub-path), startup file ', el('code', null, 'app.js'), '.']);
  step([el('b', null, 'Create'), ' it. There is nothing to npm-install — cpod has no dependencies. If it was already running, ', el('b', null, 'Restart'), ' it so it picks up the new token.']);
  step(['Come back here and press ', el('b', null, 'Test connection'), '.']);
  return ol;
}

function renderPodsSetup(project, info) {
  const body = $('#pods-body');
  body.innerHTML = '';

  const intro = el('div', 'pods-card');
  intro.appendChild(el('div', 'card-head')).appendChild(el('h3', null, 'Run this app on your cPanel hosting'));
  intro.appendChild(el('p', null,
    'cpod turns one cPanel "Setup Node.js App" slot into a home for many Node apps. Each app becomes a pod with its own route, '
    + 'data folder, secrets and logs; idle pods sleep and wake on the next request. Link this project once, then deploy and manage it from here.'));
  body.appendChild(intro);

  const grid = el('div', 'pods-setup');

  // Connect to a cpod that is already running.
  const conn = el('div', 'pods-card');
  conn.appendChild(el('div', 'card-head')).appendChild(el('h3', null, 'Connect an existing cpod'));
  conn.appendChild(el('p', null, 'cpod is already running on the account? Enter its URL and admin token (the contents of var/token on the server, or CPOD_TOKEN).'));
  const urlF = field('Server URL', 'url', info.server, 'https://apps.example.com');
  const tokF = field('Admin token', 'password', '', info.server ? 'leave empty to reuse the saved token' : 'paste the token');
  conn.append(urlF, tokF);
  const connActs = el('div', 'actions');
  const connBtn = el('button', 'primary-btn', 'Test connection');
  connBtn.onclick = async () => {
    connBtn.disabled = true;
    connBtn.textContent = 'Connecting…';
    try {
      const res = await api(`${podsApiBase()}/connect`, {
        method: 'POST',
        body: { server: urlF.querySelector('input').value, token: tokF.querySelector('input').value },
      });
      replaceProject(res.project);
      toast(`Connected — cpod ${res.status.version}, ${res.status.pods.length} pod(s)`);
      await refreshState();
      renderTabBar();
      renderPanes();
      showPods(activeProject());
    } catch (err) {
      toast(err.message, true);
    } finally {
      connBtn.disabled = false;
      connBtn.textContent = 'Test connection';
    }
  };
  connActs.appendChild(connBtn);
  conn.appendChild(connActs);
  grid.appendChild(conn);

  // A zip to upload in cPanel's File Manager — needs neither FTP nor an API token.
  const pkg = el('div', 'pods-card');
  pkg.appendChild(el('div', 'card-head')).appendChild(el('h3', null, 'Upload a package (no FTP, no API token)'));
  pkg.appendChild(el('p', null, 'Hangar makes cpod.zip with a fresh admin token inside and keeps a copy of the token, so connecting afterwards is one click.'));
  const pUrl = field('Address the Node app will answer on', 'url', info.server, 'https://apps.example.com');
  const pDir = field('Folder in your home', 'text', 'cpod', 'cpod');
  pkg.append(pUrl, pDir);
  const pActs = el('div', 'actions');
  const pBtn = el('button', 'primary-btn', 'Download cpod.zip');
  const pDone = el('div', 'hidden');
  pBtn.onclick = async () => {
    const server = pUrl.querySelector('input').value.trim();
    if (!server) return toast('Enter the address the app will answer on', true);
    if (info.connected && info.server === server.replace(/\/+$/, '')
      && !confirm('A new package has a new admin token. The cpod already running there keeps its old one until you extract this package over it and restart the app. Continue?')) return;
    pBtn.disabled = true;
    try {
      const res = await api(`${podsApiBase()}/package`, { method: 'POST', body: { server, dir: pDir.querySelector('input').value } });
      replaceProject(res.project);
      pDone.classList.remove('hidden');
      pDone.innerHTML = '';
      pDone.appendChild(el('p', 'hint', `Saved ${res.file} (${humanSize(res.size)}) — it is selected in ${FILE_MANAGER}.`));
      const ol = el('ol', 'pods-steps');
      const step = (parts) => {
        const li = el('li');
        for (const part of parts) li.appendChild(typeof part === 'string' ? document.createTextNode(part) : part);
        ol.appendChild(li);
      };
      step(['cPanel » ', el('b', null, 'File Manager'), ': open your home folder, ', el('b', null, 'Upload'), ' the zip, then right-click it » ', el('b', null, 'Extract'), '.']);
      step(['cPanel » ', el('b', null, 'Setup Node.js App'), ' » Create: Node ', el('b', null, '20+'), ', root ', el('code', null, res.dir), ', URL ', el('code', null, new URL(res.server).host), ', startup file ', el('code', null, 'app.js'), '.']);
      step(['Press ', el('b', null, 'Test connection'), ' below — the token is already saved.']);
      pDone.appendChild(ol);
      const test = el('button', 'primary-btn', 'Test connection');
      test.onclick = async () => {
        test.disabled = true;
        try {
          const r = await api(`${podsApiBase()}/connect`, { method: 'POST', body: { server: res.server } });
          replaceProject(r.project);
          toast(`Connected — cpod ${r.status.version}, ${r.status.pods.length} pod(s)`);
          await refreshState();
          renderTabBar();
          renderPanes();
          showPods(activeProject());
        } catch (err) {
          toast(`${err.message} — is the Node.js app created and started?`, true);
        } finally {
          test.disabled = false;
        }
      };
      pDone.appendChild(el('div', 'actions')).appendChild(test);
      toast('cpod.zip is ready');
    } catch (err) {
      toast(err.message, true);
    } finally {
      pBtn.disabled = false;
    }
  };
  pActs.appendChild(pBtn);
  pkg.appendChild(pActs);
  pkg.appendChild(pDone);
  grid.appendChild(pkg);

  // Install it over the project's FTP connection.
  const inst = el('div', 'pods-card');
  inst.appendChild(el('div', 'card-head')).appendChild(el('h3', null, 'Install cpod on this account'));
  if (!info.ftp) {
    inst.appendChild(el('p', null, 'Hangar uploads cpod with this project\'s FTP / SFTP connection. Add one in Settings first (host, user, password).'));
    const go = el('button', 'ghost-btn', 'Open Settings');
    go.onclick = () => showTab('settings');
    inst.appendChild(el('div', 'actions')).appendChild(go);
  } else {
    inst.appendChild(el('p', null, 'Uploads cpod (about 100 KB, no dependencies) with a fresh admin token, and links this project to it.'));
    const sUrl = field('Public URL the Node app will answer on', 'url', info.server, 'https://apps.example.com');
    const dirF = field('Folder on the server (from the FTP root)', 'text', 'cpod', 'cpod');
    inst.append(sUrl, dirF);
    const instActs = el('div', 'actions');
    const instBtn = el('button', 'primary-btn', 'Upload cpod');
    instBtn.onclick = async () => {
      const server = sUrl.querySelector('input').value.trim();
      const remoteDir = dirF.querySelector('input').value.trim() || 'cpod';
      if (!server) return toast('Enter the URL the app will answer on', true);
      if (!confirm(`Upload cpod to "${remoteDir}" over FTP and generate a new admin token?\n\nAn existing cpod in that folder is overwritten (its pods and data in var/ are kept).`)) return;
      instBtn.disabled = true;
      instBtn.textContent = 'Uploading…';
      try {
        const res = await api(`${podsApiBase()}/install`, { method: 'POST', body: { server, remoteDir } });
        replaceProject(res.project);
        toast(`Uploaded ${res.files} files — now create the app in cPanel`);
        state.pods.justInstalled = { server: res.server, remoteDir: res.remoteDir };
        await refreshState();
        renderTabBar();
        renderPanes();
        showPods(activeProject());
      } catch (err) {
        toast(err.message, true);
      } finally {
        instBtn.disabled = false;
        instBtn.textContent = 'Upload cpod';
      }
    };
    instActs.appendChild(instBtn);
    inst.appendChild(instActs);
    inst.appendChild(el('p', 'hint', 'Then, in cPanel:'));
    inst.appendChild(installSteps(dirF.querySelector('input').value, info.server));
  }
  grid.appendChild(inst);
  body.appendChild(grid);
}

/* --- linked ----------------------------------------------------------------- */

function renderPodsLinked(project, info) {
  const body = $('#pods-body');
  body.innerHTML = '';

  const offline = el('div', 'pods-card hidden');
  offline.id = 'pods-offline';
  body.appendChild(offline);

  body.appendChild(renderPodManifestCard(project, info));

  const dep = el('div', 'pods-card' + (state.pods.jobId ? '' : ' hidden'));
  dep.id = 'pods-deploy-card';
  const depHead = dep.appendChild(el('div', 'card-head'));
  depHead.appendChild(el('h3', null, 'Deploy'));
  depHead.appendChild(el('span', 'spacer'));
  const depPill = el('span', 'pill', '');
  depPill.id = 'pods-deploy-status';
  depHead.appendChild(depPill);
  const depLog = el('pre', 'pods-logs pods-deploylog');
  depLog.id = 'pods-deploy-log';
  dep.appendChild(depLog);
  const urls = el('div', 'pods-urls');
  urls.id = 'pods-deploy-urls';
  dep.appendChild(urls);
  body.appendChild(dep);

  const list = el('div', 'pods-card');
  const listHead = list.appendChild(el('div', 'card-head'));
  listHead.appendChild(el('h3', null, 'Pods on this server'));
  const table = el('table', 'pods-table');
  table.id = 'pods-table';
  list.appendChild(table);
  body.appendChild(list);

  const detail = el('div', 'pods-card hidden');
  detail.id = 'pods-detail-card';
  const grid = detail.appendChild(el('div', 'pods-detail'));
  const left = grid.appendChild(el('div'));
  const lh = left.appendChild(el('div', 'card-head'));
  const lt = el('h3', null, 'Logs');
  lt.id = 'pods-logs-title';
  lh.appendChild(lt);
  lh.appendChild(el('span', 'spacer'));
  const closeBtn = el('button', 'ghost-btn', 'Close');
  closeBtn.onclick = () => {
    state.pods.selected = null;
    detail.classList.add('hidden');
    refreshPods();
  };
  lh.appendChild(closeBtn);
  const logs = el('pre', 'pods-logs');
  logs.id = 'pods-logs';
  left.appendChild(logs);
  const right = grid.appendChild(el('div'));
  right.appendChild(el('div', 'card-head')).appendChild(el('h3', null, 'Secrets'));
  const sec = el('div');
  sec.id = 'pods-secrets';
  right.appendChild(sec);
  body.appendChild(detail);

  const foot = el('div', 'actions');
  foot.appendChild(el('span', 'hint', `Linked to ${info.admin} · the admin token is kept in your OS credential store.`));
  const unlink = el('button', 'ghost-btn', 'Unlink');
  unlink.onclick = async () => {
    if (!confirm(`Unlink ${project.name} from ${info.admin}?\n\nNothing on the server changes; the pod keeps running.`)) return;
    try {
      const res = await api(`${podsApiBase()}/disconnect`, { method: 'POST', body: {} });
      replaceProject(res.project);
      await refreshState();
      showPods(activeProject());
    } catch (err) {
      toast(err.message, true);
    }
  };
  foot.appendChild(unlink);
  body.appendChild(foot);

  if (state.pods.selected) selectPod(state.pods.selected);
}

const IDLE_CHOICES = [
  [0, 'Always on'],
  [300, 'Sleep after 5 min idle'],
  [600, 'Sleep after 10 min idle'],
  [1800, 'Sleep after 30 min idle'],
  [3600, 'Sleep after 1 h idle'],
  [86400, 'Sleep after 1 day idle'],
];

function renderPodManifestCard(project, info) {
  const card = el('div', 'pods-card');
  card.id = 'pods-manifest-card';
  const m = info.manifest || {};
  const head = card.appendChild(el('div', 'card-head'));
  head.appendChild(el('h3', null, 'This project as a pod'));
  head.appendChild(el('span', 'spacer'));
  head.appendChild(el('span', 'pill ' + (m.valid ? 'ok' : m.exists ? 'bad' : ''), m.exists ? (m.valid ? 'pod.json' : 'pod.json has errors') : 'no pod.json'));

  if (m.exists && !m.raw) {
    card.appendChild(el('p', null, m.error || 'pod.json could not be read.'));
    card.appendChild(el('p', 'hint', 'Fix it in the Editor tab, then come back.'));
    return card;
  }

  const src = m.exists ? m.raw : m.suggested || {};
  const routes = src.routes || {};
  card.appendChild(el('p', null, m.exists
    ? 'How cpod runs this app. Saved to pod.json in the project, so it travels with the code.'
    : 'No pod.json yet. It tells cpod how to run this app — its name, entry file, where it answers and how much memory it may use.'));
  if (m.exists && !m.valid) card.appendChild(el('p', null, '⚠ ' + m.error)).style.color = 'var(--bad)';

  const form = el('div', 'pods-form');
  const nameF = field('Pod name', 'text', src.name || '', 'my-app');
  const entryF = field('Entry file', 'text', src.entry || 'server.js', 'server.js');
  const pathsF = field('Paths (any host, comma separated)', 'text', (routes.paths || []).join(', '), '/my-app');
  const hostsF = field('Hosts (whole domain, comma separated)', 'text', (routes.hosts || []).join(', '), 'app.example.com');
  const memF = field('Memory limit (MB)', 'number', src.memory || 128, '128');

  const idleF = el('div', 'field');
  idleF.appendChild(el('label', null, 'When idle'));
  const idleSel = document.createElement('select');
  const idle = src.idleTimeout === undefined ? 600 : Number(src.idleTimeout);
  for (const [v, label] of IDLE_CHOICES) idleSel.appendChild(new Option(label, String(v)));
  if (!IDLE_CHOICES.some(([v]) => v === idle)) idleSel.appendChild(new Option(`Sleep after ${idle}s idle`, String(idle)));
  idleSel.value = String(idle);
  idleF.appendChild(idleSel);

  const listenF = el('div', 'field');
  listenF.appendChild(el('label', null, 'Listen on'));
  const listenSel = document.createElement('select');
  listenSel.appendChild(new Option('A private port (PORT is a number)', 'port'));
  listenSel.appendChild(new Option('A socket (PORT is a socket path)', 'socket'));
  listenSel.value = src.listen === 'socket' ? 'socket' : 'port';
  listenF.appendChild(listenSel);

  pathsF.classList.add('wide');
  hostsF.classList.add('wide');
  form.append(nameF, entryF, pathsF, hostsF, memF, idleF, listenF);
  card.appendChild(form);

  const acts = el('div', 'actions');
  const save = el('button', 'primary-btn', m.exists ? 'Save pod.json' : 'Create pod.json');
  save.onclick = async () => {
    try {
      const res = await api(`${podsApiBase()}/manifest`, {
        method: 'POST',
        body: {
          fields: {
            name: nameF.querySelector('input').value,
            entry: entryF.querySelector('input').value,
            paths: pathsF.querySelector('input').value,
            hosts: hostsF.querySelector('input').value,
            memory: memF.querySelector('input').value,
            idleTimeout: idleSel.value,
            listen: listenSel.value,
          },
        },
      });
      state.pods.info.manifest = res;
      card.replaceWith(renderPodManifestCard(project, state.pods.info));
      syncPodsDeployButton();
      toast(m.exists ? 'pod.json saved' : 'pod.json created');
    } catch (err) {
      toast(err.message, true);
    }
  };
  acts.appendChild(save);

  if (info.deployType !== 'cpod') {
    const use = el('button', 'ghost-btn', 'Use as this project\'s Deploy target');
    use.title = 'The Deploy tab and the command palette will then deploy here too';
    use.onclick = async () => {
      try {
        const res = await api(`${podsApiBase()}/use-for-deploy`, { method: 'POST', body: {} });
        replaceProject(res.project);
        state.pods.info.deployType = 'cpod';
        use.remove();
        await refreshState();
        renderTabBar();
        renderPanes();
        toast('The Deploy tab now ships this project to cpod');
      } catch (err) {
        toast(err.message, true);
      }
    };
    acts.appendChild(use);
  }
  card.appendChild(acts);
  card.appendChild(el('p', 'hint',
    'The app must listen on process.env.PORT (a number, or a socket path in socket mode). Files that must survive deploys go in process.env.DATA_DIR. '
    + 'node_modules is never uploaded — dependencies from package.json are installed on the server once and shared. Add a .cpodignore to skip more files.'));
  return card;
}

async function refreshPods() {
  const p = activeProject();
  if (!p || state.pods.projectId !== p.id) return;
  clearTimeout(state.pods.timer);
  const offline = $('#pods-offline');
  if (!offline) return;

  let status;
  try {
    status = await podsCall('GET', '/api/status');
    offline.classList.add('hidden');
  } catch (err) {
    const info = state.pods.info || {};
    offline.innerHTML = '';
    offline.classList.remove('hidden');
    offline.appendChild(el('div', 'card-head')).appendChild(el('h3', null, 'Can\'t reach cpod'));
    offline.appendChild(el('p', null, err.message)).style.color = 'var(--bad)';
    const fresh = state.pods.justInstalled;
    offline.appendChild(el('p', null, fresh
      ? 'cpod was uploaded. Finish the setup in cPanel:'
      : 'If the Node.js app is not created or not started yet, in cPanel:'));
    offline.appendChild(installSteps(fresh ? fresh.remoteDir : 'cpod', info.server));
    const acts = offline.appendChild(el('div', 'actions'));
    const retry = el('button', 'primary-btn', 'Test connection');
    retry.onclick = () => refreshPods();
    acts.appendChild(retry);
    $('#pods-meta').textContent = '';
    renderPodsTable([]);
    if (podsShown()) state.pods.timer = setTimeout(() => { if (podsShown() && !document.hidden) refreshPods(); }, 10000);
    return;
  }

  state.pods.justInstalled = null;
  state.pods.status = status;
  $('#pods-meta').textContent = `cpod ${status.version} · Node ${status.node} · ${status.budget.usedMb}/${status.budget.mb} MB awake · sandbox ${status.sandbox ? status.sandboxMode : 'off'}`;
  renderPodsTable(status.pods);
  if (state.pods.selected) loadPodLogs();

  state.pods.timer = setTimeout(() => {
    if (podsShown() && !document.hidden) refreshPods();
  }, 3000);
}

function fmtUptime(s) {
  if (!s) return '—';
  if (s < 120) return `${s}s`;
  if (s < 7200) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function renderPodsTable(pods) {
  const table = $('#pods-table');
  if (!table) return;
  const info = state.pods.info || {};
  const mine = podManifestName(info);
  table.innerHTML = '';
  if (!pods.length) {
    const tr = table.appendChild(el('tr'));
    const td = tr.appendChild(el('td', null, state.pods.status ? 'No pods on this server yet — deploy this project to create the first one.' : ''));
    td.colSpan = 6;
    td.style.color = 'var(--dim)';
    td.style.borderTop = '0';
    return;
  }
  const head = table.appendChild(el('tr'));
  for (const h of ['Pod', 'Routes', 'Memory', 'Uptime', 'Release', '']) head.appendChild(el('th', null, h));

  for (const pod of pods) {
    const tr = el('tr', (pod.name === mine ? 'mine' : '') + (pod.name === state.pods.selected ? ' sel' : ''));
    tr.dataset.name = pod.name;
    const nameTd = tr.appendChild(el('td'));
    const nm = nameTd.appendChild(el('div', 'pname'));
    nm.appendChild(el('span', 'pod-dot ' + pod.state));
    nm.appendChild(document.createTextNode(pod.name + (pod.name === mine ? '  · this project' : '')));
    const st = `${pod.state}${pod.restartIn != null ? ` · retry in ${pod.restartIn}s` : ''}${pod.crashes ? ` · ${pod.crashes} crash${pod.crashes === 1 ? '' : 'es'}` : ''}${pod.idleTimeout === 0 ? ' · always on' : ''}`;
    nameTd.appendChild(el('div', 'pstate', st));
    if (pod.lastError) {
      const e = nameTd.appendChild(el('div', 'perr', pod.lastError));
      e.title = pod.lastError;
    }

    const rTd = tr.appendChild(el('td'));
    const r = pod.routes || { hosts: [], paths: [] };
    for (const route of [...r.hosts, ...r.paths]) {
      const url = podRouteUrl(route, info.origin);
      const b = rTd.appendChild(el('button', 'pod-route', route));
      b.title = url ? `Open ${url}` : route;
      if (url) b.onclick = () => openUrl(url);
    }
    if (r.default) rTd.appendChild(el('span', 'pod-route', '(default)'));

    tr.appendChild(el('td', 'mono', `${pod.rssMb != null ? pod.rssMb : '—'} / ${pod.memory} MB`));
    tr.appendChild(el('td', 'mono', fmtUptime(pod.uptime)));
    tr.appendChild(el('td', 'mono', pod.release || '—'));

    const aTd = tr.appendChild(el('td'));
    const acts = aTd.appendChild(el('div', 'acts'));
    const awake = pod.state === 'running' || pod.state === 'starting';
    const btn = (label, verb, cls) => {
      const b = acts.appendChild(el('button', cls || 'ghost-btn', label));
      b.onclick = () => podAction(pod, verb);
      return b;
    };
    if (pod.desired === 'stopped' || !awake) btn('Start', 'start');
    else {
      const s = btn('Sleep', 'sleep');
      if (pod.idleTimeout === 0) { s.disabled = true; s.title = 'Always-on pods do not sleep'; }
    }
    btn('Restart', 'restart');
    if (pod.desired !== 'stopped') btn('Stop', 'stop');
    btn('Rollback', 'rollback');
    btn('Logs', 'logs');
    btn('Delete', 'delete', 'danger-btn');
    table.appendChild(tr);
  }
}

async function podAction(pod, verb) {
  if (verb === 'logs') return selectPod(pod.name);
  const ask = {
    stop: `Stop ${pod.name}? It answers 503 until you start it again.`,
    rollback: `Roll ${pod.name} back to its previous release?\n\nThe current release ${pod.release} is deleted.`,
    delete: `Delete pod ${pod.name} from the server?\n\nThis removes its releases, its data folder and its secrets for good. It cannot be undone.`,
  }[verb];
  if (ask && !confirm(ask)) return;
  try {
    const path = `/api/pods/${encodeURIComponent(pod.name)}`;
    if (verb === 'delete') {
      await podsCall('DELETE', path);
      if (state.pods.selected === pod.name) {
        state.pods.selected = null;
        $('#pods-detail-card').classList.add('hidden');
      }
      toast(`Deleted ${pod.name}`);
    } else {
      const res = await podsCall('POST', `${path}/${verb}`);
      toast(`${pod.name}: ${res.pod.state}${res.release ? ` (release ${res.release})` : ''}`);
    }
  } catch (err) {
    toast(`${pod.name}: ${err.message}`, true);
  }
  refreshPods();
  if (state.pods.selected === pod.name) loadPodLogs();
}

function selectPod(name) {
  state.pods.selected = name;
  const card = $('#pods-detail-card');
  if (!card) return;
  card.classList.remove('hidden');
  $('#pods-logs-title').textContent = `Logs · ${name}`;
  document.querySelectorAll('#pods-table tr').forEach((tr) => tr.classList.toggle('sel', tr.dataset.name === name));
  loadPodLogs();
  loadPodSecrets();
}

async function loadPodLogs() {
  const name = state.pods.selected;
  const pre = $('#pods-logs');
  if (!name || !pre) return;
  const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
  try {
    const { lines } = await podsCall('GET', `/api/pods/${encodeURIComponent(name)}/logs?n=500`);
    if (state.pods.selected !== name) return;
    pre.innerHTML = '';
    if (!lines.length) pre.appendChild(el('span', null, 'No output yet.'));
    for (const line of lines) {
      const kind = line.slice(25, 29);
      pre.appendChild(el('span', kind === 'err ' ? 'l-err' : kind === 'cpod' ? 'l-cpod' : '', line));
      pre.appendChild(document.createTextNode('\n'));
    }
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  } catch (err) {
    pre.textContent = err.message;
  }
}

async function loadPodSecrets() {
  const name = state.pods.selected;
  const box = $('#pods-secrets');
  if (!name || !box) return;
  box.innerHTML = '';
  let keys = [];
  try {
    ({ keys } = await podsCall('GET', `/api/pods/${encodeURIComponent(name)}/env`));
  } catch (err) {
    box.appendChild(el('p', 'hint', err.message));
    return;
  }
  if (!keys.length) box.appendChild(el('p', 'hint', 'No secrets yet.'));
  for (const key of keys) {
    const row = box.appendChild(el('div', 'pods-secret'));
    row.appendChild(el('span', null, key));
    const rm = row.appendChild(el('button', 'ghost-btn', 'Remove'));
    rm.onclick = async () => {
      if (!confirm(`Remove ${key} from ${name}? A running pod restarts.`)) return;
      try {
        await podsCall('PATCH', `/api/pods/${encodeURIComponent(name)}/env`, { unset: [key] });
        loadPodSecrets();
        loadPodLogs();
      } catch (err) {
        toast(err.message, true);
      }
    };
  }
  const k = field('Name', 'text', '', 'DATABASE_URL');
  const v = field('Value', 'password', '', 'value');
  box.append(k, v);
  const set = el('button', 'primary-btn', 'Set secret');
  set.onclick = async () => {
    const key = k.querySelector('input').value.trim();
    if (!key) return;
    try {
      const res = await podsCall('PATCH', `/api/pods/${encodeURIComponent(name)}/env`, { set: { [key]: v.querySelector('input').value } });
      toast(`${key} saved${res.restarted ? ' — pod restarted' : ''}`);
      loadPodSecrets();
      loadPodLogs();
    } catch (err) {
      toast(err.message, true);
    }
  };
  box.appendChild(el('div', 'actions')).appendChild(set);
  box.appendChild(el('p', 'hint', 'Values are write-only: they go to the server and are never shown again. Changing one restarts a running pod.'));
}

async function podsDeploy() {
  const p = activeProject();
  const info = state.pods.info;
  if (!p || !info || !info.manifest || !info.manifest.valid) return;
  let host = info.admin;
  try { host = new URL(info.origin).host; } catch (_) {}
  if (!confirm(`Deploy ${p.name} to ${host} as pod "${podManifestName(info)}"?`)) return;

  let jobId;
  try {
    ({ jobId } = await api('/api/deploy/run', { method: 'POST', body: { id: p.id, engine: 'cpod' } }));
  } catch (err) {
    return toast(err.message, true);
  }
  state.pods.jobId = jobId;
  syncPodsDeployButton();
  $('#pods-deploy-card').classList.remove('hidden');
  $('#pods-deploy-urls').innerHTML = '';
  pollPodsDeploy(p.id, jobId);
}

async function pollPodsDeploy(projectId, jobId) {
  let job;
  try {
    job = await api(`/api/deploy/job?jobId=${encodeURIComponent(jobId)}`);
  } catch (err) {
    state.pods.jobId = null;
    syncPodsDeployButton();
    return toast(err.message, true);
  }
  const pre = $('#pods-deploy-log');
  const pill = $('#pods-deploy-status');
  const sameProject = activeProject() && activeProject().id === projectId;
  if (pre && sameProject) {
    pre.innerHTML = '';
    for (const line of job.log) {
      const cls = line.startsWith('!') ? 'l-err' : line.startsWith('→') || line.startsWith('Deployed') ? 'l-cpod' : '';
      pre.appendChild(el('span', cls, line));
      pre.appendChild(document.createTextNode('\n'));
    }
    pre.scrollTop = pre.scrollHeight;
    pill.textContent = job.status;
    pill.className = 'pill ' + (job.status === 'done' ? 'ok' : job.status === 'failed' ? 'bad' : '');
  }
  if (job.status === 'running') {
    setTimeout(() => pollPodsDeploy(projectId, jobId), 600);
    return;
  }
  state.pods.jobId = null;
  syncPodsDeployButton();
  if (job.status === 'done') {
    const urls = (job.result && job.result.urls) || [];
    const box = $('#pods-deploy-urls');
    if (box && sameProject) {
      box.innerHTML = '';
      for (const u of urls) {
        const b = box.appendChild(el('button', 'pod-route', u));
        b.onclick = () => openUrl(u);
      }
    }
    toast(`Deployed${urls[0] ? ' — ' + urls[0] : ''}`);
  } else {
    toast(`Deploy ${job.status}${job.error ? ': ' + job.error : ''}`, true);
  }
  if (sameProject) refreshPods();
}

/* --------------------------------------------------------------- git */

async function loadGitStatus() {
  const p = activeProject();
  if (!p) return;
  try {
    const st = await api(`/api/git/status?id=${encodeURIComponent(p.id)}`);
    state.git.status = st;
    renderGit();
  } catch (err) {
    $('#git-branch').textContent = 'git error';
    $('#git-branch').className = 'pill bad';
    $('#git-diff').innerHTML = '';
    $('#git-diff').appendChild(el('div', 'preview-empty', err.message));
  }
}

function renderGit() {
  const st = state.git.status;
  if (!st) return;

  $('#git-branch').textContent = st.branch || 'detached';
  $('#git-branch').className = 'pill ok';
  $('#git-remote').textContent = st.remote || '';

  const sync = $('#git-sync');
  const bits = [];
  if (st.ahead) bits.push(`↑${st.ahead}`);
  if (st.behind) bits.push(`↓${st.behind}`);
  sync.classList.toggle('hidden', !bits.length);
  sync.textContent = bits.join(' ');

  const staged = st.files.filter((f) => f.staged);
  const unstaged = st.files.filter((f) => !f.staged);
  drawGitFiles($('#git-staged'), staged, true);
  drawGitFiles($('#git-unstaged'), unstaged, false);
  renderTabDots();
}

function statClass(file) {
  if (file.untracked) return { cls: 'new', ch: 'U' };
  const c = file.staged ? file.index : file.work;
  if (c === 'A') return { cls: 'add', ch: 'A' };
  if (c === 'D') return { cls: 'del', ch: 'D' };
  if (c === 'R') return { cls: 'mod', ch: 'R' };
  return { cls: 'mod', ch: 'M' };
}

function drawGitFiles(container, files, staged) {
  container.innerHTML = '';
  if (!files.length) {
    container.appendChild(el('div', 'clips-empty', staged ? 'Nothing staged' : 'No changes'));
    return;
  }
  for (const file of files) {
    const row = el('div', 'file-row git-file');
    const stat = statClass(file);
    row.appendChild(el('span', 'gf-stat ' + stat.cls, stat.ch));
    row.appendChild(el('span', 'fname', file.path));

    const btn = el('button', 'ghost-btn', staged ? '−' : '+');
    btn.title = staged ? 'Unstage' : 'Stage';
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        const st = await api(staged ? '/api/git/unstage' : '/api/git/stage', {
          method: 'POST',
          body: { id: activeProject().id, paths: [file.path] },
        });
        state.git.status = st;
        renderGit();
      } catch (err) { toast(err.message, true); }
    };
    row.appendChild(btn);

    if (state.git.selected === file.path && state.git.staged === staged) row.classList.add('active');
    row.onclick = () => {
      state.git.selected = file.path;
      state.git.staged = staged;
      renderGit();
      showDiff(file, staged);
    };
    container.appendChild(row);
  }
}

async function showDiff(file, staged) {
  const p = activeProject();
  const box = $('#git-diff');
  box.innerHTML = '';
  try {
    const data = await api(`/api/git/diff?id=${encodeURIComponent(p.id)}&path=${encodeURIComponent(file.path)}&staged=${staged ? 1 : 0}`);
    if (!data.diff.trim()) {
      box.appendChild(el('div', 'preview-empty', file.untracked ? 'New file — not yet tracked by git.' : 'No textual changes.'));
      return;
    }
    const pre = el('pre');
    for (const line of data.diff.split('\n')) {
      let cls = 'dl';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) cls += ' meta';
      else if (line.startsWith('@@')) cls += ' hunk';
      else if (line.startsWith('+')) cls += ' add';
      else if (line.startsWith('-')) cls += ' del';
      pre.appendChild(el('div', cls, line || ' '));
    }
    box.appendChild(pre);
  } catch (err) {
    box.appendChild(el('div', 'preview-empty', err.message));
  }
}

async function gitAction(label, fn) {
  try {
    const result = await fn();
    if (result && result.status) {
      state.git.status = result.status;
      renderGit();
    } else {
      await loadGitStatus();
    }
    toast(label);
  } catch (err) {
    toast(err.message, true);
  }
}

/* --------------------------------------------------------------- profiles */

function activeProfile() {
  const list = state.profiles.profiles || [];
  return list.find((p) => p.id === state.profiles.active) || list[0] || { name: 'Default' };
}

function renderProfileButton() {
  $('#profile-name').textContent = activeProfile().name;
  $('#profile-btn').title = `Profile: ${activeProfile().name} — click to switch`;
}

function toggleProfileMenu() {
  const menu = $('#profile-menu');
  if (!menu.classList.contains('hidden')) return closeProfileMenu();

  menu.innerHTML = '';
  for (const profile of state.profiles.profiles || []) {
    const item = el('div', 'menu-item' + (profile.id === state.profiles.active ? ' on' : ''));
    item.appendChild(el('span', 'mi-name', (profile.id === state.profiles.active ? '● ' : '○ ') + profile.name));
    item.appendChild(el('span', 'mi-count', `${profile.projects}`));
    item.onclick = () => { closeProfileMenu(); switchProfile(profile.id); };
    menu.appendChild(item);
  }
  menu.appendChild(el('div', 'menu-sep'));
  const manage = el('div', 'menu-item', 'Manage profiles…');
  manage.onclick = () => { closeProfileMenu(); showTab('settings'); setTimeout(() => {
    const node = document.querySelector('#settings-profiles');
    if (node) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, 120); };
  menu.appendChild(manage);

  menu.classList.remove('hidden');
  setTimeout(() => document.addEventListener('mousedown', outsideProfileMenu), 0);
}

function outsideProfileMenu(e) {
  if (e.target.closest('#profile-menu') || e.target.closest('#profile-btn')) return;
  closeProfileMenu();
}

function closeProfileMenu() {
  $('#profile-menu').classList.add('hidden');
  document.removeEventListener('mousedown', outsideProfileMenu);
}

/** Profiles own their projects, so all per-project views are torn down. */
async function switchProfile(id) {
  if (id === state.profiles.active) return;
  try {
    await api('/api/profiles/activate', { method: 'POST', body: { id } });
  } catch (err) {
    return toast(err.message, true);
  }

  for (const entry of state.terms.values()) {
    try { entry.ws.close(); } catch (_) {}
    entry.term.dispose();
    entry.host.remove();
  }
  state.terms.clear();
  state.codeHosts.forEach((h) => h.remove());
  state.codeHosts.clear();
  state.cpanelHosts.forEach((h) => h.remove());
  state.cpanelHosts.clear();

  state.activeId = null;
  localStorage.removeItem('hangar.activeId');
  state.clips.items = [];
  state.todo.items = [];

  await refreshState();
  renderProfileButton();
  if (state.projects.length) selectProject(state.projects[0].id);
  else renderEmpty();
  toast(`Switched to ${activeProfile().name}`);
}

function renderProfilesSection(body) {
  const section = el('section');
  section.id = 'settings-profiles';
  section.appendChild(el('h2', null, 'Profiles'));
  section.appendChild(el('p', 'hint', 'Each profile keeps its own projects, dev-root folder, todos and clips. Handy for separating clients — or for sharing this computer with someone else.'));

  for (const profile of state.profiles.profiles || []) {
    const row = el('div', 'profile-row' + (profile.id === state.profiles.active ? ' active' : ''));

    const nameWrap = el('div', 'pr-name');
    const nameInput = document.createElement('input');
    nameInput.value = profile.name;
    nameInput.onchange = async () => {
      try {
        await api(`/api/profiles/${profile.id}`, { method: 'PATCH', body: { name: nameInput.value } });
        await refreshState();
        renderProfileButton();
        renderSettings();
      } catch (err) { toast(err.message, true); }
    };
    nameWrap.appendChild(nameInput);
    row.appendChild(nameWrap);
    row.appendChild(el('span', 'pr-meta', `${profile.projects} project${profile.projects === 1 ? '' : 's'}`));

    if (profile.id !== state.profiles.active) {
      const use = el('button', 'ghost-btn', 'Use');
      use.onclick = () => switchProfile(profile.id);
      row.appendChild(use);
    } else {
      row.appendChild(el('span', 'pill ok', 'active'));
    }

    const dup = el('button', 'ghost-btn', 'Duplicate');
    dup.onclick = async () => {
      try {
        await api('/api/profiles', { method: 'POST', body: { name: profile.name + ' copy', copyFrom: profile.id } });
        await refreshState();
        renderSettings();
        toast('Profile duplicated');
      } catch (err) { toast(err.message, true); }
    };

    const exp = el('button', 'ghost-btn', 'Export');
    exp.onclick = () => exportProfile(profile);

    row.append(dup, exp);

    if ((state.profiles.profiles || []).length > 1) {
      const del = el('button', 'danger-btn', '✕');
      del.title = 'Remove profile';
      del.onclick = async () => {
        if (!confirm(`Remove the profile "${profile.name}"? Its data folder is kept on disk (renamed with a .removed suffix), and no project folders are touched.`)) return;
        try {
          await api(`/api/profiles/${profile.id}`, { method: 'DELETE' });
          await refreshState();
          renderProfileButton();
          if (!state.projects.some((p) => p.id === state.activeId)) {
            state.activeId = null;
            if (state.projects.length) selectProject(state.projects[0].id);
          }
          renderSettings();
          toast('Profile removed');
        } catch (err) { toast(err.message, true); }
      };
      row.appendChild(del);
    }

    section.appendChild(row);
  }

  const newField = field('New profile name', 'text', '', 'Client work');
  section.appendChild(newField);

  const actions = el('div', 'actions');
  const addEmpty = el('button', 'primary-btn', 'Create empty');
  addEmpty.onclick = () => createProfile(newField.querySelector('input').value, null);
  const addCopy = el('button', 'ghost-btn', 'Create from current');
  addCopy.onclick = () => createProfile(newField.querySelector('input').value, state.profiles.active);

  const importLabel = el('label', 'ghost-btn', 'Import…');
  importLabel.style.cursor = 'pointer';
  const importInput = document.createElement('input');
  importInput.type = 'file';
  importInput.accept = 'application/json,.json';
  importInput.style.display = 'none';
  importInput.onchange = () => {
    const file = importInput.files && importInput.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const bundle = JSON.parse(String(reader.result));
        await api('/api/profiles/import', { method: 'POST', body: { bundle } });
        await refreshState();
        renderSettings();
        toast('Profile imported');
      } catch (err) {
        toast(err.message || 'Could not read that file', true);
      }
    };
    reader.readAsText(file);
  };
  importLabel.appendChild(importInput);

  actions.append(addEmpty, addCopy, importLabel);
  section.appendChild(actions);
  body.appendChild(section);
}

async function createProfile(name, copyFrom) {
  if (!String(name || '').trim()) return toast('Give the profile a name first', true);
  try {
    await api('/api/profiles', { method: 'POST', body: { name, copyFrom } });
    await refreshState();
    renderSettings();
    toast(`Profile "${name}" created`);
  } catch (err) {
    toast(err.message, true);
  }
}

async function exportProfile(profile) {
  try {
    const bundle = await api(`/api/profiles/${profile.id}/export`);
    const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `hangar-profile-${profile.id}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    toast('Exported to your Downloads folder');
  } catch (err) {
    toast(err.message, true);
  }
}

/* --------------------------------------------------------------- clipboard */

function applyClipsCollapsed() {
  $('#clips').classList.toggle('collapsed', state.clips.collapsed);
  $('#clips-toggle').textContent = state.clips.collapsed ? '▸' : '▾';
}

async function loadClips() {
  const p = activeProject();
  if (!p) return;
  try {
    const data = await api(`/api/clips?id=${encodeURIComponent(p.id)}`);
    state.clips.items = data.items;
    renderClips();
  } catch (err) {
    toast(err.message, true);
  }
}

function clipLabel(clip) {
  if (clip.label) return clip.label;
  const line = String(clip.text).split('\n').find((l) => l.trim()) || '';
  return line.trim().slice(0, 60) || '(empty)';
}

function renderClips() {
  const p = activeProject();
  const list = $('#clips-list');
  list.innerHTML = '';
  const items = state.clips.items;

  state.clipCounts[p.id] = items.length;
  $('#clips-count').textContent = items.length ? String(items.length) : '';

  if (!items.length) {
    list.appendChild(el('div', 'clips-empty', 'Nothing saved for this project yet. Copy something, then press ⎘ to keep it here.'));
    return;
  }

  const sorted = [...items].sort((a, b) => (a.pinned === b.pinned ? 0 : a.pinned ? -1 : 1));

  for (const clip of sorted) {
    const row = el('div', 'clip-row' + (clip.pinned ? ' pinned' : ''));
    const lines = String(clip.text).split('\n').length;
    row.title = clip.text.slice(0, 400) + (clip.text.length > 400 ? '…' : '');

    row.appendChild(el('span', 'clip-text', (clip.pinned ? '★ ' : '') + clipLabel(clip)));

    const actions = el('div', 'clip-actions');

    const send = el('button', null, '▸');
    send.title = 'Send to the terminal in view';
    send.onclick = (e) => { e.stopPropagation(); sendClipToTerminal(clip); };

    const pin = el('button', null, clip.pinned ? '☆' : '★');
    pin.title = clip.pinned ? 'Unpin' : 'Pin to top';
    pin.onclick = async (e) => {
      e.stopPropagation();
      const data = await api(`/api/clips/${clip.id}`, { method: 'PATCH', body: { id: p.id, pinned: !clip.pinned } });
      state.clips.items = data.items;
      renderClips();
    };

    const edit = el('button', null, '✎');
    edit.title = 'Edit';
    edit.onclick = (e) => { e.stopPropagation(); openClipEditor(clip); };

    const del = el('button', 'del', '✕');
    del.title = 'Delete';
    del.onclick = async (e) => {
      e.stopPropagation();
      const data = await api(`/api/clips/${clip.id}?id=${encodeURIComponent(p.id)}`, { method: 'DELETE' });
      state.clips.items = data.items;
      renderClips();
    };

    actions.append(send, pin, edit, del);
    row.appendChild(actions);

    row.onclick = () => copyClip(clip, lines);
    list.appendChild(row);
  }
}

async function copyClip(clip, lines) {
  try {
    await api('/api/clips/copy', { method: 'POST', body: { text: clip.text } });
    toast(`Copied${lines > 1 ? ` ${lines} lines` : ''} — ${clipLabel(clip).slice(0, 40)}`);
  } catch (err) {
    toast(err.message, true);
  }
}

/** Types the clip into whichever terminal is on screen (Claude counts). */
function sendClipToTerminal(clip) {
  const p = activeProject();
  const visible = [state.slotA, state.split ? state.slotB : null].filter(Boolean);
  const kind = visible.includes('claude') && !visible.includes('terminal') ? 'claude'
    : visible.includes('terminal') ? 'terminal'
    : visible.includes('claude') ? 'claude'
    : null;

  if (!kind) return toast('Open the Terminal or Claude tab first', true);
  const entry = state.terms.get(termKey(p.id, kind));
  if (!entry || entry.exited || entry.ws.readyState !== 1) {
    return toast(`No running ${kind === 'claude' ? 'Claude session' : 'terminal'} to send to`, true);
  }
  entry.ws.send(JSON.stringify({ type: 'input', data: clip.text }));
  entry.term.focus();
  toast(`Sent to ${kind === 'claude' ? 'Claude' : 'terminal'}`);
}

async function grabClip() {
  const p = activeProject();
  if (!p) return;
  try {
    const data = await api('/api/clips', { method: 'POST', body: { id: p.id } });
    state.clips.items = data.items;
    renderClips();
    toast('Saved from clipboard');
  } catch (err) {
    toast(err.message, true);
  }
}

function openClipEditor(clip) {
  const p = activeProject();
  const isNew = !clip;
  let labelInput, textArea;

  openModal(isNew ? 'New clip' : 'Edit clip', (body) => {
    const f1 = el('div', 'field');
    f1.appendChild(el('label', null, 'Label (optional — defaults to the first line)'));
    labelInput = document.createElement('input');
    labelInput.value = clip ? clip.label : '';
    labelInput.placeholder = 'deploy command';
    f1.appendChild(labelInput);

    const f2 = el('div', 'field');
    f2.appendChild(el('label', null, 'Content'));
    textArea = document.createElement('textarea');
    textArea.id = 'clip-editor';
    textArea.value = clip ? clip.text : '';
    f2.appendChild(textArea);

    body.append(f1, f2);
    setTimeout(() => textArea.focus(), 40);
  }, [
    { label: 'Cancel', onClick: (close) => close() },
    {
      label: 'Save',
      cls: 'primary-btn',
      onClick: async (close) => {
        const text = textArea.value;
        if (!text.trim()) return toast('Nothing to save', true);
        try {
          const data = isNew
            ? await api('/api/clips', { method: 'POST', body: { id: p.id, text, label: labelInput.value } })
            : await api(`/api/clips/${clip.id}`, { method: 'PATCH', body: { id: p.id, text, label: labelInput.value } });
          state.clips.items = data.items;
          renderClips();
          close();
        } catch (err) {
          toast(err.message, true);
        }
      },
    },
  ]);
}

/* --------------------------------------------------------------- cpanel */

function showCpanel(project) {
  const tabs = project.cpanelTabs || [];
  const strip = $('#cpanel-subtabs');
  const stack = $('#cpanel-hosts');
  strip.innerHTML = '';
  stack.querySelectorAll('.host').forEach((h) => h.classList.remove('active'));

  if (!tabs.length) {
    let hint = stack.querySelector('.cp-hint');
    if (!hint) {
      hint = el('div', 'host cp-hint');
      const box = el('div', 'empty active');
      box.appendChild(el('h1', null, 'No cPanel configured'));
      box.appendChild(el('p', null, 'Add this project’s cPanel URL in Settings and it will open here, with a subtab per service.'));
      const btn = el('button', 'primary-btn', 'Open Settings');
      btn.onclick = () => showTab('settings');
      box.appendChild(btn);
      hint.appendChild(box);
      stack.appendChild(hint);
    }
    hint.classList.add('active');
    return;
  }
  const hint = stack.querySelector('.cp-hint');
  if (hint) hint.classList.remove('active');

  if (state.cpanel.activeIndex >= tabs.length) state.cpanel.activeIndex = 0;

  tabs.forEach((tab, i) => {
    const btn = el('button', 'subtab' + (i === state.cpanel.activeIndex ? ' active' : ''), tab.label);
    btn.title = tab.url;
    btn.onclick = () => {
      state.cpanel.activeIndex = i;
      showCpanel(project);
    };
    strip.appendChild(btn);
  });

  const tab = tabs[state.cpanel.activeIndex];
  const key = `${project.id}:${state.cpanel.activeIndex}`;
  let host = state.cpanelHosts.get(key);
  if (!host) {
    host = el('div', 'host');
    const frame = document.createElement('iframe');
    frame.src = tab.url;
    frame.allow = 'clipboard-read; clipboard-write';
    host.appendChild(frame);
    stack.appendChild(host);
    state.cpanelHosts.set(key, host);
  }
  host.classList.add('active');
}

function currentCpanelTab() {
  const p = activeProject();
  const tabs = (p && p.cpanelTabs) || [];
  return tabs[state.cpanel.activeIndex] || null;
}

/* --------------------------------------------------------------- ftp */

function ftpConfigured(project) {
  const f = project.ftp || {};
  return !!(f.host && f.user);
}

function showFtp(project) {
  const target = $('#ftp-target');
  const f = project.ftp || {};
  const saved = state.ftpSaved[project.id];

  if (!ftpConfigured(project)) {
    target.textContent = 'not configured';
    target.className = 'pill';
    $('#ftp-remote').innerHTML = '';
    const note = el('div', 'preview-empty', 'Add FTP host and username in Settings, then save the password.');
    const btn = el('button', 'ghost-btn', 'Open Settings');
    btn.onclick = () => showTab('settings');
    note.appendChild(document.createElement('br'));
    note.appendChild(btn);
    $('#ftp-remote').appendChild(note);
    loadFtpLocal('.');
    setFtpStatus('FTP is not set up for this project.', 'bad');
    return;
  }

  target.textContent = `${f.protocol}://${f.user}@${f.host}${f.rootPath && f.rootPath !== '/' ? f.rootPath : ''}`;
  target.className = 'pill ' + (saved ? 'ok' : 'bad');
  target.title = saved ? 'Password saved in Keychain' : 'No password saved yet — add it in Settings';

  loadFtpLocal(state.ftp.localRel);
  if (saved) loadFtpRemote(state.ftp.remoteRel);
  else {
    $('#ftp-remote').innerHTML = '';
    $('#ftp-remote').appendChild(el('div', 'preview-empty', 'No password saved. Add it in Settings.'));
    setFtpStatus('No password saved for this account.', 'bad');
  }
}

function setFtpStatus(message, kind) {
  const node = $('#ftp-status');
  node.textContent = message || '';
  node.className = 'ftp-status' + (kind ? ' ' + kind : '');
}

/**
 * Renders one pane of the FTP manager with checkbox multi-select. `side` is
 * 'local' or 'remote'. Clicking a folder name navigates; clicking a file name
 * (or any checkbox) toggles selection; shift-click a checkbox selects a range.
 */
function renderFtpPane(side, items, navigate) {
  const list = $(side === 'local' ? '#ftp-local' : '#ftp-remote');
  const sel = state.ftp[side + 'Sel'];
  state.ftp[side + 'Items'] = items;
  list.innerHTML = '';
  if (!items.length) {
    list.appendChild(el('div', 'preview-empty', 'Empty folder'));
    updateFtpBar();
    return;
  }

  let lastIndex = -1;
  items.forEach((item, i) => {
    const row = el('div', 'file-row ftp-item' + (item.dir ? ' is-dir' : '') + (sel.has(item.name) ? ' picked' : ''));
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = sel.has(item.name);
    cb.onclick = (e) => {
      e.stopPropagation();
      if (e.shiftKey && lastIndex >= 0) {
        const [a, b] = [lastIndex, i].sort((x, y) => x - y);
        for (let k = a; k <= b; k++) sel.add(items[k].name);
      } else {
        if (cb.checked) sel.add(item.name); else sel.delete(item.name);
      }
      lastIndex = i;
      renderFtpPane(side, items, navigate);
    };
    row.appendChild(cb);

    const name = el('span', 'fname', (item.dir ? '📁 ' : '📄 ') + item.name);
    row.appendChild(name);
    if (!item.dir) row.appendChild(el('span', 'fsize', humanSize(item.size)));

    name.onclick = () => {
      if (item.dir) return navigate(item);
      if (sel.has(item.name)) sel.delete(item.name); else sel.add(item.name);
      lastIndex = i;
      renderFtpPane(side, items, navigate);
    };
    list.appendChild(row);
  });
  updateFtpBar();
}

function updateFtpBar() {
  const l = state.ftp.localSel.size;
  const r = state.ftp.remoteSel.size;
  $('#ftp-local-crumb').dataset.count = l;
  $('#ftp-upload').textContent = l ? `→ ${l}` : '→';
  $('#ftp-download').textContent = r ? `← ${r}` : '←';
  $('#ftp-upload').disabled = !l;
  $('#ftp-download').disabled = !r;
  $('#ftp-delete').disabled = !r;
  $('#ftp-local-count').textContent = l ? `${l} selected` : '';
  $('#ftp-remote-count').textContent = r ? `${r} selected` : '';
}

function setFtpStatus(message, kind) {
  const node = $('#ftp-status');
  node.textContent = message || '';
  node.className = 'ftp-status' + (kind ? ' ' + kind : '');
}

async function loadFtpLocal(rel) {
  const p = activeProject();
  if (!p) return;
  state.ftp.localRel = rel || '.';
  state.ftp.localSel = new Set();
  const list = $('#ftp-local');
  list.innerHTML = '';
  try {
    const data = await api(`/api/files?id=${encodeURIComponent(p.id)}&rel=${encodeURIComponent(state.ftp.localRel)}&hidden=1`);
    $('#ftp-local-crumb').textContent = data.rel || p.name;
    $('#ftp-local-up').disabled = !data.rel;
    renderFtpPane('local', data.items, (item) => loadFtpLocal(item.rel));
  } catch (err) {
    list.appendChild(el('div', 'preview-empty', err.message));
  }
}

async function loadFtpRemote(rel) {
  const p = activeProject();
  if (!p || !ftpConfigured(p)) return;
  state.ftp.remoteRel = rel || '.';
  state.ftp.remoteSel = new Set();
  const list = $('#ftp-remote');
  list.innerHTML = '';
  list.appendChild(el('div', 'preview-empty', 'Connecting…'));
  setFtpStatus('Connecting…');

  try {
    const data = await api(`/api/ftp/list?id=${encodeURIComponent(p.id)}&rel=${encodeURIComponent(state.ftp.remoteRel)}`);
    $('#ftp-remote-crumb').textContent = data.rel || '/';
    $('#ftp-remote-up').disabled = !data.rel;
    renderFtpPane('remote', data.items, (item) => {
      const next = state.ftp.remoteRel === '.' || !state.ftp.remoteRel ? item.name : `${state.ftp.remoteRel}/${item.name}`;
      loadFtpRemote(next);
    });
    setFtpStatus(`${data.items.length} items in ${data.path}`, 'ok');
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(el('div', 'preview-empty', err.message));
    setFtpStatus(err.message, 'bad');
  }
}

/** The items currently checked on one side, as {name,dir} for the API. */
function ftpSelectedItems(side) {
  const sel = state.ftp[side + 'Sel'];
  return (state.ftp[side + 'Items'] || []).filter((it) => sel.has(it.name)).map((it) => ({ name: it.name, dir: it.dir }));
}

async function ftpAction(label, fn) {
  if (state.ftp.busy) return;
  state.ftp.busy = true;
  setFtpStatus(label + '…');
  try {
    await fn();
    setFtpStatus(label + ' — done', 'ok');
  } catch (err) {
    setFtpStatus(err.message, 'bad');
    toast(err.message, true);
  } finally {
    state.ftp.busy = false;
  }
}

/* --------------------------------------------------------------- settings */

function renderSettings() {
  const p = activeProject();
  const body = $('#settings-body');
  body.innerHTML = '';
  if (!p) return;

  /* --- project --- */
  const proj = el('section');
  proj.appendChild(el('h2', null, 'Project'));

  const nameField = field('Display name', 'text', p.name);
  const pathField = field('Folder', 'text', p.path);
  pathField.querySelector('input').disabled = true;
  proj.append(nameField, pathField);

  const projActions = el('div', 'actions');
  const saveProj = el('button', 'primary-btn', 'Save');
  saveProj.onclick = async () => {
    p.name = nameField.querySelector('input').value.trim() || p.name;
    await saveProjects();
    selectProject(p.id);
    showTab('settings');
    toast('Project saved');
  };
  const removeProj = el('button', 'danger-btn', 'Remove project');
  removeProj.onclick = () => removeProject(p);
  projActions.append(saveProj, removeProj);
  proj.appendChild(projActions);
  body.appendChild(proj);

  /* --- cpanel --- */
  const cp = el('section');
  cp.appendChild(el('h2', null, 'cPanel'));
  const cpBase = field('cPanel URL', 'text', p.cpanel, 'https://server.host:2083');
  cp.appendChild(cpBase);

  cp.appendChild(el('label', null, 'Subtabs'));
  const subWrap = el('div');
  const drawSubs = (tabs) => {
    subWrap.innerHTML = '';
    tabs.forEach((tab, i) => {
      const row = el('div', 'sub-row');
      const label = document.createElement('input');
      label.className = 'label-in';
      label.value = tab.label;
      label.placeholder = 'Label';
      const url = document.createElement('input');
      url.value = tab.url;
      url.placeholder = 'https://…';
      const del = el('button', 'ghost-btn', '✕');
      del.onclick = () => { tabs.splice(i, 1); drawSubs(tabs); };
      label.oninput = () => { tab.label = label.value; };
      url.oninput = () => { tab.url = url.value; };
      row.append(label, url, del);
      subWrap.appendChild(row);
    });
  };
  const workingTabs = (p.cpanelTabs || []).map((t) => ({ ...t }));
  drawSubs(workingTabs);
  cp.appendChild(subWrap);

  const cpActions = el('div', 'actions');
  const addSub = el('button', 'ghost-btn', '+ Subtab');
  addSub.onclick = () => { workingTabs.push({ label: 'New', url: '' }); drawSubs(workingTabs); };
  const resetSubs = el('button', 'ghost-btn', 'Reset to defaults');
  resetSubs.onclick = async () => {
    p.cpanel = cpBase.querySelector('input').value.trim();
    p.cpanelTabs = [];
    await saveProjects();
    renderSettings();
    toast('Subtabs reset');
  };
  const saveCp = el('button', 'primary-btn', 'Save');
  saveCp.onclick = async () => {
    p.cpanel = cpBase.querySelector('input').value.trim();
    p.cpanelTabs = workingTabs.filter((t) => t.url.trim());
    await saveProjects();
    state.cpanelHosts.forEach((host, key) => {
      if (key.startsWith(p.id + ':')) { host.remove(); state.cpanelHosts.delete(key); }
    });
    renderSettings();
    toast('cPanel saved');
  };
  cpActions.append(addSub, resetSubs, saveCp);
  cp.appendChild(cpActions);
  cp.appendChild(el('p', 'hint', 'Leaving subtabs empty regenerates cPanel / Webmail / phpMyAdmin from the base URL.'));
  body.appendChild(cp);

  /* --- ftp --- */
  const ftpSec = el('section');
  ftpSec.appendChild(el('h2', null, 'FTP'));
  const f = p.ftp || {};

  const protoField = el('div', 'field');
  protoField.appendChild(el('label', null, 'Protocol'));
  const protoSel = document.createElement('select');
  for (const opt of [['ftp', 'FTP'], ['ftps', 'FTPS (explicit TLS)'], ['sftp', 'SFTP (over SSH)']]) {
    protoSel.appendChild(new Option(opt[1], opt[0]));
  }
  protoSel.value = f.protocol || 'ftp';
  protoField.appendChild(protoSel);

  const hostRow = el('div', 'row');
  const hostField = field('Host', 'text', f.host, 'ftp.example.com');
  const portField = field('Port', 'number', f.port || '', '21');
  hostRow.append(hostField, portField);

  const userRow = el('div', 'row');
  const userField = field('Username', 'text', f.user);
  const rootField = field('Remote root', 'text', f.rootPath || '/', '/public_html');
  userRow.append(userField, rootField);

  const passField = field('Password', 'password', '', state.ftpSaved[p.id] ? '•••••• saved in Keychain' : 'not saved yet');

  ftpSec.append(protoField, hostRow, userRow, passField);

  const ftpActions = el('div', 'actions');
  const saveFtp = el('button', 'primary-btn', 'Save');
  saveFtp.onclick = async () => {
    p.ftp = {
      protocol: protoSel.value,
      host: hostField.querySelector('input').value.trim(),
      port: Number(portField.querySelector('input').value) || 0,
      user: userField.querySelector('input').value.trim(),
      rootPath: rootField.querySelector('input').value.trim() || '/',
    };
    await saveProjects();

    const pw = passField.querySelector('input').value;
    if (pw) {
      try {
        await api('/api/ftp/password', { method: 'POST', body: { id: p.id, user: p.ftp.user, password: pw } });
        passField.querySelector('input').value = '';
        toast('FTP settings and password saved');
      } catch (err) {
        toast(err.message, true);
      }
    } else {
      toast('FTP settings saved');
    }
    await refreshState();
    renderSettings();
  };

  const testFtp = el('button', 'ghost-btn', 'Test connection');
  testFtp.onclick = async () => {
    testFtp.textContent = 'Testing…';
    try {
      const r = await api('/api/ftp/test', { method: 'POST', body: { id: p.id } });
      toast(`Connected to ${r.host} in ${r.ms}ms — ${r.entries} items in ${r.root}`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      testFtp.textContent = 'Test connection';
    }
  };

  const clearPw = el('button', 'ghost-btn', 'Forget password');
  clearPw.onclick = async () => {
    await api('/api/ftp/password', { method: 'POST', body: { id: p.id, user: p.ftp && p.ftp.user, clear: true } });
    await refreshState();
    renderSettings();
    toast('Password removed from Keychain');
  };

  ftpActions.append(saveFtp, testFtp, clearPw);
  ftpSec.appendChild(ftpActions);
  ftpSec.appendChild(el('p', 'hint', 'The password is stored in the macOS Keychain, never in Hangar’s config file.'));
  body.appendChild(ftpSec);

  /* --- claude defaults --- */
  const cl = el('section');
  cl.appendChild(el('h2', null, 'Claude defaults'));
  const modelField = el('div', 'field');
  modelField.appendChild(el('label', null, 'Model'));
  const modelSel = document.createElement('select');
  for (const m of state.claude.models || []) modelSel.appendChild(new Option(m.label, m.id));
  modelSel.value = (p.claude && p.claude.model) || 'default';
  modelField.appendChild(modelSel);

  const verField = el('div', 'field');
  verField.appendChild(el('label', null, 'CLI version'));
  const verSel = document.createElement('select');
  for (const v of state.claude.versions || []) verSel.appendChild(new Option(v.label, v.id));
  verSel.value = (p.claude && p.claude.version) || 'installed';
  verField.appendChild(verSel);

  const effortField = el('div', 'field');
  effortField.appendChild(el('label', null, 'Effort'));
  const effortSel = document.createElement('select');
  for (const e of state.claude.efforts || []) effortSel.appendChild(new Option(e.label, e.id));
  effortSel.value = (p.claude && p.claude.effort) || 'default';
  effortField.appendChild(effortSel);

  const permField = el('div', 'field');
  permField.appendChild(el('label', null, 'Permission mode'));
  const permSel = document.createElement('select');
  for (const m of state.claude.permissionModes || []) permSel.appendChild(new Option(m.label, m.id));
  permSel.value = (p.claude && p.claude.permissionMode) || 'default';
  permField.appendChild(permSel);

  const argsField = field('Extra CLI arguments', 'text', (p.claude && p.claude.extraArgs) || '', '--verbose');

  cl.append(modelField, effortField, verField, permField, argsField);
  const clActions = el('div', 'actions');
  const saveCl = el('button', 'primary-btn', 'Save');
  saveCl.onclick = async () => {
    p.claude = {
      ...(p.claude || {}),
      model: modelSel.value,
      effort: effortSel.value,
      permissionMode: permSel.value,
      extraArgs: argsField.querySelector('input').value.trim(),
      version: verSel.value,
    };
    await saveProjects();
    loadClaudePrefs();
    toast('Claude defaults saved');
  };
  clActions.appendChild(saveCl);
  cl.appendChild(clActions);
  body.appendChild(cl);

  /* --- deploy --- */
  const dep = el('section');
  dep.appendChild(el('h2', null, 'Deploy'));
  const d = p.deploy || {};

  const typeField = el('div', 'field');
  typeField.appendChild(el('label', null, 'How this project ships'));
  const typeSel = document.createElement('select');
  for (const opt of [
    ['', 'Not set'],
    ['ftp', 'FTP / SFTP sync (shared hosting, cPanel)'],
    ['cpod', 'cPanel Node app as a pod (cpod — set up in the Pods tab)'],
    ['git', 'git push'],
    ['command', 'Custom command'],
  ]) typeSel.appendChild(new Option(opt[1], opt[0]));
  typeSel.value = d.type || '';
  typeField.appendChild(typeSel);
  dep.appendChild(typeField);

  const buildField = field('Build first (optional)', 'text', d.buildCommand, 'npm run build');
  const srcField = field('Local folder to upload', 'text', d.sourceDir || '.', 'dist');
  const remoteField = field('Remote folder (under the FTP root)', 'text', d.remoteDir || '.', '.');
  const excludeField = field('Extra excludes (comma separated)', 'text', (d.excludes || []).join(', '), 'tests, *.map');
  const cmdField = field('Deploy command', 'text', d.command, 'npm run deploy');

  const ftpOnly = [srcField, remoteField, excludeField];
  const syncFields = () => {
    ftpOnly.forEach((f) => f.classList.toggle('hidden', typeSel.value !== 'ftp'));
    cmdField.classList.toggle('hidden', typeSel.value !== 'command');
  };
  typeSel.onchange = syncFields;

  dep.append(buildField, ...ftpOnly, cmdField);
  syncFields();

  const depActions = el('div', 'actions');
  const saveDep = el('button', 'primary-btn', 'Save');
  saveDep.onclick = async () => {
    p.deploy = {
      type: typeSel.value,
      buildCommand: buildField.querySelector('input').value.trim(),
      sourceDir: srcField.querySelector('input').value.trim() || '.',
      remoteDir: remoteField.querySelector('input').value.trim() || '.',
      command: cmdField.querySelector('input').value.trim(),
      excludes: excludeField.querySelector('input').value.split(',').map((s) => s.trim()).filter(Boolean),
    };
    await saveProjects();
    renderTabBar();
    renderSettings();
    toast('Deploy target saved');
  };
  depActions.appendChild(saveDep);
  dep.appendChild(depActions);
  dep.appendChild(el('p', 'hint', 'FTP deploys upload only files that differ by size or timestamp, and always skip .git, node_modules and .env. Run a dry run first to see exactly what would change.'));
  body.appendChild(dep);

  /* --- tabs + run commands --- */
  const meta = state.meta[p.id] || { caps: { tasks: [] }, tabs: {} };
  const tabsSec = el('section');
  tabsSec.appendChild(el('h2', null, 'Tabs for this project'));

  const detected = [];
  if (meta.caps.git) detected.push('git');
  if (meta.caps.node) detected.push('node');
  if (meta.caps.php) detected.push('php');
  if (meta.caps.docker) detected.push('docker');
  if (meta.caps.env) detected.push('.env');
  tabsSec.appendChild(el('p', 'hint', detected.length
    ? `Detected: ${detected.join(', ')}. Optional tabs are shown automatically — tick to force one on or off.`
    : 'Nothing detected on disk — this looks like a plain site. Tick a box to force a tab on anyway.'));

  const OPTIONAL = [
    ['run', 'Run', meta.caps.tasks.length > 0 || (p.runCommands || []).length > 0],
    ['git', 'Git', !!meta.caps.git],
    ['deploy', 'Deploy', !!(p.deploy && p.deploy.type) || !!(p.ftp && p.ftp.host)],
    ['cpanel', 'cPanel', !!(p.cpanelTabs && p.cpanelTabs.length)],
    ['ftp', 'FTP', !!(p.ftp && p.ftp.host)],
    ['pods', 'Pods', !!(p.cpod && p.cpod.server) || !!meta.caps.pod || (!!meta.caps.node && !!(p.cpanelTabs && p.cpanelTabs.length))],
    ['hosting', 'Hosting', !!(p.cpanelTabs && p.cpanelTabs.length) || !!(p.hosting && p.hosting.user)],
  ];
  const overrides = { ...(p.tabs || {}) };
  for (const [id, label, auto] of OPTIONAL) {
    const row = el('label', 'check');
    row.style.padding = '4px 0';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = typeof overrides[id] === 'boolean' ? overrides[id] : auto;
    cb.onchange = () => { overrides[id] = cb.checked; };
    row.appendChild(cb);
    row.appendChild(document.createTextNode(` ${label}${auto ? ' (detected)' : ''}`));
    tabsSec.appendChild(row);
  }

  const tabActions = el('div', 'actions');
  const saveTabs = el('button', 'primary-btn', 'Save tabs');
  saveTabs.onclick = async () => {
    p.tabs = overrides;
    await saveProjects();
    renderTabBar();
    showTab(slotTab(state.focusedSlot), state.focusedSlot, true);
    renderSettings();
    toast('Tabs updated');
  };
  const resetTabs = el('button', 'ghost-btn', 'Reset to auto');
  resetTabs.onclick = async () => {
    p.tabs = {};
    await saveProjects();
    renderTabBar();
    showTab(slotTab(state.focusedSlot), state.focusedSlot, true);
    renderSettings();
    toast('Back to auto-detection');
  };
  tabActions.append(saveTabs, resetTabs);
  tabsSec.appendChild(tabActions);
  body.appendChild(tabsSec);

  /* --- run commands --- */
  const runSec = el('section');
  runSec.appendChild(el('h2', null, 'Run commands'));
  runSec.appendChild(el('p', 'hint', meta.caps.tasks.length
    ? `${meta.caps.tasks.length} command${meta.caps.tasks.length === 1 ? '' : 's'} found automatically (npm scripts, artisan, compose). Add your own below — deploy scripts, watchers, anything.`
    : 'Add commands to run from the Run tab — a dev server, a deploy script, docker compose.'));

  const cmdWrap = el('div');
  const working = (p.runCommands || []).map((c) => ({ ...c }));
  const drawCmds = () => {
    cmdWrap.innerHTML = '';
    working.forEach((cmd, i) => {
      const row = el('div', 'sub-row');
      const label = document.createElement('input');
      label.className = 'label-in';
      label.value = cmd.label || '';
      label.placeholder = 'Label';
      label.oninput = () => { cmd.label = label.value; };
      const command = document.createElement('input');
      command.value = cmd.command || '';
      command.placeholder = 'docker compose up';
      command.oninput = () => { cmd.command = command.value; };
      const del = el('button', 'ghost-btn', '✕');
      del.onclick = () => { working.splice(i, 1); drawCmds(); };
      row.append(label, command, del);
      cmdWrap.appendChild(row);
    });
  };
  drawCmds();
  runSec.appendChild(cmdWrap);

  const runActions = el('div', 'actions');
  const addCmd = el('button', 'ghost-btn', '+ Command');
  addCmd.onclick = () => { working.push({ id: 'c' + (working.length + 1), label: '', command: '' }); drawCmds(); };
  const saveCmds = el('button', 'primary-btn', 'Save');
  saveCmds.onclick = async () => {
    p.runCommands = working.filter((c) => c.command.trim());
    await saveProjects();
    renderTabBar();
    renderSettings();
    toast('Run commands saved');
  };
  runActions.append(addCmd, saveCmds);
  runSec.appendChild(runActions);
  body.appendChild(runSec);

  /* --- github --- */
  const gh = el('section');
  gh.appendChild(el('h2', null, 'GitHub account'));
  gh.appendChild(el('p', 'hint',
    'Used to clone your private repositories. Hangar keeps the token in your OS credential store, '
    + 'and falls back to the GitHub CLI when nothing is linked.'));
  const ghPanel = githubAccountPanel();
  gh.appendChild(ghPanel.root);
  ghPanel.refresh();
  body.appendChild(gh);

  /* --- profiles --- */
  renderProfilesSection(body);

  /* --- global --- */
  const glob = el('section');
  glob.appendChild(el('h2', null, 'Hangar'));

  const themeField = el('div', 'field');
  themeField.appendChild(el('label', null, 'Theme'));
  const themeSel = document.createElement('select');
  for (const t of THEMES) themeSel.appendChild(new Option(t.label, t.id));
  themeSel.value = currentThemeId();
  themeSel.onchange = () => { applyTheme(themeSel.value); toast(`${THEMES.find((t) => t.id === themeSel.value).label} theme`); };
  themeField.appendChild(themeSel);
  glob.appendChild(themeField);

  const devRootField = field('Dev root folder (scanned by “+”, per profile)', 'text', state.devRoot, '/Users/you/Documents/dev');
  glob.appendChild(devRootField);
  const rootActions = el('div', 'actions');
  const saveRoot = el('button', 'ghost-btn', 'Save folder');
  saveRoot.onclick = async () => {
    const devRoot = devRootField.querySelector('input').value.trim();
    if (!devRoot) return toast('Enter a folder path', true);
    await api('/api/projects', { method: 'POST', body: { projects: state.projects, devRoot } });
    await refreshState();
    renderSettings();
    toast('Dev root saved for this profile');
  };
  rootActions.appendChild(saveRoot);
  glob.appendChild(rootActions);
  const cs = state.codeServer || {};
  const info = el('div', 'field');
  info.appendChild(el('label', null, 'code-server'));
  const csLine = el('div', 'hint', `${cs.state}${cs.binary ? ' · ' + cs.binary : ''}${cs.error ? ' · ' + cs.error : ''}`);
  info.appendChild(csLine);
  glob.appendChild(info);

  const globActions = el('div', 'actions');
  const startCs = el('button', 'ghost-btn', 'Start');
  startCs.onclick = async () => {
    state.codeServer = await api('/api/codeserver/start', { method: 'POST' });
    renderCodeServerPill();
    renderSettings();
  };
  const stopCs = el('button', 'ghost-btn', 'Stop');
  stopCs.onclick = async () => {
    state.codeServer = await api('/api/codeserver/stop', { method: 'POST' });
    renderCodeServerPill();
    renderSettings();
  };
  globActions.append(startCs, stopCs);
  glob.appendChild(globActions);
  glob.appendChild(el('p', 'hint', `Projects file: ${tildePath(state.configFile || '~/.hangar/projects.json')} · dev root: ${tildePath(state.devRoot)}`));
  body.appendChild(glob);
}

function field(labelText, type, value, placeholder) {
  const wrap = el('div', 'field');
  wrap.appendChild(el('label', null, labelText));
  const input = document.createElement('input');
  input.type = type;
  input.value = value == null ? '' : value;
  if (placeholder) input.placeholder = placeholder;
  wrap.appendChild(input);
  return wrap;
}

async function saveProjects() {
  await api('/api/projects', { method: 'POST', body: { projects: state.projects } });
  await refreshState();
}

async function removeProject(p) {
  if (!confirm(`Remove "${p.name}" from Hangar? The folder on disk is not touched.`)) return;
  await api(`/api/projects/${p.id}`, { method: 'DELETE' });
  for (const kind of ['terminal', 'claude']) {
    const entry = state.terms.get(termKey(p.id, kind));
    if (entry) {
      try { entry.ws.close(); } catch (_) {}
      entry.term.dispose();
      entry.host.remove();
      state.terms.delete(termKey(p.id, kind));
    }
  }
  const host = state.codeHosts.get(p.id);
  if (host) { host.remove(); state.codeHosts.delete(p.id); }
  state.cpanelHosts.forEach((h, key) => {
    if (key.startsWith(p.id + ':')) { h.remove(); state.cpanelHosts.delete(key); }
  });
  if (state.activeId === p.id) state.activeId = null;
  await refreshState();
  if (state.projects.length) selectProject(state.projects[0].id);
  else renderEmpty();
}

/* --------------------------------------------------------------- modal */

function openModal(title, buildBody, buttons) {
  $('#modal-title').textContent = title;
  const body = $('#modal-body');
  body.innerHTML = '';
  buildBody(body);
  setModalButtons(buttons);
  // Cancels a dismissal still in flight, so reopening within the exit window
  // does not get hidden by the previous close.
  clearTimeout(modalCloseTimer);
  $('#modal-backdrop').classList.remove('hidden', 'closing');
}

let modalCloseTimer = null;

/**
 * Tabs inside a modal, with an underline that slides between them and panes
 * that enter from whichever side you came from.
 *
 * `defs` are { id, label, build } — build() returns the pane. Returns a select()
 * to drive it, which must be called once the modal is actually on screen: the
 * indicator is positioned by measuring the tab button, and a hidden button has
 * no width.
 */
function buildModalTabs(body, defs, onSelect) {
  const tabs = el('div', 'modal-tabs');
  const indicator = el('div', 'modal-tab-ink');
  const panes = el('div', 'modal-panes');
  const buttons = {};
  const built = {};
  let active = null;

  function select(id, initial) {
    if (!initial && id === active) return;
    const previous = active;
    active = id;
    for (const d of defs) {
      buttons[d.id].classList.toggle('on', d.id === id);
      const pane = built[d.id];
      pane.classList.toggle('hidden', d.id !== id);
      if (d.id === id && !initial) {
        const forward = defs.findIndex((x) => x.id === previous) < defs.findIndex((x) => x.id === id);
        pane.classList.remove('from-left', 'from-right');
        void pane.offsetWidth; // restart the animation even on a repeat move
        pane.classList.add(forward ? 'from-right' : 'from-left');
      }
    }
    // Positioned and sized purely by transform. Animating `width` would make
    // the browser lay the tab strip out again on every frame of the slide;
    // translate + scaleX is composited and never touches layout.
    const btn = buttons[id];
    indicator.style.transform = `translateX(${btn.offsetLeft}px) scaleX(${btn.offsetWidth})`;
    if (onSelect) onSelect(id, built[id]);
  }

  for (const d of defs) {
    const btn = el('button', 'modal-tab', d.label);
    btn.onclick = () => select(d.id);
    buttons[d.id] = btn;
    tabs.appendChild(btn);

    const pane = d.build();
    pane.classList.add('modal-pane');
    built[d.id] = pane;
    panes.appendChild(pane);
  }
  tabs.appendChild(indicator);
  body.append(tabs, panes);

  return { select, pane: (id) => built[id] };
}

/** Swaps the footer, so a dialog whose tabs need different actions can retitle them. */
function setModalButtons(buttons) {
  const foot = $('#modal-foot');
  foot.innerHTML = '';
  for (const b of buttons) {
    if (!b) continue;
    const btn = el('button', b.cls || 'ghost-btn', b.label);
    if (b.id) btn.id = b.id;
    if (b.disabled) btn.disabled = true;
    btn.onclick = () => b.onClick(closeModal);
    foot.appendChild(btn);
  }
}

/**
 * Dismissal is animated, but faster than arrival: opening is the user deciding,
 * closing is the system getting out of the way. Hiding outright would make a
 * dialog that took 220ms to arrive vanish in a single frame.
 */
function closeModal() {
  const backdrop = $('#modal-backdrop');
  if (backdrop.classList.contains('hidden')) return;
  clearTimeout(modalCloseTimer);
  backdrop.classList.add('closing');
  modalCloseTimer = setTimeout(() => {
    backdrop.classList.add('hidden');
    backdrop.classList.remove('closing');
  }, 140);
}

/**
 * Two ways in: a folder that already exists, or one that does not exist yet and
 * has to be cloned first. They share a dialog because they answer the same
 * question — "which folder is this project?" — and differ only in whether git
 * runs on the way.
 */
async function openAddDialog(startTab) {
  let candidates = [];
  try { candidates = (await api('/api/scan')).candidates; } catch (_) {}
  const checked = new Set();
  const canBrowse = !!(window.hangar && window.hangar.pickFolder);

  let pathInput = null;
  let urlInput = null;
  let nameInput = null;
  let destLine = null;
  let progress = null;
  let ghPanel = null;
  let repoBox = null;
  let ghAccount = { signedIn: false };
  let ghRepos = { repos: [] };
  let activeTab = startTab === 'clone' ? 'clone' : 'folder';
  let cloneJob = null;
  let pollTimer = null;
  let selectTab = null;

  /* ---------------------------------------------------------- folder pane */

  function buildFolderPane() {
    const pane = el('div', 'pane-body');

    const field = el('div', 'field');
    field.appendChild(el('label', null, 'Project folder'));
    const row = el('div', 'input-row');
    pathInput = document.createElement('input');
    pathInput.placeholder = canBrowse ? 'Choose or type a folder path' : tildePath(state.devRoot || '') + '/my-project';
    row.appendChild(pathInput);
    if (canBrowse) {
      const browse = el('button', 'ghost-btn browse-btn', 'Browse…');
      browse.onclick = async () => {
        browse.classList.add('busy');
        try {
          const picked = await window.hangar.pickFolder({
            title: 'Choose a project folder',
            defaultPath: state.devRoot || undefined,
            buttonLabel: 'Add project',
          });
          if (picked) {
            pathInput.value = picked;
            flashField(pathInput);
          }
        } catch (err) {
          toast(err.message, true);
        } finally {
          browse.classList.remove('busy');
        }
      };
      row.appendChild(browse);
    }
    field.appendChild(row);
    pane.appendChild(field);

    if (candidates.length) {
      pane.appendChild(el('label', null, `Or pick from ${candidates.length} folders in your dev root:`));
      const list = el('div', 'scan-list');
      candidates.forEach((c, i) => {
        const row2 = el('label', 'scan-row');
        // A short stagger so a long list arrives as a wave instead of a wall.
        row2.style.animationDelay = `${Math.min(i, 8) * 40}ms`;
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.onchange = () => {
          if (cb.checked) checked.add(c.path); else checked.delete(c.path);
          row2.classList.toggle('picked', cb.checked);
        };
        row2.appendChild(cb);
        const wrap = el('div', 'sname');
        wrap.appendChild(el('div', null, c.name));
        wrap.appendChild(el('div', 'spath', tildePath(c.path)));
        row2.appendChild(wrap);
        list.appendChild(row2);
      });
      pane.appendChild(list);
    }
    return pane;
  }

  /* ---------------------------------------------------------- clone pane */

  function buildClonePane() {
    const pane = el('div', 'pane-body');

    ghPanel = githubAccountPanel((acct) => {
      ghAccount = acct;
      if (acct.signedIn) loadRepos();
      else repoBox.classList.add('hidden');
    });
    pane.appendChild(ghPanel.root);

    repoBox = el('div', 'gh-repos hidden');
    pane.appendChild(repoBox);

    const field = el('div', 'field');
    field.appendChild(el('label', null, 'Repository'));
    urlInput = document.createElement('input');
    urlInput.placeholder = 'https://github.com/owner/repo — or just owner/repo';
    urlInput.spellcheck = false;
    field.appendChild(urlInput);
    pane.appendChild(field);

    const nameField = el('div', 'field');
    nameField.appendChild(el('label', null, 'Folder name (optional)'));
    nameInput = document.createElement('input');
    nameInput.placeholder = 'taken from the repository';
    nameField.appendChild(nameInput);
    pane.appendChild(nameField);

    destLine = el('div', 'dest-line', 'Clones into your dev root.');
    pane.appendChild(destLine);

    progress = buildProgress();
    pane.appendChild(progress.root);

    let debounce = null;
    const refreshPreview = () => {
      clearTimeout(debounce);
      debounce = setTimeout(updateDestination, 280);
    };
    urlInput.oninput = refreshPreview;
    nameInput.oninput = refreshPreview;
    urlInput.onkeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); startClone(); }
    };

    ghPanel.refresh();
    return pane;
  }

  /* ---------------------------------------------------------- repo picker */

  async function loadRepos(fresh) {
    repoBox.classList.remove('hidden');
    repoBox.innerHTML = '';
    repoBox.appendChild(el('div', 'gh-loading', 'Loading your repositories…'));
    try {
      ghRepos = await api(`/api/github/repos${fresh ? '?fresh=1' : ''}`);
    } catch (err) {
      ghRepos = { repos: [], error: err.message };
    }
    renderRepos();
  }

  function renderRepos() {
    repoBox.innerHTML = '';
    if (ghRepos.error) {
      repoBox.appendChild(el('div', 'gh-warn', ghRepos.error));
      return;
    }
    if (!ghRepos.repos.length) {
      repoBox.appendChild(el('div', 'gh-loading', 'No repositories found for this account.'));
      return;
    }

    const head = el('div', 'gh-repos-head');
    const filter = document.createElement('input');
    filter.placeholder = `Search ${ghRepos.repos.length} repositories…`;
    filter.className = 'gh-filter';
    head.appendChild(filter);
    const refresh = el('button', 'ghost-btn small', 'Refresh');
    refresh.onclick = () => loadRepos(true);
    head.appendChild(refresh);
    repoBox.appendChild(head);

    const list = el('div', 'gh-list');
    repoBox.appendChild(list);

    if (ghRepos.truncated) {
      repoBox.appendChild(el('div', 'gh-source',
        'Showing your most recently updated repositories — paste a URL for anything older.'));
    }

    // Only the first render animates. Filtering rebuilds the list on every
    // keystroke, and replaying the entrance there turns typing into a strobe.
    let firstDraw = true;
    const draw = (needle) => {
      list.innerHTML = '';
      const shown = ghRepos.repos
        .filter((r) => !needle || r.slug.toLowerCase().includes(needle))
        .slice(0, 60);
      if (!shown.length) {
        list.appendChild(el('div', 'gh-loading', 'No match'));
        firstDraw = false;
        return;
      }
      shown.forEach((r, i) => {
        const row = el('button', 'gh-repo' + (firstDraw ? ' enter' : ''));
        if (firstDraw) row.style.animationDelay = `${Math.min(i, 8) * 40}ms`;
        const main = el('div', 'gh-repo-main');
        main.appendChild(el('span', 'gh-repo-name', r.slug));
        if (r.private) main.appendChild(el('span', 'gh-tag', 'private'));
        if (r.fork) main.appendChild(el('span', 'gh-tag muted', 'fork'));
        row.appendChild(main);
        if (r.description) row.appendChild(el('div', 'gh-repo-desc', r.description));
        row.onclick = () => {
          urlInput.value = r.slug;
          nameInput.value = '';
          flashField(urlInput);
          for (const other of list.querySelectorAll('.gh-repo.picked')) other.classList.remove('picked');
          row.classList.add('picked');
          updateDestination();
        };
        list.appendChild(row);
      });
      firstDraw = false;
    };

    draw('');
    let debounce = null;
    filter.oninput = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => draw(filter.value.trim().toLowerCase()), 120);
    };
  }

  async function updateDestination() {
    const url = urlInput.value.trim();
    if (!url) {
      destLine.className = 'dest-line';
      destLine.textContent = 'Clones into your dev root.';
      return;
    }
    try {
      const q = `url=${encodeURIComponent(url)}&name=${encodeURIComponent(nameInput.value.trim())}`;
      const preview = await api(`/api/git/clone/preview?${q}`);
      destLine.className = 'dest-line ok';
      destLine.textContent = `→ ${tildePath(preview.dir)}`;
    } catch (err) {
      destLine.className = 'dest-line bad';
      destLine.textContent = err.message;
    }
  }

  /* ---------------------------------------------------------- progress */

  function buildProgress() {
    const root = el('div', 'clone-progress hidden');
    const head = el('div', 'clone-head');
    const phase = el('span', 'clone-phase', 'Starting…');
    const pct = el('span', 'clone-pct', '0%');
    head.append(phase, pct);
    const track = el('div', 'clone-track');
    const fill = el('div', 'clone-fill');
    track.appendChild(fill);
    const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    check.setAttribute('viewBox', '0 0 32 32');
    check.setAttribute('class', 'clone-check hidden');
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
    circle.setAttribute('cx', '16'); circle.setAttribute('cy', '16'); circle.setAttribute('r', '14');
    const tick = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    tick.setAttribute('d', 'M9 16.5 L14 21.5 L23 11.5');
    check.append(circle, tick);
    root.append(head, track, check);
    return { root, phase, pct, fill, check };
  }

  function showProgress(job) {
    progress.root.classList.remove('hidden');
    progress.phase.textContent = job.phase || 'Working…';
    progress.pct.textContent = `${job.percent || 0}%`;
    // scaleX rather than width: the bar advances on the compositor instead of
    // relaying out the track on every progress tick.
    progress.fill.style.transform = `scaleX(${Math.max(0.02, (job.percent || 0) / 100)})`;
  }

  /* ---------------------------------------------------------- actions */

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  async function startClone() {
    if (cloneJob) return;
    const url = urlInput.value.trim();
    if (!url) { toast('Paste a repository URL first', true); return; }

    urlInput.disabled = true;
    nameInput.disabled = true;
    renderButtons();

    try {
      cloneJob = await api('/api/git/clone', {
        method: 'POST',
        // A connected account is simply used — there is no reason to clone as
        // a stranger when Hangar knows who you are.
        body: { url, name: nameInput.value.trim(), useAccount: !!ghAccount.signedIn },
      });
    } catch (err) {
      cloneJob = null;
      urlInput.disabled = false;
      nameInput.disabled = false;
      destLine.className = 'dest-line bad';
      destLine.textContent = err.message;
      renderButtons();
      return;
    }

    showProgress(cloneJob);
    renderButtons();
    pollTimer = setInterval(pollClone, 300);
  }

  async function pollClone() {
    let job;
    try {
      job = await api(`/api/git/clone/job?jobId=${encodeURIComponent(cloneJob.id)}`);
    } catch (_) {
      return; // a dropped poll is not a failure; the next one will tell us
    }
    cloneJob = job;
    showProgress(job);
    if (job.status === 'running') return;

    stopPolling();
    if (job.status === 'done') {
      progress.phase.textContent = `Cloned into ${job.name}`;
      // Stops the sheen: an infinite animation behind a finished dialog is a
      // compositor loop with nobody watching it.
      progress.root.classList.add('done');
      progress.check.classList.remove('hidden');
      await refreshState();
      if (job.project) {
        flashProject(job.project.id);
        selectProject(job.project.id);
      }
      // Let the checkmark finish drawing (~440ms) before the dialog leaves.
      setTimeout(closeModal, 750);
      return;
    }

    progress.root.classList.add('failed');
    progress.phase.textContent = job.status === 'cancelled' ? 'Cancelled' : 'Failed';
    destLine.className = 'dest-line bad';
    destLine.textContent = job.error || 'Clone failed';
    cloneJob = null;
    urlInput.disabled = false;
    nameInput.disabled = false;
    renderButtons();
  }

  async function addFolders(close) {
    const typed = pathInput.value.trim();
    const paths = [...checked];
    if (typed) paths.push(typed);
    if (!paths.length) { toast('Pick a folder first', true); return; }

    let added = null;
    for (const p of paths) {
      try {
        const res = await api('/api/projects/add', { method: 'POST', body: { path: p } });
        added = added || res.project;
      } catch (err) {
        toast(err.message, true);
      }
    }
    await refreshState();
    if (added) {
      flashProject(added.id);
      selectProject(added.id);
    } else if (!state.activeId && state.projects.length) {
      selectProject(state.projects[0].id);
    }
    close();
  }

  /* ---------------------------------------------------------- chrome */

  function renderButtons() {
    if (activeTab === 'folder') {
      return setModalButtons([
        { label: 'Cancel', onClick: (close) => close() },
        { label: 'Add', cls: 'primary-btn', onClick: addFolders },
      ]);
    }
    const cloning = !!cloneJob && cloneJob.status === 'running';
    setModalButtons([
      {
        label: cloning ? 'Stop' : 'Cancel',
        onClick: (close) => {
          if (!cloning) return close();
          api('/api/git/clone/cancel', { method: 'POST', body: { jobId: cloneJob.id } }).catch(() => {});
        },
      },
      {
        label: cloning ? 'Cloning…' : 'Clone',
        cls: 'primary-btn',
        disabled: cloning,
        onClick: () => startClone(),
      },
    ]);
  }

  openModal('Add a project', (body) => {
    const tabs = buildModalTabs(body, [
      { id: 'folder', label: 'Folder', build: buildFolderPane },
      { id: 'clone', label: 'Clone from GitHub', build: buildClonePane },
    ], (id) => {
      activeTab = id;
      renderButtons();
      const focus = id === 'clone' ? urlInput : pathInput;
      if (focus) setTimeout(() => focus.focus(), 60);
    });
    selectTab = tabs.select;
  }, []);

  // Only now is the modal on screen, so the tab button has a width to measure.
  selectTab(activeTab, true);

  // The dialog can be dismissed by Escape or the backdrop, neither of which
  // routes through this function — so watch for it going away and stop polling.
  const guard = setInterval(() => {
    if (!$('#modal-backdrop').classList.contains('hidden')) return;
    stopPolling();
    clearInterval(guard);
  }, 500);
}

/**
 * The GitHub account row: who Hangar clones as, and the controls to change it.
 *
 * Self-contained so it can sit both in the Add-project dialog (where you need
 * it in the moment) and in Settings (where you look for it later). `onChange`
 * fires whenever the account changes, so the repository picker can follow.
 */
function githubAccountPanel(onChange) {
  const root = el('div', 'gh-account loading');
  root.textContent = 'Checking your GitHub account…';
  let account = { signedIn: false };

  function announce() {
    if (onChange) onChange(account);
  }

  async function refresh(fresh) {
    root.className = 'gh-account loading';
    root.textContent = 'Checking your GitHub account…';
    try {
      account = await api(`/api/github/account${fresh ? '?fresh=1' : ''}`);
    } catch (err) {
      account = { signedIn: false, hint: err.message };
    }
    render();
    announce();
  }

  function render() {
    root.className = 'gh-account';
    root.innerHTML = '';

    if (!account.signedIn) {
      const connect = el('button', 'primary-btn small', 'Connect');
      connect.onclick = showConnectForm;
      root.append(
        el('span', 'gh-dot'),
        describe('No GitHub account', account.hint || 'Connect one to clone private repositories.'),
        el('span', 'spacer'),
        connect,
      );
      return;
    }

    const actions = el('div', 'gh-actions');
    if (account.source === 'linked') {
      const out = el('button', 'ghost-btn small', 'Disconnect');
      out.onclick = async () => {
        out.disabled = true;
        try {
          const res = await api('/api/github/disconnect', { method: 'POST' });
          account = res.account;
          toast('GitHub account disconnected');
          render();
          announce();
        } catch (err) {
          toast(err.message, true);
          out.disabled = false;
        }
      };
      actions.appendChild(out);
    } else {
      // Signed in through the gh CLI. Linking a token makes it Hangar's own,
      // which is what keeps working if gh is uninstalled or logged out.
      const link = el('button', 'ghost-btn small', 'Link a token');
      link.onclick = showConnectForm;
      actions.appendChild(link);
    }

    root.append(
      el('span', 'gh-dot on'),
      describe(account.login, account.source === 'linked' ? 'linked to Hangar' : 'from the GitHub CLI'),
      el('span', 'spacer'),
      actions,
    );

    if (account.canClonePrivate === false) {
      root.appendChild(el('div', 'gh-warn',
        'This token cannot see private repositories — it is missing the "repo" scope.'));
    }
  }

  function describe(title, sub) {
    const who = el('div', 'gh-who');
    who.appendChild(el('strong', null, title));
    who.appendChild(el('span', 'gh-source', sub));
    return who;
  }

  /** The token form replaces the row in place, so nothing below it jumps. */
  function showConnectForm() {
    root.className = 'gh-account connecting';
    root.innerHTML = '';

    const row = el('div', 'input-row');
    const token = document.createElement('input');
    token.type = 'password';
    token.placeholder = 'ghp_… or github_pat_…';
    token.spellcheck = false;
    token.autocomplete = 'off';
    const save = el('button', 'primary-btn small', 'Connect');
    const cancel = el('button', 'ghost-btn small', 'Cancel');
    row.append(token, save, cancel);

    const status = el('div', 'gh-warn hidden');

    const submit = async () => {
      const value = token.value.trim();
      if (!value) return token.focus();
      save.disabled = cancel.disabled = true;
      save.textContent = 'Checking…';
      status.classList.add('hidden');
      try {
        const res = await api('/api/github/connect', { method: 'POST', body: { token: value } });
        token.value = '';
        account = res.account;
        toast(res.warning || `Connected to GitHub as ${res.login}`, !!res.warning);
        render();
        announce();
      } catch (err) {
        status.textContent = err.message;
        status.classList.remove('hidden');
        save.disabled = cancel.disabled = false;
        save.textContent = 'Connect';
        token.focus();
      }
    };
    save.onclick = submit;
    token.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } };
    cancel.onclick = render;

    const open = el('button', 'linkish', 'Create a token on GitHub →');
    open.onclick = () => api('/api/open-external', {
      method: 'POST',
      body: { url: account.tokenPage || 'https://github.com/settings/tokens' },
    }).catch((err) => toast(err.message, true));

    root.append(
      el('div', 'gh-connect-head', 'Paste a GitHub personal access token'),
      el('div', 'gh-source', 'It is kept in your OS credential store, never in Hangar’s config. '
        + 'The "repo" scope is what lets it see private repositories.'),
      row, open, status,
    );
    setTimeout(() => token.focus(), 60);
  }

  return { root, refresh, get account() { return account; } };
}

/* =============================================================== team vault */

/**
 * Secrets meant to leave this machine, and the teammates allowed to receive
 * them.
 *
 * The dialog is deliberately blunt about trust: an unverified teammate is shown
 * as unverified everywhere, and cannot be picked as a recipient at all. That is
 * the one rule the whole design rests on, so it is never a subtle grey label.
 */
async function openTeamDialog(startTab) {
  let data = { me: {}, peers: [], secrets: [] };
  try {
    data = await api('/api/team');
  } catch (err) {
    return toast(err.message, true);
  }

  let secretsPane = null;
  let peersPane = null;
  let machinePane = null;
  let tabs = null;
  let lanState = { enabled: false, found: [] };
  let lanTimer = null;

  try {
    lanState = await api('/api/team/lan');
  } catch (_) { /* the tab simply shows it as off */ }

  /** What the panes actually care about: who is reachable right now. */
  const lanSignature = (state) => (state.found || [])
    .map((m) => `${m.fingerprint}:${m.verified}`).sort().join('|') + `#${state.enabled}`;

  /**
   * Refreshes the discovered list while the dialog is open and LAN is on.
   *
   * Redrawing only when the reachable set changes is not just tidiness: these
   * draws rebuild every row from scratch, so a redraw on every tick would
   * replay each row's entrance animation every four seconds.
   */
  function pollLan() {
    clearInterval(lanTimer);
    let previous = lanSignature(lanState);
    lanTimer = setInterval(async () => {
      if ($('#modal-backdrop').classList.contains('hidden')) return clearInterval(lanTimer);
      if (!lanState.enabled) return;
      try {
        const next = await api('/api/team/lan');
        const signature = lanSignature(next);
        lanState = next;
        if (signature === previous) return;
        previous = signature;
        if (machinePane && !machinePane.classList.contains('hidden')) drawMachine();
        drawSecrets();
      } catch (_) {}
    }, 4000);
  }

  async function reload() {
    data = await api('/api/team');
    drawSecrets();
    drawPeers();
    drawMachine();
  }

  const verifiedPeers = () => data.peers.filter((p) => p.verified);

  /* ---------------------------------------------------------- secrets */

  function drawSecrets() {
    secretsPane.innerHTML = '';

    if (!data.secrets.length) {
      secretsPane.appendChild(el('p', 'hint',
        'Nothing in the vault yet. Secrets here are encrypted on disk and can be sealed for a verified teammate.'));
    }

    const list = el('div', 'vault-list');
    data.secrets.forEach((s, i) => {
      const row = el('div', 'vault-row');
      row.style.animationDelay = `${Math.min(i, 8) * 40}ms`;

      const pick = document.createElement('input');
      pick.type = 'checkbox';
      pick.className = 'vault-pick';
      pick.dataset.id = s.id;
      row.appendChild(pick);

      const main = el('div', 'vault-main');
      const title = el('div', 'vault-name');
      title.appendChild(el('span', null, s.name));
      if (s.from) title.appendChild(el('span', 'gh-tag muted', `from ${s.from}`));
      main.appendChild(title);
      const value = el('div', 'vault-value', '••••••••••••');
      main.appendChild(value);
      if (s.note) main.appendChild(el('div', 'gh-source', s.note));
      row.appendChild(main);

      const actions = el('div', 'vault-actions');
      const reveal = el('button', 'ghost-btn small', 'Reveal');
      reveal.onclick = async () => {
        if (reveal.textContent === 'Hide') {
          value.textContent = '••••••••••••';
          value.classList.remove('shown');
          reveal.textContent = 'Reveal';
          return;
        }
        try {
          const full = await api(`/api/team/secrets/${s.id}/reveal`, { method: 'POST' });
          value.textContent = full.value;
          value.classList.add('shown');
          reveal.textContent = 'Hide';
        } catch (err) {
          toast(err.message, true);
        }
      };
      const copy = el('button', 'ghost-btn small', 'Copy');
      copy.onclick = async () => {
        try {
          const full = await api(`/api/team/secrets/${s.id}/reveal`, { method: 'POST' });
          await navigator.clipboard.writeText(full.value);
          toast(`${s.name} copied`);
        } catch (err) {
          toast(err.message, true);
        }
      };
      const drop = el('button', 'ghost-btn small danger', 'Delete');
      drop.onclick = async () => {
        if (drop.textContent !== 'Sure?') { drop.textContent = 'Sure?'; setTimeout(() => { drop.textContent = 'Delete'; }, 2500); return; }
        try {
          await api(`/api/team/secrets/${s.id}`, { method: 'DELETE' });
          await reload();
        } catch (err) {
          toast(err.message, true);
        }
      };
      actions.append(reveal, copy, drop);
      row.appendChild(actions);
      list.appendChild(row);
    });
    secretsPane.appendChild(list);

    /* --- new secret --- */
    const form = el('div', 'vault-form');
    form.appendChild(el('label', null, 'Add a secret'));
    const nameIn = document.createElement('input');
    nameIn.placeholder = 'Name — e.g. Staging database password';
    const valueIn = document.createElement('input');
    valueIn.type = 'password';
    valueIn.placeholder = 'Value';
    valueIn.autocomplete = 'off';
    const noteIn = document.createElement('input');
    noteIn.placeholder = 'Note (optional)';
    const add = el('button', 'primary-btn small', 'Add to vault');
    add.onclick = async () => {
      try {
        await api('/api/team/secrets', {
          method: 'POST',
          body: { name: nameIn.value, value: valueIn.value, note: noteIn.value },
        });
        nameIn.value = valueIn.value = noteIn.value = '';
        await reload();
        toast('Added to the vault');
      } catch (err) {
        toast(err.message, true);
      }
    };
    form.append(nameIn, valueIn, noteIn, add);
    secretsPane.appendChild(form);

    /* --- share --- */
    const share = el('div', 'vault-share');
    share.appendChild(el('label', null, 'Share the ticked secrets with'));

    if (!verifiedPeers().length) {
      share.appendChild(el('p', 'hint',
        data.peers.length
          ? 'No verified teammates yet — verify one on the Teammates tab first.'
          : 'No teammates yet. Add one on the Teammates tab.'));
    } else {
      const chooser = el('div', 'peer-chooser');
      for (const p of verifiedPeers()) {
        const label = el('label', 'peer-choice');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.dataset.peer = p.id;
        label.append(cb, el('span', null, p.name));
        chooser.appendChild(label);
      }
      share.appendChild(chooser);

      const make = el('button', 'primary-btn small', 'Create encrypted bundle');
      const out = el('textarea', 'bundle-out hidden');
      out.readOnly = true;
      make.onclick = async () => {
        const secretIds = [...secretsPane.querySelectorAll('.vault-pick:checked')].map((c) => c.dataset.id);
        const peerIds = [...share.querySelectorAll('input[data-peer]:checked')].map((c) => c.dataset.peer);
        try {
          const bundle = await api('/api/team/share', { method: 'POST', body: { secretIds, peerIds } });
          out.value = JSON.stringify(bundle);
          out.classList.remove('hidden');
          await navigator.clipboard.writeText(out.value).catch(() => {});
          toast('Bundle created and copied — send it however you like');
        } catch (err) {
          toast(err.message, true);
        }
      };
      share.append(make, out);
      share.appendChild(el('p', 'hint',
        'The bundle is already encrypted for those teammates only, so it is safe to send over chat or email.'));

      // A verified teammate who is also on the network right now can be handed
      // the bundle directly, skipping the copy-and-paste.
      const online = (lanState.found || []).filter((m) => m.verified);
      if (lanState.enabled && online.length) {
        const direct = el('div', 'lan-send');
        direct.appendChild(el('label', null, 'Or send straight over the local network'));
        for (const m of online) {
          const go = el('button', 'ghost-btn small', `Send to ${m.peerName}`);
          go.onclick = async () => {
            const secretIds = [...secretsPane.querySelectorAll('.vault-pick:checked')].map((c) => c.dataset.id);
            if (!secretIds.length) return toast('Tick the secrets to send first', true);
            go.disabled = true;
            go.textContent = 'Sending…';
            try {
              const res = await api('/api/team/lan/send', {
                method: 'POST',
                body: { secretIds, peerId: m.peerId, fingerprint: m.fingerprint },
              });
              toast(`Delivered ${res.imported} secret(s) to ${m.peerName}`);
            } catch (err) {
              toast(err.message, true);
            } finally {
              go.disabled = false;
              go.textContent = `Send to ${m.peerName}`;
            }
          };
          direct.appendChild(go);
        }
        share.appendChild(direct);
      }
    }
    secretsPane.appendChild(share);
  }

  /* ---------------------------------------------------------- teammates */

  function drawPeers() {
    peersPane.innerHTML = '';

    if (!data.peers.length) {
      peersPane.appendChild(el('p', 'hint', 'No teammates yet. Paste the invite they sent you below.'));
    }

    const list = el('div', 'vault-list');
    data.peers.forEach((p, i) => {
      const row = el('div', 'vault-row');
      row.style.animationDelay = `${Math.min(i, 8) * 40}ms`;

      const main = el('div', 'vault-main');
      const title = el('div', 'vault-name');
      title.appendChild(el('span', null, p.name));
      title.appendChild(el('span', p.verified ? 'gh-tag ok' : 'gh-tag', p.verified ? 'verified' : 'unverified'));
      main.appendChild(title);
      main.appendChild(el('div', 'fingerprint', p.fingerprint));
      row.appendChild(main);

      const actions = el('div', 'vault-actions');
      if (!p.verified) {
        const verify = el('button', 'primary-btn small', 'Verify');
        verify.onclick = () => {
          const form = el('div', 'verify-form');
          form.appendChild(el('div', 'gh-source',
            'Ask them to read their fingerprint out loud — on a call, in person, anywhere but here — and type it in.'));
          const input = document.createElement('input');
          input.placeholder = 'ABCD-1234-…';
          input.spellcheck = false;
          const ok = el('button', 'primary-btn small', 'Confirm');
          const err = el('div', 'gh-warn hidden');
          ok.onclick = async () => {
            try {
              await api(`/api/team/peers/${p.id}/verify`, { method: 'POST', body: { fingerprint: input.value } });
              toast(`${p.name} verified`);
              await reload();
            } catch (e) {
              err.textContent = e.message;
              err.classList.remove('hidden');
            }
          };
          input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); ok.click(); } };
          form.append(input, ok, err);
          row.appendChild(form);
          verify.disabled = true;
          setTimeout(() => input.focus(), 60);
        };
        actions.appendChild(verify);
      }
      const drop = el('button', 'ghost-btn small danger', 'Remove');
      drop.onclick = async () => {
        if (drop.textContent !== 'Sure?') { drop.textContent = 'Sure?'; setTimeout(() => { drop.textContent = 'Remove'; }, 2500); return; }
        await api(`/api/team/peers/${p.id}`, { method: 'DELETE' });
        await reload();
      };
      actions.appendChild(drop);
      row.appendChild(actions);
      list.appendChild(row);
    });
    peersPane.appendChild(list);

    const form = el('div', 'vault-form');
    form.appendChild(el('label', null, 'Add a teammate'));
    const nameIn = document.createElement('input');
    nameIn.placeholder = 'What to call them';
    const inviteIn = document.createElement('textarea');
    inviteIn.placeholder = 'Paste the invite they sent you';
    inviteIn.rows = 3;
    const add = el('button', 'primary-btn small', 'Add teammate');
    add.onclick = async () => {
      let invite;
      try {
        invite = JSON.parse(inviteIn.value.trim());
      } catch (_) {
        return toast('That invite is not valid — paste the whole thing', true);
      }
      try {
        const res = await api('/api/team/peers', {
          method: 'POST',
          body: { signPublic: invite.signPublic, boxPublic: invite.boxPublic, name: nameIn.value || invite.name },
        });
        inviteIn.value = '';
        nameIn.value = '';
        await reload();
        if (res.warning) toast(res.warning, true);
        else toast(`${res.peer.name} added — verify their fingerprint next`);
      } catch (err) {
        toast(err.message, true);
      }
    };
    form.append(nameIn, inviteIn, add);
    peersPane.appendChild(form);

    /* --- receive --- */
    const receive = el('div', 'vault-form');
    receive.appendChild(el('label', null, 'Receive a bundle'));
    const bundleIn = document.createElement('textarea');
    bundleIn.placeholder = 'Paste an encrypted bundle a teammate sent you';
    bundleIn.rows = 3;
    const open = el('button', 'primary-btn small', 'Open bundle');
    open.onclick = async () => {
      let bundle;
      try {
        bundle = JSON.parse(bundleIn.value.trim());
      } catch (_) {
        return toast('That is not a valid bundle', true);
      }
      try {
        const res = await api('/api/team/receive', { method: 'POST', body: { bundle } });
        bundleIn.value = '';
        await reload();
        toast(res.imported.length
          ? `Imported ${res.imported.length} secret(s) from ${res.from}`
          : 'Nothing in that bundle was for this machine', !res.imported.length);
        tabs.select('secrets');
      } catch (err) {
        toast(err.message, true);
      }
    };
    receive.append(bundleIn, open);
    peersPane.appendChild(receive);
  }

  /* ---------------------------------------------------------- this machine */

  function drawMachine() {
    machinePane.innerHTML = '';

    const form = el('div', 'vault-form');
    form.appendChild(el('label', null, 'What teammates should call this machine'));
    const nameIn = document.createElement('input');
    nameIn.value = data.me.name || '';
    nameIn.placeholder = 'e.g. Dana — laptop';
    nameIn.onchange = async () => {
      try {
        await api('/api/team/name', { method: 'POST', body: { name: nameIn.value } });
        await reload();
      } catch (err) {
        toast(err.message, true);
      }
    };
    form.appendChild(nameIn);
    machinePane.appendChild(form);

    const idBox = el('div', 'gh-account');
    const who = el('div', 'gh-who');
    who.appendChild(el('strong', null, 'This machine’s fingerprint'));
    who.appendChild(el('div', 'fingerprint big', data.me.fingerprint || '—'));
    who.appendChild(el('span', 'gh-source',
      'Read this out to a teammate so they can verify you. It is not a secret.'));
    idBox.append(el('span', 'gh-dot on'), who);
    machinePane.appendChild(idBox);

    const inviteBtn = el('button', 'primary-btn small', 'Copy my invite');
    inviteBtn.onclick = async () => {
      try {
        const invite = await api('/api/team/invite');
        await navigator.clipboard.writeText(JSON.stringify(invite));
        toast('Invite copied — send it to your teammate');
      } catch (err) {
        toast(err.message, true);
      }
    };
    machinePane.appendChild(inviteBtn);
    machinePane.appendChild(el('p', 'hint',
      'An invite contains only public keys. Sending it to the wrong person costs you nothing.'));

    /* --- lan --- */
    const lanBox = el('div', 'vault-form');
    const lanHead = el('div', 'input-row');
    lanHead.appendChild(el('label', null, 'Share over the local network'));
    const toggle = el('button', 'ghost-btn small', lanState.enabled ? 'Turn off' : 'Turn on');
    toggle.onclick = async () => {
      toggle.disabled = true;
      try {
        lanState = await api('/api/team/lan', { method: 'POST', body: { on: !lanState.enabled } });
        drawMachine();
        if (lanState.enabled) pollLan();
      } catch (err) {
        toast(err.message, true);
        toggle.disabled = false;
      }
    };
    lanHead.append(el('span', 'spacer'), toggle);
    lanBox.appendChild(lanHead);
    lanBox.appendChild(el('p', 'hint',
      'Announces this machine to teammates on the same network and accepts bundles from them. '
      + 'Only bundles from teammates you have already verified are ever opened, so this stays off until you want it.'));

    if (lanState.error) lanBox.appendChild(el('div', 'gh-warn', lanState.error));

    if (lanState.enabled) {
      const found = lanState.found || [];
      if (!found.length) {
        lanBox.appendChild(el('div', 'gh-loading', 'No other machines seen yet.'));
      }
      for (const m of found) {
        const row = el('div', 'vault-row');
        const main = el('div', 'vault-main');
        const title = el('div', 'vault-name');
        title.appendChild(el('span', null, m.peerName || m.name || 'Unnamed machine'));
        title.appendChild(el('span', m.verified ? 'gh-tag ok' : 'gh-tag',
          m.verified ? 'verified' : m.peerId ? 'unverified' : 'not a teammate'));
        main.appendChild(title);
        main.appendChild(el('div', 'fingerprint', m.fingerprint));
        main.appendChild(el('span', 'gh-source', `${m.address}:${m.port}`));
        row.appendChild(main);
        lanBox.appendChild(row);
      }
      lanBox.appendChild(el('p', 'hint',
        'Seeing a machine here proves nothing about who it is. Add it as a teammate and check the '
        + 'fingerprint with them before sending anything.'));
    }
    machinePane.appendChild(lanBox);

    const danger = el('div', 'danger-zone');
    danger.appendChild(el('label', null, 'Reset'));
    danger.appendChild(el('p', 'hint',
      'Destroys this machine’s identity, its vault and every teammate. Secrets you have not shared elsewhere are gone for good.'));
    const reset = el('button', 'ghost-btn small danger', 'Reset team data');
    reset.onclick = async () => {
      if (reset.textContent !== 'Really reset?') {
        reset.textContent = 'Really reset?';
        setTimeout(() => { reset.textContent = 'Reset team data'; }, 3000);
        return;
      }
      try {
        await api('/api/team/reset', { method: 'POST' });
        await reload();
        toast('Team data reset');
      } catch (err) {
        toast(err.message, true);
      }
    };
    danger.appendChild(reset);
    machinePane.appendChild(danger);
  }

  openModal('Team secrets', (body) => {
    tabs = buildModalTabs(body, [
      { id: 'secrets', label: 'Secrets', build: () => (secretsPane = el('div', 'pane-body')) },
      { id: 'peers', label: 'Teammates', build: () => (peersPane = el('div', 'pane-body')) },
      { id: 'machine', label: 'This machine', build: () => (machinePane = el('div', 'pane-body')) },
    ]);
    drawSecrets();
    drawPeers();
    drawMachine();
  }, [{ label: 'Done', cls: 'primary-btn', onClick: (close) => close() }]);

  tabs.select(startTab || 'secrets', true);
}

/** Marks a project row so the eye can find it right after it appears. */
function flashProject(id) {
  state.justAdded = id;
  renderSidebar();
  setTimeout(() => {
    if (state.justAdded !== id) return;
    state.justAdded = null;
    renderSidebar();
  }, 1600);
}

/* --------------------------------------------------------------- wiring */

function wireSplitDivider() {
  const divider = $('#split-divider');
  const panes = $('#panes');
  let dragging = false;

  const move = (e) => {
    if (!dragging) return;
    const rect = panes.getBoundingClientRect();
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    state.splitPos = Math.min(85, Math.max(15, pct));
    panes.style.setProperty('--split', state.splitPos + '%');
  };
  const stop = () => {
    if (!dragging) return;
    dragging = false;
    panes.classList.remove('dragging');
    localStorage.setItem('hangar.splitPos', String(Math.round(state.splitPos)));
    refitTerminals();
  };

  divider.addEventListener('mousedown', (e) => {
    e.preventDefault();
    dragging = true;
    panes.classList.add('dragging');
  });
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', stop);
  divider.addEventListener('dblclick', () => {
    state.splitPos = 55;
    panes.style.setProperty('--split', '55%');
    localStorage.setItem('hangar.splitPos', '55');
    refitTerminals();
  });
}

function wireUi() {
  $('#filter').oninput = (e) => { state.filter = e.target.value; renderSidebar(); };
  $('#btn-add').onclick = () => openAddDialog('folder');
  $('#empty-add').onclick = () => openAddDialog('folder');
  $('#empty-clone').onclick = () => openAddDialog('clone');
  $('#btn-team').onclick = () => openTeamDialog();
  $('#btn-finder').onclick = () => {
    const p = activeProject();
    if (p) api('/api/reveal', { method: 'POST', body: { id: p.id, rel: '.' } });
  };
  $('#btn-palette').onclick = () => openPalette();
  $('#btn-split').onclick = toggleSplit;
  $('#btn-swap').onclick = swapSlots;

  // clipboard
  $('#profile-btn').onclick = toggleProfileMenu;

  // run
  $('#run-start').onclick = () => startRunTask(true);
  $('#run-stop').onclick = stopRunTask;
  $('#run-open').onclick = () => {
    const task = activeRunTask();
    if (task && task.url) api('/api/open-external', { method: 'POST', body: { url: task.url } }).catch((e) => toast(e.message, true));
  };

  // deploy
  $('#deploy-dry').onclick = () => startDeploy(true);
  $('#deploy-go').onclick = () => startDeploy(false);
  $('#deploy-cancel').onclick = async () => {
    if (!state.deploy.jobId) return;
    await api('/api/deploy/cancel', { method: 'POST', body: { jobId: state.deploy.jobId } });
    toast('Cancelling…');
  };

  // pods
  $('#pods-deploy').onclick = () => podsDeploy();
  $('#pods-refresh').onclick = () => { const p = activeProject(); if (p) showPods(p); };
  $('#pods-dashboard').onclick = () => {
    const info = state.pods.info;
    if (info && info.admin) openUrl(info.admin + '/');
  };

  // git
  $('#git-refresh').onclick = loadGitStatus;
  $('#git-stage-all').onclick = () => gitAction('Staged everything', () =>
    api('/api/git/stage', { method: 'POST', body: { id: state.activeId, all: true } }).then((status) => ({ status })));
  $('#git-unstage-all').onclick = () => gitAction('Unstaged everything', () => {
    const paths = (state.git.status?.files || []).filter((f) => f.staged).map((f) => f.path);
    if (!paths.length) return Promise.resolve({});
    return api('/api/git/unstage', { method: 'POST', body: { id: state.activeId, paths } }).then((status) => ({ status }));
  });
  $('#git-pull').onclick = () => gitAction('Pulled', () =>
    api('/api/git/pull', { method: 'POST', body: { id: state.activeId } }));
  $('#git-push').onclick = () => gitAction('Pushed', () =>
    api('/api/git/push', { method: 'POST', body: { id: state.activeId, branch: state.git.status?.branch } }));
  $('#git-commit-btn').onclick = async () => {
    const message = $('#git-message').value.trim();
    if (!message) return toast('Write a commit message first', true);
    const anyStaged = (state.git.status?.files || []).some((f) => f.staged);
    if (!anyStaged && !confirm('Nothing is staged. Stage every change and commit it?')) return;
    try {
      const result = await api('/api/git/commit', {
        method: 'POST',
        body: { id: state.activeId, message, stageAll: !anyStaged },
      });
      state.git.status = result.status;
      $('#git-message').value = '';
      $('#git-diff').innerHTML = '';
      renderGit();
      toast('Committed');
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('#git-message').onkeydown = (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $('#git-commit-btn').click();
  };

  $('#clip-grab').onclick = grabClip;
  $('#clip-new').onclick = () => openClipEditor(null);
  $('#clips-toggle').onclick = () => {
    state.clips.collapsed = !state.clips.collapsed;
    localStorage.setItem('hangar.clipsCollapsed', state.clips.collapsed ? '1' : '0');
    applyClipsCollapsed();
  };
  applyClipsCollapsed();

  // Clicking inside a pane makes it the target for the next tab click.
  $('#panes').addEventListener('mousedown', (e) => {
    if (!state.split) return;
    const pane = e.target.closest('.pane');
    if (!pane) return;
    const slot = pane.classList.contains('slot-b') ? 'b' : 'a';
    if (slot !== state.focusedSlot) {
      state.focusedSlot = slot;
      state.activeTab = slotTab(slot);
      renderPanes();
    }
  }, true);

  wireSplitDivider();

  $('#btn-collapse').onclick = () => {
    state.collapsed = !state.collapsed;
    localStorage.setItem('hangar.collapsed', state.collapsed ? '1' : '0');
    applyCollapsed();
    renderCodeServerPill();
  };

  // claude
  $('#claude-version').onchange = (e) => $('#claude-custom').classList.toggle('hidden', e.target.value !== 'custom');
  $('#claude-model').onchange = (e) => {
    const custom = $('#claude-model-custom');
    custom.classList.toggle('hidden', e.target.value !== 'custom');
    if (e.target.value === 'custom') custom.focus();
  };
  $('#claude-start').onclick = () => startClaude(false);
  $('#claude-restart').onclick = () => startClaude(true);

  // files
  $('#files-up').onclick = () => loadFiles(parentRel(state.files.rel));
  $('#files-refresh').onclick = () => loadFiles(state.files.rel);
  $('#files-hidden').onchange = (e) => { state.files.hidden = e.target.checked; loadFiles(state.files.rel); };

  // todo
  $('#todo-add').onclick = addTodo;
  $('#todo-input').onkeydown = (e) => { if (e.key === 'Enter') addTodo(); };
  $('#todo-show-done').onchange = (e) => { state.todo.showDone = e.target.checked; renderTodos(); };
  $('#todo-clear').onclick = async () => {
    const p = activeProject();
    const data = await api('/api/todos/clear-done', { method: 'POST', body: { id: p.id } });
    state.todo.items = data.items;
    renderTodos();
  };

  // cpanel
  $('#cpanel-external').onclick = () => {
    const tab = currentCpanelTab();
    if (tab) api('/api/open-external', { method: 'POST', body: { url: tab.url } }).catch((e) => toast(e.message, true));
  };
  $('#cpanel-reload').onclick = () => {
    const p = activeProject();
    const key = `${p.id}:${state.cpanel.activeIndex}`;
    const host = state.cpanelHosts.get(key);
    if (host) {
      const frame = host.querySelector('iframe');
      frame.src = frame.src;
    }
  };

  // ftp
  $('#ftp-local-up').onclick = () => loadFtpLocal(parentRel(state.ftp.localRel));
  $('#ftp-remote-up').onclick = () => loadFtpRemote(parentRel(state.ftp.remoteRel));
  const toggleAll = (side, navFn) => {
    const items = state.ftp[side + 'Items'] || [];
    const sel = state.ftp[side + 'Sel'];
    if (sel.size === items.length && items.length) sel.clear();
    else items.forEach((it) => sel.add(it.name));
    renderFtpPane(side, items, navFn);
  };
  $('#ftp-local-all').onclick = () => toggleAll('local', (item) => loadFtpLocal(item.rel));
  $('#ftp-remote-all').onclick = () => toggleAll('remote', (item) => {
    const next = state.ftp.remoteRel === '.' || !state.ftp.remoteRel ? item.name : `${state.ftp.remoteRel}/${item.name}`;
    loadFtpRemote(next);
  });

  $('#ftp-refresh').onclick = () => {
    loadFtpLocal(state.ftp.localRel);
    loadFtpRemote(state.ftp.remoteRel);
  };
  $('#ftp-test').onclick = async () => {
    const p = activeProject();
    try {
      const r = await api('/api/ftp/test', { method: 'POST', body: { id: p.id } });
      setFtpStatus(`Connected to ${r.host} in ${r.ms}ms — ${r.entries} items in ${r.root}`, 'ok');
    } catch (err) {
      setFtpStatus(err.message, 'bad');
    }
  };
  $('#ftp-upload').onclick = () => {
    const p = activeProject();
    const items = ftpSelectedItems('local');
    if (!items.length) return setFtpStatus('Tick some local files first.', 'bad');
    ftpAction(`Uploading ${items.length} item(s)`, async () => {
      const r = await api('/api/ftp/transfer', {
        method: 'POST',
        body: { id: p.id, direction: 'up', items, localRel: state.ftp.localRel, remoteRel: state.ftp.remoteRel },
      });
      await loadFtpRemote(state.ftp.remoteRel);
      setFtpStatus(`Uploaded ${r.sent} file(s)${r.failed ? `, ${r.failed} failed` : ''}`, r.failed ? 'bad' : 'ok');
      if (r.failed) toast(r.errors.join('\n'), true);
    });
  };
  $('#ftp-download').onclick = () => {
    const p = activeProject();
    const items = ftpSelectedItems('remote');
    if (!items.length) return setFtpStatus('Tick some remote files first.', 'bad');
    ftpAction(`Downloading ${items.length} item(s)`, async () => {
      const r = await api('/api/ftp/transfer', {
        method: 'POST',
        body: { id: p.id, direction: 'down', items, remoteRel: state.ftp.remoteRel, localRel: state.ftp.localRel },
      });
      await loadFtpLocal(state.ftp.localRel);
      setFtpStatus(`Downloaded ${r.sent} file(s)${r.failed ? `, ${r.failed} failed` : ''}`, r.failed ? 'bad' : 'ok');
      if (r.failed) toast(r.errors.join('\n'), true);
    });
  };
  $('#ftp-mkdir').onclick = () => {
    const p = activeProject();
    const name = prompt('New remote folder name:');
    if (!name) return;
    ftpAction(`Creating ${name}`, async () => {
      await api('/api/ftp/mkdir', { method: 'POST', body: { id: p.id, name, remoteRel: state.ftp.remoteRel } });
      await loadFtpRemote(state.ftp.remoteRel);
    });
  };
  $('#ftp-delete').onclick = () => {
    const p = activeProject();
    const items = ftpSelectedItems('remote');
    if (!items.length) return setFtpStatus('Tick the remote items to delete.', 'bad');
    if (!confirm(`Delete ${items.length} item(s) on the server? This cannot be undone.`)) return;
    ftpAction(`Deleting ${items.length} item(s)`, async () => {
      const r = await api('/api/ftp/delete', {
        method: 'POST',
        body: { id: p.id, items, remoteRel: state.ftp.remoteRel },
      });
      await loadFtpRemote(state.ftp.remoteRel);
      setFtpStatus(`Deleted ${r.removed} item(s)${r.errors.length ? `, ${r.errors.length} failed` : ''}`, r.errors.length ? 'bad' : 'ok');
    });
  };

  $('#modal-backdrop').onclick = (e) => { if (e.target.id === 'modal-backdrop') closeModal(); };

  // Command palette input
  $('#palette-input').addEventListener('input', () => { updatePaletteMode(); runPaletteQuery(); });
  $('#palette-backdrop').addEventListener('mousedown', (e) => { if (e.target.id === 'palette-backdrop') closePalette(); });

  document.addEventListener('keydown', (e) => {
    // Palette owns the keyboard while open.
    if (palette.open) {
      if (e.key === 'Escape') { e.preventDefault(); return closePalette(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); return movePalette(1); }
      if (e.key === 'ArrowUp') { e.preventDefault(); return movePalette(-1); }
      if (e.key === 'Enter') { e.preventDefault(); return runPaletteItem(palette.sel); }
      if ((e.ctrlKey && e.key === 'n')) { e.preventDefault(); return movePalette(1); }
      if ((e.ctrlKey && e.key === 'p')) { e.preventDefault(); return movePalette(-1); }
      if (e.key === 'Tab') {
        // Drill into the selected item's group as a mode when it maps to one.
        e.preventDefault();
        const it = palette.items[palette.sel] && palette.items[palette.sel].it;
        if (it && it.id.startsWith('project:')) enterPaletteMode('p ');
        else if (it && it.id.startsWith('file:')) enterPaletteMode('@');
        else movePalette(e.shiftKey ? -1 : 1);
        return;
      }
      return;
    }

    /*
     * Never a bare Ctrl. Terminals need Ctrl combos: Ctrl+[ IS Escape (how you
     * interrupt Claude), Ctrl+B/Ctrl+K are line editing, Ctrl+\ quits. Treating
     * Ctrl as a shortcut modifier swallowed all of them before they reached the
     * pty. See hasMod() for what each platform uses instead.
     */
    const mod = hasMod(e);
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); return openPalette(); }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'p') { e.preventDefault(); return openPalette('>'); }

    if (e.key === 'Escape') closeModal();

    if (!mod) return;
    const target = e.target;
    const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);

    // e.code, not e.key: Ctrl+Alt+1 on a non-US layout can report as something
    // other than "1", and the row of digits is what the user actually pressed.
    const digit = /^Digit([1-9])$/.exec(e.code || '');
    if (digit && Number(digit[1]) <= TABS.length) {
      e.preventDefault();
      showTab(TABS[Number(digit[1]) - 1].id, otherPane(e) ? otherSlot() : state.focusedSlot);
    }
    if (e.key === '\\') {
      e.preventDefault();
      if (e.shiftKey) swapSlots();
      else toggleSplit();
    }
    if (state.split && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && otherPane(e)) {
      e.preventDefault();
      state.focusedSlot = e.key === 'ArrowLeft' ? 'a' : 'b';
      state.activeTab = slotTab(state.focusedSlot);
      renderPanes();
    }
    if (e.key === 'b') {
      e.preventDefault();
      $('#btn-collapse').click();
    }
    if (e.key === 'f' && !typing) { e.preventDefault(); $('#filter').focus(); }
    // ⌘⇧C saves the current system clipboard into this project's clips.
    if (e.key.toLowerCase() === 'c' && e.shiftKey) { e.preventDefault(); grabClip(); }
    if (e.key === '[' || e.key === ']') {
      e.preventDefault();
      const idx = state.projects.findIndex((p) => p.id === state.activeId);
      if (idx < 0) return;
      const next = e.key === ']' ? (idx + 1) % state.projects.length
                                 : (idx - 1 + state.projects.length) % state.projects.length;
      selectProject(state.projects[next].id);
    }
  });

  window.addEventListener('resize', () => {
    for (const entry of state.terms.values()) {
      if (entry.host.classList.contains('active')) {
        try { entry.fit.fit(); } catch (_) {}
      }
    }
  });
}

/* =============================================================== command palette */

/**
 * Subsequence fuzzy match with scoring. Returns null when the query isn't a
 * subsequence of the text; otherwise a score (higher = better) plus the matched
 * character indices for highlighting. Rewards consecutive runs, matches at word
 * boundaries (/, -, _, space, camelCase, or the start), and early matches.
 */
function fuzzy(query, text) {
  if (!query) return { score: 0, hits: [] };
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let qi = 0;
  let score = 0;
  let run = 0;
  let lastMatch = -1;
  const hits = [];

  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] !== q[qi]) { run = 0; continue; }
    hits.push(ti);
    let pts = 1;
    const prev = ti > 0 ? text[ti - 1] : '';
    const boundary = ti === 0 || /[\/\-_. ]/.test(prev) || (prev >= 'a' && prev <= 'z' && text[ti] >= 'A' && text[ti] <= 'Z');
    if (boundary) pts += 8;
    if (lastMatch === ti - 1) { run++; pts += run * 4; } else run = 1;
    if (ti < 12) pts += (12 - ti) * 0.4; // prefer early matches
    score += pts;
    lastMatch = ti;
    qi++;
  }
  if (qi < q.length) return null;
  // Prefer shorter targets and exact-ish matches.
  score += Math.max(0, 20 - text.length) * 0.3;
  if (t === q) score += 50;
  else if (t.startsWith(q)) score += 16;
  return { score, hits };
}

function highlight(text, hits) {
  if (!hits || !hits.length) return document.createTextNode(text);
  const frag = document.createDocumentFragment();
  const set = new Set(hits);
  let run = '';
  let bold = false;
  const flush = () => {
    if (!run) return;
    if (bold) { const b = document.createElement('b'); b.textContent = run; frag.appendChild(b); }
    else frag.appendChild(document.createTextNode(run));
    run = '';
  };
  for (let i = 0; i < text.length; i++) {
    const isHit = set.has(i);
    if (isHit !== bold) { flush(); bold = isHit; }
    run += text[i];
  }
  flush();
  return frag;
}

const palette = {
  open: false,
  mode: null,          // null | {key, label, prefix}
  query: '',
  items: [],           // current result list
  sel: 0,
  fileCache: { id: null, files: [] },
  recent: JSON.parse(localStorage.getItem('hangar.palRecent') || '{}'),
  token: 0,
};

const PAL_MODES = {
  '>': { key: 'command', label: 'Commands' },
  'p ': { key: 'project', label: 'Projects' },
  '@': { key: 'file', label: 'Files' },
  'c ': { key: 'clip', label: 'Clipboard' },
  't ': { key: 'todo', label: 'Todo' },
};

function bumpRecent(id) {
  palette.recent[id] = (palette.recent[id] || 0) + 1;
  // Keep the map from growing forever.
  const entries = Object.entries(palette.recent).sort((a, b) => b[1] - a[1]).slice(0, 60);
  palette.recent = Object.fromEntries(entries);
  localStorage.setItem('hangar.palRecent', JSON.stringify(palette.recent));
}

const svgMini = (name) => {
  const s = svgIcon(name);
  return s;
};

/** Every action the palette can run, assembled fresh so it reflects context. */
function buildCommands() {
  const p = activeProject();
  const cmds = [];
  const add = (c) => cmds.push(c);

  // Tabs (only those visible for this project)
  if (p) {
    for (const tab of TABS.filter((t) => tabsFor(p.id).includes(t.id))) {
      add({
        id: `tab:${tab.id}`, title: `Go to ${tab.label}`, group: 'Navigation',
        icon: tab.id, hint: keyHint(`⌘${TABS.findIndex((x) => x.id === tab.id) + 1}`),
        run: () => showTab(tab.id, state.focusedSlot),
      });
    }
    add({ id: 'tab:other', title: 'Open tab in the other pane…', group: 'Navigation', icon: 'run',
      run: () => enterPaletteMode('>', 'send ') });
  }

  // View
  add({ id: 'view:split', title: state.split ? 'Turn off split view' : 'Split view', group: 'View',
    icon: 'files', hint: keyHint('⌘\\'), run: toggleSplit });
  if (state.split) add({ id: 'view:swap', title: 'Swap panes', group: 'View', icon: 'files', hint: keyHint('⌘⇧\\'), run: swapSlots });
  add({ id: 'view:sidebar', title: state.collapsed ? 'Expand sidebar' : 'Collapse sidebar', group: 'View',
    icon: 'files', hint: keyHint('⌘B'), run: () => $('#btn-collapse').click() });
  add({ id: 'view:reload', title: 'Reload window', group: 'View', icon: 'run', run: () => location.reload() });

  // Themes
  for (const t of THEMES) add({
    id: `theme:${t.id}`, title: `Theme: ${t.label}`, group: 'Theme', icon: 'settings',
    sub: currentThemeId() === t.id ? 'current' : '', run: () => applyTheme(t.id),
  });

  // Profiles
  for (const prof of state.profiles.profiles || []) add({
    id: `profile:${prof.id}`, title: `Profile: ${prof.name}`, group: 'Profiles', icon: 'settings',
    sub: prof.id === state.profiles.active ? 'active' : `${prof.projects} projects`,
    run: () => switchProfile(prof.id),
  });

  // Getting a project in the first place — reachable with none selected, which
  // is exactly when you need them.
  add({ id: 'act:add', title: 'Add projects…', group: 'Project', icon: 'files', run: () => openAddDialog('folder') });
  add({ id: 'act:clone', title: 'Clone a repository from GitHub…', group: 'Project', icon: 'git',
    run: () => openAddDialog('clone') });
  add({ id: 'team:secrets', title: 'Team: shared secrets…', group: 'Team', icon: 'settings',
    run: () => openTeamDialog('secrets') });
  add({ id: 'team:peers', title: 'Team: teammates…', group: 'Team', icon: 'settings',
    run: () => openTeamDialog('peers') });
  add({ id: 'team:me', title: 'Team: this machine’s fingerprint', group: 'Team', icon: 'settings',
    run: () => openTeamDialog('machine') });

  if (!p) return cmds;

  // Project-scoped actions
  add({ id: 'act:finder', title: `Reveal project in ${FILE_MANAGER}`, group: 'Project', icon: 'files',
    run: () => api('/api/reveal', { method: 'POST', body: { id: p.id, rel: '.' } }) });
  add({ id: 'act:settings', title: 'Project settings', group: 'Project', icon: 'settings', run: () => showTab('settings') });

  // Claude
  add({ id: 'claude:start', title: 'Claude: Start / focus', group: 'Claude', icon: 'claude',
    run: () => { showTab('claude'); startClaude(false); } });
  add({ id: 'claude:restart', title: 'Claude: Restart session', group: 'Claude', icon: 'claude',
    run: () => { showTab('claude'); startClaude(true); } });
  // One command per permission mode: `claude --permission-mode <mode>` in the
  // project's Claude terminal.
  for (const m of state.claude.permissionModes || []) {
    const name = m.id === 'default' ? 'default permissions' : permissionLabel(m.id);
    add({ id: `claude:mode:${m.id}`, title: `Claude: Start with ${name}`, group: 'Claude', icon: 'claude',
      sub: m.id === 'default' ? 'claude' : `claude --permission-mode ${m.id}`,
      run: () => startClaudeWithMode(m.id) });
  }

  const meta = state.meta[p.id] || { tabs: {}, caps: {} };

  // Git
  if (meta.tabs.git) {
    add({ id: 'git:open', title: 'Git: Status', group: 'Git', icon: 'git', run: () => showTab('git') });
    add({ id: 'git:pull', title: 'Git: Pull', group: 'Git', icon: 'git', run: () => { showTab('git'); setTimeout(() => $('#git-pull').click(), 200); } });
    add({ id: 'git:push', title: 'Git: Push', group: 'Git', icon: 'git', run: () => { showTab('git'); setTimeout(() => $('#git-push').click(), 200); } });
    add({ id: 'git:stageall', title: 'Git: Stage all changes', group: 'Git', icon: 'git', run: () => { showTab('git'); setTimeout(() => $('#git-stage-all').click(), 200); } });
    add({ id: 'git:commit', title: 'Git: Commit…', group: 'Git', icon: 'git', run: () => { showTab('git'); setTimeout(() => $('#git-message').focus(), 250); } });
  }

  // Run tasks
  if (meta.tabs.run) {
    for (const task of state.run.tasks.length ? state.run.tasks : []) {
      add({ id: `run:${task.id}`, title: `Run: ${task.label}`, group: 'Run', icon: 'run',
        sub: task.running ? 'running' : task.command,
        run: () => { showTab('run'); state.run.activeId = task.id; renderRunBar(); showRunTask(); startRunTask(false); } });
    }
    add({ id: 'run:open', title: 'Run: open tab', group: 'Run', icon: 'run', run: () => showTab('run') });
  }

  // Deploy
  if (meta.tabs.deploy) {
    add({ id: 'deploy:dry', title: 'Deploy: Dry run', group: 'Deploy', icon: 'deploy', run: () => { showTab('deploy'); setTimeout(() => startDeploy(true), 200); } });
    add({ id: 'deploy:go', title: 'Deploy: Deploy now', group: 'Deploy', icon: 'deploy', run: () => { showTab('deploy'); setTimeout(() => startDeploy(false), 200); } });
  }

  // Pods (cpod on cPanel)
  if (meta.tabs.pods) {
    add({ id: 'pods:open', title: 'Pods: Open', group: 'Pods', icon: 'pods', run: () => showTab('pods') });
    if (p.cpod && p.cpod.server) {
      add({ id: 'pods:deploy', title: 'Pods: Deploy to cPanel', group: 'Pods', icon: 'pods', run: () => { showTab('pods'); setTimeout(() => podsDeploy(), 600); } });
    }
  }

  // Hosting (cPanel account through its API)
  if (meta.tabs.hosting) {
    const go = (view) => () => { state.hosting.view = view; state.hosting.db = null; showTab('hosting'); };
    add({ id: 'hosting:overview', title: 'Hosting: Overview', group: 'Hosting', icon: 'hosting', sub: 'Account usage, this project’s domains and databases', run: go('overview') });
    add({ id: 'hosting:domains', title: 'Hosting: Domains', group: 'Hosting', icon: 'hosting', sub: 'Subdomains, addon domains, SSL, routing to cpod', run: go('domains') });
    add({ id: 'hosting:databases', title: 'Hosting: Databases', group: 'Hosting', icon: 'hosting', sub: 'MySQL databases, users, stats and browsing', run: go('databases') });
    add({ id: 'hosting:new-site', title: 'Hosting: New site', group: 'Hosting', icon: 'hosting', sub: 'Domain + database + deploy in one go', run: () => { showTab('hosting'); setTimeout(() => openNewSite(activeProject()), 400); } });
  }

  // cPanel subtabs
  for (const [i, tab] of (p.cpanelTabs || []).entries()) add({
    id: `cpanel:${i}`, title: `cPanel: ${tab.label}`, group: 'cPanel', icon: 'cpanel', sub: tab.url,
    run: () => { showTab('cpanel'); state.cpanel.activeIndex = i; showCpanel(p); },
  });

  // Clipboard + Todo shortcuts
  add({ id: 'clip:grab', title: 'Clipboard: Save current clipboard', group: 'Clipboard', icon: 'files', hint: keyHint('⌘⇧C'), run: grabClip });
  add({ id: 'clip:new', title: 'Clipboard: New clip…', group: 'Clipboard', icon: 'files', run: () => openClipEditor(null) });
  add({ id: 'todo:add', title: 'Todo: Add task…', group: 'Todo', icon: 'todo', run: () => { showTab('todo'); setTimeout(() => $('#todo-input').focus(), 200); } });

  return cmds;
}

/* -------- providers per mode -------- */

function providerProjects(query) {
  return state.projects.map((p) => ({
    id: `project:${p.id}`, title: p.name, group: 'Projects', icon: 'files',
    sub: tildePath(p.path), _text: p.name + ' ' + p.path,
    run: () => selectProject(p.id),
  }));
}

function providerClips(query) {
  return (state.clips.items || []).map((c) => ({
    id: `clip:${c.id}`, title: clipLabel(c), group: 'Clipboard', icon: 'files',
    sub: (c.pinned ? '★ ' : '') + `${String(c.text).split('\n').length} line(s)`,
    run: () => copyClip(c, String(c.text).split('\n').length),
  }));
}

function providerTodos(query) {
  return (state.todo.items || []).map((t) => ({
    id: `todo:${t.id}`, title: t.text, group: 'Todo', icon: 'todo',
    sub: t.done ? 'done' : (t.priority ? 'priority' : 'open'),
    run: () => { showTab('todo'); patchTodo(t.id, { done: !t.done }); },
  }));
}

async function providerFiles(query) {
  const p = activeProject();
  if (!p) return [];
  if (palette.fileCache.id !== p.id) {
    try {
      const data = await api(`/api/files/flat?id=${encodeURIComponent(p.id)}`);
      palette.fileCache = { id: p.id, files: data.files };
    } catch (_) {
      palette.fileCache = { id: p.id, files: [] };
    }
  }
  return palette.fileCache.files.map((rel) => ({
    id: `file:${rel}`, title: rel.split('/').pop(), group: 'Files', icon: 'files',
    sub: rel, _text: rel,
    run: () => openFileFromPalette(rel),
  }));
}

function openFileFromPalette(rel) {
  const p = activeProject();
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.';
  showTab('files', state.focusedSlot);
  loadFiles(dir).then(() => {
    const name = rel.split('/').pop();
    const rows = [...document.querySelectorAll('#file-list .file-row')];
    const row = rows.find((r) => r.textContent.includes(name));
    if (row) row.click();
  });
}

/* -------- palette engine -------- */

function openPalette(prefill) {
  palette.open = true;
  palette.mode = null;
  $('#palette-backdrop').classList.remove('hidden');
  const input = $('#palette-input');
  input.value = prefill || '';
  updatePaletteMode();
  input.focus();
  runPaletteQuery();
}

function closePalette() {
  palette.open = false;
  $('#palette-backdrop').classList.add('hidden');
}

function enterPaletteMode(prefix, prefill) {
  const input = $('#palette-input');
  input.value = prefix + (prefill || '');
  updatePaletteMode();
  runPaletteQuery();
  input.focus();
}

/** Reads any active prefix (>, @, p, c, t) and shows the mode chip. */
function updatePaletteMode() {
  const raw = $('#palette-input').value;
  palette.mode = null;
  for (const [prefix, mode] of Object.entries(PAL_MODES)) {
    if (raw.startsWith(prefix)) { palette.mode = { ...mode, prefix }; break; }
  }
  const chip = $('#palette-mode');
  chip.classList.toggle('hidden', !palette.mode);
  if (palette.mode) chip.textContent = palette.mode.label;
}

async function runPaletteQuery() {
  const raw = $('#palette-input').value;
  const mode = palette.mode;
  const q = mode ? raw.slice(mode.prefix.length) : raw;
  palette.query = q;

  if (raw === '?') return renderPaletteHelp();

  const myToken = ++palette.token;
  let pool = [];

  if (!mode) {
    // Global: commands + projects + (if there's a query) files.
    pool = [...buildCommands(), ...providerProjects(q)];
    if (q.length >= 2) {
      const files = await providerFiles(q);
      if (myToken !== palette.token) return;
      pool = pool.concat(files);
    }
  } else if (mode.key === 'command') {
    pool = buildCommands();
  } else if (mode.key === 'project') {
    pool = providerProjects(q);
  } else if (mode.key === 'file') {
    pool = await providerFiles(q);
    if (myToken !== palette.token) return;
  } else if (mode.key === 'clip') {
    pool = providerClips(q);
  } else if (mode.key === 'todo') {
    pool = providerTodos(q);
  }

  let items;
  if (!q) {
    // No query: recency-ranked, capped.
    items = pool
      .map((it) => ({ it, hits: [], score: (palette.recent[it.id] || 0) * 100 }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 40);
  } else {
    items = [];
    for (const it of pool) {
      const m = fuzzy(q, it._text || it.title);
      if (m) {
        // Fuzzy against the visible title too, so highlights land there.
        const titleMatch = fuzzy(q, it.title) || { hits: [] };
        items.push({ it, hits: titleMatch.hits, score: m.score + (palette.recent[it.id] || 0) * 6 });
      }
    }
    items.sort((a, b) => b.score - a.score);
    items = items.slice(0, 50);
  }

  palette.items = items;
  palette.sel = 0;
  renderPalette();
}

function renderPaletteHelp() {
  const box = $('#palette-results');
  box.innerHTML = '';
  const rows = [
    ['(type)', 'Search commands, projects and files at once'],
    ['>', 'Commands only'],
    ['p ', 'Jump to a project'],
    ['@', 'Find a file in this project'],
    ['c ', 'Search this project’s clips'],
    ['t ', 'Search this project’s todos'],
  ];
  const g = el('div', 'pal-group', 'Modes — type a prefix');
  box.appendChild(g);
  for (const [k, v] of rows) {
    const item = el('div', 'pal-item');
    item.appendChild(el('span', 'pal-hint', k.trim() || '…'));
    const body = el('div', 'pal-body');
    body.appendChild(el('div', 'pal-title', v));
    item.appendChild(body);
    item.onclick = () => enterPaletteMode(k === '(type)' ? '' : k);
    box.appendChild(item);
  }
}

function renderPalette() {
  const box = $('#palette-results');
  box.innerHTML = '';
  $('#palette-hint').textContent = palette.items.length ? `${palette.items.length} result${palette.items.length === 1 ? '' : 's'}` : '';

  if (!palette.items.length) {
    box.appendChild(el('div', 'pal-empty', palette.query ? 'No matches' : 'Start typing…'));
    return;
  }

  let lastGroup = null;
  palette.items.forEach((entry, idx) => {
    const it = entry.it;
    if (it.group && it.group !== lastGroup) {
      box.appendChild(el('div', 'pal-group', it.group));
      lastGroup = it.group;
    }
    const row = el('div', 'pal-item' + (idx === palette.sel ? ' sel' : ''));
    row.dataset.idx = idx;

    const icon = el('span', 'pal-icon');
    if (it.icon && ICONS[it.icon]) icon.appendChild(svgMini(it.icon));
    else icon.textContent = '›';
    row.appendChild(icon);

    const body = el('div', 'pal-body');
    const title = el('div', 'pal-title');
    title.appendChild(highlight(it.title, entry.hits));
    body.appendChild(title);
    if (it.sub) body.appendChild(el('div', 'pal-sub', it.sub));
    row.appendChild(body);

    if (it.hint) row.appendChild(el('span', 'pal-hint', it.hint));

    row.onmousemove = () => { if (palette.sel !== idx) { palette.sel = idx; paintSelection(); } };
    row.onclick = () => runPaletteItem(idx);
    box.appendChild(row);
  });
  scrollSelIntoView();
}

function paintSelection() {
  document.querySelectorAll('#palette-results .pal-item').forEach((r) => {
    r.classList.toggle('sel', Number(r.dataset.idx) === palette.sel);
  });
  scrollSelIntoView();
}

function scrollSelIntoView() {
  const sel = document.querySelector(`#palette-results .pal-item[data-idx="${palette.sel}"]`);
  if (sel) sel.scrollIntoView({ block: 'nearest' });
}

function movePalette(delta) {
  if (!palette.items.length) return;
  palette.sel = (palette.sel + delta + palette.items.length) % palette.items.length;
  paintSelection();
}

function runPaletteItem(idx) {
  const entry = palette.items[idx];
  if (!entry) return;
  bumpRecent(entry.it.id);
  closePalette();
  try { entry.it.run(); } catch (err) { toast(err.message, true); }
}

boot().catch((err) => {
  document.body.innerHTML = `<div class="empty active"><h1>Hangar failed to start</h1><p>${err.message}</p></div>`;
});
