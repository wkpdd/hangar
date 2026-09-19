'use strict';

const $ = (id) => document.getElementById(id);
const GB = 1024 ** 3;

function toast(message, bad = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast show${bad ? ' bad' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.className = 'toast'; }, 2600);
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

const money = (cents, cur) =>
  new Intl.NumberFormat(undefined, { style: 'currency', currency: cur || 'USD' }).format(cents / 100);

const when = (ts) => (ts ? new Date(ts * 1000).toLocaleString() : '—');
const day = (ts) => (ts ? new Date(ts * 1000).toLocaleDateString() : '—');

const escape = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

function cell(html) {
  const tr = document.createElement('tr');
  tr.innerHTML = html;
  return tr;
}

function actionButton(label, className, onclick) {
  const b = document.createElement('button');
  b.textContent = label;
  b.className = className;
  b.style.padding = '4px 10px';
  b.style.fontSize = '12px';
  b.onclick = onclick;
  return b;
}

// ---------------------------------------------------------------- sections

async function loadSummary() {
  const data = await api('GET', '/api/admin/summary');
  const s = data.summary;
  const paid = data.revenue.reduce((n, r) => n + r.cents, 0);
  const cur = data.revenue[0]?.currency || 'USD';
  $('stats').innerHTML = [
    ['Revenue', money(paid, cur)],
    ['Traffic', bytes(s.trafficTotal)],
    ['Active customers', `${s.activeAccounts} / ${s.accounts}`],
    ['Nodes up', `${s.nodesEnabled} / ${s.nodesTotal}`],
  ].map(([label, value]) => `<div class="stat"><b>${escape(value)}</b><span>${escape(label)}</span></div>`).join('');
}

async function loadSources() {
  const { sources } = await api('GET', '/api/admin/sources');
  const body = $('sourceRows');
  body.innerHTML = '';
  const picker = $('pasteSource');
  picker.innerHTML = '';

  if (!sources.length) {
    body.appendChild(cell('<td colspan="6" class="empty">No upstream yet. Add one, or add nodes you run yourself.</td>'));
  }
  for (const s of sources) {
    const err = s.last_error
      ? `<span class="pill bad" title="${escape(s.last_error)}">error</span>`
      : `<span class="pill ok">ok</span>`;
    const tr = cell(`<td>${escape(s.name)} ${err}</td>
      <td>${escape(s.group_name)}</td>
      <td class="num">x${Number(s.rate).toFixed(1)}</td>
      <td class="num">${s.node_count}</td>
      <td>${when(s.last_fetch_at)}</td>`);
    const td = document.createElement('td');
    if (s.url) {
      td.appendChild(actionButton('Sync', 'ghost', async () => {
        try {
          const out = await api('POST', `/api/admin/sources/${s.id}/sync`);
          toast(out.ok ? `${out.total} nodes (${out.added} new, ${out.disabled} gone)` : out.error, !out.ok);
          await refresh();
        } catch (e) { toast(e.message, true); }
      }));
    }
    td.appendChild(actionButton('Delete', 'danger', async () => {
      if (!confirm(`Delete ${s.name} and its nodes?`)) return;
      await api('DELETE', `/api/admin/sources/${s.id}`);
      await refresh();
    }));
    tr.appendChild(td);
    body.appendChild(tr);

    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    picker.appendChild(opt);
  }
}

