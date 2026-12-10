const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');

const {
  db, nextInvoiceNo, nextQuoteNo, randomOrderNo, priceFor, tiersFor, setting, setSetting,
  paidFor, pendingFor, depositFor, creditBalance, logEvent, touchOrder, leadTiers, leadDaysFor,
} = require('./src/db');
const V = require('./src/views');

const app = express();
const PORT = process.env.PORT || 3000;

const UPLOAD_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Persist a session secret across restarts.
const secretFile = path.join(__dirname, 'data', 'session-secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'));
const SECRET = fs.readFileSync(secretFile, 'utf8');

app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(
  session({
    secret: SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', maxAge: 1000 * 60 * 60 * 12 },
  })
);

// ---------- helpers ----------

function currentUser(req) {
  if (!req.session.userId) return null;
  return db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(req.session.userId) || null;
}

function flash(req, type, msg) {
  req.session.flash = { type, msg };
}
function popFlash(req) {
  const f = req.session.flash;
  delete req.session.flash;
  return f;
}

function requireCustomer(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  if (user.role !== 'customer') return res.redirect('/admin');
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  if (user.role !== 'admin') return res.redirect('/');
  req.user = user;
  next();
}

function getOrder(id) {
  const o = db
    .prepare(
      `SELECT o.*, u.name AS customer_name, u.company AS customer_company,
              u.phone AS customer_phone, u.username AS customer_username
       FROM orders o JOIN users u ON u.id = o.customer_id WHERE o.id = ?`
    )
    .get(id);
  if (o) o.partial = isPartial(o);
  return o;
}
// "Order Paid" with money still not covered by any payment reads as "Partially Paid".
function isPartial(o) {
  return o.status === 'paid' && payState(o).outstanding > 0.005;
}
// Adds the display-only payment figures the order tables need.
function decorate(orders) {
  for (const o of orders) {
    if (o.status === 'cancelled') continue;
    o.pay = payState(o);
    o.partial = o.status === 'paid' && o.pay.outstanding > 0.005;
  }
  return orders;
}
function getItems(orderId) {
  return db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
}
function getFiles(orderId, kind) {
  return db.prepare('SELECT * FROM files WHERE order_id = ? AND kind = ? ORDER BY id DESC').all(orderId, kind);
}
function getComments(orderId) {
  return db.prepare('SELECT * FROM comments WHERE order_id = ? ORDER BY id').all(orderId);
}
function getPayments(orderId) {
  return db
    .prepare(`SELECT p.*, f.original_name AS file_name, f.id AS file_id2
              FROM payments p LEFT JOIN files f ON f.id = p.file_id
              WHERE p.order_id = ? ORDER BY p.id`)
    .all(orderId);
}
function getLog(orderId) {
  return db.prepare('SELECT * FROM status_log WHERE order_id = ? ORDER BY id').all(orderId);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// Validate a promo code; returns {promo} or {error}.
function checkPromo(code, customerId) {
  if (!code) return { promo: null };
  const p = db.prepare('SELECT * FROM promo_codes WHERE code = ?').get(code);
  if (!p || !p.active) return { error: 'That promo code is not valid.' };
  if (p.customer_id && p.customer_id !== customerId) return { error: 'That promo code is not valid.' };
  if (p.expires && p.expires < klDatePlus(0)) return { error: 'That promo code has expired.' };
  if (p.max_uses > 0 && p.used_count >= p.max_uses) return { error: 'That promo code has been fully used.' };
  return { promo: p };
}

// Rule: a payment (50% deposit or full) must be submitted within 3 hours of submission
// or the order is cancelled automatically. An order moves to "Order Paid" as soon as
// the customer submits a payment, so only orders still at "Order Submitted" are swept.
function sweepUnpaidOrders() {
  const SYSTEM = { name: 'System', role: 'admin' };
  const candidates = db
    .prepare(`SELECT * FROM orders WHERE status = 'submitted'
              AND datetime(created_at) <= datetime('now', '-3 hours')`)
    .all();
  for (const o of candidates) {
    if (pendingFor(o) > 0) continue;
    if (paidFor(o) + 0.005 >= depositFor(o)) continue;
    db.prepare(`UPDATE orders SET status = 'cancelled', cancelled_at = datetime('now'),
                cancel_reason = 'No payment was received within 3 hours of submission (automatic cancellation)'
                WHERE id = ?`).run(o.id);
    logEvent(o.id, SYSTEM, 'cancelled', 'Automatic: no payment received within 3 hours');
  }
}
setInterval(sweepUnpaidOrders, 10 * 60 * 1000);
sweepUnpaidOrders();

// Today in Kuala Lumpur as YYYY-MM-DD, plus N days.
function klDatePlus(days) {
  const d = new Date(Date.now() + days * 86400000);
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kuala_Lumpur' });
}
function fmtDay(iso) {
  if (!iso) return '-';
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-MY', {
    day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

// N working days after today in Kuala Lumpur. Sundays are skipped — we are closed.
function addWorkingDays(n) {
  const [y, m, d] = klDatePlus(0).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  let left = Math.max(0, n);
  while (left > 0) {
    dt.setUTCDate(dt.getUTCDate() + 1);
    if (dt.getUTCDay() !== 0) left--;
  }
  while (dt.getUTCDay() === 0) dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}
function isSunday(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0;
}
// Add-ons (pocket, zip) ride on a garment, so they are not counted as pieces.
const isAddOn = (name) => /^Add On/i.test(String(name));
const QTY_SQL = `(SELECT COALESCE(SUM(i.qty),0) FROM order_items i
  WHERE i.order_id = o.id AND i.product_name NOT LIKE 'Add On%') AS total_qty`;
// Earliest needed-by dates for every order-size band, for the live date picker.
function leadPlan() {
  const mk = (days) => ({ days, date: addWorkingDays(days), label: fmtDay(addWorkingDays(days)) });
  const expressPct = parseFloat(setting('express_percent', '20')) || 0;
  const expressDays = parseInt(setting('express_lead_days', '2'), 10);
  return {
    tiers: leadTiers().map((t) => ({ max: t.max, ...mk(t.days) })),
    over: mk(leadDaysFor(Infinity)),
    rush: expressPct > 0 ? mk(expressDays) : null,
  };
}
// Earliest date for `pieces`, rush or not. Rush never makes the date later.
function earliestDate(pieces, isExpress) {
  const normal = leadDaysFor(pieces);
  const expressDays = parseInt(setting('express_lead_days', '2'), 10);
  const days = isExpress ? Math.min(expressDays, normal) : normal;
  return { days, date: addWorkingDays(days) };
}

// Where an order stands on money. Customers pay a 50% deposit or 100%; the rest
// (if any) is paid before delivery.
function payState(order) {
  const paid = paidFor(order);
  const pending = pendingFor(order);
  const deposit = depositFor(order);
  const balance = round2(Math.max(order.total - paid, 0));
  return {
    paid, pending, deposit, balance,
    outstanding: round2(Math.max(order.total - paid - pending, 0)), // not covered by any payment yet
    halfDue: round2(Math.max(deposit - paid - pending, 0)),
    depositMet: paid + 0.005 >= deposit,
  };
}
// "Order Submitted" <-> "Order Paid" follows whether the customer has a payment in
// (awaiting verification) or a verified deposit on the order.
function syncPaidStatus(orderId) {
  const o = getOrder(orderId);
  if (!o || !['submitted', 'paid'].includes(o.status)) return;
  const st = payState(o);
  const has = st.pending > 0 || st.depositMet;
  if (has && o.status === 'submitted') {
    db.prepare("UPDATE orders SET status = 'paid', paid_at = datetime('now') WHERE id = ?").run(o.id);
  } else if (!has && o.status === 'paid') {
    db.prepare("UPDATE orders SET status = 'submitted', paid_at = NULL WHERE id = ?").run(o.id);
  }
}
const PAYABLE = ['submitted', 'paid', 'needs_revision', 'confirmed', 'completed'];
const PRE_CONFIRM = ['submitted', 'paid'];
const BANK_INFO = `<div class="bank-box"><span class="muted small">Pay to</span>
  <div>Bank Name: <strong>CIMB</strong></div>
  <div>Beneficiary Name: <strong>Aramega Textile Sdn Bhd</strong></div>
  <div>Account Number: <strong>8605494198</strong></div></div>`;

function sanitizeName(name) {
  return String(name).replace(/[^\w.\- ()]/g, '_').slice(-120);
}

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) =>
    cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${sanitizeName(file.originalname)}`),
});

const uploadArtwork = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB
  fileFilter: (req, file, cb) => {
    if (/\.zip$/i.test(file.originalname)) return cb(null, true);
    cb(new Error('Artwork must be a .zip file (max 500MB).'));
  },
}).single('artwork');
// New order form: artwork zip plus an optional job-details file (spreadsheet, PDF, text, image ...).
const JOB_FILE_BLOCKED = /\.(exe|bat|cmd|com|msi|scr|sh|ps1|vbs|js|jar|html?|svg|php)$/i;
const uploadOrderFiles = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'artwork') {
      return /\.zip$/i.test(file.originalname) ? cb(null, true) : cb(new Error('Artwork must be a .zip file (max 500MB).'));
    }
    if (JOB_FILE_BLOCKED.test(file.originalname)) return cb(new Error('That file type is not allowed for job details. Use Excel, PDF, Word, text or an image.'));
    cb(null, true);
  },
}).fields([{ name: 'artwork', maxCount: 1 }, { name: 'job_file', maxCount: 1 }]);

const docFilter = (req, file, cb) => {
  if (/\.(pdf|jpe?g|png|webp)$/i.test(file.originalname)) return cb(null, true);
  cb(new Error('File must be a PDF or image (pdf, jpg, png, webp).'));
};
const uploadReceipt = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 }, fileFilter: docFilter }).single('receipt');
const uploadDelivery = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 }, fileFilter: docFilter }).single('proof');
const uploadBanner = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 }, // 8 MB
  fileFilter: (req, file, cb) => {
    if (/\.(jpe?g|png|webp|gif)$/i.test(file.originalname)) return cb(null, true);
    cb(new Error('Banner image must be jpg, png, webp or gif (max 8MB).'));
  },
}).fields([
  { name: 'image_desktop', maxCount: 1 },
  { name: 'image_tablet', maxCount: 1 },
  { name: 'image_mobile', maxCount: 1 },
]);

const uploadTemplate = multer({
  storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB
  fileFilter: (req, file, cb) => {
    if (/\.(zip|pdf|ai|psd|jpe?g|png)$/i.test(file.originalname)) return cb(null, true);
    cb(new Error('Template must be zip, pdf, ai, psd or image (max 50MB).'));
  },
}).single('template');

function runUpload(middleware) {
  return (req, res, next) =>
    middleware(req, res, (err) => {
      if (err) {
        const msg =
          err.code === 'LIMIT_FILE_SIZE'
            ? 'File is too large. Artwork zip max 500MB, documents max 20MB.'
            : err.message || 'Upload failed.';
        flash(req, 'error', msg);
        return res.redirect(req.get('referer') || '/');
      }
      next();
    });
}

function render(req, res, opts) {
  res.send(V.layout({ flash: popFlash(req), whatsapp: setting('whatsapp', ''), ...opts }));
}

const fileCard = (f) => `
  <li class="file-row">
    <a href="/files/${f.id}" class="file-link">&#128206; ${V.esc(f.original_name)}</a>
    <span class="muted">${f.size >= 1024 * 1024 ? (f.size / 1024 / 1024).toFixed(2) + ' MB' : Math.max(1, Math.round(f.size / 1024)) + ' KB'} &middot; ${V.esc(V.fmtDate(f.uploaded_at))}</span>
  </li>`;

const payChip = (s) =>
  s === 'verified' ? '<span class="badge badge-completed">Verified</span>'
  : s === 'rejected' ? '<span class="badge badge-cancelled">Rejected</span>'
  : '<span class="badge badge-submitted">Pending Review</span>';

function paymentSummary(order) {
  const st = payState(order);
  return `<div class="pay-summary">
    <div><span class="muted small">Order Total</span><strong>${V.rm(order.total)}</strong></div>
    ${order.credit_applied > 0 ? `<div><span class="muted small">Store Credit Applied</span><strong>${V.rm(order.credit_applied)}</strong></div>` : ''}
    <div><span class="muted small">Paid (verified)</span><strong>${V.rm(st.paid)}</strong></div>
    ${st.pending > 0 ? `<div><span class="muted small">Awaiting Verification</span><strong>${V.rm(st.pending)}</strong></div>` : ''}
    <div class="${st.balance > 0 ? 'pay-due' : 'pay-ok'}"><span class="muted small">Balance Due</span><strong>${V.rm(st.balance)}</strong></div>
  </div>
  ${[...PRE_CONFIRM, 'needs_revision'].includes(order.status) && !st.depositMet
    ? `<p class="muted small"><strong>A 50% deposit (${V.rm(st.deposit)}) or full payment must be verified before the order is confirmed.</strong> Any balance is paid before delivery.</p>`
    : ['confirmed', 'completed'].includes(order.status) && st.balance > 0
      ? '<p class="muted small"><strong>The balance must be paid in full before delivery.</strong></p>' : ''}`;
}

function paymentsList(order, { isAdmin }) {
  const payments = getPayments(order.id);
  if (!payments.length) return '<p class="muted">No payments recorded yet.</p>';
  return '<h3 class="tx-title">Latest Job Transactions</h3>' + `<ul class="pay-list">${payments
    .map(
      (p) => `<li class="pay-row">
      <div class="pay-row-main">
        <strong>${V.rm(p.amount)}</strong> ${payChip(p.status)}
        <span class="muted small">${V.esc(V.fmtDate(p.created_at))}${p.source === 'admin' ? ' &middot; recorded by admin' : ''}</span>
      </div>
      <div class="muted small">
        ${p.bank_ref ? `Ref: <strong>${V.esc(p.bank_ref)}</strong> ` : ''}
        ${p.file_id ? `&middot; <a href="/files/${p.file_id}">receipt file</a>` : ''}
        ${p.note ? `&middot; ${V.esc(p.note)}` : ''}
        ${p.status !== 'rejected' ? `&middot; <a href="${isAdmin ? '/admin' : ''}/orders/${order.id}/receipt?p=${p.id}&download=1" target="_blank">Download receipt</a>` : ''}
      </div>
      ${isAdmin && p.status === 'pending' ? `
      <div class="pay-actions">
        <form method="post" action="/admin/orders/${order.id}/payments/${p.id}/verify" class="inline-form">
          <button class="btn btn-primary btn-sm" type="submit">Verify Payment</button>
        </form>
        <form method="post" action="/admin/orders/${order.id}/payments/${p.id}/reject" class="inline-form">
          <input name="note" placeholder="Reason (shown to customer)" required>
          <button class="btn btn-danger btn-sm" type="submit">Reject</button>
        </form>
      </div>` : ''}
    </li>`
    )
    .join('')}</ul>`;
}

function historySection(order) {
  const log = getLog(order.id);
  if (!log.length) return '';
  const EVENTS = {
    submitted: 'Order submitted', resubmitted: 'Order resubmitted after revision',
    revision_requested: 'Revision requested', confirmed: 'Payment & order confirmed',
    completed: 'Order marked complete', delivered: 'Order delivered',
    cancelled: 'Order cancelled', payment_submitted: 'Payment submitted',
    quote_deleted: 'Quotation deleted',
    payment_recorded: 'Payment recorded', payment_verified: 'Payment verified',
    payment_rejected: 'Payment rejected', refund_resolved: 'Payment resolution',
    delivery_proof: 'Delivery proof uploaded', status_changed: 'Status updated by admin',
  };
  return `
  <div class="card">
    <h2>Order History</h2>
    <ul class="history-list">${log
      .map(
        (l) => `<li><span class="muted small">${V.esc(V.fmtDate(l.created_at))}</span>
        <strong>${V.esc(EVENTS[l.event] || l.event)}</strong>
        <span class="muted small">by ${V.esc(l.actor_name)}${l.actor_role === 'admin' ? ' (Aramega)' : ''}</span>
        ${l.note ? `<div class="muted small">${V.esc(l.note)}</div>` : ''}</li>`
      )
      .join('')}</ul>
  </div>`;
}

function deliveryCard(order, deliveryFiles) {
  return `
  <div class="card">
    <h2>Delivery</h2>
    <table class="kv-table">
      <tr><td>Method</td><td><strong>${order.delivery_method === 'courier' ? 'Courier Delivery' : 'Self Pickup'}</strong></td></tr>
      ${order.delivery_method === 'courier' ? `<tr><td>Address</td><td>${V.esc(order.delivery_address)}</td></tr>` : ''}
      <tr><td>Needed by</td><td>${V.esc(fmtDay(order.needed_by))}</td></tr>
      <tr><td>Estimated ready</td><td>${order.eta_date ? V.esc(fmtDay(order.eta_date)) : '<span class="muted">Set when the order is confirmed</span>'}</td></tr>
      ${order.tracking_no ? `<tr><td>Tracking No</td><td><strong>${V.esc(order.tracking_no)}</strong></td></tr>` : ''}
    </table>
    ${deliveryFiles && deliveryFiles.length ? `
    <h3 class="sub-h">Delivery Proof / DO</h3>
    <ul class="file-list">${deliveryFiles.map((f) => fileCard(f)).join('')}</ul>` : ''}
  </div>`;
}

// ---------- auth & account ----------

app.get('/login', (req, res) => {
  const user = currentUser(req);
  if (user) return res.redirect(user.role === 'admin' ? '/admin' : '/');
  res.send(V.loginPage({ error: null }));
});

app.post('/login', (req, res) => {
  const { username, password } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(String(username || '').trim());
  if (!user || !bcrypt.compareSync(String(password || ''), user.password_hash)) {
    return res.status(401).send(V.loginPage({ error: 'Invalid username or password.' }));
  }
  req.session.userId = user.id;
  res.redirect(user.role === 'admin' ? '/admin' : '/');
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});


// ---------- customer finance: ledger, official receipt, monthly statement ----------

function verifiedPaid(orderId) {
  return db.prepare("SELECT COALESCE(SUM(amount),0) AS s FROM payments WHERE order_id = ? AND status = 'verified'").get(orderId).s;
}
// A receipt can be issued as soon as a payment has been submitted (pending ones are marked as such).
function receiptable(orderId) {
  return db.prepare("SELECT COUNT(*) AS n FROM payments WHERE order_id = ? AND status IN ('verified','pending')").get(orderId).n > 0;
}
// Stored timestamps are UTC; statements are bucketed by Malaysia time (UTC+8).
function klMonth(ts) {
  const d = new Date(String(ts).replace(' ', 'T') + 'Z');
  return new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 7);
}
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = (ym) => `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;

// Every billing and payment movement for one customer, oldest first, with a running balance.
// Debit = billed to the customer; credit = received from / credited to the customer.
function customerLedger(userId) {
  const rows = [];
  const orders = db.prepare('SELECT * FROM orders WHERE customer_id = ? ORDER BY id').all(userId);
  for (const o of orders) {
    const job = o.job_name ? ` - ${o.job_name}` : '';
    rows.push({ ts: o.created_at, desc: `Invoice ${o.invoice_no}${job}`, ref: o.order_no, debit: o.total, credit: 0 });
    if (o.credit_applied > 0) rows.push({ ts: o.created_at, desc: `Store credit applied to ${o.invoice_no}`, ref: o.order_no, debit: 0, credit: o.credit_applied });
    const pays = db.prepare("SELECT * FROM payments WHERE order_id = ? AND status = 'verified' ORDER BY id").all(o.id);
    let received = o.credit_applied || 0;
    for (const p of pays) {
      received += p.amount;
      rows.push({ ts: p.resolved_at || p.created_at, desc: `Payment received for ${o.invoice_no}`, ref: p.bank_ref || '', debit: 0, credit: p.amount });
    }
    if (o.status === 'cancelled') {
      rows.push({ ts: o.cancelled_at || o.updated_at || o.created_at, desc: `Invoice ${o.invoice_no} cancelled`, ref: o.order_no, debit: 0, credit: o.total });
      if (o.refund_status && received > 0) {
        rows.push({
          ts: o.refund_resolved_at || o.cancelled_at || o.created_at,
          desc: o.refund_status === 'refunded' ? `Refund paid for ${o.invoice_no}` : `Payment for ${o.invoice_no} converted to store credit`,
          ref: o.refund_ref || '', debit: round2(received), credit: 0,
        });
      }
    }
  }
  rows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  let bal = 0;
  for (const r of rows) { bal = round2(bal + r.debit - r.credit); r.balance = bal; }
  return rows;
}
function statementFor(userId, ym) {
  const all = customerLedger(userId);
  const before = all.filter((r) => klMonth(r.ts) < ym);
  const rows = all.filter((r) => klMonth(r.ts) === ym);
  const opening = before.length ? before[before.length - 1].balance : 0;
  const billed = round2(rows.reduce((n, r) => n + r.debit, 0));
  const received = round2(rows.reduce((n, r) => n + r.credit, 0));
  return { rows, opening, billed, received, closing: round2(opening + billed - received) };
}
const balText = (n) => (n < -0.005 ? `${V.rm(-n)} CR` : V.rm(n));
function statementTable(st) {
  return `<div class="table-wrap"><table class="table table-compact stmt-table">
    <thead><tr><th>Date</th><th>Description</th><th>Reference</th><th class="num">Debit (Billed)</th><th class="num">Credit (Paid)</th><th class="num">Balance</th></tr></thead>
    <tbody>
      <tr class="stmt-open"><td></td><td><strong>Opening balance</strong></td><td></td><td></td><td></td><td class="num"><strong>${balText(st.opening)}</strong></td></tr>
      ${st.rows.map((r) => `<tr><td data-label="Date">${V.esc(V.fmtDay(r.ts))}</td><td data-label="Description">${V.esc(r.desc)}</td>
        <td data-label="Reference">${V.esc(r.ref || '-')}</td>
        <td data-label="Debit" class="num">${r.debit ? V.rm(r.debit) : ''}</td><td data-label="Credit" class="num">${r.credit ? V.rm(r.credit) : ''}</td>
        <td data-label="Balance" class="num">${balText(r.balance)}</td></tr>`).join('')}
      ${st.rows.length ? '' : '<tr><td></td><td class="muted">No transactions this month.</td><td></td><td></td><td></td><td></td></tr>'}
    </tbody>
    <tfoot><tr><td colspan="3" class="num total-label"><strong>Closing balance</strong></td>
      <td class="num">${V.rm(st.billed)}</td><td class="num">${V.rm(st.received)}</td><td class="num"><strong>${balText(st.closing)}</strong></td></tr></tfoot>
  </table></div>`;
}
// Shared printable sheet (same look as the invoice) with a Download PDF button.
function docPage({ title, pdfName, backHref, backLabel, sheet }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${V.esc(title)}</title>
<link rel="stylesheet" href="/style.css">
<script src="https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js"></script>
</head>
<body class="invoice-body">
<div class="invoice-actions no-print">
  <a class="btn btn-ghost" href="${backHref}">&larr; ${V.esc(backLabel)}</a>
  <button class="btn btn-primary" onclick="downloadPDF()">Download PDF</button>
  <button class="btn btn-outline" onclick="window.print()">Print</button>
</div>
<div class="invoice-sheet">${sheet}</div>
<script>
  function downloadPDF() {
    if (typeof html2pdf === 'undefined') { window.print(); return; }
    html2pdf().set({
      margin: [8, 8, 10, 8],
      filename: ${JSON.stringify(pdfName)} + '.pdf',
      image: { type: 'jpeg', quality: 0.96 },
      html2canvas: { scale: 2, useCORS: true },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
    }).from(document.querySelector('.invoice-sheet')).save();
  }
  if (new URLSearchParams(location.search).get('download') === '1') {
    window.addEventListener('load', () => setTimeout(downloadPDF, 300));
  }
</script>
</body>
</html>`;
}

// Official receipt: every verified payment received against one order.
app.get(['/orders/:id/receipt', '/admin/orders/:id/receipt'], (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  if (user.role !== 'admin' && order.customer_id !== user.id) return res.status(404).send('Order not found');
  const back = user.role === 'admin' ? `/admin/orders/${order.id}` : `/orders/${order.id}`;
  // Every payment gets its own receipt number (RCP-xxxxx-1, -2 ...); the order receipt lists them all.
  const all = db.prepare("SELECT * FROM payments WHERE order_id = ? AND status IN ('verified','pending') ORDER BY id").all(order.id)
    .map((p, i) => ({ ...p, seq: i + 1 }));
  if (!all.length) {
    flash(req, 'error', 'A receipt is available once a payment has been submitted.');
    return res.redirect(back);
  }
  const one = req.query.p ? all.find((p) => String(p.id) === String(req.query.p)) : null;
  if (req.query.p && !one) return res.status(404).send('Receipt not found');
  const pays = one ? [one] : all;
  const received = round2(pays.filter((p) => p.status === 'verified').reduce((n, p) => n + p.amount, 0));
  const pendingAmt = round2(pays.filter((p) => p.status === 'pending').reduce((n, p) => n + p.amount, 0));
  const paidAll = round2(all.filter((p) => p.status === 'verified').reduce((n, p) => n + p.amount, 0));
  const balance = round2(Math.max(order.total - paidAll - (order.credit_applied || 0), 0));
  const rcpStatus = (one ? one.status === 'pending' : paidAll <= 0)
    ? '<strong class="unpaid">PENDING VERIFICATION</strong>'
    : balance <= 0 ? '<strong class="paid">PAID IN FULL</strong>' : '<strong class="unpaid">PARTIALLY PAID</strong>';
  const customerLabel = order.customer_company || order.customer_name;
  const receiptNo = order.invoice_no.replace(/^INV/i, 'RCP') + (one ? `-${one.seq}` : '');
  const pdfName = `${receiptNo} - ${order.job_name || customerLabel} - ${V.rm(round2(received + pendingAmt)).replace(/\s/g, '')}`;
  const sheet = `
  <header class="inv-head">
    <div>
      <div class="inv-brand"><img class="doc-logo" src="/logo.webp" alt="Aramega"> Aramega Textile Sdn Bhd</div>
      <div class="muted small">Official Receipt</div>
    </div>
    <div class="inv-title">
      <h1>RECEIPT</h1>
      <table class="inv-meta">
        <tr><td>Receipt No</td><td><strong>${V.esc(receiptNo)}</strong></td></tr>
        <tr><td>Invoice No</td><td>${V.esc(order.invoice_no)}</td></tr>
        <tr><td>Order No</td><td>${V.esc(order.order_no)}</td></tr>
        ${order.job_name ? `<tr><td>Job</td><td>${V.esc(order.job_name)}</td></tr>` : ''}
        <tr><td>Status</td><td>${rcpStatus}</td></tr>
      </table>
    </div>
  </header>
  <section class="inv-billto">
    <h3>Received From</h3>
    <p><strong>${V.esc(customerLabel)}</strong><br>${V.esc(order.customer_name)}${order.customer_phone ? '<br>' + V.esc(order.customer_phone) : ''}</p>
  </section>
  <table class="table inv-items">
    <thead><tr><th>Receipt No</th><th>Date</th><th>Bank Reference</th><th>Status</th><th class="num">Amount</th></tr></thead>
    <tbody>${pays.map((p) => `<tr><td>${V.esc(order.invoice_no.replace(/^INV/i, 'RCP'))}-${p.seq}</td><td>${V.esc(V.fmtDay(p.resolved_at || p.created_at))}</td>
      <td>${V.esc(p.bank_ref || '-')}</td><td>${p.status === 'verified' ? 'Received' : 'Pending verification'}</td><td class="num">${V.rm(p.amount)}</td></tr>`).join('')}</tbody>
    <tfoot>
      <tr><td colspan="4" class="num total-label"><strong>${one ? 'AMOUNT RECEIVED' : 'TOTAL RECEIVED'}</strong></td><td class="num inv-total"><strong>${V.rm(received)}</strong></td></tr>
      ${pendingAmt > 0 ? `<tr><td colspan="4" class="num total-label">Pending Verification</td><td class="num">${V.rm(pendingAmt)}</td></tr>` : ''}
      <tr><td colspan="4" class="num total-label">Invoice Total</td><td class="num">${V.rm(order.total)}</td></tr>
      ${order.credit_applied > 0 ? `<tr><td colspan="4" class="num total-label">Store Credit Applied</td><td class="num">${V.rm(order.credit_applied)}</td></tr>` : ''}
      ${one && paidAll !== received ? `<tr><td colspan="4" class="num total-label">Total Paid To Date</td><td class="num">${V.rm(paidAll)}</td></tr>` : ''}
      <tr><td colspan="4" class="num total-label"><strong>BALANCE DUE</strong></td><td class="num"><strong>${V.rm(balance)}</strong></td></tr>
    </tfoot>
  </table>
  <p class="muted small">${pendingAmt > 0
    ? 'Payments marked "Pending verification" have been submitted and are being checked by our team; they are not yet counted as received.'
    : 'This receipt confirms the payments listed above have been received and verified by Aramega Textile Sdn Bhd.'}</p>`;
  res.send(docPage({ title: pdfName, pdfName, backHref: back, backLabel: 'Back to Order', sheet }));
});

// Monthly statement of account as a printable / downloadable sheet.
function statementDoc(req, res, cust, backHref, backLabel) {
  const ym = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : klMonth(new Date().toISOString().slice(0, 19));
  const st = statementFor(cust.id, ym);
  const label = cust.company || cust.name;
  const pdfName = `Statement ${ym} - ${label}`;
  const sheet = `
  <header class="inv-head">
    <div>
      <div class="inv-brand"><img class="doc-logo" src="/logo.webp" alt="Aramega"> Aramega Textile Sdn Bhd</div>
      <div class="muted small">Statement of Account</div>
    </div>
    <div class="inv-title">
      <h1>STATEMENT</h1>
      <table class="inv-meta">
        <tr><td>Period</td><td><strong>${V.esc(monthLabel(ym))}</strong></td></tr>
        <tr><td>Opening balance</td><td>${balText(st.opening)}</td></tr>
        <tr><td>Billed</td><td>${V.rm(st.billed)}</td></tr>
        <tr><td>Payments / credits</td><td>${V.rm(st.received)}</td></tr>
        <tr><td>Closing balance</td><td><strong>${balText(st.closing)}</strong></td></tr>
      </table>
    </div>
  </header>
  <section class="inv-billto"><h3>Account</h3><p><strong>${V.esc(label)}</strong><br>${V.esc(cust.name)}</p></section>
  ${statementTable(st)}
  <section class="inv-payinfo">
    <h3>Payment Info:</h3>
    <p>Bank Name: CIMB<br>Beneficiary Name: Aramega Textile Sdn Bhd<br>Account Number: 8605494198</p>
  </section>`;
  res.send(docPage({ title: pdfName, pdfName, backHref, backLabel, sheet }));
}
app.get('/account/statement', requireCustomer, (req, res) => statementDoc(req, res, req.user, '/account', 'Back to My Account'));
app.get('/admin/customers/:id/statement', requireAdmin, (req, res) => {
  const cust = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
  if (!cust) return res.status(404).send('Customer not found');
  statementDoc(req, res, cust, `/admin/customers/${cust.id}/account`, 'Back to Customer Account');
});

// Recent transactions, store credit movements and the monthly statement for one customer.
// Shared by the customer's My Account page and the admin's customer account page.
function financeBlock(cust, query, base) {
  const ledger = customerLedger(cust.id);
  const nowYm = klMonth(new Date().toISOString().slice(0, 19));
  const months = [...new Set([nowYm, ...ledger.map((r) => klMonth(r.ts))])].sort().reverse();
  const ym = months.includes(query.month) ? query.month : nowYm;
  const st = statementFor(cust.id, ym);
  // Store credit movements with a running balance, newest first.
  let cbal = 0;
  const creditRows = db.prepare('SELECT * FROM credits WHERE customer_id = ? ORDER BY id').all(cust.id)
    .map((c) => { cbal = round2(cbal + c.amount); return { ...c, balance: cbal }; }).reverse();
  // Recent financial transactions: newest first, 10 per page.
  const recent = [...ledger].reverse();
  const pages = Math.max(1, Math.ceil(recent.length / 10));
  const page = Math.min(Math.max(parseInt(query.tx, 10) || 1, 1), pages);
  const pageRows = recent.slice((page - 1) * 10, page * 10);
  const txLink = (n) => `${base}?month=${ym}&tx=${n}#transactions`;
  return `
  <div class="card" id="transactions">
    <h2>Recent Financial Transactions</h2>
    ${pageRows.length ? `<div class="table-wrap"><table class="table table-compact">
      <thead><tr><th>Date</th><th>Description</th><th>Reference</th><th class="num">Debit (Billed)</th><th class="num">Credit (Paid)</th><th class="num">Balance</th></tr></thead>
      <tbody>${pageRows.map((r) => `<tr><td data-label="Date">${V.esc(V.fmtDay(r.ts))}</td><td data-label="Description">${V.esc(r.desc)}</td>
        <td data-label="Reference">${V.esc(r.ref || '-')}</td>
        <td data-label="Debit" class="num">${r.debit ? V.rm(r.debit) : ''}</td><td data-label="Credit" class="num">${r.credit ? V.rm(r.credit) : ''}</td>
        <td data-label="Balance" class="num">${balText(r.balance)}</td></tr>`).join('')}</tbody></table></div>
    <div class="pager">
      ${page > 1 ? `<a class="btn btn-outline btn-sm" href="${txLink(page - 1)}">&larr; Previous</a>` : '<span class="btn btn-outline btn-sm is-disabled">&larr; Previous</span>'}
      <span class="muted small">Page ${page} of ${pages}</span>
      ${page < pages ? `<a class="btn btn-outline btn-sm" href="${txLink(page + 1)}">Next &rarr;</a>` : '<span class="btn btn-outline btn-sm is-disabled">Next &rarr;</span>'}
    </div>` : '<p class="muted">No transactions yet.</p>'}
  </div>
  <div class="card" id="credit-transactions">
    <h2>Store Credit Transactions</h2>
    ${creditRows.length ? `<div class="table-wrap"><table class="table table-compact">
      <thead><tr><th>Date</th><th>Description</th><th class="num">Credit In</th><th class="num">Credit Used</th><th class="num">Balance</th></tr></thead>
      <tbody>${creditRows.map((c) => `<tr><td data-label="Date">${V.esc(V.fmtDay(c.created_at))}</td><td data-label="Description">${V.esc(c.note || '-')}</td>
        <td data-label="Credit In" class="num">${c.amount > 0 ? V.rm(c.amount) : ''}</td><td data-label="Credit Used" class="num">${c.amount < 0 ? V.rm(-c.amount) : ''}</td>
        <td data-label="Balance" class="num">${V.rm(c.balance)}</td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted">No store credit transactions yet.</p>'}
  </div>
  <div class="card" id="statement">
    <div class="card-head-row"><h2>Monthly Statement</h2>
      <form method="get" action="${base}" class="inline-form">
        <select name="month" onchange="this.form.submit()" aria-label="Statement month">
          ${months.map((m) => `<option value="${m}" ${m === ym ? 'selected' : ''}>${monthLabel(m)}</option>`).join('')}
        </select>
        <a class="btn btn-primary btn-sm" href="${base === '/account' ? '/account/statement' : base.replace(/account$/, 'statement')}?month=${ym}&download=1" target="_blank">Download PDF Statement</a>
      </form></div>
    <div class="pay-summary">
      <div><span class="muted small">Opening Balance</span><strong>${balText(st.opening)}</strong></div>
      <div><span class="muted small">Billed</span><strong>${V.rm(st.billed)}</strong></div>
      <div><span class="muted small">Payments / Credits</span><strong>${V.rm(st.received)}</strong></div>
      <div class="${st.closing > 0 ? 'pay-due' : 'pay-ok'}"><span class="muted small">Closing Balance</span><strong>${balText(st.closing)}</strong></div>
    </div>
    ${statementTable(st)}
  </div>`;

}

app.get('/account', requireCustomer, (req, res) => {
  const credit = creditBalance(req.user.id);
  const finance = financeBlock(req.user, req.query, '/account');
  const body = `
  <div class="page-head"><div><h1>My Account</h1><p class="muted">${V.esc(req.user.name)} &middot; ${V.esc(req.user.company)}</p></div></div>
  <div class="grid-2">
    <div class="card">
      <h2>Store Credit</h2>
      <p class="credit-big">${V.rm(credit)}</p>
      <p class="muted small">Credit from cancelled orders can be applied to your next order at checkout.</p>
    </div>
    <div class="card">
      <h2>Default Delivery Address</h2>
      <form method="post" action="/account/address" class="stack">
        <label>Address (prefilled on courier orders)
          <textarea name="address" rows="3" maxlength="500" placeholder="Full delivery address including postcode">${V.esc(req.user.address || '')}</textarea>
        </label>
        <button class="btn btn-primary" type="submit">Save Address</button>
      </form>
    </div>
  </div>
  ${finance}
  <div class="grid-2">
    <div class="card">
      <h2>Change Password</h2>
      <form method="post" action="/account/password" class="stack">
        <label>Current password<input type="password" name="current" required autocomplete="current-password"></label>
        <label>New password (min 6 characters)<input type="password" name="password" minlength="6" required autocomplete="new-password"></label>
        <label>Repeat new password<input type="password" name="password2" minlength="6" required autocomplete="new-password"></label>
        <button class="btn btn-primary" type="submit">Update Password</button>
      </form>
    </div>
    <div class="card">
      <h2>My Price List</h2>
      ${req.user.base_price != null && req.user.base_price > 0
        ? `<p class="small">Your base price: <strong>${V.rm(req.user.base_price)}</strong> <span class="muted">(Roundneck Short Sleeve — other products are priced relative to it)</span></p>`
        : ''}
      <p class="muted small">Your prices for each product. Bulk discounts (where set) apply automatically by quantity.</p>
      <div class="table-wrap pricelist-wrap"><table class="table">
        <thead><tr><th>Product</th><th class="num">Your Price</th></tr></thead>
        <tbody>${db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY id').all().map((p) => {
          const price = priceFor(req.user.id, p.id, 1);
          const tiers = tiersFor(p.id);
          return `<tr><td data-label="Product">${V.esc(p.name)}</td>
          <td data-label="Your Price" class="num">${price > 0 ? V.rm(price) + ' / ' + V.esc(p.unit) : '<span class="muted">Not set</span>'}
          ${tiers.length ? `<div class="muted small">${tiers.map((t) => `${t.min_qty}+: ${V.rm(t.price)}`).join(' &middot; ')}</div>` : ''}</td></tr>`;
        }).join('')}</tbody>
      </table></div>
    </div>
  </div>`;
  render(req, res, { title: 'My Account', user: req.user, body, active: 'account' });
});

app.post('/account/password', requireCustomer, (req, res) => {
  const { current, password, password2 } = req.body;
  if (!bcrypt.compareSync(String(current || ''), req.user.password_hash)) {
    flash(req, 'error', 'Your current password is incorrect.');
  } else if (String(password || '').length < 6) {
    flash(req, 'error', 'New password must be at least 6 characters.');
  } else if (password !== password2) {
    flash(req, 'error', 'The new passwords do not match.');
  } else {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), req.user.id);
    flash(req, 'success', 'Password updated.');
  }
  res.redirect('/account');
});

app.post('/account/address', requireCustomer, (req, res) => {
  db.prepare('UPDATE users SET address = ? WHERE id = ?')
    .run(String(req.body.address || '').trim().slice(0, 500), req.user.id);
  flash(req, 'success', 'Default delivery address saved.');
  res.redirect('/account');
});

// ---------- customer: dashboard ----------

app.get('/', requireCustomer, (req, res) => {
  sweepUnpaidOrders();
  const orders = db
    .prepare(`SELECT o.*, ${QTY_SQL} FROM orders o WHERE o.customer_id = ? ORDER BY o.id DESC`)
    .all(req.user.id);
  const credit = creditBalance(req.user.id);

  // attention list + rollups
  const attention = [];
  let inProgress = 0;
  let balanceDue = 0;
  for (const o of orders) {
    if (PAYABLE.includes(o.status)) inProgress++;
    if (['submitted', 'paid', 'confirmed', 'completed'].includes(o.status)) {
      const st = payState(o);
      balanceDue = round2(balanceDue + st.balance);
      if (o.status === 'submitted') {
        attention.push({ o, badge: '<span class="badge badge-unpaid">Unpaid</span>', note: 'Pay within 3 hours of submission', cta: 'Pay Now' });
      } else if (st.outstanding > 0) {
        attention.push({ o, badge: st.paid + st.pending > 0.005 ? '<span class="badge badge-partial">Partially Paid</span>' : '<span class="badge badge-unpaid">Unpaid</span>', note: `Balance due ${V.rm(st.outstanding)}`, cta: 'Pay Balance' });
      }
    }
    if (o.status === 'needs_revision') attention.push({ o, note: 'Revision requested — fix and resubmit', cta: 'Fix & Resubmit' });
  }
  const banners = db.prepare('SELECT * FROM banners WHERE active = 1 ORDER BY id DESC').all();
  const promos = db
    .prepare(`SELECT * FROM promo_codes WHERE active = 1 AND is_public = 1
              AND (customer_id IS NULL OR customer_id = ?)
              AND (expires = '' OR expires >= ?) AND (max_uses = 0 OR used_count < max_uses)
              ORDER BY id DESC`)
    .all(req.user.id, klDatePlus(0));

  const hero = banners.length
    ? `<div class="hero" id="hero">
        <div class="hero-track" id="hero-track">
        ${banners.map((b) => {
          const hasImg = b.image_stored || b.image_stored_tablet || b.image_stored_mobile;
          return `
        <div class="hero-slide">
          <div class="hero-text">
            <h2 class="hero-title">${V.esc(b.title)}</h2>
            ${b.body ? `<p class="hero-body">${V.esc(b.body)}</p>` : ''}
            <a class="btn hero-btn" href="${b.link_url ? V.esc(b.link_url) : '/orders/new'}">${V.esc(b.button_label || (b.link_url ? 'Learn More' : 'Order Now'))}</a>
          </div>
          ${hasImg ? `<div class="hero-img"><picture>
            ${b.image_stored_mobile ? `<source media="(max-width: 680px)" srcset="/banners/${b.id}/image?size=mobile">` : ''}
            ${b.image_stored_tablet ? `<source media="(max-width: 1024px)" srcset="/banners/${b.id}/image?size=tablet">` : ''}
            <img src="/banners/${b.id}/image" alt="${V.esc(b.title)}">
          </picture></div>` : ''}
        </div>`; }).join('')}
        </div>
        ${banners.length > 1 ? `
        <button type="button" class="hero-arrow hero-prev" data-step="-1" aria-label="Previous banner">&#10094;</button>
        <button type="button" class="hero-arrow hero-next" data-step="1" aria-label="Next banner">&#10095;</button>
        <div class="hero-dots">${banners.map((b, i) => `<button class="hero-dot ${i === 0 ? 'active' : ''}" data-i="${i}" aria-label="Banner ${i + 1}"></button>`).join('')}</div>` : ''}
      </div>`
    : `<div class="hero"><div class="hero-track"><div class="hero-slide"><div class="hero-text">
        <h2 class="hero-title">Welcome back, ${V.esc(req.user.name)}</h2>
        <p class="hero-body">Custom apparel printing at your own prices — order in minutes, invoice generated instantly.</p>
        <a class="btn hero-btn" href="/orders/new">Order Now</a>
      </div></div></div></div>`;

  const body = `
  ${hero}
  <div class="stat-row">
    <a href="/orders" class="stat-card stat-link"><span class="stat-num">${inProgress}</span><span class="stat-label">Orders In Progress</span></a>
    <a href="/orders" class="stat-card stat-link"><span class="stat-num">${orders.length}</span><span class="stat-label">Total Orders Submitted</span></a>
    <a href="/orders" class="stat-card stat-link"><span class="stat-num">${V.rm(balanceDue)}</span><span class="stat-label">Balance Due</span></a>
    <a href="/account" class="stat-card stat-link"><span class="stat-num">${V.rm(credit)}</span><span class="stat-label">Wallet / Store Credit</span></a>
  </div>
  <div class="grid-2">
    <div class="card">
      <h2>Needs Your Attention</h2>
      ${attention.length ? `<ul class="attn-list">${attention.map(({ o, note, badge, cta }) => `
        <li><div class="attn-text"><a href="/orders/${o.id}"><strong>${V.esc(o.order_no)}</strong> &middot; ${V.esc(o.job_name)}</a>
        ${badge ? `<div class="attn-status">${badge}</div>` : ''}<div class="action-note">&#9888; ${V.esc(note)}</div></div>
        <a class="btn btn-sm btn-primary" href="/orders/${o.id}">${V.esc(cta)}</a></li>`).join('')}</ul>`
        : '<p class="muted">Nothing pending — you are all caught up.</p>'}
    </div>
    <div class="card">
      <h2>Your Promotions</h2>
      ${promos.length ? `<div class="promo-scroll">${promos.map((p) => `
      <div class="promo-card">
        <div><code class="promo-code">${V.esc(p.code)}</code>
          <span class="promo-desc">${p.kind === 'percent' ? p.value + '% off your entire order' : V.rm(p.value) + ' off your entire order'}</span>
          ${p.customer_id ? '<span class="badge badge-completed">Just for you</span>' : ''}</div>
        <span class="muted small">${p.expires ? 'Until ' + V.esc(fmtDay(p.expires)) : 'Limited time'} &middot; enter at checkout</span>
      </div>`).join('')}</div>` : '<p class="muted">No promotions right now — check back soon.</p>'}
    </div>
  </div>
  <div class="page-head" style="margin-top:0.4rem">
    <div><h2 style="margin:0">Recent Orders</h2></div>
    <div class="head-actions">
      <a class="btn btn-outline" href="/orders">View All Orders</a>
      <a class="btn btn-primary" href="/orders/new">+ New Order</a>
    </div>
  </div>
  ${V.ordersTable(decorate(orders.slice(0, 5)), { balance: true })}
  ${banners.length > 1 ? `<script>
    (function () {
      const track = document.getElementById('hero-track');
      const dots = document.querySelectorAll('.hero-dot');
      const n = track.children.length;
      let i = 0, timer;
      function markDots() { dots.forEach((d, x) => d.classList.toggle('active', x === i)); }
      function goTo(x) {
        i = ((x % n) + n) % n;
        track.scrollTo({ left: i * track.clientWidth, behavior: 'smooth' });
        markDots();
      }
      function restart() { clearInterval(timer); timer = setInterval(() => goTo(i + 1), 5000); }
      // Swipes land here: track the snapped slide and reset the auto-advance clock.
      track.addEventListener('scroll', () => {
        const x = Math.round(track.scrollLeft / track.clientWidth);
        if (x !== i) { i = x; markDots(); restart(); }
      }, { passive: true });
      dots.forEach((d) => d.addEventListener('click', () => goTo(+d.dataset.i)));
      document.querySelectorAll('.hero-arrow').forEach((a) => a.addEventListener('click', () => goTo(i + (+a.dataset.step))));
      restart();
    })();
  </script>` : ''}`;
  render(req, res, { title: 'Home', user: req.user, body, active: 'home' });
});

// ---------- customer: my orders list ----------

app.get('/orders', requireCustomer, (req, res) => {
  sweepUnpaidOrders();
  const all = db
    .prepare(`SELECT o.*, ${QTY_SQL} FROM orders o WHERE o.customer_id = ? ORDER BY o.id DESC`)
    .all(req.user.id);
  const FILTERS = [
    ['all', 'All'],
    ['submitted', 'Submitted'],
    ['paid', 'Paid'],
    ['needs_revision', 'Revision'],
    ['confirmed', 'Confirmed'],
    ['completed', 'Complete'],
    ['delivered', 'Delivered'],
    ['cancelled', 'Cancelled'],
  ];
  const sel = FILTERS.some(([k]) => k === req.query.status) ? req.query.status : 'all';
  const orders = sel === 'all' ? all : all.filter((o) => o.status === sel);
  for (const o of orders) {
    if (o.status === 'needs_revision') o.action_note = 'Action needed: revise and resubmit';
    else if (o.status === 'submitted') o.action_note = 'Payment needed: 50% or 100%';
    else if (['confirmed', 'completed'].includes(o.status)) {
      const st = payState(o);
      if (st.outstanding > 0) o.action_note = `Balance due: ${V.rm(st.outstanding)}`;
    }
  }
  const chips = FILTERS.map(([k, label]) => {
    const n = k === 'all' ? all.length : all.filter((o) => o.status === k).length;
    if (k !== 'all' && n === 0) return '';
    return `<a class="chip ${sel === k ? 'active' : ''}" href="/orders${k === 'all' ? '' : '?status=' + k}">${label} <span class="chip-n">${n}</span></a>`;
  }).join('');
  const body = `
  <div class="page-head">
    <div><h1>My Orders</h1><p class="muted">All your orders, newest first.</p></div>
    <a class="btn btn-primary" href="/orders/new">+ New Order</a>
  </div>
  <div class="chip-row">${chips}</div>
  ${orders.length ? V.ordersTable(decorate(orders), { payments: true }) : `<div class="empty">No ${sel === 'all' ? '' : 'matching '}orders${sel === 'all' ? ' yet' : ''}.</div>`}`;
  render(req, res, { title: 'My Orders', user: req.user, body, active: 'orders' });
});

// ---------- customer: my invoices (for the customer's own accounting) ----------

app.get('/invoices', requireCustomer, (req, res) => {
  const orders = db
    .prepare(`SELECT o.*, (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS item_count
              FROM orders o WHERE o.customer_id = ? ORDER BY o.id DESC`)
    .all(req.user.id);
  decorate(orders);
  const rows = orders.map((o) => `<tr class="${o.status === 'cancelled' ? 'inv-void' : ''}">
    <td data-label="Invoice #"><a href="/orders/${o.id}/invoice" target="_blank"><strong>${V.esc(o.invoice_no)}</strong></a></td>
    <td data-label="Order #"><a href="/orders/${o.id}">${V.esc(o.order_no)}</a><div class="muted small">${V.esc(o.job_name || '')}</div></td>
    <td data-label="Order Date">${V.esc(V.fmtDay(o.created_at))}</td>
    <td data-label="Total" class="num">${V.rm(o.total)}</td>
    <td data-label="Status">${o.status === 'cancelled' ? '<span class="badge badge-cancelled">Cancelled</span>' : V.statusBadge(o.status, o.partial)}</td>
    <td data-label=""><div class="q-actions"><a class="btn btn-sm btn-primary" href="/orders/${o.id}/invoice?download=1" target="_blank">Download Invoice</a>
      ${receiptable(o.id) ? `<a class="btn btn-sm btn-outline" href="/orders/${o.id}/receipt?download=1" target="_blank">Download Receipt</a>` : ''}</div></td>
  </tr>`).join('');
  const body = `
  <div class="page-head">
    <div><h1>My Invoices</h1>
    <p class="muted">Every invoice in one place for your own accounting — click Download Invoice to save the PDF instantly.</p></div>
  </div>
  ${orders.length ? `<div class="table-wrap"><table class="table table-compact inv-table">
    <thead><tr><th>Invoice #</th><th>Order #</th><th>Order Date</th><th class="num">Total</th><th>Status</th><th></th></tr></thead>
    <tbody>${rows}</tbody>
  </table></div>` : '<div class="empty">No invoices yet. Invoices are generated automatically when you place an order.</div>'}`;
  render(req, res, { title: 'My Invoices', user: req.user, body, active: 'invoices' });
});

// Banner images are visible to any signed-in user.
app.get('/banners/:id/image', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  const b = db.prepare('SELECT * FROM banners WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).send('Not found');
  const bySize = { desktop: b.image_stored, tablet: b.image_stored_tablet, mobile: b.image_stored_mobile };
  const stored = bySize[req.query.size] || b.image_stored || b.image_stored_tablet || b.image_stored_mobile;
  if (!stored) return res.status(404).send('Not found');
  res.sendFile(path.join(UPLOAD_DIR, stored));
});

// Live promo validation for the order form (customer-specific codes included).
app.get('/promo/check', requireCustomer, (req, res) => {
  const code = String(req.query.code || '').trim().toUpperCase().slice(0, 30);
  const r = checkPromo(code, req.user.id);
  if (!r.promo) return res.json({ ok: false, error: r.error || 'Enter a promo code.' });
  const p = r.promo;
  res.json({
    ok: true, kind: p.kind, value: p.value,
    label: p.kind === 'percent' ? `${p.code} applied: ${p.value}% off your order` : `${p.code} applied: RM ${p.value} off your order`,
  });
});

// ---------- quantity matrix (shared by the order and quotation builders) ----------
// Products are laid out one row per style (Roundneck, Vneck, ...) with a compact
// cell per variant (SS, LS, SS Kids, ...), so the whole range fits on one screen.
const SLEEVE_ABBR = { 'short sleeve': 'SS', 'long sleeve': 'LS', sleeveless: 'Sleeveless' };
function matrixSlot(p, names) {
  const n = p.name;
  let m = n.match(/^(.+?) (Short Sleeve|Long Sleeve|Sleeveless)( \(Kids\))?$/i);
  if (m) return { family: m[1], label: SLEEVE_ABBR[m[2].toLowerCase()] + (m[3] ? ' Kids' : '') };
  if (isAddOn(n)) return { family: 'Add Ons', label: n.replace(/^Add On\s*/i, '') || n, addon: true };
  if (/\bPants\b/i.test(n)) {
    return { family: 'Pants', label: n.replace(/\bPants\b/i, '').replace(/[()]/g, '').trim() || 'Pants' };
  }
  m = n.match(/^(.+?) \(Kids\)$/i);
  if (m) return { family: m[1], label: 'Kids' };
  if (names.has(`${n} (Kids)`)) return { family: n, label: 'Adult' };
  return { family: 'Extras', label: n };
}
// Cells always read: SS, LS, Sleeveless, then SS Kids, LS Kids.
const SLOT_RANK = { SS: 0, LS: 1, Sleeveless: 2, 'SS Kids': 3, 'LS Kids': 4, 'Sleeveless Kids': 5 };
function productMatrix(userId, prefill = {}) {
  const products = db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY id').all();
  const names = new Set(products.map((p) => p.name));
  const pricing = {};
  const fams = new Map();
  for (const p of products) {
    const override = db
      .prepare('SELECT price FROM customer_prices WHERE customer_id = ? AND product_id = ?')
      .get(userId, p.id);
    const slot = matrixSlot(p, names);
    // Effective price resolves override/fixed/base+offset; tiers only apply without an override or fixed price.
    pricing[p.id] = {
      base: priceFor(userId, p.id, 1),
      moq: p.moq,
      tiers: override || p.fixed_price != null || db.prepare('SELECT 1 FROM customer_offsets WHERE customer_id = ? AND product_id = ?').get(userId, p.id) ? [] : tiersFor(p.id),
      addon: !!slot.addon,
    };
    const start = priceFor(userId, p.id, p.moq);
    const cell = `<label class="qm-cell${start > 0 ? '' : ' qm-off'}" title="${V.esc(p.name)}">
        <span class="qm-label">${V.esc(slot.label)}</span>
        <span class="qm-price" id="price_${p.id}">${start > 0 ? V.rm(start) : 'Not priced'}</span>
        <input class="qty-input" type="number" name="qty_${p.id}" data-pid="${p.id}" min="0" step="1"
          value="${prefill[p.id] || 0}" inputmode="numeric" aria-label="${V.esc(p.name)} quantity"${start > 0 ? '' : ' disabled'}>
        ${p.moq > 1 ? `<span class="qm-moq">min ${p.moq}</span>` : ''}
      </label>`;
    if (!fams.has(slot.family)) fams.set(slot.family, []);
    fams.get(slot.family).push({ cell, rank: SLOT_RANK[slot.label] ?? 9 });
  }
  // Add-ons and one-off extras always sit below the garment styles.
  for (const tail of ['Add Ons', 'Extras']) {
    if (fams.has(tail)) { const v = fams.get(tail); fams.delete(tail); fams.set(tail, v); }
  }
  const html = `<div class="qm">
    <div class="qm-head"><strong>Quantity by product</strong>
      <span class="muted small">SS = Short Sleeve &middot; LS = Long Sleeve &middot; price is per piece</span></div>
    ${[...fams].map(([fam, cells]) => `<div class="qm-row">
      <div class="qm-family">${V.esc(fam)}</div>
      <div class="qm-cells">${cells.sort((a, b) => a.rank - b.rank).map((c) => c.cell).join('')}</div>
    </div>`).join('')}
  </div>`;
  return { html, pricing };
}
// Client-side maths shared by both builders (no template placeholders in here).
const MATRIX_JS = `
    const mxFmt = n => 'RM ' + n.toLocaleString('en-MY', {minimumFractionDigits: 2, maximumFractionDigits: 2});
    function mxCalc(form, PRICING) {
      let subtotal = 0, pieces = 0;
      form.querySelectorAll('.qty-input').forEach(inp => {
        const pid = inp.dataset.pid, P = PRICING[pid];
        const qty = Math.max(0, parseInt(inp.value || '0', 10) || 0);
        let price = P.base;
        for (const t of P.tiers) if (Math.max(qty, P.moq) >= t.min_qty) price = t.price;
        if (qty > 0) { subtotal += price * qty; if (!P.addon) pieces += qty; }
        if (P.base > 0) document.getElementById('price_' + pid).textContent = mxFmt(price);
        inp.classList.toggle('qty-bad', qty > 0 && qty < P.moq);
        inp.closest('.qm-cell').classList.toggle('has-qty', qty > 0);
      });
      return { subtotal, pieces };
    }
    document.querySelectorAll('.qm .qty-input').forEach(inp => inp.addEventListener('focus', () => inp.select()));
`;
function leadTableNote() {
  const plan = leadPlan();
  return `Production time (working days, Sundays excluded): ${plan.tiers
    .map((t) => `under ${t.max.toLocaleString('en-MY')} pcs &ndash; ${t.days} days`).join(' &middot; ')} &middot; ${plan.tiers[plan.tiers.length - 1].max.toLocaleString('en-MY')} pcs and above &ndash; ${plan.over.days} days.`;
}

// ---------- customer: new order ----------

app.get('/orders/new', requireCustomer, (req, res) => {
  const plan = leadPlan();
  const expressPct = parseFloat(setting('express_percent', '20')) || 0;
  const credit = creditBalance(req.user.id);

  // Prefill quantities when re-ordering a previous order.
  const prefill = {};
  if (req.query.reorder) {
    const prev = getOrder(req.query.reorder);
    if (prev && prev.customer_id === req.user.id) {
      for (const i of getItems(prev.id)) prefill[i.product_id] = i.qty;
    }
  }
  const matrix = productMatrix(req.user.id, prefill);
  const sst = parseFloat(setting('sst_percent', '0'));
  const body = `
  <div class="page-head"><div><h1>New Order</h1>
  <p class="muted">Fill in the quantities, add your artwork and choose a date. Your invoice is generated when you submit,
  then you pay a 50% deposit or the full amount on the next page.</p></div></div>
  <form method="post" action="/orders" enctype="multipart/form-data" id="order-form" class="stack">
    <div class="card">
      <h2>1. Job Name &amp; Products</h2>
      <label style="margin-bottom:0.9rem"><span class="lbl">Job name <span class="req-chip">Required</span></span>
        <input name="job_name" id="job-name" required maxlength="100" placeholder="e.g. Company Family Day Tees 2026">
      </label>
      ${matrix.html}
      <div class="totals-box">
        <div><span>Total pieces</span><strong id="f-pieces">0 pcs</strong></div>
        <div><span>Subtotal</span><span id="f-subtotal">RM 0.00</span></div>
        <div id="express-row" style="display:none"><span>Rush Order Surcharge (${expressPct}%)</span><span id="f-express">RM 0.00</span></div>
        <div id="disc-row" style="display:none"><span>Promo Discount</span><span id="f-disc">RM 0.00</span></div>
        ${sst > 0 ? `<div><span>SST (${sst}%)</span><span id="f-sst">RM 0.00</span></div>` : ''}
        <div class="totals-grand"><span>Order Total</span><strong id="order-total">RM 0.00</strong></div>
      </div>
    </div>
    <div class="card">
      <h2>2. Artwork Files <span class="req-chip">Required</span></h2>
      <p class="muted">Provide your artwork as <strong>either</strong> a .zip file (up to 500MB) <strong>or</strong> a WeTransfer link — one of the two, not both. Your order cannot be submitted without artwork.</p>
      <div class="grid-fields">
        <label>Artwork zip file
          <input type="file" name="artwork" id="artwork-file" accept=".zip">
        </label>
        <label>OR WeTransfer link
          <input type="url" name="wetransfer_link" id="wetransfer-link" placeholder="https://we.tl/...">
        </label>
      </div>
    </div>
    <div class="card">
      <h2>3. Job Details <span class="muted small" style="font-weight:400">(optional)</span></h2>
      <p class="muted">Send us the job details &mdash; size breakdown, names &amp; numbers, colours and so on. Upload a file (Excel, PDF, Word, text, image ...) <strong>or</strong> simply paste the details in the box.</p>
      <div class="grid-fields jd-grid">
        <label>Job details file
          <input type="file" name="job_file" id="job-file">
        </label>
        <label>OR paste the details here
          <textarea name="job_details" id="job-details" rows="5" maxlength="20000" placeholder="e.g.&#10;S - 10&#10;M - 25&#10;L - 30&#10;XL - 5"></textarea>
        </label>
      </div>
    </div>
    <div class="card">
      <h2>4. Delivery</h2>
      <div class="radio-row">
        <label class="check"><input type="radio" name="delivery_method" value="pickup" checked> Self Pickup</label>
        <label class="check"><input type="radio" name="delivery_method" value="courier"> Courier Delivery</label>
      </div>
      <label id="address-label" style="display:none"><span class="lbl">Delivery address <span class="req-chip">Required for courier</span></span>
        <textarea name="delivery_address" id="delivery-address" rows="2" placeholder="Full delivery address including postcode">${V.esc(req.user.address || '')}</textarea>
      </label>
      ${plan.rush ? `
      <label class="check express-opt"><input type="checkbox" name="is_express" id="is-express" value="1">
        <span><strong>Rush order</strong> (+${expressPct}% surcharge) &mdash; ready at least ${plan.rush.days} working day${plan.rush.days === 1 ? '' : 's'} from submission (earliest ${V.esc(plan.rush.label)})</span></label>` : ''}
      <div class="dp-field"><span class="dp-label">Needed by date <span class="req-chip">Required</span></span>
        <div class="dp" id="needed-dp" data-min="${plan.tiers[0].date}">
          <input type="hidden" name="needed_by" id="needed-by">
          <button type="button" class="dp-btn">Select date</button>
          <div class="dp-pop" hidden></div>
        </div>
      </div>
      <p class="muted small lead-note" id="lead-note">Tap to open the calendar. Greyed-out dates are not available for your quantity; we are closed on Sundays.</p>
    </div>
    ${credit > 0 ? `
    <div class="card credit-card">
      <h2>5. Store Credit</h2>
      <label class="check"><input type="checkbox" name="use_credit" value="1" checked>
        Apply my store credit (<strong>${V.rm(credit)}</strong> available) to this order</label>
      <p class="muted small">Credit is applied up to the order total; any remainder stays in your account.</p>
    </div>` : ''}
    <div class="card">
      <h2>${credit > 0 ? '6' : '5'}. Notes &amp; Promo Code <span class="muted small" style="font-weight:400">(optional)</span></h2>
      <div class="grid-2 np-grid">
        <label>Order notes
          <textarea name="notes" rows="6" placeholder="Sizes breakdown, colours, delivery instructions..."></textarea>
        </label>
        <div>
          <label>Promo code
            <input name="promo_code" id="promo-code" maxlength="30" placeholder="e.g. SAVE10" style="text-transform:uppercase" autocomplete="off">
          </label>
          <p class="small" id="promo-note" style="margin:0.45rem 0 0"></p>
          <p class="muted small" style="margin:0.3rem 0 0">If we gave you a promo code, enter it here — the discount is applied on your invoice.</p>
        </div>
      </div>
    </div>
    <button class="btn btn-primary btn-lg" type="submit">Submit Order &amp; Go to Payment</button>
  </form>
  <script>
    ${MATRIX_JS}
    const PRICING = ${JSON.stringify(matrix.pricing)};
    const SST = ${sst};
    const EXPRESS_PCT = ${expressPct};
    const LEAD = ${JSON.stringify(plan)};
    const form = document.getElementById('order-form');
    const expressBox = document.getElementById('is-express');
    const fmt = mxFmt;
    const isSun = v => new Date(v + 'T00:00:00Z').getUTCDay() === 0;
    let PROMO = null, promoTimer = null, MIN_DATE = LEAD.tiers[0].date;
    function recalc() {
      const { subtotal, pieces } = mxCalc(form, PRICING);
      const isExpress = expressBox && expressBox.checked;
      const expressAmt = isExpress ? subtotal * EXPRESS_PCT / 100 : 0;
      // Same math as the server: discount on subtotal+rush, SST after discount.
      const chargeBase = subtotal + expressAmt;
      const disc = PROMO ? Math.min(PROMO.kind === 'percent' ? chargeBase * PROMO.value / 100 : PROMO.value, chargeBase) : 0;
      const sstAmt = (chargeBase - disc) * SST / 100;
      const total = chargeBase - disc + sstAmt;
      document.getElementById('f-pieces').textContent = pieces.toLocaleString('en-MY') + ' pcs';
      document.getElementById('f-subtotal').textContent = fmt(subtotal);
      const rowE = document.getElementById('express-row');
      rowE.style.display = isExpress ? '' : 'none';
      document.getElementById('f-express').textContent = fmt(expressAmt);
      const rowD = document.getElementById('disc-row');
      rowD.style.display = disc > 0 ? '' : 'none';
      document.getElementById('f-disc').textContent = '- ' + fmt(disc);
      const elT = document.getElementById('f-sst');
      if (elT) elT.textContent = fmt(sstAmt);
      document.getElementById('order-total').textContent = fmt(total);
      const note = document.getElementById('promo-note');
      if (note && PROMO) {
        note.className = 'small promo-ok';
        note.innerHTML = PROMO.label + ' &mdash; <strong>new total after discount: ' + fmt(total) + '</strong>';
      }
      // Earliest needed-by date depends on how many pieces are ordered.
      let L = LEAD.over;
      for (const t of LEAD.tiers) if (pieces < t.max) { L = t; break; }
      const rushWins = isExpress && LEAD.rush && LEAD.rush.days < L.days;
      const use = rushWins ? LEAD.rush : L;
      MIN_DATE = use.date;
      const ln = document.getElementById('lead-note');
      const dpEl = document.getElementById('needed-dp');
      if (!dpEl.setMin) dpEl.dataset.min = MIN_DATE;
      else if (dpEl.setMin(MIN_DATE)) {
        ln.className = 'small lead-note promo-bad';
        ln.textContent = 'Your earlier date is no longer available for this quantity. Please pick a new date.';
      } else if (document.getElementById('needed-by').value) {
        ln.className = 'muted small lead-note';
        ln.textContent = 'Greyed-out dates are not available for your quantity; we are closed on Sundays.';
      }
    }
    const promoInput = document.getElementById('promo-code');
    function checkPromoCode() {
      const code = promoInput.value.trim().toUpperCase();
      const note = document.getElementById('promo-note');
      if (!code) { PROMO = null; note.textContent = ''; recalc(); return; }
      fetch('/promo/check?code=' + encodeURIComponent(code))
        .then(r => r.json())
        .then(j => {
          if (j.ok) { PROMO = j; }
          else { PROMO = null; note.className = 'small promo-bad'; note.textContent = j.error; }
          recalc();
        })
        .catch(() => {});
    }
    promoInput.addEventListener('input', () => { clearTimeout(promoTimer); promoTimer = setTimeout(checkPromoCode, 350); });
    form.addEventListener('input', recalc);
    form.addEventListener('change', recalc);
    recalc();
    form.addEventListener('submit', (e) => {
      const problems = [];
      let any = false;
      form.querySelectorAll('.qty-input').forEach(inp => {
        if (parseInt(inp.value || '0', 10) > 0) any = true;
      });
      if (!any) problems.push('Please enter a quantity for at least one product.');
      if (!document.getElementById('job-name').value.trim()) problems.push('Please give this order a job name.');
      const hasFile = document.getElementById('artwork-file').files.length > 0;
      const hasLink = document.getElementById('wetransfer-link').value.trim().length > 0;
      if (!hasFile && !hasLink) problems.push('Artwork is required: upload a .zip file or paste a WeTransfer link.');
      if (hasFile && hasLink) problems.push('Provide EITHER the zip file OR the WeTransfer link, not both.');
      const courier = form.querySelector('input[name="delivery_method"]:checked').value === 'courier';
      if (courier && !document.getElementById('delivery-address').value.trim()) problems.push('Delivery address is required for courier delivery.');
      const nbv = document.getElementById('needed-by').value;
      if (!nbv) problems.push('Please choose a needed-by date.');
      else if (nbv < MIN_DATE) problems.push('The needed-by date is too early for this quantity. Please pick another date.');
      else if (isSun(nbv)) problems.push('We are closed on Sundays. Please choose another needed-by date.');
      if (problems.length) { e.preventDefault(); alert(problems.join('\\n')); }
    });
    document.getElementById('artwork-file').addEventListener('change', function(){
      if (this.files.length) document.getElementById('wetransfer-link').value = '';
    });
    document.getElementById('wetransfer-link').addEventListener('input', function(){
      if (this.value.trim()) document.getElementById('artwork-file').value = '';
    });
    form.querySelectorAll('input[name="delivery_method"]').forEach(r => r.addEventListener('change', () => {
      document.getElementById('address-label').style.display =
        form.querySelector('input[name="delivery_method"]:checked').value === 'courier' ? '' : 'none';
    }));
  </script>`;
  render(req, res, { title: 'New Order', user: req.user, body, active: 'new' });
});

app.post('/orders', requireCustomer, runUpload(uploadOrderFiles), (req, res) => {
  const jobFile = req.files && req.files.job_file ? req.files.job_file[0] : null;
  req.file = req.files && req.files.artwork ? req.files.artwork[0] : null;
  const jobDetails = String(req.body.job_details || '').trim().slice(0, 20000);
  const fail = (msg) => {
    if (req.file) fs.unlink(req.file.path, () => {});
    if (jobFile) fs.unlink(jobFile.path, () => {});
    flash(req, 'error', msg);
    return res.redirect('/orders/new');
  };

  const jobName = String(req.body.job_name || '').trim().slice(0, 100);
  if (!jobName) return fail('Please give this order a job name.');

  const products = db.prepare('SELECT * FROM products WHERE active = 1').all();
  const items = [];
  for (const p of products) {
    const qty = parseInt(req.body[`qty_${p.id}`] || '0', 10);
    if (qty > 0) {
      if (qty < p.moq) return fail(`Minimum order for ${p.name} is ${p.moq} ${p.unit}.`);
      const unitPrice = priceFor(req.user.id, p.id, qty);
      // Rule: products without a price set cannot be ordered.
      if (unitPrice <= 0) return fail(`The price for ${p.name} has not been set yet. Please contact us.`);
      items.push({ product: p, qty, unitPrice, lineTotal: round2(unitPrice * qty) });
    }
  }
  if (!items.length) return fail('Please select at least one product with a quantity.');

  // Rule: artwork is mandatory — EITHER a zip upload OR a WeTransfer link, never both.
  const wetransfer = String(req.body.wetransfer_link || '').trim().slice(0, 500);
  if (!req.file && !wetransfer) {
    return fail('Artwork is required: upload a .zip file (max 500MB) or paste a WeTransfer link before submitting.');
  }
  if (req.file && wetransfer) {
    return fail('Provide EITHER the artwork zip file OR the WeTransfer link — not both.');
  }
  if (wetransfer && !/^https?:\/\//i.test(wetransfer)) {
    return fail('The WeTransfer link must start with http:// or https://.');
  }

  // Promo code (optional).
  const promoCode = String(req.body.promo_code || '').trim().toUpperCase().slice(0, 30);
  const promoCheck = checkPromo(promoCode, req.user.id);
  if (promoCheck.error) return fail(promoCheck.error);
  const promo = promoCheck.promo;

  // Rule: courier delivery needs an address.
  const method = req.body.delivery_method === 'courier' ? 'courier' : 'pickup';
  const address = String(req.body.delivery_address || '').trim().slice(0, 500);
  if (method === 'courier' && !address) return fail('Delivery address is required for courier delivery.');

  // Rush order: shorter lead time, surcharge applied — only when enabled in settings.
  const expressPct = parseFloat(setting('express_percent', '20')) || 0;
  const isExpress = !!req.body.is_express && expressPct > 0;

  // Rule: the needed-by date must respect the lead time for this order size
  // (working days, Sundays excluded) and cannot itself fall on a Sunday.
  const pieces = items.reduce((n, i) => n + (isAddOn(i.product.name) ? 0 : i.qty), 0);
  const lead = earliestDate(pieces, isExpress);
  const neededBy = String(req.body.needed_by || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(neededBy)) return fail('Please choose a needed-by date.');
  if (neededBy < lead.date) {
    return fail(`The earliest available date for ${pieces} pcs is ${fmtDay(lead.date)} (${lead.days} working days from today${isExpress ? ', rush order' : ''}).`);
  }
  if (isSunday(neededBy)) return fail('We are closed on Sundays. Please choose another needed-by date.');

  const subtotal = round2(items.reduce((s, i) => s + i.lineTotal, 0));
  const expressAmount = isExpress ? round2((subtotal * expressPct) / 100) : 0;
  const chargeBase = round2(subtotal + expressAmount);
  const discountAmount = promo
    ? round2(promo.kind === 'percent' ? (chargeBase * promo.value) / 100 : Math.min(promo.value, chargeBase))
    : 0;
  const sstPercent = parseFloat(setting('sst_percent', '0')) || 0;
  const sstAmount = round2(((chargeBase - discountAmount) * sstPercent) / 100);
  const total = round2(chargeBase - discountAmount + sstAmount);

  // Store credit: apply up to the order total if the customer opted in.
  let creditApplied = 0;
  if (req.body.use_credit) {
    creditApplied = Math.min(creditBalance(req.user.id), total);
    creditApplied = round2(Math.max(creditApplied, 0));
  }

  const orderId = db.transaction(() => {
    const invNum = nextInvoiceNo();
    const info = db
      .prepare(
        `INSERT INTO orders (order_no, invoice_no, customer_id, job_name, subtotal, is_express, express_percent,
          express_amount, promo_code, discount_amount, sst_percent, sst_amount, total,
          credit_applied, notes, wetransfer_link, delivery_method, delivery_address, needed_by)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        randomOrderNo(), `INV-${invNum}`, req.user.id, jobName, subtotal, isExpress ? 1 : 0,
        isExpress ? expressPct : 0, expressAmount, promo ? promo.code : '', discountAmount,
        sstPercent, sstAmount, total,
        creditApplied, String(req.body.notes || '').slice(0, 2000), wetransfer, method, address, neededBy
      );
    if (promo) db.prepare('UPDATE promo_codes SET used_count = used_count + 1 WHERE id = ?').run(promo.id);
    const id = info.lastInsertRowid;
    const insItem = db.prepare(
      `INSERT INTO order_items (order_id, product_id, product_name, unit, qty, unit_price, line_total)
       VALUES (?,?,?,?,?,?,?)`
    );
    for (const i of items) insItem.run(id, i.product.id, i.product.name, i.product.unit, i.qty, i.unitPrice, i.lineTotal);
    if (req.file) {
      db.prepare('INSERT INTO files (order_id, kind, stored_name, original_name, size) VALUES (?,?,?,?,?)').run(
        id, 'artwork', req.file.filename, req.file.originalname, req.file.size
      );
    }
    if (jobFile) {
      db.prepare('INSERT INTO job_files (order_id, stored_name, original_name, size) VALUES (?,?,?,?)').run(
        id, jobFile.filename, jobFile.originalname, jobFile.size
      );
    }
    if (jobDetails) db.prepare('UPDATE orders SET job_details = ? WHERE id = ?').run(jobDetails, id);
    if (creditApplied > 0) {
      db.prepare('INSERT INTO credits (customer_id, amount, order_id, note) VALUES (?,?,?,?)').run(
        req.user.id, -creditApplied, id, `Credit applied to ORD-${invNum}`
      );
    }
    logEvent(id, req.user, 'submitted', creditApplied > 0 ? `Store credit applied: ${V.rm(creditApplied)}` : '');
    return id;
  })();
  syncPaidStatus(orderId);

  flash(req, 'success', 'Order submitted! Your invoice has been generated. Now pay a 50% deposit or the full amount below and upload your bank receipt — orders with no payment are cancelled automatically after 3 hours.');
  res.redirect(`/orders/${orderId}`);
});

// ---------- customer: order detail ----------

function itemsCard(order, notesLabel) {
  const items = getItems(order.id);
  return `<div class="card"><h2>Items</h2><div class="table-wrap"><table class="table">
    <thead><tr><th>Product</th><th class="num">Unit Price</th><th class="num">Qty</th><th class="num">Subtotal</th></tr></thead>
    <tbody>${items
      .map(
        (i) => `<tr>
      <td data-label="Product">${V.esc(i.product_name)}</td>
      <td data-label="Unit Price" class="num">${V.rm(i.unit_price)} / ${V.esc(i.unit)}</td>
      <td data-label="Qty" class="num">${i.qty}</td>
      <td data-label="Subtotal" class="num">${V.rm(i.line_total)}</td></tr>`
      )
      .join('')}</tbody>
    <tfoot>
      <tr><td colspan="3" class="num total-label">Subtotal</td><td class="num">${V.rm(order.subtotal)}</td></tr>
      ${order.is_express ? `<tr><td colspan="3" class="num total-label">Rush Order Surcharge (${order.express_percent}%)</td><td class="num">${V.rm(order.express_amount)}</td></tr>` : ''}
      ${order.discount_amount > 0 ? `<tr><td colspan="3" class="num total-label">Promo Discount (${V.esc(order.promo_code)})</td><td class="num">- ${V.rm(order.discount_amount)}</td></tr>` : ''}
      ${order.sst_percent > 0 ? `<tr><td colspan="3" class="num total-label">SST (${order.sst_percent}%)</td><td class="num">${V.rm(order.sst_amount)}</td></tr>` : ''}
      <tr><td colspan="3" class="num total-label"><strong>Total</strong></td><td class="num"><strong>${V.rm(order.total)}</strong></td></tr>
    </tfoot>
  </table></div>
  ${order.notes ? `<p class="muted"><strong>${notesLabel}:</strong> ${V.esc(order.notes)}</p>` : ''}</div>`;
}

function artworkEditable(order) {
  if (order.status === 'needs_revision') return true;
  return PRE_CONFIRM.includes(order.status) && !getFiles(order.id, 'artwork').length && !order.wetransfer_link;
}
function artworkCard(order, { isAdmin }) {
  const artwork = getFiles(order.id, 'artwork');
  // Artwork is locked once provided. It can only be replaced when our team sends the order back for revision.
  const hasArt = artwork.length > 0 || !!order.wetransfer_link;
  const canEdit = !isAdmin && (order.status === 'needs_revision' || (PRE_CONFIRM.includes(order.status) && !hasArt));
  const jobFiles = db.prepare('SELECT * FROM job_files WHERE order_id = ? ORDER BY id').all(order.id);
  const jobBlock = jobFiles.length || order.job_details ? `
    <hr class="divider">
    <h2>Job Details</h2>
    ${jobFiles.length ? `<ul class="file-list">${jobFiles.map((f) => `<li><a href="/job-files/${f.id}">${V.esc(f.original_name)}</a> <span class="muted small">${(f.size / 1024).toFixed(1)} KB</span></li>`).join('')}</ul>` : ''}
    ${order.job_details ? `<pre class="job-details">${V.esc(order.job_details)}</pre>` : ''}` : '';
  return `
  <div class="card">
    <h2>Artwork</h2>
    ${artwork.length ? `<ul class="file-list">${artwork.map((f) => fileCard(f)).join('')}</ul>` : ''}
    ${order.wetransfer_link ? `<p>WeTransfer link: <a href="${V.esc(order.wetransfer_link)}" target="_blank" rel="noopener noreferrer">${V.esc(order.wetransfer_link)}</a></p>` : ''}
    ${!artwork.length && !order.wetransfer_link ? '<p class="muted">No artwork provided yet.</p>' : ''}
    ${!isAdmin && hasArt && !canEdit && PRE_CONFIRM.includes(order.status) ? '<p class="muted small">Artwork is locked once submitted. If it needs changing, contact us and we will send the order back for revision.</p>' : ''}
    ${canEdit ? `
    <details class="upload-details" ${order.status === 'needs_revision' ? 'open' : ''}>
      <summary>Upload / replace artwork</summary>
      <form method="post" action="/orders/${order.id}/artwork" enctype="multipart/form-data" class="stack">
        <label>Artwork zip file (max 500MB)
          <input type="file" name="artwork" accept=".zip" required>
        </label>
        <button class="btn btn-outline" type="submit">Upload Artwork Zip</button>
      </form>
      <div class="or-divider"><span>OR</span></div>
      <form method="post" action="/orders/${order.id}/wetransfer" class="stack">
        <label>WeTransfer link
          <input type="url" name="wetransfer_link" placeholder="https://we.tl/..." value="${V.esc(order.wetransfer_link)}" required>
        </label>
        <button class="btn btn-outline" type="submit">Save Link</button>
      </form>
    </details>` : ''}
    ${jobBlock}
  </div>`;
}

function paymentsCard(order, { isAdmin, top = false }) {
  const st = payState(order);
  const canPay = !isAdmin && PAYABLE.includes(order.status) && st.outstanding > 0.005;
  const depositOpen = st.halfDue > 0.005;
  return `
  <div class="card${top ? ' pay-top' : ''}" id="payment">
    <h2>${top ? 'Payment' : 'Payments'}${canPay && PRE_CONFIRM.includes(order.status) ? ' <span class="req-chip">Action needed</span>' : ''}</h2>
    ${paymentSummary(order)}
    ${canPay ? `
    <div class="pay-box">
      ${BANK_INFO}
      <form method="post" action="/orders/${order.id}/payment" enctype="multipart/form-data" class="stack pay-form">
        <div class="pay-options">
          ${depositOpen ? `
          <label class="pay-opt"><input type="radio" name="pay_option" value="half">
            <span class="pay-opt-body"><strong>50% Deposit</strong><span class="pay-amt">${V.rm(st.halfDue)}</span>
            <span class="muted small">Balance of ${V.rm(round2(st.outstanding - st.halfDue))} is paid before delivery</span></span></label>
          <label class="pay-opt"><input type="radio" name="pay_option" value="full" checked>
            <span class="pay-opt-body"><strong>100% Full Payment</strong><span class="pay-amt">${V.rm(st.outstanding)}</span>
            <span class="muted small">Nothing more to pay later</span></span></label>` : `
          <label class="pay-opt"><input type="radio" name="pay_option" value="full" checked>
            <span class="pay-opt-body"><strong>Remaining Balance</strong><span class="pay-amt">${V.rm(st.outstanding)}</span>
            <span class="muted small">Clears this order in full</span></span></label>`}
        </div>
        <div class="grid-fields">
          <label><span class="lbl">Receipt file (PDF or image, max 20MB) <span class="req-chip">Required</span></span>
            <input type="file" name="receipt" accept=".pdf,.jpg,.jpeg,.png,.webp" required>
          </label>
          <label>Bank reference number (optional)
            <input name="bank_ref" placeholder="e.g. CIMB ref no.">
          </label>
        </div>
        <button class="btn btn-primary" type="submit">Submit Payment for Verification</button>
      </form>
    </div>` : ''}
    ${!isAdmin && PAYABLE.includes(order.status) && st.pending > 0 && st.outstanding <= 0.005
      ? '<p class="small promo-ok"><strong>Thank you — your payment is with our team for verification.</strong></p>' : ''}
    ${paymentsList(order, { isAdmin })}
    ${isAdmin && order.status !== 'cancelled' && order.status !== 'delivered' && st.balance > 0 ? `
    <details class="upload-details">
      <summary>Record a payment manually (bank statement / cash)</summary>
      <form method="post" action="/admin/orders/${order.id}/payments" class="stack">
        <label>Amount (RM)
          <input name="amount" id="adm-pay-amount" type="number" step="0.01" min="0.01" required></label>
        <div class="quick-amts">
          ${st.halfDue > 0.005 ? `<button type="button" class="btn btn-ghost btn-sm" data-amt="${st.halfDue.toFixed(2)}">50% deposit &middot; ${V.rm(st.halfDue)}</button>` : ''}
          <button type="button" class="btn btn-ghost btn-sm" data-amt="${st.outstanding.toFixed(2)}">${st.halfDue > 0.005 ? '100% full' : 'Remaining balance'} &middot; ${V.rm(st.outstanding)}</button>
        </div>
        <label><span class="lbl">Bank reference / note <span class="req-chip">Required</span></span>
          <input name="bank_ref" required placeholder="e.g. CIMB statement ref, or CASH"></label>
        <button class="btn btn-outline" type="submit">Record Verified Payment</button>
      </form>
      <script>
        document.querySelectorAll('.quick-amts [data-amt]').forEach(b => b.addEventListener('click', () => {
          document.getElementById('adm-pay-amount').value = b.dataset.amt;
        }));
      </script>
    </details>` : ''}
  </div>`;
}

function refundBanner(order, { isAdmin }) {
  if (order.status !== 'cancelled') return '';
  const paid = paidFor(order);
  if (order.refund_status === 'refunded') {
    return `<div class="flash">Payment of ${V.rm(paid)} on this cancelled order was <strong>refunded</strong>${order.refund_ref ? ` (ref: ${V.esc(order.refund_ref)})` : ''} on ${V.esc(V.fmtDate(order.refund_resolved_at))}.${order.refund_note ? ' ' + V.esc(order.refund_note) : ''}</div>`;
  }
  if (order.refund_status === 'credited') {
    return `<div class="flash">Payment of ${V.rm(paid)} on this cancelled order was converted to <strong>store credit</strong> on ${V.esc(V.fmtDate(order.refund_resolved_at))}. It will be applied automatically on the next order.</div>`;
  }
  if (paid > 0) {
    return isAdmin
      ? `<div class="card verify-card">
          <h2>Resolve Customer Payment <span class="req-chip">Action needed</span></h2>
          <p>The customer has <strong>${V.rm(paid)}</strong> in verified payments/credit on this cancelled order. Choose how to resolve it:</p>
          <form method="post" action="/admin/orders/${order.id}/resolve-payment" class="stack">
            <div class="radio-row">
              <label class="check"><input type="radio" name="mode" value="credit" checked> Convert to store credit</label>
              <label class="check"><input type="radio" name="mode" value="refund"> Refunded by bank transfer</label>
            </div>
            <label>Bank transfer reference (required for refund)
              <input name="refund_ref" placeholder="e.g. CIMB transfer ref"></label>
            <label>Note (optional)<input name="note" maxlength="300"></label>
            <button class="btn btn-primary" type="submit">Resolve Payment</button>
          </form>
        </div>`
      : `<div class="flash err">This order was cancelled with ${V.rm(paid)} already paid. Our team will contact you to refund it or convert it to store credit — see Order Discussion below.</div>`;
  }
  return '';
}

app.get('/orders/:id', requireCustomer, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || order.customer_id !== req.user.id) return res.status(404).send('Order not found');
  // The payment section leads the page only while nothing at all has been paid; once a
  // payment is in, the order status matters more and payment moves to the bottom.
  const pst = payState(order);
  const payTop = PAYABLE.includes(order.status) && pst.outstanding > 0.005 && pst.paid + pst.pending <= 0.005;
  const hasReceipt = receiptable(order.id);
  const body = `
  <div class="page-head">
    <div><h1>Order ${V.esc(order.order_no)}</h1><p class="muted">${order.job_name ? `<strong>${V.esc(order.job_name)}</strong> &middot; ` : ''}Submitted ${V.esc(V.fmtDate(order.created_at))} &middot; Last update ${V.esc(V.fmtDate(order.updated_at || order.created_at))}</p></div>
    <div class="head-actions">
      ${V.statusBadge(order.status, order.partial)}
      ${order.status !== 'cancelled' ? `<a class="btn btn-primary" href="/orders/${order.id}/invoice" target="_blank">View Invoice</a>` : ''}
      ${hasReceipt ? `<a class="btn btn-outline" href="/orders/${order.id}/receipt" target="_blank">View Receipt</a>` : ''}
      <a class="btn btn-outline" href="/orders/new?reorder=${order.id}">Re-order</a>
    </div>
  </div>
  ${order.status === 'needs_revision' ? `
  <div class="card revision-card">
    <h2>Revision Requested <span class="req-chip">Action needed</span></h2>
    <p><strong>Our team found an issue with this order:</strong> ${V.esc(order.revision_reason)}</p>
    <p class="muted small">Fix the issue below (replace the artwork zip, update the WeTransfer link, or reply in the discussion), then resubmit the order for checking.</p>
    <form method="post" action="/orders/${order.id}/resubmit">
      <button class="btn btn-primary" type="submit">I have fixed it &mdash; Resubmit Order</button>
    </form>
  </div>` : ''}
  ${refundBanner(order, { isAdmin: false })}
  ${order.status === 'submitted' ? `
  <div class="flash err"><strong>Payment deadline:</strong> pay a 50% deposit or the full amount and upload your receipt within 3 hours of submission, or this order is cancelled automatically.</div>` : ''}
  ${payTop ? paymentsCard(order, { isAdmin: false, top: true }) : ''}
  <div class="card"><h2>Order Status</h2>${V.timeline(order)}</div>
  ${historySection(order)}
  <div class="grid-2">
    ${itemsCard(order, 'Notes')}
    ${deliveryCard(order, getFiles(order.id, 'delivery'))}
  </div>
  ${order.status !== 'cancelled' ? (payTop ? artworkCard(order, { isAdmin: false }) : `<div class="grid-2">
    ${artworkCard(order, { isAdmin: false })}
    ${paymentsCard(order, { isAdmin: false })}
  </div>`) : ''}`;
  render(req, res, { title: `Order ${order.order_no}`, user: req.user, body, active: 'orders' });
});

app.post('/orders/:id/artwork', requireCustomer, runUpload(uploadArtwork), (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || order.customer_id !== req.user.id) return res.status(404).send('Order not found');
  if (!artworkEditable(order)) {
    flash(req, 'error', 'Artwork is locked once submitted. It can only be replaced when we request a revision.');
    return res.redirect(`/orders/${order.id}`);
  }
  if (!req.file) {
    flash(req, 'error', 'No file selected.');
    return res.redirect(`/orders/${order.id}`);
  }
  db.prepare('INSERT INTO files (order_id, kind, stored_name, original_name, size) VALUES (?,?,?,?,?)').run(
    order.id, 'artwork', req.file.filename, req.file.originalname, req.file.size
  );
  touchOrder(order.id);
  flash(req, 'success', 'Artwork uploaded.');
  res.redirect(`/orders/${order.id}`);
});

app.post('/orders/:id/wetransfer', requireCustomer, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || order.customer_id !== req.user.id) return res.status(404).send('Order not found');
  if (!artworkEditable(order)) {
    flash(req, 'error', 'Artwork is locked once submitted. It can only be replaced when we request a revision.');
    return res.redirect(`/orders/${order.id}`);
  }
  const link = String(req.body.wetransfer_link || '').trim().slice(0, 500);
  if (!/^https?:\/\//i.test(link)) {
    flash(req, 'error', 'Please enter a valid link (must start with http:// or https://).');
    return res.redirect(`/orders/${order.id}`);
  }
  db.prepare('UPDATE orders SET wetransfer_link = ? WHERE id = ?').run(link, order.id);
  touchOrder(order.id);
  flash(req, 'success', 'WeTransfer link saved.');
  res.redirect(`/orders/${order.id}`);
});

// Customer submits a payment — a 50% deposit or the full/remaining amount — with the
// receipt; it goes to admin for verification. The amount is worked out by the server.
app.post('/orders/:id/payment', requireCustomer, runUpload(uploadReceipt), (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || order.customer_id !== req.user.id) return res.status(404).send('Order not found');
  const bad = (msg) => {
    if (req.file) fs.unlink(req.file.path, () => {});
    flash(req, 'error', msg);
    return res.redirect(`/orders/${order.id}`);
  };
  if (!PAYABLE.includes(order.status)) return bad('This order no longer accepts payments.');
  const st = payState(order);
  if (st.outstanding <= 0.005) {
    return bad(st.pending > 0
      ? 'Your payment is already with our team for verification — nothing more to pay right now.'
      : 'This order is already paid in full.');
  }
  const half = req.body.pay_option === 'half';
  if (half && st.halfDue <= 0.005) return bad('The 50% deposit is already covered. Please pay the remaining balance.');
  const amount = half ? st.halfDue : st.outstanding;
  const label = half ? '50% deposit' : st.halfDue > 0.005 ? '100% full payment' : 'Remaining balance';
  // Rule: a payment submission must include the receipt file as proof.
  if (!req.file) return bad('Please attach your bank receipt file.');
  const ref = String(req.body.bank_ref || '').trim().slice(0, 200);
  db.transaction(() => {
    const fInfo = db
      .prepare('INSERT INTO files (order_id, kind, stored_name, original_name, size) VALUES (?,?,?,?,?)')
      .run(order.id, 'receipt', req.file.filename, req.file.originalname, req.file.size);
    db.prepare(
      "INSERT INTO payments (order_id, amount, bank_ref, note, status, source, file_id) VALUES (?,?,?,?,'pending','customer',?)"
    ).run(order.id, amount, ref, label, fInfo.lastInsertRowid);
    logEvent(order.id, req.user, 'payment_submitted', `${label}: ${V.rm(amount)}${ref ? ' ref ' + ref : ''}`);
    syncPaidStatus(order.id);
  })();
  flash(req, 'success', `${label} of ${V.rm(amount)} submitted. Our team will verify it shortly.`);
  res.redirect(`/orders/${order.id}`);
});

// Customer resubmits after fixing a revision request.
app.post('/orders/:id/resubmit', requireCustomer, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order || order.customer_id !== req.user.id) return res.status(404).send('Order not found');
  if (order.status !== 'needs_revision') {
    flash(req, 'error', 'This order is not waiting for a revision.');
    return res.redirect(`/orders/${order.id}`);
  }
  db.prepare("UPDATE orders SET status = 'submitted' WHERE id = ?").run(order.id);
  syncPaidStatus(order.id);
  logEvent(order.id, req.user, 'resubmitted', '');
  flash(req, 'success', 'Order resubmitted. Our team will check it again.');
  res.redirect(`/orders/${order.id}`);
});

// Customers can no longer cancel orders themselves; only admin can cancel.
app.post('/orders/:id/cancel', requireCustomer, (req, res) => {
  flash(req, 'error', 'Orders can only be cancelled by our team. Please contact us.');
  res.redirect(`/orders/${req.params.id}`);
});

// ---------- quotations (instant, auto-priced) ----------

function getQuote(id) {
  return db
    .prepare(
      `SELECT q.*, u.name AS customer_name, u.company AS customer_company, u.phone AS customer_phone
       FROM quotes q JOIN users u ON u.id = q.customer_id WHERE q.id = ?`
    )
    .get(id);
}
function getQuoteItems(quoteId) {
  return db.prepare('SELECT * FROM quote_items WHERE quote_id = ?').all(quoteId);
}
const QSTATUS = {
  quoted: { label: 'Active Quotation', badge: 'badge-confirmed' },
  accepted: { label: 'Accepted', badge: 'badge-completed' },
  declined: { label: 'Declined', badge: 'badge-cancelled' },
};
// A quotation lapses exactly N days after it was generated (older rows fall back
// to the end of their valid-until day).
function quoteExpMs(q) {
  if (q.expires_at) return Date.parse(q.expires_at.replace(' ', 'T') + 'Z');
  if (q.valid_until) return Date.parse(q.valid_until + 'T23:59:59+08:00');
  return Infinity;
}
function quoteExpired(q) {
  return q.status === 'quoted' && Date.now() > quoteExpMs(q);
}
function fmtMs(ms) {
  return V.fmtDate(new Date(ms).toISOString().slice(0, 19).replace('T', ' '));
}
function qBadge(q) {
  if (quoteExpired(q)) return '<span class="badge badge-cancelled">Expired</span>';
  return `<span class="badge ${QSTATUS[q.status].badge}">${QSTATUS[q.status].label}</span>`;
}
function quotePieces(q) {
  return getQuoteItems(q.id).reduce((n, i) => n + (isAddOn(i.description) ? 0 : i.qty), 0);
}
// Time left on an active quotation, ticking down live.
function qCountdown(q) {
  if (q.status !== 'quoted') return '<span class="muted">&ndash;</span>';
  if (quoteExpired(q)) return `<span class="muted small">Expired ${V.esc(fmtMs(quoteExpMs(q)))}</span>`;
  return `<span class="countdown" data-exp="${quoteExpMs(q)}">&hellip;</span>`;
}

function quotesTable(quotes, admin) {
  if (!quotes.length) return '<div class="empty">No quotations yet.</div>';
  const base = admin ? '/admin/quotes/' : '/quotes/';
  return `<div class="table-wrap"><table class="table">
    <thead><tr><th>Quote #</th>${admin ? '<th>Customer</th>' : ''}<th>Date</th><th>Expires In</th><th class="num">Total</th><th>Status</th><th></th></tr></thead>
    <tbody>${quotes
      .map((q) => {
        const live = q.status === 'quoted' && !quoteExpired(q);
        return `<tr>
      <td data-label="Quote #"><a href="${base}${q.id}"><strong>${V.esc(q.quote_no)}</strong></a>
        <div class="muted small">${V.esc(q.job_name || q.title)}</div></td>
      ${admin ? `<td data-label="Customer">${V.esc(q.customer_company || q.customer_name)}</td>` : ''}
      <td data-label="Date">${V.esc(V.fmtDay(q.created_at))}</td>
      <td data-label="Expires In">${qCountdown(q)}</td>
      <td data-label="Total" class="num">${V.rm(q.total)}</td>
      <td data-label="Status">${qBadge(q)}</td>
      <td data-label="" class="row-actions"><div class="q-actions">
        <a class="btn btn-sm btn-outline" href="${base}${q.id}">View</a>
        ${admin ? (q.order_id ? `<a class="btn btn-sm btn-ghost" href="/admin/orders/${q.order_id}">Order</a>` : '') : `
        ${live ? `<a class="btn btn-sm btn-primary" href="/quotes/${q.id}#convert" title="Convert to new order">Convert</a>` : ''}
        ${q.order_id ? `<a class="btn btn-sm btn-ghost" href="/orders/${q.order_id}">View Order</a>` : `
        <form method="post" action="/quotes/${q.id}/delete" class="inline-form"
          onsubmit="return confirm('Delete quotation ${V.esc(q.quote_no)}? This cannot be undone.')">
          <button class="btn btn-sm btn-danger" type="submit">Delete</button></form>`}`}
      </div></td>
    </tr>`;
      })
      .join('')}</tbody></table></div>`;
}

function quoteItemsTable(q) {
  const items = getQuoteItems(q.id);
  return `<div class="table-wrap"><table class="table">
    <thead><tr><th>Description</th><th class="num">Unit Price</th><th class="num">Qty</th><th class="num">Subtotal</th></tr></thead>
    <tbody>${items
      .map(
        (i) => `<tr><td data-label="Description">${V.esc(i.description)}</td>
      <td data-label="Unit Price" class="num">${V.rm(i.unit_price)} / ${V.esc(i.unit)}</td>
      <td data-label="Qty" class="num">${i.qty}</td>
      <td data-label="Subtotal" class="num">${V.rm(i.line_total)}</td></tr>`
      )
      .join('')}</tbody>
    <tfoot>
      <tr><td colspan="3" class="num total-label">Subtotal</td><td class="num">${V.rm(q.subtotal)}</td></tr>
      ${q.sst_percent > 0 ? `<tr><td colspan="3" class="num total-label">SST (${q.sst_percent}%)</td><td class="num">${V.rm(q.sst_amount)}</td></tr>` : ''}
      <tr><td colspan="3" class="num total-label"><strong>Total</strong></td><td class="num"><strong>${V.rm(q.total)}</strong></td></tr>
    </tfoot>
  </table></div>`;
}

// Customer: list + instant quotation builder.
app.get('/quotes', requireCustomer, (req, res) => {
  const quotes = db
    .prepare(`SELECT q.*, u.name AS customer_name, u.company AS customer_company
              FROM quotes q JOIN users u ON u.id = q.customer_id
              WHERE q.customer_id = ? ORDER BY q.id DESC`)
    .all(req.user.id);
  const matrix = productMatrix(req.user.id);
  const sst = parseFloat(setting('sst_percent', '0'));
  const validDays = parseInt(setting('quote_valid_days', '7'), 10);
  const body = `
  <div class="page-head"><div><h1>Quotations</h1>
  <p class="muted">Get an instant quotation with your prices — no waiting. A quotation lapses automatically <strong>${validDays} days</strong> after it is generated; convert it into an order before the timer runs out to lock in the quoted prices.</p></div></div>
  <div class="card">
    <h2>Create Instant Quotation</h2>
    <form method="post" action="/quotes" id="quote-form">
      ${matrix.html}
      <div class="totals-box">
        <div><span>Total pieces</span><strong id="q-pieces">0 pcs</strong></div>
        <div><span>Subtotal</span><span id="q-subtotal">RM 0.00</span></div>
        ${sst > 0 ? `<div><span>SST (${sst}%)</span><span id="q-sst">RM 0.00</span></div>` : ''}
        <div class="totals-grand"><span>Quotation Total</span><strong id="q-total">RM 0.00</strong></div>
      </div>
      <div class="grid-fields" style="margin-top:0.9rem">
        <label>Job name (optional — carried into the order when you convert)
          <input name="job_name" maxlength="100" placeholder="e.g. Company Family Day Tees 2026">
        </label>
        <label>Notes on the quotation (optional)
          <input name="notes" maxlength="300" placeholder="e.g. for Q1 event budget approval">
        </label>
      </div>
      <button class="btn btn-primary btn-lg" type="submit" style="margin-top:0.9rem">Generate Quotation</button>
    </form>
  </div>
  <h2 class="section-title">My Quotations</h2>
  ${quotesTable(quotes, false)}
  <script>
    ${MATRIX_JS}
    const QPRICING = ${JSON.stringify(matrix.pricing)};
    const QSST = ${sst};
    const qform = document.getElementById('quote-form');
    function qRecalc() {
      const { subtotal, pieces } = mxCalc(qform, QPRICING);
      const sstAmt = subtotal * QSST / 100;
      document.getElementById('q-pieces').textContent = pieces.toLocaleString('en-MY') + ' pcs';
      document.getElementById('q-subtotal').textContent = mxFmt(subtotal);
      const es = document.getElementById('q-sst');
      if (es) es.textContent = mxFmt(sstAmt);
      document.getElementById('q-total').textContent = mxFmt(subtotal + sstAmt);
    }
    qform.addEventListener('input', qRecalc);
    qRecalc();
    qform.addEventListener('submit', (e) => {
      let any = false;
      qform.querySelectorAll('.qty-input').forEach(inp => {
        if (parseInt(inp.value || '0', 10) > 0) any = true;
      });
      if (!any) { e.preventDefault(); alert('Please enter a quantity for at least one product.'); }
    });
  </script>`;
  render(req, res, { title: 'Quotations', user: req.user, body, active: 'quotes' });
});

// Instant quotation: priced automatically from the customer's own prices and tiers.
app.post('/quotes', requireCustomer, (req, res) => {
  const products = db.prepare('SELECT * FROM products WHERE active = 1').all();
  const items = [];
  for (const p of products) {
    const qty = parseInt(req.body[`qty_${p.id}`] || '0', 10);
    if (qty > 0) {
      if (qty < p.moq) {
        flash(req, 'error', `Minimum order for ${p.name} is ${p.moq} ${p.unit}.`);
        return res.redirect('/quotes');
      }
      const unitPrice = priceFor(req.user.id, p.id, qty);
      if (unitPrice <= 0) {
        flash(req, 'error', `The price for ${p.name} has not been set yet. Please contact us.`);
        return res.redirect('/quotes');
      }
      items.push({ product: p, qty, unitPrice, lineTotal: round2(unitPrice * qty) });
    }
  }
  if (!items.length) {
    flash(req, 'error', 'Please enter a quantity for at least one product.');
    return res.redirect('/quotes');
  }
  const subtotal = round2(items.reduce((s, i) => s + i.lineTotal, 0));
  const sstPercent = parseFloat(setting('sst_percent', '0')) || 0;
  const sstAmount = round2((subtotal * sstPercent) / 100);
  const total = round2(subtotal + sstAmount);
  const validDays = Math.max(1, parseInt(setting('quote_valid_days', '7'), 10) || 7);
  const title = items.map((i) => `${i.qty} ${i.product.name}`).join(', ').slice(0, 150);

  const quoteId = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO quotes (quote_no, customer_id, title, job_name, notes, status, subtotal, sst_percent, sst_amount, total, valid_until, expires_at)
         VALUES (?,?,?,?,?,'quoted',?,?,?,?,?, datetime('now', ?))`
      )
      .run(
        nextQuoteNo(), req.user.id, title,
        String(req.body.job_name || '').trim().slice(0, 100),
        String(req.body.notes || '').trim().slice(0, 300),
        subtotal, sstPercent, sstAmount, total, klDatePlus(validDays), `+${validDays} days`
      );
    const id = info.lastInsertRowid;
    const ins = db.prepare(
      'INSERT INTO quote_items (quote_id, product_id, description, unit, qty, unit_price, line_total) VALUES (?,?,?,?,?,?,?)'
    );
    for (const i of items) ins.run(id, i.product.id, i.product.name, i.product.unit, i.qty, i.unitPrice, i.lineTotal);
    return id;
  })();

  flash(req, 'success', `Quotation generated: ${V.rm(total)}. It lapses automatically in ${validDays} days — convert it to an order before then.`);
  res.redirect(`/quotes/${quoteId}`);
});

app.get('/quotes/:id', requireCustomer, (req, res) => {
  const q = getQuote(req.params.id);
  if (!q || q.customer_id !== req.user.id) return res.status(404).send('Quote not found');
  const expired = quoteExpired(q);
  const pieces = quotePieces(q);
  const lead = earliestDate(pieces, false);
  const minDate = lead.date;
  const live = q.status === 'quoted' && !expired;
  const body = `
  <div class="page-head">
    <div><h1>Quotation ${V.esc(q.quote_no)}</h1><p class="muted">${q.job_name ? `<strong>${V.esc(q.job_name)}</strong> &middot; ` : ''}${V.esc(q.title)} &middot; ${V.esc(V.fmtDate(q.created_at))}</p></div>
    <div class="head-actions">${qBadge(q)}
      <a class="btn btn-primary" href="/quotes/${q.id}/doc" target="_blank">View / Print Quotation</a>
      ${q.order_id ? `<a class="btn btn-outline" href="/orders/${q.order_id}">View Order</a>` : ''}</div>
  </div>
  <div class="card">
    <h2>Quotation</h2>
    ${quoteItemsTable(q)}
    ${q.notes ? `<p class="muted"><strong>Notes:</strong> ${V.esc(q.notes)}</p>` : ''}
    ${live ? `<div class="expiry-bar">&#9203; This quotation lapses in <span class="countdown" data-exp="${quoteExpMs(q)}">&hellip;</span>
      <span class="muted small">(${V.esc(fmtMs(quoteExpMs(q)))}) &mdash; convert it to an order before then to keep these prices.</span></div>`
      : `<p class="small">${q.status === 'quoted' ? `<strong class="unpaid">Expired on ${V.esc(fmtMs(quoteExpMs(q)))}. Generate a new quotation for current prices.</strong>` : `Valid until <strong>${V.esc(fmtMs(quoteExpMs(q)))}</strong>`}</p>`}
    ${q.status === 'declined' && q.decline_reason ? `<p class="muted"><strong>Declined:</strong> ${V.esc(q.decline_reason)}</p>` : ''}
  </div>
  ${live ? `
  <div class="card verify-card" id="convert">
    <h2>Convert to New Order</h2>
    <p class="muted small">This places a real order at the quoted prices and generates the invoice. Artwork is required, same as a normal order.</p>
    <form method="post" action="/quotes/${q.id}/accept" enctype="multipart/form-data" class="stack">
      <label><span class="lbl">Job name <span class="req-chip">Required</span></span>
        <input name="job_name" required maxlength="100" value="${V.esc(q.job_name || '')}" placeholder="e.g. Company Family Day Tees 2026">
      </label>
      <label>Artwork zip file (max 500MB)
        <input type="file" name="artwork" accept=".zip">
      </label>
      <div class="or-divider"><span>OR</span></div>
      <label>WeTransfer link
        <input type="url" name="wetransfer_link" placeholder="https://we.tl/...">
      </label>
      <h3 class="sub-h" style="margin-bottom:0">Job Details <span class="muted small" style="font-weight:400">(optional)</span></h3>
      <p class="muted small" style="margin:0">Size breakdown, names &amp; numbers, colours and so on. Upload a file (Excel, PDF, Word, text, image ...) <strong>or</strong> paste the details.</p>
      <div class="grid-fields jd-grid">
        <label>Job details file<input type="file" name="job_file"></label>
        <label>OR paste the details here<textarea name="job_details" rows="4" maxlength="20000" placeholder="e.g.&#10;S - 10&#10;M - 25"></textarea></label>
      </div>
      <div class="radio-row">
        <label class="check"><input type="radio" name="delivery_method" value="pickup" checked> Self Pickup</label>
        <label class="check"><input type="radio" name="delivery_method" value="courier"> Courier Delivery</label>
      </div>
      <label>Delivery address (required for courier)
        <textarea name="delivery_address" rows="2" placeholder="Full delivery address including postcode">${V.esc(req.user.address || '')}</textarea>
      </label>
      <div class="dp-field"><span class="dp-label">Needed by date <span class="req-chip">Required</span></span>
        <div class="dp" data-min="${minDate}">
          <input type="hidden" name="needed_by">
          <button type="button" class="dp-btn">Select date</button>
          <div class="dp-pop" hidden></div>
        </div>
      </div>
      <p class="muted small">Tap to open the calendar. Greyed-out dates are not available for this quantity; we are closed on Sundays.</p>
      <button class="btn btn-primary btn-lg" type="submit">Place Order at Quoted Price (${V.rm(q.total)}) &amp; Go to Payment</button>
    </form>
  </div>` : ''}
  <div class="head-actions" style="margin-top:0.4rem">
    ${expired ? `<a class="btn btn-primary" href="/quotes">Generate a New Quotation</a>` : ''}
    ${!q.order_id ? `<form method="post" action="/quotes/${q.id}/delete" class="inline-form"
      onsubmit="return confirm('Delete quotation ${V.esc(q.quote_no)}? This cannot be undone.')">
      <button class="btn btn-danger" type="submit">Delete Quotation</button></form>` : ''}
  </div>`;
  render(req, res, { title: `Quotation ${q.quote_no}`, user: req.user, body, active: 'quotes' });
});

// Printable quotation document.
app.get(['/quotes/:id/doc', '/admin/quotes/:id/doc'], (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  const q = getQuote(req.params.id);
  if (!q) return res.status(404).send('Quote not found');
  if (user.role !== 'admin' && q.customer_id !== user.id) return res.status(404).send('Quote not found');
  const items = getQuoteItems(q.id);
  const customerLabel = q.customer_company || q.customer_name;
  const pdfName = `${q.quote_no} - ${q.job_name || customerLabel}`;
  res.send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${V.esc(pdfName)}</title>
<link rel="stylesheet" href="/style.css">
<script src="https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js"></script>
</head>
<body class="invoice-body">
<div class="invoice-actions no-print">
  <a class="btn btn-ghost" href="${user.role === 'admin' ? `/admin/quotes/${q.id}` : `/quotes/${q.id}`}">&larr; Back to Quotation</a>
  <button class="btn btn-primary" onclick="downloadPDF()">Download PDF</button>
  <button class="btn btn-outline" onclick="window.print()">Print</button>
</div>
<div class="invoice-sheet">
  <header class="inv-head">
    <div>
      <div class="inv-brand"><img class="doc-logo" src="/logo.webp" alt="Aramega"> Aramega Textile Sdn Bhd</div>
      <div class="muted small">Order Portal Quotation</div>
    </div>
    <div class="inv-title">
      <h1>QUOTATION</h1>
      <table class="inv-meta">
        <tr><td>Quotation No</td><td><strong>${V.esc(q.quote_no)}</strong></td></tr>
        ${q.job_name ? `<tr><td>Job</td><td>${V.esc(q.job_name)}</td></tr>` : ''}
        <tr><td>Date</td><td>${V.esc(V.fmtDate(q.created_at))}</td></tr>
        <tr><td>Valid Until</td><td><strong>${V.esc(fmtMs(quoteExpMs(q)))}</strong></td></tr>
      </table>
    </div>
  </header>
  <section class="inv-billto">
    <h3>Prepared For</h3>
    <p><strong>${V.esc(customerLabel)}</strong><br>
    ${V.esc(q.customer_name)}${q.customer_phone ? '<br>' + V.esc(q.customer_phone) : ''}</p>
  </section>
  <table class="table inv-items">
    <thead><tr><th>#</th><th>Description</th><th class="num">Unit Price</th><th class="num">Qty</th><th class="num">Amount</th></tr></thead>
    <tbody>
    ${items
      .map(
        (i, idx) => `<tr><td>${idx + 1}</td><td>${V.esc(i.description)}</td>
        <td class="num">${V.rm(i.unit_price)} / ${V.esc(i.unit)}</td><td class="num">${i.qty}</td>
        <td class="num">${V.rm(i.line_total)}</td></tr>`
      )
      .join('')}
    </tbody>
    <tfoot>
      <tr><td colspan="4" class="num total-label">Subtotal</td><td class="num">${V.rm(q.subtotal)}</td></tr>
      ${q.sst_percent > 0 ? `<tr><td colspan="4" class="num total-label">SST (${q.sst_percent}%)</td><td class="num">${V.rm(q.sst_amount)}</td></tr>` : ''}
      <tr><td colspan="4" class="num total-label"><strong>TOTAL</strong></td><td class="num inv-total"><strong>${V.rm(q.total)}</strong></td></tr>
    </tfoot>
  </table>
  <section class="inv-payinfo">
    <h3>Terms</h3>
    <p class="small">This quotation is valid until ${V.esc(fmtMs(quoteExpMs(q)))} and lapses automatically after that. Prices include your account pricing and bulk discounts.
    To proceed, convert this quotation to an order in the portal — a 50% deposit or full payment is required before production starts.</p>
    <p style="margin-top:0.5rem">Bank Name: CIMB<br>Beneficiary Name: Aramega Textile Sdn Bhd<br>Account Number: 8605494198</p>
  </section>
</div>
<script>
  function downloadPDF() {
    if (typeof html2pdf === 'undefined') { window.print(); return; }
    html2pdf().set({
      margin: [8, 8, 10, 8],
      filename: ${JSON.stringify(pdfName)} + '.pdf',
      image: { type: 'jpeg', quality: 0.96 },
      html2canvas: { scale: 2, useCORS: true },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
    }).from(document.querySelector('.invoice-sheet')).save();
  }
  if (new URLSearchParams(location.search).get('download') === '1') {
    window.addEventListener('load', () => setTimeout(downloadPDF, 300));
  }
</script>
</body>
</html>`);
});

// Accept a quotation: becomes a real order at the quoted prices. Artwork is required.
app.post('/quotes/:id/accept', requireCustomer, runUpload(uploadOrderFiles), (req, res) => {
  const jobFile = req.files && req.files.job_file ? req.files.job_file[0] : null;
  req.file = req.files && req.files.artwork ? req.files.artwork[0] : null;
  const jobDetails = String(req.body.job_details || '').trim().slice(0, 20000);
  const q = getQuote(req.params.id);
  const bad = (msg) => {
    if (req.file) fs.unlink(req.file.path, () => {});
    if (jobFile) fs.unlink(jobFile.path, () => {});
    if (!q) return res.status(404).send('Quote not found');
    flash(req, 'error', msg);
    return res.redirect(`/quotes/${q.id}`);
  };
  if (!q || q.customer_id !== req.user.id) {
    if (req.file) fs.unlink(req.file.path, () => {});
    if (jobFile) fs.unlink(jobFile.path, () => {});
    return res.status(404).send('Quote not found');
  }
  // Rule: only an active, unexpired quotation can be converted, and only once.
  if (q.status !== 'quoted') return bad('This quotation has already been decided.');
  if (quoteExpired(q)) return bad('This quotation has expired. Generate a new one for current prices.');
  const jobName = String(req.body.job_name || '').trim().slice(0, 100);
  if (!jobName) return bad('Please give this order a job name.');
  // Rule: artwork is mandatory, same as a normal order — either file or link, never both.
  const wetransfer = String(req.body.wetransfer_link || '').trim().slice(0, 500);
  if (!req.file && !wetransfer) return bad('Artwork is required: upload a .zip file or paste a WeTransfer link.');
  if (req.file && wetransfer) return bad('Provide EITHER the artwork zip file OR the WeTransfer link — not both.');
  if (wetransfer && !/^https?:\/\//i.test(wetransfer)) return bad('The WeTransfer link must start with http:// or https://.');
  const method = req.body.delivery_method === 'courier' ? 'courier' : 'pickup';
  const address = String(req.body.delivery_address || '').trim().slice(0, 500);
  if (method === 'courier' && !address) return bad('Delivery address is required for courier delivery.');
  const minDate = earliestDate(quotePieces(q), false).date;
  const neededBy = String(req.body.needed_by || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(neededBy) || neededBy < minDate) {
    return bad(`Please choose a needed-by date of ${fmtDay(minDate)} or later.`);
  }
  if (isSunday(neededBy)) return bad('We are closed on Sundays. Please choose another needed-by date.');

  const orderId = db.transaction(() => {
    const invNum = nextInvoiceNo();
    const info = db
      .prepare(
        `INSERT INTO orders (order_no, invoice_no, customer_id, job_name, subtotal, sst_percent, sst_amount, total,
          notes, wetransfer_link, delivery_method, delivery_address, needed_by, quote_id)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        randomOrderNo(), `INV-${invNum}`, req.user.id, jobName, q.subtotal, q.sst_percent, q.sst_amount, q.total,
        `From quotation ${q.quote_no}`, wetransfer, method, address, neededBy, q.id
      );
    const id = info.lastInsertRowid;
    const insItem = db.prepare(
      `INSERT INTO order_items (order_id, product_id, product_name, unit, qty, unit_price, line_total)
       VALUES (?,?,?,?,?,?,?)`
    );
    for (const i of getQuoteItems(q.id)) insItem.run(id, i.product_id, i.description, i.unit, i.qty, i.unit_price, i.line_total);
    if (req.file) {
      db.prepare('INSERT INTO files (order_id, kind, stored_name, original_name, size) VALUES (?,?,?,?,?)').run(
        id, 'artwork', req.file.filename, req.file.originalname, req.file.size
      );
    }
    if (jobFile) {
      db.prepare('INSERT INTO job_files (order_id, stored_name, original_name, size) VALUES (?,?,?,?)').run(
        id, jobFile.filename, jobFile.originalname, jobFile.size
      );
    }
    if (jobDetails) db.prepare('UPDATE orders SET job_details = ? WHERE id = ?').run(jobDetails, id);
    db.prepare("UPDATE quotes SET status = 'accepted', decided_at = datetime('now'), order_id = ? WHERE id = ?")
      .run(id, q.id);
    logEvent(id, req.user, 'submitted', `Created from quotation ${q.quote_no} at the quoted prices`);
    return id;
  })();

  flash(req, 'success', 'Order placed at the quoted prices! Your invoice has been generated. Now pay a 50% deposit or the full amount below and upload your bank receipt — orders with no payment are cancelled automatically after 3 hours.');
  res.redirect(`/orders/${orderId}`);
});

