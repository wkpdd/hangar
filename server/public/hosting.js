'use strict';

/*
 * The Hosting tab: the project's cPanel account through its API token —
 * account usage, domains (subdomains, addon domains, SSL, routing to cpod),
 * MySQL databases (users, credentials, stats, browsing, SQL) and a one-click
 * "New site". Loaded before app.js; everything here runs after boot, so the
 * helpers it uses ($, el, api, state, toast, …) come from app.js.
 */

const HOSTING_VIEWS = [
  ['overview', 'Overview'],
  ['domains', 'Domains'],
  ['databases', 'Databases'],
];

function hostingBase() {
  return `/api/hosting/${encodeURIComponent(activeProject().id)}`;
}

function hostingPost(path, body) {
  return api(hostingBase() + path, { method: 'POST', body: body || {} });
}

function hostingShown() {
  return state.slotA === 'hosting' || (state.split && state.slotB === 'hosting');
}

function hFmt(n, formatter) {
  if (n === null || n === undefined) return '∞';
  if (formatter === 'format_bytes') return n ? humanSize(n).replace(/([A-Z])/, ' $1') : '0 B';
  if (formatter === 'format_bytes_per_second') return (n ? humanSize(n).replace(/([A-Z])/, ' $1') : '0 B') + '/s';
  if (formatter === 'percent') return `${n}%`;
  return Number(n).toLocaleString();
}

function hBytes(n) {
  return n ? humanSize(n).replace(/([A-Z])/, ' $1') : '0 B';
}

function hAgo(ts) {
  if (!ts) return '';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  return `${Math.round(s / 60)} min ago`;
}

function hButton(label, cls, onClick, title) {
  const b = el('button', cls || 'ghost-btn', label);
  if (title) b.title = title;
  b.onclick = async (e) => {
    e.stopPropagation();
    if (b.disabled) return;
    const old = b.textContent;
    b.disabled = true;
    try {
      await onClick(b);
    } catch (err) {
      toast(err.message, true);
    } finally {
      if (b.isConnected) {
        b.disabled = false;
        if (b.textContent === '…') b.textContent = old;
      }
    }
  };
  return b;
}

function hCard(title, right) {
  const card = el('div', 'pods-card');
  const head = card.appendChild(el('div', 'card-head'));
  head.appendChild(el('h3', null, title));
  head.appendChild(el('span', 'spacer'));
  for (const r of [].concat(right || [])) if (r) head.appendChild(r);
  return card;
}

function hTag(text, kind) {
  return el('span', 'h-tag' + (kind ? ' ' + kind : ''), text);
}

async function hCopy(text, what) {
  if (await clipboardWrite(text)) toast(`${what} copied`);
  else toast('Could not reach the clipboard', true);
}

/* --------------------------------------------------------------- entry */

async function showHosting(project, { fresh } = {}) {
  const h = state.hosting;
  if (h.projectId !== project.id) {
    Object.assign(h, { projectId: project.id, data: null, db: null, table: null, offset: 0, sql: '', view: h.view || 'overview' });
  }
  renderHostingBar(project);
  let status;
  try {
    status = await api(hostingBase());
  } catch (err) {
    return hostingMessage(err.message);
  }
  h.status = status;
  renderHostingBar(project);
  if (!status.connected) return renderHostingConnect(project, status);

  if (!h.data || fresh) {
    if (!h.data) hostingMessage('Loading your cPanel account…', true);
    try {
      h.data = await hostingPost('/overview', { fresh: !!fresh });
    } catch (err) {
      if (err.data && (err.data.cert || err.status === 401)) return renderHostingConnect(project, status, err);
      return hostingMessage(err.message, false, true);
    }
  }
  const current = activeProject();
  if (!current || current.id !== project.id) return;
  renderHostingBar(project);
  renderHostingView(project);
}

function hostingMessage(text, loading, retry) {
  const body = $('#hosting-body');
  body.innerHTML = '';
  const card = el('div', 'pods-card' + (loading ? ' h-loading' : ''));
  card.appendChild(el('p', null, text));
  if (retry) card.appendChild(hButton('Try again', 'ghost-btn', () => showHosting(activeProject(), { fresh: true })));
  body.appendChild(card);
}

function renderHostingBar(project) {
  const h = state.hosting;
  const s = h.status;
  const pill = $('#hosting-account');
  const connected = !!(s && s.connected);
  const viaCpod = connected && s.via === 'cpod';
  pill.textContent = connected ? `${s.user} @ ${new URL(s.url).hostname}${viaCpod ? ' · via cpod' : ''}` : 'not connected';
  pill.className = 'pill ' + (connected ? 'ok' : '');
  pill.title = !connected ? 'Connect a cPanel API token, or go through cpod'
    : viaCpod ? `Through cpod at ${s.url}: cPanel's own uapi, run as ${s.user} on the server`
      : `${s.url} · API token in your OS credential store`;

  const strip = $('#hosting-subtabs');
  strip.innerHTML = '';
  if (connected) {
    for (const [id, label] of HOSTING_VIEWS) {
      const btn = el('button', 'subtab' + (h.view === id ? ' active' : ''), label);
      btn.onclick = () => {
        h.view = id;
        if (id !== 'databases') h.db = null;
        renderHostingBar(project);
        renderHostingView(project);
      };
      strip.appendChild(btn);
    }
  }
  $('#hosting-meta').textContent = connected && h.data ? `updated ${hAgo(h.data.fetchedAt)}` : '';
  $('#hosting-refresh').classList.toggle('hidden', !connected);
  $('#hosting-newsite').classList.toggle('hidden', !connected);
}

function renderHostingView(project) {
  const h = state.hosting;
  const body = $('#hosting-body');
  const keep = body.scrollTop;
  body.innerHTML = '';
  if (h.data && h.data.errors && Object.keys(h.data.errors).length) {
    const warn = el('div', 'h-warn');
    warn.textContent = 'Some parts of your account could not be read: '
      + Object.entries(h.data.errors).map(([k, v]) => `${k} (${v})`).join(' · ');
    body.appendChild(warn);
  }
  if (h.view === 'domains') renderHostingDomains(project, body);
  else if (h.view === 'databases') {
    if (h.db) renderHostingDb(project, body);
    else renderHostingDatabases(project, body);
  } else renderHostingOverview(project, body);
  body.scrollTop = keep;
}

/* --------------------------------------------------------------- connect */

