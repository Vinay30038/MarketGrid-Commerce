'use strict';
(function () {
  const $ = (s) => document.querySelector(s);
  let token = null;
  let tab = 'vendors';
  let filter = '';
  try { token = sessionStorage.getItem('adminToken'); } catch { /* storage unavailable */ }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const badge = (s) => `<span class="badge ${esc(s)}">${esc(s)}</span>`;

  function say(text, kind) {
    const el = $('#msg');
    el.textContent = text;
    el.className = kind;
    if (kind === 'info') setTimeout(() => el.classList.add('hidden'), 3500);
  }

  async function api(method, path, body) {
    const res = await fetch('/api' + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && token) { logout(); throw new Error('Session expired, please sign in again'); }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) throw new Error((data && data.error) || 'Request failed (' + res.status + ')');
    return data;
  }

  function logout() {
    token = null;
    try { sessionStorage.removeItem('adminToken'); } catch { /* ignore */ }
    $('#app').classList.add('hidden');
    $('#login').classList.remove('hidden');
    $('#logout').classList.add('hidden');
    $('#who').textContent = '';
  }

  function showApp(email) {
    $('#login').classList.add('hidden');
    $('#app').classList.remove('hidden');
    $('#logout').classList.remove('hidden');
    $('#who').textContent = email || '';
    refresh();
  }

  async function loadStats() {
    const [v, pv, p, u, o] = await Promise.all([
      api('GET', '/vendors?limit=1'), api('GET', '/vendors?status=pending&limit=1'),
      api('GET', '/products?limit=1'), api('GET', '/auth/users?limit=1'), api('GET', '/orders?limit=1'),
    ]);
    const tile = (n, l) => `<div class="card stat"><b>${n}</b><span>${l}</span></div>`;
    $('#stats').innerHTML = tile(v.total, 'Vendors') + tile(pv.total, 'Pending approval') + tile(p.total, 'Products') + tile(o.total, 'Orders') + tile(u.total, 'Users');
  }

  const TRANSITIONS = { pending: ['confirmed', 'cancelled'], confirmed: ['shipped', 'cancelled'], shipped: ['delivered'], delivered: [], cancelled: [] };
  const FILTERS = { vendors: ['pending', 'approved', 'suspended'], orders: ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled'] };

  function table(headers, rows) {
    if (!rows.length) return '<p class="muted">Nothing to show.</p>';
    return `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
  }

  const views = {
    async vendors() {
      const d = await api('GET', '/vendors?limit=50' + (filter ? '&status=' + filter : ''));
      return table(['Store', 'Tenant', 'Contact', 'Status', 'Created', 'Actions'], d.data.map((v) => `<tr>
        <td><b>${esc(v.storeName)}</b><br><span class="muted">${esc(v.description)}</span></td>
        <td class="mono">${esc(v.tenantId)}</td><td>${esc(v.contactEmail)}</td><td>${badge(v.status)}</td><td>${esc(v.createdAt)}</td>
        <td class="actions">
          ${v.status !== 'approved' ? `<button class="ok" data-act="vstatus" data-id="${esc(v.tenantId)}" data-val="approved">Approve</button>` : ''}
          ${v.status !== 'suspended' ? `<button class="warn" data-act="vstatus" data-id="${esc(v.tenantId)}" data-val="suspended">Suspend</button>` : ''}
        </td></tr>`));
    },
    async products() {
      const d = await api('GET', '/products?limit=50');
      return table(['Name', 'Category', 'Price', 'Stock', 'Tenant', 'Actions'], d.data.map((p) => `<tr>
        <td><b>${esc(p.name)}</b><br><span class="muted">${esc(p.description)}</span></td><td>${esc(p.category)}</td>
        <td>${esc(p.price.toFixed(2))}</td><td>${esc(p.stock)}</td><td class="mono">${esc(p.tenantId)}</td>
        <td class="actions"><button class="bad" data-act="pdelete" data-id="${esc(p.id)}">Delete</button></td></tr>`));
    },
    async orders() {
      const d = await api('GET', '/orders?limit=50' + (filter ? '&status=' + filter : ''));
      return table(['Order', 'Items', 'Total', 'Status', 'Created', 'Actions'], d.data.map((o) => `<tr>
        <td class="mono">${esc(o.id.slice(0, 8))}…</td>
        <td>${o.items.map((i) => `${esc(i.name)} × ${esc(i.quantity)}`).join('<br>')}</td>
        <td>${esc(o.total.toFixed(2))}</td><td>${badge(o.status)}</td><td>${esc(o.createdAt)}</td>
        <td class="actions">${TRANSITIONS[o.status].map((s) => `<button class="${s === 'cancelled' ? 'bad' : 'ok'}" data-act="ostatus" data-id="${esc(o.id)}" data-val="${s}">${s}</button>`).join('')}
          ${['cancelled', 'delivered'].includes(o.status) ? `<button class="bad" data-act="odelete" data-id="${esc(o.id)}">Delete</button>` : ''}</td></tr>`));
    },
    async users() {
      const d = await api('GET', '/auth/users?limit=50');
      return table(['Name', 'Email', 'Role', 'Tenant', 'Created'], d.data.map((u) => `<tr>
        <td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${badge(u.role)}</td><td class="mono">${esc(u.tenantId || '-')}</td><td>${esc(u.createdAt)}</td></tr>`));
    },
  };

  async function refresh() {
    const sel = $('#filter');
    if (FILTERS[tab]) {
      sel.classList.remove('hidden');
      sel.innerHTML = '<option value="">All statuses</option>' + FILTERS[tab].map((s) => `<option value="${s}"${s === filter ? ' selected' : ''}>${s}</option>`).join('');
    } else { sel.classList.add('hidden'); }
    try {
      $('#content').innerHTML = '<p class="muted">Loading…</p>';
      const [html] = await Promise.all([views[tab](), loadStats()]);
      $('#content').innerHTML = html;
    } catch (e) { $('#content').innerHTML = ''; say(e.message, 'error'); }
  }

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#loginErr').textContent = '';
    try {
      const d = await api('POST', '/auth/login', { email: $('#email').value, password: $('#password').value });
      if (d.user.role !== 'admin') throw new Error('This account is not an admin');
      token = d.accessToken;
      try { sessionStorage.setItem('adminToken', token); } catch { /* ignore */ }
      $('#password').value = '';
      showApp(d.user.email);
    } catch (err) { $('#loginErr').textContent = err.message; }
  });

  $('#logout').addEventListener('click', logout);
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    tab = b.dataset.tab; filter = '';
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    refresh();
  });
  $('#filter').addEventListener('change', (e) => { filter = e.target.value; refresh(); });

  $('#content').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const { act, id, val } = b.dataset;
    if (['pdelete', 'odelete'].includes(act) && !confirm('Delete this record permanently?')) return;
    b.disabled = true;
    try {
      if (act === 'vstatus') await api('PATCH', `/vendors/${encodeURIComponent(id)}/status`, { status: val });
      if (act === 'pdelete') await api('DELETE', `/products/${encodeURIComponent(id)}`);
      if (act === 'ostatus') await api('PATCH', `/orders/${encodeURIComponent(id)}/status`, { status: val });
      if (act === 'odelete') await api('DELETE', `/orders/${encodeURIComponent(id)}`);
      say('Done', 'info');
      refresh();
    } catch (err) { say(err.message, 'error'); b.disabled = false; }
  });

  if (token) {
    api('GET', '/auth/me').then((d) => (d.user.role === 'admin' ? showApp(d.user.email) : logout())).catch(logout);
  }
})();