async function loadNodes() {
  const { nodes } = await api('GET', '/api/admin/nodes');
  const body = $('nodeRows');
  body.innerHTML = '';
  $('nodeCount').textContent = `${nodes.filter((n) => n.enabled).length} enabled of ${nodes.length}`;
  if (!nodes.length) {
    body.appendChild(cell('<td colspan="8" class="empty">No nodes yet.</td>'));
  }
  for (const n of nodes) {
    const tr = cell(`<td>${escape(n.name)} ${n.enabled ? '' : '<span class="pill bad">off</span>'}</td>
      <td><span class="pill">${escape(n.type)}</span></td>
      <td class="mono">${escape(n.host)}:${n.port}</td>
      <td>${escape(n.group_name)}</td>
      <td><span class="pill ${n.origin === 'own' ? 'ok' : ''}">${escape(n.origin)}</span></td>
      <td class="num">x${Number(n.rate).toFixed(1)}</td>
      <td class="num">${n.online_users}</td>`);
    const td = document.createElement('td');
    td.appendChild(actionButton(n.enabled ? 'Disable' : 'Enable', 'ghost', async () => {
      await api('POST', '/api/admin/nodes', { ...n, enabled: !n.enabled });
      await loadNodes();
    }));
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

async function loadAccounts() {
  const q = encodeURIComponent($('accountSearch').value.trim());
  const { accounts } = await api('GET', `/api/admin/accounts?q=${q}`);
  const body = $('accountRows');
  body.innerHTML = '';
  if (!accounts.length) body.appendChild(cell('<td colspan="6" class="empty">No customers.</td>'));
  for (const a of accounts) {
    const cls = a.status === 'active' ? 'ok' : a.status === 'no-plan' ? '' : 'warn';
    const tr = cell(`<td>${escape(a.email)}${a.role === 'admin' ? ' <span class="pill">admin</span>' : ''}</td>
      <td><span class="pill ${cls}">${escape(a.status)}</span></td>
      <td>${escape(a.plan || '—')}</td>
      <td class="num">${bytes(a.usedBytes)}${a.quotaBytes ? ` / ${bytes(a.quotaBytes)}` : ''}</td>
      <td>${day(a.expiresAt)}</td>`);
    const td = document.createElement('td');
    td.appendChild(actionButton('Reset data', 'ghost', async () => {
      await api('POST', `/api/admin/accounts/${a.id}`, { clearTraffic: true });
      toast('Traffic cleared');
      await loadAccounts();
    }));
    td.appendChild(actionButton(a.banned ? 'Unban' : 'Ban', 'danger', async () => {
      await api('POST', `/api/admin/accounts/${a.id}`, { banned: !a.banned });
      await loadAccounts();
    }));
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

async function loadOrders() {
  const { orders } = await api('GET', '/api/admin/orders');
  const body = $('orderRows');
  body.innerHTML = '';
  if (!orders.length) body.appendChild(cell('<td colspan="6" class="empty">No orders.</td>'));
  for (const o of orders) {
    const cls = o.status === 'paid' ? 'ok' : o.status === 'cancelled' ? 'bad' : 'warn';
    const tr = cell(`<td class="mono">${escape(o.id)}</td>
      <td>${escape(o.email || o.account_id)}</td>
      <td>${escape(o.plan_id)}</td>
      <td class="num">${money(o.amount_cents, o.currency)}</td>
      <td><span class="pill ${cls}">${escape(o.status)}</span></td>`);
    const td = document.createElement('td');
    if (o.status === 'pending') {
      td.appendChild(actionButton('Mark paid', 'ghost', async () => {
        await api('POST', `/api/admin/orders/${o.id}/paid`, {});
        toast('Paid — plan activated');
        await refresh();
      }));
      td.appendChild(actionButton('Cancel', 'danger', async () => {
        await api('POST', `/api/admin/orders/${o.id}/cancel`, {});
        await loadOrders();
      }));
    }
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

async function loadPlans() {
  const { plans } = await api('GET', '/api/admin/plans');
  const body = $('planRows');
  body.innerHTML = '';
  if (!plans.length) body.appendChild(cell('<td colspan="7" class="empty">No plans.</td>'));
  for (const p of plans) {
    const tr = cell(`<td>${escape(p.name)}</td>
      <td>${escape(p.period)}</td>
      <td class="num">${money(p.priceCents, p.currency)}</td>
      <td class="num">${bytes(p.quotaBytes)}</td>
      <td class="num">${p.deviceLimit}</td>
      <td>${escape(p.nodeGroups.join(', ') || 'all')}</td>`);
    const td = document.createElement('td');
    td.appendChild(actionButton('Delete', 'danger', async () => {
      if (!confirm(`Delete plan ${p.name}?`)) return;
      await api('DELETE', `/api/admin/plans/${p.id}`);
      await loadPlans();
    }));
    tr.appendChild(td);
    body.appendChild(tr);
  }
}

// ----------------------------------------------------------------- actions

$('addSource').onclick = async () => {
  try {
    await api('POST', '/api/admin/sources', {
      name: $('srcName').value.trim() || 'upstream',
      url: $('srcUrl').value.trim(),
      group: $('srcGroup').value.trim() || 'default',
      rate: Number($('srcRate').value) || 1,
    });
    $('srcName').value = '';
    $('srcUrl').value = '';
    toast('Source added');
    await refresh();
  } catch (e) { toast(e.message, true); }
};

$('importPaste').onclick = async () => {
  const id = $('pasteSource').value;
  if (!id) return toast('Add a source to import into first', true);
  try {
    const out = await api('POST', `/api/admin/sources/${id}/import`, { text: $('pasteText').value });
    toast(`${out.total} nodes from ${out.format} (${out.skipped} lines skipped)`);
    $('pasteText').value = '';
    await refresh();
  } catch (e) { toast(e.message, true); }
};

$('syncAll').onclick = async () => {
  try {
    const { results } = await api('POST', '/api/admin/sync-all');
    const bad = results.filter((r) => !r.ok);
    toast(bad.length ? `${bad.length} source(s) failed: ${bad[0].error}` : `Synced ${results.length} source(s)`, bad.length > 0);
    await refresh();
  } catch (e) { toast(e.message, true); }
};

$('addPlan').onclick = async () => {
  try {
    await api('POST', '/api/admin/plans', {
      name: $('pName').value.trim() || 'Plan',
      priceCents: Math.round(Number($('pPrice').value) * 100),
      period: $('pPeriod').value,
      quotaBytes: Number($('pQuota').value) * GB,
      deviceLimit: Number($('pDevices').value),
      nodeGroups: $('pGroups').value.split(',').map((s) => s.trim()).filter(Boolean),
    });
    toast('Plan saved');
    await loadPlans();
  } catch (e) { toast(e.message, true); }
};

let searchTimer;
$('accountSearch').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(loadAccounts, 250);
};

async function refresh() {
  await Promise.all([loadSummary(), loadSources(), loadNodes(), loadAccounts(), loadOrders(), loadPlans()]);
}

(async function boot() {
  try {
    const me = await api('GET', '/api/me');
    if (me.account.role !== 'admin') throw new Error('not an admin');
    $('siteName').textContent = `${me.siteName} admin`;
    document.title = `${me.siteName} admin`;
    $('who').textContent = me.account.email;
    $('panel').classList.remove('hidden');
    await refresh();
  } catch {
    $('denied').classList.remove('hidden');
  }
}());