function renderHostingConnect(project, status, failure) {
  const body = $('#hosting-body');
  body.innerHTML = '';
  const grid = el('div', 'pods-setup');

  const intro = hCard('Manage your cPanel from Hangar');
  intro.appendChild(el('p', null, 'Create subdomains and domains, databases with their users and passwords, route domains to your pods, and watch disk, bandwidth and database usage — without opening cPanel.'));
  intro.appendChild(el('p', null, 'Hangar uses a cPanel API token, not your password. The token stays in your OS credential store.'));
  const ol = el('ol', 'pods-steps');
  for (const parts of [
    ['Log in to cPanel and open ', el('b', null, 'Security » Manage API Tokens'), '.'],
    ['Click ', el('b', null, 'Create'), ', name it ', el('code', null, 'hangar'), ', and pick an expiry date if you want one.'],
    ['Copy the token (cPanel shows it only once) and paste it here with your cPanel username.'],
  ]) {
    const li = el('li');
    for (const part of parts) li.appendChild(typeof part === 'string' ? document.createTextNode(part) : part);
    ol.appendChild(li);
  }
  intro.appendChild(ol);
  if (project.cpanelTabs && project.cpanelTabs.length) {
    intro.appendChild(hButton('Open cPanel', 'ghost-btn', () => { state.cpanel.activeIndex = 0; showTab('cpanel'); }));
  }
  grid.appendChild(intro);

  const form = hCard('Connect');
  const urlF = field('cPanel address', 'text', status.url || status.suggestedUrl || '', 'https://server.example.com:2083');
  const userF = field('cPanel username', 'text', status.user || '', 'cpuser');
  const tokF = field('API token', 'password', '', status.user ? '(saved — leave empty to keep it)' : 'paste the token');
  form.appendChild(urlF);
  form.appendChild(userF);
  form.appendChild(tokF);

  const certBox = el('div', 'h-cert hidden');
  form.appendChild(certBox);
  let pin = '';
  const showCert = (cert, changed) => {
    certBox.innerHTML = '';
    certBox.classList.remove('hidden');
    certBox.appendChild(el('p', null, changed
      ? '⚠ The certificate is different from the one you trusted before. Only continue if your host renewed it.'
      : 'This server’s certificate is not signed by an authority your computer trusts (common on shared hosting’s :2083). Compare the fingerprint with the one in cPanel or WHM before trusting it.'));
    const dl = el('div', 'h-kv');
    for (const [k, v] of [['Issued to', cert.subject], ['Issuer', cert.issuer], ['Expires', cert.validTo], ['Reason', cert.reason], ['SHA-256', cert.fingerprint]]) {
      if (!v) continue;
      dl.appendChild(el('span', 'k', k));
      dl.appendChild(el('span', 'v' + (k === 'SHA-256' ? ' mono' : ''), v));
    }
    certBox.appendChild(dl);
    certBox.appendChild(hButton('Trust this certificate and connect', 'primary-btn', async () => {
      pin = cert.fingerprint;
      await doConnect();
    }));
  };

  const err = el('p', 'h-error hidden');
  form.appendChild(err);

  const doConnect = async () => {
    err.classList.add('hidden');
    try {
      const res = await hostingPost('/connect', {
        url: urlF.querySelector('input').value,
        user: userF.querySelector('input').value,
        token: tokF.querySelector('input').value,
        pin,
      });
      replaceProject(res.project);
      state.hosting.data = null;
      toast(`Connected to ${res.info.user}${res.info.mainDomain ? ' · ' + res.info.mainDomain : ''}`);
      await refreshState();
      showHosting(activeProject());
    } catch (e) {
      if (e.data && e.data.cert) return showCert(e.data.cert, e.data.certChanged);
      err.textContent = e.message;
      err.classList.remove('hidden');
    }
  };
  const actions = el('div', 'actions');
  actions.appendChild(hButton('Connect', 'primary-btn', doConnect));
  if (status.user) {
    actions.appendChild(hButton('Forget this account', 'ghost-btn', async () => {
      if (!confirm('Forget the cPanel account and its saved API token for this project?')) return;
      const res = await hostingPost('/disconnect', { forgetToken: true });
      replaceProject(res.project);
      await refreshState();
      showHosting(activeProject());
    }));
  }
  form.appendChild(actions);
  form.appendChild(el('p', 'hint', 'Usually your domain or server name on port 2083. If you open cPanel through a link with /cpsess… in it, pasting that works too.'));
  grid.appendChild(form);

  // Hosts that switch API tokens off: cpod runs cPanel's own `uapi` as you.
  const viaCpod = hCard('No API token? Go through cpod');
  viaCpod.appendChild(el('p', null, 'If “Manage API Tokens” is missing or not allowed on your hosting, cpod can do the same work from inside your account: it runs cPanel’s own command-line API as your user. Nothing to paste — the cpod admin token already authorises it.'));
  const cpodOk = status.cpod && status.cpod.connected;
  if (cpodOk) {
    viaCpod.appendChild(el('p', 'hint', `cpod is linked: ${status.cpod.server}`));
    const err2 = el('p', 'h-error hidden');
    viaCpod.appendChild(hButton('Connect through cpod', 'primary-btn', async () => {
      err2.classList.add('hidden');
      try {
        const res = await hostingPost('/connect', { via: 'cpod' });
        replaceProject(res.project);
        state.hosting.data = null;
        toast(`Connected to ${res.info.user} through cpod`);
        await refreshState();
        showHosting(activeProject());
      } catch (e) {
        err2.textContent = e.message;
        err2.classList.remove('hidden');
      }
    }));
    viaCpod.appendChild(err2);
  } else {
    const ol = el('ol', 'pods-steps');
    for (const parts of [
      ['In the ', el('b', null, 'Pods'), ' tab, use ', el('b', null, 'Download cpod.zip'), '.'],
      ['Upload it in cPanel’s ', el('b', null, 'File Manager'), ', ', el('b', null, 'Extract'), ' it, and create the app in ', el('b', null, 'Setup Node.js App'), '.'],
      ['Test the connection in Pods, then come back and press ', el('b', null, 'Connect through cpod'), '.'],
    ]) {
      const li = el('li');
      for (const part of parts) li.appendChild(typeof part === 'string' ? document.createTextNode(part) : part);
      ol.appendChild(li);
    }
    viaCpod.appendChild(ol);
    viaCpod.appendChild(el('div', 'actions')).appendChild(hButton('Open Pods', 'ghost-btn', () => showTab('pods')));
  }
  grid.appendChild(viaCpod);
  body.appendChild(grid);

  if (failure) {
    if (failure.data && failure.data.cert) showCert(failure.data.cert, failure.data.certChanged);
    else { err.textContent = failure.message; err.classList.remove('hidden'); }
  }
}

/* --------------------------------------------------------------- overview */

