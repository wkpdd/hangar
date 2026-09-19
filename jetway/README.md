# Jetway

Reseller middleware for proxy subscriptions — the layer between where you buy
capacity and the customers who pay you for it.

It does the part that is the same for every such business: accounts, plans,
orders, per-customer credentials, quota and expiry enforcement, and one
subscription URL that renders itself correctly for whichever client asks —
Shadowrocket, Clash/mihomo, sing-box, Surge, v2rayN.

```
  wholesale supply                jetway                     customers
  ────────────────                ──────                     ─────────
  upstream sub link  ──┐                                 ┌──  Shadowrocket
  pasted node list   ──┼──▶  node pool ──▶ entitlement ──┼──  Clash / mihomo
  your own servers   ──┘      + plans      + metering    └──  sing-box / Surge
                                  ▲                │
                                  └── node agents ─┘
                                      (users out, traffic in)
```

## What it does

- **Ingests supply** from a wholesale subscription URL, a pasted node list, or
  nodes you run yourself. Understands base64 lists, plain URI lists, Clash YAML
  and sing-box JSON; speaks `ss` `vmess` `vless` `trojan` `hysteria2` `tuic`.
- **Re-issues per customer.** Each account gets its own subscription token and
  its own derived credentials — one link, revocable on its own.
- **Renders per client.** Detects the client from its User-Agent and emits the
  one dialect it understands — base64 URI list, Clash YAML, sing-box JSON or a
  Surge ini — with the `subscription-userinfo` header so the
  client shows remaining data and expiry.
- **Enforces entitlement** in one place. Expired, out of data, banned or unpaid
  all resolve through a single `status()` that the portal, the subscription
  endpoint and the node agents each consult, so they cannot disagree.
- **Meters traffic** reported by your nodes, with a per-node billing multiplier
  for expensive lines, and cuts service off at the quota.
- **Sells.** Plans, orders, a payment-provider interface, and an admin panel.

## Quick start

```bash
cd jetway
export JETWAY_SECRET=$(openssl rand -hex 24)
export JETWAY_AGENT_TOKEN=$(openssl rand -hex 24)
export JETWAY_ADMIN_EMAIL=you@example.com
export JETWAY_ADMIN_PASSWORD='something long'
node server.js            # http://127.0.0.1:8420
```

No `npm install` — it runs on the Node standard library alone (Node ≥ 22.5 for
`node:sqlite`). Installing the optional `yaml` package only widens the range of
exotic Clash configs the importer accepts.

```bash
node scripts/seed.js          # demo plans, nodes and a customer
node scripts/make-admin.js you@example.com
npm test                      # 43 tests
```

Then: sign in → **Admin** → add a source, paste or sync nodes, create plans.
Customers register in the portal, buy a plan, and get a subscription link with
one-tap import buttons for Shadowrocket, Clash and sing-box.

---

# What this business actually requires

The software is the small part. Here is the rest, honestly.

## 1. A supply model — pick with your eyes open

**Reselling an upstream** is cheapest to start and has a hard ceiling:

- A resold node's credentials belong to the *wholesale* account and are shared
  by every customer you put on it. You **cannot meter or revoke one customer**
  on a resold node — Jetway passes those nodes through untouched and marks them
  `origin: upstream` precisely so this is visible rather than a surprise.
  Quota and expiry still work (you stop *serving them the node*), but nothing
  stops a customer who saved the URI from using it after they lapse.
- Your upstream's IP bans, overselling and downtime are your reputation.
- Most upstreams **forbid resale** unless they run an explicit reseller
  (分销) programme. Check before you build a customer base on one, and prefer
  an upstream with a reseller API — that is the only version of this with real
  per-customer accounting.
- Single point of failure: one upstream's disappearance takes your whole
  business with it. Carry two, in separate groups.

**Running your own nodes** costs more and removes every one of those limits.
You rent servers, run Xray/sing-box/Hysteria2, and run an agent that pulls the
user list and pushes traffic counters — see [NODE-AGENT.md](NODE-AGENT.md).
Per-customer credentials, real metering and instant revocation all work.

Most real operators are a hybrid, and Jetway is built for that: `origin: own`
nodes get personalised credentials, `origin: upstream` nodes are relayed as-is,
and both appear in one subscription.

## 2. Legal exposure — read this before spending money

- **Mainland China**: operating a cross-border VPN without a licence is
  prohibited (the 2017 MIIT notice, under the 电信条例). This is not a
  grey area for the *operator*, whatever the practice around it. Services in
  this market run offshore and anonymously for that reason, and their operators
  take a real personal risk.
- **Elsewhere**: selling proxy access is ordinarily lawful, but you become an
  intermediary for your customers' traffic. Expect abuse complaints, and decide
  your logging policy deliberately — Jetway keeps subscription-fetch IPs for
  device-limit enforcement and prunes them after 90 days. Tune `traffic.prune`
  to whatever you can defend.
- **UAE, Oman, Iran, Russia, Turkmenistan** and others restrict or ban VPN
  provision specifically. Your jurisdiction is a business decision, not a
  detail.
- Jurisdiction, company, terms of service and privacy policy are all your own
  work. None of this is legal advice.

## 3. Payments — the part that surprises people

Most mainstream processors' acceptable-use policies restrict or exclude VPN and
proxy resale, and accounts get closed after the money is taken, not before.
Plan for it:

- **Crypto (USDT TRC-20 especially)** is what this market actually runs on:
  irreversible, no chargebacks, no AUP.
- **Third-party Chinese gateways** (码支付 / epay-style) for Alipay and WeChat.
  Rates are poor and reliability varies.
- **Stripe/PayPal**: read the AUP, and assume a frozen balance is possible.

