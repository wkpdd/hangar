<p align="center">
  <img src="build/icon-1024.png" width="120" alt="Hangar icon" />
</p>

<h1 align="center">Hangar</h1>

<p align="center">Every project parked in its own bay — editor, shell, Claude, panel and server, one click away.</p>

<p align="center"><sub>Made by <a href="https://h47.io">h47.io</a> — source of ideas.</sub></p>

A cockpit for juggling many projects at once. Pick a project in the sidebar and
get eight tabs for it: a real VS Code editor, a shell, a Claude Code session, a
file browser, a todo list, embedded cPanel, an FTP client, and its settings.

```
┌──────────┬─────────────────────────────────────────────────┐
│ Gheras 2 │ Gheras  <> ▸_ ✦ 🗀 ☑ ⊕ ⇅ ⚙        ◫ ⇄ ⤷        │
│ Tirsam ● │                        │                        │
│ DTG      │      pane A            │      pane B            │
│ …        │                        │                        │
└──────────┴─────────────────────────────────────────────────┘
```

## Download

Grab the latest **[Hangar.app from Releases](https://github.com/wkpdd/hangar/releases/latest)**
(macOS, Apple Silicon), unzip, and move it to Applications.

The build is **unsigned**, so the first time you open it macOS Gatekeeper will
block a plain double-click. **Right-click the app → Open** once, and it opens
normally forever after. Requirements: macOS on Apple Silicon, Node.js
(`brew install node`), and code-server (`brew install code-server`) for the
Editor tab. Everything runs on `127.0.0.1` — nothing leaves your Mac.

## Running it

Once installed, just open `Hangar.app` — it starts its own backend and its own
`code-server` instance, both bound to `127.0.0.1`.

For development, run the backend on its own and open http://127.0.0.1:7788:

```bash
npm install         # postinstall repairs node-pty + downloads Electron
npm run server      # backend only, use any browser
npm start           # Electron shell (spawns the backend for you)
npm run build:mac   # rebuild Hangar.app into dist/
npm run build:win   # rebuild Hangar.exe into dist/, plus a zip
npm run build:installer  # build:win, then dist/installer/Hangar-Setup-<version>.exe
```

The installer installs per user (no admin prompt) into
`%LOCALAPPDATA%\Programs\Hangar`, adds Start menu and desktop shortcuts, and
registers an uninstaller under Apps & features. It is unsigned, so SmartScreen
asks once: **More info → Run anyway**.

Requires Node.js, plus code-server for the Editor tab. Build each platform on
that platform: the packaged app ships the backend's `node_modules`, and
`node-pty` is native.

**code-server on Windows.** There is no Windows build — code-server needs a
POSIX system, and installing it with npm on Windows fails with "Unsupported OS".
Install it inside WSL instead:

```bash
wsl -e bash -lc "curl -fsSL https://code-server.dev/install.sh | sh -s -- --method standalone"
```

`--method standalone` unpacks it into `~/.local` and needs no root. Without it
the script reaches for the system package manager and stops at a sudo password
prompt, which is not something Hangar can answer for you.

Hangar then starts it through WSL on demand. This works because WSL2 forwards
localhost, so a code-server bound to `127.0.0.1:7789` inside the distro is
reachable from Windows on the same port — which also means a code-server you
started yourself is simply adopted. Running under WSL, the editor uses the
distro's own settings directory rather than `~/.hangar/code-server`, since that
path only exists on the Windows side.

The app icon is generated from `build/icon.svg`:
`npm run icon:win` writes `build/icon.ico`, and
`./node_modules/.bin/electron scripts/make-icon.js` writes `build/icon.icns`
(the latter needs macOS `iconutil`).

## The tabs

**Editor** — a real VS Code (code-server) opened on the project folder, one
persistent instance per project, so switching back is instant rather than a
reload. Extensions, themes and settings live in `~/.hangar/code-server`.

**Terminal** — a login shell in the project directory.

**Claude** — a Claude Code session in the project directory. Choose the model
(Opus / Sonnet / Haiku / account default) and the CLI version (the installed
`claude`, `npx @latest`, or a pinned version like `2.1.100`) and the permission mode before pressing
Start. "Continue last session" adds `--continue`. Your choice is remembered per
project.

Every permission mode is also a command in the palette — **Claude: Start with
plan mode**, **…accept edits**, **…auto mode**, **…don’t ask**, **…bypass (no
prompts at all)** and **…default permissions** — each one runs
`claude --permission-mode <mode>` in the project's Claude terminal. A running
session is restarted only after you confirm (tick "continue" to resume the
conversation), and bypass mode asks first every time.

**Run** — every command the project declares, in one place: `package.json`
scripts, `php artisan serve`, `docker compose up`, plus your own commands added
in Settings. Each runs as a persistent session, so a dev server keeps going
while you work in another project. Hangar reads the address out of the output
and gives you an **Open** button.

**Git** — branch and ahead/behind, changed files split into staged and
unstaged, a coloured diff, stage/unstage per file or all at once, commit, pull
and push. Pushing a branch with no upstream sets one automatically.

**Deploy** *(optional — enable in Settings)* — one button, whatever the project
needs underneath: an incremental
**FTP/SFTP sync** for shared hosting, a **cpod** pod on a cPanel Node.js app
(see Pods), `git push`, or a custom command — with an
optional build step first. FTP deploys upload only files that changed since the
last deploy (tracked in a local manifest, so unreliable server timestamps don't
matter), always skip `.git`, `node_modules` and `.env`, and can optionally
delete remote files you've removed locally. **Dry run** shows exactly what would
change before anything is sent, and every deploy is logged in a history strip.

**Pods** — run the project as a Node app on your cPanel hosting, next to as
many other apps as the account's memory allows, using
[cpod](cpod/README.md) (in `cpod/` of this repo, zero dependencies). Link the
project to the cpod server once — paste its URL and admin token; or press
**Download cpod.zip**, upload the zip in cPanel's File Manager and **Extract** it
(no FTP or API token needed — the token inside is already saved in Hangar); or
press **Install cpod on this account** to upload it over the project's FTP/SFTP
connection — then:

- edit the project's `pod.json` (name, entry, paths, hosts, memory, when to
  sleep) in a form;