function renderHostingOverview(project, body) {
  const d = state.hosting.data;
  const a = d.account;

  const top = el('div', 'h-grid');

  const acct = hCard('Account');
  const kv = el('div', 'h-kv');
  for (const [k, v] of [
    ['User', a.user],
    ['Main domain', a.mainDomain],
    ['Plan', a.plan],
    ['Server IP', a.ip],
    ['Home', a.home],
    ['Database', d.dbServer ? `MySQL/MariaDB ${d.dbServer.version}${d.dbServer.remote ? ' (remote)' : ''}` : ''],
    ['Database prefix', d.prefix || 'none'],
    ['Connected', state.hosting.status && state.hosting.status.via === 'cpod' ? 'through cpod (no API token)' : 'with an API token'],
  ]) {
    if (!v) continue;
    kv.appendChild(el('span', 'k', k));
    kv.appendChild(el('span', 'v', v));
  }
  acct.appendChild(kv);
  const foot = el('div', 'actions');
  foot.appendChild(hButton('Disconnect', 'ghost-btn', async () => {
    if (!confirm('Disconnect this project from the cPanel account?\n\nThe API token stays saved for other projects on the same account.')) return;
    const res = await hostingPost('/disconnect', {});
    replaceProject(res.project);
    await refreshState();
    showHosting(activeProject());
  }));
  acct.appendChild(foot);
  top.appendChild(acct);

  const usage = hCard('Usage');
  const list = el('div', 'h-meters');
  for (const u of d.usage) {
    if (u.error) continue;
    const row = el('div', 'h-meter');
    const head = row.appendChild(el('div', 'h-meter-head'));
    head.appendChild(el('span', null, u.label));
    head.appendChild(el('span', 'v', `${hFmt(u.usage, u.formatter)} / ${hFmt(u.maximum, u.formatter)}`));
    const bar = row.appendChild(el('div', 'h-bar'));
    const fill = bar.appendChild(el('span'));
    const pct = u.maximum ? Math.min(100, (u.usage / u.maximum) * 100) : 0;
    fill.style.width = `${u.maximum ? Math.max(pct, u.usage ? 1.5 : 0) : 0}%`;
    if (pct >= 90) fill.className = 'bad';
    else if (pct >= 75) fill.className = 'warn';
    if (!u.maximum) bar.classList.add('unlimited');
    list.appendChild(row);
  }
  usage.appendChild(list);
  top.appendChild(usage);
  body.appendChild(top);

  // This project
  const mine = hCard(`${project.name} on this account`, [
    hButton('New site…', 'primary-btn', () => openNewSite(project)),
  ]);
  const myDomains = d.domains.filter((x) => x.mine);
  const myDbs = d.databases.filter((x) => x.mine);
  if (!myDomains.length && !myDbs.length) {
    mine.appendChild(el('p', null, 'Nothing on this account is marked as this project’s yet. Use “New site” to create a domain and a database for it in one go, or mark existing ones with ☆ in Domains and Databases.'));
  }
  if (myDomains.length) {
    mine.appendChild(el('div', 'h-sub', 'Domains'));
    for (const dm of myDomains) mine.appendChild(domainLine(project, dm));
  }
  if (myDbs.length) {
    mine.appendChild(el('div', 'h-sub', 'Databases'));
    for (const db of myDbs) {
      const line = el('div', 'h-line');
      line.appendChild(el('b', null, db.name));
      line.appendChild(el('span', 'muted', `${hBytes(db.size)} · ${db.users.join(', ') || 'no user'}`));
      line.appendChild(el('span', 'spacer'));
      line.appendChild(hButton('Open', 'ghost-btn', () => openDb(project, db.name)));
      mine.appendChild(line);
    }
  }

  const cp = el('div', 'h-sub', 'cpod');
  mine.appendChild(cp);
  if (d.cpod.linked) {
    const line = el('div', 'h-line');
    line.appendChild(hTag('linked', 'ok'));
    line.appendChild(el('span', 'muted', d.cpod.server));
    line.appendChild(el('span', 'spacer'));
    line.appendChild(hButton('Pods tab', 'ghost-btn', () => showTab('pods')));
    mine.appendChild(line);
  } else {
    mine.appendChild(el('p', null, 'cpod is not linked to this project. It runs your Node apps as pods on this account, and Hangar uses it to read database stats on the server.'));
    const line = el('div', 'actions');
    line.appendChild(hButton('Install cpod through cPanel…', 'ghost-btn', () => openInstallCpod(project)));
    line.appendChild(hButton('Already installed? Link it in Pods', 'ghost-btn', () => showTab('pods')));
    mine.appendChild(line);
  }
  body.appendChild(mine);

  // Snapshot of the account
  const snap = el('div', 'h-grid');
  const doms = hCard(`Domains · ${d.domains.length}`, [hButton('Manage', 'ghost-btn', () => switchHostingView(project, 'domains'))]);
  for (const dm of d.domains.slice(0, 6)) doms.appendChild(domainLine(project, dm, true));
  if (d.domains.length > 6) doms.appendChild(el('p', 'hint', `and ${d.domains.length - 6} more`));
  snap.appendChild(doms);
  const dbs = hCard(`Databases · ${d.databases.length}`, [hButton('Manage', 'ghost-btn', () => switchHostingView(project, 'databases'))]);
  if (!d.databases.length) dbs.appendChild(el('p', null, 'No databases yet.'));
  const maxSize = Math.max(1, ...d.databases.map((x) => x.size));
  for (const db of [...d.databases].sort((x, y) => y.size - x.size).slice(0, 6)) {
    const row = el('div', 'h-meter clickable');
    row.onclick = () => openDb(project, db.name);
    const head = row.appendChild(el('div', 'h-meter-head'));
    head.appendChild(el('span', null, db.name));
    head.appendChild(el('span', 'v', hBytes(db.size)));
    row.appendChild(el('div', 'h-bar')).appendChild(el('span')).style.width = `${Math.max(1.5, (db.size / maxSize) * 100)}%`;
    dbs.appendChild(row);
  }
  snap.appendChild(dbs);
  body.appendChild(snap);
}

function switchHostingView(project, view) {
  state.hosting.view = view;
  state.hosting.db = null;
  renderHostingBar(project);
  renderHostingView(project);
}

function sslTag(ssl) {
  if (!ssl) return hTag('no SSL', 'bad');
  if (ssl.selfSigned) return hTag('self-signed', 'warn');
  const t = hTag(ssl.daysLeft === null ? 'SSL' : `SSL · ${ssl.daysLeft} d`, ssl.daysLeft !== null && ssl.daysLeft < 7 ? 'bad' : ssl.daysLeft !== null && ssl.daysLeft < 21 ? 'warn' : 'ok');
  t.title = `${ssl.issuer || 'certificate'}${ssl.notAfter ? ' · valid until ' + new Date(ssl.notAfter).toLocaleDateString() : ''}${ssl.autossl ? ' · AutoSSL' : ''}`;
  return t;
}

function domainLine(project, dm, compact) {
  const line = el('div', 'h-line');
  const name = el('a', 'h-domain', dm.domain);
  name.href = '#';
  name.onclick = (e) => { e.preventDefault(); openUrl(`https://${dm.domain}/`); };
  line.appendChild(name);
  line.appendChild(hTag(dm.type));
  line.appendChild(sslTag(dm.ssl));
  for (const pod of dm.pods || []) line.appendChild(hTag(`pod ${pod}`, 'pod'));
  if (!compact) {
    line.appendChild(el('span', 'spacer'));
    line.appendChild(el('span', 'mono muted', dm.docroot.replace(state.hosting.data.account.home, '~')));
  }
  return line;
}

/* --------------------------------------------------------------- domains */

function renderHostingDomains(project, body) {
  const d = state.hosting.data;
  const card = hCard(`Domains · ${d.domains.length}`, [
    hButton('Run AutoSSL', 'ghost-btn', async () => {
      await hostingPost('/autossl');
      toast('AutoSSL check started — certificates usually arrive within a few minutes');
    }, 'Ask cPanel to issue or renew free certificates for every domain'),
    hButton('Add domain…', 'ghost-btn', () => openAddDomain(project, 'addon')),
    hButton('Add subdomain…', 'primary-btn', () => openAddDomain(project, 'sub')),
  ]);
  const table = el('table', 'pods-table');
  const head = table.appendChild(el('tr'));
  for (const t of ['', 'Domain', 'SSL', 'Traffic', 'Pods', 'Folder', '']) head.appendChild(el('th', null, t));
  const routeCells = new Map();
  for (const dm of d.domains) {
    const tr = el('tr', dm.mine ? 'mine' : '');
    const star = el('button', 'h-star' + (dm.mine ? ' on' : ''), dm.mine ? '★' : '☆');
    star.title = dm.mine ? `Used by ${project.name} — click to unmark` : `Mark as used by ${project.name}`;
    star.onclick = async () => {
      try {
        const res = await hostingPost('/domains/mine', { domain: dm.domain, mine: !dm.mine });
        replaceProject(res.project);
        dm.mine = !dm.mine;
        renderHostingView(project);
      } catch (err) { toast(err.message, true); }
    };
    tr.appendChild(el('td')).appendChild(star);
    const name = tr.appendChild(el('td'));
    const a = name.appendChild(el('a', 'h-domain', dm.domain));
    a.href = '#';
    a.onclick = (e) => { e.preventDefault(); openUrl(`https://${dm.domain}/`); };
    name.appendChild(document.createTextNode(' '));
    name.appendChild(hTag(dm.type));
    tr.appendChild(el('td')).appendChild(sslTag(dm.ssl));
    const traffic = tr.appendChild(el('td'));
    traffic.appendChild(el('span', 'muted', '…'));
    const pods = tr.appendChild(el('td'));
    if (dm.pods.length) dm.pods.forEach((p) => pods.appendChild(hTag(p, 'pod')));
    else pods.appendChild(el('span', 'muted', '—'));
    tr.appendChild(el('td', 'mono', dm.docroot.replace(d.account.home, '~')));
    const acts = el('div', 'acts');
    const routeSlot = acts.appendChild(el('span', 'h-routeslot'));
    routeCells.set(dm.domain, { traffic, routeSlot, dm });
    if (dm.type !== 'main') {
      acts.appendChild(hButton('Remove', 'ghost-btn danger', async () => {
        const podsNote = dm.pods.length ? `\n\nPods answering on it: ${dm.pods.join(', ')} — they will stop getting its traffic.` : '';
        if (!confirm(`Remove ${dm.domain} from cPanel?${podsNote}\n\nThe folder ${dm.docroot} and its files are kept.`)) return;
        const res = await hostingPost('/domains/delete', { domain: dm.domain });
        replaceProject(res.project);
        toast(`${dm.domain} removed`);
        await showHosting(project, { fresh: true });
      }));
    }
    tr.appendChild(el('td')).appendChild(acts);
    table.appendChild(tr);
  }
  card.appendChild(table);
  card.appendChild(el('p', 'hint', '★ marks the domains this project uses. Traffic shows where a domain’s requests go: plain files, cpod (your pods), or another Node/Passenger app. “Route to cpod” sends a domain to your pods; then add it to a pod’s hosts and deploy — or let “New site” do all of it.'));
  body.appendChild(card);
  fillDomainRoutes(project, routeCells);
}

