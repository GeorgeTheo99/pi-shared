---
name: website-copy
description: Workshop, write, rewrite, or edit marketing copy for a website. Use when the user asks for or about a hero headline, tagline, lede, value proposition, section heading, CTA, page title or meta description, or which message a homepage, landing, pricing, product, or about page should lead with; also for tightening existing page copy and removing AI-sounding phrasing. Covers positioning, headline options with a recommendation, keeping every surface that repeats the line in sync, and checking the result in the rendered page. Not for in-product interface microcopy (errors, buttons, empty states) or visual design; use impeccable or frontend-design for those.
---

# Website copy

Workshop the words on a marketing page, then ship them everywhere they appear. This skill covers positioning and page copy only. Layout, type, and color belong to `impeccable` / `frontend-design`; in-product microcopy belongs to `impeccable clarify`.

## 1. Gather context before writing

Discover it; ask only for what the repository cannot answer.

- **Product context.** Read `PRODUCT.md` (audience, purpose, brand personality, anti-references) and, for voice, `DESIGN.md` when they exist. They are the same files `impeccable` uses; do not create a second context file. Without them, read the README and the site's existing pages.
- **Facts inventory.** List what the products actually do today, from the code, product pages, and docs. Every claim has to come from this list.
- **Neighbors.** Read the copy around the line being changed: the lede under a headline, the next section heading, nav labels, the CTA. A new line must not repeat their words or contradict them.
- **Surfaces.** Find every place that repeats or must agree with the line: the `<h1>`, `<title>` and meta description, OpenGraph/Twitter title and generated social image, JSON-LD, README or store listing, and tests or snapshots that assert the string. Search for a distinctive phrase, then open the page's metadata, the root layout metadata, and the social image source directly, because paraphrases and shortened variants do not match a search.
- **Layout limits.** Note the container width (for example `max-width` in `ch`), font size, wrapping rules, and breakpoints, for the page and for a generated social image. They decide how long a headline can be and where it breaks.
- **Uncommitted copy.** Check `git status` and `git diff` on those files. Copy changed in this session or a previous one shows what was just replaced and why.

Ask the user only what stays open, usually: the one action the page should drive, who it is for, and whether the copy should describe today's lineup or a stated future direction.

## 2. Diagnose the situation

How much may change depends on what was handed over. State the diagnosis in one line, with the evidence, before proposing anything.

| Situation | Given | Job |
|---|---|---|
| **A. Blank or generic** | A one-line ask, or company-speak with no point of view | Build the argument from the facts. Latitude on angle, none on facts |
| **B. Real voice** | A draft with an angle, opinion, or recognizable wording, however rough | Keep their argument and vocabulary. Fix rhythm, vague lines, AI tells, structure |
| **C. Point edit** | "Fix this headline", "tighten this paragraph" | Change only what was asked plus the minimum around it |

In B and C the input is evidence of the user's taste: their vocabulary is a voice choice, where they spent words is a priority choice, what they left out is a scope choice, and their angle is the positioning. Deepen it; do not replace it with one you prefer. Once the user states a direction, it stands; do not reopen it.

When the user's own wording fails a check in step 3, or conflicts with `PRODUCT.md`, say so once with the reason and offer the fix as an option. Keep their wording as an option too; they decide.

## 3. Workshop

- **Decompose and lock.** Work in named units (headline, lede, each section heading, CTA). Draft several candidates per unit, keep the best, fix its worst flaw, lock it. Lines that already work start locked.
- **Three-question gate** for every line written or kept:
  1. Can the reader picture it?
  2. Can it be proven true or false?
  3. Could a competitor publish this exact sentence? If yes, it fails.

  Three passes: keep. Two: sharpen the weak one. Fewer: rewrite from the facts, or mark `[NEED: ...]`.
