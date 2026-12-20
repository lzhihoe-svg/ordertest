// Back end at /admin, behind the admin PIN: orders, print files, customers, messages, prices and settings.
import { json, esc, money, cleanText, settings, DEFAULTS, STATUSES, keep, IMAGE_TTL, seedream, connected, newImage, editImage, readImage, artPrompt, readyList, makeReady } from './shop.js';
import { STARTER } from './ready.js';
import { mentionsFlag } from './flags.js';

// Staff must compare any flag with the official one before the keychain is made.
const FLAG_CHECK = '<b style="display:inline-block;margin-top:6px;padding:3px 10px;border-radius:999px;background:#ffe2de;color:#8a1c12;font-size:13px">Flag in this design: check it against the official flag before making</b>';

const HEAD = '<link rel="icon" href="/mark.svg"><link rel="stylesheet" href="/site.css">';
const NAV = [['/admin', 'Orders'], ['/admin/customers', 'Customers'], ['/admin/messages', 'Messages'], ['/admin/ready', 'Ready-made'], ['/admin/settings', 'Prices and settings']];

function page(c, title, body, status = 200) {
  const nav = NAV.map(([href, label]) => `<a href="${href}"${href === c.section ? ' class="on" aria-current="page"' : ''}>${label}${href === '/admin/messages' && c.unread ? ` <b>${c.unread}</b>` : ''}</a>`).join('');
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · Keychain Studio back end</title>${HEAD}</head><body class="admin">
<header class="bar"><div class="bar-in"><a class="brand" href="/admin"><img src="/mark.svg" alt="" width="40" height="40"><div><b>Keychain <i>Studio</i></b><span>Back end</span></div></a><div class="bar-acts"><a class="btn ghost sm" href="/" target="_blank" rel="noopener">View shop</a><a class="btn ghost sm" href="/admin/logout">Log out</a></div></div></header>
<main><nav class="tabs" aria-label="Back end sections">${nav}</nav>${body}</main></body></html>`,
    { status, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } }
  );
}
const bare = (title, body, status = 200) =>
  new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>${HEAD}</head><body class="admin">${body}</body></html>`, { status, headers: { 'content-type': 'text/html;charset=utf-8', 'cache-control': 'no-store' } });
const back = (to) => new Response(null, { status: 303, headers: { location: to } });
const when = (iso) => (iso ? new Date(iso).toLocaleString('en-MY', { timeZone: 'Asia/Kuala_Lumpur', dateStyle: 'medium', timeStyle: 'short' }) : '');
const parse = (t, f) => { try { return JSON.parse(t) ?? f; } catch { return f; } };

// ---------- Login ----------

async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
const adminPin = (env) => String(env.ADMIN_PIN || '').trim();
const sessionToken = (env) => sha(`aramega-keychain-admin:${adminPin(env)}`);

const loginPage = (message = '', status = 200) =>
  bare('Back end login', `<main class="login"><div class="card"><img src="/mark.svg" alt="" width="84" height="84"><h1>Keychain store</h1><p class="sub">Enter the admin PIN to see orders.</p>
<form method="post" action="/admin/login"><input name="pin" type="password" inputmode="numeric" autocomplete="current-password" aria-label="Admin PIN" required autofocus>
<button class="btn go block">Open back end</button></form>${message ? `<p class="st err" role="alert">${esc(message)}</p>` : ''}</div></main>`, status);

async function login(c) {
  const lockKey = `lock:${c.ip}`, fails = parseInt(await c.env.KV.get(lockKey)) || 0;
  if (fails >= 5) return loginPage('Too many wrong attempts. Try again in 15 minutes.', 429);
  const pin = String((await c.req.formData().catch(() => new FormData())).get('pin') || '').trim();
  if (pin !== adminPin(c.env)) {
    await c.env.KV.put(lockKey, String(fails + 1), { expirationTtl: 900 });
    return loginPage('Wrong PIN.', 401);
  }
  return new Response(null, { status: 303, headers: { location: '/admin', 'set-cookie': `adm=${await sessionToken(c.env)}; Path=/admin; HttpOnly; Secure; SameSite=Lax; Max-Age=604800` } });
}

// ---------- Orders ----------

const WA_ICON = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>';

function customerWa(c, o, contact) {
  const digits = String(contact.phone || '').replace(/\D/g, '').replace(/^0/, '60');
  if (!digits) return '';
  return `https://wa.me/${digits}?text=${encodeURIComponent(`Hi ${contact.name}, this is Keychain Studio about your keychain order ${o.no}.\n`)}`;
}
const itemLine = (it) => (it.kind === 'keychain' ? `${it.qty} × keychain ${it.size} inch` : it.kind === 'credits' ? `${it.qty} × ${it.n} extra changes` : 'Full HD download');

const FILTERS = { make: ['To make', "status = 'paid'"], production: ['In production', "status = 'production'"], sent: ['Shipped or ready', "status IN ('shipped','ready')"], done: ['Completed', "status = 'completed'"], unpaid: ['Awaiting payment', "status = 'pending'"], cancelled: ['Cancelled', "status = 'cancelled'"] };