app.post('/quotes/:id/decline', requireCustomer, (req, res) => {
  const q = getQuote(req.params.id);
  if (!q || q.customer_id !== req.user.id) return res.status(404).send('Quote not found');
  if (q.status !== 'quoted') {
    flash(req, 'error', 'This quotation has already been decided.');
    return res.redirect(`/quotes/${q.id}`);
  }
  db.prepare("UPDATE quotes SET status = 'declined', decline_reason = ?, decided_at = datetime('now') WHERE id = ?")
    .run(String(req.body.reason || '').trim().slice(0, 300), q.id);
  flash(req, 'success', 'Quotation declined. You can generate a new one any time.');
  res.redirect(`/quotes/${q.id}`);
});

// Customers can delete any quotation that has not become an order.
app.post('/quotes/:id/delete', requireCustomer, (req, res) => {
  const q = getQuote(req.params.id);
  if (!q || q.customer_id !== req.user.id) return res.status(404).send('Quote not found');
  if (q.order_id || q.status === 'accepted') {
    flash(req, 'error', 'This quotation has already been converted into an order and cannot be deleted.');
    return res.redirect(`/quotes/${q.id}`);
  }
  db.transaction(() => {
    db.prepare('DELETE FROM quote_items WHERE quote_id = ?').run(q.id);
    db.prepare('DELETE FROM files WHERE quote_id = ?').run(q.id);
    db.prepare('DELETE FROM quotes WHERE id = ?').run(q.id);
  })();
  flash(req, 'success', `Quotation ${q.quote_no} deleted.`);
  res.redirect('/quotes');
});