const TRAFFIC = {
  cpod: ['→ cpod', 'pod', 'Requests go to cpod, which hands them to the pod that lists this domain'],
  app: ['Node app', 'ok', 'Another Passenger app runs here (for cpod’s own domain, that is cpod itself)'],
  files: ['files', '', 'Plain hosting: the files in the folder are served'],
};

async function fillDomainRoutes(project, cells) {
  let routes = {};
  try {
    routes = (await hostingPost('/domains/routes')).routes || {};
  } catch (_) { /* leave the dots */ }
  const linked = state.hosting.data && state.hosting.data.cpod.linked;
  for (const [domain, { traffic, routeSlot, dm }] of cells) {
    if (!traffic.isConnected) return;
    const r = routes[domain];
    traffic.innerHTML = '';
    if (r && TRAFFIC[r]) {
      const t = hTag(TRAFFIC[r][0], TRAFFIC[r][1]);
      t.title = TRAFFIC[r][2];
      traffic.appendChild(t);
    } else traffic.appendChild(el('span', 'muted', '—'));
    routeSlot.innerHTML = '';
    if (!linked) continue;
    if (r === 'cpod') {
      routeSlot.appendChild(hButton('Unroute', 'ghost-btn', async () => {
        if (!confirm(`Stop sending ${domain} to cpod?\n\nIts folder’s files will be served again. Pods keep running.`)) return;
        await hostingPost('/domains/unlink', { domain });
        toast(`${domain} no longer goes to cpod`);
        renderHostingView(project);
      }, 'Remove the cpod lines from this domain’s .htaccess'));
    } else if (r !== 'app') {
      routeSlot.appendChild(hButton('Route to cpod', 'ghost-btn', async (b) => {
        const main = dm.type === 'main' ? '\n\nThis is the account’s main domain — the site in public_html will be replaced by your pods (files that exist are still served).' : '';
        if (!confirm(`Send every request for ${domain} to cpod?${main}\n\nYou can undo it with Unroute.`)) return;
        await routeDomain(project, domain, b);
        renderHostingView(project);
      }, 'Send this domain to cpod (Passenger lines in its .htaccess), so a pod can answer on it'));
    }
  }
}

async function routeDomain(project, domain, btn, force) {
  btn.textContent = '…';
  try {
    const res = await hostingPost('/domains/link', { domain, force: !!force });
    const how = { copied: 'using cpod’s own Passenger settings', 'application-manager': 'through Application Manager', generated: 'with Passenger lines written from cpod’s report', already: '' }[res.method] || '';
    toast(res.check && res.check.ok
      ? `${domain} now reaches cpod ${how}`
      : `${domain} routed to cpod ${how}. It does not answer yet — DNS or SSL may still be on the way.`, !(res.check && res.check.ok) && res.method !== 'already');
    btn.textContent = 'Routed ✓';
  } catch (err) {
    btn.textContent = 'Route to cpod';
    if (err.data && err.data.conflict) {
      if (confirm(`${err.message}\n\nReplace it with cpod?`)) return routeDomain(project, domain, btn, true);
      return;
    }
    throw err;
  }
}

function domainRoots() {
  return state.hosting.data.domains.filter((x) => x.type === 'main' || x.type === 'addon').map((x) => x.domain);
}

