---
name: PaperTok
description: Scientific papers in one feed, printed like an index over editorial content.
colors:
  navy-ink: "#1d2b53"
  ink-hover: "#3e4a6b"
  spot-yellow: "#ffd21e"
  spot-yellow-soft: "#fff4c9"
  link-blue: "#2463d6"
  warm-proof-paper: "#fbf8f0"
  ink-wash: "#ebeae5"
  sunken-paper: "#f3f1eb"
  ink-secondary: "#46527a"
  ink-tertiary: "#5a6488"
  rule-subtle: "#e4dccb"
  rule-default: "#d6ccb6"
  rule-strong: "#a59c88"
  accent-violet: "#6d28d9"
  accent-teal: "#0f766e"
  accent-rose: "#be123c"
  accent-sky: "#0369a1"
  accent-like: "#d92d20"
  accent-save: "#b45309"
  accent-success: "#067647"
  field-physics: "#4f46e5"
  field-cs: "#c2410c"
  field-ai: "#a21caf"
  field-math: "#7e22ce"
  field-stat: "#1d4ed8"
  field-econ: "#0f766e"
  field-qfin: "#0e7490"
  field-eess: "#a16207"
  field-mech: "#475569"
  field-civil: "#92400e"
  field-chemeng: "#4d7c0f"
  field-med: "#be123c"
  field-bio: "#15803d"
  field-chem: "#a13170"
  night-paper: "#14161d"
  night-card: "#1b1c23"
  night-ink: "#f4ecd8"
typography:
  display:
    fontFamily: "Newsreader Variable, Iowan Old Style, Georgia, serif"
    fontSize: "clamp(2.5rem, 7vw, 4.75rem)"
    fontWeight: 400
    lineHeight: 1.02
    letterSpacing: "-0.02em"
  headline:
    fontFamily: "Newsreader Variable, Iowan Old Style, Georgia, serif"
    fontSize: "clamp(1.9rem, 4.2vw, 2.6rem)"
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Newsreader Variable, Iowan Old Style, Georgia, serif"
    fontSize: "clamp(1.45rem, 2.5vw, 2.1rem)"
    fontWeight: 600
    lineHeight: 1.16
    letterSpacing: "-0.015em"
  body-prose:
    fontFamily: "Newsreader Variable, Iowan Old Style, Georgia, serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.6
  body-ui:
    fontFamily: "Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "IBM Plex Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.6875rem"
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "0.06em"
rounded:
  sm: "2px"
  md: "3px"
  lg: "4px"
  xl: "6px"
  2xl: "8px"
  full: "9999px"
spacing:
  "1": "0.25rem"
  "2": "0.5rem"
  "3": "0.75rem"
  "4": "1rem"
  "5": "1.25rem"
  "6": "1.5rem"
  "8": "2rem"
  "10": "2.5rem"
  "12": "3rem"
  "16": "4rem"
components:
  button-primary:
    backgroundColor: "{colors.navy-ink}"
    textColor: "{colors.warm-proof-paper}"
    rounded: "{rounded.md}"
    height: "40px"
    padding: "0 16px"
  button-primary-hover:
    backgroundColor: "{colors.ink-hover}"
  button-outline:
    backgroundColor: "{colors.warm-proof-paper}"
    textColor: "{colors.navy-ink}"
    rounded: "{rounded.md}"
    height: "40px"
    padding: "0 16px"
  button-outline-hover:
    backgroundColor: "{colors.ink-wash}"
  button-ghost:
    textColor: "{colors.ink-tertiary}"
    rounded: "{rounded.md}"
  button-brand:
    backgroundColor: "{colors.spot-yellow-soft}"
    textColor: "{colors.navy-ink}"
    rounded: "{rounded.md}"
  button-brand-hover:
    backgroundColor: "{colors.spot-yellow}"
  chip-field:
    textColor: "{colors.field-physics}"
    rounded: "{rounded.sm}"
    padding: "2px 8px"
  rail-tile:
    rounded: "{rounded.md}"
    size: "48px"
  menu:
    backgroundColor: "{colors.warm-proof-paper}"
    textColor: "{colors.navy-ink}"
    rounded: "{rounded.lg}"
    padding: "6px"
  menu-item-highlighted:
    backgroundColor: "{colors.sunken-paper}"
    rounded: "{rounded.md}"
    height: "34px"
  navbar:
    backgroundColor: "{colors.warm-proof-paper}"
    height: "64px"
---

# Design System: PaperTok

The interface language every screen is built in. Read this before adding a
feature; copy these conventions rather than inventing new ones. The tokens in
the frontmatter above are normative and mirror `src/styles/variables.css`; the
prose says where and why to use them. The language already ships in four
reference files — look at them when a rule is unclear:

| File | What it shows |
| --- | --- |
| `src/components/feed/paper-card.css` | the card, the field colour, the voices |
| `src/components/reader/paper-reader.css` | long-form reading, floating controls |
| `src/components/layout/navbar.css` | flat chrome, the brand thread |
| `src/components/search/search-command.css` | overlay surfaces |

The Explorer (`src/components/explorer/entity-explorer.*`) and the sign-in modal
(`src/components/public/auth-prompt.*`) are worked examples of the whole system.

The seven numbered rules below are cited from code comments as
"design.md, rule N"; they keep their numbers wherever they sit.

## Overview

**Creative North Star: "The PaperTok Index"**

A document-first product printed like a single-ink page — one navy ink on warm paper,
a spot yellow and, on the welcome page, a faint paper grain — that reads like a machine-generated
index over editorial content. The tone is sober, editorial and curious: serious
with the science, with a spark of play (Petri the mascot, the engravings, the
twinkling stars) kept for first-run moments. Petri also marks empty, error and
startup states.

Structure comes from **hairline rules**, not shadows; metadata is set in
**mono**; anything you read as prose is set in a **serif**; and every splash of
colour **comes from the data**, never from decoration. Components feel printed
and quiet: flat, made of ink and rule, with pattern rationed to the few places
that earn it.

There are two themes, and the dark one is the same print at night: the paper
turns to ink (`night-paper`), the ink to paper (`night-ink`), and the spot
yellow does not flip — a mark that changes value stops being a mark.

**Key Characteristics:**
- One ink (Navy) on Warm Proof Paper; the welcome page adds a paper grain.
- Three voices: serif prose, mono machine data, Inter controls.
- Colour only from the data (the fourteen field inks) or from an action's meaning.
- Spot Yellow as a thread, never a highlight reel.
- Near-square corners, visible hairlines, no shadows anywhere.
- Patterned buttons (engraved, halftone) only on the landing and onboarding.

## Colors

One ink on warm paper, a single spot colour, and a register of flat print inks
that only the data is allowed to pick.

### Primary
- **Navy Ink** (`navy-ink`): text, solid primary buttons, the active
  state, the focus ring (`--focus-ring`) and the ink frame of an outline
  button. Holds ~17:1 on paper. **Ink Hover** (`ink-hover`) is its pressed and
  hovered step.
- **Spot Yellow** (`spot-yellow`): the brand mark. See rule 3 for the only
  places it may appear. **Spot Yellow Soft** (`spot-yellow-soft`) is its wash,
  behind the AI reading action. Anything on the yellow takes `--text-on-brand`
  (always ink), because the yellow does not flip with the theme.