// ---- admin: quotations are read-only (they are system-generated) ----

app.get('/admin/quotes', requireAdmin, (req, res) => {
  const filter = String(req.query.status || '');
  const valid = Object.keys(QSTATUS).includes(filter);
  const quotes = db
    .prepare(
      `SELECT q.*, u.name AS customer_name, u.company AS customer_company
       FROM quotes q JOIN users u ON u.id = q.customer_id
       ${valid ? 'WHERE q.status = ?' : ''} ORDER BY q.id DESC`
    )
    .all(...(valid ? [filter] : []));
  // "Expired" is derived from the timer, so it gets its own tab on top of the stored statuses.
  const everything = db.prepare('SELECT * FROM quotes').all();
  const bucket = (x) => (quoteExpired(x) ? 'expired' : x.status);
  const counts = {};
  for (const x of everything) counts[bucket(x)] = (counts[bucket(x)] || 0) + 1;
  const wantExpired = filter === 'expired';
  const shown = wantExpired ? quotes.filter((x) => quoteExpired(x))
    : filter === 'quoted' ? quotes.filter((x) => !quoteExpired(x)) : quotes;
  const TABS = [['quoted', 'Active'], ['expired', 'Expired'], ['accepted', 'Converted to Order'], ['declined', 'Declined']];
  const tabs = `<div class="tabs">
    <a href="/admin/quotes" class="${!valid && !wantExpired ? 'active' : ''}">All (${everything.length})</a>
    ${TABS.filter(([k]) => k !== 'declined' || counts.declined).map(
      ([k, label]) => `<a href="/admin/quotes?status=${k}" class="${filter === k ? 'active' : ''}">${label} (${counts[k] || 0})</a>`
    ).join('')}
  </div>`;
  const body = `
  <div class="page-head"><div><h1>Quotations</h1>
  <p class="muted">Auto-generated by customers at their account prices. Each one lapses automatically ${V.esc(setting('quote_valid_days', '7'))} days after it is generated (change this under Customers &amp; Pricing &rarr; Portal Settings); customers can convert it into an order before then, or delete it.</p></div></div>
  ${tabs}
  ${quotesTable(shown, true)}`;
  render(req, res, { title: 'Admin - Quotations', user: req.user, body, active: 'quotes' });
});

