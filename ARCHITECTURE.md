# PaperTok architecture

Start here to find the current implementation and its documentation. This page
describes boundaries and data flow; the linked owners hold contracts, commands
and configuration details.

## Runtime boundaries

```mermaid
flowchart TD
    Reader["Reader"]
    Mac["PaperTok Preview · Electron renderer / React"]
    Desktop["Electron main process"]
    Native["Rust · Node-API add-on"]
    BrowserAuth["System authentication window"]
    Agents["MCP clients · AI assistants"]
    LocalAgent["Reader's agent CLI · Claude Code, Codex, Antigravity"]
    Web["Vercel · React app"]
    Auth["Firebase Auth"]
    Firestore[("Firestore")]
    Rules["Firestore security rules"]
    Worker["Cloudflare Worker"]
    Providers["Scientific, AI and email APIs"]
    State[("KV + Durable Objects")]
    Corpus[("D1 · paper corpus")]
    Egress["Deno · Scopus egress"]
    Scopus["Elsevier Scopus"]
    EditorFiles[("Mac · Reader versions, source projects and index")]
    EditorDrafts[("Chromium · account-scoped drafts")]
    TeX["Local PDFLaTeX"]
    ArxivSource["arXiv · original source"]
    Overleaf["Overleaf · projects and collaborators"]

    Reader --> Web
    Reader --> Mac
    Mac <-->|"Isolated preload · IPC"| Desktop
    Desktop <-->|"Commands and events"| Native
    Native --> BrowserAuth --> Auth
    Mac -->|"Firebase SDK"| Rules
    Mac -->|"ID token on protected routes"| Worker
    Native -->|"Local process"| LocalAgent
    LocalAgent -->|"POST /mcp"| Worker
    LocalAgent -->|"POST /mcp · loopback · the reader's tools"| Native
    Native <--> EditorFiles
    Mac <-->|"Local storage · LaTeX drafts"| EditorDrafts
    Native -->|"Source archive"| ArxivSource
    Desktop -->|"Isolated login window"| Overleaf
    Native <-->|"Session cookie · sync and live edits"| Overleaf
    Native -->|"Disposable source copy"| TeX
    Web --> Auth
    Web -->|"SDK / REST"| Rules
    Rules --> Firestore
    Web -->|"ID token on protected routes"| Worker
    Agents -->|"POST /mcp · read-only; account tools, some writing, with an agent token"| Worker
    Worker -->|"Verify identity"| Auth
    Worker -->|"Privileged operations"| Firestore
    Worker --> Providers
    Worker --> State
    Worker --> Corpus
    Worker -->|"Shared secret; optional"| Egress
    Egress --> Scopus

    classDef client fill:#eff6ff,stroke:#2563eb,color:#172554
    classDef server fill:#f0fdfa,stroke:#0f766e,color:#134e4a
    classDef storage fill:#f5f3ff,stroke:#7c3aed,color:#4c1d95
    classDef external fill:#fff7ed,stroke:#c2410c,color:#7c2d12
    class Reader,Agents,LocalAgent,Web,Mac,Desktop,Native,TeX client
    class Worker,Egress,Rules server
    class Firestore,State,Corpus,EditorFiles,EditorDrafts storage
    class Auth,Providers,Scopus,ArxivSource,Overleaf external
```

- [index.html](index.html) contains a startup recovery screen with inline styles.
  Its initial markup keeps recovery content hidden over the page background.
  If the inline guard itself cannot run, CSS reveals the native fallback after
  one second so the page does not remain blank.
  With JavaScript disabled, the document shows instructions and a native reload link.
  Vite embeds [startup-guard.ts](src/startup-guard.ts) as an independent inline
  script before the generated stylesheet links, so a stalled stylesheet cannot
  delay the watchdog. Only resources marked as part of the initial app graph
  report resource-load failures; blocked optional scripts do not. The guard
  offers a reload immediately on failure or after 15 seconds of waiting. It
  removes the screen when React adds content to the root. Reload preserves the current
  address; the guard does not clear storage or send telemetry. Render failures
  after startup remain owned by [GlobalErrorBoundary](src/global-error-boundary.tsx).
- [PrivacyProvider](src/context/privacy-context.tsx) owns usage analytics consent,
  coordinates account identity before reporting effects, and renders the application independently of the optional
  [analytics effects](src/context/analytics-context.tsx). A blocked reporting
  module or SDK leaves the application available. Consent is persisted without
  waiting for PostHog; a delayed client receives the latest stored choice.
  [Module load recovery](src/utils/module-load-recovery.ts) lets optional import
  failures settle before deciding whether an essential chunk failure needs the
  existing bounded reload. Analytics event fields and consent rules are unchanged.
