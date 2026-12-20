# Aramega Keychain Store

An online shop for custom acrylic keychains. Customers describe a design, get an AI mockup, change it, then buy:

- **keychains**, priced by size and quantity
- **extra design changes** (5 free, then packs of 5 or 10)
- the **Full HD file without watermark** (the watermarked download is free)

The design rules (prompts, flag rule, watermark, print-file tools) are carried over from the Aramega Acrylic Studio (`aramega-design-studio1`). This store is a separate Cloudflare Worker and does not touch that one.

## Pages

| Customer | |
|---|---|
| `/` | Home |
| `/design` | The designer |
| `/keychain` | Product page with the price calculator |
| `/ready` | Ready-made designs to pick and order. The list is `src/ready.js`; pictures are `public/photos/<slug>.jpg` |
| `/track` | Order tracking without an account: order number plus the email used at checkout |
| `/pay` | Practice payment page shaped like Stripe (card, FPX, GrabPay). No card details are sent to the server |
| `/cart`, `/checkout`, `/pay`, `/order` | Cart, checkout, payment, order status |
| `/login`, `/account` | Sign in or create an account; designs, changes left, orders, details |
| `/contact`, `/terms` | Contact us; terms and conditions |

| Back end | |
|---|---|
| `/admin` | Orders, with print files (transparent PNG, vector trace, colours) for each design |
| `/admin/customers` | Customers: adjust changes left, reset a password |
| `/admin/messages` | Messages from the Contact us page |
| `/admin/settings` | Keychain prices by size and quantity, pack and HD prices, delivery charges |

## Files

- `pages/` – the customer pages. `npm run build` wraps them with the shared header and footer into `public/` (the built files are committed, so Cloudflare needs no build step)
- `public/` – what is served: built pages, `site.css`, `site.js`
- `src/shop.js` – the shop: accounts, designing, cart, checkout, payment
- `src/admin.js` – the back end
- `wrangler.jsonc` – settings: WhatsApp number, admin PIN, daily limits, image model

Pictures are stored in Cloudflare KV. Accounts, designs, carts, orders and prices are in one SQLite database (a Durable Object). Both are created automatically on the first deploy.

## Deploy

```bash
npm install
npx wrangler login
npx wrangler secret put ARK_API_KEY      # Seedream on BytePlus (or OPENAI_API_KEY)
npx wrangler secret put RESEND_API_KEY   # optional: order confirmation emails through Resend
npx wrangler secret put MAIL_FROM        # optional: the sender, e.g. "Keychain Studio <orders@yourdomain>"
npx wrangler deploy
```

Or connect this folder in the Cloudflare dashboard (Workers, import a repository, root directory `keychain-store`, deploy command `npx wrangler deploy`).

Dashboard settings that matter (Worker, Settings, Build):

- Production branch: the branch that holds this folder (`claude/affectionate-noether-j31n7b` until it is merged into `master`)
- Root directory: `/keychain-store`
- Build command: none. Deploy command: `npx wrangler deploy`
- The Worker's name in Cloudflare must match `name` in `wrangler.jsonc` (`aramega-keychain-store`)

Without an API key the site runs in **preview mode**: designs are sample drawings, so the whole shop can still be tried.

## Before going live

1. **Payment is a mock.** `PAYMENT_MODE` is `"test"`: the payment page marks the order paid without taking money. See `pay()` in `src/shop.js` for where a real gateway (Billplz, iPay88, Stripe) plugs in.
2. **Prices are placeholders.** Set the real ones in `/admin/settings`.
3. **Change `ADMIN_PIN`** in `wrangler.jsonc`.
4. **Terms and conditions** are a first draft to review.

## Local test

```bash
npm run dev
```


## Checkout without an account

Customers can check out with only a name, phone and email. The order number plus that email opens the order on `/track`. Confirmation emails are sent only when `RESEND_API_KEY` and `MAIL_FROM` are set; this part has not been tested against the live email service yet.