app.get('/admin/quotes/:id', requireAdmin, (req, res) => {
  const q = getQuote(req.params.id);
  if (!q) return res.status(404).send('Quote not found');
  const body = `
  <div class="page-head">
    <div><h1>Quotation ${V.esc(q.quote_no)}</h1>
      <p class="muted">${V.esc(q.customer_company || q.customer_name)} (${V.esc(q.customer_name)}) &middot; ${V.esc(V.fmtDate(q.created_at))}</p></div>
    <div class="head-actions">${qBadge(q)}
      <a class="btn btn-outline" href="/admin/quotes/${q.id}/doc" target="_blank">View / Print</a>
      ${q.order_id ? `<a class="btn btn-primary" href="/admin/orders/${q.order_id}">View Order</a>` : ''}</div>
  </div>
  <div class="card">
    <h2>Quotation (auto-generated at the customer's prices)</h2>
    ${quoteItemsTable(q)}
    ${q.notes ? `<p class="muted"><strong>Customer notes:</strong> ${V.esc(q.notes)}</p>` : ''}
    <p class="small">${q.status === 'quoted' && !quoteExpired(q)
      ? `Lapses in <span class="countdown" data-exp="${quoteExpMs(q)}">&hellip;</span> <span class="muted">(${V.esc(fmtMs(quoteExpMs(q)))})</span>`
      : `${quoteExpired(q) ? 'Expired' : 'Valid until'} <strong>${V.esc(fmtMs(quoteExpMs(q)))}</strong>.`}</p>
    ${q.decline_reason ? `<p class="muted"><strong>Customer's decline reason:</strong> ${V.esc(q.decline_reason)}</p>` : ''}
  </div>`;
  render(req, res, { title: `Admin - ${q.quote_no}`, user: req.user, body, active: 'quotes' });
});

// ---------- invoice (customer owner or admin) ----------

app.get(['/orders/:id/invoice', '/admin/orders/:id/invoice'], (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  if (user.role !== 'admin' && order.customer_id !== user.id) return res.status(404).send('Order not found');
  const items = getItems(order.id);
  const paid = paidFor(order);
  const balance = round2(order.total - paid);
  const customerLabel = order.customer_company || order.customer_name;
  const pdfName = `${order.invoice_no} - ${order.job_name || customerLabel}`;
  const isPaid = balance <= 0 && paid > 0;
  res.send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${V.esc(pdfName)}</title>
<link rel="stylesheet" href="/style.css">
<script src="https://cdnjs.cloudflare.com/ajax/libs/html2pdf.js/0.10.1/html2pdf.bundle.min.js"></script>
</head>
<body class="invoice-body">
<div class="invoice-actions no-print">
  <a class="btn btn-ghost" href="${user.role === 'admin' ? `/admin/orders/${order.id}` : `/orders/${order.id}`}">&larr; Back to Order</a>
  <button class="btn btn-primary" onclick="downloadPDF()">Download PDF</button>
  <button class="btn btn-outline" onclick="window.print()">Print</button>
</div>
<div class="invoice-sheet">
  ${isPaid ? `<div class="paid-strip">PAID &mdash; payment received in full</div>
  <div class="paid-stamp" aria-hidden="true"><span>PAID</span></div>` : ''}
  <header class="inv-head">
    <div>
      <div class="inv-brand"><img class="doc-logo" src="/logo.webp" alt="Aramega"> Aramega Textile Sdn Bhd</div>
      <div class="muted small">Order Portal Invoice</div>
    </div>
    <div class="inv-title">
      <h1>INVOICE</h1>
      <table class="inv-meta">
        <tr><td>Invoice No</td><td><strong>${V.esc(order.invoice_no)}</strong></td></tr>
        <tr><td>Order No</td><td>${V.esc(order.order_no)}</td></tr>
        ${order.job_name ? `<tr><td>Job</td><td>${V.esc(order.job_name)}</td></tr>` : ''}
        <tr><td>Date</td><td>${V.esc(V.fmtDate(order.created_at))}</td></tr>
        <tr><td>Needed by</td><td>${V.esc(fmtDay(order.needed_by))}</td></tr>
        <tr><td>Delivery</td><td>${order.delivery_method === 'courier' ? 'Courier' : 'Self Pickup'}</td></tr>
        <tr><td>Status</td><td>${balance <= 0 ? '<strong class="paid">PAID IN FULL</strong>' : paid > 0 ? `<strong class="unpaid">PARTIALLY PAID (${V.rm(paid)})</strong>` : '<strong class="unpaid">AWAITING PAYMENT</strong>'}</td></tr>
      </table>
    </div>
  </header>
  <section class="inv-billto">
    <h3>Bill To</h3>
    <p><strong>${V.esc(customerLabel)}</strong><br>
    ${V.esc(order.customer_name)}${order.customer_phone ? '<br>' + V.esc(order.customer_phone) : ''}
    ${order.delivery_method === 'courier' && order.delivery_address ? '<br>' + V.esc(order.delivery_address) : ''}</p>
  </section>
  <table class="table inv-items">
    <thead><tr><th>#</th><th>Description</th><th class="num">Unit Price</th><th class="num">Qty</th><th class="num">Amount</th></tr></thead>
    <tbody>
    ${items
      .map(
        (i, idx) => `<tr><td>${idx + 1}</td><td>${V.esc(i.product_name)}</td>
        <td class="num">${V.rm(i.unit_price)} / ${V.esc(i.unit)}</td><td class="num">${i.qty}</td>
        <td class="num">${V.rm(i.line_total)}</td></tr>`
      )
      .join('')}
    </tbody>
    <tfoot>
      <tr><td colspan="4" class="num total-label">Subtotal</td><td class="num">${V.rm(order.subtotal)}</td></tr>
      ${order.is_express ? `<tr><td colspan="4" class="num total-label">Rush Order Surcharge (${order.express_percent}%)</td><td class="num">${V.rm(order.express_amount)}</td></tr>` : ''}
      ${order.discount_amount > 0 ? `<tr><td colspan="4" class="num total-label">Promo Discount (${V.esc(order.promo_code)})</td><td class="num">- ${V.rm(order.discount_amount)}</td></tr>` : ''}
      ${order.sst_percent > 0 ? `<tr><td colspan="4" class="num total-label">SST (${order.sst_percent}%)</td><td class="num">${V.rm(order.sst_amount)}</td></tr>` : ''}
      <tr><td colspan="4" class="num total-label"><strong>TOTAL</strong></td><td class="num inv-total"><strong>${V.rm(order.total)}</strong></td></tr>
      ${order.credit_applied > 0 ? `<tr><td colspan="4" class="num total-label">Store Credit Applied</td><td class="num">- ${V.rm(order.credit_applied)}</td></tr>` : ''}
      ${paid > 0 ? `<tr><td colspan="4" class="num total-label">Paid</td><td class="num">${V.rm(paid)}</td></tr>
      <tr><td colspan="4" class="num total-label"><strong>BALANCE DUE</strong></td><td class="num inv-total"><strong>${V.rm(Math.max(balance, 0))}</strong></td></tr>` : ''}
    </tfoot>
  </table>
  <section class="inv-payinfo">
    <h3>Payment Info:</h3>
    <p>Bank Name: CIMB<br>
    Beneficiary Name: Aramega Textile Sdn Bhd<br>
    Account Number: 8605494198</p>
    <p class="muted small">A 50% deposit or full payment is required to confirm the order and start production, and must be submitted within 3 hours of order submission or the order is cancelled automatically. Any balance is payable before delivery. Please upload your bank receipt on the order page after making payment.</p>
  </section>
</div>
<script>
  function downloadPDF() {
    if (typeof html2pdf === 'undefined') { window.print(); return; }
    html2pdf().set({
      margin: [8, 8, 10, 8],
      filename: ${JSON.stringify(pdfName)} + '.pdf',
      image: { type: 'jpeg', quality: 0.96 },
      html2canvas: { scale: 2, useCORS: true },
      jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
    }).from(document.querySelector('.invoice-sheet')).save();
  }
  if (new URLSearchParams(location.search).get('download') === '1') {
    window.addEventListener('load', () => setTimeout(downloadPDF, 300));
  }
</script>
</body>
</html>`);
});

