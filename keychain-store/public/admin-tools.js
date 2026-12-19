// Production tools on an order page in /admin: print files, colour palette, SVG trace for Illustrator.
(() => {
  const img = document.getElementById('im'), root = document.getElementById("design"), id = root.dataset.id, no = root.dataset.no;
  const $ = (i) => document.getElementById(i);
  const hex = (r, g, b) => '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();

  function pixels() {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    return ctx.getImageData(0, 0, c.width, c.height);
  }

  // Main colours: count coarse colour buckets, then keep the biggest ones that are clearly different.
  function palette(d) {
    const buckets = new Map(); let total = 0;
    for (let i = 0; i < d.data.length; i += 4 * 5) {
      const r = d.data[i], g = d.data[i + 1], b = d.data[i + 2];
      if (r > 238 && g > 238 && b > 238) continue; // white background
      const k = (r >> 4 << 8) | (g >> 4 << 4) | (b >> 4);
      const e = buckets.get(k) || [0, 0, 0, 0];
      e[0]++; e[1] += r; e[2] += g; e[3] += b; buckets.set(k, e); total++;
    }
    const picked = [];
    for (const [n, r, g, b] of [...buckets.values()].sort((a, b) => b[0] - a[0])) {
      const c = [Math.round(r / n), Math.round(g / n), Math.round(b / n)];
      const near = picked.find((p) => Math.hypot(p.c[0] - c[0], p.c[1] - c[1], p.c[2] - c[2]) < 48);
      if (near) near.n += n; else if (picked.length < 8) picked.push({ c, n });
    }
    return picked.filter((p) => p.n / total > 0.01).sort((a, b) => b.n - a.n).map((p) => ({ hex: hex(...p.c), share: Math.round((p.n / total) * 100) }));
  }

  function showPalette() {
    const box = $('pal');
    box.replaceChildren(...palette(pixels()).map((p) => {
      const chip = document.createElement('button');
      chip.type = 'button'; chip.className = 'chip'; chip.title = 'Tap to copy';
      chip.innerHTML = `<i style="background:${p.hex}"></i><b>${p.hex}</b><small>${p.share}%</small>`;
      chip.onclick = () => navigator.clipboard?.writeText(p.hex).then(() => { chip.classList.add('ok'); setTimeout(() => chip.classList.remove('ok'), 900); });
      return chip;
    }));
  }
  if (img.complete && img.naturalWidth) showPalette(); else img.addEventListener('load', showPalette);

  // Artwork PNG: the server returns the artwork on solid magenta; remove the magenta, tidy the edge, crop.
  function cutOut(image) {
    const c = document.createElement('canvas');
    const w = (c.width = image.naturalWidth), h = (c.height = image.naturalHeight);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(image, 0, 0);
    const d = ctx.getImageData(0, 0, w, h), px = d.data;
    const tint = (i) => Math.min(px[i], px[i + 2]) - px[i + 1]; // how magenta a pixel is
    const keyed = px[3] !== 0 || px[(w - 1) * 4 + 3] !== 0; // opaque corners: magenta backdrop to remove. Already transparent: leave the pixels alone.
    if (keyed) for (let i = 0; i < px.length; i += 4) if (px[i] > 170 && px[i + 2] > 170 && tint(i) > 110) px[i + 3] = 0;
    for (let pass = 0, passes = keyed ? Math.max(2, Math.round(w / 512)) : 0; pass < passes; pass++) { // peel the pink fringe left on the outline
      const kill = [];
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = (y * w + x) * 4;
        if (!px[i + 3] || tint(i) < 45) continue;
        if (!px[i - 1] || !px[i + 7] || !px[i - w * 4 + 3] || !px[i + w * 4 + 3]) kill.push(i);
      }
      kill.forEach((i) => (px[i + 3] = 0));
    }
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (px[(y * w + x) * 4 + 3]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    ctx.putImageData(d, 0, 0);
    if (x1 <= x0) return c;
    const pad = 12, out = document.createElement('canvas');
    out.width = x1 - x0 + 1 + pad * 2; out.height = y1 - y0 + 1 + pad * 2;
    out.getContext('2d').drawImage(c, x0, y0, x1 - x0 + 1, y1 - y0 + 1, pad, pad, x1 - x0 + 1, y1 - y0 + 1);
    return out;
  }

  // Print files. The server sends the AI's reply (JSON holding a PNG on solid magenta); unpack it here.
  async function fetchArt(kind, redo) {
    const r = await fetch(`/admin/file/${id}/${kind}.png${redo ? '?redo=1' : ''}`);
    if (r.redirected) throw new Error('Your login has expired. Reload the page and enter the PIN again.');
    const data = await r.json().catch(() => null);
    if (!r.ok) throw new Error(data?.error || 'Please try again.');
    if (!data?.data?.[0]?.b64_json) { if (!redo) return fetchArt(kind, true); throw new Error('The file came back incomplete. Please try again.'); }
    return (await fetch('data:image/png;base64,' + data.data[0].b64_json)).blob();
  }
  const saveAs = (blob, name) => { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click(); return a.href; };
  const NAMES = { fhd: 'fullhd', shd: 'superhd' }, WAIT = { fhd: 'up to a minute', shd: 'up to 2 minutes' };
  let busy = false;

  document.querySelectorAll('[data-art]').forEach((btn) => btn.addEventListener('click', async (e) => {
    e.preventDefault();
    if (busy) return;
    const kind = btn.dataset.art, raw = btn.dataset.raw === '1', st = $('artst');
    busy = true; document.querySelectorAll('button[data-art]').forEach((b) => (b.disabled = true));
    st.textContent = `Preparing the ${NAMES[kind] === 'superhd' ? 'Super HD' : 'Full HD'} artwork. The first time takes ${WAIT[kind]}; keep this page open…`;
    try {
      const blob = await fetchArt(kind);
      if (raw) { saveAs(blob, `${no}-raw-${NAMES[kind]}.png`); st.textContent = 'Raw PNG downloaded, exactly as the AI returned it.'; }
      else {
        const image = new Image(); image.src = URL.createObjectURL(blob); await image.decode();
        const out = cutOut(image);
        const href = saveAs(await new Promise((ok) => out.toBlob(ok, 'image/png')), `${no}-artwork-${NAMES[kind]}.png`);
        const prev = new Image(); prev.src = href; prev.alt = 'Artwork only, transparent background';
        $('artprev').replaceChildren(prev);
        st.textContent = `Transparent PNG downloaded (${out.width} x ${out.height} px). Compare it with the approved mockup before printing.`;
      }
    } catch (err) { st.textContent = 'Could not prepare the artwork. ' + err.message; }
    busy = false; document.querySelectorAll('button[data-art]').forEach((b) => (b.disabled = false));
  }));

  $('svg').addEventListener('click', () => {
    const btn = $('svg'), st = $('st'), colours = parseInt($('cols').value);
    btn.disabled = true; st.textContent = 'Tracing the image into vector shapes. This takes 10 to 30 seconds…';
    setTimeout(() => {
      try {
        const opts = { numberofcolors: colours, colorsampling: 2, colorquantcycles: 4, ltres: 1, qtres: 1, pathomit: 16, blurradius: 2, blurdelta: 64, strokewidth: 1, roundcoords: 1, linefilter: true, viewbox: true, desc: false };
        const svg = ImageTracer.getsvgstring(ImageTracer.imagedataToTracedata(pixels(), opts), opts);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        a.download = `${no}-trace.svg`; a.click();
        st.textContent = `SVG downloaded (${Math.round(svg.length / 1024)} KB). Open it in Illustrator, then use Select > Same > Fill Color to pick up each colour.`;
      } catch (e) {
        st.textContent = 'Tracing failed on this device. Try again on a computer.';
      }
      btn.disabled = false;
    }, 60);
  });
})();
