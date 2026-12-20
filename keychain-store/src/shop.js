// Aramega Keychain Store — Cloudflare Worker
// A shop for custom acrylic keychains: customers describe a design, get an AI mockup, change it,
// then buy the keychains (priced by size and quantity), extra changes, or a Full HD file without watermark.
//
//   /api/boot                 settings, prices and the signed-in customer
//   /api/signup|login|logout  accounts (a visitor is a guest account until they sign up)
//   /api/generate|adjust      new mockup / change to a mockup (same design rules as the Acrylic Studio)
//   /api/ready                the ready-made designs (GET), or take one as your own design (POST)
//   /api/cart..., /api/checkout, /api/pay   cart, order, payment (mock for now: see pay())
//   /img/<id>.jpg, /d/<id>    watermarked picture and its public share page
//   /admin ...                back end behind the admin PIN: orders, print files, customers, messages, prices
//
// Pictures live in KV. Everything else lives in one SQLite database (the StoreDB Durable Object below).
// Image service: Seedream on BytePlus ModelArk when the ARK_API_KEY secret is set, otherwise OpenAI (OPENAI_API_KEY).
// With no key the site runs in preview mode with placeholder drawings, so the whole flow can still be tried.

import { flagLines } from './flags.js';
import { READY } from './ready.js';
import { DurableObject } from 'cloudflare:workers';
import { adminRoutes } from './admin.js';