async function orderList(c) {
  const f = FILTERS[c.url.searchParams.get('s')] ? c.url.searchParams.get('s') : '';
  const counts = Object.fromEntries((await c.q('SELECT status, COUNT(*) AS n FROM orders GROUP BY status')).map((r) => [r.status, r.n]));
  const n = (k) => ({ make: counts.paid, production: counts.production, sent: (counts.shipped || 0) + (counts.ready || 0), done: counts.completed, unpaid: counts.pending, cancelled: counts.cancelled })[k] || 0;
  const orders = await c.q(`SELECT * FROM orders WHERE ${f ? FILTERS[f][1] : "status != 'cancelled'"} ORDER BY created DESC LIMIT 300`);
  const tabs = [['', 'All'], ...Object.entries(FILTERS).map(([k, v]) => [k, v[0]])]
    .map(([k, label]) => `<a href="/admin${k ? `?s=${k}` : ''}"${k === f ? ' class="on" aria-current="page"' : ''}>${label}${k ? ` <b>${n(k)}</b>` : ''}</a>`).join('');
  const rows = orders.map((o) => {
    const items = parse(o.items, []), contact = parse(o.contact, {}), first = items.find((i) => i.designId);
    return `<tr><td>${first ? `<a href="/admin/order/${o.no}"><img src="/admin/img/${first.designId}.jpg" alt="" loading="lazy"></a>` : ''}</td>
<td><a href="/admin/order/${o.no}"><b>${esc(o.no)}</b></a><br><small>${esc(when(o.created))}</small></td>
<td class="who">${esc(contact.name)}</td><td class="who">${items.map((i) => esc(itemLine(i))).join('<br>')}</td>
<td>${esc(money(c.env, o.total))}</td><td><span class="tag ${esc(o.status)}">${esc(STATUSES[o.status] || o.status)}</span></td>
<td class="end">${customerWa(c, o, contact) ? `<a class="btn wa sm" href="${esc(customerWa(c, o, contact))}" target="_blank" rel="noopener" aria-label="WhatsApp ${esc(contact.name)} about order ${esc(o.no)}">${WA_ICON}WhatsApp</a>` : ''}</td></tr>`;
  }).join('');
  const service = seedream(c.env) ? `Seedream on BytePlus (${c.env.SEEDREAM_MODEL || 'dola-seedream-5-5-261028'})` : c.env.OPENAI_API_KEY ? `OpenAI (${c.env.IMAGE_MODEL || 'gpt-image-2'})` : 'Not connected: the shop shows sample drawings';
  return page(c, 'Orders', `<div class="top"><h1>Orders</h1><a class="btn go" href="${esc(c.url.pathname + c.url.search)}">Refresh</a></div>
<nav class="tabs sub-tabs" aria-label="Filter by status">${tabs}</nav>
<div class="card tablewrap">${rows
    ? `<table class="orders"><thead><tr><th></th><th>Order</th><th>Customer</th><th>Items</th><th>Total</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
    : `<p class="empty-note"><b>${f ? `No orders under ${FILTERS[f][0].toLowerCase()}` : 'No orders yet'}</b>${f ? 'Choose All to see every order.' : 'Orders appear here when a customer checks out.'}</p>`}</div>
<div class="card service"><div><h2>Image service</h2><p class="sub">${esc(service)}. The test makes one real picture, which costs the same as one customer design.</p></div>
<button class="btn ghost" id="test" type="button">Test now</button><p class="st" id="testst" role="status"></p><img id="testim" alt="Test picture" hidden></div>
<script>document.getElementById('test').addEventListener('click',async(e)=>{const b=e.currentTarget,st=document.getElementById('testst'),im=document.getElementById('testim');b.disabled=true;im.hidden=true;st.className='st';st.textContent='Making one test picture. This takes up to a minute…';try{const r=await fetch('/admin/test',{method:'POST'});if(r.redirected)throw new Error('Your login has expired. Reload the page and enter the PIN again.');const d=await r.json();if(d.ok){st.textContent='Working. '+d.service+' answered in '+d.seconds+' seconds.';im.src='data:image/jpeg;base64,'+d.b64;im.hidden=false}else{st.className='st err';st.textContent='Not working. '+d.error}}catch(x){st.className='st err';st.textContent='Test failed. '+x.message}b.disabled=false});</script>`);
}

async function testService(c) {
  if (!connected(c.env)) return json({ ok: false, error: 'No API key is set. Add the secret ARK_API_KEY (Seedream) or OPENAI_API_KEY in Cloudflare, then deploy.' });
  const t = Date.now(), service = seedream(c.env) ? 'Seedream' : 'OpenAI';
  let ai, out = {};
  try {
    ai = await newImage(c.env, 'A simple flat sticker of a smiling green star on a plain white background.');
    out = await ai.json().catch(() => ({}));
  } catch (e) {
    return json({ ok: false, error: `Could not reach the image service: ${e?.message || e}` });
  }
  const seconds = Math.round((Date.now() - t) / 100) / 10, b64 = out.data?.[0]?.b64_json;
  if (ai.ok && b64) return json({ ok: true, service, seconds, b64 });
  const err = out.error || {};
  return json({ ok: false, error: `${service}: HTTP ${ai.status}${err.code ? ` · ${err.code}` : ''}${err.message ? ` · ${String(err.message).slice(0, 300)}` : ''}` });
}

async function orderDetail(c, no) {
  const o = await c.one('SELECT * FROM orders WHERE no = ?', no);
  if (!o) return page(c, 'Not found', '<div class="card">Order not found. <a href="/admin">Back to orders</a></div>', 404);
  const items = parse(o.items, []), contact = parse(o.contact, {}), delivery = parse(o.delivery, {}), a = delivery.address || {};
  const wa = customerWa(c, o, contact);
  const itemRows = items.map((it) => `<tr><td>${it.designId ? `<a href="/admin/design/${it.designId}?no=${o.no}"><img class="thumb" src="/admin/img/${it.designId}.jpg" alt="" loading="lazy"></a>` : ''}</td>
<td><b>${esc(it.title)}</b>${it.idea ? `<br><small>${esc(it.idea)}</small>` : ''}${mentionsFlag(it.idea) ? `<br>${FLAG_CHECK}` : ''}${it.kind === 'keychain' ? `<br><a href="/admin/design/${it.designId}?no=${o.no}">Print files and brief</a>` : ''}</td>
<td>${it.qty} × ${esc(money(c.env, it.unit))}</td><td class="num">${esc(money(c.env, it.total))}</td></tr>`).join('');
  const deliveryText = delivery.method === 'courier' ? `Courier to:<br>${[a.line1, a.line2, `${a.postcode} ${a.city}`, a.state].filter(Boolean).map(esc).join('<br>')}` : delivery.method === 'pickup' ? 'Self pickup' : 'Nothing to deliver (digital items only)';
  const options = Object.entries(STATUSES).filter(([k]) => o.physical || !['paid', 'production', 'shipped', 'ready'].includes(k)).map(([k, v]) => `<option value="${k}"${k === o.status ? ' selected' : ''}>${v}</option>`).join('');
  return page(c, o.no, `<div class="top"><h1><a href="/admin">Orders</a><i>/</i>${esc(o.no)}</h1><span class="tag ${esc(o.status)}">${esc(STATUSES[o.status] || o.status)}</span></div>
<div class="two wide-left"><div>
<div class="card"><h2>Items</h2><table class="items">${itemRows}
<tr><td></td><td colspan="2">Subtotal</td><td class="num">${esc(money(c.env, o.subtotal))}</td></tr>
<tr><td></td><td colspan="2">Delivery</td><td class="num">${esc(money(c.env, o.shipping))}</td></tr>
<tr><td></td><td colspan="2"><b>Total</b></td><td class="num"><b>${esc(money(c.env, o.total))}</b></td></tr></table></div>
${o.note ? `<div class="card"><h2>Customer's note</h2><pre>${esc(o.note)}</pre></div>` : ''}
<div class="card danger"><h2>Delete this order</h2><p class="sub">Removes the order and the customer's details on it. Changes or HD files already handed over stay with the customer. This cannot be undone.</p><form method="post" action="/admin/order/${o.no}/delete" onsubmit="return confirm('Delete order ${esc(o.no)}? This cannot be undone.')"><button class="btn del">Delete order</button></form></div>
</div><div>
<div class="card"><h2>Status</h2><form method="post" action="/admin/order/${o.no}/status" class="stack">
<label>Order status<select name="status">${options}</select></label>
${o.physical ? `<label>Courier tracking number<input name="tracking" value="${esc(o.tracking)}" maxlength="60" placeholder="Shown to the customer"></label>` : ''}
<button class="btn dark">Save</button></form>
${o.status === 'pending' ? '<p class="st">Not paid yet. Choosing a paid status here hands over the items, as if the customer had paid (use it for bank transfers).</p>' : ''}</div>
<div class="card"><h2>Payment</h2><table><tr><th>Placed</th><td>${esc(when(o.created))}</td></tr><tr><th>Paid</th><td>${o.paid_at ? esc(when(o.paid_at)) : 'Not yet'}</td></tr><tr><th>Method</th><td>${esc(o.pay_method || '-')}</td></tr><tr><th>Reference</th><td>${esc(o.pay_ref || '-')}</td></tr></table></div>
<div class="card"><h2>Customer</h2><table><tr><th>Name</th><td>${esc(contact.name)}</td></tr><tr><th>Phone</th><td>${esc(contact.phone)}</td></tr><tr><th>Email</th><td><a href="mailto:${esc(contact.email)}">${esc(contact.email)}</a></td></tr><tr><th>Delivery</th><td>${deliveryText}</td></tr></table>
${wa ? `<a class="btn wa block" href="${esc(wa)}" target="_blank" rel="noopener" style="margin-top:14px">${WA_ICON}WhatsApp customer about this order</a>` : ''}</div>
</div></div>`);
}

async function setStatus(c, no) {
  const o = await c.one('SELECT * FROM orders WHERE no = ?', no), f = await c.req.formData();
  const status = String(f.get('status') || '');
  if (!o || !STATUSES[status]) return new Response('Bad request', { status: 400 });
  const becomesPaid = o.status === 'pending' && !['pending', 'cancelled'].includes(status);
  await c.q('UPDATE orders SET status=?, tracking=?, pay_method=?, pay_ref=?, paid_at=? WHERE no=?', status, cleanText(f.get('tracking') ?? o.tracking, 60),
    becomesPaid ? 'manual' : o.pay_method, becomesPaid ? 'Marked paid in back end' : o.pay_ref, becomesPaid ? new Date().toISOString() : o.paid_at, no);
  if (becomesPaid) {
    for (const it of parse(o.items, [])) {
      if (it.kind === 'credits') await c.q('UPDATE users SET credits = credits + ?, bought = bought + ? WHERE id = ?', it.n * it.qty, it.n * it.qty, o.user_id);
      if (it.kind === 'hd') await c.q('UPDATE designs SET hd = 1 WHERE id = ?', it.designId);
      if (it.designId) await keep(c, it.designId);
    }
  }
  return back(`/admin/order/${no}`);
}

// ---------- Print files for one design ----------

const ART = {
  fhd: { size: '1920x1920', seedreamSize: '2048x2048', quality: 'medium', label: 'Full HD' },
  shd: { size: '2880x2880', seedreamSize: '2880x2880', quality: 'high', label: 'Super HD' },
};
const artSize = (env, a) => (seedream(env) ? a.seedreamSize : a.size);
const artLabel = (env, a) => `${a.label} (${artSize(env, a).split('x')[0]} px)`;

async function designDetail(c, id) {
  const d = await c.one('SELECT d.*, u.name, u.email FROM designs d LEFT JOIN users u ON u.id = d.user_id WHERE d.id = ?', id);
  if (!d) return page(c, 'Not found', '<div class="card">Design not found. <a href="/admin">Back to orders</a></div>', 404);
  const no = /^AK\d{6}-[A-Z0-9]{4}$/.test(c.url.searchParams.get('no') || '') ? c.url.searchParams.get('no') : '';
  const changes = parse(d.changes, []);
  const brief = [`Idea: ${d.idea}`, ...changes.map((x, i) => `Change ${i + 1}: ${x}`)].join('\n');
  const artButtons = Object.entries(ART).map(([k, a]) => `<button class="btn ${k === 'fhd' ? 'go' : 'ghost'}" type="button" data-art="${k}" data-raw="0">Transparent PNG · ${artLabel(c.env, a)}</button>`).join('');
  const rawLinks = Object.entries(ART).map(([k, a]) => `<a href="#" data-art="${k}" data-raw="1">${artLabel(c.env, a)}</a>`).join(' · ');
  const sample = d.mime !== 'image/jpeg';
  return page(c, `Design ${id}`, `<div data-id="${id}" data-no="${esc(no || id)}" id="design"><div class="top"><h1><a href="/admin">Orders</a><i>/</i>${no ? `<a href="/admin/order/${no}">${no}</a><i>/</i>` : ''}Design</h1></div>
<div class="two"><div>
<div class="card"><img id="im" src="/admin/img/${id}.jpg" alt="Customer's mockup"><p class="st">The mockup the customer approved, without watermark.${sample ? ' This one is a sample drawing from preview mode.' : ''}</p></div>
<div class="card"><h2>Customer's brief</h2><pre>${esc(brief)}</pre>${mentionsFlag(brief) ? FLAG_CHECK : ''}</div>
</div><div>
<div class="card"><h2>Print files</h2><p class="sub">Artwork only, transparent background, without the acrylic, hole, ring or chain. Each size is made the first time you click and is then saved. ${seedream(c.env) ? 'Each takes about half a minute. Full HD costs about as much as 4 customer designs and Super HD about 8, so use them for paid orders.' : 'Full HD takes about 40 seconds, Super HD about 2 minutes and costs roughly as much as 15 customer designs, so use it only for paid orders.'}</p>
<div class="inline">${artButtons}</div><p class="st" id="artst">${sample || !connected(c.env) ? 'Print files need the image service to be connected, and a real (not sample) design.' : ''}</p><div id="artprev"></div>
<p class="st">Raw files exactly as the AI returned them (PNG): ${rawLinks} · <a href="/admin/img/${id}.jpg" download="${esc(no || id)}-mockup.jpg">Mockup</a></p></div>
<div class="card"><h2>Vector trace</h2><p class="sub">Automatic trace of the mockup for Illustrator. A starting point, not print-ready.</p>
<div class="inline"><button class="btn ghost" id="svg" type="button">Download SVG</button><label class="inline">Detail <select id="cols"><option value="8">Simple (8 colours)</option><option value="16" selected>Normal (16 colours)</option><option value="32">Fine (32 colours)</option></select></label></div><p class="st" id="st"></p></div>
<div class="card"><h2>Colours in this design</h2><p class="sub">Screen colour codes, largest area first. Tap one to copy.</p><div id="pal"></div></div>
</div></div></div><script src="/vendor/imagetracer.js"></script><script src="/admin-tools.js"></script>`);
}

// Artwork alone (no acrylic, no hardware) at print resolution. Made once, then kept.
// The image service's reply is passed straight through to the browser and to storage; the admin page unpacks it.
async function artFile(c, id, kind) {
  const spec = ART[kind], key = `art:${id}:${kind}`, env = c.env;
  const headers = { 'content-type': 'application/json', 'cache-control': 'private, no-store' };
  if (c.url.searchParams.has('redo')) await env.KV.delete(key);
  const cached = await env.KV.get(key, 'stream');
  if (cached) return new Response(cached, { headers });
  if (!connected(env)) return json({ error: 'The image service is not connected.' }, 503);
  const { value, metadata } = await env.KV.getWithMetadata(`img:${id}`, 'arrayBuffer');
  if (!value) return json({ error: 'This design has expired.' }, 404);
  if ((metadata?.mime || 'image/jpeg') !== 'image/jpeg') return json({ error: 'This is a sample drawing from preview mode, so there is no artwork to extract.' }, 400);
  const ai = await editImage(env, value, artPrompt(seedream(env)), { format: 'png', size: artSize(env, spec), quality: spec.quality, transparent: seedream(env) });
  if (!ai.ok) return (await readImage(ai)).error;
  const [store, send] = ai.body.tee();
  c.ctx.waitUntil(env.KV.put(key, store));
  return new Response(send, { headers });
}

async function cleanImage(c, id) {
  const { value, metadata } = await c.env.KV.getWithMetadata(`img:${id}`, 'arrayBuffer');
  if (!value) return new Response('Not found', { status: 404 });
  return new Response(value, { headers: { 'content-type': metadata?.mime || 'image/jpeg', 'cache-control': 'private, max-age=86400' } });
}

// ---------- Customers ----------

async function customers(c) {
  const rows = await c.q("SELECT u.*, (SELECT COUNT(*) FROM designs d WHERE d.user_id = u.id) AS designs, (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id AND o.status NOT IN ('pending','cancelled')) AS orders FROM users u WHERE guest = 0 ORDER BY created DESC LIMIT 300");
  const guests = await c.one('SELECT COUNT(*) AS n FROM users WHERE guest = 1');
  const body = rows.map((u) => `<tr><td class="who">${esc(u.name)}<br><small>${esc(u.email)}</small></td><td>${esc(u.phone)}</td><td>${u.designs}</td><td>${u.orders}</td>
<td><form method="post" action="/admin/customer/${u.id}/credits" class="inline"><input name="credits" type="number" min="0" max="9999" value="${u.credits}" aria-label="Changes left for ${esc(u.name)}" style="width:86px"><button class="btn ghost sm">Save</button></form></td>
<td class="end"><form method="post" action="/admin/customer/${u.id}/password" class="inline" onsubmit="return confirm('Set a new password for ${esc(u.name)}?')"><input name="password" minlength="8" maxlength="100" placeholder="New password" aria-label="New password for ${esc(u.name)}" style="width:150px" required><button class="btn ghost sm">Set</button></form></td></tr>`).join('');
  return page(c, 'Customers', `<div class="top"><h1>Customers</h1></div>
<p class="sub">Customers with an account. ${guests.n} visitor${guests.n === 1 ? '' : 's'} tried the designer without signing up. If a customer forgets their password, set a new one here and send it to them.</p>
<div class="card tablewrap">${body
    ? `<table class="orders"><thead><tr><th>Customer</th><th>Phone</th><th>Designs</th><th>Paid orders</th><th>Changes left</th><th>Reset password</th></tr></thead><tbody>${body}</tbody></table>`
    : '<p class="empty-note"><b>No customer accounts yet</b>They appear here when a visitor signs up.</p>'}</div>`);
}

// ---------- Messages ----------

async function messages(c) {
  const rows = await c.q('SELECT * FROM messages ORDER BY done, created DESC LIMIT 200');
  const body = rows.map((m) => `<div class="card${m.done ? ' faded' : ''}"><div class="top"><h2>${esc(m.name)} <small>${esc(when(m.created))}</small></h2>
<form method="post" action="/admin/message/${m.id}/${m.done ? 'open' : 'done'}"><button class="btn ghost sm">${m.done ? 'Mark as not handled' : 'Mark as handled'}</button></form></div>
<pre>${esc(m.message)}</pre><p class="st"><a href="mailto:${esc(m.email)}">${esc(m.email)}</a>${m.phone ? ` · <a href="https://wa.me/${esc(m.phone.replace(/\D/g, '').replace(/^0/, '60'))}" target="_blank" rel="noopener">${esc(m.phone)}</a>` : ''}</p></div>`).join('');
  return page(c, 'Messages', `<div class="top"><h1>Messages</h1></div>${body || '<div class="card"><p class="empty-note"><b>No messages yet</b>Messages from the Contact us page appear here.</p></div>'}`);
}

// ---------- Prices and settings ----------

const rm = (sen) => (sen / 100).toFixed(2);
const sen = (v) => Math.round(parseFloat(v) * 100);

async function settingsPage(c, saved = false, error = '') {
  const S = await settings(c);
  const grid = S.sizes.map((s, r) => `<tr><th><input name="size${r}" value="${esc(s)}" inputmode="decimal" aria-label="Size ${r + 1} in inches" class="num-in"> inch</th>${S.tiers.map((_, i) => `<td><input name="p${r}_${i}" value="${rm(S.prices[s][i])}" inputmode="decimal" aria-label="Price each for ${esc(s)} cm at ${S.tiers[i]} pieces" class="num-in"></td>`).join('')}</tr>`).join('');
  return page(c, 'Prices and settings', `<div class="top"><h1>Prices and settings</h1></div>
${saved ? '<p class="okmsg" role="status">Saved. New prices apply to carts and new orders straight away. Orders already placed keep their prices.</p>' : ''}${error ? `<p class="msg show" role="alert">${esc(error)}</p>` : ''}
<form method="post" action="/admin/settings">
<div class="card"><h2>Keychain price each (${esc(c.env.CURRENCY || 'RM')})</h2><p class="sub">One row per size (longest side). One column per quantity break: the price applies from that quantity up to the next break. The first quantity is the smallest order you accept.</p>
<div class="tablewrap flush"><table class="grid"><thead><tr><th>From quantity</th>${S.tiers.map((t, i) => `<th><input name="tier${i}" value="${t}" inputmode="numeric" aria-label="Quantity break ${i + 1}" class="num-in"></th>`).join('')}</tr></thead><tbody>${grid}</tbody></table></div></div>
<div class="card"><h2>Design changes and downloads</h2><div class="fields three">
<label>Free changes per new customer<input name="freeChanges" value="${S.freeChanges}" inputmode="numeric"></label>
<label>Full HD download, no watermark (${esc(c.env.CURRENCY || 'RM')})<input name="hdPrice" value="${rm(S.hdPrice)}" inputmode="decimal"></label><span></span>
${S.packs.map((p, i) => `<label>Pack ${i + 1}: number of changes<input name="packN${i}" value="${p.n}" inputmode="numeric"></label><label>Pack ${i + 1}: price (${esc(c.env.CURRENCY || 'RM')})<input name="packP${i}" value="${rm(p.price)}" inputmode="decimal"></label><span></span>`).join('')}
</div></div>
<div class="card"><h2>Your design rules</h2><p class="sub">Extra do's and don'ts for the AI designer, one per line. They are added to every new design and every change, on top of the built-in rules. Write them plainly, for example: "Never draw real brand logos" or "Names are always in capital letters".</p>
<label class="wide"><span class="vh">Design rules</span><textarea name="houseRules" maxlength="3000" rows="8" style="width:100%" placeholder="One rule per line">${esc(S.houseRules || '')}</textarea></label></div>
<div class="card"><h2>Delivery</h2><div class="fields three">
<label>Courier, Peninsular Malaysia (${esc(c.env.CURRENCY || 'RM')})<input name="shipWest" value="${rm(S.shipWest)}" inputmode="decimal"></label>
<label>Courier, Sabah, Sarawak and Labuan (${esc(c.env.CURRENCY || 'RM')})<input name="shipEast" value="${rm(S.shipEast)}" inputmode="decimal"></label><span></span>
<label class="wide">Production time shown to customers<input name="leadTime" value="${esc(S.leadTime)}" maxlength="80"></label></div></div>
<div class="inline" style="margin-top:16px"><button class="btn go">Save prices and settings</button></div></form>`);
}

async function saveSettings(c) {
  const f = await c.req.formData(), S = await settings(c), g = (k) => String(f.get(k) ?? '').trim();
  const next = { ...DEFAULTS, sizes: [], tiers: [], prices: {}, packs: [] };
  const bad = (m) => settingsPage(c, false, m);
  for (let i = 0; i < S.tiers.length; i++) next.tiers.push(parseInt(g(`tier${i}`)));
  if (next.tiers.some((t, i) => !(t >= 1) || (i && t <= next.tiers[i - 1]))) return bad('Quantity breaks must be whole numbers that go up from left to right. Nothing was saved.');
  for (let r = 0; r < S.sizes.length; r++) {
    const size = String(parseFloat(g(`size${r}`)));
    if (!(parseFloat(size) > 0 && parseFloat(size) <= 30) || next.prices[size]) return bad('Each size must be a different number of centimetres. Nothing was saved.');
    const row = S.tiers.map((_, i) => sen(g(`p${r}_${i}`)));
    if (row.some((p) => !(p > 0))) return bad(`Every price for the ${size} inch row must be more than 0. Nothing was saved.`);
    next.sizes.push(size); next.prices[size] = row;
  }
  for (let i = 0; i < S.packs.length; i++) {
    const p = { n: parseInt(g(`packN${i}`)), price: sen(g(`packP${i}`)) };
    if (!(p.n >= 1 && p.price >= 0) || next.packs.some((x) => x.n === p.n)) return bad('Each pack needs a different number of changes and a price. Nothing was saved.');
    next.packs.push(p);
  }
  next.freeChanges = parseInt(g('freeChanges')); next.hdPrice = sen(g('hdPrice')); next.shipWest = sen(g('shipWest')); next.shipEast = sen(g('shipEast')); next.leadTime = cleanText(g('leadTime'), 80); next.houseRules = String(f.get('houseRules') || '').replace(/\r/g, '').slice(0, 3000).trim();
  if (!(next.freeChanges >= 0 && next.hdPrice >= 0 && next.shipWest >= 0 && next.shipEast >= 0)) return bad('Please check the numbers: one of them is missing. Nothing was saved.');
  await c.q("INSERT INTO settings(k, v) VALUES('store2', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", JSON.stringify(next));
  return back('/admin/settings?saved=1');
}

// ---------- Ready-made designs made with the image service ----------

const SECTIONS = { '': 'Main collection', malaysia: 'Malaysia' };
async function readyPage(c) {
  const all = await readyList(c), made = all.filter((r) => r.made), have = new Set(all.map((r) => r.slug));
  const todo = STARTER.filter(([slug]) => !have.has(slug)).map(([slug, title, section, prompt]) => ({ slug, title, section, prompt }));
  const count = (sec) => all.filter((r) => r.section === sec).length;
  const cards = made.map((r) => `<div class="rcard"><img src="${r.img}" alt="" loading="lazy"><b>${esc(r.title)}</b><span class="st">${esc(SECTIONS[r.section] || r.section)}</span><form method="post" action="/admin/ready/${r.slug}/delete" onsubmit="return confirm('Remove this design from the shop?')"><button class="btn ghost sm">Remove</button></form></div>`).join('');
  return page(c, 'Ready-made designs', `<div class="top"><h1>Ready-made designs</h1></div>
<p class="sub">The shop shows ${count('')} designs in the main collection and ${count('malaysia')} in the Malaysia section. ${all.length - made.length} of them came with the site; the rest are made here with the image service. Each one you make uses one picture from your image account.</p>
${todo.length ? `<div class="card"><h2>Starter set</h2><p class="sub">${todo.length} prepared designs are not made yet (${todo.filter((t) => !t.section).length} for the main collection, ${todo.filter((t) => t.section).length} Malaysia themed). They are made one at a time; keep this page open until it finishes.</p><div class="inline"><button class="btn go" id="starter" type="button">Make the starter set (${todo.length} pictures)</button><span id="prog" class="st" role="status"></span></div></div>` : ''}
<div class="card"><h2>Make one design</h2><form id="one"><div class="fields">
<label>Title shown in the shop<input name="title" maxlength="40" required></label>
<label>Section<select name="section"><option value="">Main collection</option><option value="malaysia">Malaysia</option></select></label>
<label class="wide">What it shows, with any words in quotation marks<textarea name="prompt" maxlength="500" rows="3" style="width:100%" required placeholder="A red hibiscus flower with green leaves, with the word 'Malaysia'."></textarea></label></div>
<div class="inline" style="margin-top:12px"><button class="btn go">Make this design</button><span id="onemsg" class="st" role="status"></span></div></form></div>
<div class="card"><h2>Made here</h2>${cards ? `<div class="rgrid">${cards}</div><p class="st" style="margin-top:12px">Not happy with one? Remove it and make it again; every try comes out different.</p>` : '<p class="sub">Nothing yet.</p>'}</div>
<style>.rgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:16px}.rcard{display:grid;gap:6px;justify-items:start}.rcard img{width:100%;aspect-ratio:1;object-fit:cover;border-radius:16px;background:#f2f4ee}</style>
<script>
const TODO = ${JSON.stringify(todo).replace(/</g, '\\u003c')};
const make = async (d) => { const r = await fetch('/admin/ready/make', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(d) }); const j = await r.json().catch(() => ({ error: 'The server did not answer.' })); if (!j.ok) throw new Error(j.error || 'Could not make it.'); };
const sb = document.getElementById('starter');
if (sb) sb.onclick = async () => {
  sb.disabled = true; const prog = document.getElementById('prog'); let done = 0; const failed = [];
  for (const d of TODO) { prog.textContent = 'Making ' + (done + failed.length + 1) + ' of ' + TODO.length + ': ' + d.title + '…'; try { await make(d); done++; } catch (e) { failed.push(d.title + ' (' + e.message + ')'); } }
  if (failed.length) { prog.textContent = done + ' made. Not made: ' + failed.join('; ') + '. Press the button again to retry those.'; sb.disabled = false; } else location.reload();
};
document.getElementById('one').onsubmit = async (e) => {
  e.preventDefault(); const f = e.target, msg = document.getElementById('onemsg'), b = f.querySelector('button'); b.disabled = true; msg.textContent = 'Making it… up to a minute.';
  try { await make({ title: f.title.value, section: f.section.value, prompt: f.prompt.value }); location.reload(); } catch (err) { msg.textContent = err.message; b.disabled = false; }
};
</script>`);
}

async function readyMake(c) {
  const b = await c.req.json().catch(() => ({}));
  const title = cleanText(b.title, 40), prompt = cleanText(b.prompt, 500), section = SECTIONS[b.section] ? b.section : '';
  const slug = (/^[a-z0-9-]{2,40}$/.test(b.slug || '') ? b.slug : title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')).slice(0, 40);
  if (title.length < 2 || slug.length < 2) return json({ error: 'Please give the design a title.' }, 400);
  if (prompt.length < 10) return json({ error: 'Please describe what the design shows.' }, 400);
  if ((await readyList(c)).some((r) => r.slug === slug)) return json({ error: 'A design with that title already exists. Remove it first, or use another title.' }, 400);
  try { const r = await makeReady(c, { slug, title, section, prompt }); return json(r, r.ok ? 200 : 502); }
  catch (e) { console.log('ready make failed', e?.stack || e); return json({ error: 'The image service did not answer. Please try again.' }, 502); }
}

// ---------- Routes ----------

export async function adminRoutes(c) {
  const { req, env, url } = c, path = url.pathname, post = req.method === 'POST';
  if (!adminPin(env)) return bare('Back end', '<main class="login"><div class="card">The back end is switched off: no admin PIN is set.</div></main>', 503);
  if (path === '/admin/login' && post) return login(c);
  if (path === '/admin/logout') return new Response(null, { status: 303, headers: { location: '/admin', 'set-cookie': 'adm=; Path=/admin; HttpOnly; Secure; SameSite=Lax; Max-Age=0' } });
  const cookie = (req.headers.get('cookie') || '').match(/(?:^|;\s*)adm=([a-f0-9]{64})/);
  if (!cookie || cookie[1] !== (await sessionToken(env))) return path === '/admin' ? loginPage() : back('/admin');

  c.unread = (await c.one('SELECT COUNT(*) AS n FROM messages WHERE done = 0')).n;
  c.section = NAV.map((n) => n[0]).filter((h) => h !== '/admin' && path.startsWith(h.replace(/s$/, '')))[0] || '/admin';
  const NO = '(AK\\d{6}-[A-Z0-9]{4})';
  let m;
  if (path === '/admin') return orderList(c);
  if ((m = path.match(new RegExp(`^/admin/order/${NO}$`)))) return orderDetail(c, m[1]);
  if ((m = path.match(new RegExp(`^/admin/order/${NO}/status$`))) && post) return setStatus(c, m[1]);
  if ((m = path.match(new RegExp(`^/admin/order/${NO}/delete$`))) && post) { await c.q('DELETE FROM orders WHERE no = ?', m[1]); return back('/admin'); }
  if ((m = path.match(/^\/admin\/design\/([a-z0-9]{12})$/))) return designDetail(c, m[1]);
  if ((m = path.match(/^\/admin\/img\/([a-z0-9]{12})\.jpg$/))) return cleanImage(c, m[1]);
  if ((m = path.match(/^\/admin\/file\/([a-z0-9]{12})\/(fhd|shd)\.png$/))) return artFile(c, m[1], m[2]);
  if (path === '/admin/test' && post) return testService(c);
  if (path === '/admin/customers') return customers(c);
  if ((m = path.match(/^\/admin\/customer\/([a-z0-9]{12})\/credits$/)) && post) {
    const n = parseInt((await req.formData()).get('credits'));
    if (n >= 0 && n <= 9999) await c.q('UPDATE users SET credits = ? WHERE id = ?', n, m[1]);
    return back('/admin/customers');
  }
  if ((m = path.match(/^\/admin\/customer\/([a-z0-9]{12})\/password$/)) && post) {
    const p = String((await req.formData()).get('password') || '');
    if (p.length >= 8 && p.length <= 100) { await c.q('UPDATE users SET pass = ? WHERE id = ?', await c.db.hash(p), m[1]); await c.q('DELETE FROM sessions WHERE user_id = ?', m[1]); }
    return back('/admin/customers');
  }
  if (path === '/admin/messages') return messages(c);
  if ((m = path.match(/^\/admin\/message\/(\d+)\/(done|open)$/)) && post) { await c.q('UPDATE messages SET done = ? WHERE id = ?', m[2] === 'done' ? 1 : 0, parseInt(m[1])); return back('/admin/messages'); }
  if (path === '/admin/ready') return readyPage(c);
  if (path === '/admin/ready/make' && post) return readyMake(c);
  if ((m = path.match(/^\/admin\/ready\/([a-z0-9-]{2,40})\/delete$/)) && post) { await c.q('DELETE FROM ready WHERE slug = ?', m[1]); await env.KV.delete(`rdy:${m[1]}`); return back('/admin/ready'); }
  if (path === '/admin/settings') return post ? saveSettings(c) : settingsPage(c, url.searchParams.has('saved'));
  return new Response('Not found', { status: 404 });
}
