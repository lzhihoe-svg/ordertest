// Wraps each file in pages/ with the shared header and footer and writes it to public/.
// Run `npm run build` after editing anything in pages/. The built files in public/ are committed,
// so Cloudflare needs no build step.
const fs = require('fs'), path = require('path');
const WA = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>';
const CART = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 4h2.5l2.2 11h10.6L20.5 7H7"/><circle cx="9.5" cy="19.5" r="1.4"/><circle cx="17" cy="19.5" r="1.4"/></svg>';
const USER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8.5" r="3.6"/><path d="M5 20c.8-3.6 3.5-5.4 7-5.4s6.200 1.800 7 5.400"/></svg>';
const NAV = [['/design', 'Design yours'], ['/ready', 'Ready-made'], ['/keychain', 'Prices'], ['/track', 'Track order'], ['/contact', 'Contact']];
// The direction this site is built to. Kept in the page so it can be checked against what ships.
const CONTRACT = `<!--
THESIS: One sentence becomes one keychain. The site shows keychain pictures beside the sentences that describe them, and refuses the feature-list shop page: no step cards, no price table up front.
OWN-WORLD: Lime-to-white gradient ground, green-black ink, white rounded picture tiles, pill controls. Bricolage Grotesque display, Figtree text. A dark message bubble carries the typed sentence.
STORY: The visitor sees a keychain and the sentence behind it, understands they can type their own, and taps Design yours.
FIRST VIEWPORT: Large display line and one lime button on the left; a big square keychain picture on the right with the typed sentence overlapping its lower corner. On phones the picture leads.
FORM: The Gallery, first on the list. Seed 79889778.
FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
-->`;

const layout = (name, title, desc, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#d6f0aa">
<title>${title}</title>
<meta name="description" content="${desc}">
<link rel="icon" href="/mark.svg">
<link rel="preload" href="/fonts/bricolage.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/site.css">
<script src="/site.js"></script>
</head>
<body>
${CONTRACT}
<div class="banner" id="testbanner" hidden></div>
<header class="bar"><div class="bar-in">
  <a class="brand" href="/"><img src="/mark.svg" alt="" width="40" height="40"><b>Keychain <i>Studio</i></b></a>
  <div class="menu" id="menu">
    <nav class="nav" aria-label="Main">${NAV.map(([h, l]) => `<a href="${h}"${'/' + name === h ? ' aria-current="page"' : ''}>${l}</a>`).join('')}</nav>
    <a class="btn ghost sm" id="acct" href="/login" aria-label="Sign in">${USER}<span>Sign in</span></a>
  </div>
  <a class="btn ghost sm cartbtn" href="/cart" aria-label="Cart">${CART}<span>Cart</span><b id="cartn" hidden>0</b></a>
  <button class="menubtn" id="menubtn" type="button" aria-expanded="false" aria-controls="menu" aria-label="Menu"><i></i><i></i></button>
</div></header>
${body.replaceAll('{{WA}}', WA).trim()}
<footer class="foot"><div>Keychain Studio is run by Aramega Textile Sdn Bhd. Pictures on this site are mockups from our designer. We confirm the final artwork with you before making it.</div>
<nav aria-label="Footer"><a href="/ready">Ready-made designs</a><a href="/keychain">Prices</a><a href="/track">Track order</a><a href="/contact">Contact us</a><a href="/terms">Terms</a><a href="/account">My account</a><a data-wa href="https://wa.me/60122385365" target="_blank" rel="noopener">WhatsApp</a></nav></footer>
</body>
</html>
`;

for (const file of fs.readdirSync(path.join(__dirname, 'pages')).filter((f) => f.endsWith('.html'))) {
  const src = fs.readFileSync(path.join(__dirname, 'pages', file), 'utf8');
  const m = src.match(/^<!--\s*title:\s*(.*?)\s*\|\s*desc:\s*(.*?)\s*-->\n/);
  if (!m) throw new Error(`${file}: first line must be <!-- title: ... | desc: ... -->`);
  fs.writeFileSync(path.join(__dirname, 'public', file), layout(file.replace('.html', ''), m[1], m[2], src.slice(m[0].length)));
  console.log('built', file);
}