- **Claims must be supportable.** Check each category word against the facts inventory: "AI apps" is false if one of four products uses AI; a plural is false for one product. When the user has said the copy should cover a stated future direction, a category word may describe that direction; anything said about a specific product stays true today. Never invent statistics, customers, testimonials, or results. When a requested claim is not supported, say which claim and why, offer the closest supportable wording, and name the evidence that would unlock the original.
- **Show quality, do not assert it.** Words such as tasteful, beautiful, or simple cannot be proven in a sentence. Prefer to let the captures, the lede's specifics, or the page itself carry them.
- **Ration the punch.** Most lines are plain and specific. A page gets one or two punchy moments, usually the headline.
- **Clear beats clever**, the reader's words beat the company's, and one idea per section.

Headline checks, in addition:

- No repeated words or phrases from the lede or the heading directly below.
- It still makes sense alone, in a browser tab and on a social card.
- At the container width it should break where the phrasing breaks, with no orphaned last word. Estimate from the character count here (`ch` is the width of "0", so it is approximate) and confirm in the render in step 6.
- It follows the site's casing convention and uses no em dash.
- It passes the quick AI-tell list below.

## 4. Present

Keep it short: the one-line diagnosis, then a table of three to five options with the angle and the reason each works, then one recommendation and what it implies for neighboring copy. When copy already exists, the current line is one of the options, and it is the recommendation when no other is measurably better. For a point edit, return only the changed line and a one-line reason, with one alternative if the choice is close; a request to "workshop" a single line gets the table. Mention a serious problem elsewhere in one line; do not fix it unasked.

## 5. Second opinion (when asked, or for a hero or pricing headline that is hard to call)

Follow the `panel` skill. Give the panelist the candidate, the surrounding copy, the facts inventory, the layout limit, and the user's stated direction, and ask it to attack truthfulness, repetition, wrap, and AI tells. Report where it agrees and disagrees. Its output is evidence; the user's stated direction decides.

## 6. Apply and verify

- Update every surface found in step 1 in the same change, so the headline, title, description, and social image agree.
- Change wrapping styles only as far as the new line needs (`text-wrap: balance`, container width).
- Run the project's lint, typecheck, tests, and build. Update tests that assert the old string.
- Look at the rendered page at a desktop and a narrow width (`app_inspect` / `app_test`, or the project's own browser tooling) and confirm the line breaks; regenerate and view a social image if one is generated. If nothing can render the page, report the wrap as unchecked.
- Run the [self-check](reference/ai-tells.md#the-self-check) on the final text.
- **Leave-it-alone test.** For each change, ask whether it is measurably better or only different. Revert what has no reason.

## AI tells: quick list

Never, in any copy:

- **Contrast reveals:** "It's not X, it's Y." State Y with its reason.
- **Negation lists:** "No X, no Y, no Z." Say what does happen; keep one real absence near the CTA.
- **Trailing pile-ons:** a finished claim followed by comma clauses that restate it. End the sentence at the claim.
- **Self-answered questions and colon reveals:** "The result? Faster." "The best part: it learns."
- **Stock phrases:** "In today's…", "Whether you're X or Y", "Say goodbye to", "Unlock the power of", "X, reimagined".
- **Em dashes in short copy:** headlines, subheads, CTAs, titles, social text.
- **Tidy closers and wisdom-shaped sentences:** a quotable last line that could end any page.

Keep rare: one fragment and one list of three per section; words such as seamless, robust, powerful, streamline. Replace those with the fact they stand for. Fix a tell by rewriting from the facts; a synonym swap creates a new tell.

## References

- [reference/ai-tells.md](reference/ai-tells.md): the full blacklist with examples, second-generation tells, "build a writer", and the self-check. Vendored unmodified; its closing pointer to an `seo-audit` skill refers to the upstream library and is not installed here.
- [reference/page-copy.md](reference/page-copy.md): writing a whole page (hero, sections, CTAs, page types, voice, output format).
- [reference/editing-sweeps.md](reference/editing-sweeps.md): editing existing copy in focused passes, plus word- and sentence-level checks.

Adapted from the `copywriting` and `copy-editing` skills in [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills) (MIT). Provenance and license: [third_party/marketingskills/NOTICE.md](third_party/marketingskills/NOTICE.md).
