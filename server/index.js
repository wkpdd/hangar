'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const config = require('./config');
const { PtyManager, shellEnv } = require('./ptyman');
const { commandShell, interactiveShell, quoteArg, which, runCapture, isWindows } = require('./shell');
const { CodeServer } = require('./codeserver');
const todos = require('./todos');
const clips = require('./clips');
const clone = require('./clone');
const github = require('./github');
const team = require('./team');
const lan = require('./lan');
const profiles = require('./profiles');
const capabilities = require('./capabilities');
const git = require('./git');
const deploy = require('./deploy');
const cpod = require('./cpod');
const hosting = require('./hosting');
const secrets = require('./secrets');
const ftp = require('./ftp');

const PORT = Number(process.env.HANGAR_PORT || 7788);
const CODE_PORT = Number(process.env.HANGAR_CODE_PORT || 7789);

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor/xterm', express.static(path.join(__dirname, '..', 'node_modules', '@xterm', 'xterm')));
app.use('/vendor/addon-fit', express.static(path.join(__dirname, '..', 'node_modules', '@xterm', 'addon-fit')));
app.use('/vendor/addon-web-links', express.static(path.join(__dirname, '..', 'node_modules', '@xterm', 'addon-web-links')));

const ptys = new PtyManager();
const codeServer = new CodeServer(CODE_PORT);

// ---------------------------------------------------------------- projects

function getProject(id) {
  return config.load().projects.find((p) => p.id === id);
}

/** Detected capabilities + resolved tab visibility, per project. */
function projectMeta(projects) {
  const out = {};
  for (const p of projects) {
    const caps = capabilities.detect(p);
    out[p.id] = { caps, tabs: capabilities.visibleTabs(p, caps) };
  }
  return out;
}

app.get('/api/state', (req, res) => {
  const cfg = config.load();
  res.json({
    projects: cfg.projects,
    meta: projectMeta(cfg.projects),
    devRoot: cfg.devRoot,
    codeServer: codeServer.info(),
    sessions: ptys.status(),
    claude: claudeInfo(),
    configFile: config.configFile(),
    profiles: profiles.list(),
    home: os.homedir(),
    todoCounts: todos.counts(cfg.projects.map((p) => p.id)),
    clipCounts: clips.counts(cfg.projects.map((p) => p.id)),
    ftpSaved: Object.fromEntries(
      cfg.projects.map((p) => [p.id, secrets.hasPassword(p.id, p.ftp && p.ftp.user)])
    ),
  });
});

app.get('/api/scan', (req, res) => {
  res.json({ candidates: config.scan(config.load()) });
});

app.post('/api/projects', (req, res) => {
  const cfg = config.load();
  const incoming = Array.isArray(req.body.projects) ? req.body.projects : [];
  const byId = new Map(cfg.projects.map((p) => [p.id, p]));
  cfg.projects = incoming.map((p) => config.normalizeProject(p, byId.get(p.id)));
  if (req.body.devRoot) cfg.devRoot = req.body.devRoot;
  config.save(cfg);
  res.json({ projects: cfg.projects, devRoot: cfg.devRoot });
});

app.post('/api/projects/add', (req, res) => {
  const cfg = config.load();
  const dir = String(req.body.path || '').replace(/^~/, os.homedir());
  if (!dir || !fs.existsSync(dir)) {
    return res.status(400).json({ error: 'Path does not exist: ' + dir });
  }
  if (cfg.projects.some((p) => p.path === dir)) {
    return res.status(409).json({ error: 'Project already added' });
  }
  const project = config.normalizeProject({ ...req.body, path: dir });
  cfg.projects.push(project);
  config.save(cfg);
  res.json({ project, projects: cfg.projects });
});

/* ---------------------------------------------------------------- team */

