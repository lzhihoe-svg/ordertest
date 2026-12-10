// Server-rendered HTML views.

const STATUS = {
  submitted: { label: 'Order Submitted', step: 1 },
  paid: { label: 'Order Paid', step: 2 },
  needs_revision: { label: 'Revision Requested', step: 1 },
  confirmed: { label: 'Payment & Order Confirmed', step: 3 },
  completed: { label: 'Order Complete', step: 4 },
  delivered: { label: 'Order Delivered', step: 5 },
  cancelled: { label: 'Cancelled', step: 0 },
};
const STATUS_ORDER = ['submitted', 'paid', 'confirmed', 'completed', 'delivered'];

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function rm(n) {
  return 'RM ' + Number(n || 0).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDate(iso) {
  if (!iso) return '-';
  const d = new Date(iso.replace(' ', 'T') + (iso.endsWith('Z') ? '' : 'Z'));
  return d.toLocaleString('en-MY', {
    timeZone: 'Asia/Kuala_Lumpur',
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

// Short date for tables: 21/12/2026
function fmtDay(iso) {
  if (!iso) return '-';
  const d = new Date(iso.replace(' ', 'T') + (iso.endsWith('Z') ? '' : 'Z'));
  return d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kuala_Lumpur', day: '2-digit', month: '2-digit', year: 'numeric' });
}

function statusBadge(status, partial) {
  // A paid order that still has an unpaid portion shows as "Partially Paid".
  if (status === 'paid' && partial) return '<span class="badge badge-partial">Partially Paid</span>';
  const s = STATUS[status] || { label: status };
  return `<span class="badge badge-${esc(status)}">${esc(s.label)}</span>`;
}

function timeline(order) {
  if (order.status === 'cancelled') {
    return `<div class="cancel-note">This order was cancelled on ${esc(fmtDate(order.cancelled_at))}.
      ${order.cancel_reason ? `Reason: ${esc(order.cancel_reason)}` : ''}</div>`;
  }
  const current = order.status === 'needs_revision' ? (order.paid_at ? 1 : 0) : STATUS_ORDER.indexOf(order.status);
  const dates = {
    submitted: order.created_at,
    paid: order.paid_at || order.confirmed_at,
    confirmed: order.confirmed_at,
    completed: order.completed_at,
    delivered: order.delivered_at,
  };
  return `<ol class="timeline">${STATUS_ORDER.map((s, i) => `
    <li class="${i < current ? 'done' : i === current ? 'current' : ''}">
      <span class="dot">${i < current ? '&#10003;' : i === current ? '&#9679;' : ''}</span>
      <span class="tl-label">${esc(s === 'paid' && order.partial && order.status === 'paid' ? 'Partially Paid' : STATUS[s].label)}</span>
      <span class="tl-date">${i <= current ? esc(fmtDate(dates[s])) : ''}</span>
    </li>`).join('')}
  </ol>`;
}

function flashBlock(flash) {
  if (!flash) return '';
  return `<div class="flash flash-${esc(flash.type)}">${esc(flash.msg)}</div>`;
}

function layout({ title, user, body, flash, active = '', whatsapp = '' }) {
  const nav = user
    ? user.role === 'admin'
      ? `
        <a href="/admin" class="${active === 'orders' ? 'active' : ''}">Orders</a>
        <a href="/admin/quotes" class="${active === 'quotes' ? 'active' : ''}">Quotes</a>
        <a href="/admin/products" class="${active === 'products' ? 'active' : ''}">Products</a>
        <a href="/admin/customers" class="${active === 'customers' ? 'active' : ''}">Customers &amp; Pricing</a>`
      : `
        <a href="/" class="${active === 'home' ? 'active' : ''}">Home</a>
        <a href="/orders" class="${active === 'orders' ? 'active' : ''}">My Orders</a>
        <a href="/orders/new" class="${active === 'new' ? 'active' : ''}">New Order</a>
        <a href="/quotes" class="${active === 'quotes' ? 'active' : ''}">Quotes</a>
        <a href="/invoices" class="${active === 'invoices' ? 'active' : ''}">My Invoices</a>
        <a href="/account" class="${active === 'account' ? 'active' : ''}">My Account</a>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} - Aramega Order Portal</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <a class="brand" href="${user && user.role === 'admin' ? '/admin' : '/'}">
      <span class="brand-logo"><img src="/logo.webp" alt="Aramega" onerror="this.closest('.brand-logo').textContent='A'"></span>
      Aramega <span class="brand-sub">Order Portal</span>
    </a>
    ${user ? `
    <input type="checkbox" id="nav-toggle" class="nav-toggle">
    <label for="nav-toggle" class="nav-burger" aria-label="Menu"><span></span><span></span><span></span></label>
    <nav class="nav">
      ${nav}
      <form method="post" action="/logout" class="logout-form">
        <span class="nav-user">${esc(user.name)}${user.role === 'admin' ? ' (Admin)' : ''}</span>
        <button type="submit" class="btn btn-ghost btn-sm">Log out</button>
      </form>
    </nav>` : ''}
  </div>
</header>
<main class="container${user && user.role === 'admin' ? ' container-wide' : ''}">
${flashBlock(flash)}
${body}
</main>
<footer class="footer">Aramega Textile Sdn Bhd &middot; Order Portal</footer>
${whatsapp && user && user.role === 'customer' ? `
<a class="wa-float" href="https://wa.me/${esc(whatsapp.replace(/[^\d]/g, ''))}" target="_blank" rel="noopener noreferrer" aria-label="Chat with us on WhatsApp">
  <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true" fill="currentColor"><path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2zm0 18.2a8.1 8.1 0 0 1-4.2-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2zm4.6-6.1c-.3-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4 0-.5.1-.7l.4-.5c.1-.2.2-.3.3-.5v-.5L9.7 8c-.2-.5-.4-.4-.6-.4h-.5c-.2 0-.5.1-.7.3-.2.3-.9.9-.9 2.1s.9 2.4 1 2.6a9.6 9.6 0 0 0 3.7 3.3c.5.2.9.4 1.3.5.5.2 1 .1 1.4.1.4-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.1-1.2 0-.1-.2-.2-.5-.3z"/></svg>
  <span>WhatsApp Us</span>
</a>` : ''}
<script>
  // Live countdowns (quotation expiry): <span class="countdown" data-exp="ms since epoch">.
  (function () {
    const els = document.querySelectorAll('.countdown[data-exp]');
    if (!els.length) return;
    function tick() {
      const now = Date.now();
      els.forEach((el) => {
        const left = Number(el.dataset.exp) - now;
        if (left <= 0) { el.textContent = 'Expired'; el.classList.add('cd-over'); return; }
        const d = Math.floor(left / 86400000), h = Math.floor(left / 3600000) % 24,
          m = Math.floor(left / 60000) % 60, s = Math.floor(left / 1000) % 60;
        el.textContent = (d ? d + 'd ' : '') + String(h).padStart(2, '0') + 'h ' + String(m).padStart(2, '0') + 'm';
        el.classList.toggle('cd-soon', left < 86400000);
      });
    }
    tick(); setInterval(tick, 15000);
  })();
  // Date picker that blacks out unavailable days: <div class="dp" data-min="YYYY-MM-DD"> with a hidden input,
  // a .dp-btn and a .dp-pop. Days before data-min and Sundays (closed) cannot be picked.
  (function () {
    const MON = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const iso = (y, m, d) => y + '-' + String(m + 1).padStart(2, '0') + '-' + String(d).padStart(2, '0');
    const show = (v) => v.slice(8) + '/' + v.slice(5, 7) + '/' + v.slice(0, 4);
    document.querySelectorAll('.dp').forEach((dp) => {
      const input = dp.querySelector('input[type=hidden]'), btn = dp.querySelector('.dp-btn'), pop = dp.querySelector('.dp-pop');
      let y, m;
      const min = () => dp.dataset.min;
      const ok = (v) => v >= min() && new Date(v + 'T00:00:00Z').getUTCDay() !== 0;
      function label() { btn.textContent = input.value ? show(input.value) : 'Select date'; btn.classList.toggle('dp-empty', !input.value); }
      function draw() {
        const first = new Date(Date.UTC(y, m, 1)).getUTCDay(), days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
        const canPrev = iso(y, m, 1) > min();
        let h = '<div class="dp-head"><button type="button" class="dp-nav" data-nav="-1"' + (canPrev ? '' : ' disabled') + ' aria-label="Previous month">&lsaquo;</button><strong>' +
          MON[m] + ' ' + y + '</strong><button type="button" class="dp-nav" data-nav="1" aria-label="Next month">&rsaquo;</button></div><div class="dp-grid">' +
          ['Su','Mo','Tu','We','Th','Fr','Sa'].map((d) => '<span class="dp-dow">' + d + '</span>').join('');
        for (let i = 0; i < first; i++) h += '<span></span>';
        for (let d = 1; d <= days; d++) {
          const v = iso(y, m, d);
          h += '<button type="button" class="dp-day' + (v === input.value ? ' dp-sel' : '') + '" data-v="' + v + '"' + (ok(v) ? '' : ' disabled') + '>' + d + '</button>';
        }
        pop.innerHTML = h + '</div><p class="dp-legend">Greyed-out dates are not available.</p>';
      }
      function open() {
        const base = input.value && ok(input.value) ? input.value : min();
        y = +base.slice(0, 4); m = +base.slice(5, 7) - 1; draw(); pop.hidden = false;
      }
      btn.addEventListener('click', () => { if (pop.hidden) open(); else pop.hidden = true; });
      pop.addEventListener('click', (e) => {
        const nav = e.target.closest('[data-nav]'), day = e.target.closest('[data-v]');
        if (nav) { m += +nav.dataset.nav; if (m < 0) { m = 11; y--; } if (m > 11) { m = 0; y++; } draw(); }
        else if (day && !day.disabled) { input.value = day.dataset.v; label(); pop.hidden = true; input.dispatchEvent(new Event('change', { bubbles: true })); }
      });
      document.addEventListener('click', (e) => { if (!dp.contains(e.target)) pop.hidden = true; });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') pop.hidden = true; });
      // Called when the earliest date moves (quantity or rush changed). Returns true if the chosen date was cleared.
      dp.setMin = (v) => {
        dp.dataset.min = v; let cleared = false;
        if (input.value && !ok(input.value)) { input.value = ''; cleared = true; }
        label(); if (!pop.hidden) open(); return cleared;
      };
      label();
    });
  })();
</script>
</body>
</html>`;
}

// ---------- auth ----------

function loginPage({ error }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Login - Aramega Order Portal</title>
<link rel="stylesheet" href="/style.css">
</head>
<body class="login-body">
<div class="login-card">
  <div class="login-logo"><img src="/logo.webp" alt="Aramega Textile Sdn Bhd" class="login-logo-img" onerror="this.outerHTML='<span class=&quot;brand-mark big&quot;>A</span>'"></div>
  <h1>Aramega Order Portal</h1>
  <p class="muted">Sign in with the username and password provided to you.</p>
  ${error ? `<div class="flash flash-error">${esc(error)}</div>` : ''}
  <form method="post" action="/login" class="stack">
    <label>Username
      <input name="username" required autocomplete="username" autofocus>
    </label>
    <label>Password
      <input type="password" name="password" required autocomplete="current-password">
    </label>
    <button class="btn btn-primary btn-block" type="submit">Sign in</button>
  </form>
</div>
</body>
</html>`;
}

// ---------- shared order table ----------

function ordersTable(orders, { adminView = false, payments = false, balance = false } = {}) {
  if (!orders.length) {
    return `<div class="empty">No orders yet.${adminView ? '' : ' <a href="/orders/new">Place your first order</a>.'}</div>`;
  }
  const base = adminView ? '/admin/orders/' : '/orders/';
  return `<div class="table-wrap"><table class="table table-compact">
<thead><tr>
  <th>Order #</th><th>Job Name</th>${adminView ? '<th>Customer</th>' : ''}
  <th class="num">Qty</th><th>Date Submitted</th><th>Status</th><th>Last Update</th>${payments ? '<th>Payment</th>' : `<th class="num">${balance ? 'Balance Unpaid' : 'Total'}</th>`}<th></th>
</tr></thead>
<tbody>
${orders.map((o) => `<tr>
  <td data-label="Order #"><a href="${base}${o.id}"><strong>${esc(o.order_no)}</strong></a><div class="muted small">${esc(o.invoice_no)}</div></td>
  <td data-label="Job Name" class="col-job">${esc(o.job_name || '-')}</td>
  ${adminView ? `<td data-label="Customer">${esc(o.customer_name)}</td>` : ''}
  <td data-label="Qty" class="num">${o.total_qty != null ? Number(o.total_qty).toLocaleString('en-MY') : '-'}</td>
  <td data-label="Date Submitted">${esc(fmtDay(o.created_at))}</td>
  <td data-label="Status" class="col-status"><span class="st-line">${statusBadge(o.status, o.partial)}${o.action_note ? `<span class="action-note">&#9888; ${esc(o.action_note)}</span>` : ''}</span></td>
  <td data-label="Last Update">${esc(fmtDay(o.updated_at || o.created_at))}</td>
  ${payments ? `<td data-label="Payment" class="pay-cell">${o.pay
    ? `<div><span>Balance</span><strong class="${o.pay.balance > 0 ? 'pay-due' : 'pay-ok'}">${rm(o.pay.balance)}</strong></div>
       <div><span>Billed</span><span>${rm(o.total)}</span></div>
       <div><span>Paid</span><span>${rm(o.pay.paid)}</span></div>`
    : '<span class="muted">-</span>'}</td>`
    : `<td data-label="${balance ? 'Balance Unpaid' : 'Total'}" class="num">${balance ? (o.pay ? rm(o.pay.balance) : '-') : rm(o.total)}</td>`}
  <td data-label=""><a class="btn btn-sm btn-outline" href="${base}${o.id}">View</a></td>
</tr>`).join('')}
</tbody></table></div>`;
}

module.exports = { esc, rm, fmtDate, fmtDay, layout, loginPage, statusBadge, timeline, ordersTable, STATUS, STATUS_ORDER };