// ---------- file download (owner or admin) ----------

app.get('/job-files/:id', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  const f = db.prepare('SELECT * FROM job_files WHERE id = ?').get(req.params.id);
  const owner = f ? getOrder(f.order_id) : null;
  if (!f || !owner || (user.role !== 'admin' && owner.customer_id !== user.id)) return res.status(404).send('File not found');
  res.download(path.join(UPLOAD_DIR, f.stored_name), f.original_name);
});

app.get('/files/:id', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  const f = db.prepare('SELECT * FROM files WHERE id = ?').get(req.params.id);
  if (!f) return res.status(404).send('File not found');
  if (user.role !== 'admin') {
    const owner = f.order_id
      ? getOrder(f.order_id)
      : f.quote_id
        ? db.prepare('SELECT customer_id FROM quotes WHERE id = ?').get(f.quote_id)
        : null;
    if (!owner || owner.customer_id !== user.id) return res.status(404).send('File not found');
  }
  res.download(path.join(UPLOAD_DIR, f.stored_name), f.original_name);
});

// Artwork template download (any logged-in user).
app.get('/products/:id/template', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.redirect('/login');
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p || !p.template_stored) return res.status(404).send('No template for this product');
  res.download(path.join(UPLOAD_DIR, p.template_stored), p.template_name || 'template');
});