### Secondary
- **Action accents** (`accent-violet`, `accent-teal`, `accent-rose`,
  `accent-sky`, `accent-success`): controls with a meaning of their own, not
  tied to a field. Each has a `-soft` surface and a `-line` border in
  `variables.css`. **Like** (`accent-like`) and **Save** (`accent-save`) colour
  the rail's own states.
  The reader may also pick `accent-teal`, `accent-sky`, `accent-violet` or
  `accent-rose` for a highlight in a paper's full text, as an alternative to
  the default yellow; their `-soft` surfaces paint the mark. A clicked
  highlight is painted with its ink mixed 35% into that wash, and the dashed
  rule of its entry in the notes sidebar turns solid. In the Mac full-text reader,
  the highlight fills the line spacing. A click opens its entry in Notes. Closing
  Notes returns the passage to its saved colour. Right-click or Control-click
  a highlight to find it in Notes, write its note, ask AI about it, copy the
  passage or its note, change the colour or delete the highlight. Its entry in
  Notes opens the matching menu with Go to passage, also available with
  Shift+F10. The trash button sits beside the quote. A highlighted link keeps
  its usual click destination and opens the highlight menu on right click. A
  double-click on the highlight opens its colours with Add note, Ask AI, Copy
  text and Delete highlight.
  On the web, selecting text opens the passage editor with Copy, highlight
  colours and a note field. A right click on ordinary text acts on the paper
  as a whole.
  In the Mac app, for a signed-in reader, a selection in the full text stays a
  selection. Letting it go opens nothing, and Shift-click, double click and
  Copy work as they do in any text. A third click takes the whole paragraph,
  cell, list item or caption. Escape lets the selection go before it closes
  the paper, for a guest too. Prose shows the engine's own selection. A
  paragraph with a formula paints it as a band of the same yellow, which
  covers the formula whole. A right click inside the selection offers Copy
  selected text, Explain selection, Ask AI about this, Highlight and Add note
  when available. Highlight marks the passage in the highlighter's colour.
  Ask AI about this takes the passage to the chat for a question of the
  reader's own.
  Enter on a focused paragraph selects it and opens the same menu as a right
  click on it; with **New highlight** or **New note** on, the tool takes the
  paragraph instead.
  Notes are written in Notes. Add note and **New note** open a card at the top
  of the panel with the passage, in the colour it will be saved in, over a
  multi-line field, and put a handle at each end of the passage. Drag either
  handle, or move it with the arrow keys, to extend or shorten the passage
  across paragraphs. Writing on a saved highlight puts the same field in its
  card, in place of its note. One field is open at a time. Math goes between
  `$` signs: typing `$` pairs it, **Math** wraps the selection, the passage's
  formulas are buttons that write their TeX, and a preview shows the note once
  it has math. A formula left broken is reported after 600ms of stillness. ⌘↩
  saves and Enter starts a new line. A field with nothing new in it closes on a
  press back in the text; one with words stays while the reader selects,
  scrolls or uses the menus. Saving returns the focus to the words or the card
  the field came from.
  What was typed stays in its card until it is saved or thrown away. Escape,
  another field, the highlighter, closing Notes and closing the paper leave it
  there as **Unsaved note**, with **Continue note**. A click on its quote goes
  to the words and marks them in the text, where a double click, or a click
  with **New note** on, opens the field. Cancel throws away what the field
  shows and nothing else: a highlight that was not saved stays as an **Unsaved
  highlight**, and a note that failed to save while other words were being
  written over it is back as an **Unsaved note**, until other words are saved
  in its place. A field left empty, or with the note it already had, changes
  nothing. The trash button throws away the whole card. A passage adjusted
  onto another card takes that card's note under the words being written. The
  card has it back if the passage moves on or the reader cancels. Unsaved work
  is kept in memory only, until the window reloads, the app quits or the
  account signs out.
  A save that fails at once, as with no connection, leaves the field open with
  the reason. One that fails later turns the card into an **Unsaved note** or
  **Unsaved highlight** with the reason and **Try again**, under any note
  being written. It does not move the focus or open a panel. Where the cards
  are out of sight, one notice says it for all of them, with its own Try
  again. A dialog closes that notice and leaves the cards. A note that another
  device changed meanwhile is kept under the one saved here. A save that timed
  out can still land, also when its words had been thrown away. The card is
  then in Notes as saved, and a notice says so ("Your note was saved after
  all.") unless the reader has written something else there. The app does not
  undo it in the account: the reader edits or deletes it there. If it was an
  edit the reader had cancelled, the note it replaced stays on the card as an
  **Unsaved note**. Deleting a highlight also throws away the note not saved
  on it, and brings it back if the account does not delete the highlight.
  **New highlight** in Notes is the highlighter, a toggle beside its five
  colours. With words selected it highlights them and stays off. Otherwise it
  turns on, and the pointer over the text is a marker with the colour at its
  tip. A selection is painted in that colour mixed 35% into its wash and is
  saved as a highlight when it is let go, with no editor and no notice. The
  mark then dries to the wash over 480ms (`--ease-out`), or at once with
  Reduce Motion. Escape puts the highlighter down before it closes Notes or
  the paper. Pressing the toggle again, closing Notes and leaving the text put
  it down too. In a window narrower than 720px Notes steps aside while it is
  on, and **Done highlighting** floats above the bottom bar. A double click
  marks the word once no third click follows, which marks the paragraph in its
  place. The colour stays chosen while the reader is open, and Highlight and a
  new note start with it.
  **New note** sits beside the highlighter. With words selected it writes on
  them at once. Otherwise the pointer over the text is a pencil until the
  reader selects words or clicks a highlight, and Escape puts it down.
  With either tool on, a notice says when the words taken cannot be marked, as
  in the title, the authors, the footnotes and the references, and the tool
  stays on.
  Every highlight in Notes is quoted in the words it was made on, also over a
  translation, with its formulas set as math, or as they read where KaTeX
  cannot set them. Under it are **Add note** or **Edit note** and **Ask AI**;
  an AI answer has only Ask AI. A note on the agent's highlight goes above the
  agent's words.
  When the reader asks their agent to highlight the paper, its highlights take
  the same colours. The view tours them down the paper. Highlights made
  together, each within 450ms of the last and for up to 1.5s, are drawn in the
  order of the text, and the agent is asked to make them in that order. They
  are drawn one at a time as the view reaches them, 240ms apart: one stroke runs
  along a highlight's lines in reading order, 420ms for one line and up to 900ms
  for more, on `--ease-out-quad`, in the clicked highlight's colour. It then
  dries to the wash over 480ms (`--ease-out`). The view stays put for a
  highlight whose first line is between 12% and 70% of the way down the view,
  and otherwise glides to bring it 30% of the way down, on a sine ease-in-out:
  600ms, plus 600ms for the square root of the screens it crosses. Every glide
  starts at the current position. Its easing clock caps at 6s; limiting each
  frame to a fifth of the viewport can extend the journey. A delayed frame
  does not jump ahead to catch up, and the final approach slows before stopping.
  Once the agent has finished and the last highlight is down, the
  view pauses for about a second (0.9 to 1.1s) and glides back to the very top
  of the paper. A highlight that arrives after the tour has passed its
  place, or while Follow is off, is placed without a stroke, fading in over
  160ms if it is in view. Scrolling, selecting or moving the view in any other
  way stops the tour where it is and turns Follow off; the highlights it had
  still to draw are placed without strokes. After this interruption, the bar
  above the text offers Follow once at least one highlight has been saved.
  It fades and moves 4px into place over 200ms and leaves over 120ms. It is hidden
  while following and after the completed return to the top. Follow resumes
  from the current view towards the latest highlight, or continues a paused
  return to the top, without waiting for another highlight. A leaving bar is
  inert; focus on its button returns to the paper without scrolling it.
  With reduced motion the highlight fades in over 160ms, the view only jumps,
  and the Follow bar appears and disappears without movement or a fade. Its entry in
  Notes says `AGENT` in mono, and the chat lists each highlight with Go to and
  Undo.
  While the paper is shown as its PDF, the original or My version, the same
  highlights are over the words on its pages, one band for each printed line, in
  the light theme's washes and inks in both themes because the page stays white.
  The tour, Follow and Go to work there as they do in the text. A highlight whose
  place on the page is not clear stays in Text and in Notes, with no mark
  anywhere on the PDF.
- **Link Blue** (`link-blue`): the secondary accent for links. In dark mode it is `#8ab8ff`.

### Tertiary
- **The fourteen field inks** (`field-physics` … `field-chem`, the
  `--gradient-*` variables): flat print inks, one per research field, each
  legible as text on paper. A paper or entity carries its field as
  `--area-accent`. `--gradient-brand` is ink, the fallback when no field
  applies. Lists have their own eight-colour palette (`--list-*`), deliberately
  not the field inks: a field colour claims a subject, a list colour claims
  nothing.

### Neutral
- **Warm Proof Paper** (`warm-proof-paper`): the page, cards and every overlay
  sheet.
- **Ink Wash** (`ink-wash`): ink at 7% on paper. The feed's ground and the
  hover fill of an outline control.
- **Sunken Paper** (`sunken-paper`): tracks, wells and a highlighted menu row.
- **Ink Secondary / Ink Tertiary** (`ink-secondary`, `ink-tertiary`):
  supporting text and mono labels. There is **no `--text-muted`**; use
  `--text-tertiary` (5.48:1 on paper).
- **Rules** (`rule-subtle`, `rule-default`, `rule-strong`, plus
  `--border-ink`): hairlines from faint to ink. `rule-subtle` is the hairline rule
  between rows.
- **Status tints** (`--tint-{blue,green,amber,red,violet,neutral}-{bg,fg,line}`):
  badges and inline messages only.

### Named Rules

**Rule 2 — The Data Colour Rule.** Colour comes from the data, not from
decoration. A paper carries its research field: use `var(--area-accent)` for
its rule, its category name and its tinted chips, and derive tints instead of
hardcoding a second value —
`background: color-mix(in srgb, var(--area-accent) 8%, var(--bg-card));`.
Set `--area-accent` from the field with the `getAreaGradient()` helper pattern
(see `entity-explorer.tsx`).

**Rule 3 — The Yellow Thread Rule.** `--brand-yellow` marks only: the
**engraved button's plate** (landing and onboarding only), the **active nav or
tab item**, the **AI reading action** and **user highlights** (their default
colour; the full-text viewer also offers four action accents). Nothing else. The
focus ring is the ink.

**The No New Hex Rule.** All tokens live in `src/styles/variables.css`. Do not
introduce a colour value at a call site; add a token there if one is genuinely
missing, then reference it. `grep` before assuming a token is already in use.

## Typography

**Prose Font:** Newsreader (`--font-serif`, with Iowan Old Style, Georgia)
**UI Font:** Inter (`--font-body` / `--font-heading`, with the system sans)
**Label/Mono Font:** IBM Plex Mono (`--font-mono`, with SFMono, Menlo)

**Character:** a scholarly serif for everything you read, a neutral grotesk for
everything you press, and a typewriter mono for everything a machine produced —
the voice of an index set by hand.

### Hierarchy
- **Display** (400, `clamp(2.5rem, 7vw, 4.75rem)`, 1.02): the landing's one
  headline, with its second line in italic.
- **Headline** (600, `clamp(1.9rem, 4.2vw, 2.6rem)`, 1.08): onboarding and page
  titles, set balanced.
- **Title** (600, `clamp(1.45rem, 2.5vw, 2.1rem)`, 1.16): a paper's title on
  its card; 1.3rem and four lines at most on a phone.
- **Body prose** (400, 1rem, 1.6): abstracts and article text, with a field-ink
  drop capital opening an abstract. Keep a reading measure (about 40rem, ~70
  characters).
- **Body UI** (400, 0.875rem, 1.5): controls, menus, form text.
- **Label** (600, 0.6875rem, tracking 0.06em, uppercase): every small mono
  label — `font: var(--mono-label); letter-spacing: var(--mono-track);`.

The scale tokens are `--fs-xs … --fs-5xl`, weights `--fw-regular … bold`, line
heights `--lh-tight / normal / relaxed`.

### Named Rules

**Rule 1 — The Three Voices Rule.** Never mixed by accident. Inter for all UI
and controls; Newsreader for anything read as prose (titles, abstracts, article
body, entity names); IBM Plex Mono for every piece of machine data (categories,
years, counts, IDs, source names, timestamps, section labels).

**The Sixteen On A Phone Rule.** Prose on a phone is set at 16px (1rem). The
abstract went from 14px to 16px when its card started giving it the room.

## Layout

The feed shows one full-height card at a time with an action rail beside it. In
the macOS app the actions are in the card's header (The Desktop Card, below).
On Mac, the card follows two fingers directly and one drag moves one paper.
On the lift it lands from the speed it was let go with: a flick goes on to the
paper it was heading for (`feed-wheel.ts`). A wheel that stops without
momentum, a mouse's included, settles on the nearest paper, so a notch short
of half a card returns to the same one. CSS scroll snap holds each card
everywhere else. ↑ and ↓ scroll smoothly to the previous or next paper. With
Reduce Motion on, the arrow keys move there immediately and a lifted card is
in place at once.

- **Breakpoints in use:** 1080px (figure clippings appear above it), 900px
  (the card becomes the whole screen and the rail overlays its right edge),
  768px (navbar height steps down), 720px (the full-text viewer's notes
  sidebar covers the text instead of pushing it), 640px (phone type and sheet
  sizes), 600px (`useIsPhone`: menus and popovers become bottom drawers), 440px
  (the viewer's bottom bar shows its toggles as icons when it holds Notes).
  The macOS app's card follows its own width and height instead.
- **The navbar** is 64px on desktop and 52px on a phone (`--nav-height`,
  `--nav-height-mobile`); `--nav-total` adds the top safe-area inset in one
  place, and everything that offsets from the bar reads it.
- **The card on a phone** is top-anchored: kicker, the conference pill when
  there is one, title and authors under the bar, the abstract filling
  the middle, the actions at the foot where
  the thumb is. Only the abstract yields height, except on a card with the
  publisher's page, whose head rows yield after the panel and scroll (Cards /
  Containers, "A card with no abstract"). On a tablet the column stops at a
  40rem reading measure.
- **The kicker**, on the web's card, reads field · reason · year · citations.
  It wraps as needed, with dots only between visible items. The reason
  (`utils/feed-reason.ts`) uses `--text-secondary`. A notable
  For You card reads "Highly cited in [field]" when its lane identifies a
  taxonomy leaf and it has at least 100 known citations. Otherwise it shows
  "You follow [name]" if a follow matches, or no reason.
  On other cards a matching follow comes first. "Because you follow [name]"
  credits only a follow that fetched the card in Following or For You.
  All other matches read "You follow [name]", including matches in custom
  feeds and follows that only boosted the card's score.
  On a scored For You card, "Similar to papers you liked" (saved, liked or
  saved, engaged with) names the examples sent with its page. It needs a
  cosine of at least 0.65 to the closest example, and similarity must outweigh
  each of the card's own signals. Area preference and affinity do not compete.
  A remaining For You card reads "In your area" when the reader picked its
  primary category or a leaf that includes its OpenAlex primary topic.
  Otherwise, "Also in [category]" names the first picked category the card
  was fetched for, then the first picked secondary category if needed. A pick
  with the same label as the displayed field reads "In your area". Only picks
  with a taxonomy label qualify.
  The Worker's `acceptedConference` supplies the conference mark: a pill on a
  line of its own under the kicker, so only an accepted paper's head grows.
  It is built like a status chip in the blue tint (wash, hairline, ink, mono,
  a seal icon) with fully rounded ends, and a long name wraps inside it. It
  reads "Accepted at NeurIPS 2026", or "Accepted at NeurIPS" when the
  conference year is unknown. About this paper repeats the same pill with
  the status chips. A preprint keeps its preprint status.
- **Spacing** runs on `--space-1 … --space-24` (4px steps up to 2rem, then
  wider). Tight inside a group, generous between groups.

### Named Rules

**Rule 6 — The Intent Grouping Rule.** Primary actions cluster left. Utility
icons cluster right behind a `1px` rule. Push the gap from the primary group
with `margin-right: auto` so the layout holds whether or not the middle group
renders. Nothing that is not an action belongs on that row — metadata rides in
the metadata band. Let a group of actions wrap (`flex-wrap`): labels are
`whitespace-nowrap`, so a row that cannot wrap clips its last action. The
desktop card is the exception: a card with no room for its Overview box names
the paper's facts at the end of the actions' row.

**Rule 7 — The Bending Sizes Rule.** Any clamp on content height uses viewport
units, never a fixed `em`, or content gets cut while the screen sits empty
(the desktop abstract: `max-height: min(30em, 46dvh)`).

**The One Scrolling Line Rule.** A strip of chips whose length comes from the
data gets one fixed row rather than a wrap: `overflow-x: auto`, no scrollbar,
`overscroll-behavior-inline: contain`, and a `mask-image` fading the right edge.
Nothing leaves the DOM; keyboard focus scrolls a chip into view (`.pc-topics`).

## Elevation & Depth

Nothing floats. The system is flat: every elevation `--shadow-*` token
(`sm` to `xl`) resolves to `none`; `--shadow-glow-primary` is the
3px focus ring on fields, not elevation. Depth is conveyed by
hairline rules and by the step between paper and Ink Wash. The welcome page alone
prints a faint paper grain (`--grain`, two offset blue-noise tiles in the ink,
0.22 light / 0.18 dark); the app's pages are plain paper. An overlay is set
apart by its `rule-default` hairline over a flat scrim (`--scrim`, no blur): the ink
at 30% on light paper, black at 50% in dark, where the cream ink would lift the
page instead of dimming it.

### Named Rules

**The Print Does Not Float Rule.** No `box-shadow` for elevation, no
backdrop blur, no glass. If something needs to sit above the page, it gets a
hairline and, for a modal, the flat scrim.

**The Quiet Frame Rule.** Overlays — dialogs, menus, popovers, the command
palette, sheets — are framed in `--border-default`, the same as the account
menu. The ink frame (`--border-ink`) is for focus, active and pressed states,
not for a surface at rest.

## Shapes

Print has corners. Radii are near-square and always come from tokens: `sm` 2px,
`md` 3px, `lg` 4px, `xl` 6px, `2xl` 8px; only avatars and meters use `full`.
Borders are visible and come from the rule tokens.

### Named Rules

**Rule 4 — The Near-Square Rule.** Always use the radius tokens — never a
pixel radius. Structure is hairline rules, not shadows.

## Components

Printed and quiet: flat ink and rule, with pattern kept for first-run moments.
Everything below lives in `src/components/ui/` — shadcn/ui on **Base UI**
(`@base-ui/react`), each part redrawn with these tokens (near-square radii,
hairlines, mono labels, serif prose, no `dark:` — the theme is the token
re-binding on `data-theme`). Reach for these before a `div` with a click
handler or a hand-rolled overlay.

### Buttons
- **Shape:** near-square (`md`, 3px).
- **Primary (`default`):** solid ink with paper text. **`outline`:** paper in
  an ink frame, filling with Ink Wash on hover. **`ghost`:** tertiary ink,
  wash on hover. **`brand`:** the soft yellow, the AI reading action only.
  **`violet` / `teal` / `rose` / `sky` / `success`:** a tinted surface for an
  action with a meaning of its own. **`field`:** adopts the `--accent` of its
  element. **`destructive`:** solid danger.
- **Sizes:** `default` 40px, `sm` 32px, `lg` 44px (40px on a phone in the
  welcome flow), `icon`, `icon-sm`. Full width with `w-full`.
- **Press:** a 0.97 squeeze on the native `scale` property, 150ms ease-out;
  reduced motion keeps the colour change and drops the squeeze.

**Rule 5 — The Rationed Pattern Rule.** Buttons come from the component
(`import { Button } from '../ui/button.tsx'`), not from CSS; delete any bespoke
`.foo-btn` you replace. The patterned pair is rationed: `engraved` (a hatched
ink frame around a yellow plate) and `halftone` (a paper plate over a 1-bit
checker shadow) draw the eye, and a pattern on every screen stops being one.
`engraved` is the one primary action of the landing (Get started) and of the
welcome/onboarding foot; `halftone` is the landing's account button, its
theme switch and the Privacy button beside it. Never more than one engraved
button on a screen, never on icon buttons inside the app, never in dense
screens (feed, reader, explorer, settings, dialogs). The `papertok/patterned-buttons` lint rule holds the list; a new place is a
design decision, made here and there together. The label always sits on a
solid plate, never on the pattern (`.btn-engraved` / `.btn-halftone` in
`src/components/ui/button.css`).

### Chips
- **Style:** `1px` border, `sm` radius, mono or small Inter, tinted from the
  field (`color-mix` of `--area-accent`) or from a status tint. The conference
  pill is the one fully rounded chip, so it reads as a label of the paper
  rather than one more status chip.
- **State:** toggles are `aria-pressed` chips (`toggle.ts`); a toggle group's
  `value` is always an array.

### Cards / Containers
- **No card chrome on the web's feed:** the paper is set directly on the ground
  and the type does the work a container used to do.
- **Ruled rows:** a list is hairline-separated rows on paper, each with a short
  `3px` field rule down the inner edge, a mono meta line and a serif title
  (Explorer's `.explorer-grid`).
- **A row or pill that leads somewhere** is one control over its whole
  surface, with the hand, the hover and the caret; the label alone is too
  small a target. One whose destination already has a link beside it stays
  plain text, with no hand, hover or caret, because it would promise a page
  that does not exist. Published in (About this paper) is the worked example.
- **A paper shown beside another view** (a panel or a row next to a graph)
  carries what identifies it and no more: the title, the first two authors,
  the year and the citation count. The journal and the full author list stay
  on the paper's own page, one press away. Selecting the paper adds actions,
  not metadata. This does not cover the feed card or the reader.
- **Field rule:** a `34px × 3px` bar of `var(--area-accent)` above a headline
  (`.pc-body::before`, `.ehc-info::before`).
- **Stat block:** mono tabular-nums value over a mono uppercase label, in a
  ruled grid (`.ehc-stats-grid`).
- **A card with no abstract** (`feed/paper-card.tsx`): the abstract's panel
  holds the shared empty state, "No abstract to show" and one sentence, which
  scrolls inside a panel too short for it. When the paper has a DOI the
  sentence ends "Try the publisher's page." and the action row's last control
  is `Publisher's page` ("Publisher" on a phone), an `outline` link to the
  DOI in a new tab. The link is in the row and not in the sentence because
  the panel is the first row to yield, down to 0px. When the rows above the
  action row are taller than the card, the head's rows give way after the
  panel and scroll, and the action row stays whole at the sheet's foot,
  covering nothing. On a phone it is its `ArrowSquareOut` glyph alone, named
  "Publisher's page (opens in a new tab)", in a row too narrow for its word
  beside Source. It has no title: in most rows its word shows, and a title
  would only repeat the name. On a
  screen short enough for the rail to reach the
  row, the row stops short of the rail. While the feed still asks a source
  for the abstract, the link holds its place in the row unseen, so the row
  keeps its shape when the wait ends with no abstract. In the macOS app the
  notice is in the abstract's box, with the link under its sentence.
- **The Feeds window** (`settings/feeds-dialog.tsx`), opened by Edit feeds in
  Settings › Discovery: the Interests window's frame, header and footer on a
  desktop, a settings sheet as tall as its content on a phone. The reader's
  feeds in tab order as rows split by hairlines: the position in mono (`01`),
  the feed's name in the serif, then a mono line with the order in capitals
  and the ingredients cut with an ellipsis. Each row ends in four ghost icon
  buttons named for its feed: Move up, Move down, Edit in `--accent-success`
  and Delete in `--accent-danger`; on a phone they sit under the name at
  44px. The footer counts the feeds against the limit and holds `New feed`,
  disabled at the limit. These buttons do what the tab's menu does, so no
  command needs a right click or a long press. A move at an end is disabled,
  and a saved move is announced with the feed's new position. Edit and Delete
  open the feed window and the delete confirmation over it, and focus comes
  back to the button that opened them.
- **The Editor page** (`editor-projects/editor-projects-page.tsx`), the Mac app's index of
  the papers the account edited on this Mac, in the lists page's measure. Under the headline
  and the search and order row, the papers sit under the day of their last edit: a mono
  heading (`TODAY`, `YESTERDAY`, then the date) with its count in the tertiary ink over a
  `rule-default` hairline, so a day is said once. Each paper is the row My lists writes
  (`lists/list-row.tsx`): the field's name in its ink and the year, the title in the serif
  with its formulas set, and the first authors. A short 3px rule in the field's ink runs down
  the row's inner edge. The meta line ends in `Edited` and the time in mono. The row opens the
  paper on its Editor tab; a ghost folder button at its end shows the paper's source in Finder
  and is named for its paper. Oldest edited reverses the days as well as the rows.
- **Help** (`help/help-page.tsx`, its words in `help-guide.ts`) at `/help`: what
  each button and gesture does, in the Settings layout. It is a public page: a
  visitor reaches it from the Help icon in the welcome's bar, a signed-in reader
  from the last entry of the Settings menu. A signed-in reader keeps that menu,
  rail and phone switcher alike; a visitor gets the page alone, across the
  settings column. It has no list of its sections: it is read from top to
  bottom.
  It is set in sections of ruled rows. A row with a glyph puts it in a 40px
  tile beside the control's name, which is the row's
  heading, so the tile is decoration. A row with no glyph (text controls,
  gestures) takes the whole width. Under each sentence two mono stamps say what
  the control spends (amber for an AI use or a public-list change, neutral for
  nothing) and whether it needs an account. A section whose controls are all
  behind sign-in says so once under its intro instead. The page opens with a
  legend of the stamps.

### Inputs / Fields
- **Style:** a hairline frame on paper, near-square.
- **Focus:** the border turns to ink, doubled by an inset ink hairline — the
  same indicator for keyboard and mouse (WCAG 2.4.7). The command palette's
  field is the one exception: it opens focused inside a framed sheet, so it
  draws no frame of its own.

### Navigation

Onboarding keeps the question between the header and footer. Each new step
takes focus at its heading. A pointer moves the page in by 12px over 200ms,
from the right to advance and the left to go back. A keyboard opens the
step immediately. Reduce Motion keeps a 120ms fade and still illustrations.

- **Navbar:** flat paper bar, 64px, a hairline under it. Tabs are Inter with the
  active one marked by a sliding yellow rule (the brand thread): For you, Most
  recent (`ClockCounterClockwise`) and Following with their icons, then the
  reader's own feeds by name (cut with an ellipsis at 12rem) in the reader's
  order, then a "+" that opens New feed.
  The tabs are one scrolling line at every width (The One Scrolling Line
  Rule): the line gives up its width before the search field does, the mark
  and the account never shrink, an end fades only while more tabs lie past it, and the current tab is
  scrolled into view. Pressing the active feed tab reloads that feed, and on a touch
  screen a sideways swipe on the feed moves to the next or previous tab,
  through every feed in the line. The search bar
  sits on paper and takes Ink Wash on hover. On Mac, ⌘K opens quick search.
  The web also accepts Ctrl+K. Outside text fields, `/` opens the same palette.
  At the end of the search
  query, Right Arrow moves from the selected result to Follow or Remove
  when available. Left Arrow returns to the field. On `/search` the bar holds
  the page's query field and the shortcuts focus it. On the web,
  below 768px that field takes the tabs' place, and the tabs move into a
  "Search" picker beside the mark: a drawer on a phone, a menu up to 768px.
- **Account menu:** a Base UI menu framed in `rule-default`, rows that take
  Sunken Paper when highlighted.
- **A feed tab's menu** (`custom-feeds/feed-tab-menu.tsx`): Edit feed, Move
  left, Move right and Delete feed, with Delete feed in `--accent-danger`. A
  right click, the menu key or Shift+F10 opens it under the tab as a context
  menu; on a phone a half-second hold opens the same four as a drawer of 52px
  rows headed by the feed's name. Move left is disabled on the first custom
  tab and Move right on the last.

**The macOS app's window** (`layout/desktop-sidebar.tsx`): the window draws
no title bar of its own, so its buttons sit in the first row of a 14rem paper
sidebar with a hairline beside it. The sidebar holds Home (the feeds), Search,
My lists and Profile, then Settings and the account at its foot; the current
place takes the wash, a filled icon and a short yellow rule at its left edge.
The Editor's papers, My lists and Recent papers each fold under their heading; the
sidebar remembers the choice per account.
A new window starts with the sidebar collapsed unless the reader explicitly
left it open. A toggle beside the window's buttons shows or hides it (⌃⌘S on macOS, Ctrl+B on Windows and Linux); below 760px it opens over
the page. A click on the toggle slides the sidebar in over 240ms on the drawer
curve and out over 200ms, and in a wide window the page moves with it; a
second click reverses the slide midway. With reduced motion, a click fades the
sidebar where it stands and the page moves at once. The shortcut always shows
or hides it at once. The window does not rubber-band past either end, so the
toolbar and the sidebar stay put, and neither do the feed, the reader's
columns, the agent's conversation or the scrolling body of a window, sheet or
menu. A small scroller inside another one, such as a wide table or a text
field, still stretches when a gesture that began inside it runs past its end,
so that a new gesture at its end can scroll the page around it. In wide
fullscreen windows, the toggle moves toward the sidebar’s right edge and the
tabs start farther to the right. The 52px toolbar
above the page holds the feed tabs on a feed,
the search page's field on `/search`, the Settings pages as tabs on Settings,
and a page's own items at its trailing end (My lists' New list). The sidebar's
first row and the toolbar share one draggable region. Buttons, fields,
links and other interactive controls stay outside it. Zooming out preserves
room for the native window controls and the sidebar toggle. In the signed-in reader,
the same toolbar holds Close, Paper, Listen, Editor and the Text/PDF switch.
In narrow windows the version and format choices move to a second row.
Both rows can scroll when needed.
The sidebar toggle stays in place and the sidebar keeps its width or stays
collapsed as the reader follows links. On pages outside the signed-in shell, a
40px opaque band at the top (`--inset-top`) does that job and covers content
scrolling beneath the window controls. Explorer keeps sticky search, filters
and list tabs below that band for every entity type, so only the results scroll
underneath them. Full-window surfaces
keep their exits beside the window's buttons. Similar papers opens as a violet
tab after the feeds, with Return to feed at the toolbar's end; the yellow rule
leaves the feed's tab while it is open. Refresh, at a feed's trailing end, and
Return to feed are icon buttons without a frame, like the sidebar toggle, with
their names as tooltips; ⌘R refreshes the feed. Opening a publication from an author or
search result shows its card below the toolbar. The sidebar stays usable, and Back returns
to the result.

Desktop Search shares six examples and up to five recent queries with quick search.
Recents stay on this device under the signed-in account. **Recent** and **Try a search** use
the rows of the results and the columns of All, side by side where space permits; with no
history, **Try a search** takes the first column. Each example names the kind of result it finds.
Each recent query has a separate remove button.

The query and result total sit above the All, Papers, Authors, Topics, Institutions,
Journals and Projects tabs. A dash means the count is unknown. A confirmed zero disables that kind.
The URL records the selected tab so Back and Forward restore it. All puts papers on the
left and other results on the right, stacking them when the panel narrows. An exact
entity match appears once above the papers as **Best match**. A single kind uses one column.

On Mac, while a search runs, placeholders fill the panel in the results' own columns and rows, and the
shimmer goes down them. When the answer lands, each placeholder row dissolves over 160ms on a
32ms step from the top. The words under it start 40ms later, fading in over 200ms and rising
8px over 320ms. The rows' surfaces hold still, and the last delay is shared from the eighth step.
Back, and a tab already answered, show their results at once. With Reduce Motion the
placeholders are still and fade together over 120ms.


In My lists on Mac, a single click opens a folder or paper. A second click
has no separate action. Right-click a folder or paper, or press Shift+F10 on
its title, for its commands. Search and filters stay below the toolbar while
the results scroll. Select or Command-click several folders to change their
colour, delete them or drag them together. Neighbours move aside during a
drag. Escape returns them to their places. The folder menu also offers Move
earlier and Move later for the selection.

Undo restores each folder’s previous colour, reverses a reorder or returns
a paper removed from a custom list to its position. Undoing a folder deletion
restores it privately. A public link that stopped working stays inactive.

In an unfiltered list, choose List order to drag a paper or use Move up and
Move down in its menu. Reading history has no manual order. This Mac remembers
folder and paper order per account until sign-out. Reordering leaves the
public link unchanged. The list and the paper take their final reading width
when the sidebar starts to slide so the text wraps just once.

Favorites, Read later and Reading history have their own entries under Library.
Each uses the sidebar's page transition. The outgoing list stays visible
until that transition ends. Inside My lists, a folder opens from 8px to the
right and the index returns from 8px to the left, both over 140ms from
0.8 opacity. Skip this motion on page entry and with Reduce Motion.
With notes shows complete private notes. Search and tags narrow either view.
The yellow tab indicator overlaps the divider, even when the filters wrap.
The single trailing ellipsis and right-click open the same paper menu. Edit
note and tags opens the private editor. Organize paper opens the full picker. Move to another list transfers a paper between custom
lists. Undo keeps a copy that was already in the destination.

In the desktop app, a double click on a custom feed tab also opens its commands;
on macOS a Control-click does too.
Right-clicking the bookmark on a feed card, or pressing Shift+F10 with the
bookmark focused, opens the reader’s lists. Choosing a list saves the paper
there. Undo removes only the entry added by that action. In the macOS app,
Create a new list in the organizer opens My lists’ New list dialog over it.
Closing it returns focus to that button; a created list is ticked and the
paper joins it on Save.

In the macOS app, More actions on a card opens a menu under the button, not a
dialog (`feed/paper-menu.tsx`): About this paper, Cite, Copy link and, after a
rule, Mark as read and Not interested. Cite offers Copy BibTeX, Copy DOI when
available, Export BibTeX, Export RIS and, for a signed-in reader, Send to Zotero.
With the menu closed, the active card or Reader handles the DOI, file and Zotero
shortcuts. While PaperTok checks the connection, ⌥⌘Z opens Cite with focus on
the Zotero button. The check never sends a paper on its own.
Sharing copies the link. A row holds one line, so an action's hint is its tooltip.

On Mac, About this paper opens the same dialog from a card or the reader
(`feed/about-paper-dialog.tsx`). It is headed by the paper: the field's rule,
the title in the serif, and one mono line with the field in its ink, the year
and the reading time, beside the paper's links. About and Cite are `line`
tabs of one height, so a switch moves only the yellow mark and the dialog never
re-centres. Cite shows the entry as the file holds it, in mono on sunken paper,
under a BibTeX and RIS switch, with Copy, Download and Zotero. Copy confirms
the format in a notification. Opening from the keyboard and closing with Escape
skip the animation. Closing returns focus to More actions, or to Cite when that
opened it. Published in, the first row of About, names the journal with the
paper's review and access status as chips. When the journal has an Explorer page
the whole row is one button to it, with the caret and the hover of the topic rows
below. Any other venue is plain text, since the DOI has its own link above. The
menu requests
the reading time when it opens. The reader uses the published text it already
has. A reading time that arrives later fades in at the end of its line.

In the desktop window, the reader (`pdf/pdf-viewer.tsx`) shares the page
transitions in `layout/page-transition.css`. The panel starts 56px to the
right and slides into place over 220ms on `--ease-out-cubic`. It reaches full
opacity in about 79ms while the page underneath dims in place. Back slides
the opaque panel all the way off to the right over 220ms as that page
brightens. Reduce Motion uses a 120ms fade in both directions. The window
toolbar stays fixed. A standalone reader with its own toolbar moves that
toolbar by 12px over 220ms (`useReaderMotion`). The document
never scales or composites its full scroll stack. Animations start on the first
frame and an interrupted opening closes from its current position and opacity.
Base UI keeps the reader mounted through the exit. Back from a page above the
reader uncovers it in place.

On Mac, Notes and the agent enter from the right. When both fit, Notes opens
beside the chat.
A pointer opening uses the drawer curve over 240ms. Closing uses ease-out
over 200ms. A reversal starts where the panel is visible. The app sidebar
uses its own drawer motion. The text, PDF and reading controls move with
their column. Text keeps the line in view. A resized PDF keeps the point
at the centre of the page area, or the top when reading from the start.
Reduce Motion skips the travel. Wide equations in notes scroll horizontally
within the note. Only equations that overflow need a keyboard stop.

Text fetched after opening appears at full opacity. A sheet covers the text area
while the reader fetches the text. On Mac the first three author portraits
and two institution logos load alongside the paper. Once 300ms have passed
since opening, the sheet never waits for an image. A late photo or logo
replaces its icon in the same 26px square after decoding. An institution
verified later gains a link in place. Its logo can follow while the paper
stays open at the same reading position.
A fresh opening on Mac already knows the title: the sheet shows it over
skeleton lines at the measure of the first page, and keeps "Loading paper..."
for assistive technology only. A restored reader, My version and the web have
no title to show and use Petri instead.
Petri and "Loading paper..." wait 480ms and then fade in over 160ms. This
avoids flashing the loading state for papers that arrive in 350 to 450ms.
The sheet stays
over the text until a frame has painted its first part, then fades out over
120ms while Petri shrinks to 0.97. The sheet is removed after 600ms even if that
animation never finishes. Reduced motion uses a 120ms surface fade, a 90ms
sheet fade with Petri still, and a stationary toolbar.

In the Mac reader, More actions opens above the dock. A paper opened from
a card offers About this paper, Cite and Copy link. Mark as read and Not
interested stay on the card. The dialog leaves the reading position, Notes
and agent chat in place. A topic, institution or project opens in the same
window. Back returns to the paper with the dialog open where it was left.

On Mac with chat closed, Notes sits flush against the right edge. From 720 to 1023px the text wraps
once to fit beside it. From 1024px the article keeps its line breaks as it
moves over. On Mac the panel slides its full width with a short linear fade.
It follows the drawer curve for 240ms on entry and eases out over 200ms
on exit (180ms below 720px). Reduce Motion keeps the fade alone.

Where a paper has both its text and a PDF, the reader's bar ends in a Text and
PDF switch. A version with Reader text offers both choices as soon
as it opens. Its PDF is prepared the first time the reader chooses PDF. Text stays available meanwhile
and after a failure (the panel's states are described with the PDF view's motion).
Choosing a version starts in Text when available. Listen reads its native text
even when the PDF view is selected. A My version without Reader text is shown as
its PDF, like a paper without text: no Text and PDF switch, contents, notes or
the agent's Follow bar, and the Original's text never stands in for it: kept
under that PDF once read, it is neither seen, reached nor announced. Choosing Original
brings back its text, with the passage that was read where it was. Chosen from
Listen, such a version opens on Paper, so Original then opens on its text. When
the switch, the text, its contents or its notes leave with focus in them, focus
goes where a leaving Reader notice sends it.

My version's heading can show a translated title. The library keeps the paper's own title.

Versions saved by earlier releases can mark passages whose new wording is only in
their PDF. The marker uses the warning's sunken background and 3px left rule, with
small Inter text in `--text-secondary`. It reads "This passage is only in the PDF of
My version." or "These 2 passages are only in the PDF of My version." The small
`outline` **View PDF** button, named "View PDF of My version", opens that
build's PDF. It wraps below the words when space runs out. Listen and copy
skip the marker.

The agent's panel keeps the chat on screen when it is opened again beside the
same paper. Beside another paper it opens a new chat in the same project, and
the earlier one stays in the history; a paper opened again after another also
starts from a new chat. While an answer still runs in a chat the reader left,
a line above the message field names the agent and says it is answering in
another chat, Show that chat opens it, Send waits, a suggestion pressed
meanwhile waits in the field and the history marks that chat `ANSWERING`. A
chat shows `VERSION READY` in place of its date while a version awaits a
decision, is being added or can be tried again after a refusal. A chat
waiting only for the Reader to show a published version keeps its date.

In the Mac reader, **Explain selection** sends the quoted text to the reader’s
own agent with a request to explain it in the context of the paper. **Ask AI**
on a selection or a highlight opens the chat with the passage attached and
waits for the reader’s question; a passage already highlighted offers no
Highlight there. The article moves with the agent’s panel. When the paper is
scrolled, the selected line stays in place.
A completed answer offers **Keep as a note** in the same frame and type as
**Add to Reader**. It names the agent and identifies Original, My version
or the AI summary and its reading level. **Add note** saves the answer
beside that passage. With editor permission, the agent can suggest a location
in an existing source project during the explanation. PaperTok checks it
after the reader saves the note. **View note** opens the saved answer in
Notes. Long answers stay intact in the chat while the reader shortens the
note. Replacing an earlier AI note requires an explicit **Replace AI note**.

An answer's work is one line of text (`agent-work.tsx`). While it runs, the line
says what is being done, with light passing over the words. When it ends, the same
line says what was done and how long it took ("Searched papers and created a list",
"10 s") and opens into the steps; a step opens into its arguments. The line changes
words through a 2px blur. Failed steps are counted in red beside the time.

What an answer made stands under its work, once each (`agent-outcomes.tsx`): a list
or feed, the passages it highlighted in their colours, and the files it edited, with
their changed lines when the chat has them. Later calls update the count in place. **Undo** keeps the
panel and changes to the action that brings the result back: **Create again**,
**Highlight again**, or **Add to Reader** for a version. The button stays where it
was and keeps focus.

New messages and panels fade in and rise 6px over 200ms on `--ease-out`.
Incoming text is written word by word at a steady pace that quickens with what is
waiting, about 200ms for a burst (`use-smooth-text.ts`). An answer already there
when the chat opens is shown whole. Reopening a chat keeps earlier blocks still.
The log follows new text until the reader scrolls up or selects text.
With Reduce Motion, blocks only fade and text appears immediately.

Reduce Motion keeps the passing light still and shows arriving text at once.
While `transform_paper` runs, its panel shows how many parts are done above a
progress bar. The same panel then becomes the offer to add it. A polite status
outside the busy log announces the start and outcome, including how many
parts stayed unchanged. Work cut short
with its answer reads "Translation stopped" or "Rewrite stopped"; work that failed reads
"Translation failed" or "Rewrite failed". Individual polls update the
progress bar without announcing each change.

After the answer ends, the Reader card shows the title, "For My version",
a sentence about the change and a primary **Add to Reader**. **Keep in chat**
leaves the text in the answer. **Discard** appears when the answer does
not include the prepared text. The offer takes no focus. Translations and
rewrites replace the covered text. An explanation adds text credited to
the agent. Original stays as published. When the version has no Reader text, the
sentence says that My version would show it as a PDF.

The primary action keeps focus as its label becomes the current stage.
The steps are listed under the title: "Prepare the Reader text"
and "Add it to My version". A version without Reader text lists "Build the PDF"
between them. "Showing it…" follows publication. The stage is announced
politely. **Cancel** is available during conversion and compilation. While
cancellation is pending the label reads "Cancelling…". Once cancelled,
"Cancelled. Nothing changed." is announced and the offer returns.

A refusal takes the place of the sentence on what adding does: the glyph becomes a
warning, the subheading reads "Not added" ("Not shown" for a version
the Reader has not shown), and under it come what happened, in 600-weight ink,
and what that leaves, in the secondary colour. One module owns those words for
the card and the Reader's notice (`services/reader-refusals.ts`). Red
(`--tint-red-fg`, on the reason and the glyph) is kept for a refusal the reader
can still do something about; one that is the paper's own, with nothing lost, is
told in ink, and the glyph and the subheading mean the colour is never the only
sign. Taken with the pointer, the refusal rises 6px into place as it fades in
over `--motion-base`; from the keyboard, or with reduced motion, it is there at
once or fades in 120 ms. Add to Reader becomes the one
action that can still work. **Try again** follows a conversion or build that passed its
limit ("This version passed PaperTok’s time or size limit." "My version is unchanged."), a version
the Reader did not show, and an unexpected error, said in the app's own words. "Ask
Claude Code to fix it" (the agent's name) follows a change the paper did not
compile with ("The paper did not compile with this change." "My version is
unchanged."). The
same action follows a script its LaTeX setup cannot typeset. "Ask Claude Code
to prepare it again" follows a paper that changed after the version was
prepared. Each sends
that request in the chat as a typed prompt would. While the agent cannot be asked,
the button waits, still focusable, with what the message field says under it. No
action takes its place when no version can be added: the paper's source cannot be
changed safely or it does not compile on this Mac even without the change, each
ending "The text stays in this chat." when the answer shows the version ("My
version is unchanged." and "My version cannot be built from it." otherwise), or
the version is already in My version and the paper has changed since. Keep in chat or Discard stays in every case. For a version already in
My version, one the Reader did not show or one added before, Discard reads
**Dismiss**: it closes the question and leaves My version as it is. When TeX reported an error, the card shows
it under the reason, always in view: the file and line, what TeX said and the source
line it stopped at (`latex-problem.tsx`). The card announces a
refusal when it happens, not when its chat asks again. If focus was on the card
while the text was added and the refusal leaves it on nothing, it goes to Keep in
chat or Discard. The card asks only while the panel is open on that chat beside that paper; otherwise the question hangs from the Reader
as a notice (below), so closing the panel keeps it. While a Reader shows the
paper, the question also stays when the reader changes chats or projects or opens
the panel beside another paper; without one, it leaves the screen, and its chat
asks it again once that chat is on screen while the panel is beside the paper or
a Reader is open on it, including when a Reader opens on the paper later. The
reply keeps what became of its version with the chat on the Mac, so the question
also comes back after the app quits. An answer, from the card or the notice, or a
new prompt in its chat ends it. While an answer is being written,
neither the card nor the notice asks. The first time the card or the notice on
screen shows a new question, it is announced once, politely, by the panel's live
region or, with the panel closed, by the Reader's: "Claude Code finished a
translation for the Reader. Add to Reader or Discard, under its answer." ("in the
Reader" when the notice asks, and "Keep in chat" for a version the answer shows). If the app is not in front then, its Dock icon
bounces once. A question asked again from a saved chat is not announced and does not bounce the Dock. A Reader
parked under a page, covered or under the Editor shows no question, so nothing is
announced until one is in sight. When the card stops asking it folds away as
the chat's other folds do, and focus left on it goes to the message field. A
failed PDF build leaves the source unchanged. Retrying a completed publication
never inserts the text twice.

Add to Reader waits until the Reader shows the new build. With Reader text,
the card confirms the change in its place. The check and "In My version" replace
the working state. The description and steps fold away. The card keeps
warnings about PDF-only text, omitted highlights and undo limitations. Where the Reader can locate
the change, an `outline` Go to change takes focus from Add to Reader beside
a `ghost` Undo. When the
version was built on source edits the Reader did not show yet, the sentence adds
"Undo also takes back the source edits made since the previous version." Go to change
takes the Reader to the changed passage or, without one, to the marker’s
View PDF button or the changed title. A jump to a hidden abstract opens it for
that revision and preserves the reader’s device preference. Undo is offered only while PaperTok can
still restore what the Reader showed before; otherwise the card says why. While
Undo runs both buttons wait, and a refusal is said in the card. An undone change
stays as a record ("Undone"), its glyph and name in a lighter ink,
with no buttons; focus left on Undo stays on the card. When Add to Reader or Undo
was pressed with the pointer, the card folds over 200ms on
`--ease-out`. Reduce Motion allows only opacity changes. Keyboard actions
change the card immediately. If
the paper closes before the Reader shows the version, or the Reader open on the
paper has not shown it 20 seconds after it was added, **Try again** opens
the saved version. While the Reader shows that paper, the retry stays in
the Reader’s top-right notice even with the chat open. Otherwise the card
offers it. On reopening the chat, the retry appears only if the Mac confirms
the same build is still selected.
Selecting another build removes the retry. Dismiss and Keep in chat leave
the published version in place. If the Reader shows the build while
the retry is still on offer, the confirmation replaces it under the original
answer, even when another chat is open. A change made another way while the
chat is beside the paper (the agent's own edits, Show in Reader from the Editor,
notes) gets the same card, with no question before it, after the conversation.
A confirmation stays through new prompts, comes back with its chat, and goes
when the panel moves to another paper.

In the macOS reader, a paper named in the agent's chat opens its card. The
card’s Back arrow returns to the chat. Opening the article from that card
shows a single Close button in the reader, which returns to the card.
A list travels over the reader like a cited paper. The toolbar and sidebar
stay in place and the reader stays mounted beneath the list.
The arrow at the list's top left is Back to the paper in place of Back to My lists;
Back slides the list away and restores the same paper, chat and reading position.
A feed mounts its page beneath the reader in the same click, then the reader's
exit uncovers it with a Back to the paper arrow leading the toolbar, before the
feed tabs, until the
reader changes feed. Each arrow goes to the paper in one press
(`hooks/use-reader-return.ts`), as the window's Back does from the page as it
opened; after the reader has moved through a feed's cards, the window's Back
steps through them first. The paper reopens where its text was left
(`pdf/reader-place.ts`), with the panel open on the chat that was left, its
conversation scrolled as it was and focus on the link that was pressed. The
paper and the panel are there at once, with no travel. An answer still being
written goes on while the reader is away. A paper left in its PDF view reopens
at its start. After a reload there is no paper to return to: the list's arrow is Back
to My lists again and the feed has none.

In About this paper, on every platform, an institution's name opens its page,
beside its Follow control.

In the macOS reader, selecting a citation opens a tray at the foot of the window.
More info expands the abstract and author list in place. The upper-left close button
returns focus to the citation. Paper and author links open in the same window. A
reference with a title and no identifier is looked up by that title when its tray opens:
Open in PaperTok holds its place, disabled, until the paper is found, and the tray is laid
out as any other from the start, so nothing moves when the paper is found. A title that
names no paper leaves the tray without Open in PaperTok; the tray never offers a search.
While the citation count and abstract load, their places use the card’s shimmer.
The text replaces them with a short dissolve, including in the expanded view.
More info grows the tray upwards over 300ms on `--ease-out-expo`, so the button stays
under the pointer: both columns settle together and the added authors and venue fade in.
Less info first scrolls the
abstract back to its first line, then closes over the whole text and restores the
three-line ellipsis once it lands. With Reduce Motion both happen at once.
Open in PaperTok opens the cited paper’s card, and an author, a topic or another entity
named in the paper opens its Explorer page the same way, from the tray, the byline or About
this paper. The signed-in window keeps its toolbar and sidebar toggle throughout.
The Back arrow below the toolbar uses the same hover transition on cards and profiles.
Author and institution previews close as soon as a page covers the reader.
Back restores focus to the link and waits for the pointer or focus to move
before showing another preview.
A paper or Explorer page has one motion, whether it opens from the feed or
from the reader's Text or PDF view. It slides in from 56px to the right over
220ms while what is underneath dims in place. Back slides the opaque page all
the way off to the right in 220ms while what is underneath brightens. Reduce
Motion uses a 120ms fade in both directions. Meanwhile the reader waits under
the page, out of reach, with its text, place, panels and citation tray as they were: About this paper stays open, reading aloud stops and the
agent's tour lets the view go. Back to it uncovers it where it is, brightening, without
setting the paper again, and a citation tray that was open is there again, open where it was;
the reader is in reach once the page has gone. Further pages keep that same reader while its
entry remains behind them in history. Opening another paper, moving back past its entry,
losing the entry from history or leaving the app's navigation releases it. A later restoration
then opens it anew. Every Back
that restores the reader brings it back with its text before the page underneath is
painted, brightening where it is. Left
through a link in its text it keeps its scroll and focus on that link, unless its tray was
open: focus then goes into the tray, which keeps the text behind it from assistive technology.
Left from the tray, focus returns to what was pressed in it, and a reader opened anew focuses
the citation that opened the tray. An Explorer page opened from the reader keeps
the Explorer’s usual bar: Back alone at the left, and at the right Follow, Share and Make
it a feed where they apply.

In the Mac app, Connections opens the citation graph over the page. The title
bar and the sidebar stay in place and usable, and Back sits in the title bar as
it does on an author's page. The centre paper's header holds Map, List and
BibTeX. The graph, and each paper opened from it, arrives and leaves with the
Mac page motion; the graph's branches still grow from the centre paper once it
has loaded. From the keyboard both open at once. Back from an author, a topic
or another page opened from the graph or one of its papers slides that page off
them: they wait under it in the order they had and brighten as it goes, without
arriving again.
Escape closes the sidebar if it lies over the page, then the active menu or
details, then clears a search or leaves a group or the off-map results.
Otherwise it returns to the card.

**Map** plots every loaded connection with a year and a known citation count.
A hollow star marks a reference and a filled star marks a paper that cites
this one. The vertical scale is logarithmic. When the data includes a
measured zero, the scale uses `log10(1 + citations)` to give zero a position
of its own. Where 24px targets would overlap, a numbered point opens
the group in the index. A number with a plus on the centre paper counts its
neighbours. The group stays available even if a zoom separates its stars.
**Off map** lists papers missing either measurement. The index sits beside
the plot, or below it in a narrow window.

Map and **List** share the search, relationship filter and sort order.
⌘F finds a title, author, year, DOI or arXiv ID in the loaded papers. Enter
opens the first match. References and Citations show that side of the graph
alone: the papers, links and groups of the other side leave the map, the
tab order and the list. The map frames the side it shows, no closer than
400%, on the same year and citation scales. It opens on that frame when the
filter was chosen in List. Escape from a search or a group keeps the side.
The list groups the results by direction. Each section keeps its
heading in view and distinguishes loaded papers from the reported total.
Rows compare years and citation counts on one scale across both sections.
An unknown value reads as a dash. The row opens the paper. Its star shows
the paper on the map. Returning to List restores the row and its position.

A right click on a paper offers Open paper, Centre the graph here when
available, Save to list and citation commands. The map background offers
zoom, fit and navigation. Back revisits each earlier centre with its
view and filters.

A Connections row shows the title, the first two authors, the year and the
citation count. On the desktop map, selecting a star or a row expands that
row in place. The expanded row shows the whole title and its actions, and
adds no other metadata. Open paper, a second press on the row or a double
click on it opens the paper. Centre here redraws the map around that paper
when available. Press the star again or click blank plot space to collapse
the row. Escape collapses it and returns focus to the star or row that
opened it.

A pinch, ⌘ with the wheel and a double click zoom about the pointer.
Option-double-click zooms out. ⌘+ and ⌘− and the controls above the plot
zoom about its centre. ⌘0 fits the map. With focus in the map, +, − and
0 work on their own. Repeated presses count from the last requested scale.
Pointer steps use `--ease-out-quad` over `--motion-sheet`. A pinch follows
the fingers. The keyboard and Reduce Motion skip easing. Changing the
window size keeps the year and citation count in the middle of the view.
Stars keep their size. Only newly separated stars fade in during a zoom.

A filter chosen with the pointer moves the view like any other pointer step.
The side that leaves fades out over 160ms as the move begins, and new labels
and scale figures fade in as it ends. From the keyboard or with Reduce
Motion the filter lands at once and nothing fades.

Two fingers, the arrow keys on the focused map and a mouse drag move it.
Reduce Motion also stops the glide after a drag. Drag the window on the
timeline to move through time or its handles to stretch time alone. On the
focused timeline the arrows move the window, Shift with an arrow changes
its width and Home shows every year.

Opening List preloads the second page once the first succeeds. Scrolling
near the end of a section loads the next one. During a search, **Load more
connections** requests another page. If a source fails, the papers already loaded stay available
beside Retry.
Placeholder rows give way to the new papers with a short
stagger across the first few rows. With Reduce Motion the rows fade in
without rising. Reopening a loaded list shows its rows immediately.

**Load more connections** is a quiet plate, below a paper's own actions. Beside the
map it fills the foot of the index and takes the search field's surface. In List it
sits under the last match on the rows' surface. While a request runs the button
keeps its place, size and focus and reads "Loading connections" with the moving
ellipsis of work under way (`ui/working.tsx`). A page that fails beside the map
or during a search in List leaves its reason above the button and turns that button
into Retry, so neither the map nor the button moves. Without a search or the off-map
filter List loads as it scrolls, and the reason and Retry stand under the table. The labels
crossfade, 120ms out and 160ms in, and the wait starts 60ms late so a cached page
does not flash it. From the keyboard they change at once. With Reduce Motion they
crossfade without the blur and the ellipsis is still. When the button goes, the
focus it held moves to the search field. From the empty state, and from Retry under
the table, it moves to the graph's window, or to Back when the graph has its own
header.

While a paper's first connections load, the index and List show
placeholders in the layout of their own rows, with the shimmer going down them.
On entry the map shows grey stars with bars for their labels, or the stars alone
in a narrow plot. A new centre chosen on the map keeps the last map on view
instead. The counts stay out of the tabs and headings until the answer
gives them. When it lands, the placeholder rows give way as Search's do: each
dissolves over 160ms on a 32ms step from the top, and the words under it start
40ms later. The last delay is shared from the ninth row. The map's
placeholders dissolve together over 160ms while its branches grow.

This happens once per wait. Changing the filter, the view or the centre ends
it, and a graph already loaded opens on its papers. From the keyboard the
papers replace the placeholders at once. With Reduce Motion the placeholders are
still and fade together over 120ms, and the map's branches do not grow.

The Mac **View** menu zooms the whole app. ⌃⌘= zooms in, ⌃⌘− zooms out,
⌃⌘0 resets the zoom and ⌃⌘2 sets it to 200%. The PDF and citation map
keep their own shortcuts with ⌘ alone.

In the Mac app a drawn PDF zooms the way the map does: the Reader's PDF view and the Editor's built
PDF, never the Reader's text (`hooks/use-pdf-zoom.ts`). The zoom is a factor of the width that
fits the column, from 50% to 400%, kept on this Mac for the Reader and for the Editor apart. A
pinch and ⌘ or Ctrl with the wheel zoom about the pointer. ⌘+ (or ⌘=), ⌘− and the control
(`pdf/pdf-zoom-controls.tsx`) step through 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250,
300 and 400% about the middle of the view, and ⌘0 fits the width again. The keys work while the
focus is anywhere in the surface showing the drawn PDF: the Reader's bar and stage with the PDF
view on, the Editor's preview with the PDF tab drawing pages. They do nothing in a field, the
source or the agent's composer, with the text on view, or once another control has taken them,
as the citation map does. The control is Zoom out, the percentage in mono tabular figures, which
fits the width when pressed, and Zoom in; at a limit its step is disabled and keeps the focus.
When the focused zoom control disappears, focus moves to the Text / PDF switch in the
Reader or the PDF tab in the Editor. Every frame of a
gesture stretches what is already drawn, with the selectable text scaled over it. 200ms after
the last change the pages near the screen are drawn again at the new size, each drawing put in
place together with its text, and a polite status says the new size; the percentage itself moves
with the fingers. The page canvas stops growing at six million pixels
(`pdf/pdf-page-budget.ts`). In the Mac app, once the zoom settles and the
page has been still for 120ms, the Reader sharpens the visible area up to
twice the CSS resolution. The visible regions share a second budget of six
million pixels. Scrolling clears this layer and keeps the base page and its
selectable text in place. Wide pages scroll sideways from their left edge.
Narrow pages are centred. Zoom has no designed motion. A hidden PDF takes
no zoom input and picks up the current zoom when shown again.

On Mac, Back returns to the paper visited before scrolling to the current card.
Forward revisits that card. A click in an abstract only selects:
**Read full abstract** opens it (The Desktop Card, below).
Text selection uses yellow across prose and inline equations. Double-clicking
inside a selected passage opens **Copy selected text** and keeps the passage
visible while the menu has focus. A right click inside the selection offers the
same command. In the reader's text a double click takes the word instead.
Right-click, Control-click, the Menu key and Shift+F10 open the
commands for the item under the pointer or keyboard focus. A paper card offers
its reading and list actions. Results, connections, projects, files and messages
offer commands for that item. In lists, each visible author name keeps its
own commands even before the byline opens. Fields and journals open their
Explorer pages when available. Tags filter the list and private notes offer
Copy and Edit. A PDF offers zoom and fit. Its selection menu offers Copy
selected text. When the words identify one passage in the same edition,
Explain selection opens the passage in Text and asks the configured agent.
The answer offers Add note. Public links offer Open and Copy link.
Private destinations open in the app. An open menu takes priority over
the paper. With menus closed on Mac, the visible card, the open reader
or a focused result title owns the available paper shortcuts. The focused
title can open a publication and copy its link even when there is no
organizer. Fields, text selections and dialogs keep their own commands.
Text fields and images use the same PaperTok menu. Electron runs the editing and copying commands. A page
background offers Back, Forward and Reload. Dialogs omit page navigation.
Outside the reader, copying a selection inside one abstract or title gives each
formula as its TeX between dollar signs (the reader copies the bare TeX), and a
triple click in a feed card's abstract selects the whole abstract.

### Overlays
- **`dialog.tsx`:** the centred modal over the flat scrim; Base UI owns focus,
  Escape, outside press and restore. `alert-dialog.tsx` for confirmations.
- **`dropdown-menu.tsx` / Base UI Menu:** a `role="menu"` of commands, opening
  from its trigger. The share menu is the model: the link first, then each
  destination by name.
- **`context-menu.tsx`:** the same menu, opened by a right click on its
  trigger. A context menu is never the only way to an action: its commands
  also live in a visible control elsewhere.
- **The feed window** (`custom-feeds/feed-dialog.tsx`): New feed and Edit
  feed are one form, a dialog on a desktop and a bottom drawer on a phone,
  opening on the Name field. Below the name, the chosen ingredients are
  removable chips, each with its kind in mono, above one search for topics,
  authors, journals and a keyword, and suggestions from the reader's own topics. The
  order is two radio cards, Newest first and Best match for you. A limit or a
  taken name is said in a line inside the form.
- **The Follows window** (`settings/following-settings-page.tsx`): on a
  desktop, a dialog over Settings › Discovery drawn like the interests editor,
  with the follow types down a `pill` tab rail, each with its count, beside
  the list. `/settings/following` opens it, so the email updates window's link
  lands on it too. It keeps one height and only the list scrolls.
  Closing it goes back where it was opened from, and a followed page opened
  from the list waits for it to leave. Unfollow offers Undo in the shared
  notification stack. On a phone the same list opens as a page from a link
  and a sheet from Settings.
- **Delete confirmation** (`custom-feeds/delete-feed-dialog.tsx`): an alert
  dialog titled with the feed's name and one sentence saying likes and saved
  papers stay, with `outline` Cancel and `destructive` Delete feed. While it
  deletes, both buttons wait and nothing closes it; a refusal leaves it open
  and says so in an error toast. Once deleted, focus goes to the tab or the
  Settings row that takes the feed's place; a feed deleted while its page is
  open sends the reader to For you.
- **`drawer.tsx`:** the bottom sheet a thumb dismisses (swipe, snap points). On
  a phone a menu becomes a drawer of 52px rows.
- **`popover.tsx`**, **`tooltip.tsx`**, **`tabs.tsx`**
  (`line` with the yellow underline, `pill` on a sunken track), and the form
  controls (`switch`, `checkbox`, `radio-group`, `select`, `input`,
  `textarea`).
- **Notifications.** A Sonner stack (`ui/sonner.tsx`) sits at the top
  right: below the navbar on the web, and at one fixed anchor below the window
  title bar in the desktop app (`max(--title-height, --inset-top)` + `--space-2`),
  regardless of the current route, card size or open dialog. On phones it leaves an 8px margin on
  either side. A short notice fits in 36px. Longer messages and actions wrap. A
  check identifies success. Email and ORCID reminders wait while a dialog or
  another notification needs attention. On the web they share the top stack.
  In the desktop app the one "Notifications" region holds two lists: the
  notifications at the top right, and these two reminders at the bottom right
  (`--space-4` from the right and bottom edges), because at the top they
  covered controls in the toolbar and page headers. At the bottom right of
  `/feed` a reminder can still cover the last rows of a card's authors, down to
  "Show all N", whenever the content is narrower than 88rem; this is to be
  checked in Preview. A reminder grows up to the same line below the title
  bar and scrolls, collapsed too, when the window is shorter than it. Their
  icons and close buttons align with the title. A short description spans the text column and the
  link to Settings or My profile sits below it, aligned with the title.
  An expanded stack stops above the web feed's rail.
  Repeated confirmations — saves, follows and unfollows, and distinct copy
  actions — enter the stack as separate notifications, keeping up to two
  earlier confirmations for the same paper or followed entity behind the latest
  with stale actions removed. Alt+T focuses and expands the stack. In the
  desktop app it reaches the list that holds notifications: the reminder's
  when it is alone, the top one otherwise. Both hold one only while a
  reminder leaves for a new notification; then Alt+T lands on the leaving
  reminder, focus returns to the control used before once it has gone, and
  Alt+T again reaches the top list. Hover also
  expands it to reveal previous notifications. A long stack scrolls within the
  window. Tab reaches only visible actions, and leaving the stack resumes the
  timers. A persistent error has a close button. Escape
  dismisses persistent messages unless a dialog, menu or field handles it.
  Timed messages such as Undo keep their normal lifetime.
  When a dialog, alert dialog, drawer or sheet opens, it clears older errors.
  A failure from an earlier action waits for that overlay to close, even if a
  second overlay replaced the first. An action taken inside the current
  overlay can report its error immediately. Leaving the account clears
  account notices, errors and actions, and cancels pending confirmations.
  A dialog opened from a notification returns focus to the control used
  before the stack. Popovers, tooltips and menus anchored to a control keep
  their usual focus behavior.

### The Desktop Card (signature)

The macOS app draws every paper with one card (`feed/desktop-paper-card.tsx`): in
the feeds and Similar papers, from Connections and Search, and on the paper's own
page, which lists and Explorer open. It is laid out like an author's or an
institution's page: a header closed by a hairline, then flat boxes on `--row`
with no border or shadow. It fills the panel, and nothing in it scrolls at rest,
because a box that can scroll takes the wheel from the feed.

- **The header** keeps its parts in place from one paper to the next. The area's
  glyph stands in its ink on a 10% wash of it, or a page glyph when the area is
  unknown. The block beside it is at least as tall as two lines of title and the
  line under them, which holds the field chip, the conference, the first two
  authors and `+N`, which opens the list of them all. A title over 74 characters
  takes a size down.
- **The actions** are Read article (solid), Cite (`outline`) and, after a `1px`
  rule, Like, Save, Connections, Similar papers and More actions. Those are 32px
  ghost buttons with an 18px glyph, and a tooltip gives the name and the shortcut.
  A pressed one fills its glyph in the action's accent. Read article is 164px
  wide whatever its label says, so nothing beside it moves when a library
  answers. A narrow card gives it what the other actions leave of the row. A
  longer label is cut, and its tooltip shows it whole.
- **The body** is the abstract, with the figures and the Overview box beside it.
  Overview lists why the feed shows the paper, its year, citations, venue, study
  type, registered trial and audio. A fact nobody has given has no row. The venue
  is a link only when the journal has an Explorer page. In the header a long
  venue is cut, and About this paper has it whole. A long reason takes a line of
  its own there, because nothing else says it. A paper without figures lists as
  many authors as fit whole in the room under Overview, in seven rows at most.
- **The shape** follows the card's own size, because the sidebar takes part of
  the window. From 74rem wide the actions stand at the right of the title, with
  Read article at the edge. From 62rem every card has the second column, and
  below that only a paper that has figures or may still have them. Below 44rem
  the figures go under the abstract, and below 36rem Read article takes a shorter
  label and Cite only its glyph. Where Overview has no room, its facts go to the
  header. Where the figures have none, a button beside the actions opens them. A
  card under 36rem high or 44rem wide scrolls when a long title leaves the
  abstract only a few lines, and hands the wheel back to the feed at either end.

**Read full abstract** opens the abstract in the room it already has, so nothing
around it moves. The text scrolls there with two fingers from anywhere in its
box, or with the arrow keys. **Show less** or Escape closes it. Pressed below the
first line, Show less scrolls back to it over 240ms and then closes, at once
from the keyboard or with Reduce Motion. A clipped abstract ends on a whole line.

A paper on arXiv can bring up to four **figures**, on white plates in both
themes. They follow one another every 5 seconds while the card is on screen, the
feed is still and nothing covers them. Pointing at them, or focusing one from the
keyboard, holds the one shown. Choosing or enlarging one keeps it until the card
leaves. Pause, in the head of their box, stops them on every card until Play is
pressed, and this device remembers it. With Reduce Motion they stay still and
there is no such button. The next figure dissolves in over the last one: 360ms by
itself, 150ms when chosen, at once from the keyboard. The view keeps one shape
for the whole set, so the rows under it never move.

A set comes whole, once its pictures can be painted, and the paper after the one
on screen gets its own in advance. Until it is known whether a paper has figures,
its authors stand in their column, so the abstract never changes its lines while
it is read. Figures that come then take the place of the authors, as soon as the
reader is not using those: the authors fade out where they were in 120ms,
Overview slides down whole over `--unfold-open`, and the figures fade in above it
in 160ms, after the first 120. With Reduce Motion the authors go at once,
Overview changes place without the slide and the figures fade in. A card that shows no such column gets the button
beside the actions, and has the figures in their place when it comes back. A
paper that turns out to have none gives the column up once it is off screen. The
skeleton is built on the card's own boxes.

A paper on screen is never faded again. A page that opens with its copy enters
once, and the providers' answer fills in what changed where it stands: a new
abstract replaces the old one at once, and fades in only where there was none. A
paper opened from Connections is whole under its skeleton, which dissolves over
it in 180ms, or goes at once when it was opened from the keyboard.

### The Action Rail (signature)

On Mac, each Like and Unlike press gets its own Favorites notification.
The Save menu shows the current account’s loaded lists immediately, with
known matches checked. Choosing a list fills the bookmark while earlier
saves are checked. Pressing the bookmark again acts on the state shown.
Each press adds a notification. Only the latest can undo the change.
Right-click a control to see its commands and shortcuts. The heart opens
Favorites or changes the current paper’s membership. Connections opens
Map or List. The same menus work from the keyboard with Shift+F10.
Right-clicking a list heading opens its list commands. An author on a public
list has the same Open and Copy actions as an author in the feed.

The right-hand column of the web's card includes Like, Save, Connections, Similar papers
and More (⋯). Each is an icon-only ghost button, a 28px glyph in its own colour (`--rail`)
on a 52px tap area, with no tile behind it at rest; a fine pointer's hover fills
that area with its colour at 10%, and the active state is the filled glyph. Like and
Save pulse when turned on and press in when turned off, and stay still under
reduced motion. No counts until per-paper totals exist; the names stay in the
DOM for assistive tech and in a native `title`. Save puts the paper in Read
later and offers Add to list. A second press removes it from Read later and
every list and offers Undo. Each press creates its own notification immediately.
Three can appear in the stack. Only the latest action for that paper stays
available, even when two cards use different identifiers for the same work.
A failed change restores the last confirmed state and reports the error
unless a newer request is still pending. Add to list opens the picker. Changes
from the picker, the bookmark and Undo run in order for that paper and account
session. Holding Save for half a second on a touch screen also opens the
picker. A confirmation names the lists that changed and offers Undo.
Signed in, on Search, the Explorer and
a paper's page, Like and Save wait a few seconds at most while the account's
likes and saves load: they are dimmed and ignore presses, the double tap
and the hold; the lists in the bookmark's menu wait too, and the paper's
options leave out Mark as read. Then they act as described here. Connections is a toggle:
wider than a phone it swaps the abstract for the citation map until it is pressed again; on
a phone it opens the map as a sheet; in the macOS app it opens the map over
the whole window (see the macOS app's window, above). Similar papers opens a feed of
recommended papers in a full-screen layer that grows out of the button and
folds back into it (`feed/similar-feed-layer.tsx`). More opens the paper's options
(`feed/paper-menu.tsx`), a dialog on desktop and a drawer on a phone: the
actions with a one-line hint each and their glyph on a tint of the action's own
accent (About this paper, Mark as read, Not
interested, the BibTeX/RIS exports), then the share destinations. About this
paper replaces the actions in the same surface. Its header stacks the back
arrow above the title, with the reading time under the title when the paper's
text can be read and the paper's links (DOI, code, data) to its right; below
come the status chips, topics and funding that are not on the card face;
topics and funding are ruled rows, the field's rule in its ink and its topics'
in a lighter one. The institutions of the authors that carry a verified id
come as ruled rows, each name with the Follow control (the first five, then
`Show all`); a paper with none has no such section. Its heading and sections come in from the right one after
another, and the back arrow brings the actions in from the left; opening the
menu moves nothing inside it. The full-text reader's dock offers the same
options, from the card that opened it, as the card that grows out of the dock
(where Contents also opens); a topic or project opened from there opens in a
new tab. Both readers use `pdf/reading-dock.tsx` for Notes and the
original-paper link. In the Mac app, while a drawn PDF is on view, its zoom control follows the
agent's chat in the dock, a hairline between it and the paper's tools; with the text on view the
dock has no zoom. The paper viewer's top bar holds up to three tabs, Paper,
Listen and AI summary, each where it applies, with a chip that slides to the one
chosen (`pdf/reading-tabs.tsx`). In the Mac app, Listen is visible from the
first frame. While it is unavailable, hover or keyboard focus explains why.
The view left goes at once, and the one chosen
is opaque from the start, so two texts never show through each other. On the web, Paper and
AI summary stay in place under a veil of the page colour that fades out over 220ms
(120ms linear with reduced motion): a long paper holds too many nodes to move.
Listen arrives from its side of the bar, its contents sliding 16px in and fading
up over 220ms (opacity only with reduced motion). A covered article keeps its layout and scroll position.
It becomes transparent and inert so Chromium can still lay out individual
paragraphs as needed. In the Mac app, a math-heavy article can prepare
a revision behind Editor or Listen in a clipped, zero-height layout. The Reader
reserves its scroll extent until the article is uncovered. Parked under a page opened
from the Reader, the article keeps its layout unless Editor or Listen covered it, so
Back shows its text at once. If the article is still loading in parts, it
pauses while another tab or a profile covers it and resumes after the
transition. Its scroll region leaves the
keyboard tab order. The Listen animation’s direction is scoped to the podcast,
so changing it does not invalidate styles across the paper. Summary styles load
with the viewer, before a large article is laid out. With reduced motion, the
podcast visual computes each static shape directly instead of simulating its
arrival frames. Cards have no AI summary button: the
viewer’s tab is the way in. The summary module loads during browser idle time after
full text resolves; this does not mount the summary or request AI generation.
On the web, display equations with source MathML or an image retain that visual until they
enter the viewport, then receive their typeset rendering. In the Mac app they are
typeset as they mount, so nothing is swapped while the text scrolls. TeX-only equations
render eagerly so their printed form is always available. Inline formulas also
render eagerly because their text participates in saved annotation anchors. Switching
to Paper keeps the dialog and its history entry mounted; it does not reveal the feed. The Listen tab
opens the podcast (`pdf/read-aloud-listen.tsx`), with its download in the bar's corner, which reads the paper's text aloud:
the paper's title over a particle visual, the sentence being read as a caption,
and a player with speed, 15-second skips and a timeline cut into the paper's
sections; its chapters open in a panel beside it, full screen on a phone. Opening
the tab prepares three passages from the starting position (or the remaining
passages for a shorter ending). While it does, the visual fills the room the paper's title and the
tab's foot leave it, flowing from form to form every 2.5 seconds in the mesh's grey, and "Preparing
your paper" sits at the foot over a running bar; no percentage is shown. Once they are in, the
visual settles into its place from a larger size and fades into the brand's colours over 400ms, and
the player and the caption arrive. With reduced motion the visual holds one form, the bar stands
still at half opacity, and the change of size and colour is a short fade.
Play becomes available when it is ready, without starting automatically;
system playback controls respect the same initial buffer. Two
background requests keep loading the rest. A jump to uncached audio shows
“Loading this passage…” while the controls remain available. The download button's tooltip says how many parts are ready. The
AI summary has no audio; it keeps its reading level and AI highlights
alongside the shared tools. When opened from a paper card, it also receives the card's options and
Zotero action; saved-summary history has no card actions. Its
selection opens the highlight editor, and its highlights go to the same Notes
panel as the full text.
On the web, **Explain this to me** asks PaperTok for an explanation. On Mac,
**Ask AI** opens the chat with the summary passage attached and waits for the
question. A question already written with the selection is sent at once.
Retrying requires the same paper and reading level.

In the signed-in Mac app, Editor takes the place of AI summary. The reader
chooses the project under **Paper**. **Original** opens the paper's project
in Editor. For a copy made from structured text, **My version** opens
`my-version.tex` in the same LaTeX editor. Both use autosave,
Version history and Export. Only the original project offers Overleaf and
highlight placement. To update the saved text after a manual edit, choose
**Build PDF**, then **Open in Reader** once the PDF and text are ready.
Chat follows the document selected under Paper.
When a version's source lacks figure images, the Editor's foot says how many as it
opens: "2 figure images could not be downloaded. The LaTeX and PDF of this version show
a placeholder in place of each one." One image reads "1 figure image could not be
downloaded. The LaTeX and PDF of this version show a placeholder in its place." The line
is a polite status in the secondary ink, takes no focus and is said once per version
until the app reloads.
While the Reader checks for text, the composer shows **Loading paper text…**
and allows typing. Send becomes available when the request settles.

When the agent or an Overleaf collaborator updates a clean LaTeX file, changed
visible lines use AI Summary's shared `rdWriteIn` ink reveal for 240ms with
`--ease-out`, staggered 40ms apart up to 200ms. CodeMirror's inline outer marks
keep syntax highlighting and wrapping without moving text, the caret or the
selection. Text stays readable until its first frame, and without animation
support. Another update replaces the reveal; typing or changing files clears
it. Masks are removed within 600ms of starting even if animation events stall.
Reduced motion uses a 120ms fade. Empty deleted lines have no ink to animate.
The selection, folded sections
and viewport map through the changes where their text remains. Large rewrites
use a bounded diff and can move a selection whose surrounding text was replaced.
Unsaved local text stays in the existing conflict flow.

The Editor toolbar (`editor/editor-bar.tsx`) starts with two ghost icon buttons
for the agent's chat and the rail. After a hairline comes the paper's title
over a line naming the source and its save status.
On the right the toolbar shows what needs attention
(highlights to place, highlights that could not be loaded with Try again beside them, a
save to try again), the utilities behind a hairline (Overleaf, Version history, Export) and, last,
Build PDF: the one solid button, with a filled `Play` glyph,
over the preview it fills. It is the exception to rule 6, which would put it at the left: there it
would stand between the two toggles and the title.

While the account is asked for the reader's highlights the bar says so in a mono stamp ("Waiting
for your account…", then "Loading highlights…"). Once the stamp shows, its next words wait until
their step has lasted 320ms, so a step that is over sooner is not flashed. When a wait of 320ms
or more ends with nothing to say, its words go out of focus where they stand (to 0 opacity and a
2px blur over 160ms on `--ease-out-quad`, which keeps them in sight for the whole leave) and the
bar closes up only after them, so no control moves while they are read. A state that follows
such a wait (highlights in the source, to place, not loaded) resolves in their place from the
same blur over 200ms on `--ease-out-cubic`, Try again with it. Neither plays after a shorter
wait, whose words go at once, while the Editor is out of sight, nor at the end of a Try again.
With Reduce Motion the words fade over 120ms and the state is there at once.

**Review highlights** and **Open Editor** in a highlights notice both
open Editor and its placement dialog in one action,
including on the first visit to Editor. Entering Editor from the tab leaves
the dialog closed. The dialog (`editor/reader-placement-ui.tsx`) has two shapes. With no
highlight to list and no error from the Mac app about the marks in the source, it is a status
screen, centred: Petri, the title, what happened and one button. Highlights that could not be
loaded show Petri upset, why (the Mac app's reason for a read it refused, in the red ink, or why
the account gave none, in one sentence: the Mac is offline, the account did not answer after
several tries, it refused or failed, with the Firestore error code when there is one, or the
account the highlights belong to is not the one signed in; the PDF cannot be built without them)
and a solid Try again. A slow account is not a failure: while the reader still retries it, the bar says
Waiting for your account… and the dialog has no Try again. While
it runs the button says Trying… and Petri waits with the download. Once every highlight has its
place Petri holds the star and the same button, now `outline`, says Done, so focus never leaves
it; Done closes onto the source, since the bar no longer has a button to return to. With
highlights to place, or the Mac app's error about them, the title and description head the dialog
at the left, clear of the close button. Under them each band is ruled above and ends in its
`outline` button: a read that was refused with Try again, then the Mac app's words with Check
again, amber when the source needs repair or live Overleaf editing holds the highlights back,
neutral when matching ran out of time. Then the highlights as ruled rows that scroll under the
head: the highlight's colour as an 8px swatch, as the agent's rows draw it, its words in the
serif, its note, why it waits in mono, and an `outline` Choose place.

Choosing a highlight in the list the bar's highlights open closes the list onto the source, under a
banner with the highlight's words, then **Place here** and Cancel: the primary action first, as in
the column's other banners. Shift-Tab twice from the source reaches Place here; Escape in the source
cancels and returns focus to the bar.

The rail is the project (`editor/project-rail.tsx`). Its head is the project's picker, the mono
chip the agent's panel heads its chats with, and its menu changes project, opens the project's
notes or opens the Projects window. That window is the panel's: a chat picked or started in it
shows the panel, with focus in its message field. Under it Source, Documents and Chats on this paper are
sections of one scrolling index. Each folds under its mono name and count, as a folder of the
source does. Documents lists what the project's folder holds, a file with its size and a folder
with its number of files; its `+` opens the Projects window on the documents, where they are
added and removed. Chats lists the project's chats started beside this paper: one opens on the
agent's panel, which is shown if it was closed, the one on the panel reads `OPEN`, and `+` starts
a chat. While the chat on the panel is being answered the rows wait and say why. With No project
the Documents section says to choose one. The yellow thread marks only the open file. The rail's
foot does not scroll: `ON THIS MAC`, the folder that holds the source in mono with the home
folder as `~`, on two lines at most, and an `outline` Show in Finder. Without an agent session
the rail is the source's files under `FILES` and the same foot.

When the pointer opens or closes the agent's panel beside the Editor,
the toolbar's right group and the preview follow the panel's edge
(`editor/agent-push.ts`). They open together over 240ms on `--ease-drawer`
and close over 200ms on `--ease-out`. The chat and rail buttons stay on the left.
When the rail or preview needs a different width, its divider and the source
move together. A preview switching between columns and stacked rows fades into
place. The Editor fits the new width once and animates the columns with transforms and margins.
Like the panel, it keeps the look it had until the first frame after the change is drawn. A
change while it travels turns it around from where it stands. From the keyboard or the shortcut,
and with Reduce Motion, the Editor is at its new width at once.

The Editor's waits are drawn where what is waited for will be. While the source is on its way
(`editor/source-loading.tsx`) the bar is the open editor's own (`editor/editor-bar.tsx`): every
control in its place, the agent's chat working, and Project or Files, Overleaf, Version history,
Export and Build PDF named and disabled until the project is open, so nothing in the bar moves
or appears when it arrives; its mono line gives the arXiv identifier. The highlights' state and
Try saving again join the bar's right group once the project is open, as they do whenever they
have something to say. Under the bar, from the first frame and with room for all three, are the
columns the editor will have, at its default widths: placeholder rows for the files on the
rail's sunken ground, numbered placeholder lines for the source after the separator's track,
and, in the preview's place, Petri with the download and one sentence ("Looking for the source
on arXiv…", "The authors' LaTeX opens here if arXiv has it."). As in the editor, the preview
narrows first and then the files. Under 808px of editor the placeholders stack as the editor
does: the files and the source share the top three fifths, and the sentence takes the bottom
two fifths across the full width. The placeholders are still for the first 320 ms; then the
shimmer goes down the lines one after another. When the project opens with the pointer, the
placeholders stay over it and dissolve over `--motion-base` (120 ms linear with reduced motion),
so the frame is never empty between the two; they take no pointer, and the project under them
is already in use. Opened from the keyboard, the project replaces them at once. They dissolve
once, not again when the Editor's tab is shown. The source column keeps its own placeholder
lines until the first file is read, and the source then takes their place. A first file that cannot be read gives the column back to "Choose a file to edit." and
the error.

While it builds, Build PDF keeps its width and its ink: "Build PDF" gives way to "Building…" in
the same place, over 160 ms, with the moving ellipsis of work under way, the `Play` glyph steps
back and a dash runs along the button's lower edge on the timing of Listen's wait bar. A PDF on
its way (`PreviewWait` in `editor/latex-preview.tsx`) is a sheet where its first page will be,
on the pages' own ground, with a paper's title and two columns as placeholders and the words
across it: "Building the PDF…" with "TeX is running on this Mac." at once, and "Opening the
saved PDF…" at once too, still, its shimmer starting after the same 320 ms, so the preview is
not empty as the project opens. The sheet a build showed stays, without its words, until the pages
of the PDF it made are drawn, and they ease in from faint ink (`pdf-pages.css`); a build beside
a PDF already on view shows no sheet: each page on view keeps the last build's drawing until the
new one is drawn over it, without easing in, and the preview stays at the page and line it was
on. Over pages that
are only being drawn it says "Loading PDF…" once the wait passes 900 ms. With Reduce Motion the
placeholders are still, the ellipsis is a still ellipsis and the dash is a still, fainter length.

The preview's head (`editor/latex-preview.tsx`) holds the PDF, File and Errors tabs over one
rule, and at its trailing end what acts on the PDF on view: its zoom (the 32px form of the
Reader's control), then Open in Reader. Both show only on the PDF tab with a built PDF; the zoom
goes while that PDF could not be opened or drawn, and is kept across builds; a project file's PDF on the File tab fits its column. The head
compacts with the column: at 30rem and narrower Open in Reader keeps only its icon, and at 22rem
and narrower the zoom gives up its percentage, which its status still says, and the tabs close
up.

A column's edge (`editor/pane-resizer.tsx`) is dragged live, as the agent panel's is: the files,
the source and the preview follow it at every frame, and the width is kept when it is let go. A
drag the system takes away gives the columns back the widths they had.

Every dialog the Editor opens (Overleaf, Version history, the highlights to place, rebuilding
as LaTeX, discarding drafts) is opened from inside the viewer, so it sits on the viewer's dialog
layer: one rule in `latex-editor.css` lists their popups and their scrims (`.le-dialog-scrim`,
`.le-history-scrim`, `.le-placement-scrim`). On the primitive's own layer a dialog is drawn under
the viewer, open but unseen.

Version history (`editor/history-dialog.tsx`) is a dialog of two columns under its title, with
no description: the foot says what is kept ("This Mac keeps the newest 40 versions, up to 512 MB
in all.") and the sentence beside Restore says what restoring does. The left is the versions,
on the dialog's own ground, under a sticky mono heading for each day: the time in mono, then
what the version is, and `CURRENT` stamped on the source as it is now. The version on view takes
the wash and is marked as the open file is in the rail; it opens on the newest earlier version.
The right says what that version holds: when it was saved in the serif, with no label over it,
what the version is with its files and size in mono at the row's other end ("4 files, 52 KB"),
and one sentence for what a restore turns on, "2 files differ from the source now." or "The same
as the source now.". Then its files as ruled mono rows with their sizes. A file whose
content is not the source's now is stamped `DIFFERS`, one the source no longer has `NOT IN THE SOURCE
NOW`, and one added since is listed in the tertiary ink as `ADDED SINCE`, in the amber tint a
conflict uses. One solid Restore this version stands at the foot of the column,
beside a sentence that says the source as it is now stays in the list, or that restoring removes
the files added since. The current source has no Restore and no sentence in its place. Under
36rem of window the versions take the top, 11rem at most, and the chosen one's files the rest.

Overleaf (`editor/overleaf-dialog.tsx`) is a dialog of ruled blocks between a fixed head and
foot. The head carries Overleaf's leaf on a white plate beside the title. The first block is the
account: the name with the email in mono and an outline Sign out, or "Not signed in" with the
dialog's one solid Sign in. While the sign-in window is open the block says "Waiting for you to
sign in…" with Show window and Cancel, and it stops waiting when that window closes. An unlinked
paper then lists the account's projects edge to edge as radio rows, the access in mono at each
row's end, and the chosen row takes the wash and the yellow thread the rail gives the open file;
Link project stands in the foot, off until a row is chosen. Choosing the chosen row again, with
the pointer or Space, clears it, turns Link project off and says "No project chosen." in the
foot; a double-click counts as one click. A linked paper shows the project's
name, `READ ONLY` stamped in amber when it is, then Live editing with its state in the heading
row, then the comments. The foot says what the last action did and holds its error. The window
keeps the last listing, so the list opens with the dialog while Overleaf is asked again behind
it, unless it was listed in the last five seconds. A listing read again keeps each row where it
was and puts new projects last, so no row moves from under the pointer; a chosen project that
is gone is said in the foot. The first listing starts as the pointer or the keyboard reaches
the editor's Overleaf or Link Overleaf button, once, never on its own; if the dialog opens
before it answers, the pulsing rows stand in after 320ms and the list fades in over 200ms where
they stood. A list that did not load, or could not be read again, says why inside its block,
with Try again, and is not kept. Signing out of Overleaf forgets the list, and takes it off the
dialog while it signs out.
Settings in the Mac app shows the same account in an Overleaf section under Zotero
(`settings/overleaf-section.tsx`), drawn like Zotero's row; both read
`hooks/use-overleaf-account.ts`.

The source's Find (⌘F, `editor/latex-find-bar.tsx`) is a ruled strip above the
text, never over it, and it runs CodeMirror's own search commands. One line holds the query in
mono, then a group of its count in mono ("2 of 5", "Invalid pattern"), previous, next and select
all, and the Match case, Regular expression and Whole word toggles (`Aa`, `.*`, `ab`), then
Close. A selection opens as the query, already counted. The count stops at "1000+", and Select
all is off past 1000 matches, where CodeMirror refuses it; a file over 200,000 characters is
searched and replaced without a count, so no key scans the whole file. Replace waits behind the
caret toggle at the line's start (⌥⌘F opens it with the caret in it), its field under the
query's; a locked file has no replace row, and its text stays in the tab order so ⌘F reaches it.
Escape closes Find and returns the caret to the text without closing the reader; the next
Escape is the reader's. Sizes are in rem: the group wraps in its own track before it reaches
the query, and in a source column under 32rem it takes the lines under the query. The fields
and the toggles are framed in `--text-tertiary` (5.5:1 on paper, 6.2:1 at night), since no
rule token reaches the 3:1 a control boundary needs; hover steps up to `--text-secondary`,
and focus and a pressed toggle take the ink.

An edited version uses the same native article layout as the original. While
its next build is prepared, the current text stays readable. The first ready
version adds Original / My version to the Reader bar with a 200ms fade
(`pdf/version-switch.tsx`). Its chip marks the version whose text is on screen,
not one still being read, so a version that fails to read leaves it on Original.
When the first version arrives while Original is read, the chip appears on
Original and slides to My version on the frame the new text starts to sweep in.
Pointer switches slide the chip either way over 200ms on `--ease-out`, as the
reading tabs' chip does; a switch reversed mid-slide turns back from where the
chip is. A paper that opens on My version never slides there: the chip is placed
on it at once, with its text. Keyboard switches and versions added or opened
from the keyboard also place it at once. With Reduce Motion it never slides, and
moves on the frame the change shows.
A press on either switch of the bar is answered before any document is read: the
label gives to 0.97 under the pointer over 160ms on `--ease-out`. A version still
being read takes the ink of a chosen label and, once the read has lasted 150ms,
runs a 2px thread of ink under it where the chip will come, until its document
is on screen or could not be read. With Reduce Motion the label does not give and
the thread is a still, fainter length.
Personal notes use the same passage controls and Notes panel in both versions.
The edited text keeps the paper’s scientific footnotes except those anchored
in passages that a version saved by an earlier release replaced with PDF markers. A confirmed annotation save can update
a version compiled from an existing source project. Reader text shows saved
annotations without compiling. Saving an annotation never creates a source
project. Loading saved annotations leaves the selected version unchanged.
Entering the LaTeX editor with the pointer moves its surface 12px into place over 200ms
using the drawer curve, starting fully readable. Returning to Paper from Editor
or Listen uncovers its retained layout without moving or fading the article.
Keyboard switches are instant. Reduced motion gives the Editor a 120ms fade.
Both surfaces stay mounted while the same project is selected. A new switch
cancels the previous motion.
Cleanup runs 600ms after animation starts.
A cold Editor mount is observed for at most 600ms. No opaque veil covers either
surface.
Text and PDF share the sliding chip used by Paper, Listen and Editor. A pointer
press moves it for 200ms with `--ease-out`. A second press redirects it from
its current position. Keyboard input and Reduce Motion place it immediately.
In the Mac app the PDF lies over the text (`.pdf-view-layer`). The text keeps its
layout and its scroll under it, out of sight and out of reach, so Text comes back
at the line that was read with nothing laid out again. Brought over the text with the pointer, the
PDF arrives as the Editor's surface does, 12px over 200ms on the drawer curve,
readable from its first frame, and its first pages ease in from 0.2 opacity once
drawn; the text is never moved or faded, and going back to it uncovers it at
once. From the keyboard both ways are instant, as is View PDF in the text;
Reduce Motion gives the PDF a 120ms fade. The Original's PDF, once opened, stays loaded under the text and
under My version, so choosing PDF again shows its pages without another
download or "Loading PDF…", at the page and line where it was left. Reader pauses
drawing either version's PDF while it is hidden. The Original's text, once read, stays laid out the
same way under a My version shown as its PDF, so Original comes back without
being mounted again; it is never mounted behind a reader who opened on that PDF.
Whatever the PDF shows meanwhile (its loading, its pages, its hand-off) is
centred in the PDF's own column, clear of the agent's panel. In the Reader and the Editor's
preview a page not drawn yet is the theme's paper (`--bg-card`), so a fast scroll in the dark
theme passes dark sheets rather than white ones; a drawn page is white.

While My version's PDF is prepared, its panel shows Petri, "Preparing your version’s PDF…" and a small
`outline` **Cancel** (`pdf/edited-pdf-build.tsx`). A polite status holds the sentence alone. Cancel
returns to Text and moves focus to My version in the bar. Choosing Text leaves the
preparation running. A failure shows an `EmptyState` with `role="alert"`, "Your version’s
PDF could not be prepared", the reason, "You can still read its text." and an `outline`
**Try again**. It waits for that button however often PDF is chosen again. Figures that
cannot be downloaded to prepare the version's LaTeX fail this way too. The panel is
a focusable `group` named "PDF of My version". When Cancel or Try again leaves with
focus on it, focus goes to the panel, whose 2px `--focus-ring` is drawn inside its edge
over the content. Otherwise the change of state takes no focus.

Comparing Original and My version keeps the current document visible until the
other is ready. If the Reader cannot match the passage or its neighbours,
matching heading levels let it estimate the same relative place in the
corresponding section. A previously read version appears as soon as its build is
confirmed, without waiting to persist the choice. Only changed visible passages
fade from readable ink to full opacity over 120ms, in either direction; a repeated
switch continues from their visible opacity. The article itself does not move or
become a composited layer. Keyboard comparisons are instant.
A new edit preserves the reading anchor before revealing only the changed visible
prose with AI Summary's shared `rdWriteIn` sweep, written here so that it is seen
to travel: 420ms on `--ease-out-cubic`, 40ms stagger capped at 200ms. Changed
headings use its 200ms title rise; equations and tables fade in over 200ms on
`--ease-out`. Line widths settle once before the ink appears. The first frame
shows the new words in their place in faint ink, at the 0.2 opacity an arriving
line of the chat starts from, and from the next frame the sweep writes them to
full ink, left to right. Reduced motion uses a 120ms fade from readable ink. A cleanup
timer removes any remaining masks 800ms after motion starts. Open in Reader
keeps Editor visible until the parsed text is ready, then reveals the revision
in one commit. A normal return from Listen or Editor restores the last reading
anchor without replaying background edits or measuring hidden text. Listen remains available
for either version that has text; changing versions stops the previous document's audio.
For a My version without Reader text, Listen explains "This version has no Reader
text to read aloud."
My version uses installed local voices for the passages' recognized languages.
From Original, Go to change keeps the published text visible while My version loads.
Its first painted frame starts the version chip’s slide and a 120ms fade on changed
text in view. The Reader starts scrolling on that frame. Within My version,
Go to change scrolls directly to the passage. Both paths apply the same
landing wash as a figure reference once it arrives. Scrolling, pressing another
control or changing views interrupts the trip without taking focus back. Keyboard
activation moves and focuses the passage immediately; reduced motion skips the
smooth scroll. Undo keeps the current text until the restored document is ready
and preserves its reading anchor; it never scrolls to the restored passage. Each
restored passage in view settles from readable ink over 120ms and wears the Ink
Wash over its words: still on its first painted frame, then held 200ms and faded
out over 700ms. Where Undo only took text out, such as an added explanation, and
it was in view, a 2px rule in `--border-strong` sits halfway between the boxes
that now meet. A figure includes its image and caption. The rule appears only
where there is enough free space and closes to its centre as it fades. Neither mark covers unchanged words or moves the text,
passages out of view get neither, and the forward ink sweep is not replayed. A
newer document or another tab clears them at once. The motion belongs to the
version Undo restores, in that paper; another document shown afterwards never
takes it. Keyboard Undo is instant, with neither mark; Reduce Motion keeps both,
the rule fading without closing.

Reader notices sit at the top right (`editor/edited-reader.tsx`). They share
the Mac notification stack's hairline, icon tile and compact buttons
(`ui/sonner.css`). The scrollable stack clips a floating shadow, so the
hairline alone defines the edge. Short notices fit on one line. In a narrow
column the actions wrap under the sentence and the text wraps beside its icon.

When Editor cannot load highlights, the notice uses a red highlighter and
explains the failure below the title. **Try again** keeps focus and reads
“Trying again…” until the request finishes. A second failure is announced.
**Open Editor** shows the reason in the placement dialog. Highlights that
need placement or repair use a blue highlighter and **Review highlights**.
When the notice includes a detail, it is at most 21rem wide and the title,
detail and actions share a left edge beside the icon.

A version the agent
offered for the paper comes first while the chat does not show its card, on
Original too and before the paper has a My version: the card's book glyph, "Claude Code’s
translation is ready." (the agent's name, then translation, explanation or
rewrite), **Add to Reader** and a `ghost` **Keep in chat**, or **Discard** for a
version its answer does not show, as on the card. While it is added
the first names the stage ("Preparing Reader text…", "Building the PDF…" for a version
without Reader text, "Adding to My version…", "Showing it…") with the moving ellipsis of work under
way (`ui/working.tsx`), as "Updating Reader…" and "Showing the newest…" have,
and Keep in chat or Discard becomes **Cancel** on the same terms. If it could not be added
the sentence says so and why, in the words its card uses ("Claude Code’s
translation could not be added. The paper did not compile with this change."),
and **Show in chat** opens the panel on that chat, where the card says what that
leaves and what can still be done; Keep in chat or Discard stays. A version added that the Reader has not shown, or
one already in My version, reads "Claude Code’s translation is in My version, but
the Reader has not shown it.", with **Try again** in the same place for the
first and Show in chat for the second. The first always has **Dismiss**, even
when the chat contains the text. A failure to load My version without an
offer notice uses the same corner, with **Try again** and **Dismiss**.
The focused button reads “Showing it…” for a saved offer or “Trying again…”
for a standalone error while the Reader retries. A failure is announced when it happens,
not when its chat asks again. Source edits
the Reader does not show yet read "New source edits." with **Update Reader**; a
newer build already made reads "A newer version is ready." with **Show the
newest**. A version the app built before a highlight had its place says
"Built before 1 highlight was placed." while it is on screen and nothing waits
for a place any more; while something does, the highlights notice carries the
count and the way to place them. When My version opens as a PDF, Sonner shows "My version is shown as a PDF." with a
`FilePdf` glyph and "Reader text is unavailable." below. The notice has no
button. It stays for 6s, pausing while the pointer is over the stack or the
window is out of sight. Parking the Reader withdraws an unfinished notice.
Once it has left on its own or the reader has dismissed it, that build stays
quiet for the rest of the visit, including a switch to Original and back.
The Reader keeps the format available to assistive technology. That PDF
takes the place of the text at once; reached with the pointer (Add to Reader, or
the switch to My version), it arrives as any PDF brought over the text does and
its first pages, once drawn, ease in from 0.2
opacity over `--motion-base` on `--ease-out`, the faint ink a revision's words
start from (120ms linear with Reduce Motion; nothing from the keyboard). It is
decided once, as the first page is drawn: coming back to the Reader from another
page never plays it again. Nothing is offered while a document loads, a build runs or the agent
is editing the paper's source, nor after a build the app started itself has
failed. The pressed button keeps its place and focus: it reads "Updating
Reader…" or "Showing the newest…" while the update runs, and after a refusal the reason replaces the
sentence, the button reads **Try again** and a close button dismisses the
refusal. The close button is described by its notice's sentence. The Reader's
controls stay until answered or until they no longer apply. When a focused
control leaves, focus goes to the selected version in Original / My version.
With no My version it goes to the paper's text while the text is shown. With
the PDF in its place it goes to the selected tab in the reader's bar, or to the
bar's first control. Reader controls stay 16px inside the text's column, clear
of the notes and the agent. They sit below the agent's
Follow bar and any Sonner notifications that cross their column, including
an expanded stack. As a notification leaves, controls under the pointer or
with keyboard focus keep their place.
Where the notes or the agent fill a narrow window, or Listen's
chapters cover the corner, the notices are hidden and out of the tab order until
the text or the corner is uncovered. A load failure and its retry keep a row
above a full-width chat so both actions stay in reach. An update under way
continues. Long stacks
scroll within the upper half of the stage. In short windows they can extend lower
to fit a wrapped button and its focus ring. Tabbing to a button brings it into view. At the top
of the paper no line lies under a notice (`editor/reader-notice-room.ts`): while
one would, the text gets only the room above its first line that it needs to
begin 8px below the notices, and below the Follow bar when it heads them. Once
the reader has scrolled into the text, the room comes and goes out of sight
above it and nothing on screen moves; at the very top the text moves down by it
at once. Text under the PDF or covered by Editor or Listen is not measured,
and the PDF shown over it does not move. A notice drops 6px into place over
220ms on `--ease-out-expo`; with Reduce Motion it fades in over 120ms. The one
that leaves on its own goes the way it came: it rises those 6px over 220ms on
the same curve while it fades over 160ms, linear, and with Reduce Motion it
only fades, over 120ms.

Follow (`ui/follow-toggle.tsx`) speaks the rail's language wherever an author,
institution, project or topic can be followed: a row of About this paper, the Explorer header, beside a
Share glyph drawn the same way in the neutral rail, and search results. It is
an icon alone at every width, a 24px `UserCirclePlus` in `--accent-sky` on a
40px tap area, a `UserCircleMinus` filled once followed, pulsing on the press
like Like and Save; "Follow" is its name and its `title` says Following once on.
On pages a feed can be made from (an area, a topic, a keyword search, an author
with an OpenAlex id, a journal other than a working-paper series), the Explorer header also carries a text button after
Share, `Make it a feed`: an `outline` `sm` button with a `Plus` glyph.

An author identified by OpenAlex id or the source paper's authorship shows
their available institution, metrics, ORCID profile and publication history.
An explicit ORCID link keeps that person's ORCID profile even when OpenAlex
has not identified their publications; the publication list retains its ambiguity notice. A name-only
search keeps its ambiguity notice and shows no biography or metrics from the
first matching profile. Its Papers count describes the loaded results; a generic
text-search result is included only when its byline matches the requested author.

In the desktop app the facts beside an Explorer list (`explorer/desktop-inspector.tsx`) replace their
skeleton once, with everything they will hold: figures, career, Wikipedia text, a journal's topics
and the logos of the rows shown. The header and the list do not wait for them. Once the profile
itself has answered, the panel waits up to 5 seconds for the rest and up to 1.5 more for logos
alone, then opens with what it has. A card, a Wikipedia text or an impact score that arrives later
opens its own room over 240ms (with Reduce Motion it only fades), and a logo fades in. Back to a
profile whose facts were shown paints them at once.

On Mac an Explorer page takes its skeleton's place the way Search's results do. Each placeholder
dissolves over 160ms on a 32ms step from the top, and the words under it start 40ms later, fading in
over 200ms and rising 8px over 320ms. The header and the toolbar are one cascade: the tile's
contents, the name, the line under it, the actions, the tabs, the search field, the filters. The
facts are another: the first card row by row, then the one under it, then, whole, any card the
skeleton had not drawn. Each cascade starts when its own wait ends, so neither holds back the other
or the list. The tile, the tabs' track, the search field and the two cards hold still, and what is
inside the first three only fades in. A name the link already gave holds still too, unless the
entity goes by another. In "Papers per year" the axis and the years fade in first. The bars then
grow from the baseline over 320ms on `--ease-out`, 16ms apart from the oldest year.

This happens once per wait. Back, a profile opened by its id and read in the last day, another year,
order or search, a further page and Follow do not repeat it, and choosing a tab ends the header's.
An author opened by name or ORCID iD and a project opened without its name wait, and so arrive, on
every visit. A new visit that asks for the facts again shows their skeleton, and only the facts
arrive. A page opened from the keyboard arrives as its slide and its rows do; one opened without
motion shows its content at once. With Reduce Motion the placeholders are still and fade together
over 120ms, and nothing rises or grows.

In the desktop app the list's rows take their skeleton's place in reading order. On Mac, when a
first page or a pointer-driven year, filter, sort or search fetch answers, up to five placeholder
rows (matching the landed row count) dissolve where they stand over 160ms on a 32ms step while
the first 16 paper rows underneath start 40ms later, fading in over 200ms and rising 8px over
320ms on `--ease-out-expo` (capped at the ninth step; rows under the placeholders keep their
surfaces steady, and rows below them enter whole). On other desktop platforms, for further pages,
for cached year, filter or sort reloads (which skip the skeleton), and when sorting desktop
authors with the pointer, rows rise 6px as they fade in over 200ms on `--ease-out`, 30ms apart
up to the ninth. A list opened from the keyboard, changed with the keyboard, shown again by its
tab or restored by Back stays still. With Reduce Motion, dissolving placeholders on Mac fade
together over 120ms over steady rows, while non-handover arriving rows fade over 200ms without
rising or staggering.

Active filter chips (`2023`, area, date range, peer-reviewed) scale in from 0.95 with opacity
over 160ms on `--ease-out`. When multiple chips are active, a removed chip exits over 110ms
while inert and non-interactive; clearing the last chip removes the chip row immediately so the
list does not shift mid-cascade (opacity-only with Reduce Motion, instant from the keyboard).
Removing a focused chip moves focus to the next chip or, after the last one, to the Filters
trigger (or the search field where no trigger sits). The Filters popover and sort selects open
from their trigger over 170–180ms (`--ease-out` / `--ease-out-expo`), close faster (100–120ms),
give to 0.97 on pointer press when enabled, and skip motion from the keyboard; select triggers
rotate their carets on open.

A confirmed author's header draws "Papers per year" from OpenAlex's counts
(`utils/author-activity.ts`). On the web the count is printed under each bar.
In the Mac app (`explorer/author-year-chart.tsx`) the year is under each bar,
the count is read from an axis on the left, and a year with papers is a toggle
button that holds the Papers list to that year. Resting on a bar draws a dashed
guide at its height and its exact count on the axis. The chosen year takes the
full ink while the others step back to 55%, shows as a mono chip on the list's
toolbar and as the value of "Published", and is lifted by pressing it again, by
the chip or by Escape. A pointer's choice scrolls the list into view; a key
press moves nothing.

### Status Screens (signature)
An error, a not-found or an empty result is a glyph on a `56px` tinted square
(`--tint-red-*` when a request failed, `--tint-neutral-*` when nothing did), a
serif heading, one sentence saying what to do, and the way out as labelled
`Button`s. Never an emoji, never a bare icon button as the only exit.
Build one from `EmptyState` (`src/components/ui/empty-state.tsx`) with a glyph
or one of Petri's poses (`src/components/onboarding/`). A redesigned screen
gets its character from pieces the app already has, such as a pose or a
component another screen uses, not from a visual language of its own.

Most recent (`recent/recent-feed-page.tsx`) has three states of its own. A
reader with no topics gets Petri with the flask, "No topics yet" and an `Open
Settings` button to Discovery. When nothing unseen is left, "You're all caught
up" sits under a `Checks` glyph with `Go to For you` and an `outline` `Check
again` that loads the list again. While it checks, the state stays, the button
is busy and keeps the focus, and the sentence adds "Checking for new papers…",
then "No new papers yet." if the check found none. The same heading, without
Check again, ends a list that had cards. When the list stopped asking for pages
by itself while it has more, "Nothing new so far" sits under a `Tray` glyph
with `Go to For you` and an `outline` `Show older papers` that loads the next
pages of the same list, busy in the same way, with "Loading older papers…",
then "Those were not new to you either." if they brought none.

A custom feed's refresh starts with the papers the reader has not seen
(ARCHITECTURE.md says which count as seen). When
it finds none it shows the feed from its top again and says why in a toast,
"No unseen papers in this feed" with "Showing it from the top.", shown for the
account like the notice of sources still loading.

When a custom feed (`custom-feeds/custom-feed-page.tsx`) stopped asking for
pages by itself while it has more, it shows "Nothing to show yet" under a
`Tray` glyph with `Show more papers` and an `outline` `Edit feed`. Its load runs
under the feed's wait; the focus waits there, then goes to the first card, or
back to the button while the feed still has more.

The Mac window opens in the saved theme, or the system theme if none is saved.
The title bar and sidebar fade in together over 200ms. Inside the feed, Petri
rises 8px over 320ms above “Gathering papers…”. The bubbles continue while
the feed loads. As soon as the first card is ready, it crossfades with Petri
over 300ms, even if the rise is still in progress. The figures fade in together
once their pictures are ready. Reduced motion keeps only the fades.

The startup recovery screen in `index.html` is the one status screen drawn before
the app's CSS, fonts and JavaScript load. It has to stand on its own, so it is the
one documented exception to the No New Hex Rule. It copies the token values it
uses into local custom properties with the tokens' own names, sets type in system
fonts and draws Petri inline. The screen stays quiet during normal startup.
Petri looks thoughtful for a long wait or the native fallback and upset on failure. A change to those tokens or to `petri-frame.tsx`,
`petri-thinking.tsx` or `petri-upset.tsx` needs the same change there.

## Do's and Don'ts

### Do:
- **Do** read the nearest reference file and reuse its classes and structure.
- **Do** set prose in the serif, machine data in mono and controls in Inter
  (rule 1).
- **Do** take colour from `--area-accent` for a field and from the action
  accents for meaning, deriving tints with `color-mix` (rule 2).
- **Do** use the radius and border tokens only, and build structure from rules
  (rule 4).
- **Do** take buttons and overlays from `src/components/ui/` (rule 5).
- **Do** group actions by intent, utility icons behind a `1px` rule (rule 6).
- **Do** respect `prefers-reduced-motion`, and keep hover effects behind
  `@media (hover: hover) and (pointer: fine)`.
- **Do** show the hand cursor over everything that answers a click, in the
  browser and in the Mac app alike; `global.css` gives it to buttons and the
  interactive roles. A disabled control may show `default` or `not-allowed`,
  and a handle that is dragged keeps its own cursor.
- **Do** look at the screen in a browser at `1280px` and at `375px` before
  calling it done.

### Don't:
- **Don't** introduce a hex, rgba or pixel radius at a call site.
- **Don't** use a shadow, a blur or glass for elevation.
- **Don't** put the yellow anywhere rule 3 does not list.
- **Don't** put an engraved or halftone button inside the app's dense screens,
  or more than one engraved button on any screen.
- **Don't** frame an overlay at rest in ink; ink is for focus and state.
- **Don't** use an emoji or a Unicode glyph as an icon; icons are Phosphor.
- **Don't** set `cursor: default` on an active control to make the Mac app
  feel native; it reads as if nothing could be pressed.

---

## Shared components — wiring notes

- **`button.tsx`** (+ `button-variants.ts`) — the only button. Compose with a
  non-button through `render={<a href … />}` (Base UI's render prop; there is
  no `asChild`).
- **`command.tsx`** — cmdk command palette on the Dialog (see `SearchCommand`).
- **`../../lib/utils.ts`** — `cn()` merges class names (clsx + tailwind-merge),
  letting a caller's utility win over a component default.
- Build new primitives with the installed Base UI package and the existing
  `src/components/ui` patterns, then apply the tokens in this document.

Base UI's docs travel with the package:
`node_modules/@base-ui/react/docs/react/components/<name>.md`. Its state
attributes are what component CSS styles: `[data-open]` / `[data-closed]` for
an animation, `[data-starting-style]` / `[data-ending-style]` for a
transition, `[data-pressed]`, `[data-checked]`, `[data-active]`,
`[data-highlighted]`, `[data-popup-open]`. Popups normally portal to `<body>`, outside page-scoped CSS. The passage editor
of the web and touch screens portals into the reader’s scroll container so it scrolls with the words.

Tailwind v4 is wired via `@tailwindcss/vite`; utility classes (`w-full`,
`flex`, …) work in JSX. Element resets live in `@layer base` in
`src/styles/global.css` — see the traps below.

---

## Auth pattern

`src/components/public/auth-prompt.tsx` owns Google and GitHub sign-in.
An in-context action calls `requestAuthentication` (passed to screens as
`onAuthRequired`) and opens the dialog over the current page.

A guest who opens a protected route reaches onboarding with `authRequired`
and `returnTo` in location state. `app.tsx` opens the same dialog there and
`src/utils/auth-return.ts` keeps the validated destination across the session
remount. After sign-in, the app completes onboarding when needed and returns
the reader to that destination. Legacy `/login` links use this same flow.

New entry points should use `onAuthRequired`; a navigation to a protected
route must preserve its return destination.

---

## Traps (each one cost real time)

- **Unlayered CSS beats every cascade layer.** An unlayered
  `button { background: none }` in `global.css` silently defeated every Tailwind
  background utility on shadcn buttons. Element resets live in `@layer base` —
  do not move them out, and do not add element-level rules outside a layer.
- **Animations don't run under `content-visibility`.** Inside the feed's
  `content-visibility: auto` subtree the browser skips animations, and
  `animation: … both` then pins the element at its `from` state (usually
  `opacity: 0`, so it never appears). Set the final value statically. The same
  subtree also stops `loading="lazy"` images from ever loading.
- **Tokens don't reach hardcoded values.** Changing a token fixes nothing while
  a hardcoded hex/rgba/pixel-radius bypasses it. `grep` for literals in any file
  you touch and fold them back onto tokens.
- **A utility from a plugin you didn't install generates nothing, silently.**
  Copied shadcn source fades its dialog overlay with `animate-in` / `animate-out`,
  which belong to `tailwindcss-animate`, not to Tailwind. Without that dependency
  the classes produce no rule at all — no warning, no missing-class error, just an
  overlay that appears and vanishes in one frame and reads as "the animation is
  too fast". When you paste a component from upstream, check every utility it uses
  actually exists here. The overlay fades with the `fadeIn` / `fadeOut`
  keyframes `variables.css` already defines.
- **An exit that nothing is running is no exit.** Base UI keeps a closing popup
  mounted only while `element.getAnimations()` reports something on it — a CSS
  `animation` on `[data-closed]` or a `transition` on `[data-ending-style]`.
  A closed state styled with neither is unmounted on the spot, and the leave is
  cut off at its first frame, which reads as "too fast" rather than as a bug.
  Animations take `both` so the last frame holds. And a component whose parent
  unmounts it on close (`{open && <X/>}`) must flip its own `open` first and
  call the parent from `onOpenChangeComplete(false)`, or the parent wins.
- **A scale entrance moves small glyphs.** A popup growing from 97% carries
  its icons a pixel and re-rasterises them as the scale lets go; a row of small
  icons reads as settling into place. Where that shows (the share surfaces),
  arrive on opacity alone.
- **Don't cache a failure.** Cache successes long, unknowns briefly, failures
  never — and share in-flight promises so a double mount cannot race itself.
- **`createContext` must not share a module with a component.** A module that
  defines a component is a Fast Refresh boundary; re-evaluating it mints a new
  context that mounted consumers aren't holding. Put `createContext` in its own
  component-free module (see `toggle-group-context.ts`,
  `button-variants.ts`). The lint rejects `createContext` in a `.tsx` file.

---

## Deliberately unfinished

- On the web, figure clippings only appear above `1080px`; below that the text column can't
  spare the margin.
- On a tablet, a short abstract leaves room between its last line and the
  actions at the foot (the price of keeping the actions where the thumb is; on
  a desktop the sheet centres instead).
- Figures are not licence-checked; arXiv licences vary.
- The rail shows no like or save counts: likes and saves are stored per user,
  and no per-paper totals exist yet.

---

## Adding a feature — checklist

1. Read the nearest reference file; reuse its classes and structure.
2. Voices: serif for prose, mono for machine data, Inter for controls.
3. Colour: `--area-accent` for field, action accents for meaning, tints via
   `color-mix`. No new hex.
4. Radii and borders from tokens only. Structure from rules, not shadows.
5. Buttons and overlays from `src/components/ui/`. No bespoke `.foo-btn`.
6. Group actions by intent; utility icons behind a `1px` rule.
7. Respect `prefers-reduced-motion`; keep hover effects behind
   `@media (hover: hover) and (pointer: fine)`.

**Done means:** `npm run lint && npm test && npm run build` all pass; no
hardcoded hex or pixel radius remains in the files you touched; and the screen
has been looked at in a browser at `1280px` and at `375px`.