/** Every one of these can throw a message meant for a person; send it as-is. */
function teamRoute(handler) {
  return (req, res) => {
    try {
      res.json(handler(req));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };
}

app.get('/api/team', teamRoute(() => ({
  me: team.me(),
  peers: team.listPeers(),
  secrets: team.listSecrets(),
})));

app.post('/api/team/name', teamRoute((req) => team.setName(req.body.name)));
app.get('/api/team/invite', teamRoute(() => team.invite()));

app.post('/api/team/peers', teamRoute((req) => team.addPeer(req.body)));
app.post('/api/team/peers/:id/verify', teamRoute((req) => team.verifyPeer(req.params.id, req.body.fingerprint)));
app.delete('/api/team/peers/:id', teamRoute((req) => team.removePeer(req.params.id)));

app.post('/api/team/secrets', teamRoute((req) => ({ secrets: team.saveSecret(req.body) })));
app.delete('/api/team/secrets/:id', teamRoute((req) => ({ secrets: team.removeSecret(req.params.id) })));

/**
 * Deliberately a POST: a secret's value should not end up in a URL, where it
 * would be the one part of a request that tends to get logged.
 */
app.post('/api/team/secrets/:id/reveal', teamRoute((req) => team.revealSecret(req.params.id)));

app.get('/api/team/lan', teamRoute(() => lan.status()));
app.post('/api/team/lan', teamRoute((req) => (req.body.on ? lan.start() : lan.stop())));

app.post('/api/team/lan/send', async (req, res) => {
  try {
    const bundle = team.makeBundle({ secretIds: req.body.secretIds, peerIds: [req.body.peerId] });
    const result = await lan.send(req.body.fingerprint, bundle);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/team/share', teamRoute((req) => team.makeBundle(req.body)));
app.post('/api/team/receive', teamRoute((req) => team.openBundle(req.body.bundle)));
app.post('/api/team/reset', teamRoute(() => team.reset()));

/* ---------------------------------------------------------------- clone */

/** Registers a freshly cloned folder, so the project exists the moment git is done. */
function adoptClone(job) {
  const cfg = config.load();
  const existing = cfg.projects.find((p) => p.path === job.dir);
  if (existing) return existing;
  const project = config.normalizeProject({ path: job.dir, name: job.name });
  cfg.projects.push(project);
  config.save(cfg);
  return project;
}

app.get('/api/github/account', async (req, res) => {
  res.json(await github.account({ fresh: req.query.fresh === '1' }));
});

app.get('/api/github/repos', async (req, res) => {
  res.json(await github.repos({ fresh: req.query.fresh === '1' }));
});

/** The token arrives in the body and goes straight to the OS credential store. */
app.post('/api/github/connect', async (req, res) => {
  const result = await github.connect(req.body.token);
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ ...result, account: await github.account({ fresh: true }) });
});

app.post('/api/github/disconnect', async (req, res) => {
  const result = github.disconnect();
  res.json({ ...result, account: await github.account({ fresh: true }) });
});

app.post('/api/git/clone', async (req, res) => {
  const cfg = config.load();
  const useAccount = !!req.body.useAccount;
  try {
    // Resolved here rather than inside the job so a signed-out account falls
    // straight back to anonymous git instead of failing on a missing binary.
    const who = useAccount ? await github.account() : null;
    const linked = who && who.signedIn && who.source === 'linked';
    const job = clone.start({
      url: req.body.url,
      name: req.body.name,
      devRoot: req.body.devRoot || cfg.devRoot,
      useAccount,
      token: linked ? github.readToken() : null,
      ghBin: who && who.signedIn && who.source === 'cli' ? github.ghPath() : null,
    }, adoptClone);
    res.json(clone.view(job));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** Where a clone would land, so the dialog can show it before anything runs. */
app.get('/api/git/clone/preview', (req, res) => {
  const cfg = config.load();
  try {
    const repo = clone.parseRepo(req.query.url);
    const name = clone.safeFolderName(req.query.name || repo.name);
    res.json({ url: repo.url, name, dir: path.join(cfg.devRoot, name) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/git/clone/job', (req, res) => {
  const job = clone.getJob(req.query.jobId);
  if (!job) return res.status(404).json({ error: 'Unknown job' });
  res.json(clone.view(job));
});

app.post('/api/git/clone/cancel', (req, res) => {
  res.json({ ok: clone.cancel(req.body.jobId) });
});

app.delete('/api/projects/:id', (req, res) => {
  const cfg = config.load();
  const project = cfg.projects.find((p) => p.id === req.params.id);
  cfg.projects = cfg.projects.filter((p) => p.id !== req.params.id);
  config.save(cfg);
  if (project) {
    ptys.close(sessionKey(project.id, 'terminal'));
    ptys.close(sessionKey(project.id, 'claude'));
  }
  res.json({ projects: cfg.projects });
});

// ---------------------------------------------------------------- claude

function claudeInfo() {
  let version = null;
  let binary = null;
  try {
    binary = which('claude');
    if (binary) version = runCapture('claude', '--version');
  } catch (_) {}
  return {
    binary,
    version,
    models: [
      { id: 'default', label: 'Default (account setting)' },
      { id: 'opus', label: 'Opus' },
      { id: 'opus[1m]', label: 'Opus · 1M context' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'sonnet[1m]', label: 'Sonnet · 1M context' },
      { id: 'haiku', label: 'Haiku' },
      { id: 'custom', label: 'Custom model name…' },
    ],
    efforts: [
      { id: 'default', label: 'Effort: default' },
      { id: 'low', label: 'Effort: low' },
      { id: 'medium', label: 'Effort: medium' },
      { id: 'high', label: 'Effort: high' },
      { id: 'xhigh', label: 'Effort: xhigh' },
      { id: 'max', label: 'Effort: max' },
    ],
    permissionModes: [
      { id: 'default', label: 'Permissions: default' },
      { id: 'acceptEdits', label: 'Permissions: accept edits' },
      { id: 'auto', label: 'Permissions: auto mode' },
      { id: 'plan', label: 'Permissions: plan mode' },
      { id: 'dontAsk', label: 'Permissions: don’t ask' },
      { id: 'bypassPermissions', label: 'Permissions: bypass (no prompts at all)' },
    ],
    versions: [
      { id: 'installed', label: version ? `Installed — ${version}` : 'Installed' },
      { id: 'latest', label: 'npx @latest' },
      { id: 'custom', label: 'npx pinned version…' },
    ],
  };
}

function buildClaudeCommand(opts) {
  const args = [];
  const version = opts.version || 'installed';
  let file;
  if (version === 'installed') {
    file = 'claude';
  } else {
    const pkg = version === 'latest'
      ? '@anthropic-ai/claude-code@latest'
      : `@anthropic-ai/claude-code@${opts.customVersion || 'latest'}`;
    file = 'npx';
    args.push('-y', pkg);
  }
  const model = opts.model === 'custom' ? (opts.customModel || '').trim() : opts.model;
  if (model && model !== 'default') args.push('--model', model);
  if (opts.effort && opts.effort !== 'default') args.push('--effort', opts.effort);
  if (opts.permissionMode && opts.permissionMode !== 'default') args.push('--permission-mode', opts.permissionMode);
  if (opts.resume) args.push('--continue');
  if (opts.extraArgs) args.push(...String(opts.extraArgs).split(/\s+/).filter(Boolean));
  return { file, args };
}

// ---------------------------------------------------------------- files

function safeJoin(root, rel) {
  const target = path.resolve(root, rel || '.');
  const rootResolved = path.resolve(root);
  if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) {
    throw new Error('Path escapes project root');
  }
  return target;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.DS_Store', 'vendor', '__pycache__', '.venv']);

app.get('/api/files', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  let dir;
  try {
    dir = safeJoin(project.path, req.query.rel || '.');
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const showHidden = req.query.hidden === '1';
  const items = entries
    .filter((e) => showHidden || !e.name.startsWith('.'))
    .map((e) => {
      const full = path.join(dir, e.name);
      let size = 0;
      let mtime = 0;
      try {
        const st = fs.statSync(full);
        size = st.size;
        mtime = st.mtimeMs;
      } catch (_) {}
      return {
        name: e.name,
        dir: e.isDirectory(),
        rel: path.relative(project.path, full),
        size,
        mtime,
        skip: e.isDirectory() && SKIP_DIRS.has(e.name),
      };
    })
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
  res.json({ rel: path.relative(project.path, dir), items });
});

/** Flat, capped list of files for the command palette's fuzzy file finder. */
const FLAT_SKIP = new Set(['.git', 'node_modules', '.next', 'dist', 'build', 'vendor', '__pycache__', '.venv', '.cache']);
const FLAT_LIMIT = 6000;

app.get('/api/files/flat', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  const root = project.path;
  const out = [];
  const stack = [''];
  try {
    while (stack.length && out.length < FLAT_LIMIT) {
      const rel = stack.pop();
      const entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
      for (const e of entries) {
        if (e.name.startsWith('.') && e.name !== '.env') continue;
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!FLAT_SKIP.has(e.name)) stack.push(childRel);
        } else if (e.isFile()) {
          out.push(childRel);
          if (out.length >= FLAT_LIMIT) break;
        }
      }
    }
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  res.json({ files: out, capped: out.length >= FLAT_LIMIT });
});

const TEXT_LIMIT = 512 * 1024;

app.get('/api/file', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  let file;
  try {
    file = safeJoin(project.path, req.query.rel);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    const st = fs.statSync(file);
    if (st.size > TEXT_LIMIT) {
      return res.json({ tooLarge: true, size: st.size });
    }
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return res.json({ binary: true, size: st.size });
    res.json({ content: buf.toString('utf8'), size: st.size });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/** Show a file in Finder / File Explorer, with it selected. */
function revealInFileManager(target) {
  if (isWindows) {
    // Explorer parses its own command line and wants /select,"path" as one raw
    // token — Node's normal quoting wraps the whole argument instead, which
    // Explorer answers by opening This PC. Hence verbatim arguments.
    spawn('explorer.exe', [`/select,"${target}"`], {
      detached: true, stdio: 'ignore', windowsVerbatimArguments: true,
    }).unref();
    return;
  }
  spawn('open', ['-R', target], { detached: true, stdio: 'ignore' }).unref();
}

/** Hand a URL to the user's default browser. */
function openExternal(url) {
  if (isWindows) {
    // `start` needs the URL in quotes or cmd reads the & of a query string as a
    // command separator, and cPanel URLs are full of them. Node's own quoting
    // does not kick in for a URL (no spaces), so the quotes go on by hand and
    // the arguments are passed verbatim. Normalising through URL first
    // percent-encodes any quote that could close them again.
    const safe = new URL(url).href;
    // The empty pair is start's window-title argument; without it the quoted URL
    // would be taken as the title and nothing would open.
    spawn(process.env.ComSpec || 'cmd.exe', ['/c', 'start', '""', `"${safe}"`], {
      detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true,
    }).unref();
    return;
  }
  spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
}

app.post('/api/reveal', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  let target;
  try {
    target = safeJoin(project.path, req.body.rel || '.');
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  revealInFileManager(target);
  res.json({ ok: true });
});

app.post('/api/open-external', (req, res) => {
  const url = String(req.body.url || '');
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Only http(s) URLs' });
  openExternal(url);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- profiles

app.get('/api/profiles', (req, res) => res.json(profiles.list()));

app.post('/api/profiles', (req, res) => {
  try {
    const created = profiles.create(req.body.name, req.body.copyFrom);
    if (req.body.activate) profiles.activate(created.id);
    res.json({ ...profiles.list(), created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/profiles/activate', (req, res) => {
  try {
    profiles.activate(req.body.id);
    // Sessions belong to the profile that started them; leave them running but
    // detached, since project ids are unique per profile.
    res.json(profiles.list());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.patch('/api/profiles/:id', (req, res) => {
  try {
    profiles.rename(req.params.id, req.body.name);
    res.json(profiles.list());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.delete('/api/profiles/:id', (req, res) => {
  try {
    profiles.remove(req.params.id);
    res.json(profiles.list());
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/profiles/:id/export', (req, res) => {
  try {
    res.json(profiles.exportProfile(req.params.id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/profiles/import', (req, res) => {
  try {
    const created = profiles.importProfile(req.body.bundle, req.body.name);
    res.json({ ...profiles.list(), created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------- todos

app.get('/api/todos', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: todos.load(project.id) });
});

app.post('/api/todos', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  const { items, item } = todos.add(project.id, req.body.text, req.body.priority);
  if (!item) return res.status(400).json({ error: 'Empty task' });
  res.json({ items });
});

app.patch('/api/todos/:todoId', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: todos.update(project.id, req.params.todoId, req.body) });
});

app.delete('/api/todos/:todoId', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: todos.remove(project.id, req.params.todoId) });
});

app.post('/api/todos/clear-done', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: todos.clearDone(project.id) });
});

app.post('/api/todos/reorder', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: todos.reorder(project.id, req.body.order || []) });
});

// ---------------------------------------------------------------- deploy

app.post('/api/deploy/run', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  const job = deploy.start(project, {
    dryRun: !!req.body.dryRun,
    deleteExtra: !!req.body.deleteExtra,
    engine: req.body.engine === 'cpod' ? 'cpod' : undefined,
  });
  res.json({ jobId: job.id });
});

app.get('/api/deploy/job', (req, res) => {
  const job = deploy.getJob(req.query.jobId);
  if (!job) return res.status(404).json({ error: 'Unknown job' });
  res.json({
    id: job.id,
    type: job.type,
    dryRun: job.dryRun,
    status: job.status,
    stats: job.stats,
    error: job.error,
    log: job.log.slice(-400),
    files: job.files.slice(0, 800),
    result: job.result || null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  });
});

app.post('/api/deploy/cancel', (req, res) => {
  deploy.cancel(req.body.jobId);
  res.json({ ok: true });
});

app.get('/api/deploy/history', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: deploy.readHistory(project.id), defaultExcludes: deploy.DEFAULT_EXCLUDES });
});

// ---------------------------------------------------------------- cpod (pods on cPanel)

/** Every cpod route answers errors as { error } with a message meant for a person. */
function cpodRoute(handler) {
  return async (req, res) => {
    const project = getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Unknown project' });
    try {
      res.json(await handler(project, req));
    } catch (err) {
      res.status(err.status && err.status < 500 ? err.status : 400).json({ error: err.message, logTail: err.logTail });
    }
  };
}

function saveCpodLink(project, server) {
  const cfg = config.load();
  const idx = cfg.projects.findIndex((p) => p.id === project.id);
  if (idx === -1) throw new Error('Unknown project');
  cfg.projects[idx] = config.normalizeProject({ ...cfg.projects[idx], cpod: { ...cfg.projects[idx].cpod, server } }, cfg.projects[idx]);
  config.save(cfg);
  return cfg.projects[idx];
}

app.get('/api/cpod/:id', cpodRoute((project) => {
  const { server, dir } = cpod.link(project);
  return {
    server,
    dir,
    admin: server ? cpod.adminBase(server) : '',
    origin: server ? cpod.publicOrigin(server) : '',
    connected: !!cpod.tokenFor(server),
    manifest: cpod.readManifest(project),
    ftp: !!(project.ftp && project.ftp.host),
    deployType: (project.deploy && project.deploy.type) || '',
  };
}));

app.post('/api/cpod/:id/connect', cpodRoute(async (project, req) => {
  const { server, status } = await cpod.connect(project, req.body.server, req.body.token);
  const saved = saveCpodLink(project, server);
  return { project: saved, status };
}));

app.post('/api/cpod/:id/disconnect', cpodRoute((project, req) => {
  if (req.body.forgetToken) cpod.forget(project.cpod && project.cpod.server);
  return { project: saveCpodLink(project, '') };
}));

app.post('/api/cpod/:id/install', cpodRoute(async (project, req) => {
  const result = await cpod.install(project, { server: req.body.server, remoteDir: req.body.remoteDir });
  return { ...result, project: saveCpodLink(project, result.server) };
}));

/** Build cpod.zip (with a fresh token) for cPanel's File Manager, and show it. */
app.post('/api/cpod/:id/package', cpodRoute((project, req) => {
  const out = cpod.writePackage(req.body.server, req.body.dir);
  revealInFileManager(out.file);
  return { ...out, project: saveCpodLink(project, out.server) };
}));

app.post('/api/cpod/:id/manifest', cpodRoute((project, req) => cpod.writeManifest(project, req.body.fields || {})));

/** Passthrough to the server's admin API, limited to an allowlist in cpod.js. */
app.post('/api/cpod/:id/call', cpodRoute((project, req) => cpod.call(project, req.body.method, req.body.path, req.body.body)));

/** Make "cPanel Node app (cpod)" the project's deploy engine. */
app.post('/api/cpod/:id/use-for-deploy', cpodRoute((project) => {
  const cfg = config.load();
  const idx = cfg.projects.findIndex((p) => p.id === project.id);
  cfg.projects[idx] = config.normalizeProject({ ...cfg.projects[idx], deploy: { ...cfg.projects[idx].deploy, type: 'cpod' } }, cfg.projects[idx]);
  config.save(cfg);
  return { project: cfg.projects[idx] };
}));

// ---------------------------------------------------------------- hosting (cPanel account via API token)

function saveHosting(projectId, next) {
  const cfg = config.load();
  const idx = cfg.projects.findIndex((p) => p.id === projectId);
  if (idx === -1) throw new Error('Unknown project');
  cfg.projects[idx] = config.normalizeProject({ ...cfg.projects[idx], hosting: next }, cfg.projects[idx]);
  config.save(cfg);
  return cfg.projects[idx];
}

/** Errors carry what the UI needs to offer a fix: a certificate to trust, a password to save, a conflict. */
function hostingRoute(handler) {
  return async (req, res) => {
    const project = getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Unknown project' });
    try {
      res.json(await handler(project, req.body || {}, req));
    } catch (err) {
      res.status(err.status === 401 ? 401 : 400).json({
        error: err.message,
        cert: err.cert || undefined,
        certChanged: err.certChanged || undefined,
        needsPassword: err.needsPassword || undefined,
        conflict: err.conflict || undefined,
      });
    }
  };
}

/** Results that change project.hosting are saved here and the updated project returned. */
function withHosting(project, result) {
  if (!result || !result.hosting) return result;
  const { hosting: next, ...rest } = result;
  return { ...rest, project: saveHosting(project.id, next) };
}

app.get('/api/hosting/:id', hostingRoute((project) => hosting.status(project)));

app.post('/api/hosting/:id/connect', hostingRoute(async (project, b) => {
  const out = b.via === 'cpod' ? await hosting.connectViaCpod(project) : await hosting.connect(project, b);
  const prev = project.hosting || {};
  const saved = saveHosting(project.id, { ...prev, via: out.via || 'token', url: out.url, user: out.user, pin: out.pin || '' });
  return { info: out.info, project: saved, status: hosting.status(saved) };
}));

app.post('/api/hosting/:id/disconnect', hostingRoute((project, b) => {
  if (b.forgetToken) hosting.forget(project);
  const saved = saveHosting(project.id, { ...(project.hosting || {}), via: 'token', url: '', user: '', pin: '' });
  return { project: saved, status: hosting.status(saved) };
}));

app.post('/api/hosting/:id/overview', hostingRoute((project, b) => hosting.overview(project, { fresh: !!b.fresh })));

app.post('/api/hosting/:id/domains/create', hostingRoute(async (project, b) => {
  const out = await hosting.createDomain(project, b);
  const next = hosting.link(project, (h) => { if (b.mine !== false) h.domains.push(out.domain); });
  return withHosting(project, { ...out, hosting: next });
}));
app.post('/api/hosting/:id/domains/delete', hostingRoute(async (project, b) => {
  const out = await hosting.deleteDomain(project, b);
  return withHosting(project, { ...out, hosting: hosting.link(project, (h) => { h.domains = h.domains.filter((d) => d !== out.removed); }) });
}));
app.post('/api/hosting/:id/domains/mine', hostingRoute((project, b) => withHosting(project, {
  ok: true,
  hosting: hosting.link(project, (h) => {
    h.domains = h.domains.filter((d) => d !== b.domain);
    if (b.mine) h.domains.push(b.domain);
  }),
})));
app.post('/api/hosting/:id/domains/link', hostingRoute((project, b) => hosting.linkDomain(project, b)));
app.post('/api/hosting/:id/domains/routes', hostingRoute((project) => hosting.domainRoutes(project)));
app.post('/api/hosting/:id/domains/unlink', hostingRoute((project, b) => hosting.unlinkDomain(project, b)));
app.post('/api/hosting/:id/autossl', hostingRoute((project) => hosting.autossl(project)));

app.post('/api/hosting/:id/db/create', hostingRoute(async (project, b) => withHosting(project, await hosting.createDatabase(project, b))));
app.post('/api/hosting/:id/db/delete', hostingRoute(async (project, b) => withHosting(project, await hosting.deleteDatabase(project, b))));
app.post('/api/hosting/:id/db/mine', hostingRoute((project, b) => withHosting(project, {
  ok: true,
  hosting: hosting.link(project, (h) => {
    h.databases = h.databases.filter((d) => d.name !== b.name);
    if (b.mine) h.databases.push({ name: b.name, user: b.user || '' });
  }),
})));
app.post('/api/hosting/:id/db/reset-password', hostingRoute((project, b) => hosting.resetPassword(project, b)));
app.post('/api/hosting/:id/db/save-password', hostingRoute((project, b) => hosting.savePassword(project, b)));
app.post('/api/hosting/:id/db/credentials', hostingRoute(async (project, b) => {
  const c = await hosting.credentials(project, b);
  return { ...c, env: hosting.envFor(c, b.prefix || 'DB_') };
}));
app.post('/api/hosting/:id/db/push', hostingRoute((project, b) => hosting.pushToPod(project, b)));
app.post('/api/hosting/:id/db/stats', hostingRoute((project, b) => hosting.dbStats(project, b)));
app.post('/api/hosting/:id/db/table', hostingRoute((project, b) => hosting.dbTable(project, b)));
app.post('/api/hosting/:id/db/query', hostingRoute((project, b) => hosting.dbQuery(project, b)));

app.post('/api/hosting/:id/install-cpod', hostingRoute(async (project, b) => {
  const out = await hosting.installCpod(project, b);
  const saved = saveCpodLink(project, out.server);
  return { ...out, project: saved };
}));

app.post('/api/hosting/:id/new-site', hostingRoute((project, b) => hosting.newSite(project, b, {
  saveHosting: (next) => saveHosting(project.id, next),
  deployPod: (job, p, log) => cpod.deploy(job, p, log),
  writeManifest: (p, fields) => cpod.writeManifest(p, fields),
})));

app.get('/api/hosting/:id/job/:jobId', (req, res) => {
  const j = hosting.getJob(req.params.jobId);
  if (!j) return res.status(404).json({ error: 'That job is gone' });
  res.json(j);
});

// ---------------------------------------------------------------- run tasks

/** Detected tasks plus the project's own commands, with live session state. */
function runTasks(project) {
  const caps = capabilities.detect(project);
  const custom = (project.runCommands || []).map((c) => ({
    id: `custom:${c.id}`,
    label: c.label,
    command: c.command,
    kind: 'custom',
  }));
  const all = [...caps.tasks, ...custom];
  const sessions = ptys.status();
  return all.map((task) => {
    const state = sessions[sessionKey(project.id, `run:${task.id}`)];
    return { ...task, running: !!(state && state.alive), url: state ? state.url : null };
  });
}

app.get('/api/run/tasks', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ tasks: runTasks(project) });
});

app.post('/api/run/stop', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  ptys.close(sessionKey(project.id, `run:${req.body.taskId}`));
  res.json({ tasks: runTasks(project) });
});

// ---------------------------------------------------------------- git

/** Every git route resolves the project first and reports failures as text. */
function gitRoute(handler) {
  return async (req, res) => {
    const project = getProject((req.body && req.body.id) || req.query.id);
    if (!project) return res.status(404).json({ error: 'Unknown project' });
    try {
      res.json(await handler(project.path, req));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  };
}

app.get('/api/git/status', gitRoute(async (cwd) => git.status(cwd)));

app.get('/api/git/diff', gitRoute(async (cwd, req) => ({
  diff: await git.diff(cwd, req.query.path, req.query.staged === '1'),
})));

app.get('/api/git/log', gitRoute(async (cwd, req) => ({
  commits: await git.log(cwd, Math.min(Number(req.query.limit) || 25, 100)),
})));

app.get('/api/git/branches', gitRoute(async (cwd) => ({ branches: await git.branches(cwd) })));

app.post('/api/git/stage', gitRoute(async (cwd, req) => {
  const paths = req.body.paths || [];
  if (req.body.all) await git.stageAll(cwd);
  else if (paths.length) await git.stage(cwd, paths);
  return git.status(cwd);
}));

app.post('/api/git/unstage', gitRoute(async (cwd, req) => {
  const paths = req.body.paths || [];
  if (paths.length) await git.unstage(cwd, paths);
  return git.status(cwd);
}));

app.post('/api/git/commit', gitRoute(async (cwd, req) => {
  const message = String(req.body.message || '').trim();
  if (!message) throw new Error('Write a commit message first');
  if (req.body.stageAll) await git.stageAll(cwd);
  const out = await git.commit(cwd, message);
  return { output: out, status: await git.status(cwd) };
}));

app.post('/api/git/pull', gitRoute(async (cwd) => ({
  output: await git.pull(cwd),
  status: await git.status(cwd),
})));

app.post('/api/git/push', gitRoute(async (cwd, req) => {
  let output;
  try {
    output = await git.push(cwd);
  } catch (err) {
    // A brand-new branch has no upstream yet; set it on first push.
    if (/no upstream branch/i.test(err.message) && req.body.branch) {
      output = await git.pushSetUpstream(cwd, req.body.branch);
    } else {
      throw err;
    }
  }
  return { output, status: await git.status(cwd) };
}));

app.post('/api/git/checkout', gitRoute(async (cwd, req) => {
  await git.checkout(cwd, String(req.body.branch || ''));
  return git.status(cwd);
}));

// ---------------------------------------------------------------- clips

app.get('/api/clips', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: clips.load(project.id) });
});

app.post('/api/clips', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  // No text supplied means "save whatever is on the system clipboard now".
  const text = typeof req.body.text === 'string' && req.body.text.length
    ? req.body.text
    : clips.readSystem();
  const { items, item } = clips.add(project.id, text, req.body.label);
  if (!item) return res.status(400).json({ error: 'Clipboard is empty' });
  res.json({ items, item });
});

app.patch('/api/clips/:clipId', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: clips.update(project.id, req.params.clipId, req.body) });
});