// ---------- admin: orders ----------

app.get('/admin', requireAdmin, (req, res) => {
  sweepUnpaidOrders();
  const filter = String(req.query.status || '');
  const q = String(req.query.q || '').trim();
  const allStatuses = ['submitted', 'paid', 'needs_revision', 'confirmed', 'completed', 'delivered', 'cancelled'];
  const valid = allStatuses.includes(filter);
  const where = [];
  const params = [];
  if (valid) { where.push('o.status = ?'); params.push(filter); }
  if (q) {
    where.push('(o.order_no LIKE ? OR o.invoice_no LIKE ? OR u.name LIKE ? OR u.company LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  const orders = db
    .prepare(
      `SELECT o.*, u.name AS customer_name, u.company AS customer_company, ${QTY_SQL}
       FROM orders o JOIN users u ON u.id = o.customer_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY o.id DESC`
    )
    .all(...params);
  const pendingPayments = db
    .prepare("SELECT order_id, COUNT(*) AS n FROM payments WHERE status = 'pending' GROUP BY order_id")
    .all();
  const pendingByOrder = Object.fromEntries(pendingPayments.map((p) => [p.order_id, p.n]));
  for (const o of orders) {
    if (pendingByOrder[o.id]) o.action_note = `${pendingByOrder[o.id]} payment(s) to verify`;
    else if (o.status === 'cancelled' && o.refund_status === '' && paidFor(o) > 0) o.action_note = 'Payment to resolve';
    else if (o.status === 'paid') o.action_note = 'Ready to check & confirm';
    else if (o.status === 'submitted') o.action_note = 'Waiting for customer payment';
    else if (['confirmed', 'completed'].includes(o.status) && round2(o.total - paidFor(o)) > 0) {
      o.action_note = `Balance ${V.rm(round2(o.total - paidFor(o)))} due before delivery`;
    }
  }

  const counts = {};
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all()) counts[r.status] = r.n;
  const totalCount = Object.values(counts).reduce((a, b) => a + b, 0);
  const sales = db.prepare("SELECT COALESCE(SUM(total),0) AS s FROM orders WHERE status != 'cancelled'").get().s;
  const active = db.prepare("SELECT * FROM orders WHERE status != 'cancelled'").all();
  const unpaidTotal = round2(active.reduce((n, o) => n + Math.max(round2(o.total - paidFor(o)), 0), 0));
  const partialCount = active.filter((o) => { const p = paidFor(o); return (p > 0.005 && o.total - p > 0.005) || isPartial(o); }).length;
  const unverified = (counts.paid || 0) + (counts.needs_revision || 0);
  const pendingPayCount = db.prepare("SELECT COUNT(*) AS n FROM payments WHERE status = 'pending'").get().n;
  const toResolve = db
    .prepare("SELECT COUNT(*) AS n FROM orders WHERE status = 'cancelled' AND refund_status = ''")
    .all()
    .reduce((s, r) => s + r.n, 0);

  const quoteRequests = db.prepare("SELECT * FROM quotes WHERE status = 'quoted'").all()
    .filter((x) => !quoteExpired(x)).length;
  const stats = `<div class="stat-row">
    <div class="stat-card"><a href="/admin?status=submitted" class="stat-link"><span class="stat-num">${counts.submitted || 0}</span><span class="stat-label">Awaiting customer payment</span></a></div>
    <div class="stat-card"><a href="/admin?status=paid" class="stat-link"><span class="stat-num">${unverified}</span><span class="stat-label">Paid — to check &amp; confirm</span></a></div>
    <div class="stat-card"><span class="stat-num">${pendingPayCount}</span><span class="stat-label">Payments to verify</span></div>
    <div class="stat-card"><a href="/admin/quotes?status=quoted" class="stat-link"><span class="stat-num">${quoteRequests}</span><span class="stat-label">Active quotations</span></a></div>
    <div class="stat-card"><span class="stat-num">${counts.confirmed || 0}</span><span class="stat-label">In production</span></div>
    <div class="stat-card"><span class="stat-num">${counts.completed || 0}</span><span class="stat-label">Ready / to deliver</span></div>
    <div class="stat-card"><span class="stat-num">${partialCount}</span><span class="stat-label">Partially paid orders</span></div>
    <div class="stat-card"><span class="stat-num">${V.rm(unpaidTotal)}</span><span class="stat-label">Balance unpaid</span></div>
    <div class="stat-card"><span class="stat-num">${V.rm(sales)}</span><span class="stat-label">Total order value</span></div>
  </div>`;

  const tabs = `<div class="tabs">
    <a href="/admin" class="${!valid && !q ? 'active' : ''}">All (${totalCount})</a>
    ${allStatuses.map(
      (s) => `<a href="/admin?status=${s}" class="${filter === s ? 'active' : ''}">${V.esc(V.STATUS[s].label)} (${counts[s] || 0})</a>`
    ).join('')}
  </div>
  <form method="get" action="/admin" class="search-form">
    ${valid ? `<input type="hidden" name="status" value="${V.esc(filter)}">` : ''}
    <input name="q" value="${V.esc(q)}" placeholder="Search order no, invoice no or customer...">
    <button class="btn btn-outline" type="submit">Search</button>
    ${q ? `<a class="btn btn-ghost" href="/admin">Clear</a>` : ''}
    <a class="btn btn-ghost" href="/admin/export.csv">Export CSV</a>
  </form>`;
  const body = `
  <div class="page-head"><div><h1>All Orders</h1><p class="muted">Review, verify and update customer orders.</p></div></div>
  ${stats}
  ${tabs}
  ${V.ordersTable(decorate(orders), { adminView: true, payments: true })}`;
  render(req, res, { title: 'Admin - Orders', user: req.user, body, active: 'orders' });
});

app.get('/admin/export.csv', requireAdmin, (req, res) => {
  const orders = db
    .prepare(
      `SELECT o.*, u.name AS customer_name, u.company AS customer_company, ${QTY_SQL}
       FROM orders o JOIN users u ON u.id = o.customer_id ORDER BY o.id`
    )
    .all();
  const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const head = ['Order No', 'Invoice No', 'Job Name', 'Customer', 'Company', 'Status', 'Created', 'Qty (pcs)', 'Subtotal', 'SST %', 'SST', 'Total',
    'Credit Applied', 'Paid (verified)', 'Balance Due', 'Delivery', 'Needed By', 'ETA', 'Tracking No', 'Refund Resolution'];
  const lines = [head.map(esc).join(',')];
  for (const o of orders) {
    const paid = paidFor(o);
    lines.push([
      o.order_no, o.invoice_no, o.job_name, o.customer_name, o.customer_company, V.STATUS[o.status].label, o.created_at, o.total_qty,
      o.subtotal.toFixed(2), o.sst_percent, o.sst_amount.toFixed(2), o.total.toFixed(2),
      o.credit_applied.toFixed(2), paid.toFixed(2), Math.max(round2(o.total - paid), 0).toFixed(2),
      o.delivery_method, o.needed_by, o.eta_date, o.tracking_no, o.refund_status,
    ].map(esc).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="aramega-orders-${klDatePlus(0)}.csv"`);
  res.send('﻿' + lines.join('\r\n'));
});

app.get('/admin/orders/:id', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  // Payment is verified in the Payments section; it counts here automatically once the 50% deposit is verified.
  const payOk = paidFor(order) + 0.005 >= depositFor(order);
  const allChecked = order.chk_artwork && order.chk_product && payOk;
  const paid = paidFor(order);
  const balance = round2(order.total - paid);
  const deposit = depositFor(order);
  const minEta = klDatePlus(0);

  let actionBtn = '';
  if (PRE_CONFIRM.includes(order.status)) {
    actionBtn = `
      <label><span class="lbl">Estimated ready date <span class="req-chip">Required to confirm</span></span>
        <input type="date" name="eta_date" min="${minEta}" value="${V.esc(order.eta_date)}" ${allChecked ? 'required' : ''}>
      </label>
      <button class="btn btn-primary btn-lg" type="submit" name="action" value="confirm" ${allChecked ? '' : 'disabled'}>
      Confirm Payment &amp; Order</button>
      ${allChecked ? '' : '<p class="muted small">To enable confirmation: tick and save both checks, and verify at least the 50% deposit in the Payments section.</p>'}
      ${allChecked && balance > 0.005 ? `<p class="muted small">Confirming on a deposit: the balance of <strong>${V.rm(balance)}</strong> stays due and must be paid before delivery.</p>` : ''}`;
  } else if (order.status === 'needs_revision') {
    actionBtn = `<p class="muted">Waiting for the customer to fix the issue and resubmit. Reason sent: <strong>${V.esc(order.revision_reason)}</strong></p>`;
  } else if (order.status === 'confirmed') {
    actionBtn = `<button class="btn btn-primary btn-lg" type="submit" name="action" value="complete">Mark as Order Complete</button>`;
  } else if (order.status === 'completed') {
    actionBtn = `
      ${balance > 0 ? `<p class="muted small"><strong>Balance due: ${V.rm(balance)}.</strong> Full payment is required before the order can be marked as delivered.</p>` : ''}
      ${order.delivery_method === 'courier' ? `
      <label><span class="lbl">Courier tracking number <span class="req-chip">Required for courier delivery</span></span>
        <input name="tracking_no" value="${V.esc(order.tracking_no)}" required placeholder="e.g. J&amp;T / GDEX tracking no.">
      </label>` : ''}
      <button class="btn btn-primary btn-lg" type="submit" name="action" value="deliver" ${balance > 0 ? 'disabled' : ''}>Mark as Delivered</button>`;
  } else if (order.status === 'delivered') {
    actionBtn = `<p class="muted">This order has been delivered. Nothing further to do.</p>`;
  } else {
    actionBtn = `<p class="muted">This order was cancelled.</p>`;
  }

  const verifySection = order.status === 'cancelled' ? '' : `
  <div class="card verify-card">
    <h2>Admin Verification</h2>
    <div class="verify-grid">
      <div class="verify-col">
        <h3 class="sub-h">1. Checks</h3>
        <form method="post" action="/admin/orders/${order.id}/checks" class="stack">
          <label class="check"><input type="checkbox" name="chk_artwork" ${order.chk_artwork ? 'checked' : ''}>
            Artwork checked and correct</label>
          <label class="check"><input type="checkbox" name="chk_product" ${order.chk_product ? 'checked' : ''}>
            Product &amp; quantity checked and correct</label>
          <p class="verify-pay ${payOk ? 'ok' : 'wait'}">${payOk
            ? `&#10003; Payment verified: ${V.rm(paid)} of ${V.rm(order.total)}${balance > 0.005 ? ` &mdash; balance ${V.rm(balance)} due before delivery` : ''}`
            : `&#9888; Payment not verified yet: needs at least the 50% deposit (${V.rm(deposit)}), currently ${V.rm(paid)}. Verify it in the Payments section above.`}</p>
          <button class="btn btn-outline" type="submit">Save Checks</button>
        </form>
        ${PRE_CONFIRM.includes(order.status) ? `
        <hr class="divider">
        <h3 class="sub-h">Found a problem? Send it back instead of cancelling</h3>
        <form method="post" action="/admin/orders/${order.id}/request-revision" class="stack">
          <label><span class="lbl">What must the customer fix? <span class="req-chip">Required</span></span>
            <input name="reason" required maxlength="300" placeholder="e.g. artwork is low resolution — please re-upload at 300dpi">
          </label>
          <button class="btn btn-outline" type="submit">Request Revision from Customer</button>
        </form>` : ''}
      </div>
      <div class="verify-col">
        <h3 class="sub-h">2. Next Step</h3>
        <form method="post" action="/admin/orders/${order.id}/status" class="stack">
          ${actionBtn}
        </form>
        ${['submitted', 'paid', 'needs_revision', 'confirmed'].includes(order.status) ? `
        <hr class="divider">
        <details>
          <summary class="muted">Cancel this order (admin)</summary>
          <form method="post" action="/admin/orders/${order.id}/cancel" class="stack" style="margin-top:0.75rem"
            onsubmit="return confirm('Cancel this order? This cannot be undone.')">
            <label>Reason <input name="reason" required maxlength="300" placeholder="Reason shown to the customer"></label>
            <button class="btn btn-danger" type="submit">Cancel Order</button>
          </form>
          <p class="muted small">If the customer has verified payments, you will be asked to refund or convert them to store credit after cancelling.</p>
        </details>` : ''}
      </div>
    </div>
  </div>`;

  const deliveryProof = ['completed', 'delivered'].includes(order.status) ? `
  <div class="card">
    <h2>Delivery Proof / DO</h2>
    ${getFiles(order.id, 'delivery').length ? `<ul class="file-list">${getFiles(order.id, 'delivery').map((f) => fileCard(f)).join('')}</ul>` : '<p class="muted">No delivery proof uploaded yet.</p>'}
    <form method="post" action="/admin/orders/${order.id}/delivery-proof" enctype="multipart/form-data" class="stack">
      <label>Upload DO / delivery photo (PDF or image, max 20MB)
        <input type="file" name="proof" accept=".pdf,.jpg,.jpeg,.png,.webp" required>
      </label>
      <button class="btn btn-outline" type="submit">Upload Delivery Proof</button>
    </form>
  </div>` : '';

  const body = `
  <div class="page-head">
    <div><h1>Order ${V.esc(order.order_no)}</h1>
      <p class="muted">${order.job_name ? `<strong>${V.esc(order.job_name)}</strong> &middot; ` : ''}${V.esc(order.customer_company || order.customer_name)} &middot; Submitted ${V.esc(V.fmtDate(order.created_at))} &middot; Last update ${V.esc(V.fmtDate(order.updated_at || order.created_at))}</p></div>
    <div class="head-actions">
      ${V.statusBadge(order.status, order.partial)}
      <a class="btn btn-outline" href="/admin/orders/${order.id}/invoice" target="_blank">View Invoice</a>
      ${receiptable(order.id) ? `<a class="btn btn-outline" href="/admin/orders/${order.id}/receipt" target="_blank">View Receipt</a>` : ''}
      <a class="btn btn-ghost" href="/admin/customers/${order.customer_id}/account">Customer Account</a>
      ${order.status !== 'cancelled' ? `        <details class="status-override">
          <summary class="btn btn-primary">Update Order Status</summary>
          <form method="post" action="/admin/orders/${order.id}/set-status" class="stack" style="margin-top:0.75rem"
            onsubmit="return confirm('Change the status of this order?')">
            <label>New status
              <select name="status" required>
                ${MANUAL_STATUSES.map((st) => `<option value="${st}" ${st === order.status ? 'selected' : ''}>${V.esc(V.STATUS[st].label)}</option>`).join('')}
              </select></label>
            <label>Reason <span class="muted small">(optional)</span>
              <input name="reason" maxlength="200" placeholder="e.g. marked complete by mistake"></label>
            <button class="btn btn-primary" type="submit">Update Status</button>
          </form>
          <p class="muted small">Sets the status directly, skipping the usual checks. The change is recorded in the order history and the customer sees the new status.</p>
        </details>` : ''}
    </div>
  </div>
  ${refundBanner(order, { isAdmin: true })}
  ${order.status === 'submitted' ? '<div class="flash">Waiting for the customer to pay (50% deposit or 100%). The order moves to <strong>Order Paid</strong> as soon as they submit a payment, and is cancelled automatically if nothing is received within 3 hours.</div>' : ''}
  ${order.status === 'paid' ? '<div class="flash">The customer has paid. Verify the payment below, tick the two checks, then <strong>Confirm Payment &amp; Order</strong>.</div>' : ''}
  <div class="card"><h2>Order Status</h2>${V.timeline(order)}</div>
  ${historySection(order)}
  <div class="grid-2">
    ${itemsCard(order, 'Customer notes')}
    ${deliveryCard(order, getFiles(order.id, 'delivery'))}
  </div>
  <div class="grid-2">
    ${artworkCard(order, { isAdmin: true })}
    ${paymentsCard(order, { isAdmin: true })}
  </div>
  ${verifySection}
  ${deliveryProof}`;
  render(req, res, { title: `Admin - ${order.order_no}`, user: req.user, body, active: 'orders' });
});

app.post('/admin/orders/:id/checks', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  // The payment check is no longer ticked by hand: it follows the verified payments.
  const paid = paidFor(order);
  db.prepare('UPDATE orders SET chk_artwork = ?, chk_product = ?, chk_payment = ? WHERE id = ?').run(
    req.body.chk_artwork ? 1 : 0,
    req.body.chk_product ? 1 : 0,
    paid + 0.005 >= depositFor(order) ? 1 : 0,
    order.id
  );
  touchOrder(order.id);
  flash(req, 'success', 'Verification saved.');
  res.redirect(`/admin/orders/${order.id}`);
});

// Admin sends the order back to the customer with a reason instead of cancelling.
app.post('/admin/orders/:id/request-revision', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  if (!PRE_CONFIRM.includes(order.status)) {
    flash(req, 'error', 'Revisions can only be requested before the order is confirmed.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!reason) {
    flash(req, 'error', 'Tell the customer what they need to fix.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  // The artwork check is reset — it must be re-checked after the fix.
  db.prepare("UPDATE orders SET status = 'needs_revision', revision_reason = ?, chk_artwork = 0 WHERE id = ?")
    .run(reason, order.id);
  logEvent(order.id, req.user, 'revision_requested', reason);
  flash(req, 'success', 'Revision requested. The customer sees the reason and can resubmit after fixing it.');
  res.redirect(`/admin/orders/${order.id}`);
});

app.post('/admin/orders/:id/payments', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  const amount = round2(parseFloat(req.body.amount));
  const ref = String(req.body.bank_ref || '').trim().slice(0, 200);
  if (isNaN(amount) || amount <= 0 || !ref) {
    flash(req, 'error', 'A positive amount and a bank reference / note are required to record a payment.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  const balance = round2(order.total - paidFor(order));
  if (amount > balance + 0.005) {
    flash(req, 'error', `That amount (${V.rm(amount)}) exceeds the balance due (${V.rm(balance)}).`);
    return res.redirect(`/admin/orders/${order.id}`);
  }
  db.prepare(
    "INSERT INTO payments (order_id, amount, bank_ref, status, source, resolved_at) VALUES (?,?,?,'verified','admin',datetime('now'))"
  ).run(order.id, amount, ref);
  logEvent(order.id, req.user, 'payment_recorded', `${V.rm(amount)} ref ${ref}`);
  syncPaidStatus(order.id);
  flash(req, 'success', `Payment of ${V.rm(amount)} recorded as verified.`);
  res.redirect(`/admin/orders/${order.id}`);
});

app.post('/admin/orders/:id/payments/:pid/verify', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  const p = db.prepare('SELECT * FROM payments WHERE id = ? AND order_id = ?').get(req.params.pid, req.params.id);
  if (!order || !p) return res.status(404).send('Not found');
  if (p.status !== 'pending') {
    flash(req, 'error', 'This payment has already been resolved.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  db.prepare("UPDATE payments SET status = 'verified', resolved_at = datetime('now') WHERE id = ?").run(p.id);
  logEvent(order.id, req.user, 'payment_verified', V.rm(p.amount));
  syncPaidStatus(order.id);
  flash(req, 'success', `Payment of ${V.rm(p.amount)} verified.`);
  res.redirect(`/admin/orders/${order.id}`);
});

app.post('/admin/orders/:id/payments/:pid/reject', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  const p = db.prepare('SELECT * FROM payments WHERE id = ? AND order_id = ?').get(req.params.pid, req.params.id);
  if (!order || !p) return res.status(404).send('Not found');
  if (p.status !== 'pending') {
    flash(req, 'error', 'This payment has already been resolved.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  const note = String(req.body.note || '').trim().slice(0, 300);
  if (!note) {
    flash(req, 'error', 'Give a reason for rejecting the payment (shown to the customer).');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  db.prepare("UPDATE payments SET status = 'rejected', note = ?, resolved_at = datetime('now') WHERE id = ?").run(note, p.id);
  logEvent(order.id, req.user, 'payment_rejected', `${V.rm(p.amount)} — ${note}`);
  // With no payment left on it, the order drops back to "Order Submitted" and the
  // payment check is cleared so it cannot be confirmed on a rejected payment.
  syncPaidStatus(order.id);
  if (paidFor(order) + 0.005 < depositFor(order)) {
    db.prepare('UPDATE orders SET chk_payment = 0 WHERE id = ?').run(order.id);
  }
  flash(req, 'success', 'Payment rejected. The customer can see the reason and submit again.');
  res.redirect(`/admin/orders/${order.id}`);
});

// Resolve verified money on a cancelled order: refund by bank, or convert to store credit.
app.post('/admin/orders/:id/resolve-payment', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  const paid = paidFor(order);
  if (order.status !== 'cancelled' || order.refund_status !== '' || paid <= 0) {
    flash(req, 'error', 'There is nothing to resolve on this order.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  const mode = req.body.mode === 'refund' ? 'refunded' : 'credited';
  const ref = String(req.body.refund_ref || '').trim().slice(0, 200);
  const note = String(req.body.note || '').trim().slice(0, 300);
  // Rule: a bank refund must carry the transfer reference.
  if (mode === 'refunded' && !ref) {
    flash(req, 'error', 'Enter the bank transfer reference for the refund.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  db.transaction(() => {
    db.prepare(
      "UPDATE orders SET refund_status = ?, refund_ref = ?, refund_note = ?, refund_resolved_at = datetime('now') WHERE id = ?"
    ).run(mode, ref, note, order.id);
    if (mode === 'credited') {
      db.prepare('INSERT INTO credits (customer_id, amount, order_id, note) VALUES (?,?,?,?)').run(
        order.customer_id, paid, order.id, `Credit from cancelled ${order.order_no}`
      );
    }
    logEvent(order.id, req.user, 'refund_resolved',
      mode === 'refunded' ? `Refunded ${V.rm(paid)} (ref ${ref})` : `Converted ${V.rm(paid)} to store credit`);
  })();
  flash(req, 'success', mode === 'refunded'
    ? `Refund of ${V.rm(paid)} recorded.`
    : `${V.rm(paid)} converted to store credit for ${order.customer_name}.`);
  res.redirect(`/admin/orders/${order.id}`);
});

app.post('/admin/orders/:id/delivery-proof', requireAdmin, runUpload(uploadDelivery), (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  if (!['completed', 'delivered'].includes(order.status)) {
    flash(req, 'error', 'Delivery proof can be added once the order is complete.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  if (!req.file) {
    flash(req, 'error', 'No file selected.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  db.prepare('INSERT INTO files (order_id, kind, stored_name, original_name, size) VALUES (?,?,?,?,?)').run(
    order.id, 'delivery', req.file.filename, req.file.originalname, req.file.size
  );
  logEvent(order.id, req.user, 'delivery_proof', req.file.originalname);
  flash(req, 'success', 'Delivery proof uploaded.');
  res.redirect(`/admin/orders/${order.id}`);
});

// Manual status override for admins: sets the stage directly and records who did it and why.
const MANUAL_STATUSES = ['submitted', 'paid', 'confirmed', 'completed', 'delivered'];
app.post('/admin/orders/:id/set-status', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  const back = () => res.redirect(`/admin/orders/${order.id}`);
  const to = String(req.body.status || '');
  const reason = String(req.body.reason || '').trim().slice(0, 200);
  if (order.status === 'cancelled') { flash(req, 'error', 'A cancelled order cannot be reopened here.'); return back(); }
  if (!MANUAL_STATUSES.includes(to)) { flash(req, 'error', 'Choose a valid status.'); return back(); }
  if (to === order.status) { flash(req, 'error', 'The order already has that status.'); return back(); }
  // Stage dates: fill the ones now reached, clear the ones no longer reached.
  const idx = MANUAL_STATUSES.indexOf(to);
  const stamp = (col, at) => (idx >= at ? `${col} = COALESCE(${col}, datetime('now'))` : `${col} = NULL`);
  db.prepare(`UPDATE orders SET status = ?, ${stamp('paid_at', 1)}, ${stamp('confirmed_at', 2)}, ${stamp('completed_at', 3)}, ${stamp('delivered_at', 4)} WHERE id = ?`)
    .run(to, order.id);
  touchOrder(order.id);
  logEvent(order.id, req.user, 'status_changed', `${V.STATUS[order.status].label} → ${V.STATUS[to].label}${reason ? ` — ${reason}` : ''}`);
  flash(req, 'success', `Order ${order.order_no} is now "${V.STATUS[to].label}".`);
  back();
});

app.post('/admin/orders/:id/status', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  const action = req.body.action;
  if (action === 'confirm' && PRE_CONFIRM.includes(order.status)) {
    if (!(order.chk_artwork && order.chk_product && paidFor(order) + 0.005 >= depositFor(order))) {
      flash(req, 'error', 'Tick and save both checks, and verify at least the 50% deposit, before confirming.');
      return res.redirect(`/admin/orders/${order.id}`);
    }
    // Rule: re-verify the deposit at confirmation time (a payment may have been rejected since).
    const paid = paidFor(order);
    if (paid + 0.005 < depositFor(order)) {
      flash(req, 'error', `Cannot confirm: verified payments are ${V.rm(paid)} but at least the 50% deposit of ${V.rm(depositFor(order))} is required.`);
      return res.redirect(`/admin/orders/${order.id}`);
    }
    // Rule: confirming requires an estimated ready date for the customer.
    const eta = String(req.body.eta_date || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(eta)) {
      flash(req, 'error', 'Please set an estimated ready date before confirming the order.');
      return res.redirect(`/admin/orders/${order.id}`);
    }
    db.prepare(`UPDATE orders SET status = 'confirmed', confirmed_at = datetime('now'), eta_date = ?,
                paid_at = COALESCE(paid_at, datetime('now')) WHERE id = ?`)
      .run(eta, order.id);
    logEvent(order.id, req.user, 'confirmed', `Estimated ready ${fmtDay(eta)}`);
    flash(req, 'success', `Payment & order ${order.order_no} confirmed. Estimated ready: ${fmtDay(eta)}.`);
  } else if (action === 'complete' && order.status === 'confirmed') {
    db.prepare("UPDATE orders SET status = 'completed', completed_at = datetime('now') WHERE id = ?").run(order.id);
    logEvent(order.id, req.user, 'completed', '');
    flash(req, 'success', `Order ${order.order_no} marked as complete.`);
  } else if (action === 'deliver' && order.status === 'completed') {
    // Rule: full payment before delivery.
    const balance = round2(order.total - paidFor(order));
    if (balance > 0.005) {
      flash(req, 'error', `Cannot mark as delivered: balance of ${V.rm(balance)} is still due. Full payment is required before delivery.`);
      return res.redirect(`/admin/orders/${order.id}`);
    }
    // Rule: courier orders need a tracking number before they can be marked delivered.
    const tracking = String(req.body.tracking_no || '').trim().slice(0, 100);
    if (order.delivery_method === 'courier' && !tracking) {
      flash(req, 'error', 'Enter the courier tracking number before marking this order as delivered.');
      return res.redirect(`/admin/orders/${order.id}`);
    }
    db.prepare("UPDATE orders SET status = 'delivered', delivered_at = datetime('now'), tracking_no = ? WHERE id = ?")
      .run(tracking, order.id);
    logEvent(order.id, req.user, 'delivered', tracking ? `Tracking ${tracking}` : '');
    flash(req, 'success', `Order ${order.order_no} marked as delivered.`);
  } else {
    flash(req, 'error', 'Invalid status change.');
  }
  res.redirect(`/admin/orders/${order.id}`);
});

app.post('/admin/orders/:id/cancel', requireAdmin, (req, res) => {
  const order = getOrder(req.params.id);
  if (!order) return res.status(404).send('Order not found');
  // Rule: admin can cancel before production is finished.
  if (!['submitted', 'paid', 'needs_revision', 'confirmed'].includes(order.status)) {
    flash(req, 'error', 'Only submitted, paid, revision or confirmed orders can be cancelled.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  const reason = String(req.body.reason || '').trim().slice(0, 300);
  if (!reason) {
    flash(req, 'error', 'Please give a reason for the cancellation.');
    return res.redirect(`/admin/orders/${order.id}`);
  }
  db.prepare("UPDATE orders SET status = 'cancelled', cancelled_at = datetime('now'), cancel_reason = ? WHERE id = ?")
    .run(reason, order.id);
  logEvent(order.id, req.user, 'cancelled', reason);
  const paid = paidFor(order);
  flash(req, 'success', `Order ${order.order_no} cancelled.${paid > 0 ? ` The customer has ${V.rm(paid)} paid — resolve it as refund or store credit below.` : ''}`);
  res.redirect(`/admin/orders/${order.id}`);
});

// ---------- admin: products ----------

function tiersText(productId) {
  return tiersFor(productId).map((t) => `${t.min_qty}=${t.price}`).join(', ');
}
function parseTiers(text) {
  const tiers = [];
  for (const part of String(text || '').split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    const m = piece.match(/^(\d+)\s*[=:]\s*(\d+(?:\.\d+)?)$/);
    if (!m) return null;
    tiers.push({ min_qty: parseInt(m[1], 10), price: parseFloat(m[2]) });
  }
  return tiers;
}
function saveTiers(productId, tiers) {
  db.prepare('DELETE FROM price_tiers WHERE product_id = ?').run(productId);
  const ins = db.prepare('INSERT INTO price_tiers (product_id, min_qty, price) VALUES (?,?,?)');
  for (const t of tiers) ins.run(productId, t.min_qty, t.price);
}

app.get('/admin/products', requireAdmin, (req, res) => {
  const products = db.prepare('SELECT * FROM products ORDER BY active DESC, id').all();
  const rows = products
    .map(
      (p) => `<form method="post" action="/admin/products/${p.id}" enctype="multipart/form-data" class="product-row card ${p.active ? '' : 'inactive'}">
      <div class="grid-fields">
        <label>Name<input name="name" value="${V.esc(p.name)}" required></label>
        <label>Unit<input name="unit" value="${V.esc(p.unit)}" required></label>
        <label>+/- vs customer base price (RM) <span class="muted small">(e.g. 3 or -2; blank if fixed)</span>
          <input name="price_offset" type="number" step="0.01" value="${p.fixed_price != null ? '' : (p.price_offset != null ? p.price_offset : '')}"></label>
        <label>Fixed price (RM) <span class="muted small">(same for every customer; overrides +/-)</span>
          <input name="fixed_price" type="number" step="0.01" min="0" value="${p.fixed_price != null ? p.fixed_price : ''}"></label>
        <label>Min Order Qty<input name="moq" type="number" step="1" min="1" value="${p.moq}" required></label>
      </div>
      <label>Description<input name="description" value="${V.esc(p.description)}"></label>
      <label>Artwork requirements (shown to customers)<input name="artwork_spec" value="${V.esc(p.artwork_spec)}" placeholder="e.g. 300dpi PNG or AI file"></label>
      <label>Bulk price tiers <span class="muted small">(format: minQty=price, e.g. 50=22.50, 100=19.90 — blank for none)</span>
        <input name="tiers" value="${V.esc(tiersText(p.id))}" placeholder="50=22.50, 100=19.90"></label>
      <label>Artwork template file ${p.template_stored ? `<span class="muted small">(current: <a href="/products/${p.id}/template">${V.esc(p.template_name)}</a> — upload to replace)</span>` : '<span class="muted small">(customers can download this from the order form)</span>'}
        <input type="file" name="template" accept=".zip,.pdf,.ai,.psd,.jpg,.jpeg,.png"></label>
      <div class="row-actions">
        <button class="btn btn-outline btn-sm" type="submit" name="action" value="save">Save</button>
        <button class="btn btn-ghost btn-sm" type="submit" name="action" value="${p.active ? 'deactivate' : 'activate'}">
          ${p.active ? 'Deactivate' : 'Reactivate'}</button>
      </div>
    </form>`
    )
    .join('');
  const body = `
  <div class="page-head"><div><h1>Products</h1>
  <p class="muted">Each customer has a <strong>base price</strong> (their Roundneck Short Sleeve price, set on the Customers page).
  A product's price = customer base price <strong>+/- the offset</strong> below, or a <strong>fixed price</strong> that is the same for everyone.
  A customer-specific override (Set Pricing) always wins over both.</p></div></div>
  <div class="card">
    <h2>Add Product</h2>
    <form method="post" action="/admin/products" enctype="multipart/form-data" class="stack">
      <div class="grid-fields">
        <label>Name<input name="name" required></label>
        <label>Unit<input name="unit" value="pcs" required></label>
        <label>+/- vs customer base price (RM)<input name="price_offset" type="number" step="0.01" placeholder="e.g. 3 or -2"></label>
        <label>Fixed price (RM, optional)<input name="fixed_price" type="number" step="0.01" min="0" placeholder="overrides +/-"></label>
        <label>Min Order Qty<input name="moq" type="number" step="1" min="1" value="1" required></label>
      </div>
      <label>Description<input name="description"></label>
      <label>Artwork requirements<input name="artwork_spec" placeholder="e.g. 300dpi PNG or AI file"></label>
      <label>Bulk price tiers <span class="muted small">(minQty=price, comma separated)</span><input name="tiers" placeholder="50=22.50, 100=19.90"></label>
      <label>Artwork template file (optional — customers can download it)
        <input type="file" name="template" accept=".zip,.pdf,.ai,.psd,.jpg,.jpeg,.png"></label>
      <button class="btn btn-primary" type="submit">Add Product</button>
    </form>
  </div>
  <h2 class="section-title">Existing Products</h2>
  ${rows}`;
  render(req, res, { title: 'Admin - Products', user: req.user, body, active: 'products' });
});

function productFieldsValid(req) {
  const moq = parseInt(req.body.moq, 10);
  if (!req.body.name || isNaN(moq) || moq < 1) return null;
  const rawOffset = String(req.body.price_offset ?? '').trim();
  const rawFixed = String(req.body.fixed_price ?? '').trim();
  const offset = rawOffset === '' ? null : parseFloat(rawOffset);
  const fixed = rawFixed === '' ? null : parseFloat(rawFixed);
  if (offset !== null && isNaN(offset)) return null;
  if (fixed !== null && (isNaN(fixed) || fixed < 0)) return null;
  const tiers = parseTiers(req.body.tiers);
  if (tiers === null) return null;
  return { offset, fixed, moq, tiers };
}

app.post('/admin/products', requireAdmin, runUpload(uploadTemplate), (req, res) => {
  const v = productFieldsValid(req);
  if (!v) {
    if (req.file) fs.unlink(req.file.path, () => {});
    flash(req, 'error', 'Check the product fields: name, valid price, min order qty of at least 1, and tiers in the form 50=22.50, 100=19.90.');
    return res.redirect('/admin/products');
  }
  const info = db.prepare(
    'INSERT INTO products (name, description, unit, base_price, price_offset, fixed_price, moq, artwork_spec, template_stored, template_name) VALUES (?,?,?,0,?,?,?,?,?,?)'
  ).run(
    String(req.body.name).trim().slice(0, 200),
    String(req.body.description || '').trim().slice(0, 500),
    String(req.body.unit || 'pcs').trim().slice(0, 30),
    v.offset, v.fixed, v.moq,
    String(req.body.artwork_spec || '').trim().slice(0, 300),
    req.file ? req.file.filename : '',
    req.file ? req.file.originalname : ''
  );
  saveTiers(info.lastInsertRowid, v.tiers);
  flash(req, 'success', 'Product added.');
  res.redirect('/admin/products');
});

app.post('/admin/products/:id', requireAdmin, runUpload(uploadTemplate), (req, res) => {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).send('Product not found');
  if (req.body.action === 'deactivate' || req.body.action === 'activate') {
    db.prepare('UPDATE products SET active = ? WHERE id = ?').run(req.body.action === 'activate' ? 1 : 0, p.id);
    flash(req, 'success', `Product ${req.body.action === 'activate' ? 'reactivated' : 'deactivated'}.`);
  } else {
    const v = productFieldsValid(req);
    if (!v) {
      if (req.file) fs.unlink(req.file.path, () => {});
      flash(req, 'error', 'Check the product fields: name, valid price, min order qty of at least 1, and tiers in the form 50=22.50, 100=19.90.');
      return res.redirect('/admin/products');
    }
    db.prepare('UPDATE products SET name = ?, description = ?, unit = ?, price_offset = ?, fixed_price = ?, moq = ?, artwork_spec = ? WHERE id = ?').run(
      String(req.body.name).trim().slice(0, 200),
      String(req.body.description || '').trim().slice(0, 500),
      String(req.body.unit || 'pcs').trim().slice(0, 30),
      v.offset, v.fixed, v.moq,
      String(req.body.artwork_spec || '').trim().slice(0, 300),
      p.id
    );
    if (req.file) {
      db.prepare('UPDATE products SET template_stored = ?, template_name = ? WHERE id = ?')
        .run(req.file.filename, req.file.originalname, p.id);
    }
    saveTiers(p.id, v.tiers);
    flash(req, 'success', 'Product updated.');
  }
  res.redirect('/admin/products');
});

// ---------- admin: customers, pricing & settings ----------

// Admin view of one customer's account: balance owed, transactions, store credit and statements.
app.get('/admin/customers/:id/account', requireAdmin, (req, res) => {
  const cust = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
  if (!cust) return res.status(404).send('Customer not found');
  const ledger = customerLedger(cust.id);
  const owed = ledger.length ? ledger[ledger.length - 1].balance : 0;
  const orders = db.prepare(
    `SELECT o.*, u.name AS customer_name, u.company AS customer_company, ${QTY_SQL}
     FROM orders o JOIN users u ON u.id = o.customer_id WHERE o.customer_id = ? ORDER BY o.id DESC`).all(cust.id);
  const body = `
  <div class="page-head"><div><h1>${V.esc(cust.company || cust.name)}</h1>
    <p class="muted">${V.esc(cust.name)}${cust.phone ? ' &middot; ' + V.esc(cust.phone) : ''} &middot; <code>${V.esc(cust.username)}</code></p></div>
    <div class="head-actions"><a class="btn btn-ghost" href="/admin/customers">&larr; All Customers</a>
      <a class="btn btn-outline" href="/admin/customers/${cust.id}/pricing">Set Pricing</a></div></div>
  <div class="grid-2">
    <div class="card"><h2>Balance Owed</h2>
      <p class="credit-big ${owed > 0 ? 'pay-due' : ''}">${balText(owed)}</p>
      <p class="muted small">Everything billed minus verified payments and credits.</p></div>
    <div class="card"><h2>Store Credit</h2>
      <p class="credit-big">${V.rm(creditBalance(cust.id))}</p>
      <p class="muted small">Available to apply on this customer's next order.</p></div>
  </div>
  ${financeBlock(cust, req.query, `/admin/customers/${cust.id}/account`)}
  <h2 style="margin-top:1.4rem">Orders</h2>
  ${V.ordersTable(decorate(orders), { adminView: true, payments: true })}`;
  render(req, res, { title: `Admin - ${cust.company || cust.name}`, user: req.user, body, active: 'customers' });
});

app.get('/admin/customers', requireAdmin, (req, res) => {
  const customers = db.prepare("SELECT * FROM users WHERE role = 'customer' ORDER BY active DESC, name").all();
  const rows = customers
    .map(
      (c) => {
        const credit = creditBalance(c.id);
        const led = customerLedger(c.id);
        const owed = led.length ? led[led.length - 1].balance : 0;
        return `<tr class="${c.active ? '' : 'inactive'}">
      <td data-label="Name"><strong>${V.esc(c.name)}</strong><div class="muted small">${V.esc(c.company)}</div></td>
      <td data-label="Username"><code>${V.esc(c.username)}</code></td>
      <td data-label="Phone">${V.esc(c.phone || '-')}</td>
      <td data-label="Base Price" class="num">
        <form method="post" action="/admin/customers/${c.id}/baseprice" class="inline-form baseprice-form">
          <input name="base_price" type="number" step="0.01" min="0" value="${c.base_price != null ? c.base_price : ''}" placeholder="not set">
          <button class="btn btn-outline btn-sm" type="submit">Save</button>
        </form>
      </td>
      <td data-label="Balance Owed" class="num">${owed > 0.005 ? `<strong class="pay-due">${V.rm(owed)}</strong>` : '-'}</td>
      <td data-label="Credit" class="num">${credit > 0 ? `<strong>${V.rm(credit)}</strong>` : '-'}</td>
      <td data-label="Status">${c.active ? '<span class="badge badge-confirmed">Active</span>' : '<span class="badge">Disabled</span>'}</td>
      <td data-label="Actions" class="row-actions">
        <a class="btn btn-primary btn-sm" href="/admin/customers/${c.id}/account">Account</a>
        <a class="btn btn-outline btn-sm" href="/admin/customers/${c.id}/pricing">Set Pricing</a>
        <details class="inline-details">
          <summary class="btn btn-ghost btn-sm">Reset Password</summary>
          <form method="post" action="/admin/customers/${c.id}/password" class="inline-form">
            <input name="password" type="text" minlength="6" placeholder="New password" required>
            <button class="btn btn-outline btn-sm" type="submit">Save</button>
          </form>
        </details>
        <form method="post" action="/admin/customers/${c.id}/active" class="inline-form">
          <button class="btn btn-ghost btn-sm" type="submit">${c.active ? 'Disable' : 'Enable'}</button>
        </form>
      </td>
    </tr>`;
      }
    )
    .join('');
  const body = `
  <div class="page-head"><div><h1>Customers &amp; Pricing</h1>
  <p class="muted">Create customer logins (give them the username &amp; password), and set each customer's <strong>base price</strong> —
  their Roundneck Short Sleeve price. Every other product follows automatically (+/- per product, set on the Products page).
  Use Set Pricing for one-off overrides on specific products.</p></div></div>
  <div class="card">
    <h2>Add Customer</h2>
    <form method="post" action="/admin/customers" class="stack">
      <div class="grid-fields">
        <label>Contact Name<input name="name" required></label>
        <label>Company<input name="company"></label>
        <label>Phone<input name="phone"></label>
      </div>
      <div class="grid-fields">
        <label>Username<input name="username" required autocomplete="off"></label>
        <label>Password<input name="password" type="text" minlength="6" required autocomplete="off"></label>
        <label>Base price (RM) <span class="muted small">(their Roundneck Short Sleeve price)</span>
          <input name="base_price" type="number" step="0.01" min="0" placeholder="e.g. 15"></label>
      </div>
      <button class="btn btn-primary" type="submit">Create Customer Login</button>
    </form>
  </div>
  <div class="table-wrap"><table class="table">
    <thead><tr><th>Customer</th><th>Username</th><th>Phone</th><th class="num">Base Price (RM)</th><th class="num">Balance Owed</th><th class="num">Store Credit</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="8" class="muted">No customers yet.</td></tr>'}</tbody>
  </table></div>
  <div class="card">
    <h2>Portal Settings</h2>
    <form method="post" action="/admin/settings" class="stack">
      <div class="grid-fields">
        <label>WhatsApp number <span class="muted small">(shown to customers as a floating button, e.g. 60123456789)</span>
          <input name="whatsapp" value="${V.esc(setting('whatsapp', ''))}" placeholder="60123456789"></label>
        <label>SST % <span class="muted small">(0 = no SST line on invoices)</span>
          <input name="sst_percent" type="number" step="0.1" min="0" max="50" value="${V.esc(setting('sst_percent', '0'))}"></label>
        <label>Quotation validity (days) <span class="muted small">(quotes lapse automatically after this, with a countdown shown to the customer)</span>
          <input name="quote_valid_days" type="number" step="1" min="1" max="90" value="${V.esc(setting('quote_valid_days', '7'))}"></label>
        <label>Rush order surcharge % <span class="muted small">(0 = rush orders off)</span>
          <input name="express_percent" type="number" step="1" min="0" max="100" value="${V.esc(setting('express_percent', '20'))}"></label>
        <label>Rush order lead time (working days) <span class="muted small">(rush orders are never ready sooner than this)</span>
          <input name="express_lead_days" type="number" step="1" min="1" max="30" value="${V.esc(setting('express_lead_days', '2'))}"></label>
      </div>
      <h3 class="sub-h" style="margin-top:1rem">Production lead time by order quantity</h3>
      <p class="muted small" style="margin:0 0 0.5rem">Sets the earliest "needed by" date a customer can pick, counted in working days from the day they submit.
      <strong>Sundays are not counted</strong> and cannot be picked. Add-ons (pocket, zip) are not counted as pieces.</p>
      <div class="table-wrap lead-tiers"><table class="table">
        <thead><tr><th>Order size</th><th>Earliest date (working days from submission)</th></tr></thead>
        <tbody>
          ${leadTiers().map((t, i) => `<tr>
            <td data-label="Order size">Under <input class="mini-input" name="tier_max_${i}" type="number" step="1" min="1" value="${t.max}"> pcs</td>
            <td data-label="Days"><input class="mini-input" name="tier_days_${i}" type="number" step="1" min="0" max="120" value="${t.days}"> days</td>
          </tr>`).join('')}
          <tr><td data-label="Order size">Anything larger</td>
            <td data-label="Days"><input class="mini-input" name="lead_days_over" type="number" step="1" min="0" max="180" value="${V.esc(setting('lead_days_over', '20'))}"> days</td></tr>
        </tbody>
      </table></div>
      <button class="btn btn-primary" type="submit">Save Settings</button>
    </form>
  </div>
  <div class="card">
    <h2>Homepage Banners</h2>
    <p class="muted small">Shown to customers at the top of their homepage — promote products, announcements or promos. Multiple active banners rotate automatically.</p>
    <form method="post" action="/admin/banners" enctype="multipart/form-data" class="stack">
      <div class="grid-fields">
        <label><span class="lbl">Title <span class="req-chip">Required</span></span><input name="title" required maxlength="100" placeholder="e.g. New Retro Series now available!"></label>
        <label>Text (optional) <span class="muted small">(keep it short — max 60 characters, like the example)</span>
          <input name="body" maxlength="60" placeholder="e.g. Fresh colours, same great prices. Order yours today."></label>
        <label>Button text <span class="muted small">(default: Order Now)</span><input name="button_label" maxlength="30" placeholder="Order Now"></label>
        <label>Button link (optional — defaults to New Order)<input name="link_url" type="url" placeholder="https://..."></label>
      </div>
      <p class="muted small" style="margin:0.8rem 0 0.2rem"><strong>Banner photos</strong> (optional, jpg/png/webp, max 8MB each).
      Upload one per screen size so each device gets a sharp, well-cropped photo; any size you skip falls back to the desktop photo.</p>
      <div class="grid-fields">
        <label>Desktop photo <span class="muted small">(recommended 840 &times; 380 px)</span>
          <input type="file" name="image_desktop" accept=".jpg,.jpeg,.png,.webp,.gif"></label>
        <label>Tablet photo <span class="muted small">(recommended 640 &times; 360 px)</span>
          <input type="file" name="image_tablet" accept=".jpg,.jpeg,.png,.webp,.gif"></label>
        <label>Mobile photo <span class="muted small">(recommended 780 &times; 290 px)</span>
          <input type="file" name="image_mobile" accept=".jpg,.jpeg,.png,.webp,.gif"></label>
      </div>
      <button class="btn btn-primary" type="submit">Add Banner</button>
    </form>
    ${(() => {
      const banners = db.prepare('SELECT * FROM banners ORDER BY active DESC, id DESC').all();
      if (!banners.length) return '';
      return `<div class="table-wrap" style="margin-top:1rem"><table class="table">
        <thead><tr><th>Title</th><th>Text</th><th>Photos</th><th>Status</th><th></th></tr></thead>
        <tbody>${banners.map((b) => `<tr class="${b.active ? '' : 'inactive'}">
          <td data-label="Title"><strong>${V.esc(b.title)}</strong></td>
          <td data-label="Text">${V.esc(b.body || '-')}</td>
          <td data-label="Photos">${[
            b.image_stored ? `<a href="/banners/${b.id}/image?size=desktop" target="_blank">Desktop</a>` : '',
            b.image_stored_tablet ? `<a href="/banners/${b.id}/image?size=tablet" target="_blank">Tablet</a>` : '',
            b.image_stored_mobile ? `<a href="/banners/${b.id}/image?size=mobile" target="_blank">Mobile</a>` : '',
          ].filter(Boolean).join(' &middot; ') || '-'}</td>
          <td data-label="Status">${b.active ? '<span class="badge badge-confirmed">Live</span>' : '<span class="badge">Hidden</span>'}</td>
          <td data-label="" class="row-actions">
            <form method="post" action="/admin/banners/${b.id}/toggle" class="inline-form">
              <button class="btn btn-ghost btn-sm" type="submit">${b.active ? 'Hide' : 'Show'}</button></form>
            <form method="post" action="/admin/banners/${b.id}/delete" class="inline-form"
              onsubmit="return confirm('Delete this banner?')">
              <button class="btn btn-danger btn-sm" type="submit">Delete</button></form>
          </td>
        </tr>`).join('')}</tbody></table></div>`;
    })()}
  </div>
  <div class="card">
    <h2>Promo Codes</h2>
    <p class="muted small">Give a customer a code instead of negotiating discounts. "% off order" discounts the whole order (same effect as reducing all product prices); "RM off order" takes a fixed amount off.</p>
    <form method="post" action="/admin/promos" class="stack">
      <div class="grid-fields">
        <label>Code<input name="code" required maxlength="30" placeholder="SAVE10" style="text-transform:uppercase"></label>
        <label>Type
          <select name="kind"><option value="percent">% off order</option><option value="fixed">RM off order</option></select></label>
        <label>Value<input name="value" type="number" step="0.01" min="0.01" required placeholder="10"></label>
        <label>Expires (optional)<input name="expires" type="date" min="${klDatePlus(1)}"></label>
        <label>Max uses (0 = unlimited)<input name="max_uses" type="number" step="1" min="0" value="0"></label>
        <label>For customer
          <select name="customer_id"><option value="">All customers</option>
          ${customers.filter((c) => c.active).map((c) => `<option value="${c.id}">${V.esc(c.name)}${c.company ? ' — ' + V.esc(c.company) : ''}</option>`).join('')}</select></label>
      </div>
      <label class="check"><input type="checkbox" name="is_public" value="1">
        Show on customer homepage (promotions section)</label>
      <button class="btn btn-primary" type="submit">Create Promo Code</button>
    </form>
    ${(() => {
      const promos = db.prepare('SELECT * FROM promo_codes ORDER BY active DESC, id DESC').all();
      if (!promos.length) return '';
      return `<div class="table-wrap" style="margin-top:1rem"><table class="table">
        <thead><tr><th>Code</th><th>Discount</th><th>For</th><th>Expires</th><th class="num">Used</th><th>Status</th><th></th></tr></thead>
        <tbody>${promos.map((p) => `<tr class="${p.active ? '' : 'inactive'}">
          <td data-label="Code"><code>${V.esc(p.code)}</code></td>
          <td data-label="Discount">${p.kind === 'percent' ? p.value + '% off order' : V.rm(p.value) + ' off order'}</td>
          <td data-label="For">${p.customer_id ? V.esc((db.prepare('SELECT name FROM users WHERE id = ?').get(p.customer_id) || { name: '?' }).name) : 'All customers'}</td>
          <td data-label="Expires">${p.expires ? V.esc(fmtDay(p.expires)) : 'Never'}</td>
          <td data-label="Used" class="num">${p.used_count}${p.max_uses > 0 ? ' / ' + p.max_uses : ''}</td>
          <td data-label="Status">${p.active ? '<span class="badge badge-confirmed">Active</span>' : '<span class="badge">Disabled</span>'}${p.is_public ? ' <span class="badge badge-completed">On homepage</span>' : ''}</td>
          <td data-label=""><form method="post" action="/admin/promos/${p.id}/toggle" class="inline-form">
            <button class="btn btn-ghost btn-sm" type="submit">${p.active ? 'Disable' : 'Enable'}</button></form></td>
        </tr>`).join('')}</tbody></table></div>`;
    })()}
  </div>`;
  render(req, res, { title: 'Admin - Customers', user: req.user, body, active: 'customers' });
});

app.post('/admin/settings', requireAdmin, (req, res) => {
  const wa = String(req.body.whatsapp || '').replace(/[^\d+]/g, '').slice(0, 20);
  const sst = parseFloat(req.body.sst_percent);
  const qvd = parseInt(req.body.quote_valid_days, 10);
  const expPct = parseFloat(req.body.express_percent);
  const expDays = parseInt(req.body.express_lead_days, 10);
  setSetting('whatsapp', wa);
  setSetting('sst_percent', isNaN(sst) || sst < 0 ? '0' : String(Math.min(sst, 50)));
  setSetting('quote_valid_days', isNaN(qvd) || qvd < 1 ? '7' : String(Math.min(qvd, 90)));
  // Lead-time bands: "under N pcs -> D working days", kept sorted by size.
  const tiers = [];
  for (let i = 0; i < 12; i++) {
    const max = parseInt(req.body[`tier_max_${i}`], 10);
    const days = parseInt(req.body[`tier_days_${i}`], 10);
    if (max > 0 && days >= 0) tiers.push({ max, days: Math.min(days, 120) });
  }
  if (tiers.length) setSetting('lead_tiers', JSON.stringify(tiers.sort((a, b) => a.max - b.max)));
  const over = parseInt(req.body.lead_days_over, 10);
  if (over >= 0) setSetting('lead_days_over', String(Math.min(over, 180)));
  setSetting('express_percent', isNaN(expPct) || expPct < 0 ? '0' : String(Math.min(expPct, 100)));
  setSetting('express_lead_days', isNaN(expDays) || expDays < 1 ? '2' : String(Math.min(expDays, 30)));
  flash(req, 'success', 'Settings saved. They apply to new orders and new quotations only.');
  res.redirect('/admin/customers');
});

app.post('/admin/banners', requireAdmin, runUpload(uploadBanner), (req, res) => {
  const files = req.files || {};
  const pick = (field) => (files[field] && files[field][0] ? files[field][0] : null);
  const fd = pick('image_desktop');
  const ft = pick('image_tablet');
  const fm = pick('image_mobile');
  const title = String(req.body.title || '').trim().slice(0, 100);
  if (!title) {
    for (const f of [fd, ft, fm]) if (f) fs.unlink(f.path, () => {});
    flash(req, 'error', 'Banner title is required.');
    return res.redirect('/admin/customers');
  }
  const link = String(req.body.link_url || '').trim().slice(0, 500);
  db.prepare(`INSERT INTO banners
    (title, body, link_url, button_label, image_stored, image_name, image_stored_tablet, image_name_tablet, image_stored_mobile, image_name_mobile)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    title,
    String(req.body.body || '').trim().slice(0, 60),
    /^https?:\/\//i.test(link) ? link : '',
    String(req.body.button_label || '').trim().slice(0, 30),
    fd ? fd.filename : '', fd ? fd.originalname : '',
    ft ? ft.filename : '', ft ? ft.originalname : '',
    fm ? fm.filename : '', fm ? fm.originalname : ''
  );
  flash(req, 'success', 'Banner added — it is live on the customer homepage.');
  res.redirect('/admin/customers');
});

app.post('/admin/banners/:id/toggle', requireAdmin, (req, res) => {
  const b = db.prepare('SELECT * FROM banners WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).send('Not found');
  db.prepare('UPDATE banners SET active = ? WHERE id = ?').run(b.active ? 0 : 1, b.id);
  flash(req, 'success', `Banner ${b.active ? 'hidden' : 'shown'}.`);
  res.redirect('/admin/customers');
});

app.post('/admin/banners/:id/delete', requireAdmin, (req, res) => {
  const b = db.prepare('SELECT * FROM banners WHERE id = ?').get(req.params.id);
  if (!b) return res.status(404).send('Not found');
  db.prepare('DELETE FROM banners WHERE id = ?').run(b.id);
  for (const stored of [b.image_stored, b.image_stored_tablet, b.image_stored_mobile]) {
    if (stored) fs.unlink(path.join(UPLOAD_DIR, stored), () => {});
  }
  flash(req, 'success', 'Banner deleted.');
  res.redirect('/admin/customers');
});

app.post('/admin/promos', requireAdmin, (req, res) => {
  const code = String(req.body.code || '').trim().toUpperCase().slice(0, 30).replace(/[^A-Z0-9-]/g, '');
  const kind = req.body.kind === 'fixed' ? 'fixed' : 'percent';
  const value = round2(parseFloat(req.body.value));
  const maxUses = Math.max(0, parseInt(req.body.max_uses, 10) || 0);
  const expires = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.expires || '')) ? req.body.expires : '';
  if (!code || isNaN(value) || value <= 0 || (kind === 'percent' && value > 100)) {
    flash(req, 'error', 'Promo code needs a code and a valid value (percent must be 1-100).');
    return res.redirect('/admin/customers');
  }
  try {
    const custId = parseInt(req.body.customer_id, 10);
    const forCustomer = !isNaN(custId)
      ? db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'customer'").get(custId)
      : null;
    db.prepare('INSERT INTO promo_codes (code, kind, value, expires, max_uses, is_public, customer_id) VALUES (?,?,?,?,?,?,?)')
      .run(code, kind, value, expires, maxUses, req.body.is_public ? 1 : 0, forCustomer ? forCustomer.id : null);
    flash(req, 'success', `Promo code ${code} created: ${kind === 'percent' ? value + '% off' : V.rm(value) + ' off'} the order${forCustomer ? ', only for ' + forCustomer.name : ''}.`);
  } catch (e) {
    flash(req, 'error', 'That promo code already exists.');
  }
  res.redirect('/admin/customers');
});

app.post('/admin/promos/:id/toggle', requireAdmin, (req, res) => {
  const p = db.prepare('SELECT * FROM promo_codes WHERE id = ?').get(req.params.id);
  if (!p) return res.status(404).send('Not found');
  db.prepare('UPDATE promo_codes SET active = ? WHERE id = ?').run(p.active ? 0 : 1, p.id);
  flash(req, 'success', `Promo code ${p.code} ${p.active ? 'disabled' : 'enabled'}.`);
  res.redirect('/admin/customers');
});

app.post('/admin/customers', requireAdmin, (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!username || password.length < 6 || !req.body.name) {
    flash(req, 'error', 'Username, name and a password of at least 6 characters are required.');
    return res.redirect('/admin/customers');
  }
  try {
    const basePrice = parseFloat(req.body.base_price);
    db.prepare('INSERT INTO users (username, password_hash, role, name, company, phone, base_price) VALUES (?,?,?,?,?,?,?)').run(
      username,
      bcrypt.hashSync(password, 10),
      'customer',
      String(req.body.name).trim().slice(0, 100),
      String(req.body.company || '').trim().slice(0, 150),
      String(req.body.phone || '').trim().slice(0, 50),
      !isNaN(basePrice) && basePrice > 0 ? basePrice : null
    );
    flash(req, 'success', `Customer created. Give them these credentials - username: ${username}`);
  } catch (e) {
    flash(req, 'error', 'That username is already taken.');
  }
  res.redirect('/admin/customers');
});