- **Deploy** packs the project (never `node_modules`, `.git` or `.env`), streams
  it to the server and shows the install and start log live; a release that
  fails to start is rolled back on the server automatically;
- see every pod on that account with its state, memory, uptime and release, and
  Start / Sleep / Restart / Stop / Rollback / Delete it;
- read each pod's logs and set its secrets (write-only: values never come back).

The admin token is kept in the OS credential store (Keychain / DPAPI), keyed by
server, so projects on the same cPanel account share one. **Use as this
project's Deploy target** makes the Deploy tab and the command palette ship
here too. Creating the Node.js app itself is a one-time step in cPanel's
**Setup Node.js App** screen (startup file `app.js`); the tab walks you through
it.

**Hosting** — manage the project's cPanel account without opening cPanel.
Connect it once with a **cPanel API token** (cPanel » Security » Manage API
Tokens — never your password; the token goes to the OS credential store).
**No API tokens on your hosting?** Use **Connect through cpod** instead: cpod
runs as your cPanel user, so it calls cPanel's own command-line API (`uapi`) on
the server for Hangar — everything below works the same, authorised by cpod's
admin token. If the
server's certificate on :2083 is self-signed, Hangar shows its SHA-256
fingerprint and, once you trust it, accepts only that exact certificate.

- **Overview** — disk, bandwidth, subdomain and database usage against the
  plan's limits; the domains and databases this project uses (★); cpod status.
- **Domains** — add subdomains and addon domains, remove them, see each one's
  SSL expiry and where its traffic goes (files, cpod, another Node app), run
  AutoSSL, and **Route to cpod** / **Unroute**: Hangar copies the Passenger
  lines from cpod's own domain into the domain's `.htaccess`, inside a marked
  block, so the same cpod answers there and hands the request to the pod that
  lists the domain. Existing rules in the file are kept.
- **Databases** — create a MySQL database with its user and a generated
  24-character password (kept in your keychain), delete it (typing its name to
  confirm, optionally dropping its now-unused user), reset or save a user's
  password, copy the credentials / `DATABASE_URL` / `.env` lines, and **send
  them to a pod** as secrets (`DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`,
  `DB_PASSWORD`, `DATABASE_URL`).
- **Inside a database** — tables with rows, size and engine, server version,
  uptime and connection limits; browse any table page by page with sorting and
  its structure and indexes; run SQL (anything that is not a read asks first).
  This runs through cpod on the server, next to MySQL, so Remote MySQL never has
  to be opened.
- **New site** — one form: a new subdomain (or addon domain, or an existing
  one), a database, and the app. Hangar first checks every name and that cpod
  answers — nothing changes if something is taken — then creates the domain,
  routes it to cpod, adds it to `pod.json`, creates the database, deploys the
  pod, gives it the database settings and asks AutoSSL for a certificate,
  showing each step live.

