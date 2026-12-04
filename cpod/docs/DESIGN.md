# cpod design

## The constraint

The cheapest Node hosting is a shared cPanel plan: a few dollars a month, one
(or a handful of) "Setup Node.js App" slots, Phusion Passenger in front,
CloudLinux limits around the account. No root, no Docker, no long-lived
daemons you control, other customers on the same machine. cpod turns one slot
into many apps without needing anything the plan does not already give you.

## cPanel constraints → what cpod does

| Constraint | Consequence | cpod's answer |
| --- | --- | --- |
| One Passenger app per slot | One entry point for everything | `app.js` is a reverse proxy + supervisor; pods are child processes |
| Passenger may run several copies of `app.js` | Two copies would each start every pod | Leader election on a private control socket; followers forward raw traffic to the leader |
| Passenger idles `app.js` out | The supervisor dies; children must not linger | Every pod loads `preload.cjs`: exits on IPC disconnect and on a 3 s parent-pid watchdog |
| Other customers share `127.0.0.1` | A fixed TCP port is reachable by them | Control socket is a unix socket (mode 600) / named pipe; pods may listen on sockets too; ports are random |
| Memory is metered per account (LVE) | Many always-on apps do not fit | Scale to zero + a memory budget that sleeps least-recently-used idle pods |
| Disk and inode quotas | `node_modules` per release is ruinous | Content-addressed dependency layers, linked into releases (junctions on Windows) |
| Requests through Apache/LiteSpeed time out | Long npm installs would be cut off | Deploy responses stream progress lines |
| No root, no namespaces | No container isolation | Node's permission model, per pod, scoped to the pod's own folders |
| Developers build on Windows | Paths, links, sockets differ | Named pipes, junctions, `current` as a file not a symlink, tested on both |

## Docker → cpod

| Docker | cpod |
| --- | --- |
| Dockerfile | `pod.json` |
| image | `.cpod` bundle — `gzip(JSON{v, manifest, files})` |
| layer | dependency layer in `var/layers/<hash>` |
| container | pod (one Node process) |
| volume | `pods/<name>/data` (`DATA_DIR`) |
| `docker run -e` / secrets | `cpod env` → `pods/<name>/env.json` (mode 600) |
| `docker logs` | `cpod logs` — ring buffer + `logs/pod.log` |
| restart policy | exponential backoff 1 s → 60 s, reset after 60 s of uptime |
| ingress / Traefik | host + path routes in `pod.json` |
| `docker ps` | `cpod ls` / the dashboard |

## Process tree

```
Apache/LiteSpeed ─ Passenger
   ├─ node app.js   (leader)  ─ control socket var/run/control.sock
   │     ├─ node --permission … --require preload.cjs blog/server.js
   │     ├─ node --permission … --require preload.cjs shop/server.js
   │     └─ (npm ci, only while deploying)
   └─ node app.js   (follower) ── forwards every request over the control socket
```

A follower retries leadership every 5 s. When the leader dies, its pods exit
on their own (IPC disconnect), the follower wins the socket, loads pods from
disk and wakes them on demand. Stale unix sockets are cleared under a lock
file so two followers cannot both unlink each other's fresh socket.

## On disk

```
var/
  token                       admin token (600) unless CPOD_TOKEN is set
  run/control.sock            leader election + follower forwarding
  layers/<hash16>/            node_modules + .ready marker
  pods/<name>/
    current                   id of the active release (a file: works on Windows)
    state.json                {desired: running|stopped}
    env.json                  secrets (600)
    data/  tmp/  logs/pod.log(.1)
    releases/<YYYYMMDDTHHMMSS-rand>/  files + pod.json + .cpod-release.json
```

The layer hash covers dependencies, overrides, the lockfile, the Node ABI
(`process.versions.modules`), platform and arch — so upgrading Node in cPanel
builds a fresh layer instead of loading incompatible native modules.

## Lifecycle

`sleeping → starting → running → (idle) sleeping`, `running → crashed →
(backoff) starting`, and `stopped` whenever an admin says so. Concurrent wake
requests share a single start. A start waits for the app to accept a
connection (polled every 100 ms) rather than trusting a log line, and aborts
as soon as the process exits.

Deploys, rollbacks and removals are serialized. A deploy writes the release,
builds or reuses the layer, flips `current`, stops the old process, and starts
the new one. Only if that start fails does it flip `current` back and delete
the failed release — so a broken deploy costs a few seconds of downtime at
most, never an outage.

## Honest limits

- Node's permission model is defence in depth, **not** a sandbox for hostile
  code; the network is not restricted at all.
- Memory limits are V8 heap limits, not cgroups.
- Hosts that kill child processes or cap process counts limit how many pods
  can be awake at once.
- Cold starts follow every Passenger idle-out.

## Roadmap

1. Git/webhook deploys, health checks, per-pod cron, log search, metrics
   history, scheduled backups of `data/`.
2. WebAssembly pods via `node:wasi` (Python, Go, Rust) — real isolation and more
   languages on the same shared plan.
3. A multi-account control plane: one dashboard driving many cheap cPanel
   accounts as a cluster (Hangar's Pods tab is the first step: it already talks
   to any number of cpod servers, one per project).
