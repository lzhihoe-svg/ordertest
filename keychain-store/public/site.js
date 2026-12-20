// Shared by every shop page: the signed-in customer, prices, the cart count, and small helpers.
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids.filter((k) => k != null)); return n; };

const shop = {
  // Settings, prices and the customer. Pages wait for this before drawing prices.
  boot: fetch('/api/boot').then((r) => r.json()),
  async api(path, body) {
    let r;
    try { r = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
    catch { throw new Error('Could not reach the shop. Check your connection and try again.'); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), data, { status: r.status });
    return data;
  },
  money: (sen) => (shop.cfg?.currency || 'RM') + (sen / 100).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  // Price of one keychain: the row for its size, the column for the largest quantity break reached.
  unitPrice(size, qty) {
    const c = shop.cfg, row = c.prices[size]; let i = 0;
    c.tiers.forEach((t, n) => { if (qty >= t) i = n; });
    return row ? row[i] : null;
  },
  wa: (text) => 'https://wa.me/' + (shop.cfg?.whatsapp || '60122385365') + (text ? '?text=' + encodeURIComponent(text) : ''),
  show(msg, text) { msg.textContent = text; msg.classList.add('show'); },
  // A grid of ready-made designs: picture and title. Tapping one takes it to the keychain page to order.
  async readyGrid(box, limit, section) {
    let { ready } = await shop.api('/api/ready');
    if (section != null) ready = ready.filter((r) => r.section === section);
    box.replaceChildren(...ready.slice(0, limit || ready.length).map((r) => el('a', { className: 'shot', href: '/keychain?ready=' + r.slug },
      el('img', { src: r.img, width: 720, height: 720, loading: 'lazy', alt: r.title + ' acrylic keychain' }), el('h3', { textContent: r.title }))));
    return ready.length;
  },
  when: (iso) => new Date(iso).toLocaleString('en-MY', { dateStyle: 'medium', timeStyle: 'short' }),
  // Sends the visitor to sign in, then back to where they were.
  toLogin: () => location.replace('/login?next=' + encodeURIComponent(location.pathname + location.search)),
  // Puts one thing in the cart and goes straight to checkout (used for extra changes and HD files).
  async buyNow(item, backTo) {
    await shop.api('/api/cart/add', item);
    if (backTo) sessionStorage.setItem('backTo', backTo);
    location.href = '/checkout';
  },
  // The Full HD file without watermark, for a design the customer has bought it for.
  // iPhone and iPad answer a file download by replacing the page with a "View / Download" question.
  // There the picture opens in its own tab with a save button, and the page the customer is on stays as it is.
  apple: /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
  viewer(tab, url, name) {
    if (!tab || tab.closed) return;
    const d = tab.document; d.open();
    d.write('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Your keychain picture</title>'
      + '<style>body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;padding:20px;box-sizing:border-box;background:#f6fbef;color:#1c2416;font:500 16px/1.5 system-ui,sans-serif;text-align:center}'
      + 'img{max-width:100%;max-height:70vh;border-radius:20px;background:#fff;box-shadow:0 10px 40px rgba(28,36,22,.12)}'
      + 'button{font:600 17px system-ui,sans-serif;padding:15px 30px;border-radius:999px;border:1px solid #1f4a2c;background:#1f4a2c;color:#fff}p{margin:0;max-width:30ch}</style>'
      + '<img id="pic" alt="Your keychain design"><button id="save" hidden>Save picture</button><p id="tip">Press and hold the picture, then choose Save to Photos.</p>');
    d.close();
    d.getElementById('pic').src = url;
    // The save button hands the picture to the phone's own share sheet (Save Image, AirDrop, WhatsApp).
    fetch(url).then((r) => r.blob()).then((blob) => {
      const file = new tab.File([blob], name, { type: blob.type || 'image/jpeg' });
      if (!tab.navigator.canShare || !tab.navigator.canShare({ files: [file] })) return;
      const b = d.getElementById('save'); b.hidden = false;
      d.getElementById('tip').textContent = 'Or press and hold the picture to save it.';
      b.onclick = () => tab.navigator.share({ files: [file] }).catch(() => {});
    }).catch(() => {});
  },
  // Saves a picture without leaving the page, and shows it in a new tab.
  async savePicture(url, name, tab) {
    if (shop.apple) return shop.viewer(tab, url, name);
    if (tab && !tab.closed) tab.location.replace(url);
    const blob = await (await fetch(url)).blob();
    const a = el('a', { href: URL.createObjectURL(blob), download: name }); a.click();
  },
  async downloadHd(id, btn) {
    // The picture also opens in a new tab. The tab is opened now, on the tap, because browsers block tabs opened later.
    const tab = window.open('', '_blank');
    if (tab) tab.document.write('<title>Preparing your file</title><body style="margin:0;display:grid;place-items:center;height:100vh;font:600 18px system-ui;background:#f6fbef;color:#1c2416">Preparing your Full HD file…</body>');
    const label = btn.textContent; btn.disabled = true; btn.classList.add('busy');
    // The image service gives no live progress, so the percentage is an estimate that slows down as it nears the end.
    const t0 = Date.now(), tick = () => { const p = Math.min(95, Math.round(100 * (1 - Math.exp(-(Date.now() - t0) / 18000)))); btn.style.setProperty('--p', p + '%'); btn.textContent = 'Preparing your file… ' + p + '%'; };
    tick(); const timer = setInterval(tick, 500);
    try {
      const data = await shop.api('/api/design/' + id + '/hd');
      const b64 = data.data?.[0]?.b64_json;
      if (!b64) throw new Error('The file came back incomplete. Please try again.');
      let blob;
      if (data.mime === 'image/svg+xml') { // sample drawing from preview mode: enlarge it here
        const img = new Image(); img.src = 'data:image/svg+xml;base64,' + b64; await img.decode();
        const c = el('canvas', { width: 2048, height: 2048 }); c.getContext('2d').drawImage(img, 0, 0, 2048, 2048);
        blob = await new Promise((ok) => c.toBlob(ok, 'image/png'));
      } else blob = await (await fetch('data:image/png;base64,' + b64)).blob();
      const href = URL.createObjectURL(blob), name = 'keychain-studio-' + id + '-fullhd.png';
      if (shop.apple) shop.viewer(tab, href, name);
      else { el('a', { href, download: name }).click(); if (tab && !tab.closed) tab.location.replace(href); }
      clearInterval(timer); btn.textContent = 'Download again';
    } catch (e) { clearInterval(timer); if (tab) tab.close(); btn.textContent = label; alert(e.message); }
    btn.disabled = false; btn.classList.remove('busy');
  },
};