cpod can also be installed from here (**Install cpod through cPanel**): the
files go up through cPanel's file manager, so no FTP account is needed. Domains
on cPanel 138+ use the current UAPI; older servers fall back to cPanel API 2.

**Files** — browse and preview files; double-click reveals in Finder.

**Todo** — a task list per project: add, tick off, star as priority,
double-click to edit, clear completed. The sidebar shows a badge with the open
count, so you can see at a glance which projects still owe you work. Stored in
`~/.hangar/todos/<project>.json`.

**cPanel** — the project's panel embedded directly, with a subtab per service
(cPanel / Webmail / phpMyAdmin are generated from the base URL; add your own in
Settings). Panels normally refuse to be embedded — Hangar strips
`X-Frame-Options` and `frame-ancestors`, but **only for hosts you configured as
a cPanel URL**. "Open in browser" is always there as a fallback.

**FTP** — a two-pane file manager: the project folder on the left, the server on
the right. **Tick files and folders on either side** (checkboxes, shift-click
for a range, ☑ to select all) and move them with the arrows — folders transfer
recursively. Multi-delete and new-folder too. Supports FTP, FTPS and SFTP;
remote paths are confined to the configured remote root. This is the manual,
hands-on way to push a site; the Deploy tab (below) is the automated one and is
entirely optional.

**Settings** — everything for the selected project: name, cPanel URL and
subtabs, FTP connection, Claude defaults, plus code-server controls.

### Command palette

**⌘K** opens a palette that reaches everything, ranked by a fuzzy matcher (so
`gitpush` finds "Git: Push") and boosted by what you use most. Type to search
commands, projects and files at once, or narrow with a prefix:

| Prefix | Searches |
| --- | --- |
| *(none)* | Commands, projects, and files together |
| `>` | Commands only (also **⌘⇧P**) |
| `p ` | Jump to a project |
| `@` | Fuzzy-find a file in the current project |
| `c ` | This project's clips |
| `t ` | This project's todos |

`↑↓` (or `⌃n`/`⌃p`) to move, `⏎` to run, `⇥` to drill into a group, `esc` to
close, `?` for the mode help. Commands are context-aware — a project with no Git
tab won't show Git actions.

### Tabs adapt to the project

Hangar looks at what's on disk and shows only the tabs that apply — a static
cPanel site doesn't carry a Docker tab it will never use, and a Vite app doesn't
carry FTP:

| Detected | Tab |
| --- | --- |
| `.git` | Git |
| `package.json` scripts, `artisan`, a compose file | Run |
| a cPanel URL in Settings | cPanel |
| an FTP host in Settings | FTP |
| a linked cpod server, a `pod.json`, or a Node project with a cPanel URL | Pods |
| a cPanel URL in Settings, or a connected cPanel account | Hosting |

Editor, Terminal, Claude, Files, Todo and Settings are always there. Detection
is only a default — **Settings → Tabs for this project** forces any optional tab
on or off, and "Reset to auto" hands it back.

### Themes

**Settings → Hangar → Theme** has 14 to choose from, applied instantly (the
terminals recolour live too): Slate, Grey, **Glass**, Midnight, Nord, Dracula,
Solarized Dark, Gruvbox, Forest, Rose, Mono, Coffee, Solarized Light and Light
grey. **Glass** is the futuristic one — frosted translucent panels over the
macOS desktop, using real window vibrancy, so your wallpaper blurs through the
whole app. (The VS Code editor runs in its own sandbox and can't be blurred from
outside, so it gets a matching glass frame rather than a see-through interior.)

### Profiles

The name in the sidebar header is a **profile switcher**. Each profile carries
its own project list, dev-root folder, todos and clips, so two people can share
one Mac — or one person can keep client work separate from side projects —
without ever seeing each other's setup.

Manage them in **Settings → Profiles**: create one empty or from the current
one, duplicate, rename, and **Export / Import** a profile as a JSON file so
someone else can start from your configuration. Removing a profile keeps its
data on disk under a `.removed-*` suffix, and never touches project folders.

Profiles live in `~/.hangar/profiles/<id>/`. The code-server profile
(extensions, editor settings) is deliberately **shared** across profiles, since
swapping it would mean restarting the editor on every switch.

### Project clipboard

The sidebar keeps a clipboard **per project** — snippets follow whichever
project is selected, so the deploy command, the connection string and the fiddly
SQL for one site never get mixed up with another's.

| Action | How |
| --- | --- |
| Save what you just copied | **⎘** in the Clipboard header, or `⌘⇧C` |
| Write a clip by hand | **+** in the Clipboard header |
| Copy a clip back | Click it |
| Type it into the terminal | **▸** on hover — goes to the Terminal or Claude pane in view |
| Keep it at the top | **★** pins it |