app.delete('/api/clips/:clipId', (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  res.json({ items: clips.remove(project.id, req.params.clipId) });
});

app.post('/api/clips/copy', (req, res) => {
  const ok = clips.writeSystem(String(req.body.text || ''));
  if (!ok) return res.status(500).json({ error: 'Could not write to the clipboard' });
  res.json({ ok: true });
});

/**
 * The system clipboard on its own, for terminal copy and paste.
 *
 * Separate from /api/clips, which reads the clipboard *and* saves a clip — the
 * terminal wants neither the save nor the clip list. It exists because
 * navigator.clipboard is not dependable inside a packaged Electron window,
 * where a read can be refused outright with no way to ask.
 */
app.get('/api/clipboard', (req, res) => {
  res.json({ text: clips.readSystem() || '' });
});

// ---------------------------------------------------------------- ftp

app.post('/api/ftp/password', (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  const user = req.body.user || (project.ftp && project.ftp.user);
  if (req.body.clear) {
    secrets.deletePassword(project.id, user);
    return res.json({ saved: false });
  }
  const result = secrets.setPassword(project.id, user, String(req.body.password || ''));
  if (!result.ok) return res.status(400).json({ error: result.error });
  res.json({ saved: true });
});

app.get('/api/ftp/list', async (req, res) => {
  const project = getProject(req.query.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  try {
    const result = await ftp.withConnection(project, async (client, cfg) => {
      const dir = ftp.safeRemote(cfg, req.query.rel || '.');
      const entries = await client.list(dir);
      return {
        rel: dir.slice(ftp.joinRemote(cfg.rootPath).length).replace(/^\//, ''),
        path: dir,
        items: entries
          .filter((e) => e.name !== '.' && e.name !== '..')
          .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1)),
      };
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ftp/test', async (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  try {
    res.json(await ftp.testConnection(project));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ftp/upload', async (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  try {
    const local = safeJoin(project.path, req.body.localRel);
    if (!fs.existsSync(local) || fs.statSync(local).isDirectory()) {
      return res.status(400).json({ error: 'Pick a local file to upload' });
    }
    await ftp.withConnection(project, async (client, cfg) => {
      const remoteDir = ftp.safeRemote(cfg, req.body.remoteRel || '.');
      await client.upload(local, ftp.joinRemote(remoteDir, path.basename(local)));
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ftp/download', async (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  try {
    const localDir = safeJoin(project.path, req.body.localRel || '.');
    fs.mkdirSync(localDir, { recursive: true });
    const name = path.basename(req.body.name || '');
    if (!name) return res.status(400).json({ error: 'Pick a remote file' });
    await ftp.withConnection(project, async (client, cfg) => {
      const remoteDir = ftp.safeRemote(cfg, req.body.remoteRel || '.');
      await client.download(ftp.joinRemote(remoteDir, name), path.join(localDir, name));
    });
    res.json({ ok: true, saved: path.join(req.body.localRel || '.', name) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ftp/mkdir', async (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  try {
    await ftp.withConnection(project, async (client, cfg) => {
      const dir = ftp.safeRemote(cfg, req.body.remoteRel || '.');
      await client.mkdir(ftp.joinRemote(dir, String(req.body.name || '').trim()));
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * Move a batch of selected files/folders between the two panes. Folders are
 * walked recursively; remote directories are created as needed.
 */
app.post('/api/ftp/transfer', async (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  const direction = req.body.direction === 'down' ? 'down' : 'up';
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  if (!items.length) return res.status(400).json({ error: 'Nothing selected' });

  const localBase = safeJoin(project.path, req.body.localRel || '.');
  fs.mkdirSync(localBase, { recursive: true });

  try {
    const result = await ftp.withConnection(project, async (client, cfg) => {
      const remoteBase = ftp.safeRemote(cfg, req.body.remoteRel || '.');
      const madeRemote = new Set();
      const madeLocal = new Set();
      let sent = 0;
      let failed = 0;
      const errors = [];

      for (const item of items) {
        const name = path.basename(String(item.name || ''));
        if (!name) continue;

        if (direction === 'up') {
          const absItem = path.join(localBase, name);
          let exists = false;
          try { exists = fs.existsSync(absItem); } catch (_) {}
          if (!exists) { failed++; errors.push(`${name}: not found locally`); continue; }

          const files = item.dir
            ? ftp.walkLocalFiles(absItem).map((rel) => `${name}/${rel}`)
            : [name];
          for (const rel of files) {
            try {
              const remotePath = ftp.joinRemote(remoteBase, rel);
              const dir = path.posix.dirname(rel);
              if (dir && dir !== '.' && !madeRemote.has(dir)) {
                await client.mkdir(ftp.joinRemote(remoteBase, dir));
                madeRemote.add(dir);
              }
              await client.upload(path.join(localBase, rel), remotePath);
              sent++;
            } catch (err) {
              failed++;
              errors.push(`${rel}: ${err.message}`);
            }
          }
        } else {
          const remoteItem = ftp.joinRemote(remoteBase, name);
          const files = item.dir
            ? (await ftp.walkRemoteFiles(client, remoteItem)).map((rel) => `${name}/${rel}`)
            : [name];
          for (const rel of files) {
            try {
              const dir = path.dirname(rel);
              if (dir && dir !== '.' && !madeLocal.has(dir)) {
                fs.mkdirSync(path.join(localBase, dir), { recursive: true });
                madeLocal.add(dir);
              }
              await client.download(ftp.joinRemote(remoteBase, rel), path.join(localBase, rel));
              sent++;
            } catch (err) {
              failed++;
              errors.push(`${rel}: ${err.message}`);
            }
          }
        }
      }
      return { ok: failed === 0, sent, failed, errors: errors.slice(0, 20) };
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/ftp/delete', async (req, res) => {
  const project = getProject(req.body.id);
  if (!project) return res.status(404).json({ error: 'Unknown project' });
  // Accept either a single {name,isDir} or a list of items.
  const items = Array.isArray(req.body.items)
    ? req.body.items
    : [{ name: req.body.name, dir: req.body.isDir }];
  try {
    const result = await ftp.withConnection(project, async (client, cfg) => {
      const dir = ftp.safeRemote(cfg, req.body.remoteRel || '.');
      let removed = 0;
      const errors = [];
      for (const item of items) {
        const target = ftp.joinRemote(dir, path.basename(String(item.name || '')));
        try {
          if (item.dir) await client.removeDir(target);
          else await client.removeFile(target);
          removed++;
        } catch (err) {
          errors.push(`${item.name}: ${err.message}`);
        }
      }
      return { ok: !errors.length, removed, errors };
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------- code-server

app.post('/api/codeserver/start', async (req, res) => {
  res.json(await codeServer.start());
});

app.get('/api/codeserver', (req, res) => res.json(codeServer.info()));

app.post('/api/codeserver/stop', (req, res) => {
  codeServer.stop();
  res.json(codeServer.info());
});

// ---------------------------------------------------------------- sessions

function sessionKey(projectId, kind) {
  return `${projectId}:${kind}`;
}

app.post('/api/session/kill', (req, res) => {
  ptys.close(sessionKey(req.body.id, req.body.kind));
  res.json({ ok: true });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const projectId = url.searchParams.get('project');
  const kind = url.searchParams.get('kind') || 'terminal';
  const project = getProject(projectId);

  if (!project) {
    ws.send(JSON.stringify({ type: 'error', message: 'Unknown project' }));
    ws.close();
    return;
  }
  if (!fs.existsSync(project.path)) {
    ws.send(JSON.stringify({ type: 'error', message: 'Project folder is missing: ' + project.path }));
    ws.close();
    return;
  }

  const key = sessionKey(project.id, kind);
  let session = null;

  const spawnOpts = (launch) => {
    const env = shellEnv({ HANGAR_PROJECT: project.name, HANGAR_PROJECT_PATH: project.path });

    if (kind.startsWith('run:')) {
      // Only commands the project actually declares may run — the task id from
      // the client is looked up, never executed as-is.
      const taskId = kind.slice(4);
      const task = runTasks(project).find((t) => t.id === taskId);
      if (!task) throw new Error('Unknown task: ' + taskId);
      return { ...commandShell(task.command), cwd: project.path, env };
    }

    if (kind === 'claude') {
      const { file, args } = buildClaudeCommand(launch || project.claude || {});
      // Run through a shell so nvm/asdf/npm-managed `claude` and `npx` resolve.
      const cmd = [file, ...args.map(quoteArg)].join(' ');
      return { ...commandShell(cmd), cwd: project.path, env };
    }
    return { ...interactiveShell(), cwd: project.path, env };
  };

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }

    if (msg.type === 'attach') {
      let opts;
      try {
        opts = { ...spawnOpts(msg.launch), cols: msg.cols, rows: msg.rows };
      } catch (err) {
        return ws.send(JSON.stringify({ type: 'error', message: err.message }));
      }
      const reusing = !msg.restart && ptys.has(key);
      session = msg.restart ? ptys.restart(key, opts) : ptys.ensure(key, opts);
      session.attach(ws);
      if (msg.cols && msg.rows) session.resize(msg.cols, msg.rows);
      // Reattaching to a live session: force whatever is running to repaint.
      if (reusing) setTimeout(() => session.nudge(), 120);
      return;
    }
    if (!session) return;
    if (msg.type === 'input') session.write(msg.data);
    else if (msg.type === 'resize') session.resize(msg.cols, msg.rows);
    else if (msg.type === 'kill') ptys.close(key);
  });

  ws.on('close', () => {
    if (session) session.detach(ws);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[hangar] listening on http://127.0.0.1:${PORT}`);
  codeServer.start().then((info) => {
    console.log(`[hangar] code-server: ${info.state}${info.error ? ' — ' + info.error : ''}`);
  });
});

function shutdown() {
  ptys.killAll();
  codeServer.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
