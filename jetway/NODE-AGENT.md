# Running your own nodes

Jetway does not move packets. It decides *who* is entitled to service and
publishes that to two audiences:

- **customers**, as a subscription URL their client reads;
- **nodes**, as a user list their proxy server enforces.

The second half is the [agent API](#agent-api). A node runs a normal proxy
server (Xray, sing-box, Hysteria2) plus a small agent that pulls the user list
from Jetway and pushes traffic counters back. The API is shaped after the
UniProxy protocol that [XrayR](https://github.com/XrayR-project/XrayR) and
[V2bX](https://github.com/wyx2685/V2bX) already speak, so you are configuring
an existing agent rather than writing one — but the paths are Jetway's own, so
point the agent at a small shim or adapt its `ApiHost` handling if it pins the
V2Board paths exactly.

## Agent API

Every call carries `?token=<JETWAY_AGENT_TOKEN>&node_id=<node id from the admin panel>`.

| Call | Purpose |
| --- | --- |
| `GET /api/agent/v1/config` | The node's own settings (port, transport, TLS) |
| `GET /api/agent/v1/users` | Who may connect right now, with their credentials |
| `POST /api/agent/v1/traffic` | `{"<accountId>": [up, down]}` in raw bytes |
| `POST /api/agent/v1/alive` | `{"<accountId>": ["ip", …]}` — returns who is over their device limit |

Pull users every 60 seconds and push traffic every 60 seconds. Jetway applies
the node's rate multiplier when it records traffic, so **report raw bytes** —
if the agent pre-multiplies, customers are billed twice over.

A user disappears from `/users` the moment they expire, exhaust their quota or
get banned. Agents that cache the list must honour a shrinking list, or a
lapsed customer keeps working until the node restarts.

## Credentials

Jetway derives each customer's `uuid` and `password` from their account secret
and `JETWAY_SECRET`. They are stable, so a node can cache them, and they all
change at once if you rotate an account — which is how you evict someone
without touching node configs.

**This only works for nodes you run** (`origin: own`). A resold upstream node
carries the wholesale account's credentials, shared by every customer on it:
you cannot meter or revoke one person there. See the README's supply section.

## A minimal agent

If you would rather not run XrayR, the loop is genuinely this small:

```js
const BASE = 'https://panel.example.com/api/agent/v1';
const Q = `token=${process.env.AGENT_TOKEN}&node_id=${process.env.NODE_ID}`;

setInterval(async () => {
  const { users } = await (await fetch(`${BASE}/users?${Q}`)).json();
  await applyToProxyServer(users);          // rewrite config / call the proxy's admin API
}, 60_000);

setInterval(async () => {
  const counters = await drainProxyCounters(); // {accountId: [up, down]} since last drain
  if (!Object.keys(counters).length) return;
  await fetch(`${BASE}/traffic?${Q}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(counters),
  });
}, 60_000);
```

`applyToProxyServer` and `drainProxyCounters` are the parts that depend on your
proxy. Xray exposes both over its gRPC stats/handler API; sing-box has a
comparable admin surface. Drain counters rather than reading totals — Jetway
accumulates what you send, so sending a running total bills it again each round.