Sending to a terminal *types* the text at the prompt without pressing Enter, so
you always get to look before it runs. Clips live in
`~/.hangar/clips/<project>.json`.

### Dual view

Press **⌘\\** (or the ◫ button) to split the main area into two panes — Editor
beside Claude, terminal beside todos, whatever pairs up. Clicking a tab sends it
to the focused pane (marked **A** or **B**); **⌥-click** a tab to send it to the
*other* pane instead. Drag the divider to resize, double-click it to recentre,
**⌘⇧\\** swaps the panes. Panes are clipped rather than re-parented, so
switching layouts never reloads an editor or resets a terminal.

### Sessions outlive the window

Terminals and Claude sessions are real ptys owned by the backend, not by the
page. Switching projects, switching tabs, closing the window or reloading it all
leave them running — reopening replays the scrollback and reattaches you. The
dots next to a project name show which of its two sessions are live (green =
terminal, blue = Claude).

## Shortcuts

The modifier is `⌘` on macOS and `Ctrl+Alt` on Windows — never a bare `Ctrl`,
which the terminal needs (`Ctrl+[` is Escape, `Ctrl+B`/`Ctrl+K` are line
editing). The "other pane" qualifier is `⌥` on macOS and `Shift` on Windows,
since Alt is already part of the modifier there.

| macOS | Windows | Action |
| --- | --- | --- |
| `⌘1` … `⌘8` | `Ctrl+Alt+1` … | Editor / Terminal / Claude / Files / Todo / cPanel / FTP / Settings |
| `⌥` + click / `⌥⌘1`… | `Shift` + click / `Ctrl+Alt+Shift+1`… | Send that tab to the other pane |
| `⌘\` | `Ctrl+Alt+\` | Toggle dual view |
| `⌘⇧\` | `Ctrl+Alt+Shift+\` | Swap the two panes |
| `⌥←` `⌥→` | `Ctrl+Alt+Shift+←` `→` | Focus pane A / pane B |
| `⌘B` | `Ctrl+Alt+B` | Collapse the sidebar to an icon rail |
| `⌘[` `⌘]` | `Ctrl+Alt+[` `]` | Previous / next project |
| `⌘K` | `Ctrl+Alt+K` | Command palette |
| `⌘F` | `Ctrl+Alt+F` | Focus the project filter |

In a terminal:

| macOS | Windows | Action |
| --- | --- | --- |
| `⌘C` | `Ctrl+Shift+C` or `Ctrl+Insert` | Copy the selection |
| `⌘V` | `Ctrl+Shift+V` or `Shift+Insert` | Paste |

`Ctrl+C` is left alone — it is how you interrupt what is running, so it can
never be copy. With nothing selected these do nothing rather than send a stray
byte to the shell. `Ctrl+Insert` and `Shift+Insert` are there because Chromium
also claims `Ctrl+Shift+C` for inspect-element and may take it first.

## Projects

The `+` button opens **Add a project**, which has two tabs:

- **Folder** — browse for one with the OS folder chooser, type a path, or tick
  any of the folders found in your dev root that are not projects yet.
- **Clone from GitHub** — pick from your own repositories, or paste
  `https://github.com/owner/repo`, an SSH URL, or just `owner/repo`. It shows
  where the clone will land, runs `git clone` with a live progress bar, and
  registers the result as a project the moment it lands. A clone you stop, or
  one that fails, takes its half-written folder with it.

### Connecting a GitHub account