- The [Worker](worker/README.md#author-save-collection) records private author save contributions
  according to the account's preference in Settings → Privacy.
- [app.tsx](src/app.tsx) owns routes and provider composition.
  [AuthContext](src/context/auth-context.tsx) owns frontend identity and profile
  lifecycle. Its cache and server profile reads start together. A server answer
  can release startup without waiting for the cache; a late cache never replaces
  it. A failed server read can still use a profile returned within the cache's
  existing deadline. User data reaches Firestore through the browser SDK and REST
  services, with authorization enforced by [firestore.rules](firestore.rules).
  List and favorite paper metadata is cached per Firebase UID in localStorage,
  bounded to 1 MiB and removed at sign-out. The lists screen reads it synchronously
  through `readListPapers`; new metadata uses the existing copy merge rules before
  persisting. Classification versions are checked on restore. List membership,
  notes and reading state are not part of this cache. Missing classifications
  use provider recovery after the saved-document read answers, including when
  no saved document exists and when the answer lands after the read's deadline.
  [Following](src/context/following-updates-context.tsx) keeps up to 500 seen
  paper IDs per account. Firestore replaces the whole list on each write, so the
  client reads the server copy once per session before its first save.
  While that read is pending or after a rejected write, the local cache
  records how many IDs at the end still need to sync. The next visit can
  merge those marks without another swipe. If the page closes before an
  ordinary save gets a response, its marks may stay local until the next
  swipe. A full server list can displace them. Signing out clears the local cache,
  including marks still waiting to sync. Two open devices can still
  overwrite each other's changes after their initial reads.
  The [Save menu](src/components/feed/bookmark-list-menu.tsx) reads the signed-in
  account's current lists. A list choice enters the same
  [per-paper queue](src/hooks/quick-save-operation.ts) as bookmark presses.
  The bookmark reflects the choice immediately. The write waits for the lookup
  of older paper identifiers so a delayed match cannot add a duplicate.
  The Mac app also keeps [saved-paper notes and per-paper highlights](src/utils/desktop-reading-cache.ts)
  in Chromium's local storage, with separate 256 KiB limits per Firebase UID.
  Original-paper highlights can start with one selected character. Rewritten summaries
  require eight. Deploy the Firestore rules before releasing a client that saves shorter
  quotes. Existing highlights use the same document format.
  Mac Settings also remembers three flags per Firebase UID on this device: the
  author-statistics preference, whether Zotero is connected and whether Overleaf
  is signed in. Reopening the author-statistics or Zotero section within a minute
  reuses its answer. Later visits show the saved value while checking for changes.
  The Overleaf flag follows the saved session file, which the app reads when it
  opens the account and whenever Settings or the editor's Overleaf dialog opens.
  Signing out clears the flags. The Zotero username, the Overleaf name and
  email and the Overleaf project list the editor's dialog last read stay in
  memory; signing out of PaperTok or of Overleaf drops the list.
  My lists stores the order of custom folders on this Mac by Firebase UID and
  clears it on sign-out. Reordering folders does not write to Firestore.
  Favorites, Read later and Reading history each have their own
  [page key](src/utils/route-metadata.ts) on Mac. They read the account's
  library without starting a custom-folder query. Custom folders share the
  My lists page so its grid can retain its scroll position.
  The Mac bookmark menu shows the last lists seen by this account, including a
  confirmed empty list collection, while it refreshes them. Opening the menu
  during account warmup shares the pending list read.
  The save dialog opens cached notes and tags for the selected paper. On a cache
  miss it looks up that paper by its identifiers. A fresh result with no note
  or tags also counts as a cache hit on the next opening. Saving checks the fields
  the reader edited against their current values in Firestore. The lists page
  still reads displayed papers outside the library's 600-record sample in batches.
  The desktop app queries the account's Read later interactions directly, in
  pages of 200, as soon as the account is known, and again when the list opens.
  Only a complete answer sets the sidebar count, which stays while the list is
  refreshed. For 30 seconds, reopening reuses that answer with the reader's
  changes. Once the interaction profile has loaded, and while For you is not
  loading, the app also reads the first page of each custom feed, one at a time
  ([use-desktop-startup-reads.ts](src/hooks/use-desktop-startup-reads.ts)). A page
  nobody opens within 30 minutes is dropped, so a later first visit asks again.
  The web app reads both on their first visit. The Read later query and the
  lookup of a linked list missing from the index use Firestore Lite so they can
  finish while the main Firestore connection reconnects.
  The Mac app accepts complete server results, including deletions, and discards the
  account's cached reading data on sign-out. Clearing local data leaves Firestore intact.
  A favorite with only an old interaction record can
  recover by its provider identifier and persist the result without creating a save.
  Recovery continues in rounds of at most 60 papers, one at a time, until the open
  list is covered. A paper the provider answers, with or without a field, is not
  asked again this session. A paper whose request failed is asked again in a
  later opening; within one opening an arXiv paper costs at most 3 requests and
  an OpenAlex paper 1, because each OpenAlex call is billed. Any round with a
  failure holds the next round for the failure's `retry-after`, a minute at most,
  or about 5 s and then 10 s when it gave none. A `retry-after` over a minute leaves the failed
  papers for the next opening. Closing or reopening the list cancels a pending
  retry. A row with an otherwise empty meta line shows a category placeholder
  while its saved-document read is out or its paper is still waiting for a
  provider in this opening.
  Public-list visits keep their successful response in a tab-local cache of
  at most 32 history entries. Back renders the cached rows before route scroll
  restoration and revalidates in the background. A confirmed missing list clears
  that entry; a failed refresh leaves the already-read list visible. Reloads
  and new history entries read afresh.
- `/conferences` is the public conference calendar and
  `/conferences/:editionId` a public event page. Nothing in the app links to
  them until after the 0.4 release; they open by direct link. Both routes use the
  static [edition registry](src/data/conferences.ts) and the Vercel SPA rewrite.
- [vercel.json](vercel.json) serves SPA routes, proxies Firebase auth and
  analytics paths, and sends supported public-page crawlers to Worker share
  routes. The frontend and Worker deploy separately.
- [worker/instrumentation.ts](worker/instrumentation.ts) reports errors from
  the Worker, bound Durable Objects and harvest Workflow to PostHog.
  [worker/index.ts](worker/index.ts) handles requests and schedules;
  [router.ts](worker/router.ts) dispatches HTTP routes.
  Route and handler checks enforce methods, origins and identity as applicable.
  [mcp-server.ts](worker/mcp-server.ts) serves `/mcp`, an MCP server whose
  tools call the provider routes in-process. Without a credential it is public
  and read-only. With an agent token, which
  [agent-token.ts](worker/agent-token.ts) mints at `/mcp/token` for a signed-in
  reader, it also reads that account's lists and custom feeds from Firestore.
  A token that asked for a write scope can also create private lists and
  custom feeds there and add papers to private lists, with the Firestore
  service account; it publishes and deletes nothing
  ([contract](worker/README.md#mcp-server)). The lists page opens one of the
  account's lists at `/lists/:listId`, the address those tools return.
- [provider-runtime.ts](worker/provider-runtime.ts) owns shared provider
  caching, deadlines and quota reservations. Durable Objects own atomic quotas,
  email delivery reservations and rewrite sessions. KV holds notification state,
  institution-service verdicts and rewrite cache records. Exact bindings and
  selected providers live in [wrangler.toml](wrangler.toml).
- [paper-store.ts](worker/paper-store.ts) owns the D1 corpus, paper identity,
  vectors and ranking storage. [paper-feed.ts](worker/paper-feed.ts) serves its
  authenticated read API. [paper-harvest.ts](worker/paper-harvest.ts) runs the
  harvest Workflow started by cron or new followed lanes; scientific retrieval,
  enrichment and Workers AI embeddings populate the corpus. The nightly run also
  stores author impact and positive paper-quality signals in D1. See
  [the paper-store contract](worker/README.md#paper-store) for budgets and retention.
- [proxy/README.md](proxy/README.md) explains the optional Scopus egress and
  its separate credentials. Other external integrations also have direct
  browser callers; this diagram shows the main application boundaries, not
  every outbound request.
- [PaperTok Preview](#electron-and-rust-mac-app) runs the reader's own agent CLI
  beside a paper through [the agent bridge](#the-agent-bridge-mac-app).

### Electron and Rust (Mac app)

[Electron's main process](scripts/electron-main.ts) serves the bundled React app
at `tauri://localhost` to preserve the origin already in the
[Worker allowlist](wrangler.toml).
The [build script](scripts/build-mac.ts) hashes the inline scripts for the
packaged content security policy and enables Electron's archive integrity checks.
Chromium serves the bundled assets directly and caches compiled JavaScript
on first use. The main process requests 96 MiB for the HTTP disk cache and
32 MiB for media. These budgets exclude profile storage, projects and drafts.
[The frontend](src/main.tsx) restores the route before React mounts and
skips the website's service worker.
[Development](README.md#build-papertok-preview) uses the local Vite origin.

The renderer runs in a sandbox with context isolation and Node integration
disabled. The [preload](scripts/electron-preload.ts) gives the main frame
command and event methods and read-only access to the page zoom factor.
[The desktop service](src/services/desktop.ts) calls native code, subscribes
to events and reads the zoom factor so the title bar keeps room for the
native window controls at any zoom.
[Main](scripts/electron/native.ts) accepts commands only from the app window's
local main frame. It handles external links, Dock attention and offline
PDF printing. On Windows and Linux, where the system draws the window's
frame, it also [sets the frame's theme](scripts/electron/window-theme.ts) to
the reader's light, dark or system preference at startup and on each change.
For [editing commands](scripts/electron/edit-menu.ts), it sends
the renderer a one-use menu with Chromium's available actions. The renderer
draws the same menu as for papers. Main keeps the image coordinates and
rejects stale or disabled commands. It loads `papertok.node` on demand.
[The Rust Node-API dispatcher](src-tauri/src/lib.rs)
decodes arguments for known commands, rejects unknown commands and returns
structured results. Events travel back through main, with a separate channel
for each agent turn. [Navigation rules](scripts/electron/navigation.ts) keep
external pages out of that window. Eligible external links open in the system
handler. The [system authentication session](src-tauri/src/provider.rs)
handles Google and GitHub sign-in.

The [native session](scripts/electron/native-session.ts) orders account changes,
turn starts and Overleaf login requests. Main resets it on a new document,
renderer exit or window close. Reset invalidates pending replies, closes the
login window, stops running turns and clears the active editor account.
Main also cancels print jobs on reset and when the editor account changes.

The packaged app reuses `~/Library/Application Support/app.papertok.desktop/`
for agent and editor files, including saved Overleaf sessions. Chromium stores
its session data under `Chromium/` there. Development uses
`~/Library/Application Support/PaperTok Development/` instead.
On the first packaged launch with the default profile, the
[WebKit importer](scripts/electron/legacy-storage.ts) reads the old app origin's
local storage in read-only mode. Before the app opens, preload in an offscreen
view [copies missing keys](scripts/electron/copy-storage.ts) for supported
display preferences, per-account list and paper order, agent settings and editor drafts. Existing
Chromium values win. Agent permissions and disabled agents carry over.
Custom executable paths and Firebase sessions are excluded, so users sign
in again and reselect any custom paths. A failed copy rolls back new keys.
After a read or copy error the user can retry, quit or skip permanently.
Main records success or a permanent skip once per profile. If it cannot
save that decision, it offers retry or quit. Development and custom profiles
skip the import.

### The agent bridge (Mac app)

[The agent service](src/services/agent-bridge.ts) calls the
[Rust agent commands](src-tauri/src/agent/commands.rs) through the desktop
service. [agent-bridge.ts](src/models/agent-bridge.ts) holds the contract and
[contract.rs](src-tauri/src/agent/contract.rs) mirrors it. Change both together.

| Command | What it does |
| --- | --- |
| `agent_snapshot` | Finds each agent's binary and reports its sign-in state, plan, usage and models |
| `agent_start_turn` | Writes the open paper into the project folder, launches the agent there and streams its events |
| `agent_stop_turn` | Stops one turn |
| `agent_answer_annotation` | Answers one call of the reader's tools (below) with what became of it; Rust keeps only the fields the agent may read |
| `agent_account_delete` | Stops the account's turns and removes its agent and editor folders on this Mac; later writes for that account are refused until the app quits |
| `agent_projects_list`, `agent_project_create`, `agent_project_rename`, `agent_project_delete` | Manage the account's projects |
| `agent_project_reveal` | Opens a project's folder in Finder |
| `agent_project_notes_read`, `agent_project_notes_write` | Read and write a project's notes |
| `agent_project_documents_list` | Lists the files and folders at the top of a project's `documents/`, with their sizes |
| `agent_project_documents_add` | Shows the macOS file picker as a sheet on the app's window and copies the files or the folder the reader picks into `documents/`. The renderer never passes a path. Hidden files and links are left out. One add copies at most 1,000 files and 500 MB, measured before anything is copied |
| `agent_project_document_remove` | Moves one entry of `documents/` to the Trash |
| `agent_threads_list`, `agent_thread_read`, `agent_thread_write`, `agent_thread_delete` | Manage a project's stored chats |
| `agent_thread_rename` | Changes a stored chat's title and keeps its messages and update time |

Each account's agent data lives under the app's data directory in
`agent/<uid>/projects/<projectId>/`: `project.json`, `notes.md`,
`threads/<threadId>.json`, `papers/`, which keeps the 50 paper copies written
last, and `documents/`, which holds the copies of what the reader added. "No
project" has no `documents/`. A project's folder is also the agent's working
directory.
[store.rs](src-tauri/src/agent/store.rs) resolves every path inside the account's
folder. Deleting the account removes that folder; signing out leaves it.

A Mac Reader passage question stores the excerpt and its anchors with the
user’s message in the local thread. My version includes the build ID.
PDF selections can enter this flow only when the quoted words identify
one passage in the current edition. The viewer checks the selection and
edition again before sending. A summary includes its reading level and paragraph range. A retry requires
the same paper and edition or summary level. For a summary, the agent
receives the selected words and any available abstract and is asked to
stay within that evidence. For an article it receives the paper context
and the quoted passage. The agent cannot edit the paper, save annotations
or access account tools during a passage question.

When `editPaperSource` is enabled and full text is available, a selection
within one section of the original article can request a location for a
future note. The turn starts without a resumed agent session or an account
tool token. The [local search](src-tauri/src/editor/note-candidates.rs)
checks an existing project without opening, downloading or creating one.
If it finds a single close match outside the ordinary exact match path,
the read-only `suggest_note_location` tool shows the agent one plain-text
excerpt of at most 512 bytes. The agent can confirm it during the same
turn. The Mac retains the file, source revision and UTF-16 range in memory
with that answer. It omits them from the saved thread.

If the chat already has an agent session, the next ordinary question on
the same paper can resume it. When that session missed the explanation,
PaperTok includes the previous question, selected words and visible answer
as quoted history if they fit within the prompt limit. It leaves out tool
calls and source locations. Only the live chat remembers whether the
explanation ran separately. After reopening a saved chat, PaperTok infers
this from the passage and the current source editing permission.

Only the reader can save a completed answer as an AI note. The highlight
service checks the original passage and keeps AI answers separate from
personal notes. Saves, colour changes and removals run in order per account
and highlight. On Mac, saving an answer, personal note or highlight and
deleting a confirmed note or highlight each compare the stored document
and its timestamp in a Firestore transaction. Each Firestore transaction
attempt reads the target once. If a reader retries the same AI note against
the same revision while its save is still pending, PaperTok waits for the
original transaction. When the reader deletes a note that is still saving,
PaperTok keeps it until the reader can see its confirmed
revision. The reader can then retry from Notes. An old menu cannot delete
a newer revision even when the words match. A late save response
cannot replace a newer revision or undo a deletion already received from
Firestore. Recolouring an agent note changes only its colour. If a save
conflicts, the reader keeps the draft and colour and can retry without
selecting the passage again. The client counts
pending saves toward the 200-highlight limit across the paper's reading levels.
When a larger highlight replaces smaller ones, it leaves pending changes alone. Cleanup reads each old highlight in a transaction
and compares every saved field, including the server timestamp, before
removing it. The web reader gets the timestamp from Firestore’s local
cache after a write. If the revision is missing or has changed, cleanup
leaves both highlights visible.

The renderer holds one chat on screen for the account
([agent-session.ts](src/services/agent-session.ts)). Each time the panel opens
beside a paper, `showBeside` keeps that chat when it is this paper's: the panel
was last opened beside the same paper, the chat was started beside it, or it is
being answered a question asked beside it. Otherwise the panel shows a new chat
in the same project, and a chat that was never sent is reused as that chat. The
decision is made when the panel opens, not when the viewer's paper changes under
an open panel. A chat that left the screen is not looked up again by its
paper: it is in the history. The one exception is Back to a paper from a page
that a link in a chat opened ([reader-place.ts](src/components/pdf/reader-place.ts)):
the panel names that chat to `showBeside`, which keeps it if it is on screen,
and otherwise asks for it again with `openChatIn`; when its project cannot be
gone to because an answer runs in another, it is asked for when that answer
ends. An account runs one turn at a time. A chat still being answered when the
panel opens beside another paper stays in memory off screen: the turn goes on,
the chat is listed first among its project's chats and its file is written when
the answer ends. It returns to the screen when the paper it was started or
asked beside is opened again, or when the reader picks it from the history.
Until the answer ends the new chat cannot send and the project cannot change.
A chat whose answer ended off screen stays in memory, and listed, until its
file is known to be written, so a save that fails does not lose it: the reader
opens it from the history and its next save writes it.

The native turn runner keeps a ten-minute total limit for ordinary answers. A turn
with editor permission enters a longer window only after a scoped source-write,
prepared-edit or build tool starts. Nonempty assistant text, started tools and
successful tool completions reset its ten-minute idle deadline, capped at one hour
from the turn's start. Claude Code also streams the input of a tool call while the
agent writes it, which for a long passage takes minutes before the call starts: the
adapter counts each part of that input as progress, and the start of one of those
editing calls enters the longer window (`writing_call` in
[claude.rs](src-tauri/src/agent/claude.rs)). The other adapters count a call once it
starts. Usage updates and blank text do not count as progress. Stop,
account changes and receiver closure still terminate the process group. The longer
window does not raise the editor's 300-call cap or provider usage limits; no request is
replayed automatically.

Failed chats retain confirmed source-write receipts (status, file path and revision)
without saving source content from those results. Manual source recovery keeps the
interrupted reply, requires its original paper and the existing edit permission,
and asks the agent to inspect current source before completing remaining work.
It does not assume a timed-out first turn has a resumable CLI session. A continuation
that cannot fit the existing prompt bound asks for a shorter instruction instead of
truncating the original request.

A turn gives the agent the reader's prompt and instructions built by
[agent-instructions.ts](src/utils/agent-instructions.ts): the paper's title and
file name, how much of the paper the file holds, the
project's name and notes, the names of the project's documents, the titles of
the project's recent chats and what the reader allowed in their account. The agent reads the paper's text from the file
and calls PaperTok's MCP server at the Worker's `/mcp`. When the reader allows
account access, the turn carries an agent token from `POST /mcp/token`
([agent-token.ts](src/services/agent-token.ts)) with those scopes. Claude and Codex
receive it in `PAPERTOK_AGENT_TOKEN`. Antigravity receives the authorization
header on its ACP standard input. The agent
sends what it receives to its own provider under the reader's own sign-in;
PaperTok never handles that provider's credentials.

When the reader allows it (Settings › Agents, "Highlight and annotate the
open paper"), a turn beside the paper's text, including partial edited text,
also gets the reader's tools:
`highlight_passage` and `add_note`, served by a second MCP server inside the app
([annotations.rs](src-tauri/src/agent/annotations.rs)). It listens on
`127.0.0.1` at a port the system picks, refuses a request without the turn's
token, with an `Origin` or with another `Host`, and stops taking a turn's token
when the turn ends. Claude and Codex receive that token in
`PAPERTOK_READER_TOKEN`; Antigravity receives its header with the session. Each
call becomes an `annotation_request` event of the turn. The viewer showing the
turn's paper finds the quote in its painted text
([agent-passage.ts](src/components/pdf/agent-passage.ts)), saves the highlight
in `users/{uid}/highlights` with `kind: 'agent'` and draws it in
([agent-arrivals.ts](src/components/pdf/agent-arrivals.ts)); then it answers
with `agent_answer_annotation`. With no such viewer the answer is
`paper_closed`. While the reader has a PDF in place of the text, the quote is
still found in that text, which stays mounted under it, and the highlight is
also drawn on the page. [pdf-words.ts](src/components/pdf/pdf-words.ts) looks
for its letters, and the ones beside them, in the text PDF.js reads from the
PDF, and [pdf-marks.ts](src/components/pdf/pdf-marks.ts) paints the lines it
finds. Words in no clear place are not marked on a guess: the answer carries
`pdfLines`, the PDF's own lines near them with their numbers, and the agent
calls again with `pdf_first_line` and `pdf_last_line`. PaperTok checks that some
of the words are on those lines and keeps the place until the paper is closed.
A My version shown only as a PDF has no text to look in, so no viewer answers
there and the agent hears `paper_closed`.
The viewer has passages in the body of the text, and in the
abstract only while the reader's setting shows it; the file also holds the
title, the footnotes and the references. A quote from a part without passages
is answered `outside_text`, and the file says when the reader does not see the
abstract. A turn makes at most 30 annotation calls. These Reader tools cannot list or remove
the reader's own highlights. With permission to edit the original project,
`editor_open` returns the Reader annotations synchronized with that project,
including quotes and notes.
The Reader tools cannot write over the reader's highlight: their highlight of a
passage has the same id as the reader's, the viewer refuses the call until the
reader's highlights have loaded, and the rules refuse `kind: 'agent'` over a
highlight of another kind. Undo in the chat deletes a highlight in a
transaction that first reads the account's copy, so one the reader has since
given a note of their own, on any device, stays; it waits until the highlights
have loaded and the reader is online. A highlight whose answer never reaches the
agent (the reader pressed Stop while it was saved, or the agent stopped waiting)
is taken back, and so is a write answered after the agent was told it failed.
After the rules refuse one highlight, the viewer answers the rest of that turn's
calls as not saved without drawing them. Deploy the Firestore rules that accept
`kind: 'agent'` before releasing an app that has these tools: until then every
call is refused.

A regular chat turn beside a paper also receives the [editor tools](src-tauri/src/agent/editor-tools.rs)
when the account's `editPaperSource` setting is on, even when only an abstract is
available. This permission defaults on, is stored per account on this Mac, and is
independent of highlighting and Worker token scopes. Changing it affects the next
turn; Stop revokes tools already granted to the running turn.
When My version comes from structured text, the session passes its build ID
as `sourceId` to the editor tools. For explicit LaTeX requests, `editor_open`
returns that local project with source kind `version`. Its text files are
writable. If the project is still being prepared the tool asks the user
to open Editor and retry. Otherwise, when the turn has no `sourceId`,
`editor_open` uses the original project and can fetch available arXiv source.
Only an explicit `showEditor: true` opens the Editor tab.
`editor_read_file` returns bounded line ranges and a file
revision. `editor_write_file` replaces a complete small file.
`editor_replace_text` replaces one exact, unique passage in a larger file. Both
require the revision of the latest read or write. New passage notes use the
existing Reader `add_note` tool; there is no separate source-note tool.
These tools share the loopback transport
but do not grant permission to highlight the reader. They capture the account,
paper and account-session generation when the turn starts, accept no alternate
account or paper in their arguments, and stop accepting edits when revoked.
The local editor reports how many of the turn’s 300 calls remain, how many minutes
of its hour are left, counted from the answer's start, and how many UTF-8 bytes fit
in each replacement field. Until the answer starts an edit, preparation or build, its
ten-minute limit still applies. Requests rejected before they reach the editor can
omit this receipt. For a whole-paper source edit, the agent groups adjacent
paragraphs, checks the result and reserves calls to compile or show it when
requested. With fewer than eight minutes left it stops editing and says what
remains. Annotations have their own limit.
For the original project, the session waits for pending Reader annotation
publications before the turn starts. A failed publication leaves local source tools available and
the instructions report that newer account annotations were not checked.
`editor_open` also returns annotation placement status and whether a verified
snapshot exists. Translation instructions preserve every
`\PaperTokPassage{token}{body}` token and wrapper, changing only prose in the
body; the generated `papertok-reader-annotations.tex` is protected from edits.
`editor_build` uses the native compiler and returns success or failure plus the
last 16 KiB of its log, with a truncation flag. Only success includes a saved
build identifier; PDF bytes never enter the tool result. `editor_show_in_reader`
requires that identifier and validates the saved build before asking the
matching reader to show it. These operations use the same editor permission,
captured account/paper scope and revocation boundary as source edits. They do
not let the agent choose a command, filesystem root or another account.

The same turns get `prepare_reader_edit` and `offer_reader_version`.
[The session](src/services/agent-session.ts) uses the displayed structured text
when complete, or Original if the displayed document has PDF-only gaps.
Sources include arXiv HTML, ar5iv HTML, Europe PMC JATS and edited versions.
When a request for the paper's text is pending, the chat keeps the prompt
in the composer. The chat uses the selected Reader document even while
Editor is open. An unpublished LaTeX edit stays out of that document.
The local reply records the title used for serialization and the base build
ID. Edits to Original also record which saved version they would replace,
including the case where no version exists yet. Continuing a translation
checks that identity even when two builds have the same prose. The native
publisher verifies the build again under the editor lock before saving.

The [article cache](src/services/full-text-service.ts) holds up to eight
documents. The [publication cache](src/services/reader-version-publish.ts)
holds up to six documents used as edit bases. Each cache also evicts the
least recently used entries above 8,388,608 UTF-16 code units of source
markup or serialized text respectively. A saved build with embedded images
is read from disk when an edit is accepted. Sending a prompt does not
copy those assets into the publication cache.

If the serialized text fits in 8 MiB of UTF-8, the local tools receive a virtual
document named `papertok-reader-text`, separate from the paper Markdown supplied to the chat
([reader-native-version.ts](src/utils/reader-native-version.ts),
[reader-units.rs](src-tauri/src/agent/reader-units.rs)). Each editable unit
starts with a `<<<unitId>>>` header. Tokens preserve formulas (`⟪M#⟫`), citations
and references (`⟪R#⟫`), formula images (`⟪I#⟫`), links (`⟪L#⟫`) and explicit
line breaks (`⟪B#⟫`). Line wrapping in source text or translations leaves the
paragraph free to reflow at the reader's column width.
When this document is available, translations, explanations and rewrites for
My version use it directly, even on a paper without LaTeX source.
`editor_read_file` pages through it in chunks up to 24 KiB, splitting long
passages without inserting newlines or breaking tokens. A replacement keeps
unit headers and structural breaks intact, including when it starts or ends
inside a line. A rewrite can omit a formula or reference. It cannot invent
or duplicate a protected token. Parallel translation must
keep every token. The instructions reserve `editor_open`, source writes,
compilation and displaying a specific LaTeX build for explicit requests.
Parallel translation (`translate_paper` / `translation_status`) checks tokens
and retries individual passages when needed. Accepting an offer applies the
changes to the matching `FullText` revision. The `editor_publish_reader_native`
command saves the complete document, selects the build and
records the previous selection for Undo. The publisher checks the saved
build ID and revision under the project lock. **My version** opens in Text
without waiting for [its LaTeX project or PDF](#the-editor-mac-app).

Without usable Reader text, a request to translate, explain or rewrite a
paper without a specified destination uses the LaTeX proposal path. A
translation or rewrite prepares exact LaTeX replacements, each with a file path,
source revision and unique old text. These read-only calls are limited to 24 KiB
of arguments each, and the instructions ask for passages that large: several
adjacent paragraphs or a whole section. A version holds at most 1,024 passages, the
most a publication accepts, and 1,200,000 UTF-8 bytes of old and new text. Each
answer keeps its 300 editor calls and its hour, and each prepared
passage returns its index, the calls left and the minutes left. Near the end of
either, the agent stops without offering and asks the reader to reply "continue".
The passages stay prepared for that chat and paper
(`PlanChat` in [annotations.rs](src-tauri/src/agent/annotations.rs)), in memory,
for at most 16 of them, until the app quits. Each reply records the paper it was
asked beside (`paperKey` in [agent-thread.ts](src/models/agent-thread.ts)), so the
frontend counts only the passages prepared beside that paper. The next answer beside
it, with source editing still allowed, sends that count (`continuePlan`); its
instructions name the file and the last words of the text the last passage
replaces, and its passages number on from there. While the app keeps a version, the
first passage an answer prepares must pass `restart: false` to continue it or
`restart: true` to start another, which drops it; a passage with neither is refused.
When the count does not match what the app kept, the answer's first passage or its
first translation or rewrite offer is refused once as `plan_lost`, and the agent
prepares the whole version again; a first passage that passes `restart: true` starts
that version without the refusal. An answer that only reads or talks
keeps the version for the next one, and so does one that fails or runs out of calls;
one that calls a source tool (write, replace, build or show in Reader) before it
prepares a passage, offers a version, an explanation included, or meets a refusal
that ends the version drops it. Once it has prepared one, such a call is refused. A source file that changes between answers,
which a highlight or note added in the Reader can do when it is written into the
source, also ends the version: the next passage of that file is refused as
`stale_revision`, or adding the version fails as a conflict. After an answer that
failed partway through a version, the retry button reads Continue and asks for what
remains, as Continue editing does for source edits; it works only beside that
version's paper.
A passage that does not match exactly one place, has invalid arguments, overlaps
one already prepared or arrives while another is being prepared can be prepared
again in the same turn. The offer is refused until each such passage is covered by a
later prepared passage of the same file that contains it or lies inside it; one whose
path names no file of the project is not tracked, since nothing could cover it. A
file changed since it was read, the preparation limit or any other refusal ends the
version. Neither lets an offer use an incomplete plan. After a remembered template
refusal, the offer response omits `readerText`. The
amount of text the Reader can show is decided when the version is added.
An explanation instead supplies one checked insertion anchor. The final offer carries the root file,
kind and title, an optional display-only section label and, as Markdown limited to
400,000 UTF-8 bytes, the text the chat shows: an explanation requires it, a
translation never has it, and a rewrite may have it, which the instructions allow
only for one section or less. A translation's prepared passages are the version, so the paper is not written
out a second time. Missing or blank Markdown for an explanation, or Markdown on a
translation, is rejected before the offer is recorded, so the agent can correct it in
the same turn. The session places the accepted Markdown in the chat as ordinary text
and preserves it in saved history, including when the reader keeps it in chat.
Publication reads that exact accepted input; it does not infer content from nearby messages.
Only this offer may use the larger bounded JSON envelope needed for escaped content;
other requests and tool inputs retain their 64 KiB limit. The local server authenticates
request headers before allocating the body. No section is located by matching its
title. Preparation and offers
change no source and cannot follow source mutation in the same turn. Once they
start, live writes, builds and Reader selection in that turn are refused.

When the turn completes beside the same paper, the panel asks whether to publish
the prepared result or keep it in chat, or, for a version whose answer shows no
text, such as a translation, whether to publish or discard it
([reader-version.ts](src/utils/reader-version.ts)). When the panel does not show
that chat, a Reader open on the paper asks in a notice instead (`offerPresentation`
in [agent-session.ts](src/services/agent-session.ts)). The frontend requires every
accepted preparation, in order, from the offering answer and the earlier answers it
continues, and rejects incomplete or truncated tool input.
Accepting a proposal starts no new agent turn. For a LaTeX proposal, a translation
or rewrite uses the exact source replacements. An explanation converts the
existing Markdown to an attributed LaTeX block at its anchor.
The native `editor_publish_reader_version`
command stages the changes and compiles the PDF before publishing source,
history and Reader selection together. It rechecks the
original account lease, root file, complete source snapshot, annotation ownership
and absence of an Overleaf link before exchanging the project folders. A failed
PDF build or concurrent-change check leaves the live source unchanged.

[Folder exchange](src-tauri/src/platform.rs) takes one step on macOS and on Linux
file systems that support `RENAME_EXCHANGE`. On Windows and other Linux file
systems, PaperTok sets the live folder aside as `.exchange-<name>`, installs
the candidate and moves the old folder to the staging path. If a stop leaves
both folders, the next exchange keeps the old one under the first free numbered
name (`.exchange-<name>.1`, `.exchange-<name>.2`, and so on). These folders
survive staging cleanup because they can hold the only copy of an edit.
If the stop leaves only the old folder, the exchange routine can put it back.
Opening a paper does not run that routine and may download a fresh source first.

[Passage planning](src/services/reader-passages-plan.ts) starts with the HTML
looked up by arXiv ID (arXiv or ar5iv), or extends the selected version's
saved LaTeXML text and changes. `editor_reader_version_units` pairs the source
with the proposed translation or rewrite in reading order. Only a complete
scan lets the Reader place edits individually and hide uncertain ranges behind
PDF markers. A marker replaces the affected blocks, including the old wording.
When the scan is incomplete, Add to Reader uses the existing `planPassages`
path to place the edits as given, without the checks that require source
units. An edit in text TeX discards can then replace an identical visible
passage. If the preamble scan passed only by isolating computed `\csname`
definitions (`computedNames`), planning does not fall back to `planPassages`,
and explanations skip passage planning. With the same incomplete scan, recovery
leaves a PDF-only version alone. Without a passage record, publication follows
the usual build and conversion rules.

The Mac checks that `passages` adds one change to the text shown before the
edit. With no build or selection, a first record requires the source on disk
to match the selected document’s original arXiv checkpoint, apart from
verified PaperTok highlights and notes. The Mac skips conversion if the plan has no gaps or preflight
already found a template refusal.
For other plans with gaps, `passagesFallback: true` gives conversion the first
try. If it fails after the PDF builds, the Mac saves the checked record in
the same transaction. Cancellation still stops publication. A rejected record
returns `passages_refused` before any write. The frontend retries once without
the record or flag. The result's `composed` is true when the saved build uses
a passage record, including on replay.

A private receipt binds the chat/reply request ID to the plan and saved build;
retrying the same still-current publication selects that build without applying
the edits again. The receipt is excluded from source exports and Overleaf sync.
An unreadable receipt counts as none, because the expected source revisions also
refuse a repeated edit. A repeated request whose build is no longer the latest, or
whose source has changed since, is refused as `already_added`.
A refusal is a `PublicationError` with a `code` the frontend acts on, a `message`
and, when TeX or the source check reported one, a `detail` with that error (TeX's
first error line and the line after it, at most 400 characters):
`passages_refused`, `source_unsupported`, `paper_does_not_build`, `build_failed`, `script_unsupported`
(a build error about a Unicode character LaTeX is not set up for), `conflict`,
`limit`, `cancelled`, `already_added` or `other`. Source analysis or compilation failures are
attributed to the paper only when the unchanged source fails the same step.
Without a passage record, a template that also fails to convert unchanged
gives a PDF-only version. A conversion refusal caused by the edit gives
`build_failed`. The preflight verdict (below) settles the source analysis and the
conversion when it reached them. It never covers compilation. If the proposed
build fails, the editor also builds the unchanged source to decide between
`paper_does_not_build` and `build_failed`. Each build can retry once when
generated notes contain control characters. The editor checks other steps
without a verdict once on the unchanged source. These checks run outside
the operations lock and respect Cancel. An inconclusive check attributes
the failure to the change.
The publication emits `editor-reader-publication-progress` as it starts
`compiling`, `converting` (when needed) and `saving`. `editor_cancel_reader_publication` stops
it while it compiles or converts, killing the running TeX tool; once saving has
started it completes. When publication succeeds and display is pending, the
reply records `not_shown` with the build ID and known format. The live card
says “Showing it…” while it waits for the Reader to confirm that build.
If the Reader is unavailable, reports a failure or has yet to confirm
after 20 seconds, the Reader offers Try again in its top-right notice,
even with the chat open. When no Reader shows that paper, the chat card
can offer the retry. Try again asks the Mac to open the saved build by ID,
without preparing or publishing the version again. The reply keeps its
publication receipt during the retry and after a failure. The notice or
card shows progress and errors without saving them on the reply. A late retry result cannot replace a display
report or Undo. Before restoring a retry, the session checks for a
report of that paper and build. A retained report can confirm the publication
or record its reversal.
The offering reply records the outcome (`readerOutcome`: state, failure code,
error detail, build ID, paper key and arXiv ID) in its chat's thread file.
It records `pdfOnly` for a PDF without text or `pdfOnlyPassages` for the
number of passages behind markers when known. It records the number of
highlights left out of the build in `unplacedHighlights` when that count
is positive. If the stored `readerBase` is malformed, the chat keeps a
valid outcome but cannot act on it or reuse the edits. Older replies that
omit the base still work.
The thread carries `pendingReaderOffer`
while a decision or publication is pending or a refusal still offers an
action. Waiting for display alone leaves the flag off.
The session asks again from that record when the chat is on screen beside the
paper or a Reader opens on it. The next turn with editor tools can report the last
offer's recorded outcome only for the paper the reply belongs to. A follow-up
sent instead of answering the offer withdraws it and reports no decision.
If the change fails the source check, PDF build or Reader conversion, the
instructions can include up to 400 characters of the error with backticks
removed ([agent-instructions.ts](src/utils/agent-instructions.ts)). The agent hears
about `not_shown` and `already_added` as past publications when the Reader
cannot confirm the build. A prompt about the same paper settles either
open failure as added.
See [reader-version-publish.ts](src/services/reader-version-publish.ts) and
[reader-publication.rs](src-tauri/src/editor/reader-publication.rs).
Source writes capture an explicit before checkpoint, held by
[reader-change.rs](src-tauri/src/editor/reader-change.rs), before the first pending
edit. Publishing a current build seals that checkpoint with the source revision,
root, prior Reader selection and a change ID. History pruning pins only the pending
and most recent published checkpoint; Reader pruning keeps their prior artifacts.
After a restart, the Reader compares the current build with the prior
selection from the change's checkpoint before offering Go to change. The latest and selected builds continue
to determine which versions can be opened in the Reader.
`editor_reader_undo` checks the original account generation, change ID, source/root,
annotation snapshot and Overleaf status, then restores source and Reader selection
in a candidate project and uses the same folder exchange. Conflicts preserve the live
project. Its scoped `editor-reader-publication-changed` event carries the change ID,
Undo availability and selected build, including null when returning to Original.
Source-only Undo refuses annotation or mixed changes rather than leaving canonical
saved notes inconsistent. Each new immutable build records `annotationsRevision`
from the source capture, so later metadata cannot relabel its annotation snapshot.
Complete annotation snapshots include a bounded canonical row fingerprint with
server timestamps; their native revision therefore distinguishes repeated saves
of identical text. Legacy and partial snapshots clear that fingerprint.
The open Reader correlates those immutable revisions with complete confirmed
annotation snapshots. Annotation-only Undo compares the affected rows in a
Firestore transaction, restores them with fresh server timestamps, waits for the
confirmed snapshot, then rebuilds and restores the prior Reader selection. It
does not undo a later edit or claim the Reader was restored before that rebuild
finishes. A failed rebuild retains its recovery stage so retry does not repeat
the saved-note transaction. Hash preparation joins the existing annotation-write
queue immediately, so the pre-agent flush also waits for it.
For a manual Reader update, the saved root and source revision identify the
requested build. The Reader prepares its native text before selecting it. The
Mac rechecks the root and revision under the project lock when it records the
selection and Undo checkpoint. If another edit wins, the last readable version
stays on screen and the update can be retried.
When the Reader shows a build with a retry still on offer, the session
confirms it under the offering reply before updating the saved chat. It
announces the confirmation once, even if another chat is open.
If the Reader recovers text later, it recalculates the change destination and
counts the passages behind markers in the abstract and body. The session
updates the card and the matching reply when it knows which chat offered
that build.
Reopening the chat beside the same paper uses the last report for that
build, even on Original. Closing the Reader withdraws Go to change and Undo
until a new report supplies their destinations. The session remembers the project,
chat and reply IDs for builds it publishes or finds in a chat it opens.
A count update changes one reply, but the session cannot distinguish
saved replies that share the same reply ID, paper and build.
Recovered counts, Undo and renames share the chat's save queue. If a
write joins the queue while the chat is opening, the session reads the
file again after that write settles. It checks the paper and build before
updating a closed reply. It remembers a
reversal by paper and build even if it learns the reply's location only
when the chat reopens. A saved `not_shown` outcome offers Try again only
if the Mac confirms the same build is still selected. A native event
selecting a different build withdraws the retry and invalidates pending
checks for it. If the previous build was still waiting for display, the
reply keeps its publication receipt and the wait ends.
A display report for another build can be historical, so the session
rechecks the selection. Dismiss and Keep in chat preserve the build ID
and known format on the reply for a later Undo. The panel checks flagged
chats in its 30 history rows against their last reply because older files
could mark a display retry as `pendingReaderOffer`. The session includes the last
offer's outcome in the editor instructions only if the reply and the
outcome both identify the paper in the request. Opening the chat beside
a different paper and sending a message leaves the publication receipt
intact. The instructions give the current format or marker count only
when the Reader confirms that build is on screen.
Native publication events invalidate older Undo work before the build loads;
opening a different paper or account also releases its destinations and callbacks.
If an event was missed, `editor_reader_selected` verifies the displayed build's
publication from selection metadata, without reading its PDF or text artifacts.
This lookup is bounded to one attempt per mismatched publication and retry; the
latest build is not used because it may never have been selected in Reader.
A new prompt in the offer's chat withdraws an unanswered offer, and its reply
records `withdrawn`. Changing chats or projects or opening the panel beside another
paper keeps the offer while a Reader shows its paper; otherwise the offer leaves
the screen, as it does when the account changes, and the reply's record keeps the
question for its chat to ask again. Acceptance checks ownership again. A parked
Reader does not show its offer over another page.
For the original project, the live Reader captures a read-only
`editor_source_state` at turn start. It
compares saved revisions at turn end and listens for `editor-project-changed`
with `sourceWrite: true` for actual agent edits. Opening source for inspection
does not switch the selected version or compile an untouched project. Automatic
compilation waits for the turn to end. A completed current source build can be
adopted during the turn if it would not replace a saved Reader text version.
Editor **Build PDF** retries compilation and native-text conversion
without editing source; explicit Reader-open failures retain their own retry.
When Reader shows edited native text, the panel sends that selected document
with the turn and labels it as an edited local version. The instructions
distinguish its build revision from the current source. A document with PDF
markers keeps `fullText: true` for annotation access and scope `partial` even
if the file is cut for length. The panel labels it "My version". The file
uses the article heading and marks each gap within the excerpt. When the
article shows an edited title, the instructions distinguish that heading
from the published title above it only if the published title is known
and the two differ after normalizing whitespace and Unicode. The
instructions say "That file holds part of the reader’s
My version. Marked passages are only in its PDF." Reader annotation tools
locate quoted passages in the selected native document.
Edited passage positions are namespaced by build, while trusted source tokens
map existing annotations to their translated spans without changing their IDs.
The agents' general filesystem tools remain read-only. Source edits reach
Overleaf only through an explicit sync or an already enabled live connection.

When one of PaperTok's tools finishes writing a list or a feed, the app reads it
ahead into the session caches its page starts from: the list and the saved
copies of up to 60 of its papers
([own-list-prefetch.ts](src/services/own-list-prefetch.ts)), or the feed's
first page from the Worker (`prefetchFeedFirstPage` in
[custom-feed-pages.ts](src/utils/custom-feed-pages.ts)). Pointing at or
focusing Open, or a list or feed link in an answer, does the same. A list opens
over the reader. A feed appears underneath as the reader closes (`leaveTo` in
[pdf-viewer.tsx](src/components/pdf/pdf-viewer.tsx)). Paper links prepare direct
OpenAlex lookups on hover or focus. Searches and arXiv enrichment wait for a click.
A paper link opens its card at `/paper/:paperKey` (`openCard`). Its `fromAgent` marker
makes the reader's Close button return to that card. Both handlers first record
the paper's place and the chat's on the reader's history entry
([reader-place.ts](src/components/pdf/reader-place.ts)) and put `fromReader` and that entry's
index (`readerEntry`) in the page's navigation state. The window's Back reopens the paper where
it was left, with the chat beside it. A list's or a feed's Back to the paper arrow goes straight
to that entry ([use-reader-return.ts](src/hooks/use-reader-return.ts)), and is offered only
while the navigation still keeps the reader there (`holds` in
[desktop-navigation.ts](src/utils/desktop-navigation.ts)).

### The editor (Mac app)

[The viewer](src/components/pdf/pdf-viewer.tsx) opens the same
[LaTeX editor](src/components/editor/latex-editor-pane.tsx) for both versions.
The selection under **Paper** determines the project. Original uses the
paper's imported, downloaded, reconstructed or linked source. When My version
comes from structured Reader text, the viewer passes its build ID as
`sourceId` to open a separate local project. Opening Editor leaves the
selection unchanged. The native contract is
[latex-editor.ts](src/models/latex-editor.ts), invoked through
[the editor service](src/services/latex-editor.ts) and implemented by
[editor.rs](src-tauri/src/editor.rs) and its
[commands](src-tauri/src/editor/commands.rs). These commands require the app's
window and active account. The web reader retains its existing summary view.

The Mac-only `/editor` destination lists the account's source projects and
papers saved directly as Reader text.
[The sidebar group](src/components/editor-projects/editor-sidebar-group.tsx)
shows the five most recent and links to the full list. A selection uses the
existing reader overlay with `initialView: 'editor'`, keeping its Back behavior
and the original and edited native Reader views. [editor-library.ts](src/services/editor-library.ts)
warms and subscribes to the account's list before these surfaces open, clears
its state on account changes and preserves cached rows when a refresh fails.

[The native index](src-tauri/src/editor/library.rs) stores
`editor/<SHA-256(uid)>/editor-library.json`. Each entry has the existing paper key,
activity time and a bounded `serializeLibraryPaper` snapshot. The index also keeps
PMID and OpenReview identifiers, paper language, working paper status, publication
and citation evidence, and the source, host type and version of an open copy when
known. The reader can open an older project's PDF without treating its URL alone
as proof that the published version is open access. The frontend
uses `paperLegacyAdapter`, retaining unknown evidence and verifying that the
snapshot matches the native paper key. The index is bounded to 2,000 entries,
64 KiB per paper snapshot and 16 MiB for the manifest. Listing uses a cache tied
to the account and session generation; it does not read project source, figures
or PDFs. Viewed-paper metadata waits only in memory, up to 64 pending entries,
until a source project or a saved Reader text version exists. Account changes
discard those pending entries. A new text publication updates activity. Undo
removes the entry when it leaves neither source nor a saved version. Reopening
a paper or updating its metadata preserves its order. When first indexing an
older project, the app uses the source marker's timestamp or, for a paper
with only Reader text, the saved build time. An index error leaves the saved
files intact and is reported to the list.

[Source generation](src/utils/reader-source.ts) reads the saved `FullText`
with its embedded assets. It escapes prose for LaTeX, converts supported
math and tables, and gives embedded PNG, JPEG and PDF figures local names.
[`editor_prepare_reader_source`](src-tauri/src/editor/reader-source.rs) checks
the current build ID and installs `my-version.tex` and its assets under
`.research/papertok-reader/<buildId>.source/`. Rust reuses an existing
directory so reopening the project preserves manual edits. This project
has its own saves, history and ZIP export. It never writes to the original
source or its Overleaf project. An agent turn on that project does not start
a post-turn build of Original. Compiler previews for the same unchanged
source share the saved PDF or wait for its background job.

A version first tries the paper's own LaTeX, so its PDF keeps the published
class, macros and figures. [`editor_reader_template`](src-tauri/src/editor/reader-template.rs)
returns the text files of the arXiv source, downloaded once and kept in
`.research/papertok-reader/original/`. [`planTemplate`](src/utils/template-source.ts)
finds each edited passage in those files by its words, in a
[Web Worker](src/utils/template-worker.ts), and writes the new words in its place.
Citations, formulas, labels and commands stay as the author typed them.
[`buildFromTemplate`](src/services/reader-template.ts) compiles the result with
`editor_build_reader_template`, which saves the project and its PDF only when TeX
accepts it. A passage TeX refuses is written again without formatting. A version
that changes 20 passages or more may leave up to 3% of them as published in the
PDF; Text always has them all. Without a source, for the source of another
revision, or when TeX still refuses it, the version uses the generated LaTeX
described above and the reader sees no error. A version that already has a
project or a PDF keeps it.

[Background PDF generation](src/services/reader-latex-sync.ts) starts from
the saved text after publication. [Reopening the paper](src/components/editor/use-edited-version.ts)
restarts missing work. The same account, paper and build share one job
across Reader tabs. For compatible source, `editor_build_reader_source`
compiles a snapshot of the unchanged generated project. If PDFLaTeX is
unavailable, fails or cannot represent the text, the
[print renderer](src/services/reader-print.ts) lays out the complete saved
document with Unicode text, math, tables and embedded figures. It rasterizes
supported single-page PDF figures. Remote, damaged, oversized or multipage
figures get an unavailable notice and keep any caption. If the generated
LaTeX exceeds the editor's 8 MiB limit, the reader still prints the saved
document. Editable source remains subject to that limit.

Supported MathML becomes editable LaTeX. For an unresolved formula,
the print renderer retains the saved expression. The generated source
marks the position with `\ReaderMissingFormula` and keeps the original
markup in a comment when available. Replace that marker with LaTeX before
building a changed source. This prevents a prose edit from silently
replacing the equation with its placeholder.

[`reader_print_pdf`](scripts/electron/reader-print.ts) calls Electron's
`printToPDF` in a sandboxed offscreen view with an in-memory session.
The page has no script access, desktop bridge or network access.
`editor_store_reader_pdf` and the compiler attach a PDF only to the matching
build still awaiting it, then emit `editor-reader-pdf-attached`. Superseded
jobs cannot replace a newer PDF. Failure leaves Text available for reading
and PDF available for retry.

**Show in Finder** ([`paper-folder.rs`](src-tauri/src/editor/paper-folder.rs)) opens
`papers/<account>/<paper title>/` in the app's data directory: the current PDF,
`Highlights and notes.md`, a link to the paper and `LaTeX/`, whose entries are
links to the live project files. PaperTok writes the folder again when it is opened
and after a version's PDF is saved. `.papertok.json` records a hash of each file it
wrote; one the reader has changed is renamed "… - edited" and kept.

Manual edits to `my-version.tex` use the editor's autosave. **Build PDF**
must both compile the changed source and convert it to Reader text. The
offline print path only renders saved text. Rust rechecks the
build ID, selection and source revision before storing a preview.
**Open in Reader** checks the preview against the current files before selecting it.
The project's `.research/papertok-version-source` stamp records the source
revision behind the saved version. Unpublished changes block replacement by
a new agent edit or an original-project preview, even after a restart.

The native project owner reuses Lattice's project parser, transactions, archive
export, Overleaf synchronization and live operational transforms. CodeMirror's
LaTeX language support is adapted from the same pinned upstream revision.
Source downloads use a validated arXiv identifier; imports use a native picker
for a folder or ZIP. [Source ingestion](src-tauri/src/editor/source.rs) rejects
archive traversal, links, special files and projects over 5,000 files or 128 MB.
Missing original source is reported as unavailable. Editable text is bounded
to 8 MB per file.

Reconstruction is a separate reader action. `editor_prepare_reconstruction`
accepts full reader markdown and its parsed figure descriptors, creates a
`main.tex` scaffold, preserves the text in `source-material.md`, and records
provenance in `reconstruction.json` and each figure's local path or unavailable
or unsupported status in `figure-manifest.json`. These three material files
are immutable through editor tools. They and saved figures are included in
source exports and in Overleaf sync after the reader links a project. Native
preparation also keeps private, hash-verified copies of the original material
and figure bytes in `.research/papertok-reconstruction/`. Opening source, builds,
exports and sync restore missing or changed originals from those copies.
Sync preserves changed collaborator bytes in named conflict files rather than
discarding them; a corrupt original backup is reported as an error.
Preparation accepts at most 1 MiB of full markdown and 100 figure descriptors;
figure downloads have a 30-second phase limit, 8 MiB per figure and 64 MiB total.
[Reconstruction preparation](src/components/editor/reconstruction.ts) appends
the complete parsed `FullText` structure as JSON, including raw MathML or TeX,
table row/column spans, reference targets, title/affiliation/language fields,
conversion errors and reading issues. It also retains the figure identifier
to original URL mapping. This structure takes precedence where readable
markdown loses scientific structure. Known gaps are explicit evidence to
report, even when the generated PDF compiles. The current input has no separate
paper-author list; missing authors must not be inferred from citations or
invented. The complete UTF-8 material must fit the native bound, and every line
must fit the agent's 24 KiB read limit; preparation refuses oversized material
instead of truncating it.
The project has `source: 'reconstruction'`. The reader
then sends a request through the existing connected agent session; there is no
agent tool that prepares projects. The agent can edit this labeled approximation
from the supplied materials and must report missing assets. An abstract, cut
text or PDF-only view does not satisfy the full-text input contract. A license
notice asks the reader to check adaptation and sharing rights; source
unavailability alone does not establish a licensing restriction.

Under the app data directory, `editor/<SHA-256(uid)>/<SHA-256(paperKey)>/` holds
the paper's `.research` metadata and any source files. A saved Reader
version needs no original source project. Older source-only notes in
`.research/papertok-annotations.json` remain private local metadata; their
separate editor UI and agent tool are retired. The source ZIP and Overleaf sync
exclude `.research`, including those legacy notes.
`editor/<SHA-256(uid)>/overleaf/` holds the account's saved Overleaf session.
[File operations](src-tauri/src/editor/files.rs) reject paths outside the source
project and direct access to private metadata. Offline file and note writes use
revisions to reject stale replacements; live source writes can rebase a known
draft revision onto incoming changes. Switching accounts clears the active
view, ends live editing and invalidates pending account operations, while
sign-out retains these folders. Account deletion from the Mac app removes
them; exports and remote Overleaf projects are outside that deletion.

[The Reader annotation bridge](src/services/editor-reader-annotations.ts)
uses `usePassageAnnotations.savedSnapshot`, separate from the optimistic marks
shown by the reader. Only `watchDesktopHighlights` server-confirmed rows are
sent to native code; cached, checking or unavailable rows cannot overwrite
its saved state. When its listener has no server answer within
`DEFAULT_READ_TIMEOUT_MS`, or ends in a transient error, the watcher reads the
same query through `patientRead`; the first time, and only then, it also asks
the registered stream recovery to rebuild the Firestore stream, which flushes
every listener in the app. The status stays `checking` or `cached` until those
attempts are spent (about 18 s after opening), the Mac is offline or the account
refuses. Only then is it `unavailable`, with the reason (`HighlightReadProblem`)
the editor's dialog shows. After that verdict there is no further rebuild: a
server answer can still come from the live listener, from a read woken by the
`online` event, from plain re-reads behind `patientRead`'s backoff (at most one
every 14 s), or from Try again, and it is `ready`. A Build PDF that the editor
refused for want of a first verified snapshot runs once one arrives. A query at the 200-row cap is partial and cannot remove
missing annotations. Each snapshot preserves the account and paper binding,
stable annotation IDs, exact quote endpoints, note, color, kind, reading level,
section and paragraph. Duplicate IDs or mixed-paper rows reject the whole
snapshot. The native command queue serializes updates per account and paper;
account changes invalidate queued work. Only annotations made on the paper's
own text are sent: words highlighted in an AI summary are not in the source.
Before a source project exists, native snapshots wait in memory and disappear
when the account session changes; when that table is full the paper synced
longest ago gives up its place, and its Reader publishes again once its project
exists (`editor-project-changed` is also emitted when a downloaded project is
installed). The editor shows the Reader hook's state of the annotations
(`use-editor-reader-annotations.ts`) and keeps no copy of its own. Saving an
annotation on a paper with no source project creates none.

In the original project, [native annotation mapping](src-tauri/src/editor/reader-annotations.rs) stores
its mirror in `.research/papertok-reader-annotations.json`. The mirror is
private, but the generated support file and passage wrappers are source
content: ZIP exports and Overleaf receive the notes and highlights they render.
The original Firestore annotations remain authoritative; source edits do not
write back to them. General paper and project notes have no passage anchor
and do not enter this mapping.

[The TeX mapper](src-tauri/src/editor/annotation-tex.rs) maps a quote only to one
safe source-prose match. After **Add note**, the editor first applies
the ordinary annotation snapshot. A suggestion can place only the same
server-confirmed AI note that the scan still marks as unmatched. The editor
checks the account, permission, note contents, source revision and annotation
revision before using the range. Placement is part of the same write queue
that builds wait for. A stale suggestion, ambiguous quote or unsupported
range leaves the note available for manual placement. Manual placement
also checks the UTF-16 range and both revisions.
Stable `\PaperTokPassage{<64 lowercase hex characters>}{body}` wrappers keep
their identities through translation. A generated support file uses LaTeX
footnotes for notes and `soul`/`xcolor` for highlights. The first creation of
that file while live requires pausing collaboration, syncing and reconnecting.
The editor tries the original notes first because a paper can define its own
characters. If pdfLaTeX fails and the generated notes contain control characters,
the editor can retry once. A private copy replaces the controls with spaces,
keeps paragraph breaks and omits notes left empty.
The Reader converts that same input and caches it by its own revision. The
project, Undo history, ZIP exports and Overleaf keep the original notes.
Missing or malformed wrappers block compilation, with a kind the editor reads
(`reconciliationErrorKind`: the source, the matching time limit, or live
collaboration). A highlight that has no place does not: a build, the live build
and Add to Reader leave it out and report how many (`unplacedAnnotations`). An
agent write, or a passage an agent prepares for a Reader version, that would
lose, repeat or add a wrapper, or the line that loads the support file, is
refused before anything is saved; Add to Reader refuses a version that breaks a
wrapper already placed in the current source.

`hasVerifiedSnapshot` records that a server-confirmed annotation snapshot
was received; a confirmed empty or capped list counts. Only a complete list
authorizes removal of IDs absent from it. Source edits remain available offline. Building the original project requires this
first verified snapshot and readable wrappers, then can use the persisted local
snapshot offline while the UI and agent disclose that newer account changes
were not checked. An unavailable or capped read never silently deletes notes.

[Editor drafts](src/components/editor/editor-drafts.ts) share the Chromium
`localStorage` key `papertok_editorDrafts:<encoded uid>`. Per-paper source
records hold file paths, base revisions, unsaved text, conflict markers and
drafts set aside for newer versions. The original project uses the paper key.
Generated LaTeX uses `version:<paperKey>` so its drafts survive a new build
without mixing with drafts for the original project.
The editor groups draft writes until a pause in typing. It flushes any
pending write on `pagehide` or when it unmounts.
The shared account budget is 2,000,000 bytes, measured from the stored UTF-16
string. A refused write preserves the previous record and the editor reports
that the newer draft was not kept. Closing the reader, quitting and signing
out retain these records. Only the matching account/project reads them;
conflicting drafts return set aside for an explicit choice. Discarding drafts
removes them, and [account deletion](src/components/settings/delete-confirmed-account.ts)
removes the account's draft key. Clearing the app's local storage removes it
too. These drafts and the native project index are not cloud-synced or sent to
analytics. An original project draft reaches Overleaf only after it becomes a saved edit and the
reader syncs or has enabled live editing.

[Overleaf operations](src-tauri/src/editor/overleaf.rs) use a separate
[login window](scripts/electron/overleaf.ts) with an in-memory Chromium
session and no desktop bridge. Main restricts navigation to allowed Overleaf
and Google sign-in hosts. On the Overleaf project page, main passes candidate
cookies directly to Rust. Rust checks the active account, login attempt and
cookie domains and verifies the session with Overleaf before saving it.
Closing the window clears its temporary browser storage.
Settings and the editor's Overleaf dialog read who is signed in
through [one hook](src/hooks/use-overleaf-account.ts); the native read opens the
saved session file without the editor lock, so it does not wait for a sync or a
build. While the login window is open, the hook asks once a second whether it
reached a session. A second sign-in request brings that window forward, and
closing or cancelling it ends the wait. Listing the account's projects holds
the editor lock while Overleaf answers, so saves and builds wait for it: the
editor asks once when the reader first reaches for the Overleaf dialog and
again when the dialog opens, unless the list is less than five seconds old or
still being read. Linking without a local project clones the chosen project;
linking an existing project uses Lattice's adoption operation, which records
the link without replacing or uploading local files. It has no common baseline:
the first sync keeps differing local files as conflict copies and places the
remote versions at their original paths. Explicit sync exchanges saved files
and reports conflicts or skipped files. Overleaf
comments, replies and resolution use its thread API. Reader footnotes and
highlights are shared as source content; they do not become Overleaf comments.
Signing out of Overleaf removes the saved session and
stops its live connection without deleting either copy of the project.

[Live editing](src-tauri/src/editor/realtime.rs) starts only on request, with one
project connected at a time and at most eight joined text files. Lattice's
OT state reconciles local saves and incoming document changes. The UI keeps an
unsaved draft when a saved file changes outside it and offers conflict
resolution. Connection failures, an overflowing update queue or changes to the
remote file tree stop live editing; recovery requires sync and manual reconnect.
Non-text files use explicit sync. Overleaf permissions are checked before
sending edits. A save containing supplementary Unicode characters is refused
while live because the current OT boundary cannot preserve them reliably.

[The compiler](src-tauri/src/editor/compile.rs) builds a disposable source copy
with the installed `/Library/TeX/texbin/pdflatex`, with a cleared environment,
shell escape and first-line options disabled, and restricted TeX input/output
paths. Because the agent can write the source, pdflatex runs under a
`sandbox-exec` profile ([tex-tools.rs](src-tauri/src/editor/tex-tools.rs)) that denies network access and
allows writes only inside that copy and to `/dev/null`. It runs two passes, each
bounded to 60 seconds and 2 MB of log output.
Before the first pass, Ghostscript at `/usr/local/bin/gs`, when installed, converts
each EPS figure in the copy, whatever the case of its extension (at most 256, each
up to 16 MiB), with `-dSAFER` under
the same profile to the `<name>-eps-converted-to.pdf` beside it, which graphicx's
pdfTeX driver reads in place of running `epstopdf`, since shell escape is off.
These conversions share the first pass's 60 seconds; a figure that does not
convert is left for the build to report. A publication's cancel kills the running
tool and fails the build.
After the first pass, a missing captured `.bbl` and auxiliary data containing
both bibliography and citation entries trigger `/Library/TeX/texbin/bibtex`
through the bounded, filesystem-confined Reader runner. A generated bibliography
adds a third PDFLaTeX pass. Biber and other TeX engines are not invoked. A missing compiler,
package or failed build leaves the editable source and source export available.
Compiled PDFs and image previews return through bounded native commands.

[The Reader build owner](src-tauri/src/editor/reader.rs) tracks the latest
version (`latest.json`) and Reader selection (`selected.json`) in
`.research/papertok-reader/`. When My version comes from structured text,
building a different revision creates a separate preview (`compiled.json`).
`editor_reader_latest` with `compiled: true` filters previews by project,
using `sourceId` for the generated source. If that project has no preview,
it can show the PDF already attached to the saved version.
Choosing **Open in Reader** promotes the preview to the latest version and
selects it. A new Reader text save or Undo drops the superseded preview.
If the latest version changes during compilation, Rust refuses the late build.
Each LaTeX build has a PDF (up to 64 MiB) and metadata. Its text can be a
converted document (up to 64 MiB including encoded figures) or a passage
record. Both direct publication from Reader and manual builds of the
generated source use `source: "reader"`. A manual build stores converted
text in `<buildId>.document.json` and keeps the source with the new build.
Direct publication saves validated `FullText` in `<buildId>.native.json`
(up to 32 MiB, refusing `pdf-only` blocks), with `hasPdf: false` until the
background job attaches `<buildId>.pdf`. The saved document marks intentional breaks with
`explicitBreaks: true`. When reopening older copies, the reader joins wrapped
lines in prose paragraphs that kept their original passage IDs. Each former
break leaves a space so saved highlights still match. This happens in memory.
A later edit still checks the saved build's revision. Existing
Reader-native builds are preserved if LaTeX source is imported later.
Hashes bind those files to the build and its source revision. A build without
text keeps its PDF and records `readerError`.
Choosing Original clears the edited selection while retaining the latest build.
The Reader defaults to the selected build's structured text. Its optional PDF
view reads that exact build lazily (when `hasPdf` is true) and retains the URL
with the document's account-scoped resources. Without text, a supported PDF
opens directly.
The saved builds share the project's account retention and deletion rules.
Source ZIPs and Overleaf sync exclude the Reader metadata and built PDFs.

[A passage record](src-tauri/src/editor/reader-passages.rs) holds the published
document (up to 8 MiB) and up to 64 changes (32 MiB of JSON in total).
Each change allows 4,096 operations and 1,024 macros. A `pdfOnly` operation
replaces whole blocks with a count of 1 to 4,096 passages and no replacement
text. The Reader combines adjacent markers and adds their counts. Only a
composed or Reader-native version can show a translated title in the article heading.
If the planner cannot read a changed title, it keeps the paper's own title
unless an earlier change replaced it. In that case the planner refuses to
extend the record. PaperTok does not record the imported arXiv revision, so untouched
passages use the current published HTML even if the LaTeX is older.

Both unit commands use a bounded source scan that does not evaluate TeX.
A preamble definition that builds a name from a literal prefix and loop words
can pass when the scanner isolates that family of names (`computedNames`). The
edit scan also checks the proposed source for conflicts with those prefixes, so
a complete preamble can accompany an incomplete edit scan.
The root preamble may change only in the prose arguments of a single
top-level `\title` and of `\subtitle`, `\abstract` and `\keywords`, apart
from verified PaperTok annotation support. The scan is incomplete when
changed text overlaps a range the scanner cannot resolve, including a
recognized `\loop` through its matching `\repeat`. Ambiguous test operands
or delimiters and calls to aliases or macros that leave conditionals
unbalanced in the body or its inputs can also prevent a complete scan.
Brace-delimited tests such as `\ifthenelse`, unused aliases and balanced
wrappers can pass.

The scanner must account for required files and their reading order.
Internal input commands such as `\@input@` count as reads. The scanner
rejects a literal read command name in `\csname` or `\@nameuse`.
It matches `\includeonly` entries with or without a final `.tex` on either
side. Reads inside definitions, unresolved filters and changes hidden by
those filters can make the scan incomplete. So can a computed name that
could select a changed file, a body input or a local helper containing
commands. A TeX distribution file missing from the project does not by
itself make a preamble read fail.

In the document body, the scanner recognizes `\ifthenelse`, `\IfFileExists`
and a set of `etoolbox` tests by name. It ignores a test name just before
its group closes or the file ends. It skips only spaces, tabs, line
endings and comments when checking what follows a name or an operand.
Each test takes a fixed number of operands followed by two branches.
Each operand or branch can be a balanced braced group or one token,
such as a control sequence, a comparison sign or a star. The scanner
has no general option parser.

When the scanner finds the full test, a recognized file read in either
branch makes the scan incomplete, even inside another command. A read
in the condition or after the second branch can still count as a visit.
A file read also makes the scan incomplete in the argument of `\phantom`,
`\hphantom` or `\vphantom`, the second argument of `\settowidth`,
`\settoheight` or `\settodepth`, or either argument of `\texorpdfstring`.
A blank line before a test operand, a branch or an argument of these
seven commands makes the boundary ambiguous because TeX can supply
a paragraph token.

The scanner cannot tell where a branch ends if its single token is a
read command, a recognized test or one of those seven commands. An
ordinary Unicode engine can read a longer control word than the scanner
does, even with default category codes. When a single token serves as
a test operand, a branch or an argument of the seven commands, the
scanner treats a control sequence as ambiguous if a non-ASCII character
immediately follows the backslash or the control word. This includes
combining marks and non-ASCII spaces. A bare non-ASCII character in
any of these positions is ambiguous too, because pdfLaTeX can read its
bytes as separate tokens. Non-ASCII text inside braces does not by
itself make the argument boundary ambiguous.

In the same positions, a control name containing `@`, including `\@`,
is ambiguous unless it names a recognized internal read command.
If a recognized test or one of the seven commands is immediately
followed by `@`, its name is ambiguous too.

If a boundary is ambiguous or the scanner cannot find all the required
arguments, it treats reads from that command through the end of the
enclosing group as uncertain. At top level, that uncertainty extends
to the end of the file. A test name mentioned before punctuation can
therefore rule out an independent read. A macro that supplies the
branches can hide where the test ends. The scanner has no special rule
for saved boxes or author-defined macros and environments. It can count
a read in a discarded argument or a box TeX never typesets.

The scanner rejects edits and reads it finds in environments configured
by the `comment` package's declarations. It skips dependency checks only
in environments it recognizes as literal. A local definition alone can
pass, but the scan is incomplete if the scanner sees the document or a
body file open that literal environment. The scanner can miss a read when a
macro builds the command or environment name at run time, or when a
listing escape defines a macro that later reads a file. It can also miss
an environment opened inside a package macro the paper calls.

A complete scan still needs a plan against the published text. The PDF uses the
accepted source edits. Before placing complete source units, the Reader
normalizes selected float barriers, group-opening font sizes and plain
identifier boxes. An edit operation can store that normalized LaTeX. The planner
accepts prose edits that preserve the sequence of LaTeX commands for
numbering and reference targets. It refuses a changed unit if it detects
a counter assignment with a nondecimal or computed operand.

After a complete scan, evidence of a reference by name rules out a
passage plan for every edit. New explanations skip the unit scan and
follow the same rule, while an incomplete scan still allows direct
placement of edits unless `computedNames` is set (as described above).
Commands such as `\nameref` can print headings,
theorem notes, captions and other names. The planner cannot tell which
of those names an edit affects. If the template cannot convert, My
version stays a PDF even for an edit that changes no name.

The planner looks for a control word containing `nameref` or `titleref`,
ignoring ASCII case. It checks both versions of every unit, the supplied
macro bodies and the `nameReferences` flag in the Mac app's preamble
answer. Numbered references such as `\ref` do not trigger this check.

The Mac app checks the whole root file, including text after
`\end{document}`. Within its scan limits, it follows local inputs and
imports in the preamble and body, as well as local packages, classes
and their dependencies loaded before the body. It sets `nameReferences`
if it finds such a control word after stripping comments from any file
it reads for definitions. The flag leaves `macros`, `opaque` and
`complete` unchanged. PaperTok uses it only while planning and does
not store it.

An unused definition or a commented-out command in a source unit can
block a safe edit. The check can miss names built at run time, package
commands that print names under other spellings and definitions in files
neither scan reads. The preamble extractor can mistake the percent
sign in `\verb|%|` for a comment. If only the extractor reads that
file, the planner can miss a command later on the same line. Older Mac
builds omit the flag, so the planner can miss references found only
in files the app reads for definitions.

A preamble abstract reserves the entire published abstract even when
unchanged. If the planner cannot place an edit to that abstract, a marker
must cover it all or the plan fails. The planner never places keywords or
subtitles. A template can include keywords in the published
abstract. The planner can leave the original title in place when it
cannot place the edit. It rejects a plan if it finds an unexplained copy of the old
wording in the result.

A complete scan for publication or recovery supplies units from every file
the scanner visits as body text, including unchanged files. Preamble-only
dependencies, non-prose files and generated annotation support supply no
body units.

When the planner places an edit whose old text meets the locator's
minimum of 12 letters, it counts the edited prose unit and looks for
another match among the supplied prose units. A match must contain the
old text and leave fewer than 12 letters after removing one occurrence.
Formula marks do not count as letters. The planner checks possible
matches at letter boundaries, so extra formula marks at either end of
a block do not multiply the lookups. It still checks how many marks the
passage needs at each end. The planner skips color names and models in
recognized source commands, even mid-sentence. It reads the optional
argument of `\footnotemark` as part of the text.

If two or more units match, the planner counts matching published blocks
and individual list items. It counts a whole list for a passage only if
no item matches that passage. If the publication has at least one match
and fewer matches than the source, the planner refuses the plan. This
can stop an edit in text TeX discards from replacing a visible copy,
even when a color or font command surrounds it.

This comparison skips short passages and frozen source. It can miss a
visible copy absent from the supplied source, one with at least 12 extra
letters or a passage split across units or blocks. A different accent,
link, formula or footnote mark can also prevent a match. Equal counts
cannot tell the planner which copy TeX printed.

When PaperTok reads arXiv HTML, it flattens nested lists and multiple
paragraphs within one item into a single run of text. The planner can
then miss a separate copy and refuse an otherwise valid edit. If the
HTML reader drops a footnote mark, a printed mark followed by bracketed
text or a mark computed at run time can prevent a match.
An edit in a copy that an author's macro discards can then replace the
visible passage.

For a short passage, the planner counts whole blocks of the original that
still show the old wording after composition. Each needs its own matching
block rendered from unchanged source. A unit the planner cannot render
supplies no matches. The planner renders an unchanged list with its own
opening and closing commands and counts each item in a flat list
separately. A missing or mismatched closing command rules out the list.
This check excludes the paper title, captions and notes. It can miss a
short phrase inside a longer block. An unchanged unit can also supply a
match even if TeX discards it.

Even a long sentence can survive if the published text uses a
cross-reference or inline formula for a word, differs by an accent, or
splits the wording into short runs with formatting or math. If a macro
fails to expand, the remaining fragments can be too short to check. A long name
that stays the same can hide a change to a short word in another field.
For longer passages, matching text in metadata, an unused definition or
a replacement TeX never prints can account for old wording that still
appears elsewhere.

Opening a PDF-only My version with an arXiv ID starts recovery in the
background. [`editor_reader_original_units`](src-tauri/src/editor/reader-version-units.rs)
compares one staged copy of the source with the original arXiv checkpoint.
Recovery requires a complete scan and the same source revision in the
staged copy, the live project and the saved build.

Only recovery uses `editor_reader_attach_passages`. It checks
the original checkpoint, one change, the PDF and the current source before
attaching the record to the same build without recompiling. Repeating the
same attachment leaves the build unchanged.

[Rich conversion](src-tauri/src/editor/reader-latex.rs) reads the same source
snapshot before PDF compilation can mutate it, and does not run TeX. It turns the
source into tokens, expands the paper's own macros and builds the FullText model
directly: title, abstract, sections, lists, numbered equations, theorems, figures
with panels, tables, verbatim text, footnotes, links, cross-references and
citations. `\input` and `\include` are followed only inside the snapshot, at most
128 files and 8 open at once, read as UTF-8 with any other byte taken as Windows-1252. References come from
`thebibliography`, a `.bbl` or the project's `.bib` files. A reference to a label
the source never defines prints `??`, as LaTeX does, and does not reject the
document. A command PaperTok does not know keeps the text of its arguments.
Mathematics is stored as TeX and typeset by the Reader. The source is untrusted:
expansion, nesting, files read and output are bounded (2,000,000 macro expansions,
400,000 nodes, 16 MB of text), and passing a bound fails the conversion with the
limit message. A source that yields no body text is a template failure: the
preflight records it as `template_unsupported`. Publication can still use a
passage record or the PDF (above). A publication's cancel stops the conversion.

Figures are the PNG, JPEG, GIF, WebP and PDF files the source includes,
recognized by their first bytes. An SVG figure keeps its caption without an
image. A figure the document cannot show is listed in `readingIssues` and counted
by the Reader's notice, and the compiled PDF stays available.
[Figures that need a program](src-tauri/src/editor/reader-drawings.rs) are
rendered one by one, each to a one-page PDF: code-drawn figures (TikZ, pgfplots,
circuitikz) with the local `pdflatex`, and EPS or PostScript files with the local
Ghostscript. Both run with shell escape off, under the macOS sandbox profile of a
PDF build: they read the system, TeX and the paper's snapshot, and write only to
their own staging folder. Other systems rely on TeX's and Ghostscript's own
restrictions. Each figure has 20 seconds and one conversion 60 seconds for all of
them; a cancel kills the running tool. A rendered figure is kept in
`.reader-drawings` in the account's editor folder (at most 2,048 files and
128 MB, least recently used first), by the hash of the text compiled for it and
of the paper's files it read, so it is not rendered twice. A figure that fails
leaves a mark there for that source revision and that TeX and Ghostscript
installation; one that uses its whole 20 seconds leaves a mark for that installation alone. A marked figure is not tried again until what its mark names
changes. Without the program, or when a figure fails, it keeps its caption and is
listed in `readingIssues`. When time runs out before every figure has a PDF or
a mark, the document is saved but not reused, so the next conversion of that
source continues from the figures already settled.

[One entry point](src-tauri/src/editor/reader-conversions.rs) serves every build:
Build PDF, My version's generated source and Add to Reader. (Add to Reader's check of the
unchanged copy converts without figures and keeps nothing.) It keeps the account's last conversions in `.reader-conversions`
inside the account's editor folder, keyed by SHA-256 of the converter's format
version and the source revision, which already covers every file of the tree. For
a document with rendered figures the key also holds the TeX and Ghostscript
installed, so installing TeX or a package later converts it again. An entry holds
the document and its figure files; a damaged entry is converted again. The folder
keeps at most 24 entries and 256 MB, least recently used first. Changing the
converter's output for the same source requires raising `FORMAT_VERSION`.


A build stores the converted document as `<build>.document.json`, with its figure
files in `<build>.assets/`, each named by the SHA-256 of its bytes. The JSON refers
to a figure as `papertok-asset:<name>` and never holds its bytes. A document may
have 256 figures, 16 MB each and 64 MB together; a figure beyond that is left out
and reported. When `editor_reader_document` reads a build,
[Rust](src-tauri/src/editor/reader-assets.rs) hard-links its figures (or copies
them, where the disk cannot link) into
`<app data>/reader-assets/<token>/<build>/` and returns that path as `assetBase`.
The token is random for each run of the app. Electron serves the folder as static
files at `tauri://localhost/reader-assets/`, the page's own origin, with
`Content-Security-Policy: default-src 'none'; sandbox` and `nosniff` on every
response, so the app's content policy is unchanged. The folder is emptied when the
app starts and when the account changes, and keeps the 32 builds read last. The frontend accepts a figure only when
its name and `assetBase` have the expected form, and validates the document with
the sanitizer it uses for Reader-native versions
([reader-native-version.ts](src/utils/reader-native-version.ts)); it does not
render HTML from the converter. Builds saved by earlier versions hold TeX4ht XHTML
with embedded figures. They are still read and validated (XML nesting, attributes,
namespaces and character references, at most 400,000 nodes, no declared entities)
and are never written again.

[The Reader preflight](src-tauri/src/editor/reader-preflight.rs) finds out whether
a paper's unmodified source can become Reader text before the reader is asked to
add a version. For the original project, `editor_open` starts it in the background after
annotation reconciliation; `editor_reader_preflight` returns the remembered verdict
or runs the check, and with `cachedOnly` returns the remembered verdict or null,
never starting one. On a copy of the source it runs the annotation source analysis
and a conversion without drawings. It does not run TeX or build the PDF, so it
cannot tell whether the paper compiles: that is found when a version is published.
It keeps only the verdict (`source_unsupported` or `template_unsupported`, with the
error behind it) in memory, per account and paper, for that source revision. The
verdict is never written to disk, and changing accounts clears it. A first offer
waits at most 5 seconds for source lookup, preflight and any preview of the
PDF-only passage count. Only a known template refusal prompts a preview
([agent-session.ts](src/services/agent-session.ts)). Without a verdict the
offer goes ahead. An offer asked again from its chat reads only a remembered
verdict. A refusal keeps the verdict's error for the card and the chat's
record. Editor builds and publications
take one TeX lock (`COMPILES`), which also keeps a second conversion of the account
from replacing the figure files of the first before they are saved. When an account
becomes active,
`.import-` staging folders older than an hour that an interrupted operation left
in its editor folder are removed, only if neither that lock nor the editor's
operations lock is held.

Conversion retains scientific footnotes but omits personal PaperTok note text
from the document. Passage wrappers retain their stable token and color. The viewer
joins saved annotation IDs to the native mapper's passage tokens at runtime,
so the existing annotation controls and Notes panel follow translated passages
without changing the original saved quotes. Personal notes remain numbered
footnotes in the compiled PDF and exported source.

`editor_detect_languages` recognizes up to 64 passages of 2,500 Unicode characters
locally through Apple's NaturalLanguage framework, with account checks before
and after processing. An explicit document language takes precedence in
converted documents and for unchanged content in a composed document.
Replacements with no language of their own use local recognition. If recognition
fails, Listen looks for the default local voice, then the first local voice. Listen uses
the selected document, skips PDF markers, switches local voices between
recognized passage languages,
and cancels old speech when the version or account changes. Edited documents
never enter the shared audio cache or the Worker audio endpoints.

[Live Reader builds](src/services/editor-live-build.ts) group changes to
the original project for the open paper and account, regardless of tab.
Saved user or agent annotation changes enter the same queue after native
synchronization, even without an active agent turn. The first saved-list load
alone does not publish a version. Annotation changes flush pending snapshots
and check placements in an existing source project. They never create one.
When My version is saved as Reader text, annotation changes alone skip TeX
and source edits can build a separate preview without switching the Reader.
The turn's paper identity comes from the session, independently of the visible
chat. The controller checks again when the turn ends and compiles one revision at
a time, after the active editing turn. Completed builds can be adopted during the
turn only when they match the current source and have readable native text.
Rust rechecks automatic selections under the project lock (`latestOnly`) so
a late request cannot replace a newer build or a selected Reader text version.
A failed build for a superseded revision is discarded. Automatic failures retain
the current document without a Reader notice; Editor owns compilation errors
and manual retries.
Hiding Reader, switching tabs or pausing for annotation undo retains the turn's
starting revision and queued edits. This queue waits until Paper or Listen is
visible again. The background PDF job for saved structured text runs across tabs.
An in-flight build is checked against current source
on return before it can replace the document. Changing paper or account, or
unmounting the Reader, discards the queue and ignores late results.
Compilation holds the source operation lock only for staging and publication,
so saved edits can continue while TeX runs.

[The native document view](src/components/pdf/reader-document.tsx) shares
FullTextArticle with the original. It keeps the current text while a replacement
parses and its language is recognized. The Reader captures the reading position
before React changes the text and restores it after layout by matching the
passage or its neighbours. If neither matches, a passage that kept both its ID
and its words is used. Otherwise, when both documents show the same nonempty
sequence of heading levels, the Reader uses the same relative place in the
corresponding section, and only then the passage ID alone or the block index.
Changed visible passages reuse the AI Summary ink mask,
with a reduced-motion fade and an instant keyboard path. A bounded cleanup
removes the mask even if animation completion never arrives. Figure URLs remain
valid until the replacement document commits. EditedReader shows build status and
lets the reader load saved edits or open a newer build. When a notice covers the
opening lines, the text scroller reserves room above them and compensates for that
space if the reader has already scrolled.

On macOS the first text of an opening mounts in parts. The first commit holds
the header, the abstract and twelve body blocks; animation frames add the rest
in batches sized to the time the previous one took. The article renders its notes
and references in memoized runs of 32 and its body in the groups described below, so a batch renders only the
runs it reaches. Back can use the same batches when reopening a paper at a
header link with zero scroll offset. Other saved places, a scroller that has
already moved or a hidden window require the full text at once. The outline's
current section and the destinations of changed passages wait for `onFilled`.
Going to an outline entry, an in-text link, a note or one of the agent's
passages mounts the rest in one commit first. Preparing a version does the
same. Scrolling triggers this only when three screens or less of mounted text
remain below the viewport. While the text is out of sight (the PDF,
Editor or Listen is shown) the fill waits, and it resumes when the text is
shown again. The highlight painter measures the text again once, when the last
batch is in.

The desktop app skips the layout of text out of sight in groups
([article-groups.ts](src/components/pdf/article-groups.ts)): up to eight
consecutive paragraphs, lists and equations, with the figures between them, share
one `content-visibility: auto` box whose height is estimated from its text.
Chromium checks every such box on each frame of a scroll, so one box per block
costs more on each frame the longer the paper is.
Headings and tables stay outside the groups. Heights above the view are
estimates until laid out, so a place saved for Back records the passage at the
top of the view as well as the scroll distance. The web keeps one box per block.

On Mac, [startup](src/app.tsx) loads Temml and its MathML font at idle.
Chromium loads other fonts as needed. At idle after sign-in, the app also
preloads local code for the viewer, PDF pages, agent panel and edited Reader.
When the sidebar appears, it prepares the list, search, profile, settings
and editor project pages. Hovering over or focusing the
[Editor tab](src/components/pdf/reading-tabs.tsx) loads the LaTeX editor.
The [full-text cache](src/services/full-text-service.ts) and
[formula cache](src/components/pdf/full-text-article.tsx) evict the least
recently used entries. The former keeps up to eight documents and the latter
up to 2,000 formulas. Both also limit string lengths, counting source text
for documents and keys plus rendered markup for formulas.
[Notes](src/components/scientific-text.ts) keep their original text. KaTeX
renders delimited math on demand without inserting private formulas into
the shared cache. The compiled document still escapes note text as prose.

On Mac, [panel motion](src/components/pdf/reader-panel-motion.ts) measures
the visible paper before a panel changes the layout. After the change,
the reader restores the same text character or the same point on the visible
PDF page. The interrupted slide starts at its current position. The
[editor](src/components/editor/agent-push.ts) aligns column changes
with the same motion and leaves direct separator drags under pointer control.

On Mac, hovering over or focusing the PDF switch starts one local PDF.js
worker. It requests no paper until the reader opens a PDF. An unused
worker stops after three seconds. [The PDF viewer](src/components/pdf/pdf-pages.tsx)
can start drawing visible pages before the first intersection report.
PDF.js uses a separate document
for its fonts. The viewer moves finished canvases into place. Reader pauses
drawing when its PDF is hidden. [The page budget](src/components/pdf/pdf-page-budget.ts) limits
each canvas to six million pixels. The Mac app draws ahead by the smaller of
one viewport and one page. It releases distant canvases first, keeping those
in range even when they exceed the cache budget.

[Version history](src-tauri/src/editor/history.rs) stores source-file manifests
and content-addressed blobs under `.research/papertok-history/`. It includes
binary figures and excludes `.research` and `.git`, so source notes, Overleaf
sessions and built PDF/native Reader artifacts are not rolled back. The first captured source is
retained alongside up to 40 recent versions, with a 512 MiB limit on referenced
blob data and a 32 MiB index limit; older noninitial versions are removed to
meet the retention limits.
The first version can be imported source, a reconstruction scaffold or the
generated source for My version. For a project predating history, it is the
source when that project is first opened.
Repeated saves of the same file within a 30-second group update one history
entry with a new immutable identifier.
Agent edits, builds and explicit Overleaf syncs close autosave groups with
checkpoints. The history list also captures source changed outside the editor.
Restore saves the current source for recovery and validates stored files.
If PaperTok quits during a restore, Editor recovers the draft from its
journal before opening the project, even if the main LaTeX file is missing.
Reader blocks Undo and replacement of My version until recovery finishes.
Reconstruction provenance and original figure files remain protected.
Restoration is refused while the
project is live on Overleaf or its live connection is pending; a later sync
is an explicit action. History is local to the account and project, retained
on sign-out, removed by account
deletion on this Mac, and excluded from source exports and Overleaf sync.

`editor-project-changed` carries the account and paper key after a saved source,
notes or collaboration change. A write by the agent to `my-version.tex`
also carries `sourceId`, so it refreshes only the matching project.
The editor reloads clean buffers and preserves
dirty ones for resolution. After a successful open, `editor-project-opened`
carries the account, paper key and source ID (`null` for Original). Editor
opens only when `showEditor` is true and all three match the active project.
After a partial source edit, Retry also requires the same project. A chat
without a reliable source ID requires a fresh request in that case. `editor-reader-opened` carries the account,
paper key and validated build identifier when the reader or agent chooses the
native document. A retained LaTeX editor also listens for PDF attachments
and Undo. It refreshes the preview only for a matching build, clears a
superseded preview and reports read failures with a retry action.
See [development verification](CONTRIBUTING.md#native-editor-verification)
for the distinction between local checks and a live Overleaf exercise.

## Feed engagement

For twenty-card For You summaries, filter `feed_engagement` to events where
`cards` is set. A separate sample with only `before_profile_load = true`
counts a signed-in reader liking, saving or recording a read on any screen
before their interaction profile loads. The browser sends at most one per
PostHog session. Browsers without shared storage or Web Locks skip the sample.

## Week-1 retention

Pablo must paste this query into a PostHog SQL insight and save it as a table.
Each person belongs to the UTC week (Monday through Sunday) of their first
observed `activation` across the available event history. A person returns
if an `acquisition_view` occurs at least 168 hours and less than 336 hours
after that activation. Both events use PostHog's resolved person identity.

The table covers the eight most recent calendar weeks for which even the last
activation has had 336 hours to return. An empty cohort has zero counts and
a blank percentage. The total divides all returning people by all activated
people across the eight weeks. The browser's local return flag is independent
of this calculation.

```sql
WITH people AS (
    SELECT person_id,
           minIf(timestamp, event = 'activation') AS activated_at,
           groupArrayIf(timestamp, event = 'acquisition_view') AS visits
    FROM events
    WHERE event = 'activation'
       OR (event = 'acquisition_view' AND timestamp >= now() - INTERVAL 11 WEEK)
    GROUP BY person_id
    HAVING countIf(event = 'activation') > 0
), weeks AS (
    SELECT subtractWeeks(toMonday(toTimeZone(now(), 'UTC')),
                         arrayJoin([3, 4, 5, 6, 7, 8, 9, 10])) AS week_start
), counts AS (
    SELECT toMonday(toTimeZone(activated_at, 'UTC')) AS cohort,
           count() AS activated,
           countIf(arrayExists(t -> t >= activated_at + INTERVAL 168 HOUR
                                AND t < activated_at + INTERVAL 336 HOUR, visits)) AS returned
    FROM people
    GROUP BY cohort
)
SELECT arrayJoin([toString(w.week_start), 'Total']) AS cohort_week,
       sum(coalesce(c.activated, 0)) AS activated_people,
       sum(coalesce(c.returned, 0)) AS returning_people,
       round(100.0 * returning_people / nullIf(activated_people, 0), 2) AS retention_pct
FROM weeks AS w
LEFT JOIN counts AS c ON c.cohort = w.week_start
GROUP BY cohort_week
ORDER BY cohort_week
```

## Papers from retrieval to display

```mermaid
flowchart TD
    Trigger["Cron or newly requested followed lane"]
    Harvest["PaperHarvestWorkflow"]
    Sources["Scientific sources · normalize papers and record conference evidence"]
    Vectors["Workers AI · paper embeddings"]
    Corpus[("D1 · papers, lanes and vectors")]
    Quality[("D1 · author h-index cache and paper quality")]
    API["/store/papers · feed ranking"]
    Feed["FeedContext · client scoring and unread queue"]
    Custom["Custom feed page · one feed's exact lanes"]
    Recent["Most recent page · the reader's topics by day, unseen only"]
    Signals["Preferences, follows, likes, rejections and seen papers"]
    Search["Live paper search · arXiv + OpenAlex relevance"]
    UI["Feed cards, search results and reader"]

    Trigger --> Harvest --> Sources --> Corpus
    Harvest --> Vectors --> Corpus
    Corpus --> Vectors
    Harvest -->|Nightly, after filing area papers| Quality
    Quality -->|Stored score for recent For You ranking| API
    Corpus --> API --> Feed --> UI
    API --> Custom --> UI
    API --> Recent --> UI
    Signals --> API
    Signals --> Feed
    Search --> UI

    classDef source fill:#fff7ed,stroke:#c2410c,color:#7c2d12
    classDef data fill:#f5f3ff,stroke:#7c3aed,color:#4c1d95
    classDef logic fill:#f0fdfa,stroke:#0f766e,color:#134e4a
    classDef view fill:#eff6ff,stroke:#2563eb,color:#172554
    class Trigger,Sources,Vectors source
    class Corpus,Quality,Signals data
    class Harvest,API,Feed,Custom,Recent,Search logic
    class UI view
```

The signed-in For You feed reads a shared corpus rather than fetching every
provider for every reader. [paper-sources.ts](worker/paper-sources.ts) and
[paper-enrichment.ts](worker/paper-enrichment.ts) populate it using the shared
[Paper](src/models/paper.ts) contract and
[PaperBuilder](src/services/paper-builder.ts). Harvesting and embedding have
separate bounded steps. After area filing, [paper-quality.ts](worker/paper-quality.ts)
computes the stored signals from the paper bylines, OpenAlex author metrics
and Hugging Face votes. For You reads the stored score with its lane candidates
and adds 40% of it to the recent ranking for papers under 90 days old with
fewer than five known citations. The bonus is at most 0.02.

The Worker records a conference when the arXiv author attributes the paper to it
or OpenReview assigns it a matching venue. OpenAlex source IDs can span main and
companion proceedings, so OpenAlex attribution is deferred. The corpus, feed and
library copies carry the resulting `acceptedConference`. The [harvest contract](worker/README.md#conference-evidence)
covers event years, measured coverage and the arXiv reload after recognizer changes.
Every save of a corpus paper also writes `corpusUpdatedAt`. Deploy compatible
Firestore rules before the app and retain them through an app rollback so
documents that carry this field can still be saved.

Paper cards display native category names, including arXiv categories outside the
selectable feed leaves. When no native category is available, the masthead names
OpenAlex's primary topic; its source appears in About this paper. Area grouping still controls
colour and feed selection. Hydrating a stored or shared copy preserves known
arXiv categories when OpenAlex supplies the fallback; fresh arXiv metadata can
replace a copy's concept-only classification.

Work institutions and author affiliations survive OpenAlex enrichment, library
copies and paper-page hydration. IDs and checksum-valid ORCIDs survive the same
merge without changing source names or author order; conflicting or ambiguous
matches are not attached. The reader repairs older copies without verified
institution IDs or usable author identities through the existing OpenAlex cache
and lookup, in parallel with loading the document. A verified institution
from the feed or the reader supplies a profile link on the current opening.
If arXiv has no matching work, the reader can use a cached match for the
publisher's DOI without another request. A known OpenAlex work takes priority.
Cached arXiv and DOI entries carry that work ID so the reader can follow a
later response for the same work even when it omits the original alias.
For that same work, overlapping responses retain verified author identities
and combine institutions by OpenAlex and ROR identifiers. This also applies
to a byline cached in an earlier session.

An open affiliation popover keeps its trigger until it closes and focus
returns. The reader applies pending matches, including upgrades from ROR
to OpenAlex, when focus leaves the group. When a work lookup supplies only
some institutions, the reader keeps verified matches for the same affiliations
and listens to any registry lookups already in flight. Back uses the institution
ID or its ROR alias to reveal the selected link. Links in the body count from
the start of the body, so new profile links cannot change their position.
A byline with known authors and affiliation text can open while the reader
looks up institutions. The Mac viewer waits for missing author identities
before showing the author links. A header without affiliations
also waits for the work lookup. Both waits end after 1.5 seconds. The reader
allows four seconds for the request itself. Once the author links are ready,
later replies can add institution links without moving the authors. If the
lookup found no work, reopening retries without holding the document.
Versioned cache keys exclude older patches that discarded institutions.
When the paper has no institution names or
author affiliations, the text reader uses structured affiliations from the
source document. `affiliation-institution-service.ts` sends each affiliation
string once to ROR's affiliation matcher (`/v2/organizations?affiliation=`),
which proposes records. ROR's score, order and own choice never establish
identity. A proposed record becomes a canonical institution link only when one
of its official names or aliases, never an acronym, stands as a whole name in
the string and the places written in that same affiliation do not point
elsewhere. A country named there must be the record's. When places are written
after the name and before the next name, one of them must hold the record's
city, unless the name itself carries that city. The city is recognised by its
first word as the registry writes it, give or take an ending ("Milano"), and by
its second word too when the first has five letters or fewer ("Saint Louis"),
so two cities that share a longer first word are not told apart. A clause in
capitals is a place when it has a word of four capitals or more; otherwise it
is read as a state code. A city the registry files under another spelling ("Wien", "München") and
a campus in another city therefore stay unlinked. A campus or a parent organization beside the name
needs the record's city. Between namesakes the city named decides, then a
single country named. The chips replace the printed affiliation, so a string
resolves only when nothing it is known to name is left out. Every affiliation
separated by semicolons has a verified name, and at most three institutions
result. After a verified name, the string stays as printed if a clause names
another organization by its words (university, institute, college, hospital,
clinic, academy, centre, foundation, museum, observatory), is the name or acronym of a
record ROR proposed that was not verified, or joins a unit with "and" to words
that are not one. The
exceptions are the university or academy written right after a unit as its
parent, the record's own acronym and city, and a street: one with a number, or
one whose clause begins or ends with a street word ("University Road"). Departments,
schools and laboratories there are taken as units. Before the first verified
name, a university, an academy, a hospital or a college of its own keeps the
string as printed, and so does an organization joined to the name by "and" or
"at" in its clause. Departments, laboratories, centres and institutes written
before a verified name are taken as its units, which is wrong for an
independent institute the registry did not propose. An organization whose words
say nothing and that ROR did not propose ("Example Research" after the name) is
not recognised and is left out with the address. Otherwise the string stays as
printed. Units and addresses around a verified name are not shown. The byline
resolves its visible fallback affiliations independently of work enrichment,
preserving each source row while a verified name replaces the long text.
A row whose text has one organization name with only its units before it and
its address after it, or one keyword-free name with a postal city and a
recognized country, shows that source excerpt with a generic icon from the
first frame. Once resolution ends without a match, or four seconds pass without
an answer, the unchanged affiliation is available in a pointer- and
keyboard-accessible popover. Other shapes retain their full visible text. A
later verified match replaces the text when the control has no focus. Display
excerpts never establish identity. Resolution
runs three requests at a time with twenty waiting, is cached in memory for ten
minutes, does not delay the document, and does not change paper metadata or
source affiliations. The reader never substitutes an author's current
institution for the affiliation on that work. Saved-list documents keep their
existing compact schema; opening them restores this metadata in the reader.

Institution logos start loading alongside the document as soon as the reader
knows its affiliations. They use the same image cache and fallback order as
institution pages. On opening the reader prepares the first two logos on
Mac and the first five on the web, at the reader's maximum logo width and
display pixel density. On macOS, an idle visible paper card can also
prepare images from cached institution records, without requesting new provider
metadata; this is skipped on data-saving connections. Slow or unavailable images
keep the institution icon or initials until a logo is ready.
The shared institution image owner records decoded dimensions. On the web it
tries the site icon, the linked Wikimedia image and then Wikidata's logo image,
stopping when a candidate meets the requested resolution and otherwise keeping
the largest decoded candidate. On desktop it skips OpenAlex's linked article
photograph, reads Wikidata's logo (`P154`) first (falling back to a compact
coat of arms `P94` or seal `P158` from the same claims lookup when `P154` is
missing, retired or wider than `2.2:1`, and caching confirmed misses for five
minutes), rejects images below its `48 px` minimum floor, prefers candidates
meeting its per-slot resolution target (up to `128 px` at `1.75×` upscaling),
falls back to a verified `>= 48 px` candidate when no larger logo exists
(drawn in the desktop hero and reader card at no more than `1.25×` its own pixels), and stores the
best compact and wide candidates separately so small slots keep square icons
after a header opens. The reader
and institution page wait until that choice is decoded and settled, then retain
it for the opening; a native image failure can try another source.

Author portraits have one client selection owner (`author-portrait-service.ts`)
shared by reader previews and Explorer. It preserves Wikimedia's identity and
license checks, then incorporates verified Worker results with source and usage
evidence. Uploaded portraits take precedence over provider images; a failed
image can fall back to another verified candidate. Joint OpenAlex/ORCID checks
settle before a new portrait appears. The reader also waits for decoding and
prepares the first three authors on Mac and six on the web at the hover photo
size and display pixel density. On Mac, opening either list loads the newly
visible profiles. An idle visible Mac card can decode already selected
cached portraits without requesting profile metadata or new sources. Visible
consumers revalidate uploads
after one minute and other portraits after five minutes; an expired upload is
hidden when its current permission cannot be checked. New external
sources are opt-in at the Worker: official ORCID API access mode and audited
profile/image hosts are required, with bounded fetches and shared quotas. The
upload route checks a production ORCID connection and an exclusive server-owned
claim; private ownership records are separate from public image responses.
Pending storage writes have a private cleanup record and the existing minute
cron drains due work every ten minutes. Revoked, unsettled cleanup records
retain only an opaque storage key after their owner identity is detached. The
Worker README owns the routes, activation, storage and revocation contract.

On Mac, `use-reader-institutions.ts` starts fetching images alongside the
paper. Only the first three named authors and first two institutions can
hold back the text. Their 300ms window starts when the reader opens
(`use-byline-images.ts`). Fetching the text and looking up missing author
identities count toward that time. The work lookup keeps its own 1.5 second
limit. Late images replace their placeholders independently after decoding.
An institution identified later can open its profile while its logo loads.
The web reader, papers without text and My version never wait for images. An image
answered earlier in the session does not hold a later opening while the
session's bounded caches still remember it: a portrait answer older than its
five minutes and a logo smaller than asked for are looked for again behind the
text, with the image already found left in place, and a record that could not
be read is not waited for twice. An upload past its minute is the exception,
since it is withdrawn until the author's permission is read again. Affiliations
written as text still resolve after the text is shown.


A leaf's own lane (`cs.LG`, `econ.EM`) also holds OpenAlex journal articles:
those of the topics or the journals and proceedings a labelled sample admitted
for that leaf ([topic lanes](scripts/README-openalex-leaf-topics.md),
[venue lanes](scripts/README-openalex-leaf-venues.md)). The leaf's readers get
them beside its preprints, under the same ranking. Such an article leaves its
area lane (below), so the readers of the area's other leaves no longer get it.

Area lanes (`area:<area>`) hold OpenAlex journal articles labeled with an area
rather than one of its leaves; Chemistry's also holds the ChemRxiv preprints
OpenAlex labels Chemistry. [paper-store.ts](worker/paper-store.ts) adds them
to the candidates of a request that asks for the area's leaves and no follows,
without reserving positions in a page. Open and closed access use the same
ranking rules. After embedding,
[leaf-filing.ts](worker/leaf-filing.ts) removes an article from its area lane
once a leaf of the area holds it; in an area with a calibrated rule, it also
files articles under the leaf their vectors match.
[The paper-store contract](worker/README.md#paper-store) gives the areas,
candidate limits and ranking rules.

[paper-store-service.ts](src/services/paper-store-service.ts) requests corpus
pages. Each page says which papers the reader has seen, as a Bloom filter, and
asks the Worker to pass over them: [paper-store.ts](worker/paper-store.ts)
walks the reader's kept ranking past the filter, so a reload is one request
however many pages the reader saw, and each later page goes on from where the
last walk stopped. The walk is kept for 2 hours after its last page, and the
main page a change of follows asks for goes on with it (`continues`), so
neither a shorter break nor a follow sends the main page's papers again. The
follows' page sends no `continues` and starts a new walk after a change of
follows.
[feed-pagination.ts](src/context/feed-pagination.ts) decides when a page the
feed cannot show goes one page on, and shows the page again when the reader
has seen their whole ranking.
[FeedContext](src/context/feed-context.tsx) combines their semantic signal
with the [recommendation engine](src/utils/recommendation-engine.ts), manages
interactions and preserves the unread queue. On Mac, a first screen with a full page of usable
main results appears before unfinished follows or exploration requests. Those
answers keep their existing deadlines and join the unread queue when they
arrive; the visible card, its lookahead and existing notable places stay fixed.
A short, empty or failed main result still waits for the optional sources. A reset
or account change discards answers belonging to the previous feed plan.
The feed records a card in the account's local viewed list after more than
100 ms of foreground visibility, without waiting for window close or card
unmount. Dwell and skip signals still report when the visit ends. A new visit
with no saved tab position restores only unread cards from the fifteen-minute
feed snapshot, retaining its page offsets and expiry. Reloading the same tab
or returning from the reader keeps its current card. Restoring unread cached
cards adds no corpus request; an exhausted cache uses the normal first load.
[feed-notable-cards.ts](src/context/feed-notable-cards.ts) gives an unseen
notable paper the corpus adds after a page one card in so many: each page
draws that share, between one in fifteen and one in three, from how the
account engages with For You's notable and other cards
([feed-temporal-lean.ts](src/context/feed-temporal-lean.ts)). The corpus
sends five notable papers at most, so a full page holds about one in five at
most on the first page and one in seven on a later one. The
[paper-store contract](worker/README.md#paper-store) says how they are chosen
and placed. Other feed modes and guest flows
still have live source callers; this diagram describes the corpus-backed path.
A custom feed reads the same corpus through `POST /store/papers`.
[custom-feeds-store.ts](src/services/custom-feeds-store.ts) keeps an account's
feeds, at most 8, in one document, `users/{uid}/settings/customFeeds`, which
[firestore.rules](firestore.rules) lets only its owner read or write.
On the Mac, [CustomFeedsProvider](src/context/custom-feeds-provider.tsx) restores
the last confirmed definitions from UID-scoped local storage before rendering
the toolbar, then revalidates with the Firestore listener. Sign-out removes
that snapshot; a late response from the ended session cannot restore it.
[corpusRequestOf](src/utils/custom-feeds.ts) turns a feed into its categories,
whole `areas` and follows (research topics, authors, journals and keywords), with
`order: 'daily'` for Newest first and `'relevance'` for Best match.
A keyword brings the papers that have it in the title or abstract. Newest first
places them by the day they reached the feed, and a paper from the keyword's
weekly list of best matches of any year by its publication date. Best match
follows that list's order, which is OpenAlex's relevance: the reader's likes
reorder only each ten of it, and the keyword takes turns with the feed's other
ingredients ([keyword lanes](worker/README.md#paper-store)).
[custom-feed-pages.ts](src/utils/custom-feed-pages.ts) builds it into an `exact`
request and
[useCustomFeedPapers](src/components/custom-feeds/use-custom-feed-papers.ts)
sends it: the Worker serves only those lanes and says which follows are still
loading. The list goes on while the answer's `more` is true, also past an empty
page, and ends when it is false; from a Worker that does not send `more`, a
page of fewer than 15 papers ends it
([feedPageOf](src/utils/custom-feed-pages.ts)). A feed opens on its top and
pages by number. A refresh, from the pill, the pull, the tab pressed again or
`Check again`, starts with the papers the reader has not seen, in the feed's
order. Seen are the papers viewed on a card in any feed that the account or
this browser still lists ([viewedPaperIds](src/context/feed-viewed-papers.ts);
the account keeps the last 500), and the ones gone through in the list being
refreshed, down to the card on screen (`passedPapers`); a paper viewed before
those counts as unseen again. Its
requests add `seen`, the filter Most recent sends, with those papers and what
the run already received. When the Worker has no unseen paper
left, the run goes on by number from the feed's top and lists no paper twice,
so the papers already seen follow the unseen ones. Those pages repeat the
unseen papers already listed, so the list asks for them one after another
until one adds a paper or the feed ends, about one request for every 15 papers
the walk listed. A refresh that finds none
unseen shows the feed from its top with one request, and a toast says so
([askFeedPage](src/utils/custom-feed-pages.ts)). Like For you, the feed leaves out
retracted papers and the types `isFeedPublication` rejects, and they still
count toward their page. [CustomFeedPage](src/components/custom-feeds/custom-feed-page.tsx)
hands the papers from useCustomFeedPapers to the shared
[FeedContainer](src/components/feed/feed-container.tsx) as its source. FeedContext supplies the reader's liked examples, Not interested
papers and, for a refresh, the papers they viewed; it does not score the feed's papers.
Most recent, at `/recent`, sends For You's main request with `order: 'daily'`
and no notable papers, follows or exploration
([recent-feed-pages.ts](src/utils/recent-feed-pages.ts)).
[useRecentFeedPapers](src/components/recent/use-recent-feed-papers.ts) takes
the reader's interest groups, Not interested papers and exclusions from
FeedContext's `getInterestRunSignals` when a run starts. Each page's filter
holds the papers the reader viewed on a card in any feed
([viewedPaperIds](src/context/feed-viewed-papers.ts)), not the papers For You
only loaded, and every paper the run already received. Each page also names
its run with an id the run draws when it starts (`walk`), so the Worker keeps
a walk of the daily order for each run: a run in another tab of the same
reader does not move this one on. The id lives only in the tab's memory, with
the run: paging, a return from a paper and Show older papers keep it; a press
on the tab, Check again, a reload and new topics or another account start a
new run with a new id. From a Worker that
skips seen papers, the list ends when an answer brings a paper the filter held
or brings no papers; a short page does not end it, because the Worker can drop
a paper between walking the order and reading its rows. From a Worker that does
not skip seen papers, a page shorter than 15 ends it. Its pages
are kept for the session and forgotten at sign-out
([account-session.ts](src/context/account-session.ts)). When the page opens
with no kept pages for its account and topics, as after a reload, the list
opens on its first card rather than on the card remembered for the tab. Most
recent and custom feeds page through [useCorpusFeedPages](src/hooks/use-corpus-feed-pages.ts);
pressing either tab again asks its page for a new run through `requestRefresh`
with the tab's key. Like a custom feed, Most recent leaves out a paper no feed
shows (`isFeedPublication`), which the Worker can still serve from a ranking it
kept, and goes on past it. While either list shows nothing it asks for at most
three more pages by itself; then, while it has more, its empty state offers the
next pages instead of saying it is empty or caught up.
[paper-search-service.ts](src/services/paper-search-service.ts) separately merges
live OpenAlex, arXiv and OpenReview results and applies search relevance.

Missing scientific metadata stays unknown; normalization must preserve its
provenance. See [the paper contract guidance](CONTRIBUTING.md#typescript-and-runtime-checks)
and [frontend decisions](src/AGENTS.md#scientific-data-and-recommendations).

## Documentation owners

The author of a behavior change updates its affected documentation in the same
PR. The code reviewer checks the claims against the implementation. Each topic
has one primary document; other pages should link to it.

| Topic | Primary source |
| --- | --- |
| Product overview and quick start | [README.md](README.md) |
| Runtime boundaries and architecture navigation | This page |
| Setup, TypeScript, checks and documentation workflow | [CONTRIBUTING.md](CONTRIBUTING.md) |
| Worker API, providers, persistence and deployment | [worker/README.md](worker/README.md) |
| Scopus egress | [proxy/README.md](proxy/README.md) |
| UI tokens, components and interaction patterns | [design.md](design.md) |
| Security reporting and credentials | [SECURITY.md](SECURITY.md) |
| Firestore rules testing | [tests/README.md](tests/README.md) |
| Manual diagnostic procedures | [scripts/diagnostics/README.md](scripts/diagnostics/README.md) |
| Constraints for repository changes | [AGENTS.md](AGENTS.md), [frontend decisions](src/AGENTS.md), [Worker decisions](worker/AGENTS.md) |

Historical investigations and superseded implementations can be recovered from
Git history; they do not establish current behavior. Vendored skills under
`.agents/skills/impeccable/` describe their upstream workflows, not PaperTok's
architecture.

When an architecturally significant decision needs its own record, use a short
Markdown document with context, decision, consequences and status. Link it from
the affected primary document. Mark a reversed decision as superseded and link
its replacement; keep the current behavior in the primary document.

## Keeping this map accurate

Update a diagram when a runtime boundary, owner or data flow changes. Link its
source files in the accompanying prose so a reviewer can verify each claim.
Keep provider versions, quotas and command inventories in their existing owners.
See [documentation maintenance](CONTRIBUTING.md#documentation-maintenance) for
the PR evidence and automated checks.
