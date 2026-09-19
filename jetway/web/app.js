'use strict';

const $ = (id) => document.getElementById(id);

let mode = 'login';
let state = null;

function toast(message, bad = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.className = 'toast'; }, 2400);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
function bytes(n) {
  let v = Number(n || 0);
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) { v /= 1024; i += 1; }
  return `${v < 10 && i > 0 ? v.toFixed(2) : v.toFixed(i ? 1 : 0)} ${UNITS[i]}`;
}

function money(cents, currency) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(cents / 100);
}

const date = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString() : '—');

function daysLeft(ts) {
  if (!ts) return null;
  return Math.ceil((ts * 1000 - Date.now()) / 86400000);
}

// ------------------------------------------------------------------- auth

for (const tab of document.querySelectorAll('[data-auth]')) {
  tab.onclick = () => {
    mode = tab.dataset.auth;
    document.querySelectorAll('[data-auth]').forEach((t) => t.classList.toggle('on', t === tab));
    $('authGo').textContent = mode === 'login' ? 'Sign in' : 'Create account';
    $('password').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  };
}

$('authGo').onclick = async () => {
  const email = $('email').value.trim();
  const password = $('password').value;
  try {
    await api('POST', `/api/auth/${mode}`, { email, password });
    await load();
  } catch (err) {
    toast(err.message, true);
  }
};

$('password').onkeydown = (e) => { if (e.key === 'Enter') $('authGo').click(); };

$('logout').onclick = async () => {
  await api('POST', '/api/auth/logout');
  location.reload();
};

// ------------------------------------------------------------ subscription

/** Client import schemes, so a customer never has to copy and paste a URL. */
function importLinks(url, name) {
  const encoded = encodeURIComponent(url);
  const b64 = btoa(url).replace(/=+$/, '');
  return {
    rocket: `shadowrocket://add/sub://${b64}?remark=${encodeURIComponent(name)}`,
    clash: `clash://install-config?url=${encoded}&name=${encodeURIComponent(name)}`,
    sing: `sing-box://import-remote-profile?url=${encoded}#${encodeURIComponent(name)}`,
  };
}

$('copySub').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('subUrl').value);
    toast('Subscription link copied');
  } catch {
    $('subUrl').select();
    toast('Press ⌘C / Ctrl+C to copy');
  }
};

$('resetToken').onclick = async () => {
  if (!confirm('Reset your link? Every device you have set up will stop working until you re-import the new one.')) return;
  try {
    const { subUrl } = await api('POST', '/api/me/reset-token');
    $('subUrl').value = subUrl;
    applyImportLinks(subUrl);
    toast('New link issued — re-import it on your devices');
  } catch (err) {
    toast(err.message, true);
  }
};

function applyImportLinks(url) {
  const links = importLinks(url, state?.siteName || 'Jetway');
  $('impRocket').href = links.rocket;
  $('impClash').href = links.clash;
  $('impSing').href = links.sing;
}

// ------------------------------------------------------------------ render

const STATUS_CLASS = {
  active: 'ok', 'no-plan': '', expired: 'bad', exhausted: 'warn', banned: 'bad',
};
const STATUS_TEXT = {
  active: 'Active', 'no-plan': 'No plan', expired: 'Expired', exhausted: 'Data used up', banned: 'Suspended',
};

function renderAccount() {
  const a = state.account;
  $('siteName').textContent = state.siteName;
  $('who').textContent = a.email;
  $('statusPill').textContent = STATUS_TEXT[a.status] || a.status;
  $('statusPill').className = `pill ${STATUS_CLASS[a.status] || ''}`;
  $('adminLink').classList.toggle('hidden', a.role !== 'admin');

  $('subUrl').value = state.subUrl;
  applyImportLinks(state.subUrl);

  const quota = a.quotaBytes;
  $('usedText').textContent = quota
    ? `${bytes(a.usedBytes)} of ${bytes(quota)} used`
    : `${bytes(a.usedBytes)} used`;

  const left = daysLeft(a.expiresAt);
  $('expiryText').textContent = a.expiresAt
    ? (left > 0 ? `${left} day${left === 1 ? '' : 's'} left · renews ${date(a.resetAt)}` : 'Expired')
    : '';

  const pct = quota ? Math.min(100, (a.usedBytes / quota) * 100) : 0;
  const bar = $('usageBar');
  bar.className = `bar${pct > 90 ? ' bad' : pct > 75 ? ' warn' : ''}`;
  bar.firstElementChild.style.width = `${pct}%`;

  $('statPlan').textContent = a.plan || 'None';
  $('statNodes').textContent = state.nodes.length;
}

