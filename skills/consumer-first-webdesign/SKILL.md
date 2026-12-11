---
name: consumer-first-webdesign
description: Design and build consumer-first product marketing websites with editorial restraint, tactile real-world device photography, outcome-led storytelling, and quiet micro-craft (in the vein of Instinct, Apple, and modern consumer product launches). Use when creating, redesigning, or polishing a consumer product homepage or landing page that currently feels overly technical, SaaS-templated, or architecture-heavy. Pairs with `website-copy` for claims/copy and `impeccable` for accessibility and responsive hardening; not for in-product app UI, admin consoles, or dense developer docs.
---

# Consumer-First Web Design

Build consumer product pages that feel calm, tactile, and immediately human. The goal is to make a visitor *feel* what owning the product does for their day in 15 seconds—without wading through architecture diagrams, feature matrices, or generic SaaS chrome.

## 1. Read the product context first

Before changing layout or writing code:
- Read `PRODUCT.md` and `DESIGN.md` (when present) so the page stays faithful to real capabilities, brand personality, and anti-references.
- Audit what the product *actually* does today. Separate **human moments** (what belongs on the main landing page) from **specs, protocols, and architecture** (what belongs on a linked `/details`, `/specs`, or `/privacy` page).
- If rewriting headlines or claims, pair with the `website-copy` skill so every claim stays provable and free of AI tells.

## 2. Core principles

### Lead with everyday outcomes, not architecture
- Frame every section around a concrete moment a normal person instantly recognizes: moving a dentist appointment, approving a $118 bill, getting a refund from support chat, catching a flight delay.
- Ban infrastructure vocabulary (protocols, runtime names, APIs, OS build numbers, "MCP", "LLM", "container", "demo workspace") from the hero and main narrative. Link to a dedicated `/details` page for technical buyers.
- Cap each narrative section at **one short heading + one or two plain sentences**. If a section needs four bullet points and a caveat caption, split it or demote the detail to `/details`.

### Tactile real-world photography over boxed screenshots
- Prefer warm, shallow-depth-of-field photographs of a real phone or laptop in a hand or on a sunlit desk, zoomed into **one legible interaction** (a single approval card, a text exchange, a push notification, a boarding pass).
- Avoid shrinking entire desktop windows into boxed browser frames, multi-tab screenshot carousels, or cluttered feature-tour widgets on the main scroll path.
- Never slap technical disclaimers (*"Recorded at 1.5× speed in a development build"*) under primary showcase photos; keep captions short, narrative, and human.

### Editorial typography and radical whitespace
- Anchor on a crisp, light editorial canvas (`#ffffff`, `#fdfcfb`, or soft warm sand `#f4efec`) with deep ink (`#181818`–`#1f2322`) and muted secondary ink (`#585254` / `#6b6b6b`). Reserve color for photography and at most one disciplined accent.
- Pair a distinctive editorial display or humanist grotesque headline face with a clean, legible sans body (`-0.01em` tracking, tight headline leading ~`1.08–1.15`, body ~`18–22px` on desktop with `~45–55ch` line length). Never default to generic Inter/Roboto SaaS styling.
- Give sections generous vertical breathing room (`96px–160px` desktop section cadence). One focal idea per viewport height.

### Quiet, memorable micro-craft
- Use **at most two** signature polish touches across the whole page so nothing feels noisy:
  - Soft, staggered scroll reveals (`opacity` + small `translateY`, smooth deceleration curve like `cubic-bezier(0.22, 1, 0.36, 1)`).
  - Subtle inline visual beats (e.g., small animated icons/doodles that react on hover or scroll beside concrete action verbs like *"book a table"* or *"pay this month's bills"*).
  - A minimal, high-contrast sticky or floating pill CTA that stays effortless to reach without a heavy navbar.
- Always honor `@media (prefers-reduced-motion: reduce)` by rendering elements immediately at rest with zero animation.

### Human trust and privacy framing
- Treat security, payments, and privacy as calm reassurance—not a compliance table. Pair one plain sentence (*"Nothing gets paid until you tap approve"*, *"Your information stays yours"*) with a visual of the actual approval or control moment.
- Keep the top header minimal: wordmark on the left, one or two quiet links on the right (e.g., `Log in` or `Specs`). Move secondary links to a clean, airy footer.

## 3. Page blueprint

Use this 5-beat vertical rhythm as the default starting structure (adapt count to the product's strongest 3–4 moments):

1. **Minimal header + airy hero**
   - Wordmark + 1–2 quiet nav links.
   - Single human promise (`h1`, ~7–12 words) + iconic brand mark or single crisp visual anchor + primary pill CTA.
2. **Everyday delegation / core moments (2–3 photo+caption beats)**
   - Short section heading + 1–2 sentence setup highlighting concrete tasks.
   - Large, unboxed real-world device photos with 1–2 sentence narrative captions underneath or beside them.
3. **Where & how it fits your life**
   - One focused beat showing the devices/surfaces people actually use (phone in hand, laptop on desk, voice/text) without a matrix of OS badges.
4. **Trust, payments, and privacy by design**
   - Plain-language privacy guarantee + a single unmistakable proof visual (e.g., a payment or action confirmation card where the user clearly holds the trigger).
5. **Quiet ecosystem + closing CTA + minimal footer**
   - One short beat on working with the tools they already use (email, calendar, shopping, notes)—no logo-soup wall.
   - Direct CTA + link to `/details` for specs/privacy + clean footer.

## 4. Anti-patterns to replace

| Avoid (Developer / Generic SaaS) | Use Instead (Consumer-First) |
| --- | --- |
| 3-column icon-card feature grids & badge walls | Full-bleed editorial beats with one idea per viewport |
| Tabbed desktop screenshot carousels with tiny UI text | Large, tight-cropped real-world device photos of one legible moment |
| Architecture/protocol jargon in hero & lede | Everyday human outcomes in hero; specs on `/details` |
| Heavy bordered cards, drop shadows, glassmorphism | Flat light canvas, crisp photography, generous negative space |
| Multi-paragraph captions with caveats/disclaimers | One or two narrative sentences describing what just happened |
| Cluttered multi-dropdown navbars & competing CTAs | Wordmark + 1–2 quiet nav links + one clear pill CTA |

## 5. Build and verify

1. **Check every claim** against the repository's real capabilities (no invented features or fake metrics).
2. **Verify rendered views** at both desktop (`1440×900`) and mobile (`390×844`) using the project's browser tooling:
   - Above the fold reads cleanly with balanced headline breaks and no orphaned last word.
   - Every device photo's key UI text is readable at normal viewing distance without zooming.
   - Whitespace feels intentional, not broken; reduced-motion renders cleanly; keyboard focus and contrast pass WCAG AA.
3. **Run the leave-it-alone check:** strip any border, kicker, badge, or extra sentence that does not make the page clearer or more trustworthy.
