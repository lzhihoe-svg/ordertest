# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users
People in Malaysia who want a few custom acrylic keychains for themselves, as gifts, for a pet, a couple or a small occasion. Mostly on a phone, not designers, often arriving from WhatsApp or social media. Bulk buyers (schools, companies, events, weddings) are welcome but are not the focus. (Confirmed by the owner: "Everyone, small orders first".)

## Product Purpose
A shop where a customer types an idea, sees a photo-style mockup of their own acrylic keychain in under a minute, changes it until it is right, and orders it. Success is a visitor who tries one idea, likes what they see and checks out.

## Positioning
You do not need artwork or a designer: you describe the keychain in plain words and see it before paying. Made by Aramega Textile Sdn Bhd, which prints and delivers it.

## Operating Context
- The first design is free, then 5 free changes; more changes are sold in packs.
- The watermarked download is free; the Full HD file without watermark is paid.
- Keychains are priced by size (longest side) and quantity; courier or free self pickup.
- WhatsApp is the main support channel.
- Staff use a PIN-protected back end at /admin (orders, print files, customers, messages, prices).

## Capabilities and Constraints
- Cloudflare Worker with static pages built from `pages/` by `build.js`; no framework.
- Design rules (prompts, flag rule, watermark) are carried over from the Aramega Acrylic Studio and must not change with the look.
- Payment is a mock until a gateway is connected. Prices are placeholders set in /admin/settings.
- Keychain only (no medals on this site).

## Brand Commitments
- Name: Aramega. The Aramega logo (lime tee with ink outline and pink corner) stays.
- The site's palette is free: it does not have to be lime green (owner: "Keep the logo, free the colours").
- Owner's words for the feel: user friendly, welcoming, modern, 2026, calm; not ugly, not a wall of information; real keychain pictures, not illustrations.

## Evidence on Hand
- Photo-style keychain mockups made by Aramega's own generator, in `public/photos/`. The owner approved using them until photos of real finished keychains are supplied.
- No testimonials, customer counts, reviews or press exist: none may be invented.

## Product Principles
1. One thing at a time: each screen asks the customer for a single decision.
2. Show the keychain, not a description of it.
3. Free to try is the invitation; prices appear when the customer is choosing what to buy.
4. Plain words a first-time buyer understands.

## How customers buy (owner, 19 Dec 2026)

- The shop sells AI-generated pictures as keychains. Most customers play with the prompt first; price, cart and checkout come after they have a design they like. Do not put prices or ordering in front of the designer.
- Wherever an order line is shown (cart, checkout summary, order page, back end), the picture is the customer's own generated keychain.
- The home page shows many keychain pictures. Pictures carry a short title, never a descriptive caption.
- Ready-made designs: a catalogue page (`/ready`) of designs customers can pick and order as they are, or change. The owner is aiming for about 100. The list is `src/ready.js`, pictures in `public/photos/`.

## Brand and rules update (owner, 20 Dec 2026)

- The site is called KEYCHAIN STUDIO, not Aramega. Aramega Textile Sdn Bhd stays only as the company that runs it (footer, terms, contact). The Aramega logo is no longer used; the mark is `public/mark.svg`.
- Theme: lime green fading to white, as a gradient. This replaces the lilac palette.
- New customers get 3 free changes (was 5). More changes are sold after that.
- The keychain page starts at quantity 1 and shows the price for 1.

## Update (owner, 20 Dec 2026, later)

- Home page shows 12 ready-made designs (3 rows on desktop), then short premium sections: three steps, a bulk and door-gift feature, a dark "how it is made" band, and the closing prompt box.
- Sizes are in inches, 2 to 6. One 2 inch piece is RM2.50; each size up costs 12 to 20% more. Quantity breaks take about 4% off each step. All editable in the back end.
- The mark must look premium, not like a knockoff: a round dark seal with a lime key tag and K (`public/mark.svg`), with a letter-spaced KEYCHAIN STUDIO wordmark.