// ---------- Database ----------

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, email TEXT UNIQUE, pass TEXT, name TEXT DEFAULT '', phone TEXT DEFAULT '', address TEXT DEFAULT '{}', credits INTEGER DEFAULT 0, made INTEGER DEFAULT 0, bought INTEGER DEFAULT 0, guest INTEGER DEFAULT 1, created TEXT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id TEXT, expires INTEGER);
CREATE TABLE IF NOT EXISTS designs(id TEXT PRIMARY KEY, user_id TEXT, idea TEXT, changes TEXT DEFAULT '[]', parent TEXT, mime TEXT, hd INTEGER DEFAULT 0, kept INTEGER DEFAULT 0, created TEXT);
CREATE INDEX IF NOT EXISTS designs_user ON designs(user_id, created);
CREATE TABLE IF NOT EXISTS cart(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, kind TEXT, design_id TEXT, size TEXT, qty INTEGER, created TEXT);
CREATE TABLE IF NOT EXISTS orders(no TEXT PRIMARY KEY, user_id TEXT, created TEXT, status TEXT, items TEXT, subtotal INTEGER, shipping INTEGER, total INTEGER, contact TEXT, delivery TEXT, note TEXT, physical INTEGER, pay_method TEXT DEFAULT '', pay_ref TEXT DEFAULT '', paid_at TEXT DEFAULT '', tracking TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, created TEXT, name TEXT, email TEXT, phone TEXT, message TEXT, done INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS ready(slug TEXT PRIMARY KEY, title TEXT, section TEXT DEFAULT '', prompt TEXT, mime TEXT, created TEXT);
CREATE TABLE IF NOT EXISTS counters(k TEXT PRIMARY KEY, n INTEGER);
`;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export class StoreDB extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(SCHEMA);
  }
  run(sql, ...params) {
    return this.ctx.storage.sql.exec(sql, ...params).toArray();
  }
  // Passwords are hashed here, where there is CPU time for it.
  async hash(password, salt = hex(crypto.getRandomValues(new Uint8Array(16)))) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, key, 256);
    return `${salt}:${hex(bits)}`;
  }
  async verify(password, stored) {
    const [salt] = String(stored || '').split(':');
    return !!salt && (await this.hash(password, salt)) === stored;
  }
}

// ---------- Small helpers ----------

export const IMAGE_TTL = 60 * 60 * 24 * 30; // pictures nobody bought are kept 30 days
const SESSION_DAYS = 60;

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Malaysia date (UTC+8), so daily limits reset at local midnight
const today = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
export const cleanText = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanLines = (v, max) => String(v ?? '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const token = () => hex(crypto.getRandomValues(new Uint8Array(24)));
const decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
export function encode(bytes) {
  const u = new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < u.length; i += 0x8000) out += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(out);
}
const parse = (text, fallback) => { try { return JSON.parse(text) ?? fallback; } catch { return fallback; } };
const isEmail = (s) => /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(s);
const ID = /^[a-z0-9]{12}$/;
export const money = (env, sen) => `${env.CURRENCY || 'RM'}${(sen / 100).toLocaleString('en-MY', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ---------- Prices and shop settings (editable in /admin/settings) ----------
// All amounts are in sen. The keychain prices below are PLACEHOLDERS until Aramega sets the real ones.

export const DEFAULTS = {
  freeChanges: 3, // free changes or re-prompts every new customer gets (the first design is free on top)
  packs: [{ n: 5, price: 200 }, { n: 10, price: 400 }], // extra changes
  hdPrice: 200, // Full HD download without watermark
  sizes: ['2', '3', '4', '5', '6'], // longest side, inches
  tiers: [1, 10, 30, 50, 100, 300, 500, 1000], // quantity breaks
  prices: { // one 2 inch piece is RM2.50; each size up costs 12 to 20% more; each quantity break takes about 4% off
    2: [250, 240, 230, 220, 210, 200, 190, 180],
    3: [300, 290, 275, 265, 250, 240, 230, 215],
    4: [350, 335, 320, 310, 295, 280, 265, 250],
    5: [400, 385, 370, 350, 335, 320, 305, 290],
    6: [450, 430, 415, 395, 380, 360, 340, 325],
  },
  shipWest: 800, shipEast: 1500, // courier: Peninsular Malaysia / Sabah, Sarawak, Labuan. Self pickup is free.
  leadTime: '7 to 10 working days after payment',
  houseRules: '', // the shop's own extra do's and don'ts for every design, one per line, edited in the back end
};
const EAST = ['Sabah', 'Sarawak', 'Labuan'];
const STATES = ['Johor', 'Kedah', 'Kelantan', 'Kuala Lumpur', 'Labuan', 'Melaka', 'Negeri Sembilan', 'Pahang', 'Penang', 'Perak', 'Perlis', 'Putrajaya', 'Sabah', 'Sarawak', 'Selangor', 'Terengganu'];

export async function settings(c) {
  if (!c.S) c.S = { ...DEFAULTS, ...parse((await c.one("SELECT v FROM settings WHERE k='store2'"))?.v, {}) };
  return c.S;
}
// Price of one keychain: the row for its size, the column for the largest quantity break reached.
export function unitPrice(S, size, qty) {
  const row = S.prices[size];
  if (!row) return null;
  let i = 0;
  S.tiers.forEach((t, n) => { if (qty >= t) i = n; });
  return row[i];
}

// ---------- Design rules, carried over from the Aramega Acrylic Studio ----------

const KEYCHAIN = {
  mockup: 'Product mockup of ONE custom acrylic keychain charm, seen straight on from the front, on a smooth, seamless studio backdrop in ONE rich but muted colour chosen to complement the artwork and make it stand out (for example warm sand, sage green, dusty blue, terracotta, deep teal, or charcoal for a dark or sporty design), with a gentle light-to-dark gradient like a premium product photograph. The backdrop is completely plain: no patterns, props, texture or text.',
  hardware: 'A small acrylic tab with a ROUND hole sits at the top, attached to a silver metal keyring with a short chain.',
  whole: 'Show exactly one keychain, centred and small enough that the whole charm, the chain and the complete metal ring are all inside the picture, with a clear margin of plain backdrop above the ring and on every side.',
  size: 'about 5 cm',
  remove: 'the clear acrylic border, the tab with the hole, the metal keyring and chain',
};

// Aramega's customers are in Malaysia: a flag with no country given means the Malaysian flag.
const FLAG_RULE =
  'When a flag is called for and the brief does not name a specific country, team or flag, use the flag of Malaysia (Jalur Gemilang): 14 alternating red and white horizontal stripes, and a dark blue canton in the top-left corner holding a yellow crescent and a yellow 14-point star. If the brief names a specific flag, use that flag instead.';

// The shop's own rules, written in the back end, one per line. They are added to every design and every change.
const houseLines = (rules) => String(rules || '').split('\n').map((l) => l.replace(/^[-•*\s]+/, '').trim()).filter(Boolean).slice(0, 40);

export function buildPrompt(idea, rules = '') {
  const p = KEYCHAIN;
  return [
    p.mockup,
    `Customer's design brief for the artwork: ${idea}`,
    'Strict rules:',
    '- The artwork is printed on clear acrylic that is die-cut to follow the outline of the artwork closely, with an even clear acrylic border only about 3 mm wide all the way around. The acrylic is never a plain square, rectangle or slab with the design sitting inside it: apart from the small tab for the hole or slot, there is no clear acrylic beyond that thin border.',
    `- ${p.hardware}`,
    `- ${p.whole} Nothing else cropped, no hands, no extra objects, no captions.`,
    '- Art style: premium first. A polished, high-end illustrated look with a balanced, grown-up feel: neither cute and soft nor hard and aggressive. It is the kind of collectable keychain a luxury brand boutique, the merchandise store of a car maker or a design-led gift shop sells, and an adult happily pays more for. Premium comes from restraint and finish: a refined palette, immaculate drawing, rich materials rendered properly (polished paint, brushed metal, leather, glass, gold) and generous, uncluttered composition. Rich modern illustration with a moderate sculpted 3D feel: forms with real volume, clear warm light from one side, confident shading with good contrast, defined shadows where one thing sits in front of another, and crisp highlights. Animals, people, food and objects are drawn with realistic adult proportions and natural detail, handsome rather than adorable: no baby-like round bodies, no oversized heads or eyes, no closed-eye smiley faces, no blushing cheeks, no puffy marshmallow shapes, unless the brief asks for cute. It should feel hand-crafted by a skilled illustrator, natural and believable, never artificial: correct proportions, true-to-life details and textures (leaves, fur, food, fabric, brick, water), nothing warped, melted, duplicated or strangely smooth. Colours are harmonious and confident: a considered palette of four to six colours that belong together, rich and fairly saturated with good depth, never pastel or washed out, and never harsh, neon or muddy. Edges are clean and crisp, and shapes are well defined: neither bubbly and puffy nor sharp and aggressive. Build the design in clear layers (background, supporting details, hero subject, lettering in front) with soft shadows between the layers so each one lifts gently off the one behind. The main title is moderately dimensional: a clean bevel or raised edge with a defined shadow. Keep the 3D tasteful: it is still a printed illustration, not a glossy plastic toy, not chrome, not a balloon or bubble effect and not over-shiny. Fresh and current, never old-fashioned. Match the mood to the subject: calm and elegant for weddings, family and religious occasions; gentle and a little sweeter for babies and young children only; warm and appetising for food; lively and bright for travel and places; and for sports, racing, cars, motorbikes and teams add a little sportiness: a dynamic three-quarter angle, a sense of speed and a few clean sweeping lines or streaks, with deeper colours and stronger contrast, while staying refined and premium like official merchandise from a luxury sports-car brand. Sporty never means a loud racing-team logo, flames, lightning bolts, checkered flags everywhere, shields or ribbon banners. Stars, trophies and gold are drawn with refined shading in warm gold tones (light, mid and deep), elegant rather than a mirror-chrome or plastic shine.',
    '- Lettering: contemporary, confident and well crafted: a strong modern sans-serif or custom display type with character and clean, firm shapes, not bubbly, puffy or childish, and not shouting, with a clean outline or soft solid shape behind it for legibility and a clear hierarchy (main title large, secondary text small and neat), built into the shapes of the design.',
    '- Composition: show more than the bare minimum. One clear, well-drawn hero subject, supported by three to five carefully chosen details that belong to the brief and tell its story (for a place: its landmarks, landscape, plants and local food; for a pet: its toys or favourite spot; for food: its ingredients and garnish; for an occasion: its flowers and decorations). Every detail is properly drawn, sits in front of or behind the hero in clear layers, and helps form one lively, interesting outline; nothing is tiny, scattered or cluttered. It is a complete, considered design that clearly took a professional illustrator real effort, never a single simple object with a line of plain text beside it, and never sparse or empty. Hero, details and lettering lock together into one solid shape. The printed design fills the acrylic shape with solid colour: no loose elements, confetti or text floating on bare clear acrylic, and no large empty or see-through areas inside the design.',
    '- Strictly NO retro or vintage look: no old-fashioned ribbon scroll banners, no laurel wreaths, no heraldic shields or crests, no sunburst rays, no star bursts, no distressed or woodcut texture, no mustard-and-brown palette, no ornate filigree, no western, circus or old-poster lettering.',
    "- It must not look like a cheap cartoon, clip art, a children's sticker, an emoji or generic AI art: no chibi or big-head proportions, no googly eyes, no plastic toy gloss, no random sparkles or glow, no cluttered tiny decoration. If the brief asks for something cute, keep it charming but well drawn. Use a cartoon, chibi, kawaii, anime, retro, vintage or other look only if the brief asks for that by name.",
    '- Colours, objects and details named in the brief are used exactly as asked.',
    '- Objects, food, vehicles and buildings never get faces, eyes, smiles, arms or legs unless the brief asks for a character or mascot.',
    '- All text is perfectly legible, well spaced and laid out in a natural reading order. When two names are joined by "&" or "and", the joining word always sits between the two names (first name, then the joining word, then the second name), never before the first name and never alone above them.',
    '- Text: include EVERY name, word, number and date the brief asks for (company and event names included), and write ONLY those, each exactly once, spelled exactly as written. Words that merely describe what the customer wants (such as "medal", "keychain", "competition", "tournament", "coffee shop", "door gift") are instructions, not text to print. Text to print is normally given in quotation marks; if the brief quotes only one word, the design carries only that one word. Never add a subtitle, tagline, motto or description of the event. Never leave a banner, ribbon scroll or plaque blank: every one carries text from the brief, and if there is no text for it, leave it out. When the only text in the brief belongs on a detail of the subject (a number plate, a sign, a shirt number, a label), print it there and nowhere else, and add no title or name for the design. Do not invent slogans, titles, taglines, subtitles, labels, race numbers, dates or any other extra text. Do not add logos or characters of real brands unless the brief asks for them.',
    '- Cups, packaging, bottles, bags, shirts, signs, vehicles and other objects in the artwork are plain: no small print, slogans, labels or logos on them. A business or event name appears once, as the main title, with no line of small text under or above it.',
    '- Never draw scripture, Arabic or Jawi calligraphy, or imitation writing in any script unless the brief gives the exact words to write. Books and pages are shown closed, or open with completely blank plain pages: no lines, patterns, borders, ornament or marks that could be read as writing.',
    `- The artwork is a self-contained subject or emblem with its own interesting outline, not a rectangular photo, postcard, framed picture or a full scene filling a box or square, and this applies to places, shops and vehicles too: draw the hero and its details as a cut-out group, with no sky, wall or ground running edge to edge behind them. Signboards, shopfronts and vehicles in the artwork never repeat the title or carry any writing. The outer edge is never four straight sides: parts of the subject and its details (a rooftop, a tree, a mountain peak, an ear, a leaf, the lettering) break out past the background so the outline has an organic, memorable shape. A single object such as a vehicle, animal or product is cut out to its own shape with only a small bold graphic shape behind it, not placed inside a panel or card. Keep a clean, clear outer silhouette and readable shapes so it prints well at ${p.size}.`,
    '- Photograph the product perfectly upright and level, not tilted or rotated, photographed straight from above lying flat on the surface (a flat lay), never standing on its edge, propped up or floating, evenly lit with only a very soft shadow.',
    `- Flags: never add a flag, or flag colours, unless the customer's brief itself asks for a flag or is clearly about a national day or national event. ${FLAG_RULE}`,
    ...flagLines(idea).map((l) => `- ${l}`),
    ...houseLines(rules).map((l) => `- ${l}`),
  ].join('\n');
}

export function adjustPrompt(change, rules = '') {
  return [
    `Make this one change to the design in the image: ${change}`,
    'Keep everything else exactly the same: the same artwork, characters, colours, text, layout, acrylic shape, hardware, camera angle and backdrop colour. Change only what was asked, and reshape the acrylic outline only where the change requires it.',
    'Any text must be spelled exactly as written.',
    `If the change involves a flag: ${FLAG_RULE}`,
    ...flagLines(change),
    ...(houseLines(rules).length ? ['House rules that still apply to anything you redraw:', ...houseLines(rules).map((l) => `- ${l}`)] : []),
  ].join('\n');
}

// Print file for production: the artwork alone, without acrylic or hardware.
export function artPrompt(transparent = false) {
  return `Extract only the printed artwork from this acrylic product photo. Remove ${KEYCHAIN.remove}, and all reflections and shadows. Output the artwork alone, flat, centred, unchanged in every detail (same drawing, colours, text and proportions), filling most of the image, ${
    transparent
      ? 'on a fully transparent background with no shadow, no glow and no backdrop colour anywhere, including between the parts of the artwork.'
      : 'on a perfectly flat solid pure magenta background (#FF00FF) with no shadow, no gradient and no outline glow.'
  }`;
}

// The Full HD file a customer buys: the same mockup, larger, no watermark.
const HD_PROMPT =
  'Reproduce this exact product mockup image at higher resolution. Keep every detail unchanged: the same artwork, colours, text and spelling, layout, acrylic shape, hardware, camera angle and backdrop. Only sharpen and refine fine detail. Do not add, remove, move or restyle anything.';

// ---------- Image service ----------

export const unlimited = (env) => env.UNLIMITED_CHANGES === 'on';
export const seedream = (env) => !!env.ARK_API_KEY;
export const connected = (env) => !!(env.ARK_API_KEY || env.OPENAI_API_KEY);
const openaiUrl = (env, path) => `${env.OPENAI_BASE_URL || 'https://api.openai.com'}/v1/images/${path}`;

// Seedream: one endpoint for new pictures and for edits (an edit sends the stored picture along).
function seedreamImage(env, prompt, { image, size = '1024x1024', format = 'jpeg', transparent = false } = {}) {
  const body = { model: env.SEEDREAM_MODEL || 'dola-seedream-5-5-261028', prompt, size, response_format: 'b64_json', watermark: false, output_format: format };
  if (image) body.image = `data:image/jpeg;base64,${encode(image)}`;
  if (transparent) body.background = 'transparent';
  return fetch(`${env.ARK_BASE_URL || 'https://ark.ap-southeast.bytepluses.com'}/api/v3/images/generations`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.ARK_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// A new picture from a prompt, from whichever service is connected.
export function newImage(env, prompt) {
  if (seedream(env)) return seedreamImage(env, prompt);
  return fetch(openaiUrl(env, 'generations'), {
    method: 'POST',
    headers: { authorization: `Bearer ${env.OPENAI_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.IMAGE_MODEL || 'gpt-image-2', prompt, n: 1, size: '1024x1024', quality: env.IMAGE_QUALITY || 'medium', output_format: 'jpeg', output_compression: 85 }),
  });
}

// Image-to-image call: sends a stored picture plus an instruction.
export function editImage(env, bytes, prompt, { format = 'jpeg', size = '1024x1024', quality = env.IMAGE_QUALITY || 'medium', transparent = false } = {}) {
  if (seedream(env)) return seedreamImage(env, prompt, { image: bytes, size, format, transparent });
  const form = new FormData();
  form.set('model', env.IMAGE_MODEL || 'gpt-image-2');
  form.set('image', new Blob([bytes], { type: 'image/jpeg' }), 'design.jpg');
  form.set('prompt', prompt);
  form.set('size', size);
  form.set('quality', quality);
  form.set('output_format', format);
  if (format === 'jpeg') form.set('output_compression', '85');
  return fetch(openaiUrl(env, 'edits'), { method: 'POST', headers: { authorization: `Bearer ${env.OPENAI_API_KEY}` }, body: form });
}

// Reads an image response. Returns { b64 } or { error }.
export async function readImage(ai) {
  const out = await ai.json().catch(() => ({}));
  if (ai.ok && out.data?.[0]?.b64_json) return { b64: out.data[0].b64_json };
  console.log('image service error', ai.status, JSON.stringify(out.error || {}));
  if (ai.status === 400 && /moderation|safety|policy|sensitive|risk/i.test((out.error?.code || '') + (out.error?.message || '')))
    return { error: json({ error: 'That request was blocked by the image safety filter. Please reword it and try again.' }, 400) };
  return { error: json({ error: 'The design could not be generated right now. Please try again in a moment. It did not use up a change.' }, 502) };
}

// Preview mode (no API key yet): a placeholder drawing that carries the customer's words, so the shop can be tried end to end.
function demoPicture(idea, changes) {
  const words = (changes.length ? `${idea} + ${changes.join(' + ')}` : idea).split(' ');
  const lines = [];
  for (const w of words) {
    if (lines.length && (lines[lines.length - 1] + ' ' + w).length <= 40) lines[lines.length - 1] += ' ' + w;
    else lines.push(w.slice(0, 40));
  }
  const shown = lines.slice(0, 4);
  if (lines.length > 4) shown[3] = shown[3].slice(0, 37) + '…';
  const hue = [...idea].reduce((n, ch) => (n * 31 + ch.charCodeAt(0)) % 360, changes.length * 47);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 512 512"><rect width="512" height="512" fill="#fff"/>
<circle cx="256" cy="62" r="34" fill="none" stroke="#9ca3af" stroke-width="9"/><path d="M256 96v36" stroke="#9ca3af" stroke-width="8" stroke-linecap="round"/>
<path d="M236 138a20 20 0 0 1 40 0v18c70 8 124 60 124 132 0 82-64 140-144 140s-144-58-144-140c0-72 54-124 124-132z" fill="#f4f8ec" stroke="#c7d2b4" stroke-width="4"/>
<circle cx="256" cy="140" r="8" fill="#fff" stroke="#c7d2b4" stroke-width="3"/>
<circle cx="256" cy="290" r="106" fill="hsl(${hue} 62% 72%)"/><path d="m256 222 20 44 48 6-35 33 9 48-42-24-42 24 9-48-35-33 48-6z" fill="#12140f"/>
<text x="256" y="${466 - (shown.length - 1) * 9}" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" fill="#4f5a44">${shown.map((l, i) => `<tspan x="256" dy="${i ? 18 : 0}">${esc(l)}</tspan>`).join('')}</text>
<text x="256" y="24" text-anchor="middle" font-family="system-ui,sans-serif" font-size="13" font-weight="700" fill="#a3261a">SAMPLE PREVIEW · image service not connected yet</text></svg>`;
  return { bytes: new TextEncoder().encode(svg), mime: 'image/svg+xml' };
}

// ---------- Accounts and sessions ----------

const cookie = (value, maxAge) => `sid=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

async function loadUser(c) {
  const m = (c.req.headers.get('cookie') || '').match(/(?:^|;\s*)sid=([a-f0-9]{48})/);
  if (!m) return null;
  return (await c.one('SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires > ?', m[1], Date.now())) || null;
}
async function startSession(c, userId) {
  const t = token();
  await c.q('INSERT INTO sessions(token, user_id, expires) VALUES(?,?,?)', t, userId, Date.now() + SESSION_DAYS * 864e5);
  c.cookie = cookie(t, SESSION_DAYS * 86400);
}
// Every visitor who starts designing gets a guest account, so their designs, changes and cart are kept.
async function ensureUser(c) {
  if (c.user) return c.user;
  const S = await settings(c), id = newId();
  await c.q('INSERT INTO users(id, credits, created) VALUES(?,?,?)', id, S.freeChanges, new Date().toISOString());
  await startSession(c, id);
  return (c.user = await c.one('SELECT * FROM users WHERE id = ?', id));
}
const publicUser = (u) =>
  u && { name: u.name, email: u.email || '', phone: u.phone, address: parse(u.address, {}), credits: u.credits, guest: !!u.guest, firstFree: u.made === 0 };

async function tooManyTries(c, what) {
  const key = `try:${what}:${c.ip}`, n = parseInt(await c.env.KV.get(key)) || 0;
  if (n >= 10) return true;
  await c.env.KV.put(key, String(n + 1), { expirationTtl: 900 });
  return false;
}

async function signup(c, b) {
  const name = cleanText(b.name, 80), email = cleanText(b.email, 120).toLowerCase(), phone = cleanText(b.phone, 30).replace(/[^\d+ ]/g, ''), password = String(b.password || '');
  if (name.length < 2) return json({ error: 'Please enter your name.', field: 'name' }, 400);
  if (!isEmail(email)) return json({ error: 'Please enter a valid email address.', field: 'email' }, 400);
  if (phone.replace(/\D/g, '').length < 8) return json({ error: 'Please enter a contact number we can reach you on.', field: 'phone' }, 400);
  if (password.length < 8 || password.length > 100) return json({ error: 'Please choose a password of at least 8 characters.', field: 'password' }, 400);
  if (await tooManyTries(c, 'signup')) return json({ error: 'Too many attempts. Please try again in 15 minutes.' }, 429);
  if (await c.one('SELECT id FROM users WHERE email = ?', email)) return json({ error: 'There is already an account with this email. Please sign in instead.', field: 'email' }, 409);
  const pass = await c.db.hash(password);
  if (c.user?.guest) {
    // The guest account becomes the real one: designs, cart and remaining changes stay.
    await c.q('UPDATE users SET email=?, pass=?, name=?, phone=?, guest=0 WHERE id=?', email, pass, name, phone, c.user.id);
  } else {
    const S = await settings(c), id = newId();
    await c.q('INSERT INTO users(id, email, pass, name, phone, credits, guest, created) VALUES(?,?,?,?,?,?,0,?)', id, email, pass, name, phone, S.freeChanges, new Date().toISOString());
    await startSession(c, id);
  }
  return json({ ok: true });
}

async function login(c, b) {
  const email = cleanText(b.email, 120).toLowerCase(), password = String(b.password || '');
  if (await tooManyTries(c, 'login')) return json({ error: 'Too many attempts. Please try again in 15 minutes.' }, 429);
  const u = await c.one('SELECT * FROM users WHERE email = ?', email);
  if (!u || !(await c.db.verify(password, u.pass))) return json({ error: 'Wrong email or password.' }, 401);
  if (c.user?.guest && c.user.id !== u.id) {
    // Bring along what the visitor made before signing in.
    await c.q('UPDATE designs SET user_id=? WHERE user_id=?', u.id, c.user.id);
    await c.q('UPDATE cart SET user_id=? WHERE user_id=?', u.id, c.user.id);
    await c.q('DELETE FROM sessions WHERE user_id=?', c.user.id);
    await c.q('DELETE FROM users WHERE id=?', c.user.id);
  }
  await startSession(c, u.id);
  return json({ ok: true });
}

async function logout(c) {
  const m = (c.req.headers.get('cookie') || '').match(/(?:^|;\s*)sid=([a-f0-9]{48})/);
  if (m) await c.q('DELETE FROM sessions WHERE token=?', m[1]);
  c.cookie = cookie('', 0);
  return json({ ok: true });
}

function readAddress(a = {}) {
  return { line1: cleanText(a.line1, 120), line2: cleanText(a.line2, 120), postcode: cleanText(a.postcode, 10).replace(/\D/g, ''), city: cleanText(a.city, 60), state: STATES.includes(a.state) ? a.state : '' };
}
const addressProblem = (a) =>
  a.line1.length < 4 ? ['Please enter the delivery address.', 'line1'] : !/^\d{5}$/.test(a.postcode) ? ['Please enter a 5-digit postcode.', 'postcode'] : a.city.length < 2 ? ['Please enter the town or city.', 'city'] : !a.state ? ['Please choose the state.', 'state'] : null;

async function profile(c, b) {
  const name = cleanText(b.name, 80), phone = cleanText(b.phone, 30).replace(/[^\d+ ]/g, '');
  if (name.length < 2) return json({ error: 'Please enter your name.', field: 'name' }, 400);
  if (phone.replace(/\D/g, '').length < 8) return json({ error: 'Please enter a contact number we can reach you on.', field: 'phone' }, 400);
  await c.q('UPDATE users SET name=?, phone=?, address=? WHERE id=?', name, phone, JSON.stringify(readAddress(b.address)), c.user.id);
  return json({ ok: true });
}

async function password(c, b) {
  const next = String(b.next || '');
  if (!(await c.db.verify(String(b.current || ''), c.user.pass))) return json({ error: 'Your current password is not right.', field: 'current' }, 400);
  if (next.length < 8 || next.length > 100) return json({ error: 'Please choose a new password of at least 8 characters.', field: 'next' }, 400);
  await c.q('UPDATE users SET pass=? WHERE id=?', await c.db.hash(next), c.user.id);
  return json({ ok: true });
}

// ---------- Designing ----------

const bump = (c, key) => c.q('INSERT INTO counters(k, n) VALUES(?, 1) ON CONFLICT(k) DO UPDATE SET n = n + 1', key);
const count = async (c, key) => (await c.one('SELECT n FROM counters WHERE k = ?', key))?.n || 0;

const designOut = (d, origin) => ({ id: d.id, idea: d.idea, changes: parse(d.changes, []), hd: !!d.hd, ready: String(d.parent || '').startsWith('ready:'), created: d.created, img: `/img/${d.id}.jpg`, share: `${origin}/d/${d.id}` });

// One picture: a new design (change = null) or a change to an existing one.
// The first picture is free. After that every new prompt or change uses one of the customer's changes.
async function picture(c, { idea, changes = [], parent = null, source = null, change = null }) {
  const env = c.env, user = await ensureUser(c), S = await settings(c), free = user.made === 0 || unlimited(env); // free = this picture is not counted
  const out = () => json({ error: 'You have used all your changes.', out: true, credits: 0 }, 402);
  if (!free && user.credits < 1) return out();

  // Caps that protect the image bill. Customers who have bought changes are not held back by the per-connection cap.
  const ipCap = parseInt(env.FREE_DAILY_PER_IP) || 0, allCap = parseInt(env.GLOBAL_DAILY_LIMIT) || 0;
  const ipKey = `ip:${today()}:${c.ip}`, allKey = `all:${today()}`;
  if (connected(env)) {
    if (ipCap && !user.bought && (await count(c, ipKey)) >= ipCap)
      return json({ error: 'This connection has reached today\'s limit for free designs. Come back tomorrow, order the design you have, or message us on WhatsApp.' }, 429);
    if (allCap && (await count(c, allKey)) >= allCap)
      return json({ error: 'The design studio is very busy today. Please try again tomorrow, or send us your idea on WhatsApp.' }, 429);
  }

  if (!free && !(await c.one('UPDATE users SET credits = credits - 1 WHERE id = ? AND credits >= 1 RETURNING credits', user.id))) return out();
  const refund = () => (free ? null : c.q('UPDATE users SET credits = credits + 1 WHERE id = ?', user.id));

  let bytes, mime = 'image/jpeg', b64;
  try {
    if (!connected(env)) {
      ({ bytes, mime } = demoPicture(idea, changes));
      b64 = encode(bytes);
    } else {
      const r = await readImage(change ? await editImage(env, source, adjustPrompt(change, S.houseRules)) : await newImage(env, buildPrompt(idea, S.houseRules)));
      if (r.error) { await refund(); return r.error; }
      b64 = r.b64; bytes = decode(b64);
    }
  } catch (e) {
    console.log('image call failed', e?.stack || e);
    await refund();
    return json({ error: 'The design could not be generated right now. Please try again in a moment. It did not use up a change.' }, 502);
  }

  const id = newId();
  await env.KV.put(`img:${id}`, bytes, { expirationTtl: IMAGE_TTL, metadata: { mime } });
  await c.q('INSERT INTO designs(id, user_id, idea, changes, parent, mime, created) VALUES(?,?,?,?,?,?,?)', id, user.id, idea, JSON.stringify(changes), parent, mime, new Date().toISOString());
  const u = await c.one('UPDATE users SET made = made + 1 WHERE id = ? RETURNING credits', user.id);
  await Promise.all([bump(c, ipKey), bump(c, allKey)]);
  if (Math.random() < 0.02) c.ctx.waitUntil(c.q("DELETE FROM counters WHERE k < ?", `all:${new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10)}`));
  // The clean picture goes to the page as data, never as a public link: the page watermarks it and sends the
  // watermarked copy back (POST /api/wm/<id>). Only that copy is served at /img/<id>.jpg.
  return json({ design: { id, idea, changes, hd: false, b64, mime, share: `${c.url.origin}/d/${id}` }, credits: u.credits, demo: !connected(env) });
}

// A ready-made design chosen from the shop. It becomes one of the customer's own designs, so it can be
// ordered, changed or bought in Full HD like any other. Picking one is free and uses no changes.
// The whole ready-made catalogue: the pictures that ship with the site, then the ones made in the back end.
export async function readyList(c) {
  const made = await c.q('SELECT slug, title, section FROM ready ORDER BY created');
  return [...READY.map(([slug, title]) => ({ slug, title, section: '', img: `/photos/${slug}.jpg` })), ...made.map((r) => ({ slug: r.slug, title: r.title, section: r.section || '', img: `/img/ready-${r.slug}.jpg`, made: true }))];
}

// Makes one ready-made design with the image service and keeps its picture for good. Used by the back end.
export async function makeReady(c, { slug, title, section, prompt }) {
  const S = await settings(c);
  let bytes, mime = 'image/jpeg';
  if (!connected(c.env)) ({ bytes, mime } = demoPicture(prompt, []));
  else {
    const r = await readImage(await newImage(c.env, buildPrompt(prompt, S.houseRules)));
    if (r.error) return { error: (await r.error.json()).error };
    bytes = decode(r.b64);
  }
  await c.env.KV.put(`rdy:${slug}`, bytes, { metadata: { mime } });
  await c.q('INSERT INTO ready(slug, title, section, prompt, mime, created) VALUES(?,?,?,?,?,?) ON CONFLICT(slug) DO UPDATE SET title=excluded.title, section=excluded.section, prompt=excluded.prompt, mime=excluded.mime',
    slug, title, section, prompt, mime, new Date().toISOString());
  return { ok: true, slug };
}

async function readyImage(c, slug) {
  const { value, metadata } = await c.env.KV.getWithMetadata(`rdy:${slug}`, 'arrayBuffer');
  if (!value) return new Response('Not found', { status: 404 });
  return new Response(value, { headers: { 'content-type': metadata?.mime || 'image/jpeg', 'cache-control': 'public, max-age=3600' } });
}

async function readyPick(c, b) {
  const item = READY.find(([slug]) => slug === b.slug), made = item ? null : await c.one('SELECT slug, title FROM ready WHERE slug = ?', String(b.slug || ''));
  if (!item && !made) return json({ error: 'That design was not found.' }, 404);
  if (made) return readyTake(c, made.slug, made.title, await c.env.KV.get(`rdy:${made.slug}`, 'arrayBuffer'));
  return readyTake(c, item[0], item[1], null);
}
async function readyTake(c, slug, title, bytes) {
  const item = [slug, title];
  const user = await ensureUser(c), parent = `ready:${item[0]}`;
  const had = await c.one('SELECT * FROM designs WHERE user_id = ? AND parent = ?', user.id, parent);
  if (had) { // already taken, and its picture is still kept
    const kept = await c.env.KV.get(`wm:${had.id}`, 'stream');
    if (kept) { kept.cancel(); return json({ design: designOut(had, c.url.origin) }); }
  }
  if (!bytes) {
    const r = await c.env.ASSETS.fetch(new Request(new URL(`/photos/${item[0]}.jpg`, c.url)));
    if (!r.ok) return json({ error: 'That design is not available right now.' }, 404);
    bytes = await r.arrayBuffer();
  }
  const id = newId();
  await Promise.all([
    c.env.KV.put(`img:${id}`, bytes, { expirationTtl: IMAGE_TTL, metadata: { mime: 'image/jpeg' } }),
    c.env.KV.put(`wm:${id}`, bytes, { expirationTtl: IMAGE_TTL }),
  ]);
  await c.q('INSERT INTO designs(id, user_id, idea, changes, parent, mime, created) VALUES(?,?,?,?,?,?,?)', id, user.id, `Ready-made design: ${item[1]}`, '[]', parent, 'image/jpeg', new Date().toISOString());
  return json({ design: designOut(await c.one('SELECT * FROM designs WHERE id = ?', id), c.url.origin) });
}

async function generate(c, b) {
  const idea = cleanText(b.idea, 500);
  if (idea.length < 5) return json({ error: 'Please describe your design idea first.' }, 400);
  return picture(c, { idea });
}

async function adjust(c, b) {
  const change = cleanText(b.change, 300);
  if (!ID.test(b.id || '')) return json({ error: 'Bad request.' }, 400);
  if (change.length < 3) return json({ error: 'Please say what you would like to change.' }, 400);
  const d = c.user && (await c.one('SELECT * FROM designs WHERE id = ? AND user_id = ?', b.id, c.user.id));
  if (!d) return json({ error: 'That design was not found. Please create a new one.' }, 404);
  let source = null;
  if (connected(c.env)) {
    if (d.mime !== 'image/jpeg') return json({ error: 'This is a sample preview from before the image service was connected. Please create the design again.' }, 400);
    source = await c.env.KV.get(`img:${d.id}`, 'arrayBuffer');
    if (!source) return json({ error: 'That design has expired. Please create a new one.' }, 404);
  }
  return picture(c, { idea: d.idea, changes: [...parse(d.changes, []), change].slice(-12), parent: d.id, source, change });
}

// Stores the watermarked copy of a design. Written once per design, by its owner.
async function saveWatermarked(c, id) {
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length < 1000 || bytes.length > 1500000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return json({ error: 'Bad request.' }, 400);
  const d = c.user && (await c.one('SELECT id, kept FROM designs WHERE id = ? AND user_id = ?', id, c.user.id));
  if (!d) return json({ ok: false }, 404);
  const had = await c.env.KV.get(`wm:${id}`, 'stream');
  had?.cancel();
  if (had) return json({ ok: false });
  await c.env.KV.put(`wm:${id}`, bytes, d.kept ? {} : { expirationTtl: IMAGE_TTL });
  return json({ ok: true });
}

// Designs that were bought (as keychains or as an HD file) no longer expire.
export async function keep(c, id) {
  const d = await c.one('SELECT kept FROM designs WHERE id = ?', id);
  if (!d || d.kept) return;
  const [img, wm] = await Promise.all([c.env.KV.getWithMetadata(`img:${id}`, 'arrayBuffer'), c.env.KV.get(`wm:${id}`, 'arrayBuffer')]);
  if (img.value) await c.env.KV.put(`img:${id}`, img.value, { metadata: img.metadata || {} });
  if (wm) await c.env.KV.put(`wm:${id}`, wm);
  await c.q('UPDATE designs SET kept = 1 WHERE id = ?', id);
}

// The Full HD file without watermark, for customers who bought it. Made the first time it is asked for, then kept.
// The image service's reply (JSON holding the picture) is passed straight through, so large files never
// have to be unpacked inside the Worker. The page unpacks it.
async function hdFile(c, id) {
  const d = await c.one('SELECT * FROM designs WHERE id = ? AND user_id = ?', id, c.user.id);
  if (!d) return json({ error: 'That design was not found.' }, 404);
  if (!d.hd) return json({ error: 'The Full HD file for this design has not been bought yet.', pay: true }, 402);
  const headers = { 'content-type': 'application/json', 'cache-control': 'private, no-store' };
  const cached = await c.env.KV.get(`hd:${id}`, 'stream');
  if (cached) return new Response(cached, { headers });
  const source = await c.env.KV.get(`img:${id}`, 'arrayBuffer');
  if (!source) return json({ error: 'This design is no longer stored. Please message us on WhatsApp and we will sort it out.' }, 404);
  if (d.mime !== 'image/jpeg') return json({ data: [{ b64_json: encode(source) }], mime: d.mime }); // sample preview: the page enlarges it
  if (!connected(c.env)) return json({ error: 'The image service is not connected right now. Please try again later.' }, 503);
  const ai = await editImage(c.env, source, HD_PROMPT, { format: 'png', size: seedream(c.env) ? '2048x2048' : '1920x1920' });
  if (!ai.ok) return (await readImage(ai)).error;
  const [store, send] = ai.body.tee();
  c.ctx.waitUntil(c.env.KV.put(`hd:${id}`, store));
  return new Response(send, { headers });
}

// Public pictures are the watermarked copies. The clean ones are served only inside /admin.
async function image(c, id) {
  const body = await c.env.KV.get(`wm:${id}`, 'arrayBuffer');
  if (!body) return new Response('Not found', { status: 404 });
  return new Response(body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
}

// Public share page: the picture and the brief only.
async function designPage(c, id) {
  const d = await c.one('SELECT idea, changes FROM designs WHERE id = ?', id);
  if (!d) { const r = await c.env.ASSETS.fetch(new Request(new URL('/404', c.url))); return new Response(r.body, { status: 404, headers: r.headers }); }
  const rows = [['Idea', d.idea], ...parse(d.changes, []).map((x) => ['Changed', x])].map(([k, v]) => `<tr><th>${k}</th><td>${esc(v)}</td></tr>`).join('');
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Keychain design · Keychain Studio</title><meta property="og:title" content="Acrylic keychain design · Keychain Studio"><meta property="og:description" content="${esc(d.idea)}"><meta property="og:image" content="${c.url.origin}/img/${id}.jpg">
<link rel="icon" href="/mark.svg"><link rel="stylesheet" href="/site.css"></head><body class="admin">
<header class="bar"><div class="bar-in"><a class="brand" href="/"><img src="/mark.svg" alt="" width="40" height="40"><b>Keychain <i>Studio</i></b></a><div class="bar-acts"><a class="btn go sm" href="/design">Design your own</a></div></div></header>
<main class="share"><div class="card"><img src="/img/${id}.jpg" alt="Acrylic keychain design mockup"><table>${rows}</table></div></main></body></html>`,
    { headers: { 'content-type': 'text/html;charset=utf-8' } }
  );
}

// ---------- Cart ----------

// The cart as the customer sees it, priced from the current settings.
async function cartView(c) {
  const S = await settings(c);
  const rows = c.user ? await c.q('SELECT c.*, d.idea, d.hd FROM cart c LEFT JOIN designs d ON d.id = c.design_id WHERE c.user_id = ? ORDER BY c.id', c.user.id) : [];
  const lines = [];
  for (const r of rows) {
    if (r.kind === 'keychain') {
      const unit = unitPrice(S, r.size, r.qty);
      if (unit == null || !r.idea) continue;
      lines.push({ id: r.id, kind: 'keychain', designId: r.design_id, idea: r.idea, size: r.size, qty: r.qty, unit, total: unit * r.qty, title: `Acrylic keychain, ${r.size} inch` });
    } else if (r.kind === 'credits') {
      const p = S.packs.find((x) => String(x.n) === r.size);
      if (p) lines.push({ id: r.id, kind: 'credits', n: p.n, qty: r.qty, unit: p.price, total: p.price * r.qty, title: `${p.n} extra design changes` });
    } else if (r.kind === 'hd' && r.idea && !r.hd) {
      lines.push({ id: r.id, kind: 'hd', designId: r.design_id, idea: r.idea, qty: 1, unit: S.hdPrice, total: S.hdPrice, title: 'Full HD download, no watermark' });
    }
  }
  return { lines, subtotal: lines.reduce((n, l) => n + l.total, 0), physical: lines.some((l) => l.kind === 'keychain') };
}

async function cartAdd(c, b) {
  const S = await settings(c), user = await ensureUser(c), now = new Date().toISOString();
  if (b.kind === 'credits') {
    const p = S.packs.find((x) => x.n === parseInt(b.n));
    if (!p) return json({ error: 'Bad request.' }, 400);
    const had = await c.one("SELECT id FROM cart WHERE user_id=? AND kind='credits' AND size=?", user.id, String(p.n));
    if (!had) await c.q("INSERT INTO cart(user_id, kind, size, qty, created) VALUES(?, 'credits', ?, 1, ?)", user.id, String(p.n), now);
    return json({ ok: true });
  }
  const d = ID.test(b.designId || '') && (await c.one('SELECT id, hd FROM designs WHERE id=? AND user_id=?', b.designId, user.id));
  if (!d) return json({ error: 'That design was not found. Please create it again.' }, 404);
  if (b.kind === 'hd') {
    if (d.hd) return json({ error: 'You already own the Full HD file for this design. Download it from My account.' }, 400);
    const had = await c.one("SELECT id FROM cart WHERE user_id=? AND kind='hd' AND design_id=?", user.id, d.id);
    if (!had) await c.q("INSERT INTO cart(user_id, kind, design_id, qty, created) VALUES(?, 'hd', ?, 1, ?)", user.id, d.id, now);
    return json({ ok: true });
  }
  if (b.kind === 'keychain') {
    const qty = parseInt(b.qty), size = String(b.size);
    if (!S.prices[size]) return json({ error: 'Please choose a size.', field: 'size' }, 400);
    if (!(qty >= S.tiers[0] && qty <= 100000)) return json({ error: `Please enter a quantity of at least ${S.tiers[0]}.`, field: 'qty' }, 400);
    const had = await c.one("SELECT id FROM cart WHERE user_id=? AND kind='keychain' AND design_id=? AND size=?", user.id, d.id, size);
    if (had) await c.q('UPDATE cart SET qty=? WHERE id=?', qty, had.id);
    else await c.q("INSERT INTO cart(user_id, kind, design_id, size, qty, created) VALUES(?, 'keychain', ?, ?, ?, ?)", user.id, d.id, size, qty, now);
    return json({ ok: true });
  }
  return json({ error: 'Bad request.' }, 400);
}

async function cartUpdate(c, b) {
  const S = await settings(c), line = c.user && (await c.one('SELECT * FROM cart WHERE id=? AND user_id=?', parseInt(b.id) || 0, c.user.id));
  if (!line) return json({ error: 'That item is no longer in your cart.' }, 404);
  if (b.remove) await c.q('DELETE FROM cart WHERE id=?', line.id);
  else if (line.kind !== 'hd') {
    const qty = parseInt(b.qty), min = line.kind === 'keychain' ? S.tiers[0] : 1, max = line.kind === 'keychain' ? 100000 : 20;
    const size = line.kind === 'keychain' && S.prices[b.size] ? String(b.size) : line.size;
    if (!(qty >= min && qty <= max)) return json({ error: `Please enter a quantity from ${min} to ${max.toLocaleString('en-MY')}.` }, 400);
    await c.q('UPDATE cart SET qty=?, size=? WHERE id=?', qty, size, line.id);
  }
  return json(await cartView(c));
}

// ---------- Checkout, payment, orders ----------

export const STATUSES = { pending: 'Awaiting payment', paid: 'Paid, to make', production: 'In production', shipped: 'Shipped', ready: 'Ready for pickup', completed: 'Completed', cancelled: 'Cancelled' };
const orderOut = (o) => ({ no: o.no, created: o.created, status: o.status, statusLabel: STATUSES[o.status] || o.status, items: parse(o.items, []), subtotal: o.subtotal, shipping: o.shipping, total: o.total, contact: parse(o.contact, {}), delivery: parse(o.delivery, {}), note: o.note, physical: !!o.physical, payMethod: o.pay_method, payRef: o.pay_ref, paidAt: o.paid_at, tracking: o.tracking });

function shippingFor(S, physical, delivery) {
  if (!physical || delivery.method !== 'courier') return 0;
  return EAST.includes(delivery.address?.state) ? S.shipEast : S.shipWest;
}

// Turns the cart into an order that is waiting for payment.
async function checkout(c, b) {
  // No account is needed: a visitor checks out with just an email. Their order number and that email open the order later.
  if (!c.user) return json({ error: 'Your cart is empty.' }, 400);
  const S = await settings(c), cart = await cartView(c);
  if (!cart.lines.length) return json({ error: 'Your cart is empty.' }, 400);
  const contact = { name: cleanText(b.contact?.name, 80), phone: cleanText(b.contact?.phone, 30).replace(/[^\d+ ]/g, ''), email: c.user.guest ? cleanText(b.contact?.email, 120).toLowerCase() : c.user.email };
  if (contact.name.length < 2) return json({ error: 'Please enter your name.', field: 'name' }, 400);
  if (contact.phone.replace(/\D/g, '').length < 8) return json({ error: 'Please enter a contact number we can reach you on.', field: 'phone' }, 400);
  if (!isEmail(contact.email)) return json({ error: 'Please enter a valid email address. Your order number is sent there.', field: 'email' }, 400);
  let delivery = { method: 'none' };
  if (cart.physical) {
    delivery = { method: b.delivery?.method === 'pickup' ? 'pickup' : 'courier' };
    if (delivery.method === 'courier') {
      delivery.address = readAddress(b.delivery?.address);
      const bad = addressProblem(delivery.address);
      if (bad) return json({ error: bad[0], field: bad[1] }, 400);
    }
  }
  const shipping = shippingFor(S, cart.physical, delivery), now = new Date();
  const no = `AK${now.toISOString().slice(2, 10).replace(/-/g, '')}-${newId().slice(0, 4).toUpperCase()}`;
  const items = cart.lines.map(({ id, ...l }) => l);
  await c.q("UPDATE orders SET status='cancelled' WHERE user_id=? AND status='pending'", c.user.id); // an older unpaid attempt is replaced by this one
  await c.q('INSERT INTO orders(no, user_id, created, status, items, subtotal, shipping, total, contact, delivery, note, physical) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    no, c.user.id, now.toISOString(), 'pending', JSON.stringify(items), cart.subtotal, shipping, cart.subtotal + shipping, JSON.stringify(contact), JSON.stringify(delivery), cleanLines(b.note, 500), cart.physical ? 1 : 0);
  // Remember the details for next time.
  await c.q('UPDATE users SET name=?, phone=?, address=? WHERE id=?', contact.name, contact.phone, delivery.address ? JSON.stringify(delivery.address) : c.user.address, c.user.id);
  return json({ no });
}

// Hands over what was paid for. Called once, when an order becomes paid.
async function fulfil(c, o) {
  for (const it of parse(o.items, [])) {
    if (it.kind === 'credits') await c.q('UPDATE users SET credits = credits + ?, bought = bought + ? WHERE id = ?', it.n * it.qty, it.n * it.qty, o.user_id);
    if (it.kind === 'hd') { await c.q('UPDATE designs SET hd = 1 WHERE id = ?', it.designId); await keep(c, it.designId); }
    if (it.kind === 'keychain') await keep(c, it.designId);
  }
  await c.q('DELETE FROM cart WHERE user_id = ?', o.user_id);
}

// PAYMENT IS A MOCK FOR NOW, shaped like Stripe. No money moves and no card details ever reach this server:
// the test payment page only tells us which method was picked and whether the test card was the "declined" one.
// To go live with Stripe: create a Checkout Session (or PaymentIntent) here with the order number as
// client_reference_id, send the customer to it, and mark the order paid from the signed
// checkout.session.completed webhook instead of from the browser. Stripe covers cards, FPX and GrabPay in Malaysia.
const PAY_METHODS = { card: 'Card', fpx: 'FPX online banking', grabpay: 'GrabPay' };
async function pay(c, b) {
  if ((c.env.PAYMENT_MODE || 'test') !== 'test') return json({ error: 'Online payment is not connected yet. Please message us on WhatsApp to pay for this order.' }, 503);
  const o = c.user && (await c.one('SELECT * FROM orders WHERE no = ? AND user_id = ?', cleanText(b.no, 20), c.user.id));
  if (!o) return json({ error: 'That order was not found.' }, 404);
  if (o.status !== 'pending') return json({ ok: true, no: o.no });
  if (b.outcome === 'fail') return json({ error: 'Your card was declined. Nothing was charged. Try another card or payment method.' }, 402);
  const method = PAY_METHODS[b.method] ? b.method : 'card';
  const paid = await c.one("UPDATE orders SET status=?, pay_method=?, pay_ref=?, paid_at=? WHERE no=? AND status='pending' RETURNING *",
    o.physical ? 'paid' : 'completed', PAY_METHODS[method] + ' (test)', `TEST-${newId().slice(0, 8).toUpperCase()}`, new Date().toISOString(), o.no);
  if (paid) { await fulfil(c, o); c.ctx.waitUntil(orderEmail(c, paid).catch(() => {})); }
  return json({ ok: true, no: o.no });
}

// The order confirmation email. Sent through Resend once RESEND_API_KEY and MAIL_FROM are set as secrets; until then nothing is sent.
const canMail = (env) => !!(env.RESEND_API_KEY && env.MAIL_FROM);
async function orderEmail(c, o) {
  const env = c.env, contact = parse(o.contact, {});
  if (!canMail(env) || !isEmail(contact.email)) return;
  const money = (sen) => `${env.CURRENCY || 'RM'}${(sen / 100).toFixed(2)}`, esc = (t) => String(t).replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const lines = parse(o.items, []).map((l) => `<tr><td style="padding:6px 0">${l.kind === 'hd' ? '' : `${l.qty} × `}${esc(l.title)}</td><td align="right">${money(l.total)}</td></tr>`).join('');
  const link = `${c.url.origin}/track?no=${o.no}`;
  await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM, to: [contact.email], subject: `Your Keychain Studio order ${o.no}`,
      html: `<div style="font-family:system-ui,sans-serif;max-width:520px;color:#1c2416"><h2>Thank you, ${esc(contact.name)}.</h2><p>We have received your payment. Your order number is <b>${o.no}</b>.</p><table width="100%" style="border-collapse:collapse">${lines}<tr><td style="padding:6px 0">Delivery</td><td align="right">${o.shipping ? money(o.shipping) : 'Free'}</td></tr><tr><td style="padding:8px 0;border-top:1px solid #ddd"><b>Total</b></td><td align="right" style="border-top:1px solid #ddd"><b>${money(o.total)}</b></td></tr></table><p>Check your order any time: <a href="${link}">${link}</a>. Enter this order number and this email address.</p></div>`,
    }),
  });
}

// Order tracking without an account: the order number together with the email used at checkout.
// Only what a status page needs is returned, never the full address or phone number.
async function track(c, b) {
  const no = cleanText(b.no, 20).toUpperCase().replace(/\s/g, ''), email = cleanText(b.email, 120).toLowerCase();
  if (!/^AK\d{6}-[A-Z0-9]{4}$/.test(no)) return json({ error: 'Please check the order number. It looks like AK261220-7F3K.', field: 'no' }, 400);
  if (!isEmail(email)) return json({ error: 'Please enter the email address used for the order.', field: 'email' }, 400);
  if (await tooManyTries(c, 'track')) return json({ error: 'Too many tries from this connection. Please wait 15 minutes, or message us on WhatsApp.' }, 429);
  const o = await c.one("SELECT * FROM orders WHERE no = ? AND status != 'cancelled'", no);
  if (!o || parse(o.contact, {}).email !== email) return json({ error: 'We could not find an order with that number and email. Please check both.' }, 404);
  const full = orderOut(o), a = full.delivery.address;
  return json({ order: { ...full, contact: { name: full.contact.name }, note: '', delivery: { method: full.delivery.method, to: a ? [a.city, a.state].filter(Boolean).join(', ') : '' } } });
}

async function contactMessage(c, b) {
  const name = cleanText(b.name, 80), email = cleanText(b.email, 120).toLowerCase(), phone = cleanText(b.phone, 30).replace(/[^\d+ ]/g, ''), message = cleanLines(b.message, 2000);
  if (name.length < 2) return json({ error: 'Please enter your name.', field: 'name' }, 400);
  if (!isEmail(email)) return json({ error: 'Please enter a valid email address.', field: 'email' }, 400);
  if (message.length < 10) return json({ error: 'Please write your message.', field: 'message' }, 400);
  if (await tooManyTries(c, 'msg')) return json({ error: 'Too many messages from this connection. Please message us on WhatsApp instead.' }, 429);
  await c.q('INSERT INTO messages(created, name, email, phone, message) VALUES(?,?,?,?,?)', new Date().toISOString(), name, email, phone, message);
  return json({ ok: true });
}

// ---------- Routes ----------

async function api(c) {
  const { req, env, url } = c, path = url.pathname, post = req.method === 'POST';
  let m;
  if ((m = path.match(/^\/api\/wm\/([a-z0-9]{12})$/)) && post) return saveWatermarked(c, m[1]);
  // Every other POST carries JSON. Browsers will not send that across sites without asking first.
  let b = {};
  if (post) {
    if (!(req.headers.get('content-type') || '').includes('application/json')) return json({ error: 'Bad request.' }, 400);
    b = await req.json().catch(() => null);
    if (!b || typeof b !== 'object') return json({ error: 'Bad request.' }, 400);
  }
  const signedIn = () => c.user && !c.user.guest;
  const needLogin = () => json({ error: 'Please sign in first.', login: true }, 401);

  if (path === '/api/boot') {
    const S = await settings(c), cart = c.user ? await c.one('SELECT COUNT(*) AS n FROM cart WHERE user_id = ?', c.user.id) : { n: 0 };
    return json({ user: publicUser(c.user), cart: cart.n, whatsapp: (env.WHATSAPP_NUMBER || '').replace(/\D/g, ''), currency: env.CURRENCY || 'RM', demo: !connected(env), testPay: (env.PAYMENT_MODE || 'test') === 'test', mail: canMail(env), unlimited: unlimited(env), states: STATES, east: EAST, ...S, houseRules: undefined });
  }
  if (post) {
    if (path === '/api/signup') return signup(c, b);
    if (path === '/api/login') return login(c, b);
    if (path === '/api/logout') return logout(c);
    if (path === '/api/profile') return signedIn() ? profile(c, b) : needLogin();
    if (path === '/api/password') return signedIn() ? password(c, b) : needLogin();
    if (path === '/api/generate') return generate(c, b);
    if (path === '/api/ready') return readyPick(c, b);
    if (path === '/api/adjust') return adjust(c, b);
    if (path === '/api/cart/add') return cartAdd(c, b);
    if (path === '/api/cart/update') return cartUpdate(c, b);
    if (path === '/api/checkout') return checkout(c, b);
    if (path === '/api/pay') return pay(c, b);
    if (path === '/api/contact') return contactMessage(c, b);
    if (path === '/api/track') return track(c, b);
    return json({ error: 'Not found.' }, 404);
  }
  if (path === '/api/ready') return json({ ready: await readyList(c) });
  if (path === '/api/cart') return json(await cartView(c));
  if (path === '/api/designs') {
    const rows = c.user ? await c.q('SELECT * FROM designs WHERE user_id = ? ORDER BY created DESC LIMIT 60', c.user.id) : [];
    return json({ designs: rows.map((d) => designOut(d, url.origin)) });
  }
  if ((m = path.match(/^\/api\/design\/([a-z0-9]{12})$/))) {
    const d = c.user && (await c.one('SELECT * FROM designs WHERE id = ? AND user_id = ?', m[1], c.user.id));
    return d ? json({ design: designOut(d, url.origin) }) : json({ error: 'That design was not found.' }, 404);
  }
  if ((m = path.match(/^\/api\/design\/([a-z0-9]{12})\/hd$/))) return c.user ? hdFile(c, m[1]) : needLogin();
  if (path === '/api/orders') {
    if (!signedIn()) return needLogin();
    return json({ orders: (await c.q("SELECT * FROM orders WHERE user_id = ? AND status != 'cancelled' ORDER BY created DESC LIMIT 100", c.user.id)).map(orderOut) });
  }
  if ((m = path.match(/^\/api\/order\/(AK\d{6}-[A-Z0-9]{4})$/))) {
    const o = c.user && (await c.one('SELECT * FROM orders WHERE no = ? AND user_id = ?', m[1], c.user.id)); // guests see the orders they placed in this browser
    return o ? json({ order: orderOut(o) }) : json({ error: 'That order was not found.' }, 404);
  }
  return json({ error: 'Not found.' }, 404);
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url), db = env.DB.get(env.DB.idFromName('main'));
    const c = { req, env, ctx, url, db, ip: req.headers.get('cf-connecting-ip') || 'unknown', q: (sql, ...p) => db.run(sql, ...p), one: async (sql, ...p) => (await db.run(sql, ...p))[0] };
    try {
      let m, res;
      const path = url.pathname;
      if (path.startsWith('/api/')) { c.user = await loadUser(c); res = await api(c); }
      else if (path === '/admin' || path.startsWith('/admin/')) res = await adminRoutes(c);
      else if ((m = path.match(/^\/img\/ready-([a-z0-9-]{2,40})\.jpg$/))) res = await readyImage(c, m[1]);
      else if ((m = path.match(/^\/img\/([a-z0-9]{12})\.jpg$/))) res = await image(c, m[1]);
      else if ((m = path.match(/^\/d\/([a-z0-9]{12})$/))) res = await designPage(c, m[1]);
      else return env.ASSETS.fetch(req);
      if (c.cookie) { res = new Response(res.body, res); res.headers.append('set-cookie', c.cookie); }
      return res;
    } catch (e) {
      console.log('worker error', e?.stack || e);
      return json({ error: 'Something went wrong. Please try again.' }, 500);
    }
  },
};