Private repositories need an account. Connect one from **Settings → GitHub
account** or from the Clone tab, by pasting a
[personal access token](https://github.com/settings/tokens/new?scopes=repo&description=Hangar)
with the `repo` scope.

The token is validated against the GitHub API before it is kept, and then stored
in your OS credential store — the Keychain on macOS, DPAPI on Windows — never in
`projects.json` and never in a log. Cloning hands it to git through a credential
helper that reads it from the environment, so it stays out of the process
arguments and out of the cloned repo's `.git/config`. Disconnecting forgets it
locally; revoke it on GitHub to kill it for good.

If you already use the [GitHub CLI](https://cli.github.com), Hangar uses that
instead when nothing is linked, and never sees the token at all.

Both are also on the command palette, and neither needs a project selected
first. Right-click a project to jump straight to its Settings.

Config lives in `~/.hangar/projects.json`. Removing a project never touches the
folder on disk. FTP passwords are **not** in that file — on macOS they go to the
Keychain under the service `hangar.ftp.<project-id>`, and on Windows they are
encrypted with DPAPI (readable only by your Windows account) into
`~/.hangar/secrets/`.

## Team secrets

A vault for the credentials a team shares, kept apart from the per-project FTP
passwords on purpose: these are meant to leave the machine, and mixing them
would widen what a single share exposes. Open it from **team** in the sidebar
footer, or the command palette.

Secrets are encrypted on disk under a key in your OS credential store. Sharing
seals a separate envelope per secret per recipient — ephemeral X25519 → HKDF-SHA256
→ AES-256-GCM, signed with Ed25519, all from Node's own `crypto`. The bundle that
comes out is already encrypted for those teammates alone, so it is safe to send
over chat or email.

**Trust comes from fingerprints, not from the network.** Adding a teammate
records their public keys; it does not trust them. You verify by having them read
their fingerprint to you over some other channel and typing it in. Until then
they cannot be picked as a recipient, and nothing they send will be opened. A
teammate reappearing with different keys is flagged rather than merged — that is
what an impersonation attempt looks like.

**Local network sharing** is off until you turn it on. It announces this machine
to the same subnet and accepts bundles directly, which saves the copy-and-paste.
Discovery grants nothing: a machine on the list is a candidate until you have
added and verified it like any other.

What this does not protect against, plainly: a compromised machine. Anything a
teammate can decrypt is gone if their computer is owned. No transport
cryptography fixes that.

    npm test    # the crypto and vault tests, including the adversarial ones

The Hosting tab's tests run against a stand-in cPanel API (`test/helpers/mock-cpanel.js`)
and a real local cpod. Point them at a MySQL or MariaDB you can throw away
(root password in `HANGAR_TEST_MYSQL_ROOT`, default `rootpw`) to include the
database steps:

    HANGAR_TEST_MYSQL=127.0.0.1:3306 node --test test/hosting.test.js

## Motion

Three easing tokens in `style.css` cover everything: `--ease-out` for anything
entering or leaving, `--ease-in-out` for something already on screen moving
somewhere else, and `linear` for constant motion like the clone progress bar.
There is no ease-in anywhere — it starts slow, at exactly the moment you are
looking. UI animations stay under 300ms.

Only `transform` and `opacity` are animated, which keeps motion on the
compositor. Two consequences worth knowing if you change this code:

- The sidebar collapse **snaps**. Animating the grid track re-lays-out the second
  column too, so the editor iframe and the xterm canvas get resized on every
  frame — and xterm turns that into a burst of PTY resize messages.
- Progress bars scale rather than grow. `transform: scaleX()` on a full-width
  bar avoids laying out the rounded, clipped track on every tick.

Entrances are capped to the first nine rows of a list and never replay on a
re-render — filtering a 200-repository list rebuilds it on every keystroke, and
replaying the entrance there reads as a strobe. Reduced motion drops movement
but keeps the fades, because those are what explain that something changed.

The `.claude/skills/` directory holds the animation skills this was built
against ([emilkowalski/skills](https://github.com/emilkowalski/skills)) — run
`review-animations` on a diff, or `improve-animations` over the whole file.

## Notes

- **Node.js is required** on the machine; the backend runs under your own Node
  rather than Electron's, so `node-pty`, `claude` and `npx` behave exactly as
  they do in your own terminal.
- **Terminals** run `zsh -l` on macOS and PowerShell on Windows (pwsh 7 when
  it is installed, otherwise Windows PowerShell). Run tasks and command deploys
  go through the same shell, profile included, so PATH matches what you see when
  you open a terminal yourself.
- **npm's allow-scripts policy** blocks `node-pty`'s postinstall (leaving
  `spawn-helper` non-executable, which makes every terminal fail with
  `posix_spawnp failed`) and blocks Electron's binary download. `npm run
  postinstall` repairs both, and the server re-checks `spawn-helper` at boot.
  Windows uses ConPTY and has no `spawn-helper`, so only the Electron half
  applies there.
- **The Editor tab needs code-server**, which on Windows means installing it
  inside WSL (see Running it). The sidebar pill shows `missing` until it is
  there, and everything else in Hangar works without it.
- **Workspace trust is disabled** for the bundled code-server, since every folder
  you open is one you already own. It is seeded once into
  `~/.hangar/code-server/User/settings.json`; edit that file freely afterwards.
- Ports: `7788` for Hangar, `7789` for code-server. Override with
  `HANGAR_PORT` / `HANGAR_CODE_PORT`. An already-running code-server on 7789 is
  adopted rather than duplicated.