app.post('/admin/customers/:id/baseprice', requireAdmin, (req, res) => {
  const c = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
  if (!c) return res.status(404).send('Customer not found');
  const raw = String(req.body.base_price ?? '').trim();
  const price = raw === '' ? null : parseFloat(raw);
  if (price !== null && (isNaN(price) || price < 0)) {
    flash(req, 'error', 'Base price must be a number (or blank to unset).');
  } else {
    db.prepare('UPDATE users SET base_price = ? WHERE id = ?').run(price !== null && price > 0 ? price : null, c.id);
    flash(req, 'success', `Base price ${price && price > 0 ? 'set to ' + V.rm(price) : 'cleared'} for ${c.name}. All products reprice automatically.`);
  }
  res.redirect('/admin/customers');
});

app.post('/admin/customers/:id/password', requireAdmin, (req, res) => {
  const c = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
  if (!c) return res.status(404).send('Customer not found');
  const password = String(req.body.password || '');
  if (password.length < 6) {
    flash(req, 'error', 'Password must be at least 6 characters.');
  } else {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), c.id);
    flash(req, 'success', `Password updated for ${c.username}.`);
  }
  res.redirect('/admin/customers');
});

app.post('/admin/customers/:id/active', requireAdmin, (req, res) => {
  const c = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
  if (!c) return res.status(404).send('Customer not found');
  db.prepare('UPDATE users SET active = ? WHERE id = ?').run(c.active ? 0 : 1, c.id);
  flash(req, 'success', `${c.username} ${c.active ? 'disabled' : 'enabled'}.`);
  res.redirect('/admin/customers');
});

