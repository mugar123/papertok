# PaperTok architecture

Start here to find the current implementation and its documentation. This page
describes boundaries and data flow; the linked owners hold contracts, commands
and configuration details.

## Runtime boundaries

```mermaid
flowchart TD
    Reader["Reader / browser"]
    Agents["MCP clients · AI assistants"]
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

    Reader --> Web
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
    class Reader,Agents,Web client
    class Worker,Egress,Rules server
    class Firestore,State,Corpus storage
    class Auth,Providers,Scopus external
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
  lifecycle. User data reaches Firestore through the browser SDK and REST
  services, with authorization enforced by [firestore.rules](firestore.rules).
  List and favorite paper metadata is cached per Firebase UID in localStorage,
  bounded to 1 MiB and removed at sign-out. The lists screen reads it synchronously
  through `readListPapers`; new metadata uses the existing copy merge rules before
  persisting. Classification versions are checked on restore. List membership,
  notes and reading state are not part of this cache. Missing classifications
  use provider recovery after the saved-document read answers, including when
  no saved document exists and when the answer lands after the read's deadline.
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
  email delivery reservations and rewrite sessions. The per-account
  [email subscription store](worker/email-subscription-store.ts) holds
  digest reminder consent and the last signed-in visit hour, which is used
  for 30 days and then deleted by its alarm or the object's next access. See the [digest reminder contract](worker/README.md#digest-reminder-consent-and-visits).
  It is also the record of a subscription the welcome opt-in starts, in both
  deploy phases; KV holds only that subscription's two indexes
  ([contract](worker/README.md#account-and-integration-routes)).
  KV holds notification state,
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
interactions and preserves the unread queue.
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
with the tab's key. The Worker drops a paper no feed shows
(`isFeedPublication`) when it builds cards, kept rankings included; like a
custom feed, Most recent also leaves such a paper out as a second check, and
goes on past it. While either list shows nothing it asks for at most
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