function renderNodes() {
  const body = $('nodeRows');
  body.innerHTML = '';
  if (!state.nodes.length) {
    body.innerHTML = '<tr><td class="empty">No nodes — pick a plan below to get started.</td></tr>';
    return;
  }
  for (const node of state.nodes) {
    const tr = document.createElement('tr');
    const rate = Number(node.rate) !== 1 ? `<span class="pill warn">x${Number(node.rate).toFixed(1)}</span>` : '';
    tr.innerHTML = `<td>${escape(node.name)}</td>
      <td><span class="pill">${escape(node.type)}</span></td>
      <td>${escape(node.region || '')}</td>
      <td class="num">${rate}</td>`;
    body.appendChild(tr);
  }
}

function escape(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function renderPlans() {
  const { plans } = await api('GET', '/api/plans');
  const grid = $('planGrid');
  grid.innerHTML = '';
  if (!plans.length) {
    grid.innerHTML = '<p class="empty">No plans on sale yet.</p>';
    return;
  }
  for (const plan of plans) {
    const el = document.createElement('div');
    el.className = 'plan';
    el.innerHTML = `<h3>${escape(plan.name)}</h3>
      <div class="price">${money(plan.priceCents, plan.currency)} <small>/ ${escape(plan.period)}</small></div>
      <p>${escape(plan.description || '')}<br>${bytes(plan.quotaBytes)} · ${plan.deviceLimit} devices</p>`;
    const buy = document.createElement('button');
    buy.textContent = 'Buy';
    buy.onclick = async () => {
      buy.disabled = true;
      try {
        const { next } = await api('POST', '/api/orders', { planId: plan.id });
        toast(next?.message || 'Order placed');
        await loadOrders();
      } catch (err) {
        toast(err.message, true);
      } finally {
        buy.disabled = false;
      }
    };
    el.appendChild(buy);
    grid.appendChild(el);
  }
}

async function loadOrders() {
  const { orders } = await api('GET', '/api/me/orders');
  const body = $('orderRows');
  body.innerHTML = '';
  if (!orders.length) {
    body.innerHTML = '<tr><td colspan="5" class="empty">No orders yet.</td></tr>';
    return;
  }
  for (const o of orders) {
    const cls = o.status === 'paid' ? 'ok' : o.status === 'cancelled' ? 'bad' : 'warn';
    const tr = document.createElement('tr');
    tr.innerHTML = `<td class="mono">${escape(o.id)}</td>
      <td>${escape(o.plan_id)}</td>
      <td class="num">${money(o.amount_cents, o.currency)}</td>
      <td><span class="pill ${cls}">${escape(o.status)}</span></td>
      <td>${date(o.created_at)}</td>`;
    body.appendChild(tr);
  }
}

async function loadDevices() {
  const { devices, limit } = await api('GET', '/api/me/devices');
  $('statDevices').textContent = `${devices.length} / ${limit || '∞'}`;
}

async function load() {
  try {
    state = await api('GET', '/api/me');
  } catch {
    $('authCard').classList.remove('hidden');
    $('portal').classList.add('hidden');
    $('logout').classList.add('hidden');
    return;
  }
  $('authCard').classList.add('hidden');
  $('portal').classList.remove('hidden');
  $('logout').classList.remove('hidden');
  renderAccount();
  renderNodes();
  await Promise.all([renderPlans(), loadOrders(), loadDevices()]);
}

load();
