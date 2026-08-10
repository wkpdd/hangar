'use strict';

/**
 * The GitHub account Hangar clones as.
 *
 * There are two ways to have one, tried in this order:
 *
 *   linked — a personal access token the user pasted into Hangar. It lives in
 *     the OS credential store (Keychain / DPAPI), never in projects.json and
 *     never in a log, and it is the only thing "Connect" writes anywhere.
 *   cli    — whatever `gh auth login` already set up. Nothing to configure, and
 *     Hangar never sees that token: it asks `gh` to do the work.
 *
 * A GitHub OAuth device flow would be friendlier than pasting a token, but it
 * needs a registered OAuth app and a client id to go with it. Until Hangar has
 * one, a token the user creates and can revoke themselves is the honest option.
 */

const https = require('https');
const { execFile } = require('child_process');

const shell = require('./shell');
const secrets = require('./secrets');

const SERVICE = 'hangar.github';
const ACCOUNT = 'token';

const ACCOUNT_TTL = 30 * 1000;
const REPOS_TTL = 60 * 1000;
const PAGES = 2;
const PER_PAGE = 100;

/** The scope a token needs to clone private repositories. */
const REQUIRED_SCOPE = 'repo';
const TOKEN_PAGE = `https://github.com/settings/tokens/new?scopes=${REQUIRED_SCOPE}&description=Hangar`;

let accountCache = { at: 0, value: null };
let reposCache = { at: 0, value: null };

function forget() {
  accountCache = { at: 0, value: null };
  reposCache = { at: 0, value: null };
}

/* ------------------------------------------------------------ token store */

function readToken() {
  try {
    const token = secrets.getSecret(SERVICE, ACCOUNT);
    return token ? token.trim() : null;
  } catch (_) {
    return null;
  }
}

/* ------------------------------------------------------------ github api */

/**
 * A GitHub API call with the token in the Authorization header — never in the
 * URL, which would put it in logs and history.
 */
function apiRequest(token, pathname) {
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.github.com',
      path: pathname,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Hangar',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      timeout: 20000,
    }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (_) {}
        resolve({
          status: res.statusCode,
          ok: res.statusCode >= 200 && res.statusCode < 300,
          body: parsed,
          // GitHub reports a token's scopes on every response.
          scopes: String(res.headers['x-oauth-scopes'] || '').split(',').map((s) => s.trim()).filter(Boolean),
        });
      });
    });
    req.on('timeout', () => { req.destroy(new Error('GitHub timed out')); });
    req.on('error', (err) => resolve({ status: 0, ok: false, body: null, error: err.message, scopes: [] }));
    req.end();
  });
}

/** Turns an API failure into something worth showing a person. */
function apiError(res) {
  if (res.error) return `Could not reach GitHub: ${res.error}`;
  if (res.status === 401) return 'GitHub rejected that token. It may be expired or revoked.';
  if (res.status === 403) return 'GitHub refused the request — the token may be rate limited or lack access.';
  if (res.body && res.body.message) return res.body.message;
  return `GitHub returned ${res.status}`;
}

/* ------------------------------------------------------------ gh cli */

function ghPath() {
  return shell.which('gh');
}

function runGh(bin, args, timeout = 20000) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => resolve({
        ok: !err,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      }));
  });
}

/* ------------------------------------------------------------ account */

/**
 * Who Hangar is on GitHub, and how it knows. Always resolves — "nobody" is a
 * normal answer, carrying the hint for what to do about it.
 */
async function account({ fresh } = {}) {
  if (!fresh && accountCache.value && Date.now() - accountCache.at < ACCOUNT_TTL) {
    return accountCache.value;
  }

  let value = null;

  const token = readToken();
  if (token) {
    const res = await apiRequest(token, '/user');
    if (res.ok && res.body && res.body.login) {
      value = {
        source: 'linked',
        signedIn: true,
        login: res.body.login,
        name: res.body.name || null,
        avatar: res.body.avatar_url || null,
        scopes: res.scopes,
        canClonePrivate: res.scopes.length === 0 || res.scopes.includes(REQUIRED_SCOPE),
        hint: null,
        tokenPage: TOKEN_PAGE,
      };
    } else {
      value = {
        source: 'linked',
        signedIn: false,
        login: null,
        hint: apiError(res) + ' Disconnect and link a new token.',
        tokenPage: TOKEN_PAGE,
      };
    }
  }

  if (!value) {
    const bin = ghPath();
    if (bin) {
      const res = await runGh(bin, ['api', 'user', '--jq', '.login']);
      const login = res.stdout.trim();
      if (res.ok && login) {
        value = {
          source: 'cli',
          signedIn: true,
          login,
          name: null,
          avatar: null,
          scopes: [],
          canClonePrivate: true,
          hint: null,
          tokenPage: TOKEN_PAGE,
        };
      }
    }
  }

  if (!value) {
    value = {
      source: 'none',
      signedIn: false,
      login: null,
      cli: !!ghPath(),
      hint: 'Connect a GitHub account to clone your private repositories.',
      tokenPage: TOKEN_PAGE,
    };
  }

  accountCache = { at: Date.now(), value };
  return value;
}