shop.boot.then((c) => {
  shop.cfg = c;
  const ready = () => {
    if (c.user && !c.user.guest) { $('acct').href = '/account'; $('acct').lastChild.textContent = 'My account'; $('acct').setAttribute('aria-label', 'My account'); }
    if (c.cart) { $('cartn').textContent = c.cart; $('cartn').hidden = false; }
    document.querySelectorAll('[data-wa]').forEach((a) => (a.href = shop.wa(a.dataset.wa || 'Hi Keychain Studio, I have a question about your acrylic keychains.')));
    const b = $('testbanner'), notes = [];
    if (c.demo) notes.push('sample drawings for now');
    if (c.testPay) notes.push('no money is taken');
    if (notes.length) { b.textContent = 'Preview site: ' + notes.join(', ') + '.'; b.hidden = false; }
    // Testing: one button in the top strip fills the form on this page with made-up details.
    if (c.testPay && window.mockFill) b.append(' ', el('button', { type: 'button', className: 'mockbtn', textContent: 'Fill test details', onclick: () => window.mockFill() }));
  };
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', ready) : ready();
}).catch(() => {});

// Phone and tablet menu: one button opens the page links and the account link.
document.addEventListener('DOMContentLoaded', () => {
  const btn = $('menubtn'), bar = btn && btn.closest('.bar');
  if (!btn) return;
  const set = (open) => { bar.classList.toggle('open', open); btn.setAttribute('aria-expanded', open); };
  btn.addEventListener('click', () => set(!bar.classList.contains('open')));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && bar.classList.contains('open')) { set(false); btn.focus(); } });
  document.addEventListener('click', (e) => { if (!bar.contains(e.target)) set(false); });
});