app.get('/admin/customers/:id/pricing', requireAdmin, (req, res) => {
  const c = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
  if (!c) return res.status(404).send('Customer not found');
  const products = db.prepare('SELECT * FROM products WHERE active = 1 ORDER BY id').all();
  const overrides = {};
  for (const r of db.prepare('SELECT * FROM customer_prices WHERE customer_id = ?').all(c.id)) {
    overrides[r.product_id] = r.price;
  }
  const custOffsets = {};
  for (const r of db.prepare('SELECT * FROM customer_offsets WHERE customer_id = ?').all(c.id)) custOffsets[r.product_id] = r.offset;
  const rows = products
    .map(
      (p) => {
        const rule = p.fixed_price != null
          ? `Fixed ${V.rm(p.fixed_price)}`
          : `Base ${p.price_offset > 0 ? '+ ' + V.rm(p.price_offset) : p.price_offset < 0 ? '- ' + V.rm(Math.abs(p.price_offset)) : ''}`.trim();
        const standard = p.fixed_price != null
          ? p.fixed_price
          : c.base_price != null && c.base_price > 0 ? Math.max(0, round2(c.base_price + (p.price_offset || 0))) : null;
        return `<tr>
      <td data-label="Product"><strong>${V.esc(p.name)}</strong><div class="muted small">${rule}${tiersText(p.id) ? ' &middot; tiers: ' + V.esc(tiersText(p.id)) : ''}</div></td>
      <td data-label="Standard" class="num">${standard != null ? V.rm(standard) : '<span class="muted">set base price</span>'}</td>
      <td data-label="Add-on" class="num">${p.fixed_price != null ? '<span class="muted small">fixed price</span>' : `
        <input name="offset_${p.id}" type="number" step="0.01"
          value="${custOffsets[p.id] != null ? custOffsets[p.id] : ''}" placeholder="${p.price_offset > 0 ? '+' : ''}${Number(p.price_offset || 0).toFixed(2)}">`}
      </td>
      <td data-label="Override" class="num">
        <input name="price_${p.id}" type="number" step="0.01" min="0"
          value="${overrides[p.id] != null ? overrides[p.id] : ''}" placeholder="standard">
      </td>
      <td data-label="Effective" class="num"><strong>${V.rm(priceFor(c.id, p.id, 1))}</strong></td>
    </tr>`;
      }
    )
    .join('');
  const body = `
  <div class="page-head"><div><h1>Pricing: ${V.esc(c.name)}</h1>
  <p class="muted">${V.esc(c.company)} &middot; Standard = this customer's base price +/- the product's add-on (or the product's fixed price).
  <strong>Add-on</strong>: change how much this customer pays on top of (or below) their base price for a product; it keeps following their base price.
  <strong>Override</strong>: a flat price that ignores everything else. Blank = standard.</p></div>
  <a class="btn btn-ghost" href="/admin/customers">&larr; Back</a></div>
  <div class="card">
    <h2>Base Price</h2>
    <form method="post" action="/admin/customers/${c.id}/baseprice" class="inline-form baseprice-form">
      <label style="margin:0">Roundneck Short Sleeve price for ${V.esc(c.name)} (RM)
        <input name="base_price" type="number" step="0.01" min="0" value="${c.base_price != null ? c.base_price : ''}" placeholder="e.g. 15"></label>
      <button class="btn btn-primary" type="submit">Save Base Price</button>
    </form>
    <p class="muted small" style="margin-top:0.5rem">Changing it instantly reprices every product below (except fixed-price products and overrides).</p>
  </div>
  <form method="post" action="/admin/customers/${c.id}/pricing">
    <div class="table-wrap"><table class="table">
      <thead><tr><th>Product</th><th class="num">Standard Price</th><th class="num">Add-on +/- (RM)</th><th class="num">Override (RM)</th><th class="num">Effective Price</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    <button class="btn btn-primary btn-lg" type="submit">Save Overrides</button>
  </form>`;
  render(req, res, { title: `Pricing - ${c.name}`, user: req.user, body, active: 'customers' });
});

app.post('/admin/customers/:id/pricing', requireAdmin, (req, res) => {
  const c = db.prepare("SELECT * FROM users WHERE id = ? AND role = 'customer'").get(req.params.id);
  if (!c) return res.status(404).send('Customer not found');
  const products = db.prepare('SELECT * FROM products WHERE active = 1').all();
  const upsert = db.prepare(
    `INSERT INTO customer_prices (customer_id, product_id, price) VALUES (?,?,?)
     ON CONFLICT(customer_id, product_id) DO UPDATE SET price = excluded.price`
  );
  const del = db.prepare('DELETE FROM customer_prices WHERE customer_id = ? AND product_id = ?');
  const upOff = db.prepare(
    `INSERT INTO customer_offsets (customer_id, product_id, offset) VALUES (?,?,?)
     ON CONFLICT(customer_id, product_id) DO UPDATE SET offset = excluded.offset`
  );
  const delOff = db.prepare('DELETE FROM customer_offsets WHERE customer_id = ? AND product_id = ?');
  db.transaction(() => {
    for (const p of products) {
      const rawOff = String(req.body[`offset_${p.id}`] ?? '').trim();
      const off = parseFloat(rawOff);
      if (rawOff === '' || isNaN(off) || p.fixed_price != null) delOff.run(c.id, p.id);
      else upOff.run(c.id, p.id, off);
      const raw = String(req.body[`price_${p.id}`] ?? '').trim();
      if (raw === '') {
        del.run(c.id, p.id);
      } else {
        const price = parseFloat(raw);
        if (!isNaN(price) && price >= 0) upsert.run(c.id, p.id, price);
      }
    }
  })();
  flash(req, 'success', `Pricing saved for ${c.name}.`);
  res.redirect(`/admin/customers/${c.id}/pricing`);
});

// ---------- start ----------

app.listen(PORT, () => {
  console.log(`Aramega Order Portal running on http://localhost:${PORT}`);
  console.log('Default logins -> admin: admin/admin123, customer: demo/demo123');
});