/**
 * Links an account by validating the token and, only if GitHub accepts it,
 * writing it to the OS credential store.
 */
async function connect(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return { ok: false, error: 'Paste a personal access token' };
  if (/\s/.test(token)) return { ok: false, error: 'That token contains whitespace — copy it again' };

  const res = await apiRequest(token, '/user');
  if (!res.ok || !res.body || !res.body.login) {
    return { ok: false, error: apiError(res) };
  }

  // Classic tokens report scopes; fine-grained ones report none, and their
  // permissions cannot be read here — so absence is not treated as failure.
  const missingScope = res.scopes.length > 0 && !res.scopes.includes(REQUIRED_SCOPE);

  const stored = secrets.setSecret(SERVICE, ACCOUNT, token);
  if (!stored.ok) return { ok: false, error: stored.error || 'Could not save the token' };

  forget();
  return {
    ok: true,
    login: res.body.login,
    warning: missingScope
      ? `This token has no "${REQUIRED_SCOPE}" scope, so private repositories will not be visible.`
      : null,
  };
}

/** Forgets the token. The token itself stays valid until revoked on GitHub. */
function disconnect() {
  secrets.deleteSecret(SERVICE, ACCOUNT);
  forget();
  return { ok: true, revokePage: 'https://github.com/settings/tokens' };
}

/* ------------------------------------------------------------ repositories */

const REPO_QUERY = (page) => `/user/repos?per_page=${PER_PAGE}&page=${page}&sort=updated`
  + '&affiliation=owner,collaborator,organization_member';

function shapeRepo(r) {
  return {
    slug: r.full_name,
    name: r.name,
    owner: r.owner && r.owner.login,
    description: r.description || '',
    private: !!r.private,
    fork: !!r.fork,
    updatedAt: r.pushed_at || r.updated_at,
    url: r.clone_url || r.html_url,
  };
}

/**
 * Repositories the account can actually clone — its own, its organisations',
 * and any it collaborates on — newest first.
 *
 * Both pages go out at once: each is a full round trip, and waiting for the
 * first only to find it was full doubles how long the picker sits empty. The
 * list is capped rather than fully paginated; anything past the cap can still
 * be cloned by pasting its URL.
 */
async function repos({ fresh } = {}) {
  if (!fresh && reposCache.value && Date.now() - reposCache.at < REPOS_TTL) {
    return reposCache.value;
  }

  const who = await account({ fresh });
  if (!who.signedIn) return { repos: [], truncated: false, error: who.hint, login: null };

  const pages = who.source === 'linked'
    ? await withToken()
    : await withCli();

  if (pages.error) return { repos: [], truncated: false, error: pages.error, login: who.login };

  const value = {
    repos: pages.repos,
    truncated: pages.truncated,
    error: null,
    login: who.login,
    source: who.source,
  };
  reposCache = { at: Date.now(), value };
  return value;
}

async function withToken() {
  const token = readToken();
  if (!token) return { error: 'No linked account' };

  const results = await Promise.all(
    Array.from({ length: PAGES }, (_, i) => apiRequest(token, REPO_QUERY(i + 1)))
  );
  if (!results[0].ok) return { error: apiError(results[0]) };
  return collect(results.map((r) => (Array.isArray(r.body) ? r.body : null)));
}

async function withCli() {
  const bin = ghPath();
  if (!bin) return { error: 'The GitHub CLI is no longer available' };

  const results = await Promise.all(
    Array.from({ length: PAGES }, (_, i) => runGh(bin, ['api', REPO_QUERY(i + 1).slice(1)], 30000))
  );
  if (!results[0].ok) {
    const first = results[0].stderr.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return { error: first || 'Could not reach GitHub' };
  }
  return collect(results.map((r) => {
    try { return JSON.parse(r.stdout); } catch (_) { return null; }
  }));
}

/** Flattens the pages, stopping at the first short or unreadable one. */
function collect(batches) {
  const out = [];
  let truncated = false;
  for (const batch of batches) {
    if (!Array.isArray(batch) || !batch.length) break;
    for (const r of batch) out.push(shapeRepo(r));
    // A short final page means we reached the end; a full one means the cap bit.
    if (batch.length < PER_PAGE) { truncated = false; break; }
    truncated = true;
  }
  return { repos: out, truncated };
}

module.exports = { account, connect, disconnect, repos, forget, ghPath, readToken, TOKEN_PAGE };
