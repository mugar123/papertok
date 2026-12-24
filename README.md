<div align="center">

<img src="public/icons/icon-192.png" width="80" height="80" alt="PaperTok logo">

# PaperTok

**Discover scientific papers. Read at your level. Keep what matters.**

[Open PaperTok](https://papertok.app/feed) · [Release notes](https://github.com/mugar123/papertok/releases/latest) · [Report a bug](https://github.com/mugar123/papertok/issues) · [Donate](https://github.com/sponsors/mugar123)

[![Latest release](https://img.shields.io/github/v/release/mugar123/papertok?label=release&color=ffd21e&labelColor=111318)](https://github.com/mugar123/papertok/releases/latest)
[![MIT license](https://img.shields.io/github/license/mugar123/papertok?color=ffd21e&labelColor=111318)](LICENSE)

<a href="docs/assets/release-0.3/feed.jpg"><img src="docs/assets/release-0.3/feed.jpg" width="300" alt="Mobile feed with a paper abstract and controls to read, like, save and explore connections"></a>&nbsp;&nbsp;<a href="docs/assets/release-0.3/search.jpg"><img src="docs/assets/release-0.3/search.jpg" width="300" alt="Mobile search with separate tabs for papers, authors, topics, institutions and projects"></a>

<sub>The feed and search in PaperTok 0.3. Select any screenshot to view it at full size.</sub>

</div>

PaperTok is a scrollable, personalized feed of scientific papers. Start with a field you
care about, find work you would not have known to search for, and follow the authors and
topics you want to keep up with. Open the original paper, ask for a plain-words explanation
when supported full text is available, and collect useful papers in reading lists.

[Getting started](#getting-started) · [Product tour](#product-tour) · [Sources and access](#sources-and-access) · [Run locally](#run-locally) · [Donators](#donators)

> PaperTok is under active development. It is not affiliated with arXiv, OpenAlex, PubMed
> or any other data provider.

## Getting started

1. **Choose your interests.** Pick broad fields, then the topics within them. You can
   change them later in Settings → Discovery.
2. **Sign in and explore.** An account keeps your preferences, follows and saved papers
   together. Use **For you** for recommendations and **Following** for papers from the
   people and research areas you follow.
3. **Build your reading list.** Like a useful paper, save it for later, or open it to read.
   Use **Not interested** when you want fewer papers like one you see.

PaperTok works on desktop and phones, supports light and dark themes, and can be installed
from your browser for access from your home screen.

## Product tour

### Discover across fields

Choose among physics, computer science, AI, mathematics, economics, medicine, biology,
chemistry and engineering. **For you** combines your interests and follows with signals
from your reading and interactions; you can revise your choices as your work changes.
Scroll or swipe through papers, or use the up and down arrow keys on desktop.

<p align="center">
  <a href="docs/assets/readme-tour/choose-fields.jpg"><img src="docs/assets/readme-tour/choose-fields.jpg" width="900" alt="Desktop interest picker with Artificial Intelligence and Biology selected among fourteen fields"></a>
</p>

*Start broad, then choose more specific topics. This example selects AI and biology.*

### Search, follow and explore connections

Press **⌘K** on Mac or **Ctrl+K** on Windows to open quick search. You can also
press **/** outside a text field. On **Search**, these shortcuts focus the search field.
Press **Enter** in quick search to see the full results.
Search for papers, authors, topics, institutions
or funded projects, then open a result to explore its publications. Follow the entities
you want to revisit in **Following**. A journal name in the plain-words reader opens the
journal's page, where **Make it a feed** turns it into a feed tab.

A paper can lead to your next one in two ways: **Similar papers** finds related work,
and the **citation map** shows references and citing papers when those records are
available. Re-center the map on another paper or download the linked papers as BibTeX.

<p align="center">
  <a href="docs/assets/readme-tour/citation-map.jpg"><img src="docs/assets/readme-tour/citation-map.jpg" width="900" alt="Citation map for Why Most Published Research Findings Are False, with linked papers plotted by publication year and citation count"></a>
</p>

*Explore references and citing papers on the map, or switch to the list for all loaded
connections. This local capture uses recorded [OpenAlex data](https://openalex.org/W2144981148).*

### Read the original or choose an explanation level

**Read** opens the paper through the available original, PDF or library route.

<p align="center">
  <a href="docs/assets/readme-tour/original-reader.jpg"><img src="docs/assets/readme-tour/original-reader.jpg" width="900" alt="Original-article reader showing Why Most Published Research Findings Are False, its author, section index, text and reading controls"></a>
</p>

*The original article with its section index open. Shown: John P. A. Ioannidis,
[Why Most Published Research Findings Are False](https://doi.org/10.1371/journal.pmed.0020124),
PLOS Medicine (2005), distributed under a Creative Commons Attribution license.*

On the web, **Read article → AI summary** opens an AI adaptation of supported full text when
the paper opens in PaperTok’s viewer. Sign in to choose one of three levels:

| Level | What to expect |
| --- | --- |
| **Beginner** | Clear language and context from first principles. |
| **University** | Academic rigor without assuming specialization. |
| **Researcher** | Methods, limitations and technical detail. |

<p align="center">
  <a href="docs/assets/readme-tour/reading-levels.jpg"><img src="docs/assets/readme-tour/reading-levels.jpg" width="900" alt="Reading and AI settings showing Beginner, University and Researcher levels, with University selected"></a>
</p>

*Set your default level in Settings → Reading & AI. Previously read AI summaries appear below it.*

In the AI summary, select a passage to highlight it, with an optional note, or
choose **Explain this to me**. **Annotations** in the bottom bar opens your notes beside
the text; its **AI** tab shows only the explanations. On a touch screen, select with the
handles, then tap **Highlight**. AI adaptations are labeled and do not replace the
original article. If the full text cannot be retrieved or a usage limit is reached, an
explanation may be unavailable; PaperTok does not present an abstract-only response as
a rewrite of the full paper.

In the paper's own text, select a passage to highlight it, with an optional note. **Notes**
in the bottom bar opens your highlights for that paper beside the text. On a touch screen,
select with the handles, then tap **Highlight**. A highlight can cover a single character,
including a symbol or a table value. Highlights need an account.

In the Mac viewer, right-click a selection to copy it, highlight it, add a note or ask your
agent about it. Press **Enter** on a paragraph for the same actions. In **Notes**,
**New highlight** and **New note** take the words you have selected. With none selected, the
pointer becomes a highlighter, or a pencil for the words or the highlight you pick next. The
title, the authors, the footnotes and the references cannot be marked. **Add note** and
**Ask AI** are also on each highlight there. A note you have not saved keeps its card in Notes
until you save it, throw it away, sign out, reload the window or quit the app. While you write
a note on words that are not highlighted yet, drag either handle of the passage across
paragraphs, or focus a handle and use the arrow keys.

In a passage note or a private list note, write inline math as `$x^2$` or `\(x^2\)`.
For an equation on its own line, use `$$E=mc^2$$` or `\[E=mc^2\]`. Saved notes show
the formula. Editing or copying the note gives you the original TeX. A long equation
scrolls inside the note. In a compiled PDF, note text stays literal.

### Save, organize and share

Find **Favorites**, **Read later** and **Reading history** in the Mac sidebar or under **My lists** on the web.
Create named lists for a thesis, a course or a reading group, with an icon and colour to
help distinguish them. Lists can be private or published with a link you can share.
On Mac, drag a folder or a group of selected folders to reorder them. In an unfiltered
list, choose **List order** to drag papers. Reading history has no manual order.
PaperTok keeps this order on your Mac for your account until sign-out. Dragging a
paper leaves the shared copy unchanged.

In the Mac feed, **⌘S** saves the current paper to Read later. If the paper is
already saved, it opens the organizer. Right-click Save to choose a list directly.
**⇧⌘S** opens the organizer from the card or Reader, or from a focused title in
your lists or Search. **⌘O** opens the current card’s paper or the focused result.
Use **⌘I** for paper information, **⌘L** for Favorites, **⇧⌘M** to mark a card
read or unread, and **⌘G** for its citation map. **⇧⌘C** copies a public link
when available. **⌥⌘C** copies the DOI if the paper has one. On a card or in
Reader, **⌥⌘B** exports BibTeX and **⌥⌘R** exports RIS. When signed in, press
**⌥⌘Z** to send the paper to Zotero or connect your library. If PaperTok is
still checking the connection, it opens **Cite** and focuses the Zotero button.
Press **Return** once the button shows the action you want.
In Reader, **⇧⌘P** shows PDF and **⇧⌘T** shows Text when the paper has
both formats.

<p align="center">
  <a href="docs/assets/readme-tour/create-list.jpg"><img src="docs/assets/readme-tour/create-list.jpg" width="900" alt="New list dialog with a name field, icons, eight colours and Private or Public visibility; Private is selected"></a>
</p>

*Create a private collection for your own reading, or a public list to share.*

Export paper or list references as **BibTeX** or **RIS** for reference managers such as
Zotero, EndNote and Mendeley. To keep up between visits, opt in to the **weekly email
update** in Settings → Notifications. It is prepared on Mondays from the authors, topics,
institutions and projects you follow, or the subjects you chose. If you connect ORCID,
the email can also show new papers that cite your work. Sending limits can delay
delivery. [Weekly email setup and behavior](worker/README.md#email-digest-subscription-deploy).

### Use your university library

Verify a university email to let PaperTok check whether your library provides access to
an article. You can add this address even if you signed in with another Google or GitHub
account. When access is confirmed, **Read** uses the library route.

<p align="center">
  <a href="docs/assets/release-0.3/university.jpg"><img src="docs/assets/release-0.3/university.jpg" width="300" alt="Mobile university email verification step with an email field and a Skip for now option"></a>
</p>

*University access is optional. This screenshot shows the PaperTok 0.3 verification screen.*

Verifying an email does not unlock every paywall. Availability depends on your institution,
the article and the subscription year; the publisher or library may require its own sign-in.

## Sources and access

PaperTok brings together records from **arXiv, OpenAlex, PubMed, OpenReview, Hugging Face**
and specialist sources. Coverage and available metadata vary by field and provider.

- **A paper record is not always full text.** You may be able to discover an article whose
  text is only available from its publisher or through a library.
- **Open access and peer review are different facts.** Preprints and working papers can be
  freely readable without having been peer reviewed. Check the paper's status and source.
- **Citation data can be incomplete.** A missing count or connection does not establish
  that a paper has never been cited.

For account data and analytics choices, see the [privacy policy](https://papertok.app/privacy.html).
For release history, see the [release notes](https://github.com/mugar123/papertok/releases).

<details>
<summary>About these screenshots</summary>

The mobile feed, search and university screenshots were captured for version 0.3 with a
disposable Firebase emulator account and live scholarly results. The desktop interest,
reading-level and list-creation screenshots were captured from the app on November 11,
2026 with a separate local emulator account. The original-reader and citation-map
screenshots were captured the same day in that local app: the reader renders the open
article retrieved from [Europe PMC](https://europepmc.org/article/PMC/PMC1182327), and the
map renders recorded public OpenAlex metadata. Reference and citation relationships were
checked against those provider records. These captures show the actual interface, but do
not exercise the live authenticated citation-graph endpoint. No AI explanation or
university entitlement was generated for these desktop screenshots.

</details>

## Run locally

Requires **Node 22.18 or later**. The frontend uses React and Vite, the API runs on a
Cloudflare Worker, and Firebase provides authentication and saved user data.

```bash
git clone https://github.com/mugar123/papertok.git
cd papertok
npm ci
cp .env.example .env.local
npm run dev
```

The example configuration points the frontend at `http://localhost:8787`. In a second
terminal, start the Worker from the same repository:

```bash
npx wrangler dev --local --port 8787
```

Configure any required provider credentials in the ignored `.dev.vars` file using the
[Worker setup guide](worker/README.md#local-testing). Credentials do not belong in
frontend `VITE_*` variables. Firebase's public web configuration is already bundled in
`src/services/firebase.ts`.

For signed-in development, use local disposable accounts:

```bash
npm run dev:emulators
```

This replaces `npm run dev` and requires **firebase-tools and Java 21 or later**. It starts
local Auth and Firestore emulators and signs in a test account. Worker routes that require
production identity reject emulator tokens, so those flows cannot be verified end to end
with this account. See [local testing](worker/README.md#local-testing) for account switching
and limits.

Before opening a pull request, run:

```bash
npm run check
```

This checks secrets, lint, unused code, types and tests, then builds the frontend and
packages the Worker without deploying it. The frontend deploys through Vercel; the Worker
has a separate deployment. See [the architecture map](ARCHITECTURE.md) for system boundaries.

### macOS app

**PaperTok Preview** runs the React frontend in Electron and opens at `/feed`.
Google and GitHub sign-in use the system authentication window. Firebase keeps
your session in the app's Chromium profile. The Mac page menu follows visited
tabs, feed cards and readers. Back closes a reader and Forward reopens the
same paper. Reloading or switching accounts starts a new navigation history.
Use **View** to zoom the whole app. Press ⌃⌘2 for 200% or ⌃⌘0 to reset.
The PDF and citation map have their own zoom controls.

After onboarding, **Connect your agent** lets you choose Codex, Claude Code
or Antigravity for new chats on this Mac. Choosing **Connect** sets your
default and enables that agent. Your permissions stay the same. Antigravity
may ask you to sign in on your first chat. Choose **Not now** to skip this
step. You can connect or change agents later in **Settings → Agents**.

If you're upgrading from the WebKit app, quit it before opening Preview.
**Sign in to PaperTok again with the same account** to use your local projects,
saved versions and chats. Preview keeps those files in place. On first launch
it copies supported display preferences, list order, editor drafts and agent settings,
including permissions, from WebKit. It leaves the WebKit data intact.
Choose any custom agent executable paths again in **Settings → Agents**.
If the import fails, choose **Retry** or **Quit** to try again later.
**Skip Permanently** ends the import for this profile. Permissions you
previously denied may be enabled. Check **Settings → Agents** before using
an agent if you skip the import.

The text reader keeps figure captions, panel order and reference targets.
It rebuilds arXiv diagrams from allowed shapes, text and MathML. Spacing
labels stay invisible. The Mac app downloads embedded images from the same
paper, decodes them as images and inserts their pixels into the diagram.
If a part fails, the reader keeps the caption and reports the missing
diagram. It never presents an inset as the whole figure. The reader tries
an alternative image when the source provides one. The Mac app can also
retry a failed download through its native image loader.

When an incomplete figure approaches the screen, the Mac app looks for
its label and full caption in the same version of the arXiv PDF. For an
unversioned source, it first checks that arXiv lists a single submission.
The search allows for formulas in the caption and requires a unique page.
The reader crops an isolated drawing at the top of a column when the
caption and surrounding whitespace establish its bounds. Otherwise it
shows the matching page. “Show PDF page” opens the full page on request,
including on the web. The search has a 20-second deadline and accepts PDFs
up to 16 MiB and 100 pages. Figures in the same article share the download
and searchable text. If the reader cannot verify the page, it keeps the
caption and any available PDF links. Conversion warnings exclude discarded front matter.
Restored figures keep existing notes and reading passages at their original
addresses, except a note on a label that is now part of a rebuilt picture.

The reader shows six authors and two institutions before each group's
“Show x more” control. Both use the same pill
design and offer profile previews with Follow when their identity is known.
For affiliations written as department and address text, the reader asks ROR
which organizations the text may name and checks each proposal against the text:
an official name or alias must appear whole, and the country and city written
beside it must not contradict the record. A verified match becomes a named
profile link in the same affiliation row. Namesakes the text does not tell
apart, unverified campus qualifiers, a city written in a spelling the registry
does not use, texts in which the reader recognises a second organization it
could not verify, and unavailable lookups remain without a profile link. The
[architecture notes](ARCHITECTURE.md) list what counts as a second organization
and what the reader takes for a unit of the verified one. Affiliations that cannot be verified display a short source name
when the text has one organization name between its units and its address, or
one keyword-free name, a city with a postal code and a recognized country. The
full affiliation remains available on hover or activation; other shapes retain
the full visible text. These display labels do not establish identity or change
the source metadata.
This lookup never delays readable text or changes the source document. The
reader also checks the paper’s identifiers for verified institutions. A match
can add profile links while the paper is open. The reader keeps links already
verified by ROR if the paper's record omits them. If you have an affiliation
focused or its details open, the reader waits until you leave it.
On the web, institution images try the site icon, the linked image and then
Wikidata's logo image, stopping when an image has enough resolution for the
requested size and otherwise keeping the largest decoded candidate. On desktop,
institution logos skip the linked photograph, check Wikidata's logo, crest or
seal first, drop candidates below the desktop resolution floor, and keep compact
icons and wide wordmarks separately by render size. The reader
and institution page show the chosen decoded image after the available fallback
sources have settled. The reader prepares images at its display size and keeps that
image during the opening; a failed image can retry another source. Author
portraits use Wikimedia Commons images matched by ORCID or OpenAlex ID. The
optional Worker portrait service adds explicitly licensed images from verified
profiles and photos published by an authenticated ORCID owner. External discovery
requires an approved ORCID access mode and an audited host list; uploads require
the dedicated portrait bucket. See the Worker README for activation and limits.
Portraits also wait for source selection and decoding before appearing. On the
web, the paper text can appear before the images. On Mac, the viewer waits for
the photos and logos known when the byline is prepared, for up to four seconds
once the text and author identities are available. An institution verified later
can gain its logo while you read.
Missing, ambiguous or uncleared portraits keep initials. Photo credits and licenses
are available in the author preview and profile.
Returning to a paper restores each group's expansion and the link that opened
the next page.

In the signed-in Mac reader, **Editor** takes the place of AI summary.
The website keeps its AI summary, and previously saved summaries remain available
in Settings.

**Editor** always opens LaTeX. Choose the version under **Paper** first.

- **Original** opens the paper's source project. Editor can load arXiv
  source with figures and supporting files, import a folder or ZIP, or
  open an Overleaf project.
- After you add an agent's edits to the paper's structured text, choose
  **My version** and open **Editor**. PaperTok writes your changes into a separate
  copy of the paper's arXiv source, so the PDF keeps the published template. When
  there is no source, or your changes do not build with it, PaperTok generates
  `my-version.tex` from your saved copy. Editing it leaves the original files and
  Overleaf unchanged.
- **Show in Finder** opens a folder named after the paper, with its PDF, your
  highlights and notes, and the LaTeX files. The LaTeX files are links; to send the
  project to someone, use **Export**.

Editor saves your LaTeX edits automatically. To put changes to
`my-version.tex` in Reader, choose **Build PDF**, then **Open in Reader**.
This needs MacTeX with TeX4ht. Both the PDF and the text conversion must
succeed. Until you open the preview, Reader keeps showing your saved copy.
If you edit the source after a build, build it again before opening it.
If a new agent edit would replace unpublished LaTeX changes, PaperTok
asks you to build and open them first.

**Editor** in the Mac sidebar lists your five most recent projects, including
papers with only a saved Reader text version.
Choose **View all** for the complete list, or choose a paper to reopen its
Editor tab. Search the list by title or author and sort by newest or oldest edit.
The list is local to your account on this Mac. Opening a paper to read
does not add it.

When original source is unavailable but the full reader text has loaded, the
editor can prepare a **reconstruction** for the agent you already connected.
It copies that text, its parsed structure and the available figures into a new local project,
then asks the agent to create LaTeX from those materials. The project remains
labeled as a reconstruction, with provenance and missing-figure warnings;
it is not the author's original source. MathML, table spans and known conversion
gaps are retained for the agent to inspect. Missing author information or other
content must stay unknown. Review the result, including equations and references,
and the paper's license before sharing an adaptation. An
abstract or a PDF-only view does not provide the extracted full text this needs.

An agent editing or preparing a source version can work for up to one hour while
it makes progress. Ten minutes without new text or tool activity stops it; ordinary
answers keep their ten-minute limit. Stopping or timing out keeps confirmed source
saves. **Continue editing** starts a new request only when you choose it, checks the
current source, and asks the agent to finish the remaining work. Review saved edits
in Editor before continuing if you are unsure where the answer stopped.

A version for the Reader too long for one answer, such as the translation of a
very long paper, is prepared over several. The agent stops before its calls or its hour
run out and asks you to reply "continue"; the next answer beside the same paper
prepares the rest and offers the whole version. After an answer that stopped with
an error, **Continue** does the same. The prepared passages are kept on this Mac
until PaperTok quits; after that, or when the paper's source changes between
answers, the agent has to prepare the version again from its start.

Edit source files, save with ⌘S, and export the
project as a ZIP. Build PDF (⌘↩) saves the edited files and builds a preview on
this Mac. Building requires MacTeX or BasicTeX with `pdflatex` at
`/Library/TeX/texbin/pdflatex`. PaperTok runs PDFLaTeX with shell escape disabled.
It uses a supplied `.bbl` bibliography or runs local BibTeX when needed, with
three PDFLaTeX passes when BibTeX runs and two otherwise. Because shell escape is
off, Ghostscript at `/usr/local/bin/gs`, when installed, converts EPS figures to PDF
before the first pass. It does not run Biber,
XeLaTeX or LuaLaTeX, so projects needing those tools or missing packages can fail to build;
the log reports the failure and the source remains editable and exportable.

Opening the original project brings in your saved Reader passage notes and highlights.
PaperTok places passages that have one safe match in the source. When you
ask your agent to explain a passage in the original article, it can also
check a short excerpt from the existing LaTeX project if you allow it to
edit the paper. **Add note** saves the answer in Reader. Once your
account confirms the save, PaperTok checks the suggested location against
the current source and places the note if the passage still matches.
Saving a note never creates a project.

**Review highlights** opens the placement dialog in Editor. You can still
build a PDF while a passage needs review. The PDF leaves out unplaced
annotations and PaperTok reports how many need a location. Notes appear as
numbered footnotes in the compiled PDF. The edited Reader keeps personal notes
in its existing Notes panel and passage controls, and highlights retain their colors.
Their LaTeX wrappers and generated support file travel with source exports and
Overleaf sync, where collaborators can read them. Editing LaTeX does not change
the original Reader annotations in your account. General paper and project
notes have no selected passage and are not inserted as footnotes.

You can keep editing source offline. Building the original project requires
one confirmed Reader annotation snapshot, including a confirmed empty list.
If you choose **Build PDF**
before it has arrived, the PDF builds once it does. While your account is slow
to answer, Editor says it is waiting and asks again; it reports that the
highlights could not be loaded, with the reason and **Try again**, only when the
Mac is offline, the account still has not answered after several tries, or the
account refused or failed the request. After that, a saved
local snapshot remains usable offline, with a warning that newer account
changes have not been checked. Translations must preserve the annotation
wrappers; missing or damaged wrappers prevent a successful build.

Building the original project leaves a version saved from Reader text in place until
you choose **Open in Reader**. This opens the compiled version as text when available,
with mathematics, figures, highlights and the paper's scientific footnotes.
**Original / My version** switches between the published paper and your copy.
My version opens in **Text** whenever Reader text is available.
The text conversion uses local `latex` and `tex4ht` from MacTeX, plus `dvips`
and Ghostscript for generated figures such as TikZ diagrams. Generated drawings
without dimensions use the painted PDF bounds, truncated to whole TeX points,
when the dimensions fit the saved document. With the `cite` package's standard
superscript mode, ordinary citations link to the bibliography; a custom
`\citeform` in scope keeps its existing rendering. Missing tools,
unresolved references or unsupported source can leave the PDF usable even
when conversion fails.
Single-column tables used inside a cell for alternative formulas keep their line
breaks in Reader. Nested grids, merged cells and unsupported structures still
report conversion issues and retain the compiled PDF as a reference.

While you read, PaperTok builds the agent's saved edits to the original LaTeX
project when its turn ends. If Reader is hidden, queued edits wait until you
return to the same open paper and account. For versions made from LaTeX, a completed build can appear
before the turn ends. Saved passage notes or highlights can also trigger a
build once the agent finishes editing. A copy saved directly as Reader text
shows those annotations without rebuilding. If an automatic build fails, the
current document stays visible. Open **Editor** for **Original** and choose **Build PDF**
to retry and read the errors in the log. When the saved source is ahead of the
compiled version you are reading, **Update Reader** builds those changes.
If a current build is already available, **Show the newest** opens it.
Loading an existing list of saved annotations alone does not switch versions.
The previous text stays visible until the
new document is ready. Changed visible passages use the AI Summary ink reveal,
and the Reader preserves your reading position where it can identify the passage.
If the Reader cannot match the passage or its neighbours, matching heading
levels let it estimate the same relative place in the corresponding section.
**Listen** reads the selected version's available text even with its PDF open.
It skips passages marked as PDF only. Your edited version uses local
Mac voices, switching language between passages when recognized; unavailable
voices produce an explanation and retry. Edited text is not sent to the audio service.

PaperTok keeps the latest version, the version selected in Reader and any
separate LaTeX preview on this Mac, including available text, PDFs and figures.
A source publication also keeps one Undo checkpoint with the source history
snapshot and the prior Reader selection. Undo restores those together if no later source or saved
annotation changes conflict. It refuses linked Overleaf projects and changes that
combine source edits with annotations. For an annotation-only change, the open
Reader can restore the affected saved notes if their current contents and timestamps
still match, then rebuild the source and restore the previous Reader selection.
If that rebuild fails, the chat reports that the notes were restored and lets you
retry the build. Later edits are preserved rather than overwritten.
PaperTok keeps the files needed to undo pending edits and the most recent
publication. Reopening Editor restores the project's saved preview without
recompiling or changing the Reader selection. Build logs are available only
during the current visit.
Source changes after compilation mark the compiled document as out of date.

**Version history** keeps the initial LaTeX source and recent saved versions
of the project, including its figures. It groups consecutive saves of the
same file within 30 seconds. Agent edits, builds and Overleaf syncs create
checkpoints. The generated project has its own source history.
You can restore an earlier source version after saving or setting aside your
draft and stopping live editing. The source before a restore remains in history
so you can return to it. Older versions expire under the local retention limit;
history is not included in exported source ZIPs.

Unsaved edits and drafts set aside after conflicts stay under your account in
the app's local storage when you close the reader, quit or sign out. Reopening
the same account restores them; conflicting drafts wait for your choice.
Explicitly discarded drafts and drafts belonging to an account deleted on
this Mac are removed. The editor reports when local storage cannot keep a draft.

Sign in to Overleaf from the original project's Editor or from **Settings**,
which shows the signed-in account under Zotero. Sign-in opens Overleaf's own page in a separate PaperTok window;
closing that window cancels it. Link a project from the editor. With no local source,
PaperTok downloads a copy; linking existing source records its relationship to
the selected Overleaf project without uploading it. **Sync now** exchanges saved
files and reports conflicts; after linking existing source, differing local
files are retained as conflict copies on the first sync. **Start live editing**
sends saves and receives collaborators' text edits while connected; unsaved drafts
stay in the editor until saved. A dropped connection or a changed file tree stops
live editing: review the status, sync, then reconnect. The Overleaf panel also reads comments
and supports replies when the account can write.

The reader's agent can open Editor, read source, translate or edit passages,
compile the result and show it in Reader. For an explicit LaTeX edit,
select the project under **Paper** before sending your request.
If you ask for a translation,
explanation or rewrite without saying where it should go, the agent prepares
a version for the Reader. For a translation, the chat offers **Add to Reader**
or **Discard**. Once you add it, open **My version** to read the translation.
When the chat shows the text, as it does for an explanation, you can choose
**Keep in chat** instead. Translations and rewrites replace the requested
passages. An explanation names its author and sits beside the passage it explains.
If you quit before accepting an offer, open **Chat history** and choose the
chat marked **Version ready**. If the saved copy has changed, ask the agent
to prepare the edit again on the current text.

When the agent has complete structured text from arXiv, ar5iv, Europe PMC or
an existing version, it can prepare **My version** directly from that text,
including a whole-paper translation. **Add to Reader** opens the edited text
right away. PaperTok prepares a matching PDF in the background while you
read or use another tab. Choose **PDF** to check progress or read the result.
If you quit before it finishes, opening the paper again restarts the work.

If PDFLaTeX is missing or cannot render the document, PaperTok can print
the saved text to PDF offline. This preserves text in other scripts, math,
tables and supported embedded figures. A notice marks figures that need a
download, are damaged or too large, or span multiple PDF pages. If the PDF
fails, you can retry it or keep reading in **Text**.

For PDF-only papers without Reader text, when you ask to translate a whole paper
into a language written in Latin script
and leave the destination open, PaperTok sends groups of paragraphs to several
sessions of your agent at once, using the chat's model. PaperTok copies
the LaTeX commands and environments it recognizes for figures, tables,
captions, images, drawings, math and code. Author details, the bibliography
and the bracketed name of a theorem or similar block
(`\begin{theorem}[Name]`) stay as written too. One row in the chat shows
progress, then counts how many paragraphs were translated and how many stayed
in the original language, including any PaperTok couldn't read safely.
If a session fails or sends no text for 120 seconds, PaperTok retries its
part once. If your agent still gives no answer for that part, its paragraphs
stay in the original language and the agent tells you why. If most parts get
no answer, the translation fails and the agent tells you why. The translation
stops after 30 minutes or when you stop the answer.
PaperTok does not offer the parallel translation tools to Antigravity, so
the agent prepares passages one at a time. For parallel translation, PaperTok
follows literal file names in `\input`, `\include`, `\subfile`, `\subfileinclude`
and `\InputIfFileExists` in the body, even inside groups and command arguments.
It skips the preamble's inputs, your generated notes, known non-prose files
and inputs in blocks it copies unchanged. If a body file is missing,
PaperTok cannot tell which files to read or a file's LaTeX cannot be read to
its end, the agent prepares individual passages. This includes papers that use the `import` package's commands in
the body. If the project refuses prepared edits, the agent tells
you why it cannot prepare a version.
For part of a paper, other supported scripts and rewrites, the agent prepares
one passage at a time, with instructions to leave those same elements unchanged.

Accepting a version starts no new agent turn. PaperTok checks the text the
agent worked from and asks for a new proposal if it changed.
For versions prepared from LaTeX, PaperTok builds and validates the proposed
version before changing the source or Reader.
Original stays as published. Even when the template cannot convert, PaperTok
can show prose edits over the published text if they preserve numbering and
reference targets. A marker can cover passages it cannot place. Choose
**View PDF** there to open the PDF of My version. Listen and copy skip the
markers. After a complete source scan, PaperTok checks for old wording
left in the Reader. For short passages it compares whole blocks with text
it can render from unchanged source, including files the edit leaves
untouched. It can miss a short phrase in a paragraph or even a whole
sentence if a word appears as a cross-reference or formula. If the scan
is incomplete, Add to Reader tries to place the edits directly unless the
preamble passed only by isolating computed command names. An edit
to text LaTeX skips can replace an identical passage.
Without a usable plan or converted text, a saved version opens as a PDF.
When you open a version saved with only a PDF, including an earlier one,
you can read it while PaperTok checks whether it can recover text from
the original arXiv source.

The agent's Reader tools create passage notes and highlights on available text.
The chat identifies the selected document: the original reference or My version.
An abstract-only reference does not prevent the agent from inspecting source
through the Editor tools when permitted.
Source access has its own permission in
Settings → Agents, enabled by default for each account. Changes use revision
checks so stale edits cannot overwrite a newer saved file. Reader annotations
are separate from Overleaf comments. Projects, their index,
drafts and Overleaf sessions stay on this Mac per account after sign-out;
deleting the account in the Mac app removes
its local editor copies. Exports and the Overleaf project remain. See the
[editor architecture](ARCHITECTURE.md#the-editor-mac-app) for storage,
collaboration limits and the native boundary.

#### Build PaperTok Preview

Use macOS 14 or later with Rust, Python 3, Xcode Command Line Tools and the
[web setup](#run-locally) above. Stop any Vite server on port 5173.
`mac:dev` starts its own server at `http://127.0.0.1:5173`, builds the Rust
add-on and opens Electron with a separate development profile. The registered
Apple app's public Firebase plist is required for Google or GitHub sign-in and
for release builds. You can omit the export for a guest development session.

```sh
export PAPERTOK_FIREBASE_PLIST=/path/to/GoogleService-Info.plist
npm run mac:dev
```

Set `VITE_PAPER_API_BASE_URL` to the serving PaperTok Worker for packaged builds.
The Worker must allow the app's existing origin, `tauri://localhost`.
`npm run mac:app` builds **PaperTok Preview.app** under
`src-tauri/target/electron/`. Install `dmgbuild` and run `npm run mac:build`
to build the app and create a disk image there. These commands default to the
architecture of the running Node process. Set `PAPERTOK_MAC_ARCH` to `arm64`,
`x64` or `universal` to override it. A universal build needs both Rust targets
(`aarch64-apple-darwin` and `x86_64-apple-darwin`).

To notarize an existing build, set `PAPERTOK_SIGN_IDENTITY` to a Developer ID
Application identity in your Keychain and `PAPERTOK_NOTARY_PROFILE` to its
team's `notarytool` credentials profile. Give the output DMG a new filename.

```sh
npm run mac:build -- --notarize "/Applications/PaperTok Preview.app" "$HOME/Downloads/PaperTok-Preview-notarized.dmg"
```

The notarization command signs a copy of the app and submits it and the disk
image to Apple. It checks each ticket and runs Gatekeeper before saving the
output. A local app or disk image build alone does not include notarization.

## Contributing

Bug reports, ideas and pull requests are welcome. For large changes, open an issue first.
Start with [the architecture map](ARCHITECTURE.md) for runtime diagrams and documentation
owners. See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## Donators

PaperTok is an independent open-source project. These people support it with their own
money. Thank you.

<!-- Generated by scripts/build-donor-cards.mjs: add the handle to docs/assets/donors/donors.json and rerun it. -->
<!-- donors:start -->
<p align="center">
  <a href="https://github.com/ConvenIA-RLT-bot" title="ConvenIA-RLT-bot"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/donors/convenia-rlt-bot-dark.svg"><img src="docs/assets/donors/convenia-rlt-bot-light.svg" width="146" height="96" alt="ConvenIA-RLT-bot"></picture></a>
  <a href="https://github.com/XMihura" title="XMihura"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/donors/xmihura-dark.svg"><img src="docs/assets/donors/xmihura-light.svg" width="146" height="96" alt="XMihura"></picture></a>
  <a href="https://github.com/felipebasurto" title="felipebasurto"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/donors/felipebasurto-dark.svg"><img src="docs/assets/donors/felipebasurto-light.svg" width="146" height="96" alt="felipebasurto"></picture></a>
  <a href="https://github.com/helmcode" title="helmcode"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/donors/helmcode-dark.svg"><img src="docs/assets/donors/helmcode-light.svg" width="146" height="96" alt="helmcode"></picture></a>
  <a href="https://github.com/sponsors/mugar123" title="Donate to PaperTok on GitHub Sponsors"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/donors/donate-dark.svg"><img src="docs/assets/donors/donate-light.svg" width="146" height="96" alt="Donate to PaperTok on GitHub Sponsors"></picture></a>
</p>
<!-- donors:end -->

## Acknowledgements

PaperTok depends on open scholarly infrastructure, especially arXiv, OpenAlex and PubMed.

The Mac LaTeX editor reuses [Lattice](https://github.com/lattice-writer/lattice),
by Leonardo and the Lattice contributors: its CodeMirror LaTeX language support, source diffing,
and native project and Overleaf collaboration code. The integration pins
revision `f57fe500a7c956e05e879938c593f5ebc11245a5` (0.20.7). Lattice's
[Apache-2.0 license](public/licenses/lattice/LICENSE) and
[NOTICE](public/licenses/lattice/NOTICE) are included with the app.
The native dependency is vendored under `src-tauri/vendor/lattice`, with the
source and assets required by PaperTok's build; upstream test fixtures and build
outputs are omitted. PaperTok patches Overleaf cloning to discard private app
folders before extraction and applies the same exclusion without case sensitivity
during synchronization. This prevents a remote archive from supplying local
annotation, history or account metadata while preserving trusted local state.

We also credit **T3 Tools Inc. and Emanuele Di Pietro**, creators of
[Synara](https://github.com/Emanuele-web04/synara), the agent runtime used by
Lattice. PaperTok connects this editor to its existing local agent bridge.
[CodeMirror](https://codemirror.net/) provides the source editing engine.

## License

PaperTok is [MIT-licensed](LICENSE); reused Lattice code retains its Apache-2.0 license. Built by [Nicolás Muñoz](https://github.com/mugar123),
[Samuel](https://x.com/disamdev), Pablo Presa and Asier.