Jetway ships a `manual` provider that needs no credentials — the customer pays
however you arranged, you press **Mark paid**. Real providers are the same two
functions (`start`, `settle`) with an HTTP call inside; see `src/billing.js`.
Keep `markPaid`'s replay guard in any provider you add: payment webhooks retry,
and a double delivery must never grant two months for one payment.

## 4. Infrastructure and running cost

Ballpark monthly, for a small service. Prices move; treat as orders of magnitude.

| Item | Cost | Notes |
| --- | --- | --- |
| Panel host | $5–10 | Anywhere; it is not in the data path |
| Domain + DNS | ~$1 | Put Cloudflare in front of the panel |
| Wholesale supply | $10–50 | Reseller plan, per month |
| Own relay VPS | $5–15 each | Cheap transit; the entry point customers connect to |
| Own IEPL/IPLC line | $30–200 each | The expensive thing; bill it at x2–x3 |
| Payment fees | 1–5% | Higher via third-party gateways |

The unit economics are simple and unforgiving: you sell a GB for less than you
pay for it, or you sell quota most customers never fully use. Node rate
multipliers exist so premium lines stay solvent.

## 5. Operations

- **TLS is mandatory.** A subscription token in a URL is a bearer credential.
  Terminate HTTPS at a reverse proxy and set `JETWAY_SITE_URL` to the https
  origin — Jetway refuses to start on a non-local plain-http origin.
- **Back up the database.** `~/.jetway/jetway.db` is every customer and every
  order. Copy it somewhere else, on a schedule, and test the restore.
- **Watch your upstream's own quota.** Jetway surfaces the upstream's
  `subscription-userinfo` on sync — it is the only warning before a wholesale
  plan runs dry and every customer goes dark at once.
- **Support is the real job.** "It stopped working" is 90% of the inbound, and
  usually a client on the wrong format or an expired plan. The notice-node
  behaviour below exists to answer most of those without a ticket.

## 6. The client is not yours to ship

Shadowrocket is a closed-source paid iOS app (~$2.99) — you cannot obtain its
source, bundle it, or resell it. Neither can you with Quantumult X or Surge.
Clash/mihomo, sing-box and v2rayN are open source, but you still would not ship
them; nobody in this market does.

**What you sell is the subscription, not the app.** Customers install a client
they already have or buy it themselves, and paste your link. That is why the
subscription renderer is the centre of this codebase: the link *is* the product.

---

## Configuration

| Variable | Required | Meaning |
| --- | --- | --- |
| `JETWAY_SECRET` | ✅ | Signs sessions, derives every customer credential. Changing it invalidates all of them. |
| `JETWAY_AGENT_TOKEN` | ✅ | Shared secret your node agents present. |
| `JETWAY_SITE_URL` | | Public origin used to build subscription links. Must be https in production. |
| `JETWAY_SITE_NAME` | | Shown in clients and in the panel. |
| `JETWAY_ADMIN_EMAIL` / `_PASSWORD` | | Creates the first admin, once, on an empty database. |
| `JETWAY_PORT` / `JETWAY_HOST` | | Listen address. Default `127.0.0.1:8420`. |
| `JETWAY_DB` | | SQLite path. Default `~/.jetway/jetway.db`. |
| `JETWAY_UPSTREAM_TTL` | | Seconds an upstream body is cached. Default 300. |
| `JETWAY_SUB_RATE_LIMIT` | | Subscription fetches per token per hour. Default 60. |

Registration never grants admin. Promote deliberately, with
`scripts/make-admin.js` or the bootstrap variables — a panel that hands admin to
whoever signs up first is a panel someone else owns.

## Design notes worth knowing

**Failures are delivered as node names.** An expired customer's subscription
returns one unusable node called *"Subscription expired — renew to restore
service"*. Clients render node lists verbatim but swallow HTTP errors silently,
so this is the only channel that reliably reaches the person. It converts a
support ticket into a renewal.

**Upstream nodes are disabled, never deleted.** A wholesale panel that hiccups
and returns half its list must not destroy your node history or silently shrink
every customer's list. They come back enabled on the next good sync, with
their ids and traffic history intact.

**Renewals extend, they do not restart.** Buying while still in date adds to the
existing expiry. Getting this wrong punishes your most reliable customers.

**Traffic multipliers are applied by the panel, not the node.** Agents report
raw bytes; Jetway bills `bytes × node.rate`. An agent that pre-multiplies will
double-bill.

## Layout

```
server.js              boot, routing, housekeeping
src/config.js          environment, and the checks that refuse a bad boot
src/db.js              sqlite schema + migrations
src/ids.js             token generation, credential derivation, password hashing
src/accounts.js        accounts, plans applied, entitlement status
src/billing.js         plans, orders, payment provider interface
src/nodes.js           node pool, source sync, region detection
src/upstream.js        fetching and importing wholesale supply
src/subscribe.js       per-customer assembly — the core
src/traffic.js         metering and reporting
src/proxy/parse.js     proxy URI → node model
src/proxy/list.js      base64 / clash / sing-box list → node model
src/proxy/render.js    node model → proxy URI
src/proxy/clash.js     node model → Clash.Meta YAML
src/proxy/singbox.js   node model → sing-box JSON
src/proxy/surge.js     node model → Surge ini
src/proxy/yaml.js      YAML subset, so Clash parses with zero installs
src/http/              router, sessions, routes
web/                   customer portal and admin panel
```

## Not included

Email delivery (verification, expiry reminders), a real payment provider,
referral and trial logic, i18n, and the node-side agent. Each is a deliberate
gap with a seam left for it — not something half-built.

On the client side, Quantumult X and Loon are served the base64 list they
understand, but their native resource formats are not generated. Surge is,
minus VLESS, which Surge does not support — those nodes are named in a comment
rather than dropped silently.
