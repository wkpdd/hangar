# cpod

Docker-like pods for Node.js apps on the cheapest hosting there is: a shared
cPanel plan with **Setup Node.js App** (Phusion Passenger on CloudLinux). No
Docker, no root, no VPS — and one Node.js app slot hosts as many apps as its
memory allows.

- **Pods** — every app runs as its own process with its own route, data
  folder, secrets, logs and memory limit.
- **Scale to zero** — idle pods sleep and wake on the next request.
- **Releases** — every deploy is a new release; a release that fails to start
  is rolled back automatically, and you can roll back by hand.
- **Shared dependency layers** — `node_modules` is installed once per distinct
  set of dependencies and linked into every release that uses it, which saves
  disk and inodes (shared hosts cap both).
- **Sandbox** — pods run under Node's permission model, confined to their own
  folders (see [limits](#honest-limits)).
- **Zero npm dependencies** — Node built-ins only. Node 20 or newer.

Hangar drives cpod from its **Pods** tab: link a project to the server once,
then deploy and manage it from there. The `cpod` CLI and the built-in
dashboard at `/_cpod/` do the same without Hangar.

## Install on cPanel

1. **Upload cpod** to a folder in your home directory, e.g. `~/cpod`: `app.js`,
   `package.json`, `src/` and `bin/`. Three ways from Hangar's Pods tab:
   - **Download cpod.zip** (no FTP, no API token): a zip with a fresh admin
     token inside, which Hangar also keeps. In cPanel's **File Manager**,
     upload it to your home folder, right-click it → **Extract**. That's it.
   - **Install cpod on this account**: over the project's FTP/SFTP connection.
   - **Install cpod through cPanel** (Hosting tab, needs an API token): with
     cPanel's file manager API.
2. In cPanel open **Setup Node.js App → Create Application**:
   - Node.js version: **20 or newer** (22.13+ gets the stable permission model)
   - Application mode: **Production**
   - Application root: `cpod`
   - Application URL: the domain or subdomain the pods should answer on — use
     its **root** (e.g. `apps.example.com`), not a sub-path
   - Application startup file: `app.js`
3. **Create**, then **Start**. There is nothing to npm-install.
4. Get the admin token: either it is the one Hangar uploaded, or cpod
   generates one on first start into `~/cpod/var/token` (it is also logged).
   You can set your own instead with an environment variable `CPOD_TOKEN` in
   the same cPanel screen.
5. Open `https://apps.example.com/_cpod/` and sign in with the token, or from
   your machine:

```bash
node bin/cpod.js login https://apps.example.com <token>
```

(`npm link` inside this folder puts `cpod` on your PATH, which the examples
below assume.)

### Many domains on one app: wildcard subdomains

To give every pod its own subdomain (`blog.example.com`, `shop.example.com`)
while paying for one Node.js app slot:

1. In cPanel **Domains**, create `*.example.com` (wildcard subdomain) with the
   same document root as the domain cpod is mounted on, or add each
   subdomain/addon domain pointing at it.
2. Make sure DNS has `*.example.com` (or each name) pointing at the server.
3. In each pod, route by host: `"routes": { "hosts": ["blog.example.com"] }`.

Passenger passes the original `Host` header through, and cpod routes on it.

## Deploying

```bash
cpod init            # writes pod.json from package.json (route /<name>)
cpod deploy          # packs this folder, uploads, installs deps, starts it
cpod ls              # all pods, state, memory, uptime, release
cpod logs blog -n 100
cpod env blog DATABASE_URL=postgres://… --unset OLD_KEY
cpod rollback blog
```

The app must listen on `process.env.PORT`. In `"listen": "socket"` mode PORT is
a socket path rather than a number — `server.listen(process.env.PORT)` handles
both. Write anything that must survive deploys to `process.env.DATA_DIR`.

A deploy streams its progress (dependency installs can take minutes); the last
line is `RESULT {…}`. If the new release does not come up, the previous one is
restored and keeps serving, and the error with the pod's last log lines is
reported.

## pod.json

```json
{
  "name": "blog",
  "entry": "server.js",
  "args": [],
  "env": { "NODE_ENV": "production" },
  "memory": 128,
  "idleTimeout": 600,
  "listen": "port",
  "routes": { "hosts": ["blog.example.com"], "paths": ["/blog", "example.com/docs"], "default": false },
  "stripPath": true,
  "startTimeout": 30,
  "permissions": { "childProcess": false, "worker": false, "addons": false, "sandbox": true }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `name` | — | `a-z`, `0-9`, `-`; up to 40 characters. Identifies the pod. |
| `entry` | `server.js` | Script to run, relative to the pod. |
| `args` | `[]` | Extra arguments for the entry script. |
| `env` | `{}` | Plain (non-secret) environment. Secrets go through `cpod env`. |
| `memory` | `128` | MB, 32–4096. Becomes `--max-old-space-size` and counts against the budget. |
| `idleTimeout` | `600` | Seconds without traffic before the pod sleeps, up to 7 days. `0` = always on (started at boot, never slept). |
| `listen` | `port` | `port`: a free 127.0.0.1 port. `socket`: a unix socket in the pod's tmp dir (a named pipe on Windows) — nothing else on the shared host can connect to it. |
| `routes.hosts` | `[]` | That host, any path. `*.example.com` wildcards allowed. |
| `routes.paths` | `[]` | `/prefix` on any host, or `host/prefix` for both. |
| `routes.default` | `false` | Catch everything no other pod takes. |
| `stripPath` | `true` | Remove the matched prefix before forwarding (`/blog/x?y` → `/x?y`); the prefix is sent as `x-forwarded-prefix` and `BASE_PATH`. |
| `startTimeout` | `30` | Seconds to wait for the app to listen, 1–600. |
| `permissions` | all off, sandbox on | Opt into child processes, worker threads or native addons; `sandbox: false` disables the permission model for this pod. |

Routes are alternatives (OR). Precedence: exact host, then wildcard host, then
host-less routes; within those the longest path wins. Prefixes match whole
segments, so `/blog` never catches `/blogger`. Two pods may not claim the same
route — the second deploy is refused with 409.

`.cpodignore` excludes more files from the bundle (globs match the whole path
or any segment). `node_modules`, `.git`, `.env` and `*.cpod` are never sent.

### What a pod sees

`PORT`, `HOST=127.0.0.1`, `DATA_DIR`, `TMPDIR`/`TEMP`/`TMP`, `BASE_PATH`,
`CPOD_POD`, `CPOD_RELEASE`, `NODE_ENV=production`, its `env` and secrets, plus
`PATH`, `LANG`, `LC_ALL`, `TZ`, `SystemRoot`, `HOME`, `USER` from the
supervisor. Nothing else — in particular no `CPOD_*` setting such as the admin
token.

## Configuration

Set these as environment variables in cPanel's Node.js app screen.

| Variable | Default | |
| --- | --- | --- |
| `CPOD_HOME` | `./var` | Where pods, releases, layers and the token live. |
| `CPOD_TOKEN` | generated | Admin token. Otherwise read from (or created in) `var/token`. |
| `CPOD_ADMIN_PATH` | `/_cpod` | Where the dashboard and API are mounted. |
| `CPOD_MEMORY_BUDGET_MB` | `768` | Sum of awake pods' `memory`. Starting a pod past it sleeps the least recently used idle pods first. |
| `CPOD_KEEP_RELEASES` | `3` | Releases kept per pod, plus the current one. |
| `CPOD_MAX_BUNDLE_MB` | `64` | Largest upload accepted. |
| `CPOD_IDLE_CHECK_MS` | `15000` | How often idle pods are looked for. |
| `CPOD_NPM_CLI` | found next to `node` | Path to `npm-cli.js`, if cpod cannot find npm. |
| `CPOD_MYSQL_SOCKET` | first of `/var/lib/mysql/mysql.sock`, `/var/run/mysqld/mysqld.sock`, … | MySQL socket for `/api/db/query`. |
| `CPOD_UAPI_BIN` · `CPOD_CPAPI2_BIN` | `/usr/bin/uapi` · `/usr/bin/cpapi2` | cPanel's command-line API, for `/api/cpanel`. |
| `CPOD_MYSQL_HOST` · `CPOD_MYSQL_PORT` | — · `3306` | Use TCP instead of the socket (`127.0.0.1:3306` when no socket is found). |
| `PORT` | `3000` | Only when not under Passenger. |

## Admin API

All under `/_cpod/api`, authenticated with `Authorization: Bearer <token>` (or
`x-cpod-token`). The dashboard page itself (`GET /_cpod/`) needs no token.

| Method | Path | |
| --- | --- | --- |
| GET | `/status` | Version, Node, sandbox, budget, uptime, role, pods |
| GET | `/pods` · `/pods/:name` | Pods; one pod with its releases and manifest |
| GET | `/pods/:name/logs?n=200` | Up to 500 recent lines |
| GET · PATCH | `/pods/:name/env` | Secret *names* only; `{set: {K: V}, unset: [K]}` restarts a running pod |
| POST | `/pods/:name/start` · `stop` · `sleep` · `restart` · `rollback` | |
| DELETE | `/pods/:name` | Removes the pod, its releases, data and secrets |
| POST | `/deploy` | Raw `.cpod` body; streams `text/plain` progress, last line `RESULT {json}` |
| POST | `/db/query` | `{user, password, database, sql}` or `{…, statements: [..]}` (≤ 50, one connection): runs them against MySQL / MariaDB on this server and returns `{server, via, ms, results: [{columns, rows, total, truncated} or {affectedRows, insertId} or {error, code}]}` (≤ 500 rows each by default, `maxRows` up to 5000) |

| GET | `/cpanel` | `{uapi, api2, user}`: can this account run cPanel's command-line API |
| POST | `/cpanel` | `{kind: 'uapi'\|'api2', module, fn, params}` → cPanel's own JSON. Runs `uapi` / `cpapi2` as the account user; only the functions Hangar uses are allowed (domains, SSL, MySQL, `.htaccess` via Fileman, usage) |

`/cpanel` is how Hangar manages hosts that switch cPanel API tokens off: cpod
already runs as your cPanel user, so it can use the same `uapi` command you
could run in cPanel's Terminal. Whether the host lets an app run it (CageFS,
disabled features) varies; `GET /cpanel` says.

`/db/query` is what Hangar's database browser uses. It comes with its own small
MySQL client (`src/mysql.js`, built-ins only: native and caching_sha2 passwords,
unix socket or TCP, no TLS, one statement per string — multi-statements are
refused by design). The credentials are sent per request and never stored.

## Honest limits

- **The permission model is not a security boundary against hostile code.**
  It stops a buggy or compromised dependency from wandering the filesystem; it
  does not stop a determined attacker, and the **network is unrestricted**. Run
  only code you trust, as you would on any shared account.
- Some hosts kill long-running child processes or cap process counts. Every
  awake pod is a process; sleeping pods are none.
- Passenger stops `app.js` after a few idle minutes, and every pod with it, so
  the first request after a quiet spell is a cold start: Passenger boots
  `app.js`, then the pod boots. `idleTimeout: 0` pods come back as soon as
  `app.js` does.
- Memory limits are V8 heap limits (`--max-old-space-size`), not cgroup limits:
  native memory and buffers are not counted. CloudLinux's own LVE limit still
  applies to the whole account.
- Mount cpod at the root of a (sub)domain. Under a sub-path, Passenger hands the
  app URLs that still include that path.

## Development

```bash
npm test             # end to end: real supervisors in a temp CPOD_HOME (needs network once, for npm)
CPOD_TEST_MYSQL=127.0.0.1:3306 node --test test/mysql.test.js   # MySQL client against a real server
node app.js          # run locally on PORT (default 3000)
```

See [docs/DESIGN.md](docs/DESIGN.md) for how it works and why.
