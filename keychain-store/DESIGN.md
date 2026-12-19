---
name: Aramega Keychain Store
description: One sentence becomes one acrylic keychain; pictures sit beside the sentences that describe them.
colors:
  lime: "#c1e788"
  lime-lo: "#aedb70"
  lime-hi: "#d3f0a6"
  lime-wash: "oklch(96% .05 128)"
  ink: "oklch(25% .055 292)"
  forest: "oklch(40% .15 296)"
  muted: "oklch(45% .045 292)"
  paper: "oklch(95.6% .022 296)"
  surface: "oklch(99.2% .005 296)"
  tile: "oklch(97.6% .008 296)"
  lilac: "oklch(90.5% .045 296)"
  lilac-deep: "oklch(80% .08 296)"
  line: "oklch(89.5% .028 296)"
  line-strong: "oklch(79% .04 296)"
  pink-wash: "oklch(94.5% .04 350)"
  danger: "oklch(45% .17 28)"
  danger-wash: "oklch(95% .03 28)"
  whatsapp: "#1f9d55"
typography:
  display: { fontFamily: "Bricolage Grotesque, Figtree, sans-serif", fontSize: "clamp(40px, 10.5vw, 84px)", fontWeight: 700, lineHeight: 0.98, letterSpacing: "-.03em" }
  headline: { fontFamily: "Bricolage Grotesque, Figtree, sans-serif", fontSize: "clamp(28px, 5vw, 46px)", fontWeight: 650, lineHeight: 1.12, letterSpacing: "-.035em" }
  title: { fontFamily: "Bricolage Grotesque, Figtree, sans-serif", fontSize: "20px", fontWeight: 650, lineHeight: 1.12, letterSpacing: "-.025em" }
  body: { fontFamily: "Figtree, system-ui, -apple-system, Segoe UI, sans-serif", fontSize: "16px", fontWeight: 400, lineHeight: 1.55 }
  label: { fontFamily: "Figtree, system-ui, -apple-system, Segoe UI, sans-serif", fontSize: "14px", fontWeight: 600 }
rounded: { field: "14px", inner: "22px", panel: "28px", picture: "clamp(28px, 5vw, 48px)", pill: "999px" }
spacing: { gap: "14px", gutter-phone: "16px", gutter: "24px", panel: "26px", column-gap: "64px" }
components:
  button: { backgroundColor: "{colors.surface}", textColor: "{colors.ink}", rounded: "{rounded.pill}", padding: "0 22px", height: "48px" }
  button-go: { backgroundColor: "{colors.lime}", textColor: "{colors.ink}", rounded: "{rounded.pill}", padding: "0 30px", height: "58px" }
  button-go-hover: { backgroundColor: "{colors.lime-lo}" }
  button-dark: { backgroundColor: "{colors.ink}", textColor: "{colors.surface}", rounded: "{rounded.pill}" }
  button-dark-hover: { backgroundColor: "{colors.forest}" }
  choice-pill-selected: { backgroundColor: "{colors.ink}", textColor: "{colors.surface}", rounded: "{rounded.pill}", height: "48px" }
  input: { backgroundColor: "{colors.surface}", textColor: "{colors.ink}", rounded: "{rounded.field}", padding: "12px 15px" }
  panel: { backgroundColor: "{colors.surface}", rounded: "{rounded.panel}", padding: "26px" }
  message-bubble: { backgroundColor: "{colors.ink}", textColor: "{colors.surface}", rounded: "{rounded.inner}", padding: "14px 18px 15px" }
---

# Design System: Aramega Keychain Store

## Overview

**Creative North Star: "The Sentence and the Keychain"**

Every screen pairs a keychain picture with the plain sentence that describes it. The ground is a soft lilac haze, the writing is deep violet ink, pictures sit in white rounded tiles, and every control is a pill. The mood is calm, welcoming and modern: the pictures carry the colour and the interface stays quiet around them. One stylesheet (`public/site.css`) serves the shop and the `/admin` back end. The shop refuses the feature-list page: no step cards, and no prices on the home page.

**Key Characteristics:**
- Lilac ground, violet ink, white tiles; all neutrals share hue 292 to 296.
- One lime button per screen: the main action.
- Square pictures with generous corners, each beside its sentence.
- Pill controls; a dark ink fill marks whatever is selected.
- Pictures are generator mockups and are labelled as mockups.

## Colors

A tinted violet neutral family with one reserved accent taken from the logo.

### Primary
- **Logo Lime** (`lime`): the main action only ("Design yours, free", "Show me my keychain", "Order this keychain", "Add to cart"). Hover darkens to `lime-lo`. Its only other uses are small signals: text selection, the bubble's typing caret, the textarea flash (`lime-hi`), and new / paid order tags.

### Secondary
- **Deep Violet Ink** (`ink`): text, the dark button, the message bubble, and every selected state.
- **Bright Violet** (`forest`): focus outline, text caret, dark-button hover, the quantity nudge line.

### Tertiary
- **Pink Wash**: the "out of changes" box and pending tags. **Danger** with its wash: errors and delete. **WhatsApp Green**: WhatsApp buttons only.

### Neutral
- **Lilac Haze** (`paper`): page ground and sticky top bar.
- **White Tile** (`surface`): panels, fields, default buttons. **Picture Tile** (`tile`): behind every picture.
- **Lilac** and **Deep Lilac**: soft filled bands, quiet chips, hovers, link underlines.
- **Muted Violet** (`muted`): secondary text. **Line** and **Line Strong**: dividers and control borders.

### Named Rules
**The One Lime Rule.** Lime is for the main action. If two lime buttons show on one screen, one of them is wrong.
**The Ink Selects Rule.** Selected size, selected thumbnail (ink ring), active tab, segmented control, chosen price cell: all ink with white text. Never lime.

