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
```

Requires macOS, Node.js, and `brew install code-server` for the Editor tab.
The app icon is generated from `build/icon.svg` with
`./node_modules/.bin/electron scripts/make-icon.js`.

## The tabs

**Editor** — a real VS Code (code-server) opened on the project folder, one
persistent instance per project, so switching back is instant rather than a
reload. Extensions, themes and settings live in `~/.hangar/code-server`.

**Terminal** — a login shell in the project directory.

**Claude** — a Claude Code session in the project directory. Choose the model
(Opus / Sonnet / Haiku / account default) and the CLI version (the installed
`claude`, `npx @latest`, or a pinned version like `2.1.100`) before pressing
Start. "Continue last session" adds `--continue`. Your choice is remembered per
project.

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
**FTP/SFTP sync** for shared hosting, `git push`, or a custom command — with an
optional build step first. FTP deploys upload only files that changed since the
last deploy (tracked in a local manifest, so unreliable server timestamps don't
matter), always skip `.git`, `node_modules` and `.env`, and can optionally
delete remote files you've removed locally. **Dry run** shows exactly what would
change before anything is sent, and every deploy is logged in a history strip.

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

| Key | Action |
| --- | --- |
| `⌘1` … `⌘8` | Editor / Terminal / Claude / Files / Todo / cPanel / FTP / Settings |
| `⌥` + click / `⌥⌘1`… | Send that tab to the other pane |
| `⌘\` | Toggle dual view |
| `⌘⇧\` | Swap the two panes |
| `⌥←` `⌥→` | Focus pane A / pane B |
| `⌘B` | Collapse the sidebar to an icon rail |
| `⌘[` `⌘]` | Previous / next project |
| `⌘K` | Focus the project filter |

## Projects

The `+` button scans `~/Documents/dev` for folders you have not added yet, or
takes a path directly. Right-click a project to jump straight to its Settings.

Config lives in `~/.hangar/projects.json`. Removing a project never touches the
folder on disk. FTP passwords are **not** in that file — they go to the macOS
Keychain under the service `hangar.ftp.<project-id>`.

## Notes

- **Node.js is required** on the machine; the backend runs under your own Node
  (v26 here) rather than Electron's, so `node-pty`, `claude` and `npx` behave
  exactly as they do in Terminal.app.
- **npm's allow-scripts policy** blocks `node-pty`'s postinstall (leaving
  `spawn-helper` non-executable, which makes every terminal fail with
  `posix_spawnp failed`) and blocks Electron's binary download. `npm run
  postinstall` repairs both, and the server re-checks `spawn-helper` at boot.
- **Workspace trust is disabled** for the bundled code-server, since every folder
  you open is one you already own. It is seeded once into
  `~/.hangar/code-server/User/settings.json`; edit that file freely afterwards.
- Ports: `7788` for Hangar, `7789` for code-server. Override with
  `HANGAR_PORT` / `HANGAR_CODE_PORT`. An already-running code-server on 7789 is
  adopted rather than duplicated.