function openAddDomain(project, kind) {
  let labelI; let rootS; let domainI; let dirI; let mineC;
  openModal(kind === 'sub' ? 'Add a subdomain' : 'Add a domain', (b) => {
    if (kind === 'sub') {
      b.appendChild(el('p', 'hint', 'A subdomain like shop.example.com. It gets its own folder; DNS for it usually exists already.'));
      const row = el('div', 'h-row');
      const lf = field('Subdomain', 'text', '', 'shop');
      labelI = lf.querySelector('input');
      row.appendChild(lf);
      row.appendChild(el('span', 'h-dot', '.'));
      const rf = el('div', 'field');
      rf.appendChild(el('label', null, 'Under'));
      rootS = document.createElement('select');
      for (const r of domainRoots()) rootS.appendChild(new Option(r, r));
      rf.appendChild(rootS);
      row.appendChild(rf);
      b.appendChild(row);
    } else {
      b.appendChild(el('p', 'hint', 'Another domain you own, hosted on this account (an “addon domain”). Point its DNS at this server first.'));
      const df = field('Domain', 'text', '', 'example.org');
      domainI = df.querySelector('input');
      b.appendChild(df);
    }
    const dirF = field('Folder (optional)', 'text', '', kind === 'sub' ? 'public_html/shop.example.com' : 'public_html/example.org');
    dirI = dirF.querySelector('input');
    b.appendChild(dirF);
    const c = el('label', 'check');
    mineC = document.createElement('input');
    mineC.type = 'checkbox';
    mineC.checked = true;
    c.appendChild(mineC);
    c.appendChild(document.createTextNode(` Mark as used by ${project.name}`));
    b.appendChild(c);
    setTimeout(() => (labelI || domainI).focus(), 50);
  }, [
    { label: 'Cancel', onClick: (close) => close() },
    {
      label: 'Create', cls: 'primary-btn', onClick: async (close) => {
        try {
          const res = await hostingPost('/domains/create', kind === 'sub'
            ? { kind, label: labelI.value, root: rootS.value, dir: dirI.value, mine: mineC.checked }
            : { kind, domain: domainI.value, dir: dirI.value, mine: mineC.checked });
          if (res.project) replaceProject(res.project);
          close();
          toast(`${res.domain} created`);
          await showHosting(project, { fresh: true });
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);
}

/* --------------------------------------------------------------- databases */

function renderHostingDatabases(project, body) {
  const d = state.hosting.data;
  const card = hCard(`MySQL databases · ${d.databases.length}`, [
    hButton('Create database…', 'primary-btn', () => openCreateDb(project)),
  ]);
  if (!d.databases.length) card.appendChild(el('p', null, 'No databases on this account yet.'));
  else {
    const table = el('table', 'pods-table');
    const head = table.appendChild(el('tr'));
    for (const t of ['', 'Database', 'Size', 'Users', '']) head.appendChild(el('th', null, t));
    for (const db of d.databases) {
      const tr = el('tr', db.mine ? 'mine' : '');
      const star = el('button', 'h-star' + (db.mine ? ' on' : ''), db.mine ? '★' : '☆');
      star.title = db.mine ? `Used by ${project.name}` : `Mark as used by ${project.name}`;
      star.onclick = async () => {
        try {
          const res = await hostingPost('/db/mine', { name: db.name, user: db.users[0] || '', mine: !db.mine });
          replaceProject(res.project);
          db.mine = !db.mine;
          renderHostingView(project);
        } catch (err) { toast(err.message, true); }
      };
      tr.appendChild(el('td')).appendChild(star);
      const name = tr.appendChild(el('td'));
      const a = name.appendChild(el('a', 'h-domain', db.name));
      a.href = '#';
      a.onclick = (e) => { e.preventDefault(); openDb(project, db.name); };
      tr.appendChild(el('td', 'mono', hBytes(db.size)));
      const users = tr.appendChild(el('td'));
      if (!db.users.length) users.appendChild(el('span', 'muted', 'no user'));
      for (const u of db.users) {
        const t = hTag(db.credentials.includes(u) ? `🔑 ${u}` : u, db.credentials.includes(u) ? 'ok' : '');
        t.title = db.credentials.includes(u) ? 'Hangar has this user’s password' : 'Hangar does not know this user’s password';
        users.appendChild(t);
      }
      const acts = el('div', 'acts');
      acts.appendChild(hButton('Open', 'ghost-btn', () => openDb(project, db.name)));
      acts.appendChild(hButton('Remove', 'ghost-btn danger', () => removeDb(project, db)));
      tr.appendChild(el('td')).appendChild(acts);
      table.appendChild(tr);
    }
    card.appendChild(table);
  }
  card.appendChild(el('p', 'hint', `Names start with “${d.prefix || '(no prefix)'}” on this account. 🔑 means Hangar holds the user’s password (in your OS keychain), so it can show credentials, push them to a pod and browse the data.`));
  body.appendChild(card);
}

async function removeDb(project, db) {
  const typed = prompt(`Delete the database ${db.name} and ALL its data?\n\nThis cannot be undone. Type the database name to confirm:`);
  if (typed === null) return;
  if (typed.trim() !== db.name) return toast('The name did not match — nothing was deleted', true);
  const dropUsers = db.users.length && confirm(`Also delete its user${db.users.length > 1 ? 's' : ''} (${db.users.join(', ')}) if no other database uses them?`);
  const res = await hostingPost('/db/delete', { name: db.name, dropUsers: !!dropUsers });
  replaceProject(res.project);
  toast(`${db.name} deleted${res.droppedUsers && res.droppedUsers.length ? ` with ${res.droppedUsers.join(', ')}` : ''}`);
  state.hosting.db = null;
  await showHosting(project, { fresh: true });
}

function openCreateDb(project) {
  const d = state.hosting.data;
  let nameI; let userI; let mineC;
  openModal('Create a MySQL database', (b) => {
    b.appendChild(el('p', 'hint', 'Creates the database, a user with a strong generated password, and gives that user all privileges on it. The password goes to your OS keychain — you can copy it or push it to a pod any time.'));
    const nf = field(`Database name${d.prefix ? ` (after “${d.prefix}”)` : ''}`, 'text', (project.name || 'app').toLowerCase().replace(/[^a-z0-9_]+/g, '_').slice(0, 20), 'shop');
    nameI = nf.querySelector('input');
    b.appendChild(nf);
    const uf = field(`User name${d.prefix ? ` (after “${d.prefix}”)` : ''} — empty: same as the database`, 'text', '', '');
    userI = uf.querySelector('input');
    b.appendChild(uf);
    const c = el('label', 'check');
    mineC = document.createElement('input');
    mineC.type = 'checkbox';
    mineC.checked = true;
    c.appendChild(mineC);
    c.appendChild(document.createTextNode(` Mark as used by ${project.name}`));
    b.appendChild(c);
    setTimeout(() => nameI.select(), 50);
  }, [
    { label: 'Cancel', onClick: (close) => close() },
    {
      label: 'Create', cls: 'primary-btn', onClick: async (close) => {
        try {
          const res = await hostingPost('/db/create', { name: nameI.value, user: userI.value });
          if (res.project) replaceProject(res.project);
          if (!mineC.checked) {
            const r2 = await hostingPost('/db/mine', { name: res.database, mine: false });
            replaceProject(r2.project);
          }
          close();
          toast(`${res.database} created with user ${res.user}`);
          await showHosting(project, { fresh: true });
          openDb(project, res.database, 'connection');
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);
}

function openDb(project, name, tab) {
  Object.assign(state.hosting, { view: 'databases', db: name, dbTab: tab || 'tables', table: null, offset: 0, order: null, stats: null });
  renderHostingBar(project);
  renderHostingView(project);
}

const DB_TABS = [['tables', 'Tables & stats'], ['browse', 'Browse'], ['sql', 'SQL'], ['connection', 'Connection']];

function renderHostingDb(project, body) {
  const h = state.hosting;
  const db = h.data.databases.find((x) => x.name === h.db);
  if (!db) { h.db = null; return renderHostingDatabases(project, body); }

  const head = el('div', 'h-dbhead');
  head.appendChild(hButton('‹ Databases', 'ghost-btn', () => { h.db = null; renderHostingView(project); }));
  head.appendChild(el('h2', null, db.name));
  head.appendChild(el('span', 'muted', `${hBytes(db.size)} on disk · ${db.users.join(', ') || 'no user'}`));
  head.appendChild(el('span', 'spacer'));
  const tabs = el('div', 'subtabs');
  for (const [id, label] of DB_TABS) {
    const b = el('button', 'subtab' + (h.dbTab === id ? ' active' : ''), label);
    b.onclick = () => { h.dbTab = id; renderHostingView(project); };
    tabs.appendChild(b);
  }
  head.appendChild(tabs);
  body.appendChild(head);

  const pane = el('div', 'h-dbpane');
  body.appendChild(pane);
  if (h.dbTab === 'connection') return renderDbConnection(project, db, pane);
  if (!h.data.cpod.linked) {
    const c = hCard('Needs cpod');
    c.appendChild(el('p', null, 'Stats, browsing and SQL run through cpod on the server, next to MySQL — so Remote MySQL never has to be opened to the internet. Link cpod in the Pods tab (or install it from the Overview) to use them.'));
    c.appendChild(hButton('Open Pods', 'ghost-btn', () => showTab('pods')));
    pane.appendChild(c);
    return;
  }
  if (h.dbTab === 'browse') return renderDbBrowse(project, db, pane);
  if (h.dbTab === 'sql') return renderDbSql(project, db, pane);
  return renderDbTables(project, db, pane);
}

function dbError(project, db, pane, err) {
  const needs = err.data && err.data.needsPassword;
  const c = hCard(needs ? 'Password needed' : 'Could not read the database');
  if (!needs) c.appendChild(el('p', 'h-error', err.message));
  if (needs) {
    c.appendChild(el('p', null, `Hangar needs the password of ${err.data.needsPassword}. Save it once, or reset it to a new one (apps using the old one will need the new one).`));
    c.appendChild(hButton('Enter password…', 'primary-btn', () => askDbPassword(project, db, err.data.needsPassword)));
    c.appendChild(hButton('Reset password', 'ghost-btn', () => resetDbPassword(project, db, err.data.needsPassword)));
  }
  pane.innerHTML = '';
  pane.appendChild(c);
}

async function renderDbTables(project, db, pane) {
  pane.appendChild(el('div', 'pods-card h-loading')).appendChild(el('p', null, 'Reading the database through cpod…'));
  let s;
  try {
    s = await hostingPost('/db/stats', { database: db.name });
  } catch (err) {
    return dbError(project, db, pane, err);
  }
  if (state.hosting.db !== db.name || state.hosting.dbTab !== 'tables') return;
  pane.innerHTML = '';
  state.hosting.stats = s;

  const tiles = el('div', 'h-tiles');
  const tile = (label, value, sub) => {
    const t = tiles.appendChild(el('div', 'h-tile'));
    t.appendChild(el('div', 'h-tile-v', value));
    t.appendChild(el('div', 'h-tile-k', label));
    if (sub) t.appendChild(el('div', 'h-tile-s', sub));
  };
  tile('Tables', String(s.totals.tables), s.totals.views ? `${s.totals.views} views` : '');
  tile('Rows (estimate)', s.totals.rows.toLocaleString());
  tile('Data + indexes', hBytes(s.totals.bytes));
  const up = s.status.Uptime || 0;
  const upText = up >= 86400 ? `${Math.floor(up / 86400)} d` : up >= 3600 ? `${Math.floor(up / 3600)} h` : `${Math.max(1, Math.floor(up / 60))} min`;
  tile('Server', (s.server.version || '').split('-')[0], `${s.server.charset || ''} · up ${upText}`);
  tile('Connections', `${s.status.Threads_connected ?? '?'} / ${s.limits.max_user_connections || s.limits.max_connections || '?'}`, s.limits.max_user_connections ? 'per-user limit' : 'server limit');
  tile('Routines · triggers · events', `${s.objects.routines ?? 0} · ${s.objects.triggers ?? 0} · ${s.objects.events ?? 0}`);
  pane.appendChild(tiles);

  const card = hCard(`Tables · ${s.tables.length}`, [el('span', 'muted', `via cpod (${s.via}) · ${s.ms} ms`)]);
  if (!s.tables.length) card.appendChild(el('p', null, 'This database has no tables yet.'));
  else {
    const max = Math.max(1, ...s.tables.map((t) => t.data_bytes + t.index_bytes));
    const table = el('table', 'pods-table');
    const hr = table.appendChild(el('tr'));
    for (const t of ['Table', 'Rows', 'Size', '', 'Engine', 'Updated', '']) hr.appendChild(el('th', null, t));
    for (const t of s.tables) {
      const tr = table.appendChild(el('tr'));
      const n = tr.appendChild(el('td'));
      n.appendChild(el('b', null, t.name));
      if (t.type === 'VIEW') n.appendChild(hTag('view'));
      tr.appendChild(el('td', 'mono', t.rows_estimate.toLocaleString()));
      tr.appendChild(el('td', 'mono', hBytes(t.data_bytes + t.index_bytes)));
      const barTd = tr.appendChild(el('td', 'h-barcell'));
      const bar = barTd.appendChild(el('div', 'h-bar'));
      bar.appendChild(el('span')).style.width = `${Math.max(1.5, ((t.data_bytes + t.index_bytes) / max) * 100)}%`;
      bar.title = `data ${hBytes(t.data_bytes)} · indexes ${hBytes(t.index_bytes)}${t.free_bytes ? ' · reclaimable ' + hBytes(t.free_bytes) : ''}`;
      tr.appendChild(el('td', 'mono', t.engine || ''));
      tr.appendChild(el('td', 'mono', t.updated ? String(t.updated).slice(0, 16) : '—'));
      const acts = el('div', 'acts');
      acts.appendChild(hButton('Browse', 'ghost-btn', () => {
        Object.assign(state.hosting, { dbTab: 'browse', table: t.name, offset: 0, order: null });
        renderHostingView(project);
      }));
      tr.appendChild(el('td')).appendChild(acts);
    }
    card.appendChild(table);
  }
  if (s.errors && s.errors.length) card.appendChild(el('p', 'hint', `Not available to this user: ${s.errors.join(' · ')}`));
  pane.appendChild(card);
}

function cellText(v) {
  if (v === null) return null;
  if (typeof v === 'object' && v.binary !== undefined) return `<${v.binary} bytes> ${v.hex}${v.binary > 32 ? '…' : ''}`;
  return String(v);
}

function resultGrid(columns, rows, opts = {}) {
  const wrap = el('div', 'h-gridwrap');
  const table = wrap.appendChild(el('table', 'h-data'));
  const hr = table.appendChild(el('tr'));
  for (const c of columns) {
    const th = hr.appendChild(el('th', null, c));
    if (opts.onSort) {
      th.classList.add('sortable');
      if (opts.order === c) th.textContent = `${c} ${opts.dir === 'desc' ? '↓' : '↑'}`;
      th.onclick = () => opts.onSort(c);
    }
  }
  for (const row of rows) {
    const tr = table.appendChild(el('tr'));
    for (const v of row) {
      const text = cellText(v);
      const td = tr.appendChild(el('td', text === null ? 'null' : '', text === null ? 'NULL' : text.length > 200 ? text.slice(0, 200) + '…' : text));
      if (text && text.length > 40) td.title = text.slice(0, 2000);
    }
  }
  return wrap;
}

async function renderDbBrowse(project, db, pane) {
  const h = state.hosting;
  const stats = h.stats && h.stats.database === db.name ? h.stats : null;
  if (!stats) {
    try {
      h.stats = await hostingPost('/db/stats', { database: db.name });
    } catch (err) {
      return dbError(project, db, pane, err);
    }
    if (h.db !== db.name || h.dbTab !== 'browse') return;
  }
  const tables = h.stats.tables.map((t) => t.name);
  if (!tables.length) {
    pane.appendChild(hCard('Browse')).appendChild(el('p', null, 'No tables yet.'));
    return;
  }
  if (!h.table || !tables.includes(h.table)) h.table = tables[0];

  const card = hCard('Browse');
  const bar = el('div', 'h-browsebar');
  const sel = document.createElement('select');
  for (const t of tables) sel.appendChild(new Option(t, t));
  sel.value = h.table;
  sel.onchange = () => { Object.assign(h, { table: sel.value, offset: 0, order: null }); renderHostingView(project); };
  bar.appendChild(sel);
  const info = bar.appendChild(el('span', 'muted', 'Loading…'));
  bar.appendChild(el('span', 'spacer'));
  const prev = bar.appendChild(el('button', 'ghost-btn', '‹ Prev'));
  const next = bar.appendChild(el('button', 'ghost-btn', 'Next ›'));
  card.appendChild(bar);
  const out = card.appendChild(el('div'));
  pane.appendChild(card);

  let page;
  try {
    page = await hostingPost('/db/table', { database: db.name, table: h.table, offset: h.offset, limit: 50, order: h.order, dir: h.dir });
  } catch (err) {
    out.appendChild(el('p', 'h-error', err.message));
    info.textContent = '';
    return;
  }
  if (h.db !== db.name || h.dbTab !== 'browse') return;
  const to = page.offset + page.rows.length;
  info.textContent = page.total === null ? `rows ${page.offset + 1}–${to}` : `rows ${page.total ? page.offset + 1 : 0}–${to} of ${page.total.toLocaleString()} · ${page.ms} ms`;
  prev.disabled = page.offset === 0;
  next.disabled = page.total !== null ? to >= page.total : page.rows.length < page.limit;
  prev.onclick = () => { h.offset = Math.max(0, h.offset - 50); renderHostingView(project); };
  next.onclick = () => { h.offset += 50; renderHostingView(project); };
  out.appendChild(resultGrid(page.rowColumns, page.rows, {
    order: h.order,
    dir: h.dir,
    onSort: (c) => {
      if (h.order === c) h.dir = h.dir === 'asc' ? 'desc' : 'asc';
      else Object.assign(h, { order: c, dir: 'asc' });
      h.offset = 0;
      renderHostingView(project);
    },
  }));

  const struct = hCard('Structure');
  const st = el('table', 'pods-table');
  const sh = st.appendChild(el('tr'));
  for (const t of ['Column', 'Type', 'Null', 'Key', 'Default', 'Extra']) sh.appendChild(el('th', null, t));
  for (const c of page.columns) {
    const tr = st.appendChild(el('tr'));
    tr.appendChild(el('td')).appendChild(el('b', null, c.name));
    for (const v of [c.type, c.nullable, c.key, c.default === null ? 'NULL' : c.default, c.extra]) tr.appendChild(el('td', 'mono', v || ''));
  }
  struct.appendChild(st);
  if (page.indexes.length) {
    const idx = {};
    for (const i of page.indexes) (idx[i.name] = idx[i.name] || { unique: i.unique, cols: [] }).cols.push(i.column);
    struct.appendChild(el('p', 'hint', 'Indexes: ' + Object.entries(idx).map(([n, i]) => `${n}${i.unique ? ' (unique)' : ''}: ${i.cols.join(', ')}`).join(' · ')));
  }
  pane.appendChild(struct);
}

const READ_ONLY_SQL = /^\s*(select|show|describe|desc|explain|with)\b/i;

function renderDbSql(project, db, pane) {
  const h = state.hosting;
  const card = hCard('SQL', [el('span', 'muted', 'one statement · up to 500 rows · Ctrl+Enter runs')]);
  const ta = el('textarea', 'h-sql');
  ta.value = h.sql || 'SELECT * FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()';
  ta.spellcheck = false;
  card.appendChild(ta);
  const bar = el('div', 'actions');
  const status = el('span', 'muted', '');
  const out = el('div');
  const run = async () => {
    const sql = ta.value.trim();
    h.sql = ta.value;
    if (!sql) return;
    if (!READ_ONLY_SQL.test(sql) && !confirm(`This statement can change ${db.name}:\n\n${sql.slice(0, 300)}\n\nRun it?`)) return;
    status.textContent = 'Running…';
    out.innerHTML = '';
    try {
      const r = await hostingPost('/db/query', { database: db.name, sql });
      if (r.error) {
        status.textContent = '';
        out.appendChild(el('p', 'h-error', `${r.code ? `#${r.code} ` : ''}${r.error}`));
        return;
      }
      if (r.columns && r.columns.length) {
        status.textContent = `${r.total ?? r.rows.length} row${(r.total ?? r.rows.length) === 1 ? '' : 's'}${r.truncated ? ` (showing ${r.rows.length})` : ''} · ${r.ms} ms`;
        out.appendChild(resultGrid(r.columns.map((c) => c.name), r.rows));
      } else {
        status.textContent = `${r.affectedRows} row${r.affectedRows === 1 ? '' : 's'} affected${r.insertId ? ` · insert id ${r.insertId}` : ''} · ${r.ms} ms`;
        h.stats = null;
      }
    } catch (err) {
      status.textContent = '';
      out.appendChild(el('p', 'h-error', err.message));
    }
  };
  ta.onkeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); run(); }
  };
  bar.appendChild(hButton('Run', 'primary-btn', run));
  bar.appendChild(status);
  card.appendChild(bar);
  card.appendChild(out);
  pane.appendChild(card);
  setTimeout(() => ta.focus(), 30);
}

async function renderDbConnection(project, db, pane) {
  const card = hCard('Connection');
  pane.appendChild(card);
  let creds;
  try {
    creds = await hostingPost('/db/credentials', { database: db.name });
  } catch (err) {
    return dbError(project, db, pane, err);
  }
  const kv = el('div', 'h-kv');
  const secretSpan = el('span', 'v mono', '•'.repeat(16));
  for (const [k, v] of [['Host', creds.host], ['Port', String(creds.port)], ['Database', creds.database], ['User', creds.user]]) {
    kv.appendChild(el('span', 'k', k));
    kv.appendChild(el('span', 'v mono', v));
  }
  kv.appendChild(el('span', 'k', 'Password'));
  kv.appendChild(secretSpan);
  card.appendChild(kv);
  const acts = el('div', 'actions');
  let shown = false;
  acts.appendChild(hButton('Show', 'ghost-btn', (b) => {
    shown = !shown;
    secretSpan.textContent = shown ? creds.password : '•'.repeat(16);
    b.textContent = shown ? 'Hide' : 'Show';
  }));
  acts.appendChild(hButton('Copy password', 'ghost-btn', () => hCopy(creds.password, 'Password')));
  acts.appendChild(hButton('Copy DATABASE_URL', 'ghost-btn', () => hCopy(creds.url, 'DATABASE_URL')));
  acts.appendChild(hButton('Copy as .env', 'ghost-btn', () => hCopy(Object.entries(creds.env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n', '.env lines')));
  acts.appendChild(hButton('Reset password', 'ghost-btn danger', () => resetDbPassword(project, db, creds.user)));
  card.appendChild(acts);
  card.appendChild(el('p', 'hint', '“localhost” is right for apps on this cPanel account, pods included. From your own computer the database is not reachable unless your host allows Remote MySQL.'));

  const push = hCard('Give a pod these settings');
  pane.appendChild(push);
  push.appendChild(el('p', null, `Sets ${Object.keys(creds.env).join(', ')} as the pod’s secrets. A running pod restarts to pick them up.`));
  let pods = [];
  try {
    pods = (await podsCall('GET', '/api/pods')).pods || [];
  } catch (_) {}
  if (!pods.length) {
    push.appendChild(el('p', 'hint', state.hosting.data.cpod.linked ? 'No pods on the server yet — deploy one from the Pods tab.' : 'Link cpod in the Pods tab to send these to a pod.'));
    return;
  }
  const row = el('div', 'h-row');
  const pf = el('div', 'field');
  pf.appendChild(el('label', null, 'Pod'));
  const sel = document.createElement('select');
  const mineName = state.pods && state.pods.info && state.pods.info.manifest && state.pods.info.manifest.raw ? state.pods.info.manifest.raw.name : '';
  for (const p of pods) sel.appendChild(new Option(p.name, p.name));
  if (mineName && pods.some((p) => p.name === mineName)) sel.value = mineName;
  pf.appendChild(sel);
  row.appendChild(pf);
  const prefF = field('Variable prefix', 'text', 'DB_', 'DB_');
  row.appendChild(prefF);
  push.appendChild(row);
  push.appendChild(hButton('Send to pod', 'primary-btn', async () => {
    const res = await hostingPost('/db/push', { database: db.name, user: creds.user, pod: sel.value, prefix: prefF.querySelector('input').value });
    toast(`${res.pod}: set ${res.keys.length} secrets${res.restarted ? ' — restarted' : ''}`);
  }));
}

function askDbPassword(project, db, user) {
  let pwI;
  openModal(`Password of ${user}`, (b) => {
    b.appendChild(el('p', 'hint', 'For a user created outside Hangar. It is checked against the server through cpod (when linked), then kept in your OS keychain.'));
    const f = field('Password', 'password', '', '');
    pwI = f.querySelector('input');
    b.appendChild(f);
    setTimeout(() => pwI.focus(), 50);
  }, [
    { label: 'Cancel', onClick: (close) => close() },
    {
      label: 'Save', cls: 'primary-btn', onClick: async (close) => {
        try {
          const res = await hostingPost('/db/save-password', { user, password: pwI.value, database: db.name });
          close();
          toast(res.verified ? 'Password checked and saved' : 'Password saved');
          await showHosting(project, { fresh: true });
          openDb(project, db.name, state.hosting.dbTab);
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);
}

async function resetDbPassword(project, db, user) {
  if (!confirm(`Give ${user} a new random password?\n\nApps that use the old password stop connecting until they get the new one (“Send to pod” does that for pods).`)) return;
  await hostingPost('/db/reset-password', { user });
  toast(`New password set for ${user} and saved in your keychain`);
  await showHosting(project, { fresh: true });
  openDb(project, db.name, 'connection');
}

/* --------------------------------------------------------------- install cpod */

function openInstallCpod(project) {
  const d = state.hosting.data;
  let dirI; let urlI;
  openModal('Install cpod through cPanel', (b) => {
    b.appendChild(el('p', 'hint', 'Uploads cpod (about 20 small files, no dependencies) into your home folder with cPanel’s file manager and makes a new admin token. No FTP needed.'));
    const df = field('Folder in your home', 'text', 'cpod', 'cpod');
    dirI = df.querySelector('input');
    b.appendChild(df);
    const uf = field('Address it will answer on', 'text', `https://apps.${d.account.mainDomain || 'example.com'}`, 'https://apps.example.com');
    urlI = uf.querySelector('input');
    b.appendChild(uf);
    b.appendChild(el('p', 'hint', 'Then, once, in cPanel » Setup Node.js App » Create Application: Node 20 or newer, application root = the folder above, application URL = this address, startup file app.js. After that every other domain can be routed to cpod from the Domains view.'));
  }, [
    { label: 'Cancel', onClick: (close) => close() },
    {
      label: 'Upload', cls: 'primary-btn', onClick: async (close) => {
        try {
          const res = await hostingPost('/install-cpod', { dir: dirI.value, server: urlI.value });
          replaceProject(res.project);
          close();
          toast(`Uploaded ${res.files} files to ~/${res.dir} — now create the Node.js app in cPanel`);
          await refreshState();
          showHosting(activeProject(), { fresh: true });
        } catch (err) { toast(err.message, true); }
      },
    },
  ]);
}

/* --------------------------------------------------------------- new site */

function openNewSite(project) {
  const d = state.hosting.data;
  if (!d) return toast('Connect the cPanel account first', true);
  const cpodOn = d.cpod.linked;
  const slug = (project.name || 'app').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'app';
  const f = {};
  openModal('New site', (b) => {
    b.classList.add('h-newsite');
    b.appendChild(el('p', 'hint', `Sets up ${project.name} on ${d.account.user}’s account in one go. Every step is shown as it runs; nothing is undone if a later step fails, so you can fix it and carry on from the tabs.`));

    const domSec = b.appendChild(el('div', 'h-section'));
    domSec.appendChild(el('div', 'h-sub', '1 · Domain'));
    const modeSel = document.createElement('select');
    for (const [v, label] of [['sub', 'A new subdomain'], ['addon', 'A new domain (addon)'], ['existing', 'A domain already on the account'], ['none', 'No domain']]) modeSel.appendChild(new Option(label, v));
    const mf = el('div', 'field');
    mf.appendChild(el('label', null, 'Use'));
    mf.appendChild(modeSel);
    domSec.appendChild(mf);
    const subRow = el('div', 'h-row');
    const lf = field('Subdomain', 'text', slug, 'shop');
    subRow.appendChild(lf);
    subRow.appendChild(el('span', 'h-dot', '.'));
    const rf = el('div', 'field');
    rf.appendChild(el('label', null, 'Under'));
    const rootSel = document.createElement('select');
    for (const r of domainRoots()) rootSel.appendChild(new Option(r, r));
    rf.appendChild(rootSel);
    subRow.appendChild(rf);
    domSec.appendChild(subRow);
    const addonF = field('Domain', 'text', '', 'example.org');
    domSec.appendChild(addonF);
    const exF = el('div', 'field');
    exF.appendChild(el('label', null, 'Domain'));
    const exSel = document.createElement('select');
    for (const x of d.domains) exSel.appendChild(new Option(x.domain, x.domain));
    exF.appendChild(exSel);
    domSec.appendChild(exF);
    const syncMode = () => {
      subRow.classList.toggle('hidden', modeSel.value !== 'sub');
      addonF.classList.toggle('hidden', modeSel.value !== 'addon');
      exF.classList.toggle('hidden', modeSel.value !== 'existing');
    };
    modeSel.onchange = syncMode;
    syncMode();

    const dbSec = b.appendChild(el('div', 'h-section'));
    dbSec.appendChild(el('div', 'h-sub', '2 · Database'));
    const dbC = el('label', 'check');
    const dbCb = document.createElement('input');
    dbCb.type = 'checkbox';
    dbCb.checked = true;
    dbC.appendChild(dbCb);
    dbC.appendChild(document.createTextNode(' Create a MySQL database and user (password generated, kept in your keychain)'));
    dbSec.appendChild(dbC);
    const dnF = field(`Name${d.prefix ? ` (after “${d.prefix}”)` : ''}`, 'text', slug.replace(/-/g, '_'), 'shop');
    dbSec.appendChild(dnF);
    dbCb.onchange = () => dnF.classList.toggle('hidden', !dbCb.checked);

    const podSec = b.appendChild(el('div', 'h-section'));
    podSec.appendChild(el('div', 'h-sub', '3 · App'));
    const depC = el('label', 'check');
    const depCb = document.createElement('input');
    depCb.type = 'checkbox';
    depCb.checked = cpodOn;
    depCb.disabled = !cpodOn;
    depC.appendChild(depCb);
    depC.appendChild(document.createTextNode(cpodOn
      ? ' Route the domain to cpod, add it to pod.json, deploy, and give the pod the database settings'
      : ' Deploy as a pod (link cpod in the Pods tab first)'));
    podSec.appendChild(depC);
    const sslC = el('label', 'check');
    const sslCb = document.createElement('input');
    sslCb.type = 'checkbox';
    sslCb.checked = true;
    sslC.appendChild(sslCb);
    sslC.appendChild(document.createTextNode(' Ask AutoSSL for a free certificate'));
    podSec.appendChild(sslC);

    const progress = b.appendChild(el('div', 'h-progress hidden'));
    Object.assign(f, { modeSel, lf, rootSel, addonF, exSel, dbCb, dnF, depCb, sslCb, progress });
  }, [
    { label: 'Close', onClick: (close) => { close(); if (state.hosting.jobId) showHosting(project, { fresh: true }); } },
    {
      label: 'Create', cls: 'primary-btn', id: 'h-newsite-go', onClick: async () => {
        const go = $('#h-newsite-go');
        const mode = f.modeSel.value;
        const body = {
          domain: mode === 'sub'
            ? { mode, label: f.lf.querySelector('input').value, root: f.rootSel.value }
            : mode === 'addon' ? { mode, name: f.addonF.querySelector('input').value }
              : mode === 'existing' ? { mode, name: f.exSel.value } : { mode: 'none' },
          database: { create: f.dbCb.checked, name: f.dnF.querySelector('input').value },
          deploy: f.depCb.checked,
          route: f.depCb.checked,
          ssl: f.sslCb.checked && mode !== 'none',
        };
        go.disabled = true;
        try {
          const res = await hostingPost('/new-site', body);
          state.hosting.jobId = res.jobId;
          document.querySelectorAll('.h-newsite .h-section').forEach((s) => s.classList.add('hidden'));
          f.progress.classList.remove('hidden');
          followNewSite(project, res.jobId, f.progress, go);
        } catch (err) {
          go.disabled = false;
          toast(err.message, true);
        }
      },
    },
  ]);
}

async function followNewSite(project, jobId, box, go) {
  let j;
  try {
    j = await api(`${hostingBase()}/job/${jobId}`);
  } catch (err) {
    box.textContent = err.message;
    return;
  }
  box.innerHTML = '';
  const steps = box.appendChild(el('div', 'h-steps'));
  for (const s of j.steps) {
    const row = steps.appendChild(el('div', 'h-step ' + s.state));
    row.appendChild(el('span', 'h-step-dot'));
    row.appendChild(el('span', null, s.title));
    if (s.error) row.appendChild(el('span', 'h-error', s.error));
  }
  const log = box.appendChild(el('pre', 'pods-logs pods-deploylog'));
  log.textContent = j.lines.join('\n');
  log.scrollTop = log.scrollHeight;
  if (j.state === 'running') {
    setTimeout(() => followNewSite(project, jobId, box, go), 700);
    return;
  }
  state.hosting.jobId = null;
  if (j.state === 'done') {
    const urls = (j.result.urls || []).concat(j.result.domain ? [`https://${j.result.domain}/`] : []);
    const links = box.appendChild(el('div', 'pods-urls'));
    for (const u of [...new Set(urls)]) links.appendChild(hButton(u, 'ghost-btn', () => openUrl(u)));
    toast('New site ready');
    go.textContent = 'Done';
  } else if (j.steps.length === 1) {
    // Only the up-front check failed: nothing changed, so let them fix the form.
    toast(j.error || 'Fix the highlighted problem and try again', true);
    document.querySelectorAll('.h-newsite .h-section').forEach((s) => s.classList.remove('hidden'));
    box.innerHTML = '';
    box.appendChild(el('p', 'h-error', `Nothing was changed: ${j.error}`));
    go.disabled = false;
    go.textContent = 'Create';
    return;
  } else {
    toast(j.error || 'New site stopped', true);
    go.textContent = 'Stopped';
  }
  const fresh = await hostingPost('/overview', { fresh: true }).catch(() => null);
  if (fresh) state.hosting.data = fresh;
  await refreshState();
  if (hostingShown()) renderHostingView(activeProject());
}

/* --------------------------------------------------------------- bar buttons */

document.addEventListener('DOMContentLoaded', () => {
  $('#hosting-refresh').onclick = () => showHosting(activeProject(), { fresh: true }).then(() => toast('Hosting refreshed'));
  $('#hosting-newsite').onclick = () => openNewSite(activeProject());
});