## Typography

**Display Font:** Bricolage Grotesque (with Figtree fallback)
**Body Font:** Figtree (with system-ui fallback)

Both are variable fonts, weights 400 to 800, self-hosted in `public/fonts/` (`bricolage.woff2`, `figtree.woff2`); no font CDN.

**Character:** A slightly quirky display face for short friendly lines, over an even, rounded text face that stays readable on a phone.

### Hierarchy
- **Display** (700, clamp 40 to 84px, 0.98): home hero only. The designer heading is one step down (clamp 32 to 54px).
- **Headline** (650, clamp 28 to 46px, 1.12): section openers; page titles use clamp 30 to 44px.
- **Title** (650, 18 to 23px): panel headings, cart lines, in-panel prompts.
- **Body** (400, 16px, 1.55): leads are 17 to 20px in `muted`, under about 56ch; legal prose under 68ch.
- **Label** (600, 14px): field labels, hints, tags. Sentence case everywhere; no uppercase labels.

### Named Rules
**The Tabular Money Rule.** Prices, totals, counts and quantities use tabular figures; the running total is display weight 700.

## Layout

Content is capped at 1200px (760px for reading pages, 480px for sign-in) with 24px gutters, 16px on phones. Two-column screens (home hero, designer, keychain page, cart) split at 900 to 940px with a 64px gap, and the action column sticks below the top bar. Below that everything is one column, and on the home page the picture leads. The idea gallery runs 2, 3, then 4 columns (700px, 1000px), with alternate tiles dropped 44px at four columns. Sections are separated by fluid space (clamp 64 to 130px), not rules.

## Elevation & Depth

Mostly flat: depth comes from white tiles on the lilac ground. One soft violet-tinted shadow (`--lift`) is kept for things that float: the hero picture, the message bubble, the designer result panel, and gallery tiles on hover (lift 6px, tilt 1.2deg). The lime button gains a lime glow on hover.

**The Flat Panel Rule.** Panels and back-end cards have no shadow and no border; the tone step is the edge.

## Shapes

Round throughout. Controls are full pills (999px); text fields 14px; inner boxes and small tiles 16 to 22px; panels 28px; large pictures clamp 28 to 48px. Pictures are always square. Borders are 1.5px and appear only on controls; 1px `line` hairlines divide rows. Motion uses one ease (`cubic-bezier(.16,1,.3,1)`): pictures arrive by un-blurring, and all motion stops under reduced-motion.

## Components

### Buttons
- **Shape:** pill, 48px tall (38px small, 58px big), weight 650; press scales to 0.98.
- **Primary:** lime fill, ink text. One per screen.
- **Dark:** ink fill, white text, for the supporting submit (Apply, "Show me").
- **Outlined (default):** white fill, 1.5px `line-strong` border, ink border on hover (Full HD download, "Try another version"). **Disabled:** lilac fill, muted text.

### Chips
- **Size pills, tabs, segmented control:** white or transparent at rest, ink fill when selected.
- **Tags:** small lilac pill with a 7px dot; status colour lives in the wash and the dot.

### Cards / Containers
- White, 28px radius, 26px padding (22px radius, 20px padding on phones), no border, no shadow.
- Pictures sit on `tile`; thumbnails are dimmed until hovered or selected; the selected one gets a double ring (paper, then ink).

### Inputs / Fields
- **Style:** white, 1.5px `line-strong`, 14px radius. Single-line asks become pills; the idea textarea has 22px corners and 17px text.
- **Focus:** ink border plus a 4px lilac ring. **Error:** danger border, danger-wash ring, message below.

### Navigation
- Sticky lilac bar: logo, three pill links (current page gets a white pill), ghost Sign in and Cart with an ink count badge. Labels collapse to icons on phones.

### Message Bubble
The home page signature. The typed sentence sits in an ink bubble with white text, 22px corners with one 6px tail corner, overlapping the lower corner of the hero picture. It types itself, then the matching picture un-blurs.

## Do's and Don'ts

### Do:
- **Do** put the sentence next to its picture; the idea text is the caption.
- **Do** label pictures honestly: those in `public/photos/` are AI mockups from the Aramega generator, not product photographs. Alt text says "mockup" and the footer says so on every page.
- **Do** keep one lime button per screen and mark selection with ink.
- **Do** load fonts from `public/fonts/` only.

### Don't:
- **Don't** show prices on the home page; link to "Sizes and prices" instead.
- **Don't** use lime for selection, decoration, links or large fills.
- **Don't** present a mockup as a photo of a finished keychain, or invent reviews, counts or testimonials.
- **Don't** add step cards, feature grids, or bordered and shadowed cards.
- **Don't** change the Aramega logo.

## Later additions

- Gallery tiles (`.shot`) carry a title (`h3`, 17px, weight 600) under the picture and no caption. The same tile is used on the home page (first 24) and on `/ready` (all, unstaggered with `.shots-grid.flat`).
- Checkout summary lines (`.oline`) show a 64px rounded thumbnail of the customer's own design beside the line text and amount.

- Theme change (owner request): the lilac ground and violet ink are replaced. The page ground is a lime-to-white vertical gradient set on `body`; ink is a green-black; the soft fill tokens (`--lilac`, `--lilac-deep`, names kept) are now soft limes. Panels carry a 1px line ring so white sits clearly on the near-white ground. The header is no longer sticky, so the gradient reads unbroken. The "One Lime" rule above no longer applies; the main action is still the solid lime pill.
- Brand: the wordmark is "KEYCHAIN STUDIO" in uppercase display type beside `public/mark.svg` (dark tile, lime keyring star).
