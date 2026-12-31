# PaperTok Worker API

This Cloudflare Worker protects provider keys and serves scientific queries, AI, account, institution, notification and share routes.

## Source structure

Wrangler loads `worker/instrumentation.ts`, which reports errors from the Worker, its three bound Durable Object classes and the harvest Workflow to PostHog. The request and schedule implementation stays in `worker/index.ts`. It delegates HTTP requests to `handleRequest(request, env)` in `router.ts`, logs one line for every 429 and 5xx answer (see [Logs](#logs)) and runs each cron of `wrangler.toml` by its expression: `*/20 7-13 * * *` runs the email schedule, `30 2 * * *` starts the paper harvest and deletes expired author save receipts (see [Author save collection](#author-save-collection)), and `* * * * *` pings the paper store (see [Paper store](#paper-store)) and, every tenth minute when portrait uploads are configured, clears unfinished portrait uploads (see [Author portraits](#author-portraits)), and in each hour's last minute opens the next hour's feed quota ledger object (see [Paper store](#paper-store)). Any other expression runs the email schedule.

- `router.ts` owns dispatch order, the Origin checks for the feature and health routes (`/health` and `/notifications/unsubscribe` have none), Firebase identity for `PROTECTED_PROVIDER_PATHS`, institution access and `/ai/quota`, a GET-only check for every route after the AI POST routes, and error responses. Most feature handlers check their own methods.
- Provider handlers refuse a disallowed Origin themselves. A request without an Origin passes, except on `/pdf`, which requires one. The `/sources/*` handlers check through `sourceRequestContext` in `provider-runtime.ts`. `/share/*` has no Origin check because it serves crawlers.
- `http.ts` owns JSON responses, allowed Origins and CORS headers.
- `provider-runtime.ts` owns canonical cache keys, provider quota reservations and refunds, the shared OpenAlex budget with its tiers, the harvest's share, observed ceiling and report, the Semantic Scholar beat, the default upstream deadlines and `fetchWithDeadline`.
- `arxiv-api.ts` owns the arXiv beat (`takeArxivSeat`, kept through `upstream-pace.ts`), which `share-route.ts` and the email digest also take (a request the router hands to `/arxiv` takes only every other seat, the digest only the others), and `share-route.ts` reserves its own `share:` ceilings in the request-quota ledger. arXiv, share, the PDF proxy, the citation graph and paper figures set their own deadlines; the PDF proxy and paper figures fetch with their own timers instead of `fetchWithDeadline`.
- `openalex-api.ts`, `citation-graph.ts`, `open-access.ts`, `arxiv-api.ts`, `pdf-proxy.ts`, `semantic-scholar.ts`, `scopus-api.ts`, `physics-api.ts` and `share-route.ts` own their provider handlers; `open-review-api.ts` owns OpenReview's sign-in and the lookup of one note by id. Small source handlers are in `source-api.ts`; health responses are in `health-api.ts`. `openalex-api.ts` also decides which budget tier a relayed request spends, and gives the paper harvest its own entry to the relay (`handleHarvestOpenAlex`).
- The paper corpus (see [Paper store](#paper-store)): `paper-store.ts` owns its rows, lanes, vectors and ranking; `paper-sources.ts` harvests each source by calling the provider handlers above in-process; `paper-enrichment.ts` enriches stored papers; `paper-quality.ts` stores their nightly quality signals; `paper-harvest.ts` runs them as a Workflow; `paper-feed.ts` owns the reader routes.
- `mcp-server.ts` owns the MCP server at `/mcp` (see [MCP server](#mcp-server)); its tools call the provider handlers above in-process, and its account tools read the caller's own lists and feeds through `firestore-admin.ts`. `agent-token.ts` owns the agent token an account's caller presents there and `POST /mcp/token`, which mints it.
- Existing feature modules own AI, accounts, institutions, notifications, lists and ledgers.

Provider modules use the shared runtime and HTTP helpers. `http.ts` imports nothing; `provider-runtime.ts` imports `http.ts`, the request-quota ledger and `upstream-pace.ts`. Neither imports the router or a provider module. OpenAlex relay, graph and share requests reserve against the same budget in `provider-runtime.ts`.

## Error monitoring

Set the Cloudflare secret `POSTHOG_PROJECT_TOKEN` to PostHog's public project
token, the same one the frontend uses. An absent token disables reporting, so
local runs report nothing unless `.dev.vars` sets it.

`npm run worker:deploy` uploads the Worker's source maps to PostHog EU project
306340 (PaperTok, Default), then deploys. It takes PostHog credentials from one
of two places:

- The environment, for CI and for the ignored `.env.posthog-cli`:
  `POSTHOG_CLI_API_KEY` (a personal API key with error tracking write access)
  and `POSTHOG_CLI_PROJECT_ID=306340`. Once either variable is set, even to an
  empty value, or `CI` holds any value other than empty or `false`, the login
  is not used: both must be non-empty, with the project ID 306340, or the
  command stops before it runs anything.
- The login, on a maintainer's machine with neither variable set: the session
  `npx posthog-cli login` stored after you choose EU. On the authorization
  page, choose the "Error tracking" preset, not the default "Agent CLI" one.
  The script never reads the stored file; posthog-cli does.

For `POSTHOG_CLI_DRY_RUN`, only unset, empty or `false` is accepted; the
command refuses to start with any other value. It also refuses when
`POSTHOG_CLI_TOKEN`, `POSTHOG_CLI_ENV_ID`, `POSTHOG_CLI_DOTENV_FILE` or
`POSTHOG_HOME` is set, even to an empty value, because posthog-cli can take
credentials from each of them.
An empty `POSTHOG_CLI_DRY_RUN`, `POSTHOG_CLIENT_RATE_LIMIT`,
`POSTHOG_RELEASE_MODE` or `POSTHOG_CLI_SOURCEMAP_UPLOAD_CONCURRENCY` is left out
of the posthog-cli calls, because posthog-cli rejects an empty value and exits
before running its command. When `POSTHOG_CLIENT_RATE_LIMIT`,
`POSTHOG_RELEASE_MODE` or `POSTHOG_CLI_SOURCEMAP_UPLOAD_CONCURRENCY` holds
another value posthog-cli rejects, the credential check in step 2 fails and
names which of the four variables above are set, without their values.
`POSTHOG_CLI_HOST` has no effect: every call that reaches PostHog passes
`--host https://eu.i.posthog.com`.

The command then runs these steps. A failed step or check stops it, and no
later step runs:

1. `posthog-cli --version` must print `posthog-cli 0.18.12`. The checks below
   read the log lines and file markers of that version. After a CLI upgrade the
   command stops here until `scripts/deploy-worker.ts` has been checked against
   the new version and its `posthogCliVersion` updated.
2. The credential check runs `posthog-cli sourcemap upload --stdin` with its
   input closed from the start, so it gets no folder, and with only the CLI's
   authentication log enabled. It is not the upload of the Worker's maps in
   step 5, and it uploads nothing: with no folder, the CLI loads its
   credentials, reports "nothing to upload" and returns before it resolves a
   release or calls the PostHog API. The script prints none of its output and
   goes on only if the run exits 0 and its log names the expected source and
   project 306340. A missing line, or a line in another format, stops the
   command.
   When posthog-cli succeeds here, it sends nothing. When it fails after reading
   its options, for example because no login session exists, it sends one error
   event to PostHog's own telemetry for the CLI, hosted at `us.i.posthog.com`
   whatever `--host` says, not to project 306340. Among other fields, the event
   holds the command, an error category, its fingerprint and the depth of the
   error chain, the CLI and client library versions, the operating system with
   its version and the architecture, whether `CI` is set, whether the CLI's
   output is a terminal, an ID made for that run, the project ID if one was
   already loaded, and the CLI's stack trace. The stack trace includes the file
   paths of the posthog-cli binary under this checkout's `node_modules` and of
   the system libraries on that trace. PostHog also records the location it
   derives from the machine's IP address, as it does for the events posthog-cli
   sends during inject and upload. The event never holds the key or the path of
   the credentials file.
3. It bundles the Worker into a new, empty folder of its own,
   `.wrangler/posthog-worker-` followed by random characters, so another
   deploy from the same checkout cannot replace or delete this run's bundle.
   posthog-cli then resolves the release in PostHog and writes a PostHog chunk
   ID into each script and its source map. This run goes through the gate
   described below. The command removes that folder when it ends, whether it
   deployed or stopped; a command killed before then leaves it behind, and it
   can be deleted. If the removal fails, as when another program on Windows
   holds one of its files open, the command names the folder and keeps the
   exit code of its steps.
4. Every script in that folder must have its source map with the same chunk ID,
   every map must belong to a script, and `instrumentation.js` must be one of
   them.
5. The upload of the bundle's maps, under the current Git commit as release,
   also through the gate. Its log is printed as written, except the credential
   line. posthog-cli exits 0 even when it finds nothing to upload, so the upload
   must also report `Found N chunks to upload` with N equal to the scripts
   checked in step 4, and no "nothing to upload" warning. It must then log
   `Upload summary: X chunk(s) uploaded, Y skipped (Z already present, W too
   large)` where X + Z equals that count: a chunk too large or with an empty map
   is not uploaded, and the npm launcher exits 0 when a signal kills the
   posthog-cli binary before the summary.
6. It deploys that bundle without rebundling.

Arguments given after `npm run worker:deploy --`, such as `--tag`, are passed
to wrangler in steps 3 and 6, ahead of the command's own `--dry-run --outdir`
and `--no-bundle --config wrangler.toml`. Wrangler keeps the last value given
for `--dry-run` or `--bundle`, however it is spelled, so no argument can make
step 3 publish or step 6 bundle again. It refuses a second `--outdir` in step
3; a `--config` is refused only in step 6, after the upload, because step 3
passes none of its own. The command refuses a further `--` among those
arguments before step 1, because wrangler reads nothing after it as an option,
the command's own flags included.

Each posthog-cli process reads the login once, when it starts, so a login to
another project after step 2 would reach steps 3 and 5. The gate keeps such a
run from sending anything to that project. The command starts posthog-cli with
`--stdin` and no folder. posthog-cli 0.18.12 loads its credentials, logs their
source and project, then reads folder paths from its input until the input
ends; it makes no request to the project its credentials name before that. The
command writes the bundle folder to that input only after the log line names
the expected source (the login, or the two variables) and project 306340. In
every other case it closes the input without a folder and stops: another source
or project, a line in another format, two credential lines at once, no line
within 20 seconds, or a process that exits first. A credential line logged
after the folder was given stops the command once that run ends. With no
folder, inject exits 1 with "no source files found" and upload exits 0 with
"nothing to upload", and neither makes a request to that project. The command
does not kill posthog-cli for a mismatch. A run that logs no line within 20
seconds and has not exited 15 seconds after its input was closed is killed. The
login's credential line holds the path of its file, so no credential line is
printed.

For these two runs the command sets `RUST_LOG` to
`info,posthog_cli::utils::auth=debug`, whatever value you set, so the gate gets
its line and step 5 gets the info lines it checks. Both runs also pass
`--release-mode event`, so `POSTHOG_RELEASE_MODE` cannot change the mode.

The gate has limits:

- It relies on the order posthog-cli 0.18.12 follows internally, read from its
  source code, not on a guarantee from PostHog. That order has to be checked
  again before `posthogCliVersion` changes.
- posthog-cli sends its own telemetry to PostHog's CLI project, described in
  step 2, not to 306340. Inject queues a usage event before it reads its input,
  and a refused inject reports its error. Both carry the project ID that run
  loaded and can leave even when the gate refuses. Once the gate gives it the
  folder, the upload in step 5 sends a start event with the file count and
  total bytes, and a finish event that adds the duration, the uploaded and
  skipped counts and whether it succeeded. When the upload fails, the finish
  event holds the CLI's full error text, and the upload also reports its error
  as in step 2. A switch to the standard S3 upload endpoint sends one more
  event.
- Killing the command or the npm launcher can leave the posthog-cli binary
  running. Its input then closes, so if it had not received the folder yet, it
  exits without a request to a project.

Source maps are required; this procedure cannot deploy without them.
`npm run worker:deploy:dry-run` packages only and uploads nothing.

Reporting captures exceptions that escape a request, schedule, Durable Object
call or Workflow run, failures the router, rewrites and scheduled delivery catch
and report, and 5xx responses without a reported exception. Expected 4xx failures
are excluded. `src/utils/error-telemetry.ts` reduces each report to the error
type, code locations, release and allowlisted operation, status and email-limit labels, so messages,
requests, user data, paper content and source lines are never sent. Reports have
no person profile and no GeoIP lookup. Backend reporting does not depend on the
browser's analytics choice. PostHog sends no alerts until they are set up in its
error tracking settings; this repository does not configure them.

## Feed load analytics

With browser usage analytics enabled, the For You feed sends `feed_load_started`
and `feed_load_result` for each accepted `loadPapers` attempt. Calls refused by the
in-flight or profile-readiness guards send nothing. Restoring a saved feed is not
an attempt. Following, Similar papers and the guest demo are not covered.

- `load_type`: `initial` for the cold preferences load, `refresh` for replacing
  loads (including the error screen's Try again, mode, follow or interest
  changes), `load_more` for additional pages (including the feed tail's Try
  again). Retries and skipped-page continuations keep that load type.
- `attempt`: `original`, `automatic_retry`, `manual_retry`, or `continuation` when a
  page had no showable paper. A short page's subsequent fill is a new `load_more` attempt.
  `automatic_retry` marks the automatic retry of a failed `initial` or `refresh`
  load, and each `load_more` the feed sends by itself once a pause has passed
  after a failed load with papers on screen: a failed next page, and also a
  failed refresh that kept the papers. A next page the reader asks for again,
  by scrolling back to the end or with the tail's Try again, is `original`.
  `manual_retry` marks a refresh the reader started with the error screen's Try
  again or the empty screen's Check again. Explore again, pull-to-refresh, the
  refresh pill, mode, follow and interest changes stay `original`.
- `first_screen`: whether this attempt uses the empty-list first-screen policy;
  a first-screen timeout's automatic retry uses the shorter deadline.
- `duration_ms`: monotonic elapsed time from the accepted attempt before requests
  start until its page is prepared, fails, continues to another page, or is
  superseded. It includes token acquisition, optional-source waits and ranking;
  it excludes profile bootstrap, retry pauses, React painting and the refresh
  spinner's minimum delay. Time spent with the tab in the background is included.
- `result`: `success`, `empty`, `error`, `continued`, or `superseded`. An empty
  first page is `empty`, with `reason: empty`. A successful or empty attempt has
  `degraded: true` if the main source failed but another source or carried page
  allowed the load to finish. Failures reuse `app_error`'s allowlisted `reason`,
  `status` and `error_code`; no error message is sent.
- `client_release`: Vercel's `VERCEL_GIT_COMMIT_SHA`, embedded by Vite. It is absent
  when that build variable is unavailable, including normal local development.
- `worker_version`: the main `/store/papers` response's
  `x-papertok-worker-version` header, including HTTP refusals. It is Cloudflare's
  version UUID, not the web commit. Older Workers, token failures and requests
  that time out before headers leave it absent; it is never copied from another
  attempt or inferred from the web release.

The Worker exposes that header to allowed browser origins on handled POST
`/store/papers` responses. No request or response body changes, extra provider
calls or migrations are needed. Either deployment order works; the server
version appears only when both sides support the header.

Use result events for attempt duration percentiles, split by load type, attempt,
result and release. For an attempt error rate, divide `error` results by
`success` + `empty` + `error`; report empty, continued and superseded counts
separately. This measures attempts, not the chance that a reader eventually sees
cards after retries. Do not add legacy `app_error` events to this numerator.
Start and result events have no shared attempt identifier. A closed tab can
leave only a start; an account change discards late results so they cannot be
attributed to the next account. Reporting is best effort and obeys the existing
analytics preference; these events are not a complete server request log.

## Local testing

From the repository root, install dependencies with `npm ci`. Run the Worker with `npx wrangler dev --local --port 8787`; university verification also needs `--local-upstream localhost:8787` (see `POST /institution/verification` below). Local provider credentials belong in the untracked root `.dev.vars` file; never put them in `VITE_*` variables. Local mode emulates KV and Durable Objects, but provider requests still reach live services and can consume quota. The email sender comes from `RESEND_FROM_EMAIL` in `wrangler.toml`, so a real `RESEND_API_KEY` in `.dev.vars` is enough for a local Worker to send real email from the production address against the real Resend quota; set `RESEND_FROM_EMAIL` in `.dev.vars` to use another sender. `--local` also turns off remote bindings, so the Workers AI binding cannot reach Cloudflare: the PDF-to-text conversion for NaN and Claude rewrites fails, and the model is handed the PDF itself (about 45 s to the first token on NaN). To test the conversion, run `npx wrangler login` and then `npx wrangler dev --port 8787` without `--local`. Wrangler then runs the AI binding on the Cloudflare account and warns that this may incur usage charges.

For the frontend, copy `.env.example` to `.env.local` and run `npm run dev -- --port 5173` in another terminal. The example points both API variables to `http://localhost:8787`. Firebase web configuration is already in `src/services/firebase.ts`; signing in uses the configured Firebase project.

To use the app with made-up accounts instead of real Google or GitHub sign-in, run `npm run dev:emulators` instead of `npm run dev` (`PORT=5174 npm run dev:emulators` picks another port). It starts the Firebase Auth and Firestore emulators, which need firebase-tools on `PATH` and Java 21 or later (see [`tests/README.md`](../tests/README.md)), and runs Vite in `emulators` mode against them. The app then signs in as `tester@example.com` whenever a page loads with nobody signed in. A new account starts at onboarding. Add `?as=<name>` to any URL, for example `http://localhost:5173/feed?as=alice`, to switch to `<name>@example.com`; the same name always reopens the same account. Guest screens show only between logging out and the next page load, so test them with `npm run dev`. Accounts and Firestore documents stay on this machine and are saved to the untracked `.firebase-emulators/` directory when you stop the command with Ctrl+C. The Worker still checks tokens against the real Firebase project, so routes that require a signed-in user answer 401 for emulator accounts: AI summaries, passage explanations, related papers, the corpus feed, the citation graph, the CORE, physics and Scopus sources, institution access, public lists, notifications and account deletion.

Run the entry-point and routing tests without credentials or live provider calls:

```bash
node --test worker/index.test.ts worker/router.test.ts
```

Before opening a PR, run `npm run check`. It includes the secret scan, lint, knip, TypeScript checks, Node tests, frontend build and Worker dry-run. The build needs the API variables from `.env.local`. A dry-run packages the Worker without deploying it.

### Paper store

The harvest's persisted steps are retry boundaries, not guaranteed new Worker
invocations. CPU can accumulate across category ingestion, enrichment and
embedding until the invocation yields. `wrangler.toml` sets a 300-second active
CPU ceiling, Cloudflare's maximum, instead of its 30-second default. The full
harvest first needed more than 60 seconds across two exhausted invocations.
At 120 seconds, from 2026-11-29 to 2026-12-05, the nightly run's first
invocation was stopped at the ceiling on five of seven nights (Cloudflare's
`exceededResources`) and yielded at 109-118 seconds on the other two. Its
second invocation used 6-45 seconds. A stop cuts short the step in progress,
which the Workflow retries after waits that start at one minute and double. At
300 seconds no invocation is expected to reach the ceiling: a night's two
invocations together used at most about 165 seconds (the first stopped at 120). Where a run
moves to a new invocation is still decided by its waits, not its CPU (below).
Fewer stops also mean that more of a run can share one invocation's
subrequests, so watch `subrequests` in the first nights' analytics against the
estimate below. If the harvest grows past the ceiling, find the steps that spend
the CPU rather than raise it. This is a script-wide ceiling, covering HTTP
invocations, the Durable Objects and the crons: a runaway request can consume
more billable CPU before termination, and a CPU loop in the single-threaded
`RequestQuotaLedger` would hold it, and every route its quotas guard, for up to
5 minutes. Workers Paid includes 30 million CPU milliseconds a month. The Worker
used 1,215 CPU-seconds that week, about 5.3 million milliseconds a month at that
pace. Provider budgets,
page allowances and retry counts remain separately bounded. Network and storage
waits do not consume active CPU; the step's wall-clock timeout is a different
limit. See [Cloudflare's Workflow CPU limit](https://developers.cloudflare.com/workflows/reference/limits/#increasing-workflow-cpu-limits).

Subrequests accumulate the same way: fetches, D1 calls (a batch is one), Workers
AI calls, the quota ledger's Durable Object and the cache all count against one
invocation's `limits.subrequests`, 10,000 by default on Workers Paid. The
Workflows engine waits out a step's retry delay or a `step.sleep` inside the
invocation and moves the run to a new one only after a wait longer than its
5-minute grace period, so a short sleep does not reset the count. On 2026-10-25
the first by-year run (`28b164cf`) reached the default after its lane phases,
about 6,000 subrequests, and 38 enrichment batches of about 100 each (step 5):
the `embed enriched 37:256` step failed at once on its first attempt and on the
retries at 1, 2 and 4 minutes, all in the same invocation, and ran on the fifth
attempt, after 8 minutes, in a fresh one, a 16-minute stall. The 84 batches,
372 backfill steps and 500 eviction steps that followed shared the fresh
invocation without reaching the default again. `wrangler.toml` sets the limit
to 100,000. The longest run is estimated at **86,455 subrequests** for the measured
corpus. A [harvest test](paper-harvest.test.ts) checks that 150 enrichment batches
with typical DOIs, including their embedding steps, fit within half the configured
subrequest limit. The earlier estimate of 66,000 includes 150 enrichment batches, every
notable lane on the same night, 400 followed lanes, full PubMed backfill and
eviction. Allow up to 12,000 more for the harvest's 4,000 daily OpenAlex misses:
two shared-cache calls and a ledger write when OpenAlex reports its balance
(step 5). The 2,500 billed author lookups come out of that same allowance.
For the measured 258,703 recent papers, quality reads 518 pages per pass. Allow six D1 calls
per page across author discovery and scoring (3,108). Each stored author batch adds
a D1 write and each refresh step adds a D1 selection. Allow 5,000 calls for
2,500 billed batches if all are refreshes. Pruning 693,790 author rows
in batches of 2,000 would add 347 calls. Corpus size, cache hits and retries
affect the actual total.
Subrequests are not billed themselves; each provider's calls stay bounded by
their budgets.

Workflow steps have a separate limit. On 2026-11-23, Cloudflare listed 10,000
steps per instance by default on Workers Paid, configurable up to 25,000.
`step.sleep` does not count. The production harvests on November 21, 22 and 23,
2026 took 2,311, 1,953 and 1,930 steps respectively, counted with
`wrangler workflows instances describe`. [Cloudflare Workflows limits](https://developers.cloudflare.com/workflows/reference/limits/)

For those 258,703 papers, author discovery and scoring take 518 steps each.
Each pass reads 517 pages of 500 papers and a final page of 203. Refresh reads up to 100 authors per step. With all 2,500 units
available for refresh and no relay cache hits, allow up to 2,500 billed steps
and one final empty or refused step. Cache hits can add steps without spending
units. Each prune step deletes up to 2,000 expired rows from each table and
repeats if either deletion fills its batch. With one prune step, the largest
of those three runs would reach 5,849 steps (2,311 + 518 + 518 + 2,501 + 1).
A short rate limit can add up to three author steps to retry a page.
If the run reaches its step limit during quality, only the remaining quality
work is interrupted. Embedding, backfill, eviction and leaf filing have already run.

The paper store's placement. D1 keeps `papertok-paper-store` in Western Europe
(WEUR) with read replication off, so every D1 call is a round trip from the
location the fetch handler runs in. A first `/store/papers` page makes several
of them in sequence. On 2026-10-27 Cloudflare's analytics showed many
invocations ending `clientDisconnected` at 3.4-3.5 s, the app's 3.5 s deadline
(since ENG-116 the feed's requests of a load that fills a list with no cards
shown wait 10 s, and every other `/store/papers` request 3.5 s, including a
refresh over shown cards and the automatic retry of a first screen that timed
out: `src/services/paper-store-service.ts`),
while CPU stayed at 2-7 ms (p50), and one failing minute ran about 40 D1 queries
that took about 0.9 s of D1 time in all: the rest was waiting. `wrangler.toml`
sets `[placement] region = "aws:eu-central-1"`, so the fetch handler runs near
Frankfurt, next to the I/O it waits on, rather than at the reader's location.
Cloudflare picks the data center with the lowest latency to that region and may
change it for maintenance or network changes, so the city is not fixed.
Smart Placement (`mode = "smart"`, deployed on 2026-10-27) never moved it: eight
hours later every response still read `cf-placement: local-LAX`. Its status in
the dashboard was not read; it probably lacked the steady traffic from several
locations it needs. An explicit region has no analysis, no 1% baseline and no
revert-if-slower, so Pablo chose it on 2026-10-28. It applies per Worker, not per
route. Outside Europe every route pays the hop from the reader to Frankfurt: the
provider relays, the AI routes (`/ai/rewrite`, `/ai/annotate`, `/ai/translate-paper`), share pages and
preflights as well as the feed. The relays to providers hosted in the US (arXiv,
OpenAlex, Crossref, Semantic Scholar, NCBI, ADS, Unpaywall, Resend) also pay a
round trip from Frankfurt on every upstream call, so routes that call in
sequence, such as `/sources/pubmed`, `/access` and the `/institution/services`
probes, pay it several times, against unchanged deadlines. Unlike Smart
Placement, a region never reverts a slower placement. It does not move the
crons, the nightly harvest they start or Durable Objects that already exist. An
object is created near the code that first calls `get()`, so objects the fetch
handler creates from now on, such as each `/ai/rewrite` session, are created
near Frankfurt. Likewise, the harvest Workflow runs that `/store/papers` starts
for newly followed lanes are created from Frankfurt; where Cloudflare then runs
their steps was not checked. The Cache API is per location, so after the first placed deploy the
readers' kept rankings are not found once (`Feed walk has no kept order to go on
with`). To check it, look at `cf-placement` on any response, for example
`curl -s -D - -o /dev/null https://api.papertok.app/health`. `remote-XXX` means
the request was forwarded to the placed data center, `FRA` on 2026-10-28; Cloudflare
may choose another one near the region. `local-XXX` means the request ran where it
entered: expected for a request entering near Frankfurt, but repeated for readers far
away it suggests placement is not applied. A code other than `FRA` alone proves
neither. Per-address limits
(`worker/caller-quota.ts`) read `CF-Connecting-IP`. After a placement change,
check that the routes they protect still answer: with a missing or invalid
header the provider relays, `/openalex` and `/pdf` answer 503, and share pages
skip the lookup.
The quota ledger's objects are asked for in WEUR too (`locationHint: 'weur'` in
`worker/request-quota-ledger.ts`). Most periods are a new object every UTC
minute, hour or day, created near the first caller of that period and never
moved. With the region, the fetch handler already runs in Frankfurt, so the
hint matters for objects first opened outside the fetch handler, by the crons
or by harvest Workflow runs, and keeps the ledger in WEUR if placement changes. Cloudflare reads the hint only when it creates an object, as a best
effort: objects created before the deploy, such as Semantic Scholar's pace
object, stay where they are. The arXiv beat moved to a new object,
`arxiv-v2:pace` (ENG-184), because each call has only 250 ms for the ledger's
round trip; a seat dropped past it logs `Paced seat dropped past its window`
with the round trip. Minute, hour and day objects are created in WEUR as
their periods start. Reservations stay one transaction in one object per period.

The paper store's ping (ENG-116). From 2026-10-28 to 2026-10-30, about 61 hours,
store requests passed sign-in and the quota ledger and then waited 16-33 s
before D1 ran any query, 8 times; once D1 started, every waiting request ended
within 1-3 s. 6 of the 8 came after D1 had run nothing for 30 minutes or more.
What waits is on Cloudflare's side and not visible to us. The `* * * * *` cron
(`PAPER_STORE_PING_CRON` and `pingPaperStore` in `worker/paper-store.ts`) reads
one row of `works` every minute, so one query a minute reaches D1. That tests
the idle explanation; it does not prove idle was the cause. With read
replication off, every query of the store, the ping included, runs on the
database's primary in WEUR. SQLite answers `SELECT 1` without reading the
database, so the ping reads a row, which also reads a page of the table. It
costs about 1,440 Worker invocations and 1,440 rows read a day, against about
1,500 invocations a day of other traffic at the end of October 2026: a small
share of the requests and D1 rows read that either Workers plan includes. The
cron runs where Cloudflare runs crons, not in the placement above, so it does
not use the placed fetch handler's own path to D1: a hold on that path would go
on. A ping that takes more than 2 s writes one `slow_paper_store_ping` line with
its `totalMs` (see [Logs](#logs)), so the line also times a hold that still
happens; a faster ping writes nothing. A ping that fails fails its cron run,
which error tracking reports (see [Error monitoring](#error-monitoring)).
Holds that go on show in Workers Logs as `slow_paper_store_ping` lines and as
`slow_feed_request` lines with `totalMs` above 10 s, and in PostHog as
`app_error` events with `kind = feed_load_failed`, which also counts offline
readers, refused tokens and rejected requests, so count only `reason = timeout`
(a hold of 16-33 s reaches the client as that reason). Before the cron,
Cloudflare's analytics showed about 3 holds a day. Compare the week after with
the same Cloudflare analytics query that gave that figure, not with the other
signals, which did not exist or were not counted that way before. Holds that
continue at that rate suggest idle is not their cause, and the cron can be
removed (in the order above); a quiet week alone does not prove it was.

Removing the ping, by deleting it or by rolling back past it. Remove the
`* * * * *` trigger first (from `wrangler.toml` and from the account's schedules;
the PUT body of [Checking the schedules](#checking-the-schedules) must leave that
cron out), read the schedules to confirm it is gone, wait for Cloudflare to
propagate the removal (up to 15 minutes), and only then deploy code without the
ping: older code, or a change that deletes `PAPER_STORE_PING_CRON` and
`pingPaperStore`. Code without the ping treats an unknown cron as the email
schedule, so a trigger that is still registered would run it every minute.

The For You feed reads one paper corpus instead of each source per reader and page. `worker/paper-store.ts` keeps it in D1 (`PAPER_STORE`, database `papertok-paper-store`): one row per paper in the app's `Paper` contract, the identifiers it is known by (`PaperBuilder.identityKeys`), the lanes it can be asked for under, and an int8 vector from Workers AI (`@cf/qwen/qwen3-embedding-0.6b`): the leading 256 of the model's 1,024 dimensions, which it is trained to make an embedding of their own (migration 0004 cut the vectors stored before). A row carries neither `openAlex`, the enrichment's copy of OpenAlex's answer, whose fields the app reads are already merged into the paper, nor `summary`, which repeats `abstract` (`storedPaper`). Enrichment's `rewriteWorks` compares rows in that stored form, so an enrichment that changes nothing leaves the stored paper unwritten. A row an earlier Worker stored keeps both until its next ingest or enrichment rewrites it. The app's library copies, interaction excerpts and RIS export read `abstract` when a paper has no `summary`; an older bundle reads only `summary`, so publish the frontend before deploying the Worker that stops storing `summary`.

A lane is one of the app's categories (`cs.LG`, `bio.gen`, `mech.fluid`), a followed entity (`author:A…`, `institution:I…`, `topic:T…`, `concept:C…`, `source:S…` for a journal, `query:<text>`, `author-name:<name>`, `project:<funder>|<id>`), the working-paper series (`series:working-papers`) or an area's journal articles (`area:physics`; chemistry's also holds ChemRxiv's preprints). A paper is filed under the lanes the source that listed it was asked for, its own arXiv categories and the OpenAlex topics it names (`recordLanes`). It is filed under the lane of an OpenAlex author, institution, concept or journal it names only when that lane is in `followed_lanes`: a paper names many of them, readers follow few, and no page reads the rest. A paper names its journal by `venueId`, the OpenAlex id of its primary location's source when OpenAlex types that source a journal (`openAlexJournalId` in `src/utils/open-alex-work.ts`): set when an OpenAlex record of the paper is listed or enriches it, and absent for a repository, a conference, a listed working-paper series (`isListedWorkingPaperSeries`), a missing source and a row stored before ENG-123 until its next ingest or enrichment. Every reader of a category or entity shares its lane, so a paper published before the 90-day window (a liked paper looked up by id, or one a followed lane or specialist source keeps) is filed only under the lanes it was asked for. A follow of an author, institution or concept not yet in `followed_lanes` therefore starts with an empty lane. Once the follow is written there, a paper of the last 90 days that names the entity is filed under the lane when it is next ingested, or when an enrichment changes it. The follow's own harvest lists the entity's papers: the run that `/store/papers` starts at once, for at most 20 new lanes a reader and 2,000 the app a day (`follow-run-lanes:day`, below), or else the nightly refresh (step 4). Such a follow past the 50 lanes a reader, or the 4,000 the app, may write a day (`followed-lanes:day`, below) is not added to `followed_lanes`, so nothing fills its lane until a request within that allowance writes it.

A keyword lane (`query:<text>`: a followed search, or a keyword of a custom feed) has a harvest of its own (`harvestKeywordLane`), recorded in `lane_state` under the source name `openalex-follows`. It asks OpenAlex for the keyword in titles and abstracts (`title_and_abstract.search`, with `is_retracted:false` and `type:article|review|conference-paper|preprint`), not in the full text: of the first 88 papers the full-text search listed for five keywords, 5 were about their keyword (2026-11-14). Of the keyword's text it sends only letters, digits, spaces and the hyphens inside a word (`keywordSearchText` in `keyword-lanes.ts`), because inside a filter `|` is an "or", `:` names a field and a comma starts the next filter. An apostrophe inside a word is dropped without splitting it (`alzheimer's` is asked as `alzheimers`); how OpenAlex matches that spelling was not checked against the live API. A keyword with nothing left asks nothing, and its lane counts as harvested. The lane has two listings, one page each, sorted by `relevance_score:desc`:
- Once a week, counted in UTC days, the 50 best matches of any year. A keyword of several words is asked first as a phrase. When OpenAlex counts at least 20 papers for the phrase the lane uses it, and otherwise the loose words, each of them anywhere in the title or abstract; a keyword of one word is asked as it is. `lane_state.reading` (`phrase` or `words`) keeps that choice and `catalogued_at` the time of the listing (migration 0013); each weekly listing decides it again. The listing's order is each paper's rank in the lane (`work_lanes.rank`, 1 for the best match; `writeLaneRanks`): the listing ranks the papers it returns, leaving a gap where the ingest turned a record away, and clears the rank of the lane's other rows. Its papers are kept for 28 days after the listing and filed with no arrival (`firstLoad`), on the lane's first listing and on every later one, so a day-by-day page places a 2015 paper by its date.
- Every night, the 20 best matches of the last 90 days, asked as the last weekly listing read the keyword. One published within the 7 days before (`LATE_ARRIVAL_DAYS`) arrives that night, also when that night's weekly listing returns it too. One that enters the 20 later, because another left them, gets no arrival and is placed by its publication date, as every paper of the lane's first harvest is. They are kept for 14 days after the last listing that returned them, or for 90 days from their date.

When the weekly listing fails on a lane that has a reading, the lane keeps its ranks, the night's 20 are still filed and the listing is asked again the next night; on a lane's first listing the failure is the lane's turn (step 4). The lane's `lane_state` row is written with its first weekly listing, with an empty `harvested_through` until a night's 20 are filed: until then the feed names the lane as loading and the nightly refresh counts it as never harvested, and a harvest whose nightly request fails keeps the weekly listing it had filed. Each request is billed as a search, ten units: 80 units a week when the phrase is kept or the keyword is one word, 90 when the phrase is asked and not kept, where the full-text search cost 70; a first harvest costs 20 or 30. When an ingest folds two rows into one the rank is not copied, and the next weekly listing writes it again. A page without `exact` (Following, For you) reads of a keyword lane only the papers published in the last 90 days (`readCandidates`), so the any-age listing reaches custom feeds alone. Apply migration 0013 to `papertok-paper-store` and deploy the Worker that reads its columns in the same sitting, outside the nightly harvest: the migration empties the keyword lanes and their state, the next harvest fills each as a first harvest, and a Worker before it would fill them again from the full-text search.

A paper's row in a lane (`work_lanes`) holds its date there (`published`), a notable listing's keeping date (`listed_until`, step 3 below), in a keyword lane its rank in the last weekly listing (`rank`, above) and, since migration 0012, when it entered the lane (`arrived`, ISO 8601), which `order: 'daily'` reads (below) through the index `work_lanes_arrival` on `(lane, COALESCE(arrived, published) DESC, published DESC)`. `ingestPapers` gives a row new to its lane the time of the ingest, except where `firstLoad` says the row comes with a first load: such a row gets no arrival (NULL, which counts as its publication date). A source's first harvest of a lane, on every page (`harvestLane` while `lane_state` records no harvest of that source and lane), and a lane's backfill (`backfillLane`) name that lane: its new rows get none, and the same papers' new rows in their other lanes (their arXiv categories, topics, followed entities) get the time of the ingest only for a paper published within the 7 days (`LATE_ARRIVAL_DAYS`) before it, and none otherwise, since the load reaches back 90 days into those lanes' past. `firstLoad: true` gives none in every lane, for papers that are not news: the lookup of papers the corpus lacks (`ingestPaperIds`, for liked papers and `{ ids }`), so one reader's like does not put an older paper at the top of every reader's day, and an arXiv OAI-PMH record (step 1) first submitted more than 7 days (`LATE_ARRIVAL_DAYS`) before the harvest, a revision, since arXiv announces a paper within about four days of its first version (`harvestArxivPage`). The other OAI-PMH records and every later harvest of a lane give their new rows an arrival, except that a paper the corpus already held gets one in a lane the listing was not asked for (its arXiv categories, topics, followed entities) only when published within the 7 days before it: a followed author's lane lists the author's newest papers every night, and would bring a paper a busy category had trimmed back to the top of that category's day. A row the lane already holds keeps its arrival when a source lists it again. A lane a working-paper upgrade adds (`upgradeWorkingPapers`) gets the arrival that the ingest that brought the article gives a new paper's lane, the time of the ingest unless `firstLoad` says otherwise: the upgraded row is a paper the corpus already held, but the exception above for such a paper does not apply to it; a lane an enrichment adds (`rewriteWorks`) takes the earliest arrival of the lanes the paper already holds, or none when one of them has none or it holds no lane; when one stored row is folded into another, a lane both hold keeps no arrival when either row has none, and the earlier of the two otherwise; and leaf filing (step 9) moves a paper to its leaf with its arrival. Rows filed before migration 0012, or by a Worker before it after a rollback, have none. Apply migration 0012 to `papertok-paper-store` before deploying the Worker that writes the column: its ingests, enrichments, leaf filing and eviction trim name `arrived`, and fail on a database without it.

`POST /store/papers` serves it. It requires a Firebase ID token, answers `private, no-store` (the reader's ranking is kept for up to 2 hours, below), and counts the per-minute ceilings sized by `PROVIDER_USER_MINUTE_LIMIT` and `PROVIDER_GLOBAL_MINUTE_LIMIT`; it reads only D1, so a ledger that cannot answer lets the request through, and for as long as it cannot, the per-minute ceilings do not apply. That covers an error answer, a missing `REQUEST_QUOTA_LEDGER` binding and a call that throws (an overloaded object, or one reset during a deploy); only the throw logs `Feed quota ledger did not answer; request let through`. A paid provider's budget is never let through this way: its call spends nothing when its ledger fails. Both minute counts are kept in one ledger object per UTC hour (`store-feed:hour:<hour>`), because a new object took a median of 0.49 s to answer its first call, against 39 ms for one already in use (production, 2026-10-28 to 30). So that the hour's first page does not pay that, the `* * * * *` cron opens the next hour's object in each hour's last minute with a peek, which counts nothing (`openNextFeedQuotaHour`); a peek that throws, or that the ledger answers with an error code (a missing binding included), logs `Next hour feed quota ledger did not open` and leaves the object to the hour's first page. How much of the 0.49 s an object opened a minute early still costs that page has not been measured. A body over 20,480 bytes is a 413 `PAYLOAD_TOO_LARGE`. The app and Worker use `servedFollows` and `followLane` in `src/utils/follow-lanes.ts` to select the first 10 journals and 20 other follows with a lane. The app requests a followed leaf by category alone. For a followed area, it requests the search lane for the area's English taxonomy label and sends up to 12 of its leaf IDs in `categories`. When no follow has a lane, it sends the first, so the request still names follows: the Worker reads no area lane for it, and answers no papers rather than a 400 when it has no categories either. The app cuts each follow's name, query and funder as the Worker reads them (whitespace collapsed, then 200, 121 and 81 characters, so the Worker's own cuts of 200, 120 and 80 give the lane of the uncut follow; a value that is not a string is sent as stored), and trims the extra copies of a like several interest groups hold (one group keeps it), then its rejections and exclusions, and last the final follows (the first always stays), to keep a page's request under 16,000 bytes. It counts `page`, and with `seen` also `notable` and `continues`, at their longest, since they can change between the pages that read one kept order: pages that differ only in them send the same likes and rejections and can be served from the order the first one kept (`rankedBy`, below). A custom feed's refresh walks with `seen` and, once none is left unseen, asks by number without it (`exact: true`, below); the two keep their orders under different keys, and the walk's pages, longer by the seen filter, can give up exclusions and follows that the numbered pages send. A request can still pass the 16,384 bytes that a Worker before this one accepts when its follows alone are that large. The seen filter (below) adds 3,227 bytes: 14 followed searches with an id and a name of about 480 characters each (Firestore allows 500) are 16,276 bytes without it, which that Worker takes, and 19,503 with it, which it refuses with a 413 and this Worker takes (probe, 2026-10-25). So deploy this Worker before the frontend (the entry on `seen` below). Bundles published before this one send every follow as stored, and their follows' page is a 413, so the feed shows no follows' papers, past about 127 followed authors or 80 followed searches from a Worker before this one and about 160 or 101 from this one (synthetic names, 2026-10-24).
- `{ categories, follows, positiveIds, negativeIds, excludedIds, page, pageSize, order, waitForLikes, groups }` returns `{ papers }` (with `more` and `loading` on an exact request, below): up to 12 categories (20 on an exact request, plus the leaves of its `areas`) and 20 follows, as stored (`{ type, canonicalId, displayName, metadata: { query, funder } }`). A journal (`type: 'journal'`, ENG-123), which only a custom feed sends now that readers no longer follow journals, is served only by an OpenAlex source id (`S…`) and only the first 10 of a request's journals are served (`MAX_FOLLOWED_JOURNALS` in `src/utils/following.ts`), whatever the client sent, and they do not count among the 20 follows, so a request serves up to 20 other follows and 10 journals (`servedFollows` in `src/utils/follow-lanes.ts`). The page is ranked by similarity to the closest of up to 24 `positiveIds`: the reader's likes, saves and long reads, or the one paper they just liked, saved or opened when the app asks for papers related to it. Optional `groups` (`[{ categories, exampleCategories, positiveIds, weight }]`, ENG-137) rank interests apart. A group without a valid category, or with a weight that is not a number in (0, 10], is dropped, and at most 12 are kept. The request's categories are then the groups' union and its positives the groups' plus the top-level `positiveIds`, cut to 12 and 24; each group keeps only those the union kept. Each group ranks the candidates of its own categories by its own `positiveIds`, and by the top-level ones no group names (a profile stored before its examples had a category), assigned by the first evidence of their area: the app's leaves the stored paper's `primaryCategory` or `categories` name, matched against the group's `exampleCategories`; else the area named by `primaryCategory` or its arXiv archive (a working paper's `econ` or the unlisted `cond-mat.dis-nn` in Physics); else the `area:` lanes listing the paper (one statement for all such likes), the last two matched against the areas of the group's `exampleCategories`. A like of a known area no group holds ranks no group: the reader left that area and its likes sleep. Only a like with no such evidence ranks every group. A candidate found only in an area's lane or the working-paper series goes to the group asking for the most leaves of that area (econ and finance for the series), the first on a tie, so an area's group keeps its articles whichever order the app lists it and a new subarea's group in; one found only by a follow goes to the first group. On a page that sends `groups`, other than a daily one, a group without a liked vector then takes its categories in turns (`categoriesInTurns`, Pablo's ruling of 2026-11-13): the places its papers found under its categories hold in its ranking go to them in turns, the group's first category first, each category's papers in score order, and a paper several of them list counts for the first. So a thin leaf beside busy ones in one area comes on the first page instead of after their newer papers (with cs.LG, cs.CL and cs.NE at 300, 100 and 4 papers, the first cs.NE card moved from card 99 to card 3 in a test probe), at the cost of older cards from it. A paper found only in an area's journal lane, the working-paper series or a follow keeps its ranked place. Category turns apply only to groups without a liked vector. Requests without `groups` keep their previous order. The groups then take turns on the page by smooth weighted round-robin (`interleaveByWeight`): with weights 2 and 1, the first group takes 10 of 15 places, spread over the page. A paper two groups ranked comes once, at its first place, and a group with no candidates left gives its places to the others. Notable papers follow the groups the same way once a liked paper has a vector, but each is one group's (below). A request without `groups`, from a bundle published before them, is one group of its `categories` and `positiveIds` with weight 1, ranked as before. The `recent` order adds recency with a 7-day half-life. For You’s main request (interest groups, no follows, `recent` order) also adds the [nightly quality score](#nightly-paper-quality) for papers under 90 days old at ranking time. Each candidate contributes 0.4 of its stored score (`QUALITY_WEIGHT`), so up to 0.02 against the 0.15 of a paper published now, or zero when it has no row. At the whole score the newest papers, which seldom have author data yet, left the first pages of a reader without likes (measured on 2026-11-24, ENG-239). This term affects only the ranking score. The card’s semantic score still comes from similarity and rejection. Optional `negativeIds` supply up to 24 explicit “not interested” papers. Their maximum cosine only penalizes near copies: above 0.75 it rises linearly to a 0.5 penalty at 1. Missing negative vectors are ignored; rejections never trigger provider lookups or embedding. Optional `excludedIds` supply up to 200 recently viewed or curated paper IDs. Positives, rejections and exclusions resolve through canonical work keys and are removed before pagination (on an exact request, which reads no notable papers, only the exclusions, below). A paper awaiting its vector retains recency and any eligible quality score under `recent`. Each paper carries `_fetchedFor`, the asked categories it was found under, and `_followedEntityMatches`, the follows whose lanes hold it. `_semanticScore` carries a request-specific value in [-1, 1]: positive cosine scaled from 0 at 0.4 to 1 at 0.8, minus the rejection signal scaled from 0 at 0.75 to 1 at 1. The client adds it as a separate component bounded at ±100 points; missing scores contribute zero. It is excluded from library records. Asking for any leaf of an area the feed fills from arXiv (physics, mathematics, computer science, economics, finance and the four engineering areas; not statistics, whose label covers OpenAlex's Decision Sciences, mostly operations research and information systems), or of chemistry, whose leaves no source lists, also reads that area's lane; a paper found only there carries no `_fetchedFor`. Chemistry's lane also holds ChemRxiv's preprints (step 2 below). Every page uses the same ranked order, with no minimum number of journal, open-access or closed-access papers. Access status contributes no score or diversity adjustment on the client. Papers tied in the ranking by both score and date take turns between their lanes. A request that names follows reads no area lane, even when every follow is a category and so has no lane of its own: its categories stand for followed topics, which the app matches by `_fetchedFor`.
- `seen`, optional, is the papers the reader has seen as the browser's Bloom filter (`feedSeenFilter` in `src/utils/seen-paper-filter.ts`: 19,200 bits, 7 hashes, 3,200 base64 characters whatever it holds; any other value is a 400 `SEEN_INVALID`). With it and `skipsSeen: true`, the answer is `{ papers, skipsSeen: true }` and the page is the first `pageSize` papers of the reader's ranking whose ids the filter does not hold, whatever `page` says. A first page walks the ranking from its start, so a reload is one request however many pages the reader saw before (PAP-103); a later page walks on from the first paper the last walk sent (below). `page` still says whether the page ranks again (0) or reads the kept order. The app raises `page` on every load, and a page past 100, the last a request without `skipsSeen` gets papers for, walks on the same way. When the ranking holds no paper the filter lacks, the page is the one `page` names, papers the reader has seen, so the app shows them again rather than nothing; after pages that passed over seen papers, that page can hold papers this session already showed, which the app does not list twice. Past page 100 such a page has no papers, as a page without `skipsSeen` has there: when the follows and exploration bring none either, the app takes the empty load as the end of the feed and asks for no later page (`pageAfterLoad` in `src/context/feed-pagination.ts`). A false positive of the filter passes over a paper the reader has not seen, and the later pages of the session do not walk back to it: about 1% of unseen papers at 2,000 ids, about 3% at 2,500 and 6% at 3,000. Without `skipsSeen` (bundles published before it, which send `seen` only for notable papers, and the exploration and More like this requests, which send no `seen`), `page` names the page and the answer is `{ papers }`. Deploy the Worker before the frontend that sends `seen` with `skipsSeen`. The reason is the body cap, not the answer: a Worker before this one reads such a request as one without `skipsSeen` and the app pages by number, but the filter's 3,200 characters push a follows' page with many or long follows past that Worker's 16,384 bytes, which it answers with a 413, and the feed shows no follows' papers (above). `skipsSeen` without `seen` is ignored. The filter and `excludedIds` are not one mechanism: the exclusions name at most 200 papers exactly and leave the ranking before it is kept, so they are part of the kept order and its key; the filter holds thousands of ids, with false positives, and each page walks the kept order past it. The browser sends `seen` and `skipsSeen` with its main page and its follows' page, not with exploration or More like this; the filter's 3,200 characters count toward the request's size, and the rejections and exclusions are trimmed to make room for them; the follows are not. It fills the filter with the papers this session loaded or left out (seen before, liked, saved, read, dismissed, a book), the last 500 this browser and the account viewed (this browser's list also takes the notable papers the app left out because the reader had liked, saved, read or dismissed them, so later sessions ask past them too), and the last 1,200 notable cards the account viewed (`viewedNotable` in `src/utils/interaction-profile.ts`). Once a main page's answer has said `skipsSeen`, it holds only the 2,000 most recent of them (`feedSeenIds` in `src/utils/seen-paper-filter.ts`), which keeps the false positives near 1%. Until then it holds every one, as bundles before PAP-103 do: a Worker that pages by number walks the notable papers from the top on every page, so it would send again each notable card the reader viewed before the 2,000 most recent. A paper the reader saw before those is sent as unseen when a walk reaches it; the app passes over it and makes it the newest of the seen papers (`markSeenLatest` in `src/context/feed-viewed-papers.ts`), so the next request holds it and the walk goes past it. A walk of the kept order starts where the last one sent its first paper: every rank before that was held by a filter or names a work the corpus dropped, so the papers an earlier page passed over are not sent again after they leave the filter. When the kept order is gone (2 hours after the last page that changed it, in another Cloudflare location, or once the app asks for a first page without `continues`: a reload, a refresh, a change of interests or, for the follows' page, a change of follows), the next walk starts from the top: each paper the session saw before the 2,000 newest is sent once more and passed over, so a long session gets fewer papers of its ranking until the walk is past them. The filter is used for the page; it is neither stored nor part of a cache key. When an answer with `skipsSeen` holds no paper the reader has seen but the app leaves out every one (liked, saved, read, dismissed or a book), the app goes one page on (`planUnshowablePage` in `src/context/feed-pagination.ts`); those papers are now the newest of the seen papers, so the next request holds them and its answer passes over them. When such an answer holds a paper among the ids the request sent, the reader has seen their whole ranking: the app shows that page again and does not go one page on by itself; the reader's next load, at the end of the list, asks for the next page. From a Worker whose answer lacks `skipsSeen`, the app goes one page on while every paper of a page was seen, up to page 10, as before.
- `continues`, optional, with `seen` and `skipsSeen: true`, makes a first page go on with the walk of the order kept for the reader under the same key, as a later page does, instead of starting a new walk from the top (ENG-103). The app sends it on the main page of a load that a change of follows starts, which keeps the cards through the one the reader is on (`keepThroughVisible` and `continuesWalk` in `src/context/feed-pagination.ts`), and keeps the session's exclusion snapshot for it, so the key is the one the session's pages used. A followed topic no longer widens the main page (ENG-137), but the load plans the interest groups again, and their weights move as the reader sees cards. An order ranked by other inputs (`rankedBy`, below), or ranked 15 minutes ago or more, is ranked again after the ranks the walk passed, so the ranks the walk has not reached, papers filed since included, come on that page in the new order; otherwise the page walks on from where the last one stopped. Either way the papers the session was shown are not sent again after they leave the filter, and nothing is passed over but the filter's false positives. Without a kept order the page is a first page. Any value other than `true` is ignored, as is `continues` without `skipsSeen`. A refresh, an interests edit and a reload send no `continues` and start a new walk, and so does the follows' page, which never sends it. A Worker before it ignores the field and starts a new walk, as it did for the request before; bundles before it never send it, and the app sends it only after a main answer said `skipsSeen`, so `continues` adds no deploy order to the Worker first that `seen` needs (above).
- `walk`, optional and sent by Most recent (`recentPageRequest` in `src/utils/recent-feed-pages.ts`), names the run that a daily walk without `exact` (`order: 'daily'` with `seen` and `skipsSeen: true`) belongs to: 8 to 64 letters, digits, `_` or `-`, such as a `crypto.randomUUID()`. A client draws one when it starts a run from the top and sends it with each page of that run. It enters the cache key (below), so two runs of one reader that took the same exclusion snapshot, such as two tabs, keep two walks; without it, one run's pages move the other's walk on past papers that run was never sent (ENG-198). Each run's first page starts an entry of its own, which expires as any walk's does (`WALK_KEPT_MS`, below), so a reader who starts runs often holds one entry per run in that location until each expires. The id enters only the key's digest: the entry does not hold it, and no log line names it. The field is ignored on any other request (For you's pages, an exact request such as a custom feed's, a daily page asked by number), as is any other value, so those requests keep the key they had. A Worker before `walk` ignores the field, so one reader's runs share one walk there as before, and a client before it sends none, so `walk` adds no deploy order.
- `notable`, optional, asks for notable papers: how many, at most 5, and none without `seen`. A page with papers of its own then adds, after them, up to that many notable papers of the asked categories, published in the ten calendar years before the current UTC year, whose ids the filter does not hold and that the request does not name in `positiveIds`, `negativeIds` or `excludedIds`: ranked as the page is but without a recency term: each interest group ranks the notable papers of its own categories by its own likes, the closest first (newest first on a tie), and the groups take turns by weight (`interleaveByWeight`; Pablo's ruling of 2026-11-13; before it, every notable paper was ranked by every like, whatever its group). A notable paper that the categories of two or more groups list is one group's: the group whose ranking places it highest for the ranking's length, measured as the number of notable papers that group ranks above it divided by the number it ranks, not by how close it is to the group's likes (Pablo's decisions of 2026-11-17 and 2026-11-18). To find each paper's group, each group that holds one ranks all the notable papers of its categories that the day's slice (below) offers, the papers the request names included, as it ranks them to show them, except that a group with likes takes them in work id order and a group without likes takes its categories in id order (below); the paper then comes only on its group's turns. A group with likes that shares no paper ranks only the papers the request does not name, as before, since the named ones are all its own. A group with likes still shows its own papers in the order it ranks those the request does not name, so a named paper does not move its near copies down (the diversity pass, below); a group without likes takes its years' turns before the named papers leave, as below. A tie goes to the group that asks for the first of the paper's categories by id, not to the first in the request, whose order the app changes between loads as it learns the reader's affinities; the order decides only between two groups that ask for one category, which the app does not send (`planInterestGroups` puts each category in one group). A paper that two groups both rank first is a tie whatever the number each ranks, and goes by category id too. A group with likes keeps papers of one score and one date in the order they come in, which is the order the request lists its groups and their categories in, and its diversity pass starts from that order too. With the work id order above, and a group without likes' categories in id order, the order in which the request lists its groups and their categories decides no paper's group, ties included. Before, with computer science asking for cs.LG and cs.CV and economics for econ.GN, a paper of cs.CV and econ.GN tied with cs.LG's newest paper in computer science: it went to economics with cs.LG asked first and to computer science with cs.CV first, so swapping the two after it was shown on economics' turn gave economics the next two cards (the verifier's P2 on PR #520, 2026-11-18). A group without a liked vector takes its own categories' years in turns, as below, so its place for a paper says how soon its turns reach the paper's year and category, not how close the paper is to anything. To find each paper's group, it takes those turns with its categories in id order: a paper near their start, such as the newest of a year in its first category by id, goes to it unless a liked group places it higher still for that group's length. To show its papers, it takes its categories in the order the request asks them in, as below (Pablo's decision of 2026-11-18). That order changes as the app learns the reader's affinities; a new order changes which of the group's papers comes next, not any paper's group. When no liked paper has a vector, they take the years in turns, newest first (in 2026: one of 2025, one of 2024, down to 2016, then 2025 again), and the asked categories in turns within each year, in the order the request asks them in (the reader's established interests area by area, each area's in the app's ranking, from the categories they chose and what their reading taught it, and the areas in the order of their first interest there, then the areas or subareas they added since onboarding that the app has not learned yet, whatever their weight), each year starting from the next category, so consecutive cards often change category too (`notableYearsInTurns`, ENG-166). The papers the request names are left out after the turns are taken, as turns already passed: on every fresh load (a reload, a refresh, the next session), the app names in `excludedIds` the latest cards it showed, notable ones included, and the seen filter holds the ones before, so such a load continues the turns rather than starting again from the first year. The groups' turns count the named papers the same way: each takes one of its own group's first turns before it is left out, so over successive fresh loads two groups of equal weight take a load's first notable place alternately, and a group of twice the weight two loads in three, rather than the same group on every load (PR #520's review, 2026-11-15). Since a notable paper is one group's, the turn that shows it and the turn it gives up once named are that group's: while the fresh loads of a session ask for the same groups in the same order, with the same weights and the same categories, on one UTC day and name every card shown, their notable places follow one round-robin by weight, with any number of groups, whatever order `excludedIds` lists the cards in and whatever order each group asks its categories in, ties of score and date included. Before a shared paper had one group, a paper of cs.LG and economics shown on economics' turn gave up cs.LG's turn once named, so economics showed the next card too (the verifier's P2 on PR #520, 2026-11-16). A like or a "Not interested" in between changes the groups' rankings and can move papers already shown to another group (Pablo's decision of 2026-11-18). From the first load ranked so, each moved paper gives its old group one extra turn and its new group one fewer, and the turns go on from there: with two groups of equal weight, k papers moved give the old group the next 2k cards, or 2k + 1 when its turn was next. One like in cs.LG that moved three papers shown on economics' turns gave economics the next six cards (test probe, 2026-11-17). "Not interested" on a card of cs.LG and economics shown on economics' turn put it last in both rankings, 17th of 17 for cs.LG and 21st of 21 for economics, so it went to cs.LG, and economics showed the next two cards (PR #520's review, 2026-11-18). When the order a group without likes asks its categories in also decided each paper's group, swapping economics' two categories once, after a paper it shared with cs.LG was shown on its turn, gave economics the next two cards, and with the two swapped on every load, a paper of cs.LG and econ.EM that either fixed order showed by load 11 was not shown in 16 loads (PR #520's review, 2026-11-17). A tie between groups of equal weight goes to the one listed first (`interleaveByWeight`), so when the app swaps two such groups between loads, one of them can take the first notable place of two loads running, with or without a shared paper (test probe, 2026-11-17). The request's names also hold papers the reader liked, rejected, saved or read elsewhere: one that the day's slice of its group's lanes offers takes a turn too, though no load showed it as a card. A paper the filter holds and the request does not name stays in the order, where the walk passes over it: it takes its group's turn at its place in that group's ranking. Such papers are the cards of a walk's earlier pages, of an earlier session that day, or past the 200 ids of `excludedIds`. After a like moves one later in its group's ranking, the group can take a notable place ahead of its turn, until the walk passes over the paper again (test probe, 2026-11-17). The day's slice (below) brings unseen papers of every year each UTC day, so the turns start again from the newest year each day: a reader who meets only a few notable cards a day meets mostly the newest years. They do not when one category is asked; between the last year of a round and the first of the next when 2, 4 or 8 categories are asked; when a year lacks papers of an asked category, which shifts that year's turns onto the next category's; or when the papers the filter holds drop out between two of one category. A request that asks the categories in another order, or a different set of them, changes each year's first card, so the turns can start again from the newest year. The app's order moves with the reader's skips and view times, often between two loads for a signed-in reader without likes: with two categories that swap on every load, the cards go 2025, 2024, then 2025, 2024 again, then 2023, 2022 twice, so the years advance at half the pace (test probe, 2026-10-28); with more categories, each load that brings a new first category can start again from 2025. The set changes when a category enters or leaves the first ten asked or a group's share of them moves: an added area's as the app learns it, an established area's with its examples. A paper several asked categories list counts for the first of them, in the order the request asks, among the categories whose day's slice (below) offers it, so it can move to another category's turns on another day; it takes its place among that category's papers of its year, newest first. A rejected paper says nothing about the years the reader wants: without likes, it only moves the near copies of the rejected papers (cosine above 0.75, as for the page) after the others in that order, the nearest last. They come from the day's slice of each asked category's notable lane (`readNotableCandidates`): 25 papers of each of the ten years, at most 250 a lane (`NOTABLE_READ_PER_YEAR`), in a slice that moves on 25 rows each UTC day, counted modulo the year's own number of rows n. Every notable paper of a year is a candidate within ceil(n / 25) days while the year's rows do not change (a re-listing or an eviction renumbers them): four days for a year of 100, eight for a year of 200 (a lane with ADS's listing too); a paper ADS listed waits for its enrichment first (step 5). Of the candidates, at most 5 reach a page (`FEED_MAX_NOTABLE`). The read takes every index row of the lane's window in the index's order, about 1,000 a lane (2,000 with both listings), one row read each in D1's local implementation, and the Worker numbers the years (ENG-150; numbering them in SQL with window functions read about 8 rows per row, [measurement](lane-reads-measurement.md)). The Worker caches eligible work IDs for one hour per lane, UTC day and slice of work IDs; an entry that is not a set of IDs counts as a miss. A miss checks the stored row and current lane membership in D1, up to 250 works per lane. A metadata change can take up to an hour to reach that eligibility check if the slice stays the same. Card assembly reads the current paper row and drops retracted works and other ineligible publication types, including when serving a kept order: a walk passes over such a row as over a work the corpus dropped and sends the next paper (`dropUnservable`). It also drops a notable paper ADS brought that the enrichment has not yet looked up (`enriched_at`), whose cached eligibility can predate the ADS record. Until that cache entry expires or the paper is enriched, such a page offers one notable card fewer. They are not ranks of the page. The app places them on the list as it is when the page arrives, the last card of every `every` since the last notable one whatever size its pages are (`joinNotablePage` in `src/utils/feed-enrichment.ts`), where each page draws its own `every`, from 3 to 15 (`NOTABLE_EVERY`), from the account's likes, saves and opened PDFs per card shown of notable and of other cards (`sampleNotableEvery` in `src/context/feed-temporal-lean.ts`); since this answer holds at most 5 notable papers, a page with fewer notable cards than places at its `every` spreads them evenly over its cards, never at fewer than one in 15 (`placeNotableCards`), so a full page holds at most about one in five on the first page (23 other cards) and one in seven on a later one (31). It asks for the places of the largest page it can show (`notablePlaces`): the corpus's 15 papers, the follows' 6 and the exploration cards (2 on the first page, up to 10 after it), and 2 spares (`notableRequest` and `NOTABLE_SPARE` in `src/context/feed-notable-cards.ts`). A notable card then keeps its place (`keepNotablePlaces`) when the app re-ranks the cards after the reader, adds the related papers a like brings (`reRankAfterReader` in `src/context/feed-notable-cards.ts`), or takes out a book the reader has not reached, when Crossref answers late (`dropUnreachedPublications`) or a snapshot is restored (`readFeedSnapshot` in `src/context/feed-snapshot.ts`): the next card takes the book's place. Related papers that do not fit before the last notable card follow it, and a notable card that is a book gives its place to the next card, so a place can pass with no notable card in it. The next page places its notable cards again over the other cards after the last notable one, past the cards the reader is on or about to reach (those a re-rank locks: the reader's card and the two after it), so its first notable card takes a place still ahead of the reader; a place among or behind those cards goes to the first card after them, late. A page loads when the reader is two or three cards from the end of the list, so a place the related papers pushed past is usually behind them by then: the reader meets the next notable card `every` + k cards after the last one, k being the cards pushed past its place. A card the reader met still counts after it leaves the list, such as a dismissed card, so the notable cards already listed keep their places. When the reader dismisses a notable card they met, the app keeps the card before it (`notablePlaceAfterDismissal` in `src/context/feed-notable-cards.ts`; the snapshot carries it), and the next page counts from that place. Not interested on another page can take out a card the reader has not reached: as with a book, the next card takes its place (`withoutDismissedCard`). A notable card's place takes the next notable card, and the list's last notable place goes to the next page. That page loads when the reader is two or three cards from the end, so the place is among or behind the cards a re-rank locks, and its first notable card comes late by the cards from that place to the end of the list. A restore keeps the cards the reader met, books included. Only the feed reports the visible card, and the restore runs on every page, so the restore takes the card the reader comes back to from the place FeedContainer keeps for the tab and the account (`forYouScrollKey` in `src/utils/feed-resume-memory.ts`; App clears every place when the account changes); with no place, the reader is on the first card. A snapshot keeps the list's first 30 cards (`FEED_SNAPSHOT_MAX_PAPERS`) for 15 minutes after its page loaded: when the reader left For You past those cards, it is dropped with their place, and For You loads again from its first card; when the account has no snapshot to restore (expired, missing or unreadable), the place goes too. A page still counts its places on the list: after a card the reader met that is not notable leaves it past the last notable place, the page's first notable card comes one card later per such card. The filter does not hold every paper the reader liked, saved, read or dismissed, and `positiveIds`, `negativeIds` and `excludedIds` name at most 24, 24 and 200 of them, so the app drops a notable paper the reader already knows and a spare takes its place. One it does not place is still unseen, so a later page adds it again. A notable card already listed that a book or a dismissed card taken out leaves without a place, at the end of the list, leaves the list: the session that placed it counts it as seen and does not offer it again, and a later session can. Such a card carries `_notable: true` and `_fetchedFor` naming its category, and keeps its own year, citation count and access. Liking, saving or reading one, through the list picker too, leaves the reader's lean toward older papers as it was (`profileEvent` in `src/context/feed-temporal-lean.ts` and `leanAfterEngaging` in `src/utils/interaction-profile.ts`, which keeps an account's lean with its other learned signals and a guest's for the session; the page asks for `order: 'relevance'` below -0.3): the card is years old because the feed chose it. A paper of the reader's notable lanes comes only as such a card. The browser asks for notable papers only with its main page. They are offered in one order, so the filter holds the last 1,200 notable cards the account viewed: a notable card that only the 500 remembered would come back before any the reader never saw.
- `order: 'daily'`, optional and sent by Most recent and by a custom feed ordered "Newest first", goes day by day by arrival. Each lane's share of the candidates (below) is its newest arrivals instead of its newest papers, the later publications among papers that arrived at once (one ingest files its papers at one instant: a page of arXiv's harvest, or every page of another source's harvest of a lane), read through `work_lanes_arrival`, and a candidate's arrival is when it entered the lane (`COALESCE(arrived, published)`), the earliest among the asked lanes whose share holds it (`readCandidates`, `mergeLaneRows`). The page takes the UTC days of those arrivals newest first, and within a day keeps the ranking above without a recency term: similarity to the likes, the rejection penalty and the MMR pass, ties broken by publication date, newest first (`scoreOrder`), and the groups in turns by weight (`interleaveByWeight`). Most recent sends For You's groups, so with a group per area each day's papers keep their order in the areas' turns (the day sort is stable and runs after `interleaveByWeight`). They alternate by weight while each area's first ranks arrived that day; an area whose first ranks arrived on other days comes later in the day. Without likes or rejections every candidate ties, so each group lists a day's papers newest publication first across its lanes, not lane by lane in the order their harvests ran, nor with its categories in turns (above). A daily page with rejections reads every candidate's vector, since its days reorder the ranks the scores decide (`readDecidingVectors` is not used). The kept order of a daily page with `skipsSeen` is keyed apart from that of other orders (below), so a daily walk does not go on with the reader's other walk. A Worker before this one reads `daily` as `recent`.
- `order: 'relevance'` on an `exact` request whose follows include keywords, which a custom feed ordered "Best match" sends, follows the keywords' ranks (`inKeywordTurns`). The papers a keyword lane ranks come in that order. The reader's likes reorder them only among each ten ranks (1 to 10, 11 to 20 and so on), the closest to the likes first (`semanticScore`), with no diversity pass across the tens; without likes the order is OpenAlex's, whatever the reader rejected. A paper two keywords rank comes once, at its better rank. The keywords give their next paper in turns. When the request also names a category, an area or another follow, the other candidates, in the order described above, take a turn after the keywords'; with keywords alone they come after every ranked paper, so the night's matches outside the weekly listing follow it. A ranked paper that its lane's share of the candidates left out, since the share is the lane's newest papers, is offered all the same (`readKeywordRanks`). Such a page with rejections and no likes reads every candidate's vector, since the turns reorder the ranks the scores decide (`readDecidingVectors` is not used). An `exact` request without keywords and any `daily` request rank as before.
- `exact: true`, optional and sent by custom feeds (`feedPageRequest` in `src/utils/custom-feed-pages.ts`), serves the request from exactly the lanes it names: its categories, up to 20 instead of 12; every leaf of each area in `areas` (up to 14 taxonomy area ids; other values are dropped, and `areas` is ignored without `exact`), that area's lane when it has one and the working-paper series when it is economics or finance; and the lanes of its follows. Nothing is added by inference: a category brings neither its area's lane nor the series, and naming follows does not stop the asked areas' lanes from being read. `groups` is ignored, so the request is one group of its categories and `positiveIds` with weight 1. The liked and rejected papers rank the page as above but are not removed from it, nor emptied from an order kept for later pages; only `excludedIds` are. `notable` is ignored, so the page has no notable cards and reads no notable lane. With no category, no area and no follow that has a lane, the request is a 400 `LANES_REQUIRED`, where a request without `exact` that names follows answers no papers. The answer adds `loading`, `[{ type, canonicalId }]`, the follows whose lane had not finished its first harvest (`lane_state`) before the page read its candidates: a lane asked for the first time, one in its first run, or one not yet in `followed_lanes`, such as one past the reader's or the app's allowance (below). Without such follows the field is absent. A custom feed sends `seen` and `skipsSeen: true` with `exact` on the pages of a refresh, while the Worker has papers the reader has not seen (`askFeedPage` in `src/utils/custom-feed-pages.ts`); the pages a feed opens with, and a refresh's once none is left unseen, are asked by number. The filter is 3,200 characters of a body the app keeps under 16,000 bytes (`fetchCorpusPage`), so a refresh gives up removed papers, and then its last follows, on a feed whose opening request holds them all: one of 20 ingredients with names at their longest in multi-byte characters. Its refresh walks the lanes of the follows left, and the papers of the others come when it goes on by number. An exact request without `skipsSeen` also gets `more`, a boolean: whether a later page asked by number can still bring papers, because the order the page was served from (below) holds ranks past it and the page is not the last the route serves, page 100. A client asks for the next page while it is true. A page holds the ranks its number names, `page * pageSize` to `(page + 1) * pageSize - 1`, and none is moved up to fill it, so a page can be short or empty while `more` is true: the corpus dropped (evicted, or folded into another row) works that the order kept for the reader still names. Papers filed after the order was ranked, such as the first harvest of a follow in `loading`, do not count toward it. A request without `exact` or with `skipsSeen` gets no `more`, nor does a request to a Worker before `more`: without the field, an empty page ends the list. A request without `exact` keeps the cache key it had, and the `rankedBy` too, apart from the version of the groups' ranking (below). Naming all 14 areas reads 149 leaf lanes, the 11 area lanes and the series, each with its own statement in one batch: each leaf lane's share of the 4,000 candidates is then 27, fewer with follows, and each area lane's of the 800 is 72. A Worker before `exact` ignores it and `areas` and serves the request as one without them, with no `more` or `loading`.
- `{ ids }` returns the corpus's copies of up to 30 papers by the ids the app holds (bare arXiv id, `pmid:`, `openalex:W…` or `W…`, a DOI). Up to ten the store lacks are looked up and kept for 30 days, within the account's and the app's papers added for the day (below); the rest are answered from the store only.
- Papers the store lacks are looked up for an account at most 300 times a UTC day, and 6,000 times for all accounts together (`PAPERS_ADDED_PER_READER` and `PAPERS_ADDED_PER_DAY` in `paper-feed.ts`; ledger period `store-new-papers:day:<date>`, subject `uid:<uid>`), by `{ ids }` and by the liked papers of the next point alike (ENG-224). The units are reserved before any provider is asked and are not given back when a provider has no such paper, so made-up ids spend them too, and a liked paper no provider has, or that answers after the lookup's deadline, is asked for again with the next first page and spends a unit each time. An id no lookup serves (`biorxiv:`, `inspire:`, `crossref:` and the like) spends nothing. Past either allowance the ids that fit are looked up and the others are not; the request is answered as usual from what the store holds, with no error, and a later day looks them up. Until then a liked paper the store lacks is not fetched or embedded, so it does not rank that reader's page; 20 accounts at their allowance spend the app's day for every reader. Until this cap one account could add ten papers with each of its 60 requests a minute, 864,000 a day. The numbers come from what the app sends (read from `src/` on 2026-11-22, not from production traffic): one lookup for each like, save or PDF opened of a paper the store lacks, up to ten once when a profile with no learned interests loads, and up to ten with a first page while fewer than three likes have a vector. A heavy day is about 60, so 300 is five times that, and 6,000 is 20 accounts at their allowance. A missing or failing ledger looks nothing up.
- A follow nobody had asked for is added to `followed_lanes` and harvested at once by a `PaperHarvestWorkflow` instance with `{ lanes }`, which embeds only those lanes' papers, all such runs within 1.5M estimated tokens a day (subject `embedding:follows`; the daily run embeds what they leave). These runs harvest at most 20 of a reader's new lanes a day, and 2,000 of the app's, counted by lane however many one request brings (ledger period `follow-run-lanes:day`, subject `uid:<uid>`); past them the follow is still added, with no error, and the nightly run harvests it. A reader may write 50 lanes a day to `followed_lanes`, new or asked for again, and the app 4,000 (`followed-lanes:day`). A keyword lane counts as three of both (`KEYWORD_LANE_WRITES`), since its harvest asks OpenAlex for two or three searches on its first night and each week where another lane's asks one request: a reader's 50 are 16 keywords a day. A known lane is written again only when it is asked for more than 7 days after its last write, and stays followed for 14 days after each write: the first nightly run that starts more than 14 days after the last write drops it at its eviction step (step 7), or the next night's run if that step fails. A follow nobody asks for any more is therefore dropped 7 to 15 days after its last ask, plus the hours that run takes to reach eviction. Lanes asked for daily are written once a week and spend the app's 4,000 only on the days they fall due. A request reads at most 20 follows and 10 journals, so a reader asking again for their own takes at most 30 of their 50 on a day and still has 20 for new ones, unless they follow keywords: 20 followed keywords take 60 on the day all fall due, so four of them are written a day later, within the 14 days a lane stays followed. Past the allowance a new follow is not added: the follow of an author, institution or concept has an empty lane until a later request writes it (see the lanes paragraph above), and so does a followed search, an author known by name only or a project, whose lane only its own harvest fills; the follow of an OpenAlex topic is served from what the corpus has. A known lane asked for again once the reader's 50 or the app's 4,000 are spent keeps its last write: the first nightly run more than 14 days after that write drops it unless a later ask within those days is written. One account therefore keeps at most 750 lanes followed, or 240 keyword lanes: 50 a day, 16 keywords, over the 15 UTC days a 14-day window touches (step 4 below). Two follows that name one lane count once. When a request brings more lanes to write than an allowance has left, the ones that fit are taken, in the order the follows were sent, by a second reservation for what the refusal reports is left: a keyword that does not fit in it is passed over, and a follow sent after it that does is taken. When the ledger cannot answer for the lanes a reader writes, no lane is written, and a later request writes them: until then a new follow is neither added nor harvested, so the follow of an author, institution or concept, or of a search, a name or a project, has an empty lane, and a known lane keeps its last write. The page is not affected. When only the runs' allowance cannot answer, the follow is added and the nightly run harvests it. A followed lane stays in the nightly refresh until 14 days pass without a write, then is dropped. Which reader asked is not recorded in `followed_lanes`.
- `seedIds`, optional, names which of `positiveIds` are the reader's own publications (ENG-251). The Worker takes any of `positiveIds`, up to their 24; the app sends at most 10, after the reader's own examples, and adds them after trimming the request to 16,000 bytes, in the room `MAX_BODY_BYTES` leaves above that, so they never cost a rejection, an exclusion or a follow. They rank as likes do. A ranked paper whose closest example is one of them (a like winning a tie, a cosine of -1 included) carries `_semanticFromSeed: true`, and the answer says `seedsScored: true`, so the app names no like as the reason for that paper ("Similar to papers you liked"). An id that is not among `positiveIds` is ignored. A request with seeds names them in its `rankedBy` digest, so a final order ranked without them does not serve it; a request without them keeps its digest. A rank an order keeps (served, walked past, notable) keeps its score and its mark together, as the ranking that scored it left them, when a later page ranks again: a mark says where that score came from, whatever the later request sends. A rank of a ranking without seeds, including every order kept before `seedIds` existed, was scored by the reader's own examples alone. A work that is both a publication and one of the reader's own examples, under any id, counts as an example: the reader liked, saved or read it. The lookup of missing examples (below) reads the reader's own examples before the seeds, whatever order the groups list them in; a request without seeds keeps its order. A Worker before `seedIds` ignores it and says nothing, and the app then names no example on any paper of such a page. So deploy this Worker before the app that sends `seedIds`, and roll back in the other order: the app first, so no seeded request reaches a Worker that would rank by publications without marking them.
- When fewer than three `positiveIds` have a vector, up to ten missing ones are fetched (arXiv for arXiv ids; OpenAlex's single-work lookups, which it does not bill, for PMIDs, DOIs and OpenAlex ids), kept for 30 days (`liked_until`) and embedded within the reader's own 50,000 estimated tokens a day (subject `uid:<uid>` of the embedding ledger) and within 1.5M for all readers together (subject `embedding:readers`, a part of the same reservation), so neither one account nor many can spend the harvest's day. Once the 1.5M is spent, no reader's lookup is embedded until 00:00 UTC: the liked papers it fetched have no vector and do not rank the page (each interest group can still use recency, eligible quality and its category turns, and the groups take turns by weight), and the daily run embeds papers without a vector newest first. A first page of categories does this after it answers, so a lookup never delays the feed's first paint. With `waitForLikes: true`, which the feed sends with the paper just liked, saved or opened when it asks for papers related to it, the page waits up to 1.5 s for it before ranking, so it is ranked by that paper once the paper has a vector (a paper fetched while the 1.5M is spent has none); a lookup still running then goes on after the answer, and the page is ranked by what the corpus has, inside the app's 3.5 s timeout. A request without it, from bundles published before it, gets the lookup after the answer. That lookup waits up to 10 s: the arXiv route's longest wait for a seat (4 s), its upstream deadline (5 s) and a second for its cache read and the beat's ledger calls; `{ ids }` answers inline and waits up to 2 s for the papers it lacks.

Similarity runs in the Worker over at most 4,000 candidates from the asked lanes (the categories, the working-paper series and the follows), an equal share of the newest papers of each (of the newest arrivals for `order: 'daily'`, above), plus at most 800 from the area lanes the request reads, split the same way, so the area lanes take none of a reader's own candidates. The 800-candidate supplement bounds retrieval work without reserving places in the page. Each lane is read with its own statement in one batch (D1 refuses a compound SELECT of more than a few terms). On the main recent For You page, the same statement looks up `work_quality.score` by primary key for each returned lane row. Eligibility uses the canonical publication date stored with the score. A journal lane can carry a later date for the same work. Migration 0015 removes the score when the work reaches five citations between harvests. Ranking has two read steps. The first reads the works the request's ids name, the keys of its likes and rejections with each one's work's vector (about as many rows read as looking the works up and then reading their vectors; an id whose two keys the corpus holds reads its vector twice), the candidates, the notable lanes' window and, for "Best match" with keywords, the keyword lanes' ranks (`readKeywordRanks`, above). The second reads the candidates' vectors beside the notable lookup and the rows of the likes no group names. Cache hits skip D1 for candidate vectors and notable eligibility. A first page of the main feed can take four D1 round trips when its walk reads once, plus one for each additional walk read. A page with a like with a vector, with `skipsSeen` or with `order: 'daily'` reads its vectors beside the lookup; a page asked by number with rejections alone, notable papers and an `order` other than `daily` reads them only after the lookup, which says whether it offers a notable paper (`readDecidingVectors`, below). The candidates' vectors are read only when a positive or negative paper has a vector, in one batch (a page without likes reads them in rounds, below); otherwise recency and eligible quality decide the scores, with category turns as described above. A page asked by number (no `skipsSeen`) with rejections, no like with a vector, no notable papers and an `order` other than `daily`, which is what the app's exploration request sends, reads fewer of them (`readDecidingVectors`). Without likes, a candidate scores at most its recency plus its own eligible quality score. The page reads the highest bounds first, in its first round 100 past the ranks it needs and in each next round on to twice as far, and stops once each group's first 500 ranks, or more if `page` asks past them, can no longer change, and on a page whose groups take their categories in turns, as many of each category's within its group. Those ranks, and the pages they hold, are the ones a read of every vector gives. The ranks past them place the unread candidates as if no rejection were near them, so the order kept is not final; it says how many ranks it decided (`decided`, the larger of 500 and the end of the page), and a later page within 15 minutes that ends within them is served from it as from a final order, reading no lane or vector. A later page past them ranks again, reading every candidate lane and the vectors that decide it, so it can differ from the kept order when papers in its lanes changed in between. The app asks exploration for a random page of its first 30 ranks, so a later page above 0 within 15 minutes is served from the kept order, as main served it from a final one; a page 0 reads no kept order and ranks again, as before. Worker versions before `decided` see an order that is not final, and rank again. The vectors are read in successive rounds, with a D1 batch for any misses in each round: on to the 600 candidates with the highest upper bounds (100 past its 500 ranks), then 1,200, 2,400 and 4,800. One round does when those 600 decide the ranks; up to four are needed when many of them are near a rejection, or when an interest group has few candidates among them (a group is decided once its first 500 ranks are, or all its candidates are read, and so is each category of a group that takes them in turns, so a thin category of old papers reads on to them). On a local corpus of six cs categories and their area lane (4,402 candidates) with 24 rejections, an exploration page read 624 vector rows instead of 4,426, in one round trip as before, with the same papers; `paper-store.test.ts` pins such pages to the ones a read of every vector served. D1 returns vectors as hex text (`hex(embedding)`): about 550 bytes of JSON for a 256-dimension vector, where D1 answers a BLOB as an array of about 840 bytes and 256 numbers to parse. A greedy MMR pass chooses each group's first 150 ranks from its top 500 candidates, subtracting up to 0.3 for similarity above 0.75 to any previously chosen paper. The remaining candidates retain their base order. The pass keeps each candidate's last adjusted score, an upper bound since similarity to the chosen papers only grows, and compares only the leading candidate with the papers chosen since; it picks the same ranks, ties to the earlier candidate, as comparing every candidate on every turn. Each vector is normalized once per request, however many interest groups rank it. A Worker isolate stores decoded candidate vectors by work ID for up to 60 seconds. A revision, fold or eviction can delete a stored vector, and the next embedding pass can replace it. The TTL bounds how long a new ranking can use the old vector. Missing vectors are read from D1 on the next request, so a newly embedded work can rank immediately. Likes and rejections still read their vectors from D1. Both caches evict least recently used entries and have separate byte budgets, including allowances for entries and keys. Vectors have an 8 MiB budget, enough for about 16,000 current 256-byte vectors after the per-entry allowance. Notable eligibility has a 2 MiB budget. Both caches live in the isolate, so a hit needs no external cache lookup or serialization. What a first and a second page read from D1, and the time and memory they take, for readers of 1, 6 and 12 categories with and without likes, is measured on a local D1 by `node worker/test-support/measure-lane-reads.ts` ([results](lane-reads-measurement.md)). A page that asks for notable papers also reads the day's slice of each asked category's notable lane (`readNotableCandidates`, above: at most 250 papers a lane), with the vectors of that slice in that batch when a positive or negative paper has one: with a liked vector the whole slice, since a group that shares a notable paper with another ranks the papers the request names too (above), and otherwise less those papers. Which groups share one comes from the lookup that runs beside this read, so a page with a liked vector reads the named papers' vectors, one row each, even when no group shares a paper. The batch runs beside the lookup of which ones the lanes still offer, so it also reads the vectors of those the lookup drops; a page asked by number with rejections alone and an `order` other than `daily` waits for the lookup and reads only the offered ones. It then reads the stored ids of the closest ones, 200 at first and twice as many each time after, until it has as many unseen ones as it asked for. A page with `skipsSeen` reads the stored ids of its ranking the same way, beside that read, from the start on a first page and from where the last walk sent its first paper on a later one, and the kept order keeps each id read (`paperId`), so a page reads only the ids no page has read: a reload that passes over a thousand seen papers costs three reads, and a later page from the kept order reads none until its walk passes the ids the order holds (up to ranks 200, 600, 1,400 and so on). The kept order also keeps where each walk stopped (`walked`, `notableWalked`): with the ids read, it says which ranks at the top of the reader's ranking their filter held. The order is the reader's own, under their uid, and expires 2 hours after the last page that changed it when its pages have `skipsSeen` (`WALK_KEPT_MS`), so a reader back from a break of up to 2 hours goes on past the papers the walk passed, and 15 minutes after it otherwise (`RANKING_KEPT_MS`). The cache cannot list a reader's entries, so deleting the account does not remove them; they expire on their own (privacy.html says so). Each first page without `continues` starts an entry under a new key (a reload, a refresh or a change of interests takes a new exclusion snapshot for it), so a reader who reloads often holds several entries in that location at once until they expire. The follows' page keeps the session's snapshot after a change of follows. A change to the set of follow lanes gives the page a new key. Adding a taxonomy leaf alone keeps the same key because the leaf travels only in `categories`. A work the corpus has dropped since a page left its id on the order (merged into another, or evicted) has no row when the page reads its papers: the walk goes on past it, and the order loses its id, so no later page reads or counts it. When the walk finds no paper the filter lacks, the page `page` names goes on past such a work the same way; it still starts at the rank `page` names, so it can send again the papers that the page before it reached past dropped works, which the app does not list twice. The ids the order holds after it can name dropped works too, so the walk on reads them again rather than trust them: however many works the corpus dropped, and whatever the page's size, that costs one more walk of the ids and one more read of the papers, not a read per page of dropped works. Whatever the filter holds, a walk reads at most the ids of the whole ranking: up to 4,826 candidates after the ranks carried from the ranking before it, which are the ranks served by number (at most 3,000) or, when they reach further, the ranks walked past. The ranks walked past grow with the session: papers its filters held or its pages sent, works the corpus dropped and empty ranks. When a page with `skipsSeen` ranks again, it carries every one of them still among its candidates, so none comes back after it leaves the filter, and of the others (a category the app no longer asks for, a work the corpus dropped) the first 4,800 passed, which the filter is the least likely to hold, and no empty rank; the notable papers walked past are carried the same way, with at most 3,000 others. So an order holds at most about 9,600 ranks and 6,000 notable papers, about 1.1 MB, even for a filter that holds every paper and another category on each page. A walk reads ids up to ranks 200, 600, 1,400, 3,000, 6,200 and 12,600, so a ranking of up to 12,600 ranks takes at most six reads; the notable papers, up to 3,000 after the ones walked past, are read the same way. A page that ranks keeps an order that is not final when the ranks it served reach the last one, so the next page ranks again, as a first page does: those ranks are the ones its walk went through, or, when the walk found no paper the filter lacks, the page `page` names. The follows' page walks its own ranking too: one more read after its ranking, with no notable read beside it. A page reads no notable papers when its ranking has no candidate, or, paged by number, when the page is past the end of it. A notable lane holds its listing of 100 papers a year and, for 14 days, the papers the listings before it dropped (`work_lanes.listed_until`, below). A paper also stays past the window, so the read applies the window again: from 1 January, the year that left it gives no notable card. The first page keeps the ranked order in this location's cache, with the notable papers' order beside it, under a key from the verified uid and the request. Each later page that changes it (the pages served, the ids read, where a walk stopped) writes it again, so it lasts from the last such page. Later pages, and a first page with `continues`, read only their own papers from it, and rank again when it is gone. They also rank again when the order is more than 15 minutes old (`rankedAt`), or was ranked by other inputs (`rankedBy`, below): the ranks served and walked past, and the notable papers walked past, stay, and the rest is ranked again after them. A paper liked or rejected since (on an exact request, excluded since) leaves its rank empty, so a page that finds nothing unseen and falls back on the page `page` names does not send it again. A page asked by number keeps every rank at its place; a walk drops the empty ranks and the others past the 4,800 it carries, so its fallback page is counted over the ranks that remain and starts further down by the ranks dropped before its first paper. Each page still checks which of the notable papers its reader has not seen, reading the ids no page has read. The whole order is kept once the work after the answer has run, and only if every followed lane the request asks for had finished its first harvest (`lane_state`) before the page read its candidates, whoever followed it first, that work stored no liked paper or vector, and the order has papers left to serve. Otherwise only the ranks already served or walked past, and the notable papers walked past, are kept: the next page ranks again and goes on after them, so a paper that arrived since starts on that page and no paper already served or passed over comes back. The client freezes its exclusion snapshot until a fresh feed load and retains it in the account-scoped feed snapshot across reloads and mode switches. Cache eviction therefore does not remove newly viewed rows before applying the existing page offset. The exclusion snapshot, page size and whether the page asks for notable papers enter the cache key, with the follows' lanes (and `order` when it is `daily`, and `walk` when a daily page without `exact` names its run, above) for a page with `skipsSeen`, and the set of lanes and `order` for one without it; an exact request adds `exact` and its areas, and with `skipsSeen` its categories. A page with `skipsSeen` puts its categories, the order of its lanes, `order`, the likes, the rejections and the interest groups (in order, each with its categories, example categories, likes and weight to two decimals) into `rankedBy`, a SHA-256 digest, not the ids: the app asks for the reader's first ten categories by their interests, plans the groups again with each first page, and asks for `relevance` past a lean toward older papers, all of which change within a session, and a change, like a like or a rejection, ranks the papers the reader has not reached again while the session goes on past the ones it passed. A page without `skipsSeen` puts the order of its lanes, the likes, the rejections and the groups there. An exact request also puts `exact` and its areas there. A page that sends `groups`, other than a daily one that asks for no notable papers, also puts there the version of the groups' ranking (`GROUPS_RANKING`, 2026-11-13: notable papers by group, and, unless the page is daily, a group without likes with its categories in turns; 2026-11-24 for the main For You pages that add the quality score), so after a deploy, or a rollback, that ranks those pages otherwise from the same inputs, a kept order is not served as it was: the next page ranks again after the ranks served and walked past, and no page mixes the two rankings. A daily page that sends `groups` and asks for no notable papers, which is what the app's Most recent sends, is ranked as before and keeps the `rankedBy` it had. The order is kept under `store-ranking-v5/`; Worker versions that keep a plain list of ranks use `store-ranking/`, and those before `walked` and `rankedBy` use `store-ranking-v4/`, so after a rollback or a deploy neither version reads the other's entries, and a reader's next page is ranked again.

If a fresh load has no client-usable papers or seen fallback after filtering, it restarts once from page zero with an empty exclusion snapshot. This preserves the existing bounded seen-but-unacted-on fallback even when older curated IDs fall outside the 200-ID snapshot. Positive/rejection exclusions and the client’s full curated and known-paper filters still apply; automatic pagination keeps its ten-page ceiling.

The client sends its main page as interest groups (`planInterestGroups` in `src/utils/interest-memory.ts`). Each area the reader picked at onboarding, or that the app has already learned, is an established group of its own, listed first in the order of its first subarea in the reader's ranking (Pablo's ruling of 2026-11-13). It weighs the square root of one plus the reader's examples filed under that area (likes, saves and long reads, however old): every area weighs 1 before any example, an area with one example takes about 60% of the page beside an area without any (√2 against 1), with eight about 75% (3 against 1), and at most 5, since the profile keeps 24 examples an area (`MAX_POSITIVE_EXAMPLES_PER_AREA` in `src/utils/interaction-profile.ts`), so no area's examples push another picked area off the page. Each area or subarea the reader added later (`users/{uid}.addedPreferences`) is a group of its own until the app learns it: an added area weighs 2 down to 1 as it learns, and an added subarea 1 down to 0. An added subarea has a group of its own only in an area that holds a selected subarea the reader did not add, and joins its area's group once learned; an area whose selected subareas were all added is one group, and becomes an established group whole once learned, weighing then by its examples (so 8 examples move it from about 1.1 to 3). Selecting again a subarea the reader removed restores it as established; it is not added. The request asks for 10 categories: one for each group, and the rest shared by weight, largest remainder first, among the groups that are not a single added subarea, each in the order of its categories in the reader's ranking; with more than 10 groups the heaviest stay. The plan is made on a list's first page and on the first page loaded after a restore, and kept for the pages after it, with up to 24 positives, each group's newest likes, saves and long reads: first each group's share by weight, then the heaviest groups' next ones in the room the others leave, and each group sends every one of its own among the 24, so an area with most of the likes ranks by as many of them as the 24 hold, not only its weight's share. An established group's positives are the examples of its own area and of every area the reader never picked, which count toward no group's weight, and never those of another area the reader picked. Only what the reader removed (`deselectedPreferences`, less what they selected again) sleeps: no group's positives hold the examples of a removed subarea, or those filed under the key of an area the reader left (one with a removed subarea and none selected) or under an arXiv category of it with no leaf. A like of a subarea of that area the reader never picked still ranks. So a like of an area the reader never picked ranks every established group, as before groups, when there is one: a reader whose every pick was added has none, and such a like ranks nothing. A group's `exampleCategories` are its area's leaves but the removed ones. Only when the request sends a like of no area, the one like the Worker places by them, does the first established group's also hold every leaf of the areas the reader never picked, less the removed ones, so such a like of one of those areas ranks that group alone (2026-11-14). Listed in every group, those leaves would crowd the rejections of a reader of six to eight areas out of the 16,000 bytes. Its followed request ranks by the same positives and alone asks for the categories of followed topics. It requests two exploration papers from nearby categories on the first page, alongside the main and followed requests, with the existing request deadline. Exclusions are limited to 6,000 JSON bytes; to keep the complete request below 16 KiB, the client first drops the copies of a like that several groups hold, as long as one group keeps it, then negative IDs, then exclusions if needed. New fields are optional: older clients can call the new Worker, and newer clients accept an older Worker without semantic scores. Deploy the Worker first, then the Firestore rules, then the frontend on Vercel: an interests edit writes `deselectedPreferences` and `addedPreferences` to `users/{uid}`, and rules without those keys refuse it. Never roll the rules back to a version without both keys while a frontend that writes them is live. Neither side requires a schema migration.

A group that runs out of papers gives its turns to groups with candidates, and the reader's recent-versus-classics signal decides how many notable papers the feed shows.

The account keeps subarea IDs in `users/{uid}.preferences`. A document written before 24 November 2026 may also hold an `interestMix` preset and an `areaPreferences` map (a priority and a plain-word level per area), both retired by ENG-229. Nothing reads them, and saving interests deletes both. The Firestore rules still accept the two keys because every client write merges into the whole document, and a key the allowlist does not name would refuse every write on such an account.

`/store/feed`, `/recommendations` and `/lists/attribute` are retired. Current
clients use `/store/papers` and link-only public lists. Older bundles must refresh
before the Worker with these removals is deployed.

The `30 2 * * *` cron starts one `PaperHarvestWorkflow` instance per UTC day (`worker/paper-harvest.ts`):
1. Each arXiv OAI-PMH set (`cs`, `math`, `physics`, `stat`, `eess`, `econ`, `q-fin`) from the day in `lane_state`, keeping papers first submitted in the last 90 days, with a 5 s pause between pages and arXiv's `Retry-After` on a 503. A `Retry-After` over 5 minutes, a fourth 503 in a row or a request failing three times ends that set and the ones after it for the run; they start from the same day next time.
2. Every category lane of every other source (`worker/paper-sources.ts`), through the same Worker routes, request builders and mappers the browser used to call per reader: arXiv label searches for the engineering leaves, PubMed for medicine and biology (records with or without an abstract: the query leaves out editorials, letters and comments without one, and ingestion leaves out errata, retraction notices, expressions of concern, news, obituaries, biographies, portraits, interviews and introductory articles by the publication type `PUBTYPE_MAP` gives them, and stores an article typed `Retracted Publication` under no lane, step 5), journal articles, with or without an abstract, from OpenAlex's core sources for the 39 leaves of the generated topic map, arXiv's areas included: the 14 accepted in #236 and the 25 the admission gate passes on the 2026-10-23 sample, each asking only for the sampled topics found on target (`openAlexTopicFilterForLeaf`, topic IDs sorted; up to 5 pages a lane, at most 195 of the harvest's 4,000 daily OpenAlex list calls; the map, its evidence and the gate are in `scripts/README-openalex-leaf-topics.md`), the newest articles, with or without an abstract, of the journals (and for computer science, statistics and electrical engineering the proceedings) a labelled sample found on target for each of 80 leaves of physics, mathematics, computer science, statistics, electrical engineering, economics, finance and engineering, filed under the leaf as a topic lane's are (`openalex-venues`, one request a page naming all the leaf's sources, with the type and any topic or author-count filter its sample asked; `openAlexVenueFilterForLeaf` over `worker/openalex-leaf-venues.generated.ts`; up to 5 pages on a lane's first night and 3 after, read whatever their dates since a journal can date a month's issue by its first day, about 133 list calls a night, 240 at most and 152 on the first night, and in step 5 about 33 OpenAlex refresh calls and 96 Crossref type calls a night for their papers; the lists, their evidence, the gate and the leaves without a lane are in `scripts/README-openalex-leaf-venues.md`), the OpenAlex working-paper series, the 200 newest core journal articles, with or without an abstract, of each of the ten areas the feed fills from arXiv other than statistics, and of chemistry (`openalex-areas`, by the field or subfields that label a card with the area, `openAlexLabelFilterForArea`, less the working-paper series the review rule lists, which OpenAlex also lists as core journal articles, and for electrical engineering less Biomedical Engineering; one page a night and two on a lane's first run, so 11 list calls a night), the newest ChemRxiv preprints that OpenAlex labels Chemistry, filed under chemistry's area lane (`openalex-chemrxiv`, which names the source, so `is_core` does not apply; 791 in the 90 days to 2026-10-27, about 9 a day; one page of 200 a night, the lane's first night included, since a reader's page reads at most the newest 800 rows of an area lane), bioRxiv, Europe PMC, CORE (3 s between requests: it limits its pace), OSTI, NASA NTRS, NASA ADS or INSPIRE, OpenReview and Hugging Face (`domainSourceRequests`). OpenAlex called 89 of those 791 preprints closed, though ChemRxiv lets anyone read them. The store keeps OpenAlex's answer, and the card reads a paper whose own DOI is ChemRxiv's as open and opens that DOI (`accessStatusForPaper` in `src/utils/paper-status.ts`, `openTargetsForPaper` in `src/utils/paper-open-targets.ts`), so a journal article with a DOI of its own keeps its own answer when it merges with its preprint. A lane pages until the source reaches what its previous run had, within a page allowance. A refusal naming a short wait (a minute's ceiling, a pace beat) is waited out, twice at most per page and for 90 s at most per lane, well inside the step's 10-minute timeout; a longer refusal or one past that allowance ends that lane's turn. So does a quota ledger that cannot answer the OpenAlex relay, and one that answers PubMed's minute ceiling with an error. When the ledger's Durable Object cannot be reached, each PubMed and arXiv label-search lane fails on its own without asking its provider; when it answers with an error, `/arxiv` asks arXiv without its pace beat, as it does for readers. Each lane has its own persisted Workflow step and retry boundary; a step that fails past its retries passes over only that lane, which is harvested again the next day. Steps can execute within the same Worker invocation and accumulate its CPU usage; a new step is not a fresh CPU allowance. D1 errors escape the provider-failure handler so the Workflow can retry the lane instead of silently discarding it. A followed lane records its outcome in a separate retried step, so a failed bookkeeping write neither repeats the provider request nor marks unfinished work as served. Exhausted D1 retries leave the lane due for a later run. The OpenAlex topic, venue, area and ChemRxiv lanes and the series may spend 3,000 of the nightly run's 3,700 OpenAlex units (subject `openalex:harvest:categories`), so the followed lanes' 700 is still there when step 4 starts. PubMed's daily pages hold only days of a large category, so after the initial embedding passes each of its lanes also reads up to 60 pages further back a run, in twelve steps of five to bound the work replayed by a retry, from the page after the last one stored, about 25 pages a minute under PubMed's shared minute ceiling (`backfillLane`, `lane_state.backfill_until` and `backfill_page`, migration 0005). A backfill's listing ends at the day the backfill began, so new records do not move its pages, and the backfill ends at the 90-day window, the end of the listing, the route's last page (100), or once the lane holds the 4,000 papers the feed reads. A refusal past a step's own 90 s of waits, a quota ledger that cannot answer, or a page that fails ends that step at that page, where the lane's next step or run goes on; a step that fails past its retries skips the lane's remaining steps for the run. Scopus is not harvested while `VITE_SCOPUS_ENABLED` is off.
3. The notable lane of each of those 39 leaves, of each leaf without a topic lane that a blind sample of the most-cited articles admitted (`openAlexNotableFilterForLeaf` over `src/data/open-alex-notable-leaf-topics.generated.ts`; the gate, its candidates by OpenAlex subfield or topic and the evidence are in `scripts/README-openalex-leaf-topics.md`, "Notable sample"), and of each leaf with a venue lane that a blind sample of its journals' most-cited articles admitted (`OPENALEX_NOTABLE_VENUE_LEAVES`; `scripts/README-openalex-leaf-venues.md`, "Notable sample"), `openalex-notable`: for each of the ten calendar years before the current one, OpenAlex's 100 most-cited articles published that year, with or without an abstract, from core sources of the leaf's topic filter or of the notable sample's topics, or from the journals of the leaf's venue lane, core or not (one page a year, 2016 to 2025 in 2026: `openAlexNotableListingFilter`, `notableListedYear`, `NOTABLE_PER_YEAR`, `sort=cited_by_count:desc`). The current year is left out because its papers are the 90-day lanes' too. That is ten list calls a lane, reserved from the 3,000 units the category lanes may spend (step 2); in the nightly run they come right after step 2, whose OpenAlex calls are at most 451 (195 for the topic lanes, 240 for the venue lanes, 11 for the area lanes, 1 for ChemRxiv, 4 for the working-paper series; 160 more on the venue lanes’ first run, 11 more on the area lanes’). A night lists every lane never harvested, then the lanes due again, the oldest harvest first: for each source, at most 8 of its lanes, or a seventh of them once it has more than 56, so that every lane is still re-listed about weekly and its listing never lapses while it waits (`notableLaneJobs`, `NOTABLE_LANES_PER_NIGHT`, `notableLanesPerNight`); a lane is due seven UTC days after its last harvest. Migration 0011 deletes the harvest marks that the weekly listing before ENG-129 left on all 39 lanes. It is applied right after the Worker that lists by year is deployed and before the harvest is triggered, so the first run lists all 39 lanes by year for 390 units (at most 840 of the 3,000 with step 2's category, venue, area and series lanes), and a later night at most 80 for re-listings while the lanes are 56 or fewer (ten per lane re-listed; 220 a night with 149 lanes). The cap bounds the CPU that re-listings add to one Worker invocation, since a lane re-ingests up to 1,000 rows. Nights 2 to 7 list no notable lane. From night 8 each lane is re-listed about weekly, each re-listing adding only the papers new to a year's 100: with 39 lanes, 8 on four nights of each week, the remaining 7 on the fifth and none on two (5.6 a night on average); with the 79 lanes of ENG-138, 12 on six nights and 7 on the seventh (120 units on a full night). The 44 leaves the journal sample admitted on 2026-10-26 bring the OpenAlex notable lanes to 123: 440 units on the night they are first listed, and about 176 a night on average once each is re-listed weekly. The six leaves a topic sample admitted later that day bring them to 129: 60 units on their first night, about 184 a night on average after, and at most 19 lanes (190 units) re-listed on one night. Lanes that first listed on the same night fall due together a week on, and the last of them is re-listed within six nights after that, at most 13 days after their first listing, one night before that listing's papers would leave the lane (below). A lane refused or failed records no harvest: a new lane is listed again the next night, and a due one stays ahead of the lanes harvested after it. A notable lane's papers are kept whatever their age while its listings renew them, and the embedding pass reaches them after the newer papers. A paper the listing no longer returns leaves the lane 14 days after the last listing that did (`work_lanes.listed_until`, migration 0010), even when a like, its date or another lane keeps it in the corpus. The listing brings OpenAlex's current citation counts for the papers it returns, so the enrichment's 14-day refresh passes over those the listing files (`renewsEnrichment`) and asks only for one it no longer files (no longer named, or named with a placeholder title the store turns away), however long the corpus keeps it (a recent or liked one), and for one without an abstract, which the listing does not renew so that the refresh asks for its abstract again, as the abstract retries also do while the paper is young (`ABSTRACT_RETRY_DAYS`, step 5), or with a PubMed id, which it does not renew so that the refresh reads a `Retracted Publication` type PubMed added from Europe PMC while OpenAlex's `is_retracted` is still false (about one OpenAlex call per 50 such papers every 14 days; nearly every paper of the 26 medicine and biology notable lanes has a PubMed id, about 26,000 papers, which adds about 260 OpenAlex refresh calls and 650 Crossref type calls a week, with their iCite and Europe PMC calls); refreshing about 39,000 papers would otherwise add about 390 OpenAlex calls a week. A paper new to a lane gets the first enrichment every new paper gets (step 5), which needs no OpenAlex call for OpenAlex's own record. It asks Crossref for the type of its DOI, a call that also brings an abstract the paper lacks (20 DOIs a call: about 1,750 calls for the about 35,000 papers new on the first night, a few a week after); Semantic Scholar's batch call, one a step, for an abstract still missing; and iCite and Europe PMC for one with a PubMed id, such as a medicine or biology lane's paper.
4. Every followed lane written in the last 14 days and not waiting after a failed harvest (below), up to 400, the longest due first: a lane is due from its last harvest or, if it was never harvested, from when it was first followed (`followed_lanes.registered_at`, migration 0007), and among lanes due from the same time the most recently written comes first. They are read from OpenAlex for entities and keyword lanes (each of a keyword lane's searches is billed as ten list calls: one a night, and one or two more on the nights of its first and weekly listings, above), arXiv for authors known by name, OpenAIRE and OpenAlex for projects. An entity's page holds its newest 50 works; a journal's holds its newest 100 articles and reviews (`type:article|review`, `FOLLOWED_JOURNAL_TYPE_FILTER`, so not its editorials, letters, errata and paratext, with or without an abstract; a paper another lane lists joins the journal's lane only if it is of those types, and a paper the lane holds leaves it once a later record or an enrichment gives it another type, keeping its other lanes; the type is the stored row's, which the record merged last sets, so an ADS listing calling the paper `inproceedings` takes it out until the journal's next listing files it again), one list call a night for every feed that holds it and two on its first run. In the 90 days to 2026-10-25 the American Economic Review published 24 articles, Nature 1,122 and PLOS ONE 3,480, about two days of PLOS ONE a page. Followed lanes may spend 1,000 of the harvest's 4,000 OpenAlex units a day. This nightly refresh has 700 of the nightly run's 3,700, a part with a ledger subject of its own (`openalex:harvest:follows`) that the relay reserves in the same transaction as that share and the day's ceiling (`HARVEST_OPENALEX_PARTS`). The runs new follows start have the other 300 as a share of their own (subject `openalex:harvest:new-follows`, `OPENALEX_NEW_FOLLOWS_DAILY_UNITS`), which nothing in the nightly run spends, enrichment included: a follow added after the run is still harvested at once. They spend from 00:00 UTC, and once their 300 are spent their OpenAlex and OpenAIRE lanes wait for this refresh. Neither spends the other's. Once the 700 are spent, the run's remaining OpenAlex and OpenAIRE followed lanes keep their turn for the next night; each project lane still asks OpenAIRE before OpenAlex refuses it. A refusal is not a turn and adds no wait: a 429 from the ledger (a share, a part, the day's ceiling, arXiv's pace beat), OpenAlex's own 429, which the relay passes on, or a quota ledger that cannot answer an OpenAlex or OpenAIRE lane, which sends nothing to OpenAlex and ends that lane's step. A harvest that fails otherwise is the lane's turn: the lane is due again from the start of the next UTC day, behind every lane harvested before then (`followed_lanes.retry_at`, migration 0007); a hard stop such as a step timeout or CPU limit retries that lane up to twice before recording its next turn. This can repeat provider calls within the existing shared budgets. A D1 failure instead leaves the previous turn unchanged, and the next lane proceeds even if recording an outcome exhausts its own retries. A 5xx, a timeout, arXiv's or OpenAIRE's own 429, a 4xx other than the three below (a 401 or 403 refusing our key or client, a 404), or, for an arXiv author-name lane, a quota ledger that cannot be reached costs the lane that turn and no more, so an outage of any length leaves no wait behind it; a search OpenAlex keeps failing that way spends ten units on each of its turns, twenty on the night its weekly listing is due. When a provider rejects the lane's request itself, with a 400, 414 or 422, each further rejection in a row makes the lane wait longer: 2 nights, then 4, then 7 at most (`followed_lanes.failed_turns`). A search OpenAlex keeps answering with a 400 still spends ten units each time it is asked, twenty on the night its weekly listing is due; from its fourth rejection in a row it is asked no sooner than 7 nights later, then after every lane harvested before that date. A rejection that answers every lane alike, such as a 400 to every search after a change at OpenAlex, leaves each lane it reached waiting; once that is fixed, `npx wrangler d1 execute PAPER_STORE --remote --command "UPDATE followed_lanes SET failed_turns = 0, retry_at = NULL"` gives them their turns back. A harvest clears both columns; `lane_state.harvested_through` moves only on a harvest. While demand stays above the share, a lane can go unrefreshed for more than a day. Asking for a lane again, or following new ones, does not move a lane ahead of one due earlier: the lanes an account follows after another reader's lane was refreshed, however many, wait behind it. Every lane takes its turn, so an account that follows many lanes takes a matching share of the 700 and lengthens every lane's wait. The 50 lanes a reader may write a day bound that: the at most 750 lanes one account keeps followed, or 240 if all are keywords, which count as three. With one account following 40 new keywords a day and asking again daily for all of them, another reader's lane went at most 5 nights without a refresh over 48 simulated nights (13 with a keyword counted as one lane; 6 when a followed search was one request a night, before keyword lanes had their two listings; measured 2026-11-14). The refresh does not know which account follows a lane, so such an account can still take all of the 700 on a night.
5. Enrichment of new papers (`worker/paper-enrichment.ts`): OpenAlex's citations, topics, authors with their affiliations, the work's institutions and access by arXiv id, DOI or OpenAlex id, up to 25 arXiv ids or 50 DOIs or OpenAlex ids a request, answered on one page of up to 100 works so that a value OpenAlex answers with two works does not push the last papers' works off the page, in a filter no longer than the 2,000 characters the relay forwards (`OPENALEX_PARAM_MAX_LENGTH`; it drops a longer one and the request would go out unfiltered), so long DOIs take more requests (50 fit up to 38 characters each, 39 at 50 characters) and a DOI too long for a filter of its own, over about 1,996 characters, is not asked; iCite for the PubMed ids papers were stored with, and Europe PMC also for the ones OpenAlex has just given them, so their abstracts come in the same pass; Crossref's type for OpenAlex's own records. An OpenAlex, PubMed, NASA ADS, Europe PMC, CORE, OSTI or NASA record without an abstract takes the first one found, in this order: for an OpenAlex record, arXiv's by its arXiv id and INSPIRE's by DOI for a physics paper; then Crossref's, from the calls that bring the OpenAlex records' types (the first of its JATS abstracts, its heading dropped and a structured abstract's section titles kept as labels, `Background: `, as PubMed's and Europe PMC's records keep theirs; each formula in its TeX spelling, entities decoded); and Semantic Scholar's from one batch call of up to 500 DOIs a step, which reserves a unit of the `s2` minute ceiling and its one-a-second beat that `/sources/s2` and `/related` share (`/enrich/s2` in `SHARED_MINUTE_CEILINGS`). A record whose type has no abstract (`editorial`, `letter`, `erratum`, `paratext`) is not asked for one, and text shorter than 40 or longer than 6,000 characters, or text that opens as a funding note, thanks or a disclaimer, is not taken as one (`isPlausibleAbstract` in `src/utils/open-alex-abstract.ts`). A refused reservation sends nothing. A paper still without an abstract (shorter than 40 characters, the test `renewsEnrichment` uses) is asked again while it is young: each time it passes 1, 2, 4, 8 or 16 days from its date after its last enrichment (`ABSTRACT_RETRY_DAYS`), worked out from `published` and `enriched_at` with no column of its own, which makes about five asks in its first two and a half weeks. After the last, the 14-day refresh asks again, and a notable listing does not postpone that refresh for a paper without an abstract (step 3). A retry asks the sources a first enrichment asks, and OpenAlex as the refresh does, for OpenAlex's own records too; it does not ask Crossref again once an enrichment has been counted, since that one brought Crossref's type and abstract. OpenAlex types the paper again at every retry, so a retry that gets no type from Crossref, because it does not ask or because its Crossref call fails, keeps the book or book-review type Crossref gave the stored paper, and the paper stays out of the lanes. A refresh takes only the answer Crossref gives it: when that call fails, the paper takes OpenAlex's type, so a book OpenAlex types an article is filed again until a later refresh hears Crossref. Each step takes the new papers first, then OpenAlex's misses (below), then the retries due, newest first, then the refresh. A harvest run's retries are counted for at most 300 OpenAlex calls (`ABSTRACT_RETRY_UNITS`, about 15,000 papers asked by their OpenAlex ids). The count is made before the calls, as the filters a step's retries would take if they were asked apart, each paper's ids together, and the calls sent can pass it. The step's request lists every paper's id before the journal DOIs, among the step's other papers, so DOIs long enough for the 2,000-character limit to split a filter can take more filters than were counted: 4 calls sent against 3 counted in a probe with DOIs of 700 and 1,200 characters, and 2 against 2 with DOIs of 30. A call OpenAlex answers with a 429 and a wait of up to 60 seconds is sent again once and counted once. The nightly run's share of the day's ledger (below) counts every call sent and stays the hard limit. A step's retries go on after the last paper the step before read, so no paper is retried twice in one run; each step that retries logs `Abstract retries` with its papers and the OpenAlex calls counted for them. A paper whose type has no abstract is read and passed over after the query's limit, so a step's retries can read a full page of such papers and ask none. The run then goes on: the next step reads on after them, and the enrichment ends when a step has nothing to ask and the retries have no call or paper left. The 300 belong to one full run: `enrichPending` starts each run with them, and the run's steps carry what is left. A step the Workflow runs again after a failure starts with the allowance it had, so the failed attempt's calls are not counted: such a run can make more than 300 and retry a paper twice. The cron starts one run a UTC day and a run for new follows enriches nothing, so a night normally has them once. A second full run on the same UTC day, such as one started with `npx wrangler workflows trigger papertok-paper-harvest`, has another 300 and starts again from the newest paper. The first run's retries are dated, so the second asks only the papers due by then: those the first did not retry, those whose retry OpenAlex did not answer, and those that have passed another age since. Both runs' calls come out of the same day's share of the ledger (below). A Crossref call of 20 DOIs or a Europe PMC search of 100 ids that the source refuses loses only those. One that fails or times out ends that source for the step, since in an outage each later call would wait out its own 15 seconds: what the calls before it brought is kept, and its ids and those of the calls not sent count as unanswered. A paper still without an abstract that a failed source was asked for or did not reach (a Crossref call or Europe PMC search that was refused, failed or not sent, a Semantic Scholar batch refused or failed) has had its enrichment interrupted. An interrupted first enrichment of a paper younger than 14 days is not counted: the paper records its own date as its enrichment date and -1 in `enrich_misses` (`UNCOUNTED`), so from a day old it is due at once, and a later step of the same run can retry it, within the run's 300 counted calls. Its retries ask Crossref too, until an enrichment no source interrupts sets `enrich_misses` back to 0 (the values the column holds, and the update a Worker rollback needs: after the commands below). An older paper's interrupted first enrichment is counted, and it waits for its next age or its refresh. An interrupted retry records the time it asked, as any retry does, and leaves `enrich_misses` as it was, so the paper is asked next at its next age, and after the 16-day retry at its refresh, 14 days later. While Crossref, Europe PMC or Semantic Scholar keeps failing, a paper's retries therefore keep to its schedule (only an interrupted first enrichment adds an ask, one at most): for a paper first enriched a day old, the retries at 2, 4, 8 and 16 days and one refresh in 32 nights, 5 OpenAlex calls where an ask every night made 26 (the tests of `worker/paper-enrichment.test.ts` that fail a source every night). The cost is that an abstract the failed source holds waits for the paper's next age once the source answers again: up to 8 days between ages, and 14 after the last. A retry that OpenAlex itself does not answer writes no mark: the run's enrichment ends with that step, and the next run asks the paper again. An abstract taken from Crossref or Semantic Scholar names that source in the paper's `abstractSource` (`crossref`, `semanticscholar`); arXiv's and INSPIRE's do not. A merge that moves the text to another record of the paper moves the field with it, and when the source a row was built from lists the paper with an abstract of its own, that text replaces the recovered one and the field goes, with Semantic Scholar's entry in `sources.enrichedBy`, since a stored row takes nothing else from Semantic Scholar. The card and its abstract sheet show the credit under the text, `Abstract: Semantic Scholar` linked back to Semantic Scholar with `utm_source=api`, or `Abstract: Crossref` without a link (`sourceAttribution` in `src/utils/source-attribution.ts`). In the app, a Semantic Scholar record's own abstract, from a search or an author's name-only results, names Semantic Scholar too (`SemanticScholarAdapter`), so another record of the paper that takes that text credits it. A stored copy of the paper keeps the field beside the text it stores (the interaction's `paper` map, which a like, a save or a read mark writes, and the `savedPapers` document; `storedAbstractSource` in `src/models/paper.ts`), so the paper page opened from Liked, Saved or a list credits the same source; copies an earlier frontend stored have none. Each of those writes merges into the stored copy, so one that stores a text without a credit deletes the field (`copyForMergeWrite` in `src/utils/stored-copy-write.ts`), and a save that stores no text leaves the stored text and its credit. The Firestore rules accept the field on a `savedPapers` document as `crossref` or `semanticscholar` only: deploy them before the frontend that writes it, because rules without the key refuse saving a paper whose abstract one of those sources supplied. Never roll the rules back to a version without the key while `savedPapers` documents hold it: the rules check the stored document with the write merged in, so they would refuse every later save of such a paper that keeps the key, as every save from an earlier frontend does. A public list's page shows the stored text without a credit. Rows recovered before ENG-109 have no `abstractSource`, only the source's entry in `sources.enrichedBy`, so their card says `With data from Semantic Scholar` for a Semantic Scholar abstract and credits no one for a Crossref one. The terms of both sources await a legal decision (ENG-109); as read on 2026-10-25, Crossref's [REST API page](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) asks for no sign-up and says almost none of its metadata is subject to copyright, except abstracts, which may be copyrighted by publishers or authors; Semantic Scholar's [API License Agreement](https://www.semanticscholar.org/product/api/license) grants a limited licence, which it may end at any time, to access and display its data, asks for attribution to Semantic Scholar on the website or materials that use it (Section 4), names no rule for abstracts, and does not clearly allow storing them as this store does. The feed does not show a book or book review, a record whose `publicationType` or `sourceType` is `erratum`, `retraction` (a retraction notice), `dataset`, `peer-review`, `paratext` or `supplementary-materials`, or a retracted paper: one OpenAlex marks retracted, or whose PubMed or Europe PMC record has the type `Retracted Publication` (`isFeedPublication` in `src/services/feed-publication-rules.ts`). Where such a paper still shows (search, the explorer, the public paper page, and a list holding a paper liked or saved while it was marked retracted), its card's status chip, under About this paper, reads `Retracted` over every other review status, preprint included (`reviewTagForPaper` in `src/utils/paper-status.ts`); the card face and the AI explanation do not mention it. A like or a save keeps the retraction, and no other status, in the interaction's copy of the paper (`serializeLibraryPaper`); the `savedPapers` document keeps no status, and a list, its session cache and the paper page keep a retraction any copy or provider records (`withPublicationEvidenceOf` in `src/models/paper.ts`). A copy stored without one, before this change or before any provider reported the retraction, reads as a preprint (`paperLegacyAdapter`) in a list, and on the public paper page until a provider answers. OpenAlex's notable listing leaves out the papers OpenAlex marks retracted and Europe PMC's those PubMed types as retracted; ADS's cannot, so a notable paper ADS listed is offered only once this step has looked it up in OpenAlex (`readNotableCandidates` in `worker/paper-store.ts`). One OpenAlex does not know, or with no arXiv id or DOI to ask by, is offered after that attempt, without a retraction check. The enrichment's requests and the OpenAlex lanes' select `is_retracted`, which the mappers read as `publicationStatus: 'retracted'`. PubMed's mapper (`mapPubmedSummary`, for the PubMed lanes and search) and Europe PMC's (`mapEuropePmcRecord`, for its lanes and the enrichment of every paper with a PubMed id) read the type `Retracted Publication` the same way, from `pubtype` and `pubTypeList`; a record without it says nothing of a retraction. A paper stored before PubMed typed it retracted is marked when a PubMed lane or a Europe PMC category lane lists it again, or else at its next enrichment refresh, every 14 days, from Europe PMC's record; a notable listing does not postpone that refresh for a paper with a PubMed id (step 3). Europe PMC's notable listing leaves such a paper out rather than marking it, so it leaves that lane 14 days later. A PubMed lane lists only the last 90 days, so for an older paper the refresh is usually what marks it. A paper whose OpenAlex lookups ran out (a fourth miss) is refreshed no more, so only a PubMed or Europe PMC category lane's listing marks it, and a Europe PMC call that fails leaves the mark for the next refresh. Ingestion turns away a record of such a type, and a stored paper leaves every lane once enrichment gives it such a type. A retracted record is stored under no lane instead, so a reader's like of it still ranks their feed, and a stored paper leaves every lane once any record of it says it is retracted. `PaperBuilder.merge` keeps a retraction whichever record states it, and eviction keeps a retracted paper until its keeping date (step 7), so a listing of it before that date, from any source, does not bring it back. The mark stays while the stored row lives, even if OpenAlex later clears `is_retracted` (an absent field and `false` read alike); to show such a paper again, remove `publicationStatus` from its row in `works` with `wrangler d1 execute`. A retracted record joins the stored row any of its keys names, its title keys included, as every record does (`workKeys`), so a correction republished under the same title and first author joins the retracted row and is withdrawn with it. When OpenAlex answers an arXiv id with two works, as when it holds an eprint apart from the journal's article, a retracted one's answer is the one kept. OpenAlex can also hold the journal's article apart, without the arXiv location, so a paper asked by its arXiv id that has a journal's DOI (not arXiv's `10.48550/arxiv.*`) is asked by that DOI too, in the same pass and budget, and takes the retraction and, when larger, the reference count (below) from that answer, which does not list OpenAlex in `sources.enrichedBy`: a paper the arXiv id does not find is still a miss, asked again as below. That is one more OpenAlex call per 50 such papers with typical DOIs, about half as many again as the arXiv lookups, which take 25 papers a call, and more calls when the DOIs are long; a paper whose DOI is too long to ask gets no retraction check by it. A DOI holding `,` or `|`, such as two DOIs a record lists in one field, is not asked by either route: OpenAlex reads both as filter separators, so it would refuse the whole call and stop the pass (`normalizeEnrichmentDoi` in `src/utils/feed-enrichment.ts`). A paper OpenAlex does not know yet is asked again after 3, 6 and 9 days. OpenAlex calls, the abstract retries' included, spend the nightly run's 3,700 of the harvest's share of the day's ledger (the `feed` tier under **Budget tiers**), whatever the lanes before them left of it, with no part of their own, and never the new follows' 300; a spent share or day leaves the rest for the next run. With typical DOIs, a batch of 500 and its two embedding steps (step 6) make about 150 subrequests of the one Worker invocation a run's steps share (**Paper store** above): 152 in the test that counts a batch of arXiv papers with short journal DOIs and one paper that asks every other source, all answering empty (30 OpenAlex relay calls, 20 by arXiv id and 10 by DOI, with their 60 cache and 30 ledger calls; one Crossref, one Europe PMC and one iCite call, iCite's with its 2 cache calls; Semantic Scholar's call with its 2 ledger calls, the minute ceiling and the beat; 2 D1 calls; and 11 for each embedding step: 8 Workers AI calls, the claim, the write and the ledger call), so 150 such batches stay within half of `limits.subrequests`. Longer DOIs add OpenAlex calls only (measured on that batch: 47 OpenAlex calls and 220 subrequests with 100-character DOIs, 145 and 612 with 400-character ones), and the harvest's OpenAlex share bounds those for the whole run instead: the enrichment stops at the first call the share refuses, so a run makes at most about 3,700, about 15,000 subrequests with their cache and ledger calls, fewer than the 18,000 the OpenAlex calls of 150 typical batches take. These figures leave out the shared OpenAlex store (`readShared` and `writeShared` in `worker/openalex-api.ts`), which the test's environment lacks: each OpenAlex miss also reads it, and writes the answer to it. If Cloudflare counts those as subrequests, an OpenAlex call is about 6, a typical batch about 210, the run's OpenAlex calls about 22,000, and the subtotal before budget readings and paper quality, with two more for each of the harvest's 4,000 daily OpenAlex calls, about 74,000.
6. Each enrichment batch is embedded immediately, by its returned work identifiers, before the next batch is enriched. This avoids waiting for the whole enrichment backlog and avoids embedding an unprocessed paper just before its abstract changes. After the final enrichment batch and its embeddings, the nightly run embeds the newest remaining papers without a vector, from their title and abstract, or the title alone for a paper without an abstract, until `EMBEDDING_DAILY_TOKEN_LIMIT` is reserved. Each step claims 256 and passes its cursor (the last paper it claimed, newest first and then by id) to the next, which reads on from there; before the cursor every step read the index from the newest paper down past every paper with a vector, 100-270 thousand rows and up to 6.7 s of D1 a step (2026-11-29 to 2026-12-05). A paper above the cursor that loses its claim or its vector waits for the next run. The ceiling is 7.5M estimated tokens, at most about 8,100 neurons, inside the free 10,000 a day with room for the PDF conversions. A day's new papers (about 5,000) stay inside it, and an older backlog drains behind them. The ceiling was 60M (up to ~$0.60 a day past the free allocation: 60M estimated tokens are at most 64,500 neurons) twice. From 2026-10-22, the first backlog and then the notable lanes' first by-year listing (step 3, migration 0011) were embedded; the listing's run enriched and embedded about 60,000 papers on 2026-10-25. On 2026-10-26, the papers the new notable listings brought in that day were embedded: the lanes ENG-138 added, ADS's listing of the arXiv categories, the journal lanes and Europe PMC's. Each time no work was left without a vector that evening (0 of 377,596 at 19:39 UTC on 2026-10-26), and `wrangler.toml` returned to the free allocation. A re-listing adds only the papers new to a year's 100. Raising the ceiling to drain a later backlog sooner is a spending decision (`AGENTS.md`). Nothing lowers it by itself: set it back to 7.5M in `wrangler.toml`, and deploy, once fewer than 5,000 works lack a vector, counted with the query there. The day's usage so far counts against the new value: deployed on a day that already spent more, it embeds nothing until 00:00 UTC. Historical backfill runs after these passes, followed by embedding of its new records. All passes share the same daily budget; there is no access-status priority. Each pass claims the papers it embeds for 10 minutes (`works.embedding_claimed_until`, migration 0006), so passes that overlap (this one, a follow run's, a reader's lookup) never embed one paper twice. A step reads each work it passes from the index `works_embedding_claim` (migration 0017), which holds the claim: through `works_published` it read every work's row, overflow pages included, 290-970 thousand rows and 8.7-28.5 s of D1 a step over the whole corpus (2026-12-13 to 2026-12-20).
7. Eviction, after embedding: each lane keeps its newest 4,000 papers by date, the most a page can rank from a category, the series or a follow (a page reads fewer of an area lane's, whose older articles can still be filed under a leaf at step 9), and past them each paper filed in it 7 days or more after its date, for 14 days after it was filed (`arrived`, above; `LATE_ARRIVAL_DAYS`, `LATE_ARRIVAL_KEPT_DAYS`), which only a `daily` page reaches; a notable lane drops a paper 14 days after the listing that last returned it, so it holds up to 1,000 papers, 100 of each year, for each of its listings (2,000 for a leaf with two), plus those that left its listings in the last 14 days; a paper goes once no category lane, notable lane, the working-paper series, an area lane or a lane in `followed_lanes` holds it, or past its keeping date (90 days after publication, 14 days after a specialist source, a notable lane or a followed lane last listed it), unless a reader ranked their feed by it or looked it up in the last 30 days (`liked_until`). A retracted paper, which no lane holds, stays until its keeping date, which each listing of it renews, so a listing in the meantime finds it retracted instead of filing it again; for this the step reads the stored paper of a work no lane keeps. A topic lane nobody follows keeps nothing on its own, so someone who follows that topic later starts without the older papers only its lane held, until the follow's harvest lists them. Trimming removes at most 500 memberships from each of ten crowded lanes per step, passing over a lane whose rows past its newest 4,000 are all kept that way. Eviction then scans 500 work identifiers per step using a primary-key cursor. Each transaction first removes the scanned works' memberships in author, institution, concept and journal (`source:`) lanes not in `followed_lanes`, whether or not the work stays. It then rechecks retention, deletes eligible works and removes their keys, vectors and memberships. The first nightly run after deploying the Worker that files author, institution and concept lanes only for followed entities removes the memberships in unfollowed lanes of those kinds that earlier Workers filed: about 3.4M of the corpus's 4.2M lane rows on 2026-10-24. The workflow saves each cursor, so a failed step resumes without repeating a full-corpus deletion.
8. Thin leaves (`thinLeaves`), after eviction: the step lists every leaf with fewer than 300 papers in its lane published in the last 30 days, fewest first, and stores nothing. The whole list goes to the Worker's log as one line (`<n> leaves under 300 papers in 30 days: <leaf>:<recent> …`; see [Logs](#logs)); the step's output holds the count and the 30 thinnest (`thinLeavesReport`), because the Workflows API keeps a step's output cut at about 1,000 characters, ending in `[truncated output]`, whatever `--truncate-output-limit` is passed to `npx wrangler workflows instances describe papertok-paper-harvest harvest-<YYYY-MM-DD>`. `latest` can name a run for new follows, which has no such step. Propose a listed leaf to the OpenAlex topic-lane gate in `scripts/README-openalex-leaf-topics.md`.
9. Leaf filing (`worker/leaf-filing.ts`), after embedding. A paper of an area lane that a leaf of the area also holds (by its arXiv version's categories or a leaf's own lane) leaves the area lane. In an area with a rule in `LEAF_FILING_RULES`, each arXiv leaf with at least 50 vectors of papers whose primary arXiv category it is gets a centroid, the mean of the newest 500, stored in `leaf_centroids` (migration 0009) in place of the last run's, and a paper whose vector reaches the rule's similarity to its closest centroid, by the rule's margin over the next one, is filed under that leaf instead. No area has a rule: calibrated on labelled journal articles, leaving out those a venue or topic lane already files, no area reached 90% held-out precision over 30 or more decided filings ([evidence](leaf-filing-calibration.md)). So no centroid is computed, and a journal article no leaf's lane holds stays at area level. `node worker/test-support/calibrate-leaf-filing.ts <dataset.json> [held-out.json]` chooses each area's rule from labelled articles and reports its held-out precision, recall and share filed. `node worker/test-support/evaluate-leaf-filing.ts <store.sqlite | store.sql>` reports, for each area and candidate rule, how many held-out arXiv papers the rule files and how many of those under their own category, and how many papers of the area's lane it would file.
10. After leaf filing, the run prunes expired quality data, looks up author h-indexes and computes [paper quality](#nightly-paper-quality).

The notable lane of each of the 83 leaves that are arXiv categories also has an ADS listing in step 3, `ads-notable` (`ADS_NOTABLE_LEAVES` in `worker/paper-sources.ts`); for the 15 leaves without an OpenAlex notable listing it is the only one, and for each of them a blind sample of its own papers passed, so its listing keeps only those (`ADS_NOTABLE_OWN_CLASS_LEAVES`; the gate and its evidence are in `scripts/README-ads-notable.md`). For each of the same ten years it lists NASA ADS's 100 most-cited papers of the arXiv class, preprints and published versions alike: journal articles, arXiv's records and conference papers (`fetchAdsNotable` in `worker/physics-api.ts`: `q=arxiv_class:"<leaf>" year:<year> doctype:(article OR eprint OR inproceedings)`, `sort=citation_count desc`, `rows=100`); every ADS query of the Worker, the physics route's too, asks for those three types. ADS's `arxiv_class` names every class a paper is listed in, arXiv's primary class first, so cross-listed papers count. For the 15 leaves of `ADS_NOTABLE_OWN_CLASS_LEAVES` the listing keeps only the papers arXiv files under the leaf first: it asks for the bibcodes and classes of the year's 2,000 most-cited papers of the class (`fl=bibcode,arxiv_class`, `rows=2000`, waiting up to 15 seconds), then for the records of the first 100 of them whose first class is the leaf (`q=bibcode:(…)`), so a year can list fewer than 100. No sample gates the other 68 listings. They are filed under the same lane and kept as OpenAlex's listing is, so a lane with both listings holds up to 2,000 papers. A paper both listings name is one work in the lane, kept until 14 days after the later listing, with the higher of the two citation counts (`PaperBuilder.merge`). ADS's listing does not renew the enrichment, so the 14-day refresh asks OpenAlex for a paper only ADS lists; OpenAlex's own listing renews one both name. Every ADS job never harvested runs on its first night, as OpenAlex's do; the jobs due again are capped per source, so ADS re-lists at most 12 of its 83 lanes a night (`notableLanesPerNight` of its own jobs), and a source whose listings keep failing does not hold back the other's re-listings. That is ten ADS calls a lane, twenty for each of the 15 filtered ones: 980 to list all 83 lanes, and at most 240 a night for re-listings, within the 5,000 search calls a day ADS allows a token (its `X-RateLimit-Limit` header), which the physics category lanes (step 2) also use. The listing needs `NASA_ADS_API_TOKEN`; without it each ADS job fails. ADS answers a spent day with 429; the lane then records no harvest and is listed again the next night.

The notable lane of each medicine and biology leaf whose Europe PMC sample passed (`EUROPE_PMC_NOTABLE_QUERIES`; `scripts/README-europepmc-notable.md`) also has a Europe PMC listing in step 3, `europepmc-notable`: for each of the same ten years, the 100 most-cited records first published that year that the leaf's query matches, PubMed's and the preprint servers' alike, without retracted papers, retraction notices, errata, or editorials, letters and comments without an abstract (`query=<the leaf's query> AND FIRST_PDATE:[<year>-01-01 TO <year>-12-31] AND (SRC:MED OR SRC:PPR) NOT …`, `resultType=core`, `pageSize=100`, a 15-second deadline), filed and kept as the other notable listings are. The leaf's query is the one its sample asked: the leaf's label in the title, abstract or keywords, as the category lanes ask (`europePmcLabelQuery`), its MeSH descriptors, or its journals. Like ADS's, it does not renew the enrichment, and its jobs due again have their own share. That is ten Europe PMC calls a lane, without a key.

A new or emptied database needs a harvest before a frontend that reads it is published: apply the migrations (0011, which cleared the marks of the weekly notable listing once, finds none to clear), deploy the Worker, start a run with `npx wrangler workflows trigger papertok-paper-harvest`, and wait for its lanes to fill. Until then the feed answers an empty first page with an empty state that asks the reader to add topics or check again, and retries only a failed request on its own; the `app_error` it sends keeps `reason: empty`.

Nightly enrichment stores in `works.paper`, as `openAlexReferenceCount`, the largest `referenced_works_count` OpenAlex has reported to it for a paper: among the works OpenAlex answers the paper's id with (an eprint it holds apart from the journal's article often reports 0) and, for a paper asked by its arXiv id, the work its journal's DOI finds (step 5), and over every enrichment, so a smaller count reported later does not replace it. A value that is not a safe whole number of 0 or more is not stored. `POST /store/papers` does not serve the field, and the app's own OpenAlex lookups do not keep it. A reported zero usually means OpenAlex has no reference list yet. It does not establish that the paper has no references. Existing rows receive the field at their next enrichment that asks OpenAlex, normally on the 14-day refresh. There is no backfill. Papers whose primary source is OpenAlex skip the first OpenAlex enrichment. A notable listing can keep renewing a row's enrichment date, so that row may receive the count late or never.

Records of one paper from several sources merge with `PaperBuilder.merge` into the row any of their identifiers names; the row keeps the id readers already hold. A merge that changes the title or abstract drops the vector for the next embedding pass. The stored row is the base of every later harvest's and enrichment's merge. Once a batch is saved, a separate step (`upgradeWorkingPapers`, ENG-133) makes each working-paper row OpenAlex started the journal's reviewed row when the batch holds OpenAlex's own journal-article record filed under it (by work id or DOI), with a publisher's DOI: the row keeps its id, takes the article's DOI, landing page, text and date (in each of its lanes too), is filed under the lanes the article's record names (`recordLanes`, so a reader who follows a coauthor only the article names finds the row on its first listing), and follows the article's own listing for title and abstract (`openAlexId`), never the working paper's. The evidence is that one record, never a merged row. Records from other sources (PubMed, Europe PMC, an arXiv eprint naming its journal, CORE, OSTI) and rows other sources started merge as before; upgrading them is ENG-145. A journal record (`isJournalRecord`: OpenAlex's record typed `article`, reviewed, under a publisher's DOI, whose primary source is a journal that can carry an article by the criterion `openAlexIsJournalArticle` reads too, `isJournalArticleSource`) gives the row its topics, primary topic and type in any order of arrival (ENG-165). Any other record (the working paper, a preprint, another provider's record, or a row merged from records, even under the journal record's DOI) fills only a topic or primary topic the journal record left empty and leaves the type. A merged row that a journal record leads brings that record's to a row none leads yet, and never replaces them in a row one does. OpenAlex's own record of that DOI listed again, in such a journal and no working paper, replaces them: OpenAlex can retype an article as an editorial. If Explorer receives that editorial first, it keeps its classification when a cached page contributes a merged row led by the same article. In the store a batch first merges its records of one paper into one row (`ingestPapers`), and that row replaces nothing in a stored row a journal record leads; OpenAlex's own record in the batch of the version that leads the stored row then gives it its topics, primary topic and, when that record reads published, its type (`PaperBuilder.relistJournalVersion`), whatever else the batch lists. A weekly notable listing of the article and its working paper renews the row's enrichment date, so without that step a new topic would wait for an enrichment that never comes. A row that stays the working paper (its DOI and `false`) keeps the working paper's the same way until the upgrade makes it the journal's. A row that stops being the working paper some other way (in a browser's merge, or a row another source started) takes the next record's, as before ENG-165. The review answer still reads the type the records give the row, which a row showing another keeps in `sources.recordsType`: OpenAlex's record of the eprint listing the published copy reopens the answer, though the row shows `article`. A row stored before ENG-165 keeps what its last record gave it until the journal record is listed again; nothing is backfilled, and each such row is written once more when a listing or enrichment first records which journal record leads it. The row keeps what `merge` records in `sources` about the records it merged (`arxivDoiOnly`, `deniedElsewhere`, `journalRecordDoi`, `peerReviewedByDoi`, `peerReviewedByDoiComplete`, `recordsType`). A row merged before `peerReviewedByDoi` existed lacks its earlier records' entries and has no `peerReviewedByDoiComplete`; nothing is backfilled. Later harvests add their records' entries to such a row. A `false` among them counts, but no `true` among them confirms review, and a merge with such a row does not keep a `true` the way a merge of complete rows does (`repeatsTrue`, `keepsConfirmed`), whether the store merges the row or a browser merges the served copy. Only a row built again from all its records holds every answer; the store never rebuilds a row in place, so such a row stays incomplete until eviction removes it. The first run backfills 90 days of arXiv and each lane's first pages; embedding the backlog takes several daily runs.

When the source a row was built from lists the paper again, as arXiv does with a new version, its title and abstract replace the stored ones; other sources only fill a missing abstract. A listing without an abstract keeps the stored one, unless that opens as a funding note, thanks or a disclaimer (`opensAsFrontMatter`): a row filed with one before `isPlausibleAbstract` refused it loses it when its source lists the paper again, which also drops its vector; the paper then awaits an abstract, which a young paper's retries and the 14-day refresh look for in the other sources (steps 3 and 5). Hugging Face copies arXiv's title and abstract, so a row it started takes arXiv's new versions and not its own copy. That change drops the vector too. After the arXiv sets, each run copies the vectors of the arXiv-only store (migration 0001) to rows that have none, but only while a row keeps the title and abstract that vector was computed from.

```bash
npx wrangler d1 migrations apply PAPER_STORE --local        # or --remote before deploying (0012 before the Worker that writes `arrived`, above; 0014 before the nightly paper-quality step, 0015 before enabling quality in For You, 0016, an index the retry of OpenAlex's misses reads (step 5), and 0017, an index the embedding claim reads (step 6), each before or after its Worker, but outside the 02:30 UTC harvest and the readers' busiest hours: building one reads every row of `works` once, during which D1 answers nothing else (0016 several seconds; 0017 about as long as a nightly embedding step's 8.7-28.5 s, near D1's 30 s limit for a query), and without it its query reads nearly every work; after an error, check `d1_migrations` and `sqlite_master` before applying again; 0011 came after its deploy: step 3)
npx wrangler dev --port 8787 --test-scheduled
curl "http://localhost:8787/__scheduled?cron=30+2+*+*+*"    # starts a harvest on local D1; embeddings use the remote AI binding; also runs the receipt cleanup against the Firestore project in .dev.vars
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"     # one ping of local D1
npx wrangler workflows instances list papertok-paper-harvest  # production runs
```

A Worker version from before `peerReviewedByDoiComplete` keeps that mark on a row it merges but files none of the merged record's answers in `peerReviewedByDoi`. A marked row it merges can then lack a record's `false` and read reviewed against it once current code merges the row again. The store does that after current code is deployed again, but browsers do it at once: a Worker rollback leaves the frontend on current code, which merges the rows that Worker serves with other records in search results, followed lanes and OpenAlex enrichment. So remove the mark from every row right after rolling the Worker back to such a version:

```bash
npx wrangler d1 execute PAPER_STORE --remote --command "UPDATE works SET paper = json_remove(paper, '$.sources.peerReviewedByDoiComplete') WHERE json_extract(paper, '$.sources.peerReviewedByDoiComplete') IS NOT NULL"
```

Each row then reads as one merged before the map existed. The older version adds no mark to the rows it merges later, so this one update also covers the next deploy of current code. A harvest that was running at the rollback can still write the mark: if `npx wrangler workflows instances list papertok-paper-harvest` shows one running, run the update again when it ends. A card served before the update can still show from a browser's feed snapshot for up to 15 minutes, and for up to three days when the feed's first load fails (`lastVisitCards` in `src/context/feed-snapshot.ts`).

A Worker version from before ENG-165 reads a row's review evidence from the type the row shows, and keeps `sources.recordsType` and `sources.journalRecordDoi` on a row it merges, unchanged, while it changes the row's type and topics. Current code would then read a stale `recordsType`. So, right after rolling the Worker back to such a version, run these two commands in this order. The first takes each row that holds `recordsType` out of its journals' lanes (`source:`) when that type is one a journal's lane does not admit (`FOLLOWED_JOURNAL_WORK_TYPES`: `article`, `review`). The older version never does this on a later write, because it takes a row out of those lanes only when the stored type admitted it. The second gives each such row that type and removes both marks:

```bash
npx wrangler d1 execute PAPER_STORE --remote --command "DELETE FROM work_lanes WHERE lane LIKE 'source:%' AND work_id IN (SELECT id FROM works WHERE json_extract(paper, '$.sources.recordsType') NOT IN ('article', 'review'))"
npx wrangler d1 execute PAPER_STORE --remote --command "UPDATE works SET paper = json_remove(CASE WHEN json_extract(paper, '$.sources.recordsType') IS NULL THEN paper ELSE json_set(paper, '$.publicationType', json_extract(paper, '$.sources.recordsType')) END, '$.sources.recordsType', '$.sources.journalRecordDoi') WHERE json_extract(paper, '$.sources.recordsType') IS NOT NULL OR json_extract(paper, '$.sources.journalRecordDoi') IS NOT NULL"
```

Each row then shows the type the older version would have given it, is served in a journal's lane only if that type admits it, and keeps its topics until a record replaces them. A row the older version retyped before the commands gets the stale type back instead, and leaves its journals' lanes when that stale type does not admit it. As above, run both again, in the same order, after a harvest that was running at the rollback ends, and expect browsers' feed snapshots to show cards served before them for up to three days.

`works.enrich_misses` holds 0 before a paper's first enrichment and after a counted one, 1 to 4 for the times in a row OpenAlex did not know the paper and, since the abstract retries (step 5), -1 (`UNCOUNTED` in `worker/paper-enrichment.ts`). An enrichment other than a retry writes -1 in place of a counted one's 0 when a failed source interrupted it and the paper is younger than 14 days: a first enrichment, the one in which OpenAlex first knows a paper it had missed, or a refresh of a paper dated later than its enrichment date. An interrupted retry leaves the value as it was, so a row can keep -1 after its paper turns 14 days old, until an enrichment no source interrupts, or a refresh once the paper is 14 days old, writes 0. The `enriched_at` of a row with -1 holds the paper's own date, or the time of its last retry. No migration adds the value: the column is `INTEGER NOT NULL DEFAULT 0` with no check (migration 0002, whose comment names only the misses). The retries and the refresh take `enrich_misses <= 0`. The notable listing's renewal (`renewsEnrichment`, step 3) takes `= 0`, so it passes over such a row and does not put off its refresh.

A Worker version from before the abstract retries selects a row with -1 in none of its enrichment queries (`enriched_at IS NULL`, `enrich_misses BETWEEN 1 AND 3`, `enrich_misses = 0`). While that version runs, the paper is never enriched again: no enrichment refreshes its counts or its retraction status, or asks for its abstract, for as long as the store keeps the row. So after rolling the Worker back to such a version, whatever the rollback is meant to undo, mark those rows counted:

```bash
npx wrangler d1 execute PAPER_STORE --remote --command "UPDATE works SET enrich_misses = 0 WHERE enrich_misses = -1"
```

The older version then refreshes each of those rows once its `enriched_at` is more than 14 days old. As with the mark above, a harvest that was running at the rollback can still write -1: if one is running, run the update again when it ends. Once current code is deployed again, those rows read as counted: their retries no longer ask Crossref, and their refresh does.

### Nightly paper quality

The 02:30 UTC harvest runs [paper-quality.ts](paper-quality.ts) after filing area papers under leaves. Migration [0014](migrations/0014_work_quality.sql) creates two tables. [Migration 0015](migrations/0015-work-quality-citations.sql) removes any existing scores for papers with at least five citations and removes their score when a paper update reaches that threshold. The nightly job maintains both tables. For You reads the stored score from `work_quality` when ranking eligible pages.

- `openalex_author_impact` stores the OpenAlex author ID and h-index. For a batch the job accepts, `fetched_at` records when it last asked about the author, even if the response omitted that ID. An omitted or malformed record preserves a cached value and leaves a new author NULL. A valid `summary_stats` object with a null or absent `h_index` replaces even a cached value with NULL. A reported zero stays zero. Refresh is due 30 days after `fetched_at`, and pruning after 365 days.
- `work_quality` stores a row only while a paper has a positive signal. Its columns give the highest known h-index among the selected authors, positive Hugging Face votes, each weighted contribution and the capped sum. The publication date indexes expiry for retained papers. Deleting a work cascades to its quality row.

The job reads papers newer than the 90-day cutoff, including future publication dates, newest first with work ID breaking ties. Papers with at least five known citations lose any stored note. An unknown count (missing or stored as zero with `citationCountKnown: false`) remains eligible, so an uncounted arXiv paper can qualify through Hugging Face votes.

For bylines of up to 30 authors, the job reads the first author and the last three in `works.paper.authors`. It looks up missing author IDs first in batches of up to 100, then refreshes eligible cached authors in order of oldest fetch. Each billed list spends one of the nightly share’s 3,700 units and one of the 2,500 allowed for author lookups. After the 2026-11-23 harvest finished at 04:27 UTC, `/health/openalex/budget` reported 870 feed units used across the nightly run and new follows. At least 2,830 units remained under the nightly cap. Author lookups can spend only what remains under both that cap and the feed tier’s 95% ceiling after enrichment. Readers cannot spend the harvest’s reserved share, but harvest spending counts toward each reader tier’s ceiling (see [The harvest’s part of the day](#harvest-share)).

The first load of the measured 90-day corpus takes about 6,900 lookups for 693,790 distinct authors at 100 per call. Allowing about 115 more lookups per day for new authors, the first load takes about three nights if all 2,500 units are available each night. After that, the job looks up only missing authors and those due for refresh.

Author lookups wait up to 60 seconds for an OpenAlex 429, once per batch and at most three times across discovery and refresh each night. A further refusal, a provider outage or a malformed list ends the phase for the night and leaves the batch due. A credential rejection or an unexpected error fails the phase. Scoring still runs with the evidence already in D1.

When a discovery batch of at least 20 authors returns no valid requested records, the job logs its size and first author ID and ends author lookups for the night, so refresh waits until the next run. The relay checks lists from the edge cache and shared KV. If neither has a list the batch accepts, the relay asks OpenAlex. An upstream answer that fails the same check goes into neither cache. During refresh, an empty list advances the fetch date and preserves each cached h-index, so the next batch gets its turn. A D1 failure retries the page and can reuse an accepted shared answer for two hours.

A second pass computes scores from the stored h-index, including values still waiting for refresh, and positive `huggingFaceUpvotes`.

Each contribution is its cap times `min(1, log1p(value) / log1p(100))`. The author contribution reaches 0.035 at h = 100, and votes reach 0.025 at 100 votes. Their sum stops at 0.05. The job removes rows whose signals disappear and leaves unchanged scores unwritten.

### Conference evidence

Corpus papers can carry `acceptedConference` with a catalogue ID, display label,
optional event year and one of two text sources.

- **OpenReview** (`openreview`) records a venue assignment. The venue text must
  match a catalogue entry and the venue ID must identify the same conference’s
  main meeting or the NeurIPS Datasets and Benchmarks track. Any year in the
  venue text must agree with the ID.
- **arXiv** (`arxiv-comment`) records the author’s claim of acceptance,
  publication or presentation. A proceedings citation, camera-ready statement
  or recognised presentation format can also identify the venue. The Worker
  matches the whole destination in the acceptance statement. It checks link
  text, including decoded URL paths, for workshop and other rejection cues
  before removing links from venue matching. It discards the comment.

OpenAlex attribution is deferred because one source ID can cover both main
and companion proceedings. If the two texts name different conferences,
OpenReview decides. For the same conference, either text can supply the event
year. Conflicting years leave it absent. A fresh listing replaces its own
evidence, so a withdrawal can clear a mark. When two corpus rows fold into one,
the Worker combines their text evidence. The mark is independent of
`conference` and `publicationStatus`.

Findings proceedings have their own catalogue entries, and a comment that says
"Findings" never marks the main conference. "EMNLP 2026 Findings", "EMNLP 2026
(Findings)" and "Findings of the Association for Computational Linguistics:
EMNLP 2026" name the EMNLP Findings entry, with its year. In arXiv comments the
NeurIPS Datasets and Benchmarks track and its 2026 successor, the Evaluations
and Datasets (E&D) track, count as the main meeting; "ED" alone does not.

Every clause in an arXiv comment must identify the same acceptance or match a
recognised neutral form. These include page, figure and table counts (with any
appendix, supplementary material or checklist), resource links, a code and data
availability note, an equal-contribution or joint-first-author label, a named
corresponding author, the IEEE copyright notice and a camera-ready or accepted
version label. Any other note leaves the paper unmarked. "Will be accepted"
is not an acceptance. A bare poster, oral or spotlight presentation qualifies at
NeurIPS, ICML and ICLR. CVPR, ICCV and ECCV also qualify for oral presentations.

Strict acronyms require an eligible primary arXiv category or OpenReview lane.
Some short spellings have narrower category rules because other meetings use
the same initials. A strict acronym needs a year right after it, separated by
at most four spaces, apostrophes, hyphens, closing parentheses or commas
("ICDM, 2026"). When the destination holds only one year, the acronym may stand
apart from it ("the 2026 ACM CCS"). A destination with no catalogue term can
still name a conference by its full title of three words or more, if exactly
one entry matches; category rules do not apply to that match. A destination
that says "International" matches only an entry whose title says it too
("International Conference on Natural Language Processing" is not KONVENS), and
one of more than 40 words is not compared. If a year would
fall after the next UTC calendar year, the Worker refuses the whole mark. An
abbreviated number can name an edition.
Regenerate the [catalogue](conference-catalogue.generated.ts) from the local
terms and rules with `node scripts/generate-conference-catalogue.mjs /path/to/catalogo-final.json`.
The [recognizer](accepted-conference.ts) applies the attribution and venue rules.

On November 23, 2026, the strict rules marked 55,091 of 173,779 versioned
comments in the local catalogue sample (31.70%, down from 58,070). On the
recorded arXiv listing for that day, they marked 51 of the 808 records with
comments (6.31%, down from 57).

An older Worker checks only `payload.lanes`, so it ignores
`arxivConferenceBackfill` and runs the full nightly harvest a second time,
spending that night's provider budgets. Before triggering the reload, run
`curl -s https://api.papertok.app/health` and confirm that `version.id`
matches the version ID printed by the deploy. You can also find that ID with
`npx wrangler deployments list`.

Run the 30-day reload after each recognizer change. Wait for any earlier reload
to finish and run outside the nightly harvest, for example between 12:00 and
13:00 UTC. Set `WORKER_VERSION_ID` to the deployed version ID you checked above.
The instance ID prevents duplicate runs for that version.

```sh
npx wrangler workflows trigger papertok-paper-harvest '{"arxivConferenceBackfill":true}' --id "arxiv-conference-${WORKER_VERSION_ID:?}"
```

By default the reload reads arXiv OAI updates for the 30 UTC dates ending on
the run date. To read another range, add `backfillFrom` and `backfillUntil`
(`YYYY-MM-DD`, both inclusive) and put the start date in the instance ID:

```sh
npx wrangler workflows trigger papertok-paper-harvest '{"arxivConferenceBackfill":true,"backfillFrom":"2026-09-07","backfillUntil":"2026-10-25"}' --id "arxiv-conference-${WORKER_VERSION_ID:?}-2026-09-07"
```

Either field may be omitted: the start then defaults to 29 days before the run
date and the end to the run date. The run fails before asking arXiv if a date
is malformed, the start follows the end, the end follows the run date, the range
covers more than 60 dates, or a range is given without `arxivConferenceBackfill`.
Cover a longer period with several runs, one after another, each finished
before the next starts and none overlapping the 02:30 UTC nightly harvest. A
run refused for its range fails again on restart; trigger a new instance.

For existing works the reload sets, replaces or clears the arXiv-comment mark according
to the current comment. OpenReview marks take precedence. A changed row also
gets a stamp at least one millisecond above its previous value. A listing that
updates the row between the read and write keeps its decision. Each request
step reports `set`, `changed` and `cleared` counts. Replaying unchanged records
writes nothing. After a failure, restart the instance.

The nightly harvest skips papers first submitted more than 90 days ago. For
those works this reload can correct a mark only if arXiv lists an update within
the dates it reads. If two arXiv records on one page map to one work and disagree,
the reload clears its arXiv mark. The store keeps no history of conflicts across
separate folds, so later evidence can restore a mark.

Library copies store the corpus row stamp in `corpusUpdatedAt`. When the app
receives a newer row it adopts that row’s mark, including a withdrawal. Two
copies with the same stamp and different marks leave the card unmarked. Until
the device receives the correction, its library can show the earlier mark.

Deploy the Worker first and the Firestore rules **before merging the app
into main**, when Vercel publishes it. Every save of a corpus paper writes
the revision field, including papers without a mark. Keep compatible rules
after an app rollback. Firestore checks the merged document, so restoring
rules that disallow the field would refuse subsequent saves of documents
that already carry it.

### Study type and trial registration

The paper store keeps optional study type and trial registration metadata in
the existing paper JSON. PubMed publication types (including the Europe PMC
mirror) and specific OpenAlex study design IDs supply the study type. OpenAlex
assigns those design IDs with its own automated tagging. A generic review or
article type supplies no label. The merge retains the more specific
meta-analysis label when the record also says systematic review.

PubMed EFetch supplies ClinicalTrials.gov secondary source IDs, which take
precedence over IDs mentioned in abstracts. The ingestion and abstract
recovery paths can also read an NCT ID from abstracts they already receive.
The card links the ID to the registry. The timing of registration remains
unknown.
These requests use the existing provider budgets. Stored rows gain the fields
when a listing or enrichment supplies them. The interaction's paper copy
keeps the fields for Liked and Saved. Firestore interaction writes merge a
key for the selected label into `paper.studyTypes`. Reads apply the same
precedence to those keys and the legacy `paper.studyType` value. An older
write that lost a label can recover it when another copy supplies it.

## Deployment

```bash
npx wrangler secret put OPENALEX_API_KEY # required since Feb 2026; without it OpenAlex runs on the $0.10/day anonymous budget
npx wrangler secret put SEMANTIC_SCHOLAR_API_KEY # required in practice, not optional -- see below; set 2026-09-02
npx wrangler secret put OPENCITATIONS_ACCESS_TOKEN # optional, recommended for production traffic
npx wrangler secret put UNPAYWALL_EMAIL # the contact Unpaywall is asked with, by /oa and, for SFX libraries, /access (app@papertok.io when unset)
npx wrangler secret put ANTHROPIC_API_KEY # sk-ant-... key from platform.claude.com; the AI provider since 2026-11-19 (AI_PROVIDER = "anthropic"); until it is set the AI routes answer AI_NOT_CONFIGURED
npx wrangler secret put NAN_API_KEY # sk-... personal key from nan.builders; only used while AI_PROVIDER = "nan" (the key that was set expired on 2026-11-15)
npx wrangler secret put GEMINI_API_KEY # only used while AI_PROVIDER = "gemini"
npx wrangler secret put CARTESIA_API_KEY # sk_car_... from play.cartesia.ai; the voice /tts/paragraph tries first
npx wrangler secret put ELEVENLABS_API_KEY # sk_... from elevenlabs.io; the voice when Cartesia cannot; with neither key /tts/paragraph answers 503 AI_NOT_CONFIGURED
npx wrangler r2 bucket create papertok-tts-audio # once, before the first deploy that binds TTS_AUDIO
npx wrangler secret put CORE_API_KEY # optional, raises CORE rate limits
npx wrangler secret put OPENREVIEW_USERNAME # the email of an OpenReview account made for this Worker, with no second factor and no author, reviewer or chair role anywhere; with OPENREVIEW_PASSWORD, lets /sources/openreview?id= and share pages load a paper by its forum id
npx wrangler secret put OPENREVIEW_PASSWORD # without both, a lookup by id answers 503 OPENREVIEW_NOT_CONFIGURED; the search is unaffected
npx wrangler secret put NCBI_API_KEY # optional, raises PubMed E-utilities from 3 to 10 req/s
npx wrangler secret put NASA_ADS_API_TOKEN # optional for the physics route, where INSPIRE answers until it is set; the ADS notable listing (harvest step 3) needs it
npx wrangler secret put SCOPUS_PROXY_URL # https://<project>.deno.dev -- see proxy/README.md
npx wrangler secret put SCOPUS_PROXY_SECRET # shared with the egress; the Elsevier key itself never lives here
npx wrangler secret put RESEND_API_KEY
npx wrangler secret put GETFTR_API_KEY # optional; /access asks GetFTR first once set (GETFTR_API_URL overrides the endpoint)
npx wrangler secret put POSTHOG_PROJECT_TOKEN # PostHog's public project token; error reports are off until set (see Error monitoring)
npx wrangler secret put ZOTERO_CLIENT_KEY # the client key of the PaperTok application registered at zotero.org/oauth/apps; the /zotero routes answer 503 ZOTERO_NOT_CONFIGURED without the three
npx wrangler secret put ZOTERO_CLIENT_SECRET # that application's client secret
npx wrangler secret put ZOTERO_TOKEN_KEY # at least 32 random characters; seals each reader's Zotero key. Changing it disconnects every account
npx wrangler secret put ORCID_CLIENT_ID # the client id (APP-...) of PaperTok's public API client at orcid.org/developer-tools, or at sandbox.orcid.org while ORCID_ENVIRONMENT is "sandbox"; the /orcid routes answer 503 ORCID_NOT_CONFIGURED without both
npx wrangler secret put ORCID_CLIENT_SECRET # that client's secret
openssl rand -hex 32 | npx wrangler secret put MCP_AGENT_TOKEN_SECRET # at least 32 random characters; signs the agent tokens of /mcp/token. Without it that route and a /mcp request that presents a token answer 503, and /mcp without a token is unaffected. Changing it refuses every token already issued
npm run worker:deploy:dry-run
npm run worker:deploy -- --tag "$(git rev-parse --short HEAD)" # GET /health then names this commit
```

After every Worker deploy, run `node scripts/production-smoke.ts` from the
repository root and confirm the reported version tag matches the deployed
commit. The script checks Worker health, AI provider availability, ORCID's
sign-in challenge, public MCP search, guest paper discovery and the website.
It makes one AI health request and limits MCP search to OpenAlex.

GitHub Actions runs the same script daily and on manual dispatch. A failed run
opens or updates **Production smoke check failing** with the failed probes.
The next successful run closes that issue.

### Email digest subscription deploy

Moving the digest subscription from KV into one Durable Object per reader (ENG-163) ships in two deploys, because KV reads can be stale and a Worker from before this change deletes KV on an unsubscribe without telling the object. `EMAIL_SUBSCRIPTION_SOURCE` in `wrangler.toml` picks the phase. Deploy each phase in one step with `npm run worker:deploy -- --tag "$(git rev-parse --short HEAD)"`, never as a gradual rollout.

**Phase 1, `EMAIL_SUBSCRIPTION_SOURCE = "kv"` (the value in `wrangler.toml` when this merges).**
KV stays the record. The deploy adds the `EmailSubscriptionStore` class (migration `v6`), and from then on every unsubscribe, account deletion and digest shutoff marks the reader's object as closed before it deletes the KV record, and every save marks it open before writing KV, only on the object version it read, so a cancellation that lands while a sync computes its write is not undone. Every phase 1 read also asks the object, so a stale KV copy of a reader whose object a cancellation closed reads as unsubscribed: a sync cannot write it back or reopen the object, and the digest and its retries do not send to it. The schedule never deletes a reader's KV key in phase 1, since there it is the record, not an index. There are two exceptions. A reader `POST /notifications/opt-in` subscribed (`resident`) has a key that only ever holds the index: when their object is closed and holds no subscription, the window removes an index left there. And giving keys an expiry deletes a record without an expiry whose object holds no subscription when either a cancellation closed it before that record's `revision` or it lacks an unsubscribe token (see the expiry of these keys in [Account and integration routes](#account-and-integration-routes)). A reader phase 2 has already moved is read and written in their object and never moved back to KV, and renewing their key writes only the `{"uid"}` index (replacing a full record if a move landed during a phase 1 renewal). A reader that `POST /notifications/opt-in` subscribed is in that state from the start, in both phases: the record is in their object and KV holds only the two indexes. Each save also writes into the KV record the object version it reopened (`revision`), and every digest, first send or retry, is checked one last time right before the call to Resend: it goes out only while the object is open and its version is that revision, so a KV read that still returns the record from before a save does not send to the old address.

1. Before merging, from the PR head: `npm run worker:deploy:dry-run`, then deploy the Worker. Vercel publishes the frontend as soon as the PR merges, and the new app sends `interests` that only the new Worker keeps; the Worker from before answers a save with interests and no follows `EMAIL_FOLLOWS_REQUIRED`.
2. Check: `GET /health` names the deployed commit; `npx wrangler deployments list` shows one version at 100%; `GET /health/email` is fresh after the next 20-minute cron window, so deploy between 07:00 and 13:40 UTC, when the windows run (see [Checking the schedules](#checking-the-schedules)); with your own account, a save, the test email and its unsubscribe link (POST) all work. If the merge falls after 2026-11-07 UTC, move the date on the privacy page, `PRIVACY_POLICY_VERSION` and `PRIVACY_POLICY_EFFECTIVE_AT` (`src/legal/privacy-policy.ts`) to the merge day together before merging.
3. Merge the PR, so Vercel publishes the frontend and the privacy notice.
4. Wait at least 30 minutes, and until no schedule run started by the earlier Worker can still be running (a run stops after 12 minutes). Only then is every cancellation marked in the object: one handled by a Worker from before phase 1 is not.

**Phase 2, `EMAIL_SUBSCRIPTION_SOURCE = "object"`.**
The object becomes the record. Each reader moves in at their first read that returns their last phase 1 save's record (its `revision` is the object's version). A reader whose object a cancellation closed does not move. A stale cached KV read is not moved either; the reader moves at a later read. Before the move, a save whose KV read returned an older copy of the subscription the object names (one with the token the object holds) keeps that token and that copy's delivery state, so the links of earlier emails still cancel and the papers already sent are not sent again. After a cached miss, a copy of another subscription, or an older copy whose token the object does not name, the save writes nothing and answers `503 EMAIL_UNAVAILABLE`, and so does a sync, whatever its KV read returned, as a phase 1 sync over a miss does: the app keeps its state, and a later attempt works once KV returns the record. A save there could only start a new token or delivery state, and the old delivery state would be left where no later cancellation names it. A reader whose record is really lost gets that answer every time (see the unresolved case below).

A phase 2 cancellation (link, Settings or account deletion) deletes the record and token in the object and, in KV, the record, both indexes and the delivery state. Its close lands only on the object version it read, so a record another request moves in meanwhile is cancelled with its keys; it also records that version as the last cancellation, as a phase 1 close does. What can remain, none of it a record: a delivery state that nothing names any more. A phase 2 cancellation whose KV read returned a cached miss or a stale copy of a phase 1 save from the last minute (so only around a switch, while phase 1 saves are that recent) names only the delivery state of the copy it read, none for a miss, so the state of the last phase 1 save can stay behind. Such a state holds the keys of the papers already sent, when and how the last sends went and, if a sending limit held an edition, that edition's papers and a selection key made of the email address, the paper count and the follows or interests; it expires 120 days after its last write. Also: an unsubscribe index that a save in flight writes back after a cancellation (it points at no subscription; the next POST from that link removes it, account deletion removes it in its sweep after the Auth delete, and it expires 120 days after it was written); a delivery state that a write in flight puts back after the cancellation deleted it, because it read the subscription just before the close and writes the state just after it (a save or sync that changes a held edition's selection, a test email or a schedule run recording its outcome; this was there before ENG-193 and happens in phase 1 too, and nothing names that state afterwards); after a request that fails past a close that deleted no record in the object (one that had not moved in), the index and delivery state its retry cannot name (a retried link removes its own index, and an account deletion's later attempts in the same request remove what its earlier ones read before their close); and a schedule key, which may still hold the KV copy of the record, that the next window removes. A KV record that a move or save left at the schedule key because its index write failed is replaced by the index at the reader's next sync.

A cancellation that deletes a record the object holds keeps naming that record's keys until they are deleted. In the same step the object appends to a cleanup journal the version that step reached, the record's delivery state id and its unsubscribe token: pseudonymous identifiers tied to the reader's uid, kept only to delete that delivery state and that link index, and never read to decide whether a link cancels anything. A write that deletes the record adds an entry, and so does a phase 1 mark that drops one. Phase 1 meets such a record after a rollback, or while two versions overlap: it cancels a reader phase 2 moved with its mark, and a phase 1 save of such a reader that loses to a cancellation's close and computes again writes a new record into the object, which that cancellation's write then deletes. A mark over an object that holds no record adds none, so a reader phase 2 never moved has no entries, and for them phase 1 makes the same KV operations and object requests as before phase 1 took part in the journal. Every read of the object returns the journal, and so does the answer of a deleting write, of a mark that adds an entry, or of a write the object refuses because another request wrote to it first. A cancellation whose deleting write loses to another cancellation that then lost its answer still deletes the keys of that cancellation's entry before it answers. The cancelling request deletes the two keys, then acknowledges the entries by version in one request to the object, and only then deletes the schedule key `notification:subscription:<uid>`, which is how a later request or the cron finds the reader. In phase 1 that key may hold the KV record itself: the cancellation leaves it until the journal is empty, and a record still there reads as a stale copy once the object is closed. When the acknowledgement shows that a save reopened the object since, a link or Settings cancellation keeps the key, in either phase, since it holds or will hold that save's record. An account deletion deletes it all the same, so such a save loses its record; the sweep after the Auth delete closes the object again, and in phase 1 that save's link index, which holds only the uid, stays until a POST of that link or until it expires, 120 days after it was written.

When the cancelling request fails before then, for example because the object's answer to its write or mark was lost, or a KV delete or the acknowledgement failed, the schedule key stays. The next request that meets the reader deletes the keys and acknowledges the entries: a later cancellation by link, Settings or account deletion (a retry included), a POST of one of the reader's links while their object is closed and empty, or a cron window, in either phase, that reads the reader without a subscription. A phase 1 window never deletes the schedule key, since its read may be a stale miss (except the index of a `resident` reader whose object is closed and empty, see above, and a record without an expiry, see the expiry of these keys), so once it has removed the entries that key (`{"uid"}`, or a stale copy of the cancelled record with the email address) stays until the reader's next save, cancellation or account deletion, or the first phase 2 window, and at most 120 days after its last write (see the expiry of these keys in [Account and integration routes](#account-and-integration-routes)). A save that subscribes the reader again before any of these requests postpones the cleanup until that subscription is cancelled or the account is deleted; the delivery state and the unsubscribe index still expire 120 days after their last write. An acknowledgement removes only the entries it names, those of the request's last answer from the object, so one that another request adds after that answer and before the acknowledgement stays, and so does the schedule key; the keys of the reader's current subscription are never deleted. Phase 2 also puts the schedule index back when an entry appears after its delete. Phase 1 does not, because the key may be about to hold a record that a save writes, and an account deletion does not in either phase: an entry that another request adds between this request's acknowledgement (or, with nothing to acknowledge, its last answer from the object) and its last delete of the key, and whose own request then fails before its cleanup, is left without a schedule key. After an account deletion, the sweep after the Auth delete removes that entry and its keys; if the deletion stops before that sweep, they stay until another of the requests above meets the reader, which a cron window cannot do without the key. Nothing else removes an entry while the account exists: it has no expiry, so an entry whose reader no such request meets again stays in the object until a deleted account ends it (30 days after the deletion, or at most 60 while entries remain). When a phase 1 cancellation of a reader whose record is in KV (one phase 2 never moved, or one who subscribed again in phase 1 after a rollback) loses its mark answer, the stale copy of the record at the schedule key, its delivery state and its link index stay, which was so before the journal: a Settings retry deletes the record, a second POST of the link deletes its index, and the delivery state expires 120 days after its last write.

The unsubscribe route catches no error, so a phase 2 link POST whose write to the object loses the version check on all three attempts gets Cloudflare's 500 page instead of the page that asks to try again. This was there before ENG-193 and is a follow-up before phase 2 is switched on.

A KV record left behind because a phase 1 save's KV write failed never moves. Phase 2 writes no KV records, so that reader reads as not subscribed and their app's sync gets a retryable error; where the object names that copy's token, a save from Settings subscribes them in the object, keeping the token and delivery state of that older copy; otherwise it answers `503` as above. In phase 1 every cron window counts each held reader as `EMAIL_SUBSCRIPTION_HELD`, and their app's sync writes the record again. A KV read that returns nothing for a listed key counts as held too when a save reopened the reader's object, even after a second read with the shortest KV cache, so a cached miss never makes a window look clean; that reader's app sync gets a retryable error instead of an answer that the digest is off. A save from Settings there writes the record again with the token the object holds (a new one where the object holds none) and starts a new delivery state, so the papers the missed record had sent and its last sends are not carried over and can be sent again; its delivery state stays where no later cancellation names it, until it expires 120 days after its last write (this was there before ENG-193). A KV record from before the reader's last cancellation (a stale copy after they unsubscribed and subscribed again) reads as held the same way: their unsubscribe link shows its confirmation and keeps the token (where the object holds no token, it answers `503` until KV catches up), their sync gets the retryable error, a save from Settings writes the record as after a miss, and the window counts them. A link from before that cancellation does not cancel the new subscription, even where KV still returns its token index and its record (ENG-193). A subscription keeps one unsubscribe token for all its emails, so a link from any email of the current subscription, not only the most recent, still cancels it; only the links of an earlier, cancelled subscription stop working. Each save gives the object the token of the subscription it reopens, and a link with another token gets the same `400` page it gets once KV has caught up. The object checks the token and cancels in one request, and only on the object version the link's check read, so a save that subscribed the reader again after the link was checked keeps that subscription, and the link gets the same page. A save of the same subscription in between (the object still names the link's token) gets one more close, on the version that save left, so the link still cancels at once; any other change in between, such as a Worker from before ENG-193 reopening the object without a token, or a refusal of that second close, leaves the link to a retry (`503`) with nothing written. One window stays open in phase 1: KV has no conditional delete, so a save that completes after a cancellation's close and before its delete of the KV record (or before the schedule index repair deletes it) loses that record. The reader then reads as not subscribed, their app's sync gets a retryable error, and no window counts them as `EMAIL_SUBSCRIPTION_HELD`, since the key is gone; their next save from Settings writes the record again with the same token (in phase 2 it cannot; see the unresolved case below). This applies to the unsubscribe link, the Settings switch and account deletion alike, and was there before ENG-193. An object last reopened by a Worker from before that change, or never written by phase 1, holds no token. Until the reader's next save, the record KV returns decides for such a reader's links (read again with the shortest KV cache after a miss or a copy from before the last cancellation): one that names the link and was written since the object's last cancellation cancels the subscription, and the close lands only on the object version the check read (`expectedVersion`); one from before that cancellation (a copy of the cancelled subscription) makes the link spent; a cached miss, or a cancelled copy of another subscription, answers `503` and changes nothing, so the reader tries the link again once KV has caught up. A record that no phase 1 save wrote has revision 0 and counts as written since the last cancellation only while the object has none. A KV read that is only stale also reads as held: a sync from another tab within about a minute of a save rewrites the record and raises its version, which cancels a draft reserved in that minute; the next window prepares it again. KV keeps only the two indexes.

**Unresolved: a lost record, which blocks switching to phase 2.** A reader's record is lost when a phase 1 save reopened their object and its KV record then never landed or was deleted: the save subscribed them (for the first time, or again after a cancellation) and its KV write failed or never ran, including when the object's answer to that save was lost, or it met the phase 1 race above, or overlap step 3 below. Their object is open, at a version above 0, with or without a token, and KV holds no record. KV gives no strong signal that tells this from a cached miss, in either phase. In phase 1 the reader gets no digest, no window counts them, their app's sync gets the retryable error and Settings cannot read their preferences (the same `503`), so it shows the digest as Off and the reminder row as temporarily unavailable; a guest's onboarding opt-in does not save again while that read fails, so recovery waits for the reader to turn the digest on themselves. When they turn it on, the save writes the record again (with the token the object holds, or a new one where it holds none), so phase 1 recovers at the reader's next save. In phase 2 every sync and every save that turns the digest on answers `503 EMAIL_UNAVAILABLE` and writes nothing, however often it is retried; nothing reconstructs their consent. Settings still cannot read such a reader's preferences, so in practice they cannot turn the digest back on. A cancellation still closes the object, after which a save subscribes them with a new token: account deletion, an unsubscribe link from one of that subscription's emails where the object names its token (without one, the link answers `503` too), or a save with the digest off, which the app sends whenever the reader saves with the switch off, whatever it last showed. So every reader whose record phase 1 lost and who has not saved since is locked out from the switch on, and the precondition in step 0 does not find them. Detection is partial. A lost record whose unsubscribe index was written (in the phase 1 race the save writes it and the cancellation does not delete it) leaves an orphan index: `notification:unsubscribe:<token>` naming a uid that has no `notification:subscription:<uid>` key, which can also be one of the leftovers of a cancellation listed above. A save whose record write failed or never ran writes no index either, so that loss leaves no trace in KV, and zero orphan indexes does not prove there is no such reader. Switching `EMAIL_SUBSCRIPTION_SOURCE` to `object` waits for a decision on these readers.

0. Precondition: phase 1 runs a Worker with ENG-193, so the saves made just before the switch name their token in the object. Deploy phase 2 only after a phase 1 cron window that saw every reader and has no `EMAIL_SUBSCRIPTION_HELD` in `schedule.failureCodes` (in `GET /health/email`, which shows only the latest window). A window saw every reader when it has `deferred: 0`, `failed: 0` and a `scanned` count equal to the number of subscription keys in KV. Right after a window, read `GET /health/email`, then, before the next window starts 20 minutes later, count the keys from the repository root: `npx wrangler kv key list --binding NOTIFICATION_STORE --prefix notification:subscription: --remote | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s.slice(s.indexOf('['))).length))"`. A window that runs out of time records `deferred: 1` and `EMAIL_SCHEDULE_TIME_BUDGET` (the next one resumes where it stopped), and one that could not run records `scanned: 0`; neither counts, unless the count is also 0, when there is no reader to move. The health check lists at most 24 failure codes, so a window with 24 codes may have dropped `EMAIL_SUBSCRIPTION_HELD`; check another window. If held readers remain, list them (KV records whose `revision` is not their object's version; a count that came only from a cached read finds nothing here and clears in the next window) and ask each to save their digest settings again, then check another window.
1. Change that one line in its own PR, merge it, then dry-run and deploy the Worker from `main`. The frontend does not change, and the privacy page already covers both phases.
2. Check: `GET /health` names the commit; the first cron window afterwards has `failed: 0` and the `scanned` count of the window before; with your own account, a save, an unsubscribe link and a second save all work, and a digest still reaches a reader who followed nothing but chose interests.
3. During the minutes two versions overlap, a save from the old one and a save from the new one for the same reader can collide, and one of them is kept. A save from the old one that lands while the new one cancels can lose its record, as in phase 1's open window above: the reader reads as not subscribed, and their saves answer `503` from then on (see the unresolved case above). An unsubscribe link handled by the old one deletes the reader's KV key after its close, so when a save from the new one subscribes the reader again in between, that delete removes the new subscription's schedule index, and no digest goes out until the reader's app syncs or saves again (this was there before ENG-193). An unsubscribe is never lost, because the old Worker's marks close the object, and its schedule reads a reader who has already moved from their object without moving them back. A draft reserved in phase 1 carries the KV version (0 for a record no phase 1 save has written), and the move gives the record a higher one, so after the switch the draft is prepared again in the next window, and it never goes to an address or follows the reader has since replaced.

**Rollback.**
- Phase 2: set the line back to `"kv"` and deploy in one step, from `main` with only that line changed, never from a commit before ENG-193. Readers phase 2 moved stay in their objects, which phase 1 reads and writes for them, so the saves made during phase 2 are kept with their tokens and links; unsubscribes stay unsubscribed (their object is closed and holds nothing), and since a phase 2 cancellation counts as the last cancellation, a KV copy from before the move never answers for a subscription phase 1 makes afterwards. Phase 1 removes the entries phase 2 left in the cleanup journal (above): a cancellation, a POST of one of the reader's links to their closed, empty object, or a cron window that reads the reader without a subscription deletes their keys, and the schedule key stays until the journal is empty. Readers phase 2 never read keep their KV record. Check that one cron window completes with `failed: 0`; it reads every indexed reader. Phase 2 can start again afterwards.
- Phase 1: `wrangler rollback` cannot pass migration `v6`, and nothing needs restoring: every version that carries `v6` reads a reader whose record is in their object (one phase 2 moved, or one `POST /notifications/opt-in` subscribed), and KV holds every other reader. A version from before that route does not know the `resident` mark: while it runs, a reader the route subscribed who cancels and subscribes again is written to KV, and is read from there afterwards. If the code misbehaves, deploy a corrected commit that keeps the `EmailSubscriptionStore` class and the `v6` migration. A rollback to a version from before ENG-193 (which also carries `v6`) gives up its link checks while it runs, and each reader who subscribes again meanwhile keeps an object without a token after the next deploy, so their links follow the rule for such objects (above) until their next save.

### Checking the schedules

A deploy that reports an error after uploading the script (for example "No
access" from the subdomain or routes step) has put the new code live but may not
have sent the cron schedules: wrangler awaits the subdomain and zone routes
steps before it sends them, and with the account token either can fail. That
left the `* * * * *` trigger unregistered on 2026-10-31. Do not dismiss such an
error as harmless. After every Worker deploy, failed or not, compare the
account's schedules with `crons` in `wrangler.toml`. With the Workers schedules
API (an API token that can edit Workers scripts, in `$CLOUDFLARE_API_TOKEN`; the
account ID is that of the account that owns the Worker; the script name is
`name` in `wrangler.toml`):

```
WORKER_NAME=papertok-report-api
curl -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$WORKER_NAME/schedules"
curl -X PUT -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "Content-Type: application/json" \
  --data '[{"cron":"*/20 7-13 * * *"},{"cron":"30 2 * * *"},{"cron":"* * * * *"}]' \
  "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/scripts/$WORKER_NAME/schedules"
```

The PUT replaces the whole list. The body above is today's `crons` in
`wrangler.toml`; when the file changes, send one object per cron it lists (none
that it no longer lists), then read the schedules again.

Placement is set in `wrangler.toml` (`[placement]`, see the paper store's
placement above); a change made in the dashboard is undone by the next deploy.

The deployment script bundles into a folder of its own under `.wrangler`, injects and uploads
PostHog source maps, then uploads that bundle with `--no-bundle`. The `Data`
rules in `wrangler.toml` match `.ttf` and `.png` files in both their source
folders and the emitted directory, where filenames carry a hash prefix.
Restricting those rules to `share-card-assets/` omits the emitted fonts and
illustrations from the final upload; a bundled dry-run alone does not catch it.
After changing asset rules, also package the emitted bundle:

```bash
npx wrangler deploy --dry-run --outdir .wrangler/asset-check
npx wrangler deploy .wrangler/asset-check/instrumentation.js --no-bundle --dry-run --outdir .wrangler/asset-check-final
```

The final package must contain the renderer’s four fonts, three PNG
illustrations and two compiled WebAssembly modules.

Resend delivers the weekly digest and university verification links. Both
`RESEND_API_KEY` and `RESEND_FROM_EMAIL` are required. The sender is public, so
`RESEND_FROM_EMAIL` is a variable in `wrangler.toml` rather than a secret. Verify its
domain in Resend before deploying the Worker. After a successful Resend test
delivery, remove the old Brevo secrets from Cloudflare.

Before deployment, verify Vercel’s production `VITE_PAPER_API_BASE_URL` and the
GitHub Actions repository variable use the Worker’s Custom Domain:

```text
https://api.papertok.app
```

The native workers.dev route is disabled and the frontend accepts only the custom
domain in production. Publish a bundle configured with that domain before deploying
this setting; see [Production Worker hostname](#production-worker-hostname).

Available routes are `/share/paper/:key`, `/share/list/:shareId`, `/share/entity/:type/:id`, `/share/image/entity/:type/:id`, `/share/image/paper/:key`, `/account/delete`, `/institution/link`, `/institution/unlink`, `/institution/services`, `/zotero/connect`, `/zotero/complete`, `/zotero/status`, `/zotero/send`, `/zotero/disconnect`, `/orcid/connect`, `/orcid/complete`, `/orcid/disconnect`, `/access`, `/related`, `/store/papers`, `/citation-graph`, `/oa`, `/arxiv`, `/pdf`, `/institution-logo`, `/sources/biorxiv`, `/sources/europepmc`, `/sources/pubmed`, `/sources/s2`, `/sources/core`, `/sources/osti`, `/sources/nasa`, `/sources/physics`, `/sources/scopus`, `/sources/openreview`, `/sources/huggingface`, `/enrich/icite`, `/resources/huggingface`, `/resources/figures`, `/resources/full-text`, `/ai/rewrite`, `/ai/annotate`, `/ai/translate-paper`, `/ai/quota`, `/tts/paragraph`, `/notifications/preferences`, `/notifications/opt-in`, `/notifications/reactivation`, `/notifications/visit`, `/notifications/test`, `/notifications/unsubscribe`, `/openalex/*`, `/mcp` and `/mcp/token` (see [MCP server](#mcp-server)), `/health/email`, `/health/ai`, `/health/scopus`, `/health/openalex`, `/health/openalex/budget`, and `/health`. The citation graph combines OpenCitations relationships with OpenAlex metadata and caches healthy results for seven days. Clients can request `/citation-graph?doi=…&page=1` to browse the full graph. Each page resolves up to 50 reference and 50 citation identifiers and can include a page of OpenAlex citing works. When OpenAlex counts more than 300 citations, both the pages and the compact graph take the citations from OpenAlex alone. Pass the returned `nextPage.page` and optional `nextPage.cursor` to continue. `nextPage.references` and `nextPage.citations` say which of the two lists the next page can add papers to. Deploy the Worker that sends them before the app version that reads them. Without them the Mac app falls back to guessing from the totals, and a list whose total exceeds its identifiable papers shows a placeholder row that no paper replaces. A null continuation marks the last page only when `degraded` is false: a page that could not read OpenAlex answers `degraded: true` with a null continuation and is kept two minutes, after which the same page can be asked again. A paper with 300 citations or fewer can receive the same citation on two pages, once from OpenCitations and once from OpenAlex, so clients merge pages by `id`. Pages cached before this version, for up to seven days, lack the two flags. Counts can exceed the number of identifiable papers. Requests without `page` retain the compact graph. `/oa` asks Unpaywall first; when Unpaywall has not indexed a DOI yet (a 404, which is every paper a day old), it reads the Crossref licence instead and answers in Unpaywall's shape with `source: 'crossref'` — only a Creative Commons licence on the version of record (`vor` or `unspecified`) whose `start` has passed counts, so a publisher's text-mining licence or a licence on the accepted manuscript alone does not. A DOI neither can answer for comes back as `source: 'unresolved'` and is cached for six hours; an upstream outage is a 502 and is not cached. The specialist-source routes validate, cache and proxy biology, engineering, physics and AI searches so the browser never depends on public CORS proxies. Hugging Face and OpenReview's search are keyless discovery sources; OpenReview's lookup by id signs in (below). NIH iCite enriches up to 200 validated PubMed identifiers per cached batch, while Hugging Face paper details expose associated models and datasets. `/sources/physics` uses NASA ADS when `NASA_ADS_API_TOKEN` is configured and falls back to the public INSPIRE API otherwise. `CORE_API_KEY` is optional; anonymous CORE access remains a best-effort fallback. `/institution-logo?domain=` relays an institution's site icon for the reader's institution chips: the domain is the hostname of the institution's OpenAlex `homepage_url` (a leading `www.` is dropped), the Worker asks only Google's favicon service (`www.google.com/s2/favicons?domain=…&sz=128`) for it, so the reader's browser reaches no third party and the route cannot fetch another address, the request must carry an allowed `Origin` (the chip loads the image with `crossorigin="anonymous"`), an icon of at most 100 KB is cached for 30 days and a domain without one (the service's 404) for a day, and only an upstream 404 is cached as missing. Other upstream failures, invalid image responses and oversized icons return an uncached 502, preserving `Retry-After` when supplied. The reader fetches logos for at most the first five institutions; expanding the list shows the remaining names with initials without further lookups. This is a **new** route: deploy the Worker before the frontend, which otherwise falls back to the logo OpenAlex or Wikidata gives, or the initials. `/pdf?url=` relays a paper's PDF to the touch-screen viewer, which draws the pages itself with pdf.js because framed PDFs do not work on phones: only the hosts the AI routes already read (arXiv, Europe PMC, PMC) are accepted, redirects are checked against the same list, the body must be a PDF of at most 8 MB, the request must carry an allowed `Origin`, the edge caches a PDF for a day, and the [PDF relay limits](#pdf-relay-limits) count valid GET requests per IP and cache misses globally in one atomic reservation.

`/sources/openreview` has two forms, both answering `{ notes, count }` and cached 30 minutes.
`?q=` searches OpenReview's forum notes and drops imported records. `?id=` answers the one
submission a forum id names (`GET /notes?id=` upstream), for the app's paper page and for an
OpenReview link pasted into search: an empty list when OpenReview has no such note, when the id
is a reply's, and for an imported record or an archive copy, which the search leaves out too; a
400 before OpenReview is asked for an id outside `[A-Za-z0-9_-]{6,24}`. A refusal of the note
fails as every source route does: 429 `UPSTREAM_RATE_LIMITED` with OpenReview's `retry-after`
for an upstream 429, 502 with `upstreamStatus` for another status, 502 `UPSTREAM_TIMEOUT` for a
stall. The cache key of the second form is the id alone.

The two forms reach OpenReview differently (`worker/open-review-api.ts`). OpenReview answers an
anonymous `GET /notes?id=` with a 403 `ChallengeRequiredError`, a bot check its page says a
signed-in caller skips (measured through this Worker on 2026-11-11); `notes/search` is not
checked and stays anonymous. So `?id=` signs in as OpenReview's Python client does: `POST
https://api2.openreview.net/login` with the account in `OPENREVIEW_USERNAME` and
`OPENREVIEW_PASSWORD`, then `Authorization: Bearer <token>`. The token is kept in memory per
isolate, replaced after 50 minutes (the client documents an hour) and by one fresh sign-in when
a kept token is answered 401. One deadline covers the sign-in and the note together. Without the
two secrets `?id=` answers 503 `OPENREVIEW_NOT_CONFIGURED` and asks nobody. A sign-in OpenReview
refuses (a wrong password, an account that asks for a second factor, any non-2xx, a body that is
not JSON) is a plain 502 with no `upstreamStatus`, which the route reports as an error; a share
page only logs it. It is not tried again for 60 seconds, or for as long as its `retry-after`
asks when that is longer, so a failing account is not sent to OpenReview once per request.

What the account is shown is cached and served to every reader, so the account must be one
made for this Worker, with no role anywhere on OpenReview: an author, a reviewer or a chair is
shown what is hidden from everyone else, such as the authors of a submission under double-blind
review. As a second guard the Worker returns only a note whose `readers` include `everyone`,
without the content fields whose own `readers` do not. Only `api2.openreview.net` is asked:
a forum from a venue still on OpenReview's older API (`api.openreview.net`) is not found. None of
the signed-in path was observed live before the secrets were set.

`/arxiv` relays arXiv's API at its published pace: one call every three seconds for the whole
app, kept as a beat in the request-quota ledger (`worker/upstream-pace.ts`), with an uncached
request waiting at most 4 s for a seat and refused with 429 `PROVIDER_RATE_LIMITED`
(`retry-after: 4`) when none is free, or when the ledger answers with an error. Only a
Worker with no ledger binding (a local run) sends to arXiv unpaced. A request from
outside the Worker, signed in or not, first spends a miss of its address's allowance (5 a
minute, see [Public lookup caller limits](#public-lookup-caller-limits)) and may then take
only every other seat, 10 misses a minute for the whole app, so cache-busting queries cannot
hold every seat however many addresses send them. The allowance alone would not stop that: a
script can send from several addresses. An uncached
request that arrives in a period it may not take waits for the next one, up to 3 s even when
nobody else is asking. Its seats are 6 s apart and it waits at most 4 s, so one tab's
back-to-back misses are not all answered. The tab's lane sends its arXiv requests one at a
time (`src/services/arxiv-request-queue.ts`), 350 ms apart. While nobody else is asking, a
tab that keeps missing alternates: when arXiv answers in about 0.3 s, the miss after an
answered one finds the next public seat 5.35 s away and is refused at once with 429
(`retry-after: 4`), the lane refuses its own queued arXiv requests for those 4 s, and the
next miss then waits for that seat and takes it. So every miss that follows an answered miss
is refused, half of the tab's misses in all, and the tab gets one answer every 6 s. When
arXiv takes about 1.7 s or more, the next public seat is within 4 s and the miss waits for it
instead. After 5 answers in a UTC minute the address's allowance refuses the tab with
`retry-after` until the minute ends. This is accepted. The Worker's own callers (liked-paper lookups and the
harvest's arXiv lanes, which ask the route in-process through `handleHarvestArxiv`, spending
no address's allowance) and share pages may take any seat. Share pages are public, with no
Origin check; an arXiv id OpenAlex has not indexed, real or made up, makes one ask arXiv, at
most 120 times an hour (`SHARE_ARXIV_HOURLY_LIMIT`). So an anonymous caller can hold the
other half only through share pages, and only that many seats an hour. A signed-in reader
can hold every seat: the liked-paper lookups
ask for the ids a reader sends to `POST /store/papers` (`{ ids }`, or `positiveIds` missing
from the corpus), so one account, within its `PROVIDER_USER_MINUTE_LIMIT` requests a minute,
can keep every seat taken until its 300 lookups of the day are spent (`POST /store/papers`, below). Anonymous readers still share their half with whoever else is
asking: an address's allowance is half of that half, so one address cannot take all of it
and two can. Everyone behind one address, such as a university NAT, shares those 5 misses a
minute.

Every arXiv call the Worker sends goes out at least 3 s after the one before it, whichever
caller sent either: `/arxiv`, the harvest and liked-paper lookups, share pages, MCP agents,
the email digest and the nightly OAI-PMH harvest (`harvestArxivPage`, whose host arXiv's
limit also covers) all take their seat through `takeArxivSeat` (`worker/arxiv-api.ts`). The
ledger gives each seat, on its own clock, a send time and a window in which the call may go
out: up to 250 ms after the send time, or after the ledger's answer when the send time has
already come, for the answer's way back to the Worker or a timer that fires late. The Worker
reads those times as offsets from the ledger's clock when it answered, counting the send time
from the answer's arrival and the window's end from the request's departure, so a Worker clock
that runs ahead of or behind the ledger's cannot shorten the 3 s; a round trip longer than the
window leaves no moment that is surely inside it, and the call does not go out. It keeps
every window at least 3 s from every other one, before or after it, so a seat booked ahead
does not push back an earlier seat reserved later; a window next to a seat booked ahead is
cut short instead. A caller that is past its window once it may send, because the ledger's
answer or its own timer came late, does not send on that seat and tries the next one within
its bound. A reader's send time can fall after its seat's period starts, or in the next
period. A caller whose send time is further away than its wait bound (4 s for readers and the
Worker's own lookups, none for an MCP agent) is refused as if the seat were taken, and tries
the next seat within its bound. When the ledger answers with an error, no arXiv call goes
out: `/arxiv` answers 429, share pages and the Worker's lookups fail as for a taken seat, and
the digest falls back to OpenAlex. Before ENG-184, a seat taken late in its period sent at
once and the next period's seat could follow within 0.1 s, and a ledger error let every call
go out unpaced.

The beat covers what arXiv's limit covers. Its
[API terms of use](https://info.arxiv.org/help/api/tou.html) set one request every three
seconds for "the legacy APIs (including OAI-PMH, RSS, and the arXiv API)", and do not name
the website. So the article pages that `/resources/figures` and `/resources/full-text` read
from arxiv.org/html and ar5iv.labs.arxiv.org are not on the beat. arxiv.org's `robots.txt`
allows `/html` and asks crawlers for a 15 s crawl delay. These routes do not crawl: each
miss reads one paper someone opened, the answer stays at the edge for 30 days (an hour when
empty), and each route has its own app-wide ceiling of 60 misses a minute.

The Worker's own lookups (harvest, liked papers, share pages) and the digest give way to
readers, so spacing refuses no reader that was answered before ENG-184. They take a seat only
once its period has begun, and only to send at once, so they never hold a send time a reader
arriving later would need; a reader who arrives after one of their calls went out has 4 s to
wait for the 3 s after it. Refused because a call went out less than 3 s earlier, they wait
for the 3 s within the same period if the seat is an odd one, and otherwise try only the odd
seats, since before ENG-184 they would have taken the seat they lost; so do the Worker's
lookups whose seat came back too late to use, so that a late retry does not take a reader's
seat. The OAI-PMH harvest takes only odd seats, and only to send at once; refused, its
Workflow sleeps until the next odd seat, and a fourth wait in a row ends the set as arXiv's
own 503s do. On a seat that is not
public they send only in its first 2.5 s, so that their window ends 250 ms before the next
public seat starts: sent later, they pushed the next reader to the end of their period, and
the reader after that one, who would have waited 4 s before ENG-184, was refused. In
simulated minutes of readers, Worker lookups, agents and digest queries
(`worker/arxiv-api.test.ts`), no reader is refused who was answered before, and fewer readers
are refused in total. Worker lookups take the cost: with one call of each kind every 20 s,
30 % of them are refused (none before); in mixes near the beat's capacity, 50-87 % instead of
4-24 %.

The weekly digest asks arXiv for each subscriber's arXiv categories (`fetchArxivTopicUpdates`,
`worker/email-notifications.ts`). It takes only the seats `/arxiv` requests may not take, one
every 6 s, and waits up to 24 s for one: enough for the three subscribers the schedule
handles at once, with a seat to spare for a Worker lookup. A test email's query waits no more
than 4 s, like a reader. Every attempt takes a seat, the retry too. In a schedule run with no
other arXiv traffic, no query falls back (simulated in `worker/arxiv-api.test.ts`). A query
with no seat in reach, during heavy Worker traffic or an arXiv outage, makes no call and falls
back to OpenAlex: one OpenAlex call per arXiv follow of that subscriber, shared with others
who follow the same one in that run. For an arXiv category that is a `search` call, $0.001;
the scheduled run reserves each attempt in the shared OpenAlex ledger at the exploration tier. Before ENG-184 this fallback happened only
when arXiv failed. In the simulated mixes above, 27-31 % of digest queries fell back; a run
in which every subscriber falls back costs $0.001 per arXiv follow. At one query every 6 s, a
run reaches at most about 90-120 subscribers with arXiv follows within its 12-minute budget
(no batch starts in the last 3 minutes); the rest continue in the next run.

`/resources/figures?arxiv_id=` returns up to six figures of an arXiv paper, read from
arxiv.org/html and ar5iv, which are asked at the same time. A result with figures is kept at
the edge for 30 days, an empty one for an hour. A caption holds at most 300 characters and
gives each formula as `\(TeX\)`, which the card renders as it does the abstract; a longer one
is cut before a word or a formula, or at the limit in text without spaces, and ends in `…`. A change to what the route returns raises
`FIGURE_FORMAT`, part of the cache key. The route needs no `Origin`, so misses share
an app-wide ceiling of their own, `FIGURES_GLOBAL_MINUTE_LIMIT` (60 a minute, so at most 120
renderer fetches), and each address may send 20 of them a minute (see
[Public lookup caller limits](#public-lookup-caller-limits)). One address cannot spend the
whole minute; three can.
Everyone behind one NAT shares those 20. A refused miss is a
429 `PROVIDER_RATE_LIMITED`, and a missing ledger, caller address or `PDF_RATE_LIMIT_SECRET`
closes the route with a 503; either way the card shows no figures and asks again the next
time it appears.

`/resources/full-text?arxiv_id=&fulltext_id=&doi=` returns the source document of a paper's full
text for the in-app reader, which parses it in the browser (`src/utils/full-text.ts`). Any
one identifier is enough; an unusable one is dropped, and none usable is a 400. An arXiv
id asks arxiv.org/html, then ar5iv, and only a page containing a LaTeXML document counts.
Without one, `fulltext_id` (Europe PMC's full-text id: a `PMC` or `PPR` id) or the DOI, resolved through Europe PMC's search
and only when it lists the article as open access, asks Europe PMC for its JATS XML. The
answer is `{ source, format, url, fullTextId?, license?, document }`, with `format`
`latexml` or `jats`, or `document: null` when no provider publishes the paper as text,
which the reader takes as the cue to show the PDF. A provider that fails (a network error,
a status other than 404 or 410, or the deadline) adds `unavailable: true`. The document is
capped at 8 MB, and the whole lookup has 9 seconds, under the reader's 10-second wait. The
route requires an allowed `Origin`. A document is kept at the edge for 30 days, an empty
answer for an hour and an `unavailable` one for two minutes. Misses share an app-wide ceiling,
`FULL_TEXT_GLOBAL_MINUTE_LIMIT` (60 a minute), and each address may send 20 of them a minute
(see [Public lookup caller limits](#public-lookup-caller-limits)). Figures in the document
are loaded by the browser straight from arXiv, PubMed Central's CDN or Europe PMC. This is a
**new** route: deploy the Worker before the frontend.

### Author save collection

`POST /author-metrics/save` accepts `{ paperId, receipt }` from an allowed browser origin after
the save succeeds. It verifies the Firebase ID token and the account's verified email.
`receipt` must be one of `slot-00` through `slot-49`. A verified account submitting
a former UUID receipt gets a 400 response.
It returns an empty 204 for a recorded, duplicate or ineligible save. An eligible
account can submit 20 requests per UTC minute before receiving a 429. The
existing quota ledger reserves each eligible request atomically and expires its
minute-scoped hashed account counter. The reservation precedes save and alias lookups.

Configure the private Firestore document `authorMetricConfig/saves` with `enabled`
(boolean) and `launchedAt` (Firestore timestamp of the actual launch). Missing or
disabled configuration stops collection. Leave `launchedAt` fixed when toggling
`enabled`. The first eligible week starts on the Monday after the launch week,
at 00:00 UTC.

The Worker uses the saved document's key. It normalizes arXiv versions and
arXiv-issued DOIs to the same ID. For an unseen DOI, OpenAlex ID or PubMed ID it
makes one cached, unbilled single-work lookup in OpenAlex to verify the work ID, DOI
and any arXiv location. PubMed IDs must match the work's `ids.pmid` and resolve to
a DOI, arXiv ID or OpenAlex work ID. Other provider keys are skipped. OpenAlex receives only
the public paper identifier. A DOI or OpenAlex ID can count on its own when the lookup finds no match.
A transaction stores verified mappings in
`authorMetricAliases/{hash}` without account fields. Each document holds its
`canonicalId`, and the key is the hex SHA-256 of the normalized input identifier.
The first verified mapping stays stable. If new evidence would join two
previously assigned canonical IDs, collection skips the conflicting save.

A browser tab creates and submits a receipt in the background after the save
succeeds. It tries one of 50 slots under `users/{uid}/authorMetricReceipts` per
save, cycling through them from a random starting point. A slot taken by another
save skips the contribution. Firestore rules allow slot creation only. Keeping
each slot occupied until server cleanup caps storage and prevents repeated
client deletes and creates from bypassing the write cap. Clients can still
delete their own legacy UUID receipts while old tabs drain.

The browser sets `expiresAt` five minutes ahead. The daily 02:30 UTC cron
deletes expired receipts even if they were already submitted
(`runAuthorReceiptCleanup` in `worker/author-metrics.ts`). Each slot delete
checks the version the cron queried, so overlapping cleanup runs cannot delete
a new receipt written into a slot already cleared by another run. If a slot has
changed or is gone (account deletion removes slots without a version check),
Firestore rejects that page's atomic delete, which deletes nothing; on
`FAILED_PRECONDITION`, `NOT_FOUND` or `ABORTED` the run queries again and goes
on, and that page still counts toward the cap (`ALREADY_EXISTS`, impossible for
deletes, fails the run). A run that stops at its cap after refused pages logs
their statuses, so contention is not read as a backlog.
Firestore TTL would need billing, and the project
stays on the free Spark plan. The cron queries the `authorMetricReceipts`
collection group, up to 25 pages of 200, and logs a warning when it stops at
that cap. A run frees at most 5,000 slots. Every receipt keeps its slot until
this cleanup, so with more receipts than that a day a backlog builds, slots
reopen later and more saves are skipped. Before raising the cap, check the
Spark plan's 50,000 daily reads: each accepted save already costs the Worker
about 11 reads, so 5,000 accepted saves a day would pass it on their own. A
query costs one Firestore read per receipt it returns, and one read when it
returns none. An idle day costs one read; a day with receipts costs one read
and one delete per receipt, plus one read when the last page comes back empty,
and a refused page is read again. A run never exceeds 5,000 reads and 5,000
deletes, a quarter of the Spark plan's 20,000 daily deletes. The query needs the
collection-group index on `expiresAt` in `firestore.indexes.json`. Until that
index is ready, Firestore refuses the query with `FAILED_PRECONDITION`: the cron
logs the error code, deletes nothing and tries again the next day. A Worker
without the service account logs `SERVICE_ACCOUNT_NOT_CONFIGURED` the same way.
Firestore has no local emulator path here, so a local `__scheduled` call for
`30 2 * * *` with the production service account in `.dev.vars` deletes expired
production receipts. A transaction rechecks the switch,
account, preference, receipt and a recent server save timestamp on the saved
copy. The earlier server timestamp determines the week. The Worker accepts
receipts for two minutes after they are written, including at midnight UTC.
It adds at most 100 distinct canonical paper IDs to the account's
`authorMetricWeeks/saves-YYYY-MM-DD` document, with `metric`, `weekStart` and
`paperIds` as fields. The date is the UTC Monday. The browser cannot read or write
these documents, the configuration or the aliases. The account can read and change
its own preference in Settings → Privacy. Verified-email accounts count by default. Opting out blocks new receipts and contributions.
Account deletion fences new contributions before sweeping the weekly documents
and preference. It removes the fence after deleting the sign-in account.

Deploy Firestore rules, the receipt index in `firestore.indexes.json` (wait until
it is READY) and the Worker before publishing the frontend. Collection runs outside the save
operation. A failed or expired submission leaves the reader's save intact.
Phase 2 will need to reconcile identifiers when new evidence connects previously
independent mappings. It will wait for the receipt window and in-flight writes, publish one
account-free total per paper and week, then remove the closed week's account-linked
documents. Phase 3 will show those totals to researchers
whose connected ORCID record establishes their authorship.

### Account and integration routes

`POST /account/delete` deletes the signed-in Firebase account. It is authenticated with a Firebase ID token (no identity cache), uses the Firestore service account, and is safe to retry: each request does one bounded stage (delete the comments and content reports from before comments were removed, drop public lists, follows, clear `createdBy` on paper stubs, profile and handle, the private user tree, newsletter KV, then Auth). A private list's `publicShareId` still catches a share published after the last public-lists stage (the final sweep once Auth is deleted), but that share is deleted only when its `publicListOwners` record names the account; a list pointing at another reader's share leaves that share in place. That final sweep also purges the newsletter again, because a digest turned on in another tab passes Identity Toolkit until the Auth delete returns. The newsletter purge, final tree sweep and removal of the author metrics deletion fence run independently after the Auth delete. A cleanup failure is logged without failing the request: the account is already gone, so a retry could only be refused. A failed newsletter purge is tried once more a second later before it is logged: Workers KV refuses a second write to one key within a second, and the purge before the Auth delete, or a digest saved meanwhile, often wrote those keys within that second. The log names the failed cleanup and the error's code, or its type when it has none (a Workers KV error logs only `Error`), but no account, subscription or share, so what that cleanup missed (a late share, or a digest subscription that keeps sending) cannot be traced from it. KV is eventually consistent, so that purge can also read the subscription as it was before a digest saved meanwhile: it still deletes the subscription, but the new subscription's unsubscribe index (its token, naming the deleted uid) can stay behind. The private user tree includes the saved AI summaries (`summaries`) and their history rows (`summaryHistory`); the sweep reads document names only, 80 per request, so a page of summaries is not downloaded just to be deleted. Replies other accounts wrote under a deleted comment stay. Every request also needs a recent sign-in: when the verified token's `auth_time` is missing or more than 240 s old, the route answers 401 `AUTH_RECENT_LOGIN_REQUIRED` before it deletes anything. Identity Toolkit refuses to delete the Auth account for a sign-in that is not recent (`CREDENTIAL_TOO_OLD_LOGIN_AGAIN`), and Auth is the last stage, so without this check that refusal arrived after the data was gone. Firebase does not document its window; it is commonly reported as five minutes. The settings dialog signs the user in again with a popup just before the first request. A deletion that runs past the window stops with the same 401 before the Auth delete, and the next request after a new sign-in continues it. This is a **new** route: deploy the Worker before the frontend.

The Worker checks the deletion body before verifying the Firebase token. It stops
reading past 4,096 bytes and returns `413 PAYLOAD_TOO_LARGE`. Invalid UTF-8 or JSON
returns `400 INVALID_BODY`. The JSON object must include `"confirm": true` or the
Worker returns `400 CONFIRMATION_REQUIRED`.

`POST /institution/link` and `POST /institution/unlink` record the university of the signed-in account on `users/{uid}.institution` (domain, ROR id, display name, acronym, IdP entityID, `verifiedAt`) with the Firestore service account. The proof is checked through Identity Toolkit with no identity cache: the session's own verified address, or, when the account lives on a personal address, a secondary Firebase account's ID token sent as `institutionToken` in the JSON body (16 KB cap) and verified the same way. The address's exact domain is resolved against ROR in one question, and the stored domain is the address's own. A domain ROR lists is found with `query.advanced=domains:<domain>`, matched on the record's `domains`; a website on another domain is no evidence against a record. When several records list the domain, the university (`types` include `education`) is taken, in whatever order ROR returned them, because ROR lists a university's domain under its research units too (ugent.be: the Centre for X-ray Tomography before Ghent University, 2026-10-20); a domain listed under no university links to the first record (ccib.mgh.harvard.edu to a hospital centre). A subdomain is not linked through its parent, because a parent proves no membership: alumni.cmu.edu is alumni mail, mgh.harvard.edu a hospital, and ROR lists the public suffix nhs.uk as two organisations. So an address links only when ROR lists its domain or when the domain is in `CHECKED_MAIL_DOMAINS` (`worker/institution-link.ts`), the student and staff mail domains checked by hand, each with the university page that documents it and the date it was read. An entry names either the university's ROR id, which ROR is asked for by id (`GET /v2/organizations/<id>`: alumnos.uc3m.es is stored as UC3M with ROR's name and acronym, and `/access` finds UC3M's library by that id; such an entry wins over a record ROR lists the domain under, so purdue.edu, which ROR lists only under the Clifford B. Kinley Trust, links to Purdue University West Lafayette), or a domain to ask ROR about instead: neu.edu and husky.neu.edu, the legacy domains of Northeastern in Boston, are asked about as northeastern.edu, because ROR lists neu.edu under Northeastern in Shenyang, and the record must list northeastern.edu. The checked entries also pin Ghent, Sydney, Manitoba, Nevada–Reno, Rochester and LMU (lmu.de) to the university's id (ROR lists each of those domains under a research unit as well, which the university preference now resolves on its own), and cover student mail at ETH Zurich, Edinburgh, Leiden, Sydney, Manitoba, Rochester, TUM (mytum.de) and LMU (campus.lmu.de). `/access` does not read this list. The SeamlessAccess federation metadata is asked for the identity provider's entityID under the address's domain, then under the domain ROR lists for the university (uc3m.es for alumnos.uc3m.es); the entityID stays `null` when the metadata has no entry or is down (husky.neu.edu: Northeastern's provider is listed under neu.edu only), and when the entry's entityID breaks the `/access` rule below (`isEntityId` in `worker/institution-access.ts`; SeamlessAccess listed the malformed `https.//idp.seha.ae/openathens`), so a link never stores an identifier that `/access` and `/institution/services` would refuse on every later request; the ROR link completes either way. Every registry question of one link shares a 10 s budget (`LINK_LOOKUP_BUDGET_MS`), under the browser's 15 s wait with room for the token checks and the write: a budget that runs out during the ROR question is a 502 `INSTITUTION_LOOKUP_UNAVAILABLE`, never a 404, and no further question is started past it; the federation question is skipped when the budget is gone and the link completes with `entityId: null`. A resolved institution is cached at the edge for seven days (fifth cache generation since 2026-10-22: the first could hold the Shenyang record for neu.edu, the second an institution reached through a parent domain, the third the research unit ROR listed first for a university's domain, the fourth an entityID the access routes refuse). The key of a hand-checked domain also names the ROR id or domain its entry asks about, so adding, changing or removing an entry takes effect for that domain at once, while a change to how every domain is resolved still needs a new generation. A domain without a ROR record is a 404 and is not cached; a ROR outage is a 502. The Firestore rules keep the field frozen for the client (`frozenUserFieldsUntouched`), so only these routes ever write or clear it. Both need an allowed `Origin` and use no new secrets. These are **new** routes: deploy the Worker before the frontend.

The `/zotero/*` routes send a paper and the reader's own highlights to their Zotero library. Each requires an allowed `Origin`, a Firebase ID token, the Firestore service account and the three `ZOTERO_*` secrets. Zotero issues API keys through OAuth 1.0a (HMAC-SHA1). `POST /zotero/connect` asks `https://www.zotero.org/oauth/request` for a request token, with the callback `<Origin>/zotero/callback`, keeps the token and its sealed secret in `users/{uid}/zotero/link`, and returns the authorize URL, which asks for read and write access to the personal library and its notes, and no group access. Without notes access Zotero hides a note after creating it (measured 2026-11-14: the next update answered 404), so every send would add another note. The callback is a frontend page, served by the SPA rewrite in `vercel.json`: it posts `{ oauthToken, oauthVerifier }` to `POST /zotero/complete`, which exchanges them at `/oauth/access` only when the token is the one this account asked for in the last 15 minutes (otherwise 400 `ZOTERO_CONNECTION_EXPIRED`), and stores the key sealed with AES-GCM under `ZOTERO_TOKEN_KEY`, with the Zotero user id and username. A Worker-side callback could not tell whose browser arrived, so an authorize link started on one account could bind another person's library to it. `GET /zotero/status?paperId=` returns `{ connected, username, sentAt }`. `POST /zotero/send` takes `{ paper }` (64 KB cap), reads the account's highlights of that paper from Firestore, leaves out the AI's (`kind: 'ai'`) and those the reader's agent made in the Mac app (`kind: 'agent'`), and creates a `preprint` item, a `journalArticle` when the journal is known, or otherwise a `document`, with one child note that labels each quote by its stored reading level: `full-text` comes from the paper's original text; `beginner`, `university` and `researcher` come from the corresponding AI summary. A missing or unrecognized level is labeled as an unrecorded source. `users/{uid}/zoteroItems/{paperId}` keeps the item and note keys and versions.

The Worker records each new key before sending it to Zotero. If a create response is lost, the next send looks up the key. An absent key can be used again. Failed lookups stop the send. For an item found after a lost response, this send only recovers its version. A later send updates the citation fields with `If-Unmodified-Since-Version`. Those updates can replace corrections to citation fields made in Zotero. If Zotero reports an edit (412), the Worker can refresh the version and try once more, leaving tags and collections intact. If the paper now maps to a different item type, the Worker leaves the existing item and its citation fields alone. A deleted item gets a replacement with a new note.

An edited note stays in Zotero. PaperTok creates a separate note with the current highlights. After a lost create response, PaperTok can reuse the note only when it still belongs to the same item, matches the current highlights and has no tags or links to other items. A different note may therefore remain alongside the new one. Removing the last highlight deletes the previous note only if PaperTok has a confirmed version and Zotero still matches it. An unconfirmed note stays in the library.

A key that no longer opens under `ZOTERO_TOKEN_KEY` disconnects the account (409 `ZOTERO_NOT_CONNECTED`). Reconnecting asks Zotero to revoke the replaced key, best effort. `POST /zotero/disconnect` deletes the key and asks Zotero to revoke it, best effort. A 403 from Zotero means the key was revoked: the link is deleted and the answer is 409 `ZOTERO_NOT_CONNECTED`. A Zotero 429 or 503 is 429 `ZOTERO_RATE_LIMITED` with Zotero's `Retry-After` or `Backoff`. Nothing is retried automatically. Each Zotero request has 8 s, and the route has 15 s in total. The Firestore rules close both collections to clients, and account deletion removes them. These are **new** routes: deploy the Worker before the frontend.

The `/orcid/*` routes connect the signed-in account to its ORCID iD. Each takes `POST` only and requires an allowed `Origin`, a Firebase ID token checked with no identity cache, the Firestore service account, and the `ORCID_CLIENT_ID` and `ORCID_CLIENT_SECRET` secrets of a client registered on the registry `ORCID_ENVIRONMENT` names in `wrangler.toml`: `production` (`orcid.org`, the default) or `sandbox` (`sandbox.orcid.org`). Without them, or with another value, every route answers 503 `ORCID_NOT_CONFIGURED`. The client needs each origin's `<Origin>/orcid/callback` registered as a redirect URI, because ORCID sends the code only to a registered address. `POST /orcid/connect` makes a random state, keeps only its SHA-256 hash and the time in `users/{uid}/orcid/link`, and returns `{ authorizeUrl }`, ORCID's `/oauth/authorize` with `response_type=code`, `scope=/authenticate`, `redirect_uri=<Origin>/orcid/callback` and the state. The callback is a frontend page, served by the SPA rewrite in `vercel.json`: it posts `{ code, state }` (4 KB cap) to `POST /orcid/complete`, which exchanges the code at ORCID's `/oauth/token` only when the state hashes to the one this account stored in the last 15 minutes (otherwise 400 `ORCID_CONNECTION_EXPIRED`). The exchange has 8 s and is not retried. ORCID refusing PaperTok's client (`invalid_client`, `unauthorized_client`) is 503 `ORCID_NOT_CONFIGURED`; any other 400 or 401 is 400 `ORCID_CONNECTION_EXPIRED`; a 429 is 429 `ORCID_RATE_LIMITED` with ORCID's `Retry-After`, or 60 s; any other failure, or an answer whose `orcid` is not a 16-character iD with a valid check digit, is 502 `ORCID_UNAVAILABLE`. Of ORCID's answer only the iD and the record's public name are kept: one commit writes `users/{uid}.orcid` as `{ id, name, host, connectedAt }`, with `name` null when the record keeps it private, and deletes the pending state, so a state works once, and any decisions in `users/{uid}/orcid/works` (below), so an iD starts with none. That commit deletes only the version of the pending state read before the exchange: when a Disconnect or a new Connect changed or deleted it while ORCID was answering, nothing is written and the answer is 400 `ORCID_CONNECTION_EXPIRED`. The access token is never stored. The answer is `{ orcid }`. `POST /orcid/disconnect` clears a connected iD, pending state and decisions in one commit, so a completion still waiting on ORCID writes nothing, and answers `{ orcid: null }`. That commit carries the version of the user document and of the pending state it read, so it deletes neither a completion nor a new Connect written since; if either changed, the Worker reads both and commits once more, and then deletes the pending state only if it is still the version first read, keeping a newer Connect; PaperTok stays among the trusted organizations of the ORCID account until its holder removes it there. The Firestore rules freeze `orcid` for the client like `institution` and close `users/{uid}/orcid` to clients except `users/{uid}/orcid/works`, and account deletion removes all of them. The publications on My profile are not read here: the browser reads the record's public works from `pub.orcid.org` (or `pub.sandbox.orcid.org`, 20 s, the newest 300 listed) and, through `/openalex`, for a production iD, the works OpenAlex attributes to it (`filter=author.orcid:<iD>`, newest first, at most four pages of 50, no retry) and by DOI or OpenAlex id the papers of the rest. The attributed works the record does not list are suggested under "Might also be For a production iD, My profile also asks `/openalex` once when the publications have loaded, and again only on its Try again, for the papers citing them: one list request (`filter=cites:<work ids>,from_publication_date:<the local date 12 months earlier>`, `sort=publication_date:desc`, `per-page=20`, no retry, one exploration-tier unit) naming the OpenAlex ids of the newest 50 publications OpenAlex knows, of which it shows those with no author holding the iD (set or observed by OpenAlex) and that are not among the publications. It lists the frequent coauthors from the publications' papers it already read: the OpenAlex authors sharing two or more of them, papers of more than 30 authors skipped, the reader's own author ids (those carrying the iD, set or observed, on the attributed works) and anyone with exactly the record's name left out; with no such author id and no author with the record's name, an author on every counted paper is taken for the reader too; the journal article and the preprint OpenAlex keeps for one arXiv paper both ask for citations but count once for coauthors, and when the attributed works could not be read no coauthors are listed. Neither is stored; a coauthor's Follow writes the account's existing follows. yours". `users/{uid}/orcid/works` holds the account's decisions about them, `{ connectedAt, mine, notMine, updatedAt }`: the `connectedAt` of the connection they were made for, and two lists of at most 1,000 work identifiers (`doi:<DOI>` or `openalex:<work id>`), the works it added to its publications and those it said are not its own. Only its owner reads it, by id, and every write must carry the `connectedAt` of `users/{uid}.orcid` as it is then, so nothing is written while no iD is connected, which is why disconnecting clears the field in the same commit that deletes the decisions, and a tab still showing an earlier connection cannot add its decisions to the next one. My profile ignores the document when its `connectedAt` is not the current connection's. The same document keeps what For you learns from the reader's publications (ENG-251, `src/services/orcid-feed-seeds-service.ts`): `feedSeeds`, at most 10 `{ id, category }` of the newest publications with an id `paperIdLookup` reads, which the feed sends among `positiveIds` after the reader's own examples, in the room they leave and fewer as they grow; `feedKeys`, at most 1,000 names (`doi:`, `arxiv:`, `openalex:`) of the reader's works, which the browser leaves out of For you; and `feedAt`, when they were read. My profile writes them once its publications have loaded, and the feed reads the publications again, 20 s after it opens and at most once a session, when they are missing or 30 days old, or when, kept over a day ago, they hold no publication although a kept name is an OpenAlex work (every list kept before the browser ranked OpenAlex's `W…` ids as `openalex:W…` held none). Either write is a transaction that writes nothing when the decisions changed while the works were read. They go with the document on Disconnect, a new connection and account deletion. The Firestore rules that allow the Worker-owned `orcid` field must already be live before enabling these routes in a new environment.

Removing a connected iD never depends on `REQUEST_QUOTA_LEDGER`: a signed-in reader can always disconnect, even with every limit below reached or the ledger missing or down. Disconnect reads the user document first, and when it holds an iD, removes it as above without reserving anything, retry included. It needs no limit of its own: each removal undoes a completion that the daily write limit counted, or a connection made before these limits, and a second disconnect finds nothing to remove.

The ledger limits everything else. Each account can retain six connect write reservations per UTC hour and gets six attempts per hour for each of complete and disconnect. Complete reserves an attempt after validating the request body and before reading Firestore. Its attempts also have a shared ceiling of 2,400 per UTC day. A failed attempt keeps that charge. A disconnect that finds no iD reserves an attempt before reading anything more. It then reads the pending state and the decisions, reads the user document again (when an iD has been connected meanwhile, it removes that iD as above), and deletes only the versions it read. It returns `{ orcid: null }` without reserving writes if there is nothing to remove.

Connect, complete and that cleanup share 1,200 Firestore write units per UTC day. Connect reserves one write, complete reserves three, and cleanup reserves the size of its commit. The Worker returns the write reservation if the ORCID exchange fails, a confirmed service-account error prevents the commit, or Firestore definitively rejects the commit, including `RESOURCE_EXHAUSTED`. An ambiguous commit outcome stays charged. The ledger schedules cleanup for one hour after the UTC day ends.

A refused reservation returns `429 ORCID_WRITE_LIMIT` with `Retry-After` in seconds until the limiting window resets. Without the `REQUEST_QUOTA_LEDGER` binding, connect and complete return `503 ORCID_NOT_CONFIGURED` before reading the session, matching `/health`'s `features.orcid: false`, and the web says connecting ORCID is not available right now. A configured ledger that does not answer returns `503 ORCID_FAILED` before Firestore writes.

Deploy order for these limits: Vercel publishes the web first, then the Worker deploys. Either order is API-compatible: the routes and their answers keep their shape, and a web without the `ORCID_WRITE_LIMIT` message shows its generic ORCID failure.

`POST /institution/verification` accepts `{ email, nonce }` (2 KB cap), requires an allowed `Origin` and a freshly checked Firebase identity whose account has proven its own address (`emailVerified`, or a Google or GitHub identity carrying the same address, the same proof the digest asks for: Firebase flags no GitHub sign-in as verified), and returns only `{ sent: true }`. The nonce is a UUID v4 generated by the browser. The Worker derives `/institution/verify?state=<nonce>` from the request's `Origin`; clients cannot supply a redirect URL. Because the link carries a one-time sign-in credential, the deployed Worker accepts only `https://papertok.app` and `https://www.papertok.app` as that Origin, kept apart because each has its own browser storage and the nonce is in the one that asked. There, the other allowed Origins (the loopback ports, `https://mugar123.github.io` and `https://papertok-ten.vercel.app`) get `403 ORIGIN_NOT_ALLOWED`, so a local frontend cannot finish university verification against the production API. A Worker whose own request URL is on loopback (`localhost`, `127.0.0.1` or `[::1]`) also accepts a loopback Origin. Plain `wrangler dev` rewrites every request URL to the `api.papertok.app` route, so run `npx wrangler dev --local --port 8787 --local-upstream localhost:8787` to test this flow locally. It asks Firebase for an `EMAIL_SIGNIN` link with `returnOobLink: true`, then sends that credential through Resend. Firebase does not send the message. The callback still uses Firebase email-link authentication on the secondary Auth instance before `/institution/link` accepts its ID token. Enable **Email/Password** and **Email link (passwordless sign-in)** in Firebase Authentication, and authorize each frontend domain. Use HTTPS in production. See [Firebase's custom email-link delivery](https://firebase.google.com/docs/auth/admin/email-action-links).

Verification delivery uses the same Resend key and sender as the digest. The existing `FIREBASE_SERVICE_ACCOUNT_EMAIL` and `FIREBASE_SERVICE_ACCOUNT_PRIVATE_KEY` must identify a service account with `firebaseauth.users.sendEmail` on `FIREBASE_PROJECT_ID`. Production grants this single permission through the custom project role `papertokVerificationLinkSender`, alongside the existing `roles/datastore.user`; it does not need `roles/firebaseauth.admin`. OAuth tokens for Auth and Firestore are cached separately by service account and scope.

`REQUEST_QUOTA_LEDGER` limits verification requests to one per UTC minute and five per UTC day for each account and recipient, with 20 attempts per period across all accounts. Subjects are hashed before storage. Verification, test and digest emails share `EMAIL_DELIVERY_LEDGER` and `EMAIL_DAILY_SEND_LIMIT` (100 daily in production, matching Resend Free). Verification and test emails can each take at most 20 of them a day, so at least 60 are left for the digest. The delivery ledger stores a hashed request identifier and delivery status, never the email address, link or message body. Firebase generation has an 8 s deadline, Resend has 12 s, and the browser waits 30 s. A definite provider rejection releases the delivery reservation; an uncertain response keeps it reserved and leaves the browser request usable if the email arrives. It is not automatically resent. Codes distinguish `INSTITUTION_ACCOUNT_NOT_VERIFIED` (403), `INSTITUTION_VERIFICATION_LIMIT` (429), `INSTITUTION_VERIFICATION_UNAVAILABLE` (503) and `INSTITUTION_VERIFICATION_UNCERTAIN` (503). Deploy the Worker before the Vercel frontend; the existing link and unlink contracts are unchanged.

The request temporarily stores `{ uid, email, nonce, createdAt }` in browser local storage under `papertok_institution_verification`. It expires after one hour and is removed on cancellation, account change, unlinking or proof consumption. Requesting a new link replaces the old request. Open the email in the same browser and PaperTok account; other browsers and accounts must start a new request. The address never enters the continuation URL or the stored institution. The callback removes its credential from the address bar before routing and analytics, then asks for confirmation. Firebase consumes the one-time code on an Auth instance with memory-only persistence; the primary session and UID stay intact. Newly created proof accounts are deleted after the attempt; existing accounts are signed out. Cleanup failure does not undo a confirmed institution write. A failed lookup after proof consumption requires a new email link.

`npm run dev:emulators` also connects the secondary Auth instance to the Auth emulator. Retrieve its email links from the emulator log or local OOB-code endpoint. With it running, execute `FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 node --test src/services/institution-service.emulator.test.ts`. These tests exchange real emulator proofs but stub the Worker response: the deployed Worker deliberately rejects emulator tokens. `npm run check` builds the Vercel frontend and packages the Cloudflare Worker without deploying either. Before publication, verify Firebase's email-link setting, authorized frontend domain and actual mail delivery separately; local packaging cannot confirm them.


`GET /access?doi=<doi>&domain=<domain>` says whether a reader's library gives access to a paper: `{ status: 'entitled' | 'not-entitled' | 'unknown', collection, url }`. `not-entitled` means the library is not the reader's way in: it lists no full text for the paper, or, for an SFX library, the paper is open to anyone (below). It requires a Firebase ID token (the 60 s identity cache applies) and, when an `Origin` is sent, an allowed one. After validation, an edge-cache miss reserves one unit of the reader's own per-minute allowance in `RequestQuotaLedger`: `ACCESS_USER_MINUTE_LIMIT` per account (120) and `ACCESS_GLOBAL_MINUTE_LIMIT` app-wide (1,000) per UTC minute, kept apart from the `PROVIDER_USER_MINUTE_LIMIT` allowance of related papers and the specialist sources. A cached answer reserves nothing. A refusal is `429 PROVIDER_RATE_LIMITED` with `retry-after: 60`. A missing ledger, or one that answers with an error, is `503 PROVIDER_QUOTA_NOT_CONFIGURED`, and a ledger that cannot be reached is `502 ACCESS_LOOKUP_UNAVAILABLE`. None of these asks a provider, and the card shows no access chip, as on any failure. The DOI follows the `/oa` rule and the domain the institution-link rule; a malformed one is a 400 (`INVALID_DOI`, `INVALID_DOMAIN`). The optional `entityId` (an HTTP(S) SAML entityID such as Manitoba’s `http://CAF.AD.UMANITOBA.CA/adfs/services/trust`, or a URN assigned name such as `urn:mace:incommon:usc.edu`, up to 300 characters; `/institution/link` stores an entityID by the same rule) and `rorId` (`https://ror.org/…`) name the institution to GetFTR and are a 400 `INVALID_INSTITUTION_ID` when malformed. When the `GETFTR_API_KEY` secret is set and either id was sent, GetFTR's Entitlement API (`POST /v2.1/entitlements` at `GETFTR_API_URL`, `https://entitlements.prod.getft.io` by default) is asked first: `yes` is `entitled` with its version-of-record link and `collection: 'GetFTR'`, `no` is `not-entitled`, and `maybe`, an unsupported publisher or a GetFTR failure fall through. The library's Alma link resolver comes next, for the institutions in `INSTITUTION_RESOLVERS` (`worker/institution-resolvers.ts`, found by ROR id first and by a domain ROR lists for it second, never by a hand-checked mail domain, since one university answers to several domains; the table is generated by `scripts/diagnostics/alma-resolver-census.mjs`, which finds each library's institution code on its own pages and the Alma region by probing, and keeps only codes that answered): Crossref gives the journal's ISSNs (electronic first, at most two) and year, plus the article's volume, issue and first page, which go to the resolver with the DOI (`rft_id`) so that its link lands on the article rather than the journal's home page (Alma's APS parser reads the DOI, ScienceDirect's the volume and page), and the resolver's `svc_dat=CTO` answer is `entitled` when it lists a full-text service, preferring a subscription over a free one, whose `resolution_url` passes through the university's sign-in. A service Alma itself filtered out (`Filtered`, with a `Filter reason`) does not count, link or not: filtered for the date, it is a collection whose coverage ends before the article (Pau, Nature 2020, until 2012) and the answer is a refusal; filtered for any other reason (an IP range, a user group) it is a service the Worker cannot judge, and the answer is `unknown` rather than `not-entitled`. A library that sends readers straight to one service answers with `available_services` = `single_service` and no `full_text_indicator` at all (Harvard, Helsinki, Amsterdam, 2026-10-19); its services still carry Alma's filter marks, so such an answer is read from what it lists unfiltered: a live service is access, only filtered services is a refusal. A DOI Crossref does not know, a work without an ISSN, or a GetFTR failure with no resolver behind it is `unknown`. A domain with neither provider is a 404 `INSTITUTION_NOT_SUPPORTED`; a Crossref or resolver failure is a 502 `ACCESS_LOOKUP_UNAVAILABLE`, and so is a resolver answer the Worker cannot read: one without a context object, or one whose markup does not hold together, as when it was cut off or lost a tag or a quote (a single-service answer cut off before its services would otherwise read as a refusal, and a `Filtered` key that never closes would count a service Alma filtered out as access). Instead of validating the answer as XML, which took about 1 ms per answer in local Node measurements, the Worker checks its tags in one pass: every `<` starts a tag, a CDATA section or, at the very start, an XML declaration, every element closes inside the one it opened in, the root (`uresolver_content`) closes at the end, a key holds no element and no service opens inside another. The Worker matches tags only as Alma writes them, not in every spelling XML allows: element names without a namespace prefix, each attribute after a single space and in double quotes, with no space around `=` and no `<`, `>` or `&` in its value, no space before a tag's `>` or `/>`, a key with a value opened as `<key id="…">` and a link as `<resolution_url>`; and it reads a service up to the next `</context_service>`, so a service closed in its own opening tag (`<context_service .../>`) is refused too. An answer written otherwise is unreadable: read anyway, a `Filtered` key would count as absent, a full-text service written `service_type='getFullTxt'` would be skipped or lose its link, or a service would be read with the next one's keys. Every saved answer writes its tags this way. CDATA sections are read as literal text before extracting keys, services and links, so a `Filtered` value in CDATA still excludes its service and markup inside a public note cannot become a key or service. Text outside CDATA is not checked, so a complete answer that is not well-formed XML only because of an unescaped `&` is still read. Outside CDATA, only `&lt;`, `&gt;`, `&quot;`, `&#39;` and `&amp;` are decoded; any other reference stays as written, so a `Filtered` value written `&#116;rue` would not exclude its service. The 42 saved answers use only `&lt;` and `&amp;` outside CDATA. One 8 s deadline covers the whole lookup (GetFTR, Crossref and the resolver together), and the browser waits 10 s so a slow answer is still cached by both sides. The answer is the institution's, not the reader's, so it is cached at the edge by the normalized DOI, the library's institution code and the host it is asked on (or the domain when the institution has no resolver; a regional host can answer for a code without the library's data, so a row moved to the library's own host is asked again) and the ids, plus what the resolver was asked about (`citation=article`, so answers from before the article locators were sent are not served on) and how its answer is read (`reading=balanced-tags-cdata`, so answers that counted a filtered service as access, read a cut-off answer as a refusal, or read past a key left open or a tag written another way, are not served on either), for seven days, `unknown` for six hours, and errors not at all. This is a **new** route: deploy the Worker before the frontend.

Three rows of `INSTITUTION_RESOLVERS` carry `product: 'sfx'`: TUM, LMU and FAU, whose libraries run SFX instances on the Bavarian library network's server (`sfx.bib-bvb.de/sfx_tum`, `/sfx_ubm`, `/sfx_uben`; a pilot, the census's other SFX libraries are not read). For them the resolver step asks the instance an OpenURL 1.0 with the same ISSN, year, DOI, volume, issue and first page, `svc.fulltext=yes` (only full-text services: without it the instances also look up print holdings and loan options and answered in 5 to 10 s instead of 0.4 to 1.8 s on 2026-10-20) and `sfx.response_type=multi_obj_detailed_xml`. Only `getFullTxt` services of the journal asked about count: SFX resolves an ISSN to a journal of its knowledge base, sometimes another one (1234-5678 came back as a different journal), so the context object must carry the ISSN asked about; holdings, loans, document delivery and the other service types never count. SFX has no free flag, so a collection whose knowledge-base name says free, freely, open access, DOAJ or PubMed Central is open access rather than the library's and does not make the answer `entitled`; an answer that lists only such collections is `not-entitled`, like an answer without full text. A name without those words proves no subscription either: TUM listed MDPI's own platform for an Entropy article and SpringerLink for a Scientific Reports one, both open (2026-10-20). So an article whose version of record Crossref says is openly licensed, by the same rule `/oa` reads (`openLicenseFromCrossref`), is `not-entitled` without asking the instance: it is open access, not the library's. A missing licence proves nothing either way: Crossref has none for most closed articles (40 of the catalogue's 66 closed probe DOIs) and none for Entropy 19(2):87, an open MDPI article TUM's SFX also lists (2026-10-20). So when the instance lists a service it does not name free, the Worker asks Unpaywall, the `/oa` route's source, about the DOI: an article whose published version Unpaywall has behind the publisher's paywall (`closed`, or `green` with only a repository copy) is `entitled`; one open at the publisher (`gold`, `hybrid` or `bronze`) is `not-entitled`; a DOI Unpaywall has not indexed, or a record without one of those statuses, is `unknown`; an Unpaywall failure is a 502. Unpaywall is asked once per lookup, inside its deadline, and only when the answer depends on it. A closed article keeps its subscription beside any free collections. An answer about another journal or without a knowledge-base record, a related journal's service, full text of selected articles only, a licensed service linked only over plain http, or `sfx.has_full_text` without a listed service is `unknown`; an incomplete answer (its root, an object or a service left open), an HTML page or an SFX failure is a 502. SFX does not authenticate the reader, and its target URL goes straight to the publisher, usually the article's DOI link. `url` is that link through the remote-access login the library documents, the row's `proxy`, with the target encoded as `qurl`: TUM's eAccess (`https://tum-eaccess.de/login?qurl=`) and LMU's E-Medien login (`https://emedien.ub.uni-muenchen.de/login?qurl=`), both EZproxy, kept such targets whole, their own encoded parameters included, on the way to the university's sign-in (2026-10-20). A link already on the login's host, or on a host the row lists in `signsIn` because its links start the library's sign-in themselves (LMU's Gale links, on `find.gale.com` and `link.gale.com`, reach LMU's Shibboleth), is left as it is; LMU's EBSCO and Nexis Uni links end at the platform's own sign-in without E-Medien, so they go through it. FAU documents eduVPN and Shibboleth per database and no general login, so its links go to the article directly; off campus its readers sign in at the publisher or connect to the VPN. The edge cache key of these rows also carries `product=sfx`, and the login and the self-signing hosts when they have them.

`GET /institution/services?domain=<domain>` checks publications and publisher platforms for the linked library. It returns `{ services: [{ id, name, publisher, url, monogram, color, collection, ownPlatform, platformId? }], partial, unchecked, remaining, checkedAt }`. Authentication, origins, institution identifiers and provider errors follow `/access`, without its DOI parameter; an `offset` parameter from older clients is ignored. Each request, after validation and before any provider is asked, reserves one unit of an hourly allowance in `RequestQuotaLedger`: `INSTITUTION_SERVICES_USER_HOURLY_LIMIT` per account (30) and `INSTITUTION_SERVICES_GLOBAL_HOURLY_LIMIT` app-wide (600) per UTC hour. The request is counted rather than the probes because one request may probe the resolver dozens of times; a cold library takes the client up to ten requests. A refusal is `429 INSTITUTION_LOOKUP_LIMIT` with `retry-after` set to the seconds left in the hour. A missing ledger, or one that answers with an error, is `503 PROVIDER_QUOTA_NOT_CONFIGURED`, and a ledger that cannot be reached is `502 ACCESS_LOOKUP_UNAVAILABLE`. None of these asks a provider. The client keeps what earlier requests of the same check read as a partial list, or, with nothing read, shows its error state with Retry. The verdicts are kept in the `INSTITUTION_SERVICES_STORE` KV namespace (`wrangler.toml`; `npx wrangler kv namespace create INSTITUTION_SERVICES_STORE` prints the id of a new one): one record per library, keyed by a hash of the parameters the probes are sent with (the resolver's institution code and host, the product, the ids once GetFTR gets them, and how the answer is read), holding a verdict per catalogue entry under the entry's id, ISSN, year, probe DOI and package hint, so a renamed or recoloured entry keeps its verdict and a changed probe is a new entry. A request answers from the stored verdicts and probes only the entries without one: a catalogue that grows costs the entries added, and a reader whose library was read already gets the list at once from any location. Probes run six at a time; no probe starts more than 6 s after the first resolver probe, each request has a 12 s deadline, and the entries no probe started for are `remaining`: the client asks again (up to ten requests in 45 s) and the next request goes on from the store, so a slow library is read in a few requests the first time and once. A probe the deadline cut is `partial` and is not stored, so it is asked again next time; an entry no provider can decide on is `unchecked` and stored as such; a verdict older than 30 days is asked again, and a record nobody asks about for 90 days expires. A request whose probes all failed with nothing in the store is a 502; a missing binding is one too, logged. When every resolver probe of a request failed, that library's resolver is not probed again for 30 minutes in that Cloudflare location, whatever institution ids readers send: a marker in the edge cache, not KV, whose daily writes are few. A request whose GetFTR answer took longer than the start window leaves no marker: GetFTR shares the deadline, so the resolver's probes had less time than a quick request gives them. Until it expires, an entry the store has no verdict for counts as a failed probe without being asked, so the list is `partial`, or a 502 when the store has nothing for the library. Without the marker, every request probed a failing resolver as often as the start window allowed. The answer is `cache-control: no-store`: the store is the cache, and the browser keeps the list in `localStorage` by institution for a day (an hour when partial), so the dialog opens on it. On 2026-10-21 USAL's 198 titles took four pages of 36 and a cold edge cache in every location; the browser kept its copy for five minutes, so every reopen after that started over.

`SERVICE_CATALOGUE` (`worker/institution-services.ts`) contains 210 candidates: 66 publisher platforms, eight news/business publications and 136 individual journals. `kind` distinguishes these in the catalogue; journal rows use a canonical print-ISSN ID, retain their eISSN and discovery `sources`, and reference their publisher logo through `platformId`. The optional `platformId` in the response lets journal rows reuse bundled platform logos without merging their access results. Platform probes use a flagship journal's ISSN and year and a paywalled DOI. GetFTR is asked in batches of twenty DOIs when configured; undecided or failed probes fall through to the institution's resolver. The eight press publications and 136 added journals have no probe DOI and go directly to the resolver by ISSN and year. Without a resolver they count as `unchecked`, even when GetFTR is available. An accessible sample identifies a source worth trying; it does not establish access to every article or every year. The individual DOI check and feed ordering are unchanged.

Only paid full-text services count, excluding free archives and services Alma filtered out. A service hidden by an IP or group restriction counts as `unchecked`. For an SFX library the same reading as `/access` applies: free collections are left out, and an answer about another journal or one that cannot be judged leaves the platform `unchecked`. Legacy platform probe articles were closed when selected. Added journal probes target a subscription year (2021), without claiming that all articles are paywalled. A service SFX does not name free counts as library access here, without asking Unpaywall; the per-paper answer asks about the article itself. A press title has no probe article. The Guardian, free on the web, came back from TUM only through PressReader and from LMU through Gale, Nexis Uni and PressReader (FAU: no full text, 2026-10-20), but an SFX service for its website that is not named free would be listed. A press title's library link goes through the row's login as on `/access`. The package name matching `packageHint` is preferred; otherwise `ownPlatform: false` and `collection` identify the aggregator, such as ProQuest or EBSCO. Finding a newspaper in an aggregator does not establish a direct website subscription. For the titles without probe DOIs, `url` is the selected library service link so that the row opens that access route; existing platform links keep their publisher destinations. Bundled logos live in `src/assets/publishers/`, including their provenance; the browser fetches none from publishers at runtime.

The additional titles are The Economist (0013-0613), Financial Times (0307-1766), The Wall Street Journal (0099-9660), The New York Times (0362-4331), The New Yorker (0028-792X), The Guardian (0261-3077), Harvard Business Review (0017-8012), and Bloomberg Businessweek (0007-7135). Candidates came from [MIT's news guide](https://libguides.mit.edu/news/home), [its science journalism guide](https://libguides.mit.edu/sciencejournalism) and the [publisher's ABI/INFORM title list](https://tls.search.proquest.com/titlelist/jsp/list/tlsSingle.jsp?productId=10000008); identifiers were checked against publisher/library records. These are sources of candidates, not a universal or university-specific holdings list. Probes use 2025, the last complete calendar year at addition. On 2026-10-19 MIT returned paid services for all eight, and USAL for six (no service for NYT or Businessweek). The Guardian's [public website is free to read](https://patrons.theguardian.com/); only a paid library collection qualifies here. Embargoes, editions and collections can differ, so these observations are not a promise of current article access.

PAP-71 batch (2026-10-20) expands **74 to 103** candidates, adding seven Nature journals and 22 IOPscience journals. This brings the sampled scholarly journals from 66 to 95; the eight press titles are unchanged. Nature candidates came from [Harvard's Nature directory](https://library.harvard.edu/services-tools/nature) and [Nature's journal index](https://www.nature.com/siteindex); each journal homepage supplies the print and electronic ISSNs. IOP candidates and identifiers came from [Vilnius Tech's IOPscience EXTRA catalogue](https://vilniustech.lt/files/4859/242/12/15_0/IOPscience%20EXTRA_list%20of%20journals_2023.pdf), cross-checked with [Mahidol's 2021 title list](https://stang.sc.mahidol.ac.th/pdf/subscription/IOP_titlelist2021.pdf). Per-entry source URLs are retained in the catalogue. These university lists identify candidates, not subscriptions at the reader's university. Print/electronic editions and repeated appearances across lists are merged into one probe by ISSN/eISSN; a test rejects identifier collisions and invalid checksums. The existing Nature and Journal of Physics: Condensed Matter probes are not duplicated. New journals use 2021, a year covered by the discovery lists; results do not imply current-year or article-level access. No provider calls are added to ingest or rank papers.

This batch deepens Nature and IOPscience coverage while preserving all 66 existing platform probes. It is not an exhaustive inventory: most platforms still have a single journal sample, other Nature/IOP titles and historical title changes remain unlisted, and no new paywalled DOI has been verified for GetFTR-only institutions. Such institutions report the new journals as unchecked. Existing page size, concurrency, request budgets, deadlines, cache invalidation and client continuation remain unchanged. A successful sample must never substitute for `/access` on the article being opened.

The second PAP-71 batch (2026-10-20) expands **103 to 127** candidates, or 119 scholarly journal samples plus eight press titles. The first 29 individual journals all belonged to Nature or IOP; SAGE and Oxford each had only one platform sample, and Human Kinetics and Policy Press had none. This batch adds six journals from each of those four publishers:

| Publisher | Coverage added | University discovery lists |
| --- | --- | --- |
| Human Kinetics | Adapted physical activity, physical education, coaching, kinesiology, sport history and sport psychology | [Graz's licensed journal list](https://ub.uni-graz.at/en/news/neu-human-kinetics-journals/) |
| Policy Press | Social policy, evidence use, poverty, voluntary organisations, families and social work | [North South University's Policy Press list](https://library.northsouth.edu/library-collections/online-database-journals/policy-press/) |
| SAGE | Education research, learning disabilities, educational policy, urban education and teacher education | [NIEPA's education collection](https://niepa.ac.in/download/Sage-Education%20Subject%20Collection-%20List%20of%20Journals_120_2023.pdf) |
| Oxford University Press | Legal studies, human rights, constitutional law, history, art history and applied linguistics | [Symbiosis/SCALSAR's library guide](https://scalsar.edu.in/assets/pdf/learning_resource_centre_SCALSAR.pdf) and [Pisa's publishing list](https://sba.unipi.it/en/open-access-e-open-science-0/elenco-delle-pubblicazioni-oa/416) |

Identifiers and subscription archives were cross-checked against the [Human Kinetics catalogue](https://www.humankinetics.com/AcuCustom/Sitename/DAM/169/HK_APR_catalog_US.pdf), its [2017 product guide](https://www.humankinetics.com/AcuCustom/Sitename/DAM/158/Human_Kinetics_2017_Product_Guide.pdf), [Bristol's journal catalogue](https://bristoluniversitypress.co.uk/asset/12107/journals-catalogue-autumn-23.pdf), publisher journal records, Crossref metadata and the [ISSN record for Journal of Teacher Education](https://portal.issn.org/resource/ISSN/1552-7816). Per-entry sources retain the relevant university list and publisher references. North South labels its directory as open access, and Pisa's list concerns open-access publishing; neither proves paid holdings. The probes ask about the archived subscription year 2021 and still exclude resolver services marked free. No claim is made about current subscriptions, all articles being paywalled or access at another university.

Human Kinetics uses its official favicon; Policy Press uses its parent Bristol University Press favicon. Both are bundled unchanged with source attribution. Their logo IDs do not add duplicate platform probes. SAGE and Oxford journals reuse their bundled logos. The batch appends candidates, preserves request limits and uses the existing catalogue fingerprint to invalidate cached pages. GetFTR-only institutions cannot check these DOI-less additions. Most publishers still have a single sample; regional journals, additional languages and other disciplines remain gaps. This is a broader access sample, not a complete holdings inventory.

The third PAP-71 batch (2026-10-21) expands **127 to 145** candidates: 137 scholarly journal samples and eight press titles. Cambridge, Emerald and Canadian Science Publishing each previously had one platform probe and no individual journal rows. Six additions per publisher cover:

| Publisher | Journal samples added | Discovery and identifier sources |
| --- | --- | --- |
| Cambridge University Press | The Journal of Agricultural Science; Journal of Dairy Research; Antiquity; Latin American Antiquity; Religious Studies; Journal of Linguistics | [CEU San Pablo's subject list](https://www.uspceu.com/Portals/0/docs/Biblioteca/recursos/Cambridge-listado-por-materias.pdf), [Hyderabad's 2022 subscriptions](https://igmlnet.uohyd.ac.in/Cambridge%20Journals/Cambridge%20Journals/Cambridge%20Journals%202022.htm) and journal homepages |
| Emerald Publishing | Agricultural Finance Review; British Food Journal; Supply Chain Management; International Journal of Contemporary Hospitality Management; Disaster Prevention and Management; Records Management Journal | [NISER's title list](https://www.niser.ac.in/library/content/emerald-publishing-journals-through-onos), [Salzburg's 2022 eligible journals](https://www.plus.ac.at/wp-content/uploads/2023/01/Liste-Emerald.pdf) and publisher journal records |
| Canadian Science Publishing | Canadian Journal of Forest Research; Canadian Journal of Fisheries and Aquatic Sciences; Canadian Journal of Earth Sciences; Canadian Geotechnical Journal; Botany; Canadian Journal of Zoology | [Laurier's collection directory](https://library.wlu.ca/resources/databases/csp), [Sikt's hybrid title list](https://www.openscience.no/en/csp) and the [publisher's journal catalogue](https://blog.cdnsciencepub.com/wp-content/uploads/2018/08/PricingCatalogue-2019.pdf) |

The lists serve different purposes: Hyderabad records subscriptions, CEU lists subjects, NISER lists an institutional collection, Salzburg lists publishing eligibility, and Laurier describes its publisher collection. None establishes another reader's holdings. Print/electronic identifiers were cross-checked with publisher records and available Crossref metadata; Salzburg's column labelled E-ISSN contains print identifiers for several selected journals, so it is not used to assign electronic editions. Crossref also repeats the print ISSN as electronic for Supply Chain Management and Records Management Journal; their distinct eISSNs come from Emerald's journal records.

These probes retain the archived year 2021 and no article DOI. Journal of Linguistics now has a research-open model in CEU's list; its [April 2021 issue](https://www.cambridge.org/core/journals/journal-of-linguistics/issue/1203207C9AC683BBFB4AF081936AFFE0) still lists articles requiring access. The probe concerns that older archive, not current open articles. The additions reuse existing publisher groups and logos and do not change deadlines, concurrency, page size or access rules. At 36 candidates per page, a fast complete scan now needs five pages rather than four; slow scans still retain continuation. GetFTR-only institutions report these titles as unchecked. Tests exercise independent paid, aggregator and free-only outcomes through both Alma and SFX; no live institution holdings were inferred from the discovery lists.

The fourth PAP-71 batch (2026-10-21) adds 15 humanities and social-science journals, taking the catalogue from **145 to 160** candidates. Chicago, UC Press and Duke each previously had only one platform sample. The new rows cover:

| Publisher | Journal samples added |
| --- | --- |
| University of Chicago Press | Current Anthropology; Ethics; Signs: Journal of Women in Culture and Society; Critical Inquiry; American Journal of Sociology |
| University of California Press | Music Perception; Journal of Musicology; 19th-Century Music; Journal of the Society of Architectural Historians; Gastronomica |
| Duke University Press | Ethnohistory; Public Culture; GLQ: A Journal of Lesbian and Gay Studies; Journal of Middle East Women's Studies; Theater |

Discovery cross-checks used [Delhi's database title list](https://shivaji.du.ac.in/files/studentcorner/A-Z%20LIST.pdf), [Calcutta's 2024 e-journal list](https://www.culibrary.ac.in/e-journals-list-2024.html) and [Helsinki's musicology guide](https://libraryguides.helsinki.fi/musicology/articles-journals). These are title-selection sources, not evidence of another institution's access: Delhi includes historical JSTOR coverage and Calcutta lists aggregator routes. [Iwate Prefectural University's Chicago subscriptions](https://libipu.iwate-pu.ac.jp/drupal/ja/node/270) also distinguish print and electronic holdings for Current Anthropology and Signs; neither implies an online subscription for every year.

Print/electronic ISSNs come from [Chicago's publisher coverage list](https://www.journals.uchicago.edu/pb-assets/docs/division/Univ-of-Chicago-Press-Jrnls-2026content-coverage-1754941306380.pdf), UC Press journal homepages, and [Duke's KBART lists](https://dukeupress.edu/information-for/librarians/account-administration/title-list). Duke's 2022 expanded-collection file marks all five selected titles as paid full-text coverage starting before 2021. UC Press's 2021 issues and Chicago's coverage periods also include the probe year.

The additions retain ISSN/year resolver checks for 2021, without adding article DOIs or collection-wide entitlements. Free-only results remain excluded; aggregator results keep the library's access link. Existing publisher groups, logos, cache fingerprinting and scan limits apply. A fast full scan still takes five pages of at most 36 candidates; slow scans retain their continuation. Tests cover both Alma and SFX and continuation through the final new title. GetFTR-only institutions cannot check these DOI-less rows.

The fifth PAP-71 batch (2026-10-21) adds 20 journals, taking the catalogue from **160 to 180** candidates. It adds four samples in each requested discipline:

| Discipline | Journal samples added |
| --- | --- |
| Law | The Cambridge Law Journal; Legal Theory; The Journal of Legal Studies; The Journal of Law and Economics |
| Politics | American Political Science Review; British Journal of Political Science; International Organization; The Journal of Politics |
| Economics | Econometric Theory; Journal of Labor Economics; Economic Development and Cultural Change; National Tax Journal |
| Philosophy | Philosophy; Utilitas; Canadian Journal of Philosophy; The British Journal for the Philosophy of Science |
| Literature | Victorian Literature and Culture; Modern Philology; English Literary Renaissance; Classical Philology |

Selection uses [IIT Ropar's Cambridge list](https://www.iitrpr.ac.in/library/cupj.php) and [Delhi's database title list](https://shivaji.du.ac.in/files/studentcorner/A-Z%20LIST.pdf), cross-checked against publisher journal pages and Chicago's coverage list linked above. Historical university lists may name previous publishers or aggregator archives; the catalogue uses current Cambridge and Chicago groups and publisher-verified print/electronic ISSNs. These sources select candidates, not an institution's current entitlements.

The probes use the archived year 2021. Legal Theory and Canadian Journal of Philosophy announce open-access transitions in 2026; their [2021 Legal Theory articles](https://www.cambridge.org/core/journals/legal-theory/listing?pageNum=6) and [Canadian Journal of Philosophy volume 51](https://www.cambridge.org/core/journals/canadian-journal-of-philosophy/volume/1F8EE8215B3DF47D9E71E94DC815A361) still include restricted content. The [January 2021 British Journal of Political Science issue](https://www.cambridge.org/core/journals/british-journal-of-political-science/issue/79C1B72920920B6DF4A21979E2218177) likewise includes articles requiring access. A paid archive match does not imply that current open articles require a subscription.

All 20 additions reuse the existing groups, logos and ISSN/year checks. They add no probe DOIs, and 20 resolver requests to a library's first reading. Tests cover paid publisher routes, aggregator links and free-only exclusion. GetFTR-only institutions leave the 114 DOI-less titles unchecked. Live authenticated Worker holdings were not verified; emulator identity tokens are rejected by that deployment.

The sixth PAP-71 batch (2026-10-21) adds 18 journals, taking the catalogue from **180 to 198** candidates. Wiley, Taylor & Francis and INFORMS previously had only a flagship platform probe each. The new samples cover:

| Discipline | Added titles |
| --- | --- |
| Nursing | Journal of Advanced Nursing; Journal of Clinical Nursing; Research in Nursing & Health |
| Veterinary medicine and animal nutrition | Veterinary Surgery; Journal of Veterinary Pharmacology and Therapeutics; Journal of Animal Physiology and Animal Nutrition |
| Geography, planning and transport | Urban Geography; Regional Studies; Journal of the American Planning Association; Housing Studies; Transport Reviews; Cartography and Geographic Information Science |
| Operations research, logistics and marketing | Operations Research; Mathematics of Operations Research; Transportation Science; Manufacturing & Service Operations Management; INFORMS Journal on Computing; Marketing Science |

Discovery used [Yuanpei's nursing journal list](https://lib.ypu.edu.tw/p/404-1021-67932.php), [Nihon University's departmental subscriptions](https://chs.nihon-u.ac.jp/library/ej-link/), [Calcutta's 2024 e-journal list](https://www.culibrary.ac.in/e-journals-list-2024.html), [Delhi's A–Z list](https://shivaji.du.ac.in/files/studentcorner/A-Z%20LIST.pdf) and IISc's INFORMS lists ([first page](https://library.iisc.ac.in/journals-informs), [second page](https://library.iisc.ac.in/journals-informs?page=1)). The veterinary titles also appear in [Seville's public JCR subject list](https://bib.us.es/sites/bib3.us.es/files/jcr_2016_science.pdf); that ranking list establishes title identity, not library holdings. Titles, print ISSNs and eISSNs were cross-checked with publisher pages; [NLM's catalogue](https://www.ncbi.nlm.nih.gov/nlmcatalog/?term=0160-6891) additionally confirms Research in Nursing & Health. Each candidate retains its discovery and publisher sources.

[INFORMS now distributes institutional online subscriptions through EBSCO Business Source](https://pubsonline.informs.org/page/opre/prices-and-ordering), effective January 1, 2026. The candidates still check the 2021 archive and preserve the library resolver's access URL and collection, including EBSCO routes. Their publisher group does not establish a PubsOnline entitlement or access to every INFORMS journal.

All 18 additions use ISSN/year checks with no probe DOI. A fast complete scan now needs six pages of up to 36 candidates, with up to 18 additional resolver requests overall. Per-page budgets, deadlines and concurrency are unchanged. Tests cover paid publisher routes, aggregator links, free-only exclusion and slow-client continuation through Marketing Science. GetFTR-only institutions leave 132 DOI-less titles unchecked. Public lists are discovery evidence only; live authenticated Worker holdings remain unverified because that deployment rejects emulator identity tokens.

The seventh PAP-71 batch (2026-10-21) adds 12 journals, taking the catalogue from **198 to 210** candidates. Edinburgh and Brill each had only one flagship sample; archaeology had no dedicated journal rows. The additions cover:

| Area | Titles |
| --- | --- |
| Corpus linguistics, morphology, translation and history | Corpora; Word Structure; Translation and Literature; Journal of Scottish Historical Studies |
| Comparative religion, early Christianity, Jewish texts and Arabic studies | Numen; Vigiliae Christianae; Dead Sea Discoveries; Arabica |
| Archaeology and public heritage | World Archaeology; Journal of Field Archaeology; Medieval Archaeology; Public Archaeology |

Selection cross-checked public lists from several universities: [Kyoto's hosted Edinburgh catalogue](https://kias.asafas.kyoto-u.ac.jp/nakba2008/holy_land_studies.pdf), [UAB's translation journal directory](https://www.bib.uab.cat/human/acreditacions/planes/publiques/revistes/revistesidcas.php?area=eti&idrev=348&menuidioma=cas), [Minnesota's UK and Irish Studies guide](https://open.lib.umn.edu/europeanstudieslibrarians/chapter/11-uk-and-irish-studies/), [Florida's archaeology guide](https://guides.uflib.ufl.edu/anthropology/archaeology) and [Avinashilingam's hosted humanities index](https://avinuty.ac.in/sites/avinuty.ac.in/files/31-10-2023/WOS%20Arts%20%26%20Humanities%20Journal%20Listing.pdf). The Brill titles also appear in [CSIC's title list](https://bibliotecas.csic.es/es/portales-de-e-revistas-titulos-disponibles-brill); Numen and Vigiliae Christianae were cross-checked against the Avinashilingam list. The hosted catalogues and index identify titles, not university holdings.

Print and electronic ISSNs were checked against publisher records retained in each entry's `sources`: Edinburgh's linguistics, classics and Scottish studies catalogues, Brill's journal records and Taylor & Francis's archaeology title list. [Corpora and Word Structure opened their 2025 volumes through Subscribe to Open](https://edinburghuniversitypress.com/news/post/eup-flips-8-journals-in-expanded-s2o-programme/); the publisher distinguishes those open volumes from subscriber backfiles. These candidates check the 2021 archive, not current open articles, and never establish collection-wide access.

All additions reuse existing publisher groups and ISSN/year checks, without probe DOIs or changes to the response contract. GetFTR-only institutions leave 144 DOI-less candidates unchecked. With the current KV store, a library whose other verdicts are fresh needs only the 12 new probes, possibly across multiple bounded requests; the six-probe concurrency and deadlines are unchanged. Tests cover paid publisher and aggregator routes, free-only exclusion, the final added title and reuse of stored verdicts without further resolver requests. Live authenticated Worker holdings remain unverified; emulator identity tokens are rejected by that deployment.

The client groups the returned rows by `platformId` (or the row ID for a standalone source). A Base UI disclosure shows the journal matches and each original access route, including aggregator labels. A platform sample supplies the group name when present; otherwise the publisher name is used. Counts in the overview describe groups, not subscriptions or complete collections. Collapsed and closing content stays out of keyboard navigation. Source rows arrive in a short, bounded cascade; disclosures animate their height in both directions. Keyboard interaction skips spatial motion, and reduced motion removes displacement and height transitions. No additional entitlement or collection-wide access is inferred.

A failed or unreadable probe, a probe the deadline cut short included, sets `partial: true` and is never read as no access; a request where every probe made failed, with nothing in the store, returns 502. The client asks again while `remaining` is above zero, keeps the last list if a later request fails (as partial, for an hour), and bounds the whole operation to 45 s and ten requests, with 15 s per request. The list is kept in `localStorage` by institution, so a reload opens on it: a complete one for a day, a partial one for an hour, errors not at all. Worker and frontend can be deployed separately; deploy the Worker first: an older client stops after one request and keeps what that request read.


`/sources/pubmed` runs the whole E-utilities chain server-side — esearch, then esummary and efetch
in parallel — and returns the three upstream payloads unchanged, so the browser keeps its own
mappers. Run from the browser that chain was three serial round trips with nothing cacheable in
between, and NCBI counts them against the caller's IP, so readers behind one NAT rate-limited each
other. `NCBI_API_KEY` is optional and raises the upstream allowance from 3 to 10 requests a second;
without it the route still answers. If efetch fails while the summaries succeed the route still
returns 200, marked `_papertok.efetch: "unavailable"`, because the client already falls back to
OpenAlex and Europe PMC for the abstract — and the ten-minute TTL bounds how long that degraded
answer can be served.

`/sources/pubmed` and `/sources/s2` deliberately do **not** require a Firebase identity: the author
pages are public, so demanding a session would make those branches run, fail locally and be
swallowed. They take the same trade `/openalex/*` does — origin gate, edge
cache, and a **global** per-minute ceiling reserved only after a cache miss
(`PUBMED_GLOBAL_MINUTE_LIMIT`, `S2_GLOBAL_MINUTE_LIMIT`). `/related` and `/enrich/s2` (the
enrichment's abstract batch) share the Semantic Scholar ceiling with `/sources/s2` because all
three spend the same provider allowance;
the browser's old per-tab limiter counted per caller, so N tabs were N times the limit.

`/share/{paper,list,entity}/…` answers HTML: the page a crawler reads for a shared link
(`worker/share-pages.ts`). `vercel.json`
rewrites crawler user agents from `/paper/…` and `/public/{list,entity}/…` here. A paper link from
before ENG-44, `/public/paper/…`, gets a 308 to `/paper/…` from Vercel before any rewrite. The routes are
public, GET and HEAD only, and need no `Origin`: they sit ahead of every Origin gate. Each answers
the deployed shell (`https://papertok.app/index.html`, kept five minutes) with the page's own
head, a static copy inside `#root` and, for a paper, the paper as a JSON seed; a page whose source
is final about it is a 404 with `noindex`, a DOI or PMID OpenAlex has not indexed yet and a
provider failure get the generic head. A path that names no page is a 404 before admission or any
lookup; that includes a DOI key with a whole `.` or `..` path segment, which the URL parser would
otherwise resolve into another OpenAlex record's path. The record behind a paper or an entity is
kept 24 hours, a list's five minutes (its owner can take it back), a missing page one hour and a
failure two minutes, and the page is composed per request, always in English (`Accept-Language` is
not consulted, so there is no `Vary: Accept-Language`). What a miss
may spend is bounded before any provider is asked — 60 a minute and 1000 a day in all (`share:`
ledger periods), 120 arXiv calls an hour with the unit given back when no seat comes — and each
billed OpenAlex call is then also reserved on the shared OpenAlex budget, in the enrichment tier
(see the budget tiers under `/openalex/*` below). A lookup by DOI, work id, PMID or entity id is
free and reserves nothing; only the arXiv landing-page lookup reserves a unit. A paper
keyed by an OpenReview forum id is read from OpenReview alone, signed in as `/sources/openreview?id=`
is, under the share admission and no ceiling of its own; an id OpenReview does not have is final,
a 404, and a Worker without the OpenReview account fails the lookup like any provider failure.
Identical requests in one isolate share one lookup; a refused admission is not cached, and a
failure never replaces a record another request found. Lists are read from Firestore
anonymously, so the rules decide as they do for a visitor. These are **new** routes: deploy the
Worker before the frontend, and check them with a crawler user agent. The release that moved a
paper's page to `/paper/…` (ENG-44) reverses that order once: the Worker's canonical and list links
name `/paper/…`, which a frontend from before it answers with its 404 page, so deploy the frontend
first. Deploy the Worker at least 5 minutes after Vercel publishes: the HTML shell can stay cached
for 5 minutes, and a shell from before the release would run old JavaScript against the new
`/paper/…` links. Do not wait much longer than that, because until the Worker is deployed a crawler
on `/paper/…` gets the old Worker's page, whose canonical still names the redirecting
`/public/paper/…`.

A looked-up entity previews with its own card: `/share/image/entity/:type/:id`, a 1200x630
PNG this Worker draws (`worker/share-image.ts`, laid out in `worker/share-card.ts`, drawn with
satori and resvg in `worker/share-card-render.ts`). It prints the name and the type, an
institution's city and country, a journal's publisher or a topic's subfield, and the works and
citations OpenAlex counts; a count OpenAlex did not give, or gave as zero, is left out. An
author's last known institution is not printed, because OpenAlex infers it from the latest
paper. The picture is an institution's logo, the Wikimedia thumbnail OpenAlex links, when it
is a PNG, a JPEG or an SVG; an author gets initials, as in the Explorer, and every other type
its icon. The card reads the page's record through the same cache and admission, so a crawler
that reads the page first usually costs no second lookup (the cache is per data centre).
Requests for the same card arriving together in one isolate share a single drawing.
Each gets its own response body because the runtime binds streams to the request that
created them.
The logo is fetched from Wikimedia hosts only, every redirect checked, within 4 seconds and 1 MB.
A card is kept a day, or an hour when its logo could not be fetched. An entity the card cannot
be drawn for (missing, failed to load, a name outside the Latin ranges in
`worker/share-card-assets/README.md`, a renderer error) redirects to its type's static image,
kept five minutes. An address with no looked-up entity, a name-only page among them, answers
404. The Worker's own `robots.txt` allows `/share/image/`, because Twitterbot does not fetch
an image that `robots.txt` disallows.

A found paper previews with its own card too: `/share/image/paper/:key`, the same 1200x630
renderer with the title, the venue and year, and the first three authors with "et al.", fewer
when three do not fit on one line. It is read from the page's record the same way and kept a
day. A title outside the
Latin ranges, Greek letters included, a paper not found or a renderer error redirects to the
default static image; an author line or a journal name the fonts cannot draw is left off.
Crawlers fetch the card from `api.papertok.app` and the page through Vercel, often in different
data centres, so a shared paper can spend a second lookup against the `share:` ceilings above
when the card's data centre has not kept the record.

The static previews and their alt text depend on the kind of page (`getShareImage` in
`src/utils/public-navigation.ts`). Each entity type (a concept shares the topic's) and a list
have their own; a paper, a name-only entity and every failure use the site's. The images are
files the frontend serves from `public/og/`, and the Worker only links to them. A release that
adds or renames one deploys the frontend before the Worker and keeps the old file until the
Worker is out.

`SEMANTIC_SCHOLAR_API_KEY` is listed above as if it were optional. It is not, in practice.
Measured on 2026-08-24, Semantic Scholar's anonymous pool refused **10 of 10** requests from a
residential address and **9 of 10** from the Worker: without a key, `/sources/s2` and `/related`
are both effectively unavailable, and were before either route existed. The secret was set on
**2026-09-02** and the difference was measured the next day — 5 of 6 through the Worker against
0 of 6 anonymous in the same minutes — so `/health` now reports `semanticScholarKeyConfigured`
alongside `pubmedKeyConfigured`. They are not the same kind of flag: NCBI's absence costs speed,
this one costs the source. A refusal is relayed as a 429 with the provider's own `retry-after`, not
flattened into a 502, so a client can tell a rate limit from an outage; every `/sources/*` route
does this now, not only Scopus.

The key's introductory rate limit is **1 RPS**, and Semantic Scholar applies it per second: of
five requests in one second, one is answered and four refused at once, with no `retry-after`
(measured 2026-09-03). `S2_GLOBAL_MINUTE_LIMIT` (60, shared by `/sources/s2`, `/related` and `/enrich/s2`, the
enrichment's abstract batch) is the same average and no say over which second, so all three
share the pacing ledger in `worker/upstream-pace.ts`. Each reserved send window stays at least
one second from the others, including across clock-second boundaries. The ledger allows 250 ms
for delivery and timer delay; a caller that misses its window cannot send on that reservation.
The next window opens one second after the previous one ends, so under sustained load sends
start at least 1.25 s apart: about 48 a minute, below the 60 the minute ceiling allows.
A caller waits at most 2.5 s, excluding the ledger round trips, and receives `retry-after: 3`
when no window is available within that budget. This also applies to the agent's
`find_similar_papers` call through `/related`; retries and minute allowances are unchanged.
Any gate that refuses — the minute ceiling, the identity quota, the beat, the OpenAlex
budget — gives back every unit an earlier gate had already taken for this request:
`reserveGates` accumulates what each gate takes, and `cacheResponse` refunds all of it on a
refusal. A ledger that cannot be reached between two gates refunds the same units from inside
`reserveGates` itself, which then re-throws so the router still answers with a 502. What is
never refunded is a failed fetch: a timeout is a send the provider received and did not
answer, and the ledger counts sends, not answers.
The pacing refusal's three-second wait is derived from its 2.5 s budget. The router's
separate fallback for a provider refusal without `Retry-After` remains two seconds.
A refusal Semantic Scholar does send is relayed with the same short wait from both routes;
`/related` used to flatten every failure into a bare 502. Raising the ceiling does not help at
1 RPS — asking Semantic Scholar for a higher limit is what does.
A paper Semantic Scholar has not indexed (its recommendations endpoint answers 404) is not a
failure: `/related` answers 200 `{ recommendedPapers: [], code: 'PAPER_NOT_INDEXED' }` and caches
it for one hour instead of a day, so a newly indexed paper gets its recommendations soon.

`/openalex/*` exists because OpenAlex changed underneath the app. Since February 2026 it requires
an API key and bills each call against a daily budget — $0.10/day anonymous, $1/day on a free key —
so the browser can no longer hold the credential: an OpenAlex key accepts prepaid credit, which
makes a key in the bundle someone else's spending, not just someone else's quota. The route rebuilds
the upstream URL from an entity allowlist and a parameter allowlist, drops any `api_key` the caller
sends, and attaches the Worker's own. It deliberately does **not** require a Firebase identity —
the public entity pages read OpenAlex — so what protects the budget is a pair of global ceilings,
per-minute (`OPENALEX_GLOBAL_MINUTE_LIMIT`) and per-day (`OPENALEX_GLOBAL_DAILY_LIMIT`), reserved
only after an edge-cache miss and for as many calls as the route is about to spend. The origin gate
is not one of them and should not be counted as one: a request with no `Origin` header has nothing
to check, and one is trivially forged, so the ceiling is the frontier. The day matters because the
budget is daily and a per-minute ceiling does not bound it — 3000/min is 4.320.000/day. Every route
that spends the budget reserves against both, in list calls ($0.0001 each): `/openalex/*` for one call, or ten for a search (`search=` or a `.search` filter, billed $0.001, measured 2026-10-20), or nothing for one entity by id or DOI ("Free" on OpenAlex's price list, help.openalex.org/access/example-costs/, read 2026-10-21; the autocomplete endpoint is not on that list and stays one call),
and `/citation-graph` for up to six (its `works/doi:` lookup is one such entity), so a caller who cannot be identified still cannot outspend the
day. A
refusal is relayed with its own status and `retry-after` rather than flattened into a 502 (a stall past the deadline answers `504 UPSTREAM_TIMEOUT`, which the client does not retry, since OpenAlex received and billed the call), and the
rate-limit headers are named in `access-control-expose-headers` so the browser can actually read
them; otherwise the client's backoff falls back to guessing, and since the budget resets at midnight
UTC that guess can be hours wrong. A 404, a work OpenAlex has not indexed, is an answer rather than a refusal and is cached for an hour. `/health/openalex` reports the remaining daily budget in dollars. Its probe is a billed list call outside the day's ledger, limited by the live health probe ceiling described with `GET /health` below.
The edge cache is per data centre, so every location asks OpenAlex the same questions again. On launch day (2026-10-21) the day's ceiling ran out of units while two `/health/openalex` readings showed a quarter of the key's dollars left; that the ledger, not OpenAlex, was refusing is an inference from those readings, not a relay measurement (PAP-86). So an answer is also kept in KV, which every location reads: `NOTIFICATION_STORE` under the `openalex:v1:` prefix, keyed by a hash of the canonical upstream URL, until a namespace of its own exists. A 200 is kept a day, a 404 the same hour the edge keeps it, a refusal or an outage not at all. A 200 the nightly harvest fetched is kept two hours. Readers ask for other fields and page sizes, and its daily listings name the day, so the next night asks for other URLs. Two hours cover the retries of a harvest step (an author step's sixth attempt starts about 81 minutes after its first when each one times out). Kept a day, the night's answers held about 1.3 GB of the namespace (measured 2026-11-29 to 2026-12-05), and almost nothing read them. So a question the nightly harvest answered saves units for two hours, not the rest of the day. A run a new follow starts keeps its answers a day, because when the follow came before that night's run reaches its lane, the nightly run asks for the same first page later the same UTC day. A miss in one location reads the store before reserving anything, so a question answered anywhere costs no units anywhere else while its entry lasts. The relay writes KV before the edge cache, treats a failed edge read as a miss and tolerates a failed edge put: the edge cache is not guaranteed inside the harvest's Workflow, and the KV write is what the units paid for. The relay carries no identity, so nothing personal is shared. Identical misses in flight in one isolate share one reservation and one call. A request that arrives while one is in flight joins it at no unit, even when its own tier is closed, and gets what the miss came to, OpenAlex's own refusal included. It does not get the ledger's refusal of the first request's reservation: the harvest and a reader can ask for the same URL under different tiers, so each request that waited on a refused miss starts again under its own tier, one at a time, and the URL still has at most one reservation and one call in flight. The entry leaves when the miss settles, so a failure is not shared with anyone who asks after it.
Both ceilings are one call to the day's `RequestQuotaLedger` object, which checks the current minute as its subject in the same transaction (the harvest's share instead, and the part of it a lane spends, for the harvest's misses: the new follows' share for a run a new follow started, otherwise the nightly run's), so a reservation is one Durable Object request rather than two. Filing the answer's budget reading (**Observed ceiling**, below) is one more: a billed miss costs a reservation and a reading, and a free entity miss costs a reading and one reservation of its caller's lookup allowance, in a ledger object of its own (see **Caller allowances** below).

The global search palette asks the author index first (`/authors?search=` with 100 candidates; OpenAlex charged $0.001 for that search at 25 and at 100 per page, read 2026-10-25), because a page of work bylines sorted by citations keeps only the most cited namesakes of a common name. If none of the candidates matches the name, it tries one query over work bylines, which reads at most 25 works: the phrase, plus typo and prefix variants where the words allow them, and none for a script the operators cannot read. Both use the client's existing priority lane so background profile lookups cannot occupy every available slot. They share a five-second cancellation signal, started before the first request is queued, and neither retries. If other priority requests fill the queue too, a queued request is not released early when that signal fires, so the palette's nine-second section deadline bounds that wait and institution localization. A failed request stays an error and does not trigger the byline query. This costs ten units ($0.001) when the index answers on a cache miss, or up to twenty ($0.002) when both queries miss the caches. The standalone search page continues to use one direct `/authors` search of ten.

**Budget tiers (PAP-88).** On launch day every OpenAlex miss stopped at once when the day ran out, including the paper a reader had just opened. Each billed miss now reserves under a tier, and a tier may fill only its share of the day's ceiling (`OPENALEX_TIER_PERCENT` in `provider-runtime.ts`). The whole day's usage counts against each share, so lower tiers close first:

| Tier | Share | What spends it |
| --- | --- | --- |
| essential | 100% (see **The harvest's part of the day**) | One work by identifier with `per-page=1` (or `per_page=1`): a paper being opened, such as the public paper page's OpenAlex lookup of an arXiv paper, asked beside arXiv as both its fallback and its enrichment. |
| feed | 95% | The paper harvest, whatever it asks: the topic, venue, notable and area lanes and working-paper series, followed entities, searches and projects, enrichment and author h-index lookups. It goes through `handleHarvestOpenAlex`, and its misses also count against its own 4,000 units a day (`OPENALEX_HARVEST_DAILY_UNITS`) in place of the minute's ceiling, as two ledger subjects: 300 for the runs new follows start (`OPENALEX_NEW_FOLLOWS_DAILY_UNITS`) and 3,700 for the nightly run. Category lanes, nightly followed lanes and author h-index lookups also have caps within the nightly share. Author lookups can spend up to 2,500 units left after enrichment. |
| enrichment | 80% | `works` lists filtered only by `doi`, `openalex`, `ids.openalex` or `locations.landing_page_url` (cards already shown, followed DOIs, saved papers a list holds with no field), and the share pages' billed lookups. |
| exploration | 60% | Graph expansions (`select=id,ids`), every search, `/citation-graph`, autocomplete, profile pages and lookups, and any shape not listed above. Also every OpenAlex request for a scheduled or test email. |

`openAlexCostFor` in `openalex-api.ts` reads the tier from the rebuilt upstream URL, the same one the cache key and the bill come from. It reads no client header or parameter, so a cached bundle gets its tier from what it asks for and one URL always has one tier for a reader. The feed's topic lanes and series are exploration when a reader asks for them: the browser no longer does, and the harvest spends `feed` through `handleHarvestOpenAlex` whatever it asks. Entity lookups cost no unit and reserve none of the day; the day's ledger sees them only through the reading their answer files. Tiers rank organic demand. The shares are code, not variables, because changing a variable needs a Worker deploy all the same; retune them from `/health/openalex/budget`. Edge and KV are read before any reservation, so a closed tier still serves stored answers.

Every refusal of the budget, at the minute ceiling, a tier's share or the full ceiling, is the Worker's own `429 { code: 'PROVIDER_RATE_LIMITED' }` with `x-papertok-budget-tier: <tier>`, exposed beside `retry-after`. The browser's OpenAlex client (`src/services/open-alex-client.ts`) fails only that request when the header is there, and closes OpenAlex for the whole tab only on a 429 without it, which is OpenAlex refusing the key. Closing the tab on a tier refusal would stop the opened paper, card enrichment and the free lookups the tiers protect. A closed tier is asked again on the next user action, which costs one Worker request and one ledger transaction, not OpenAlex units. Searches are exploration, so they pause from 60% of the day's ceiling: the search page then says OpenAlex searches are paused and that PaperTok keeps the rest of the day's budget for opening papers and the feed, and the recent-impact score says its request is paused (`isOpenAlexBudgetRefusal`). An Explorer page's publications and authors lists are exploration too; when the Worker refuses one and neither the browser's saved copy nor another source (an institution's Crossref rows) fills it, the list says PaperTok has paused it (`explorerListErrorCode`) instead of asking the reader to check their connection. None of these blames OpenAlex or counts down the refusal's `retry-after`, because a new reading can reopen the tier sooner; all give 00:00 UTC as the latest it reopens, and the search page and the Explorer lists keep Retry. This contract change runs the other way from a new route: deploy the frontend to production before the Worker. A bundle without the header check closes OpenAlex for the whole tab on any tier refusal, so once the day passes 60% a refused search would stop the opened paper, card enrichment and the free lookups in that tab for five minutes. Vercel builds production from a push to `main`; a branch push builds only a Preview.

**Caller allowances (ENG-223, ENG-225).** The tiers do not stop one caller from spending a tier for everyone. A reader's or an agent's miss therefore also counts against the address Cloudflare reports, an IPv6 address as its /64 prefix (see [Public lookup caller limits](#public-lookup-caller-limits)), whatever its tier:

| What | Per address, per UTC minute | Per address, per UTC day | Where it is counted |
| --- | --- | --- | --- |
| Billed misses | 300 units | 1,000 units | Two parts of the reservation in the day's object, in the same transaction as the shared minute and day |
| Lookups by id (`/openalex/<entity>/<id>`) | 300 misses | 3,000 misses | One reservation, the day as its subject and the minute as its part, in one of 16 objects a day (`openalex-lookups:day:<date>:<hex digit>`) |

Until ENG-225 a caller had only the minute's 300 units, and a minute's allowance in every minute is the whole day: one address reserved everything outside the harvest's part in 19 minutes of one-unit lists, and search, enrichment, author pages and share pages had no OpenAlex until 00:00 UTC. Until ENG-223 a lookup by id had no allowance at all, because it costs no unit: each miss is still a call on the key, a KV write and a reading filed with the day's ledger, and a script asking for random ids made as many as it liked. The numbers come from what the web sends (read from `src/` on 2026-11-22, not from production traffic):

- Billed: a palette search is 22 to 32 units (papers 10, authors 10 or 20, institutions 1, topics 1; a search for a DOI bills papers 0 and spends 1 lookup, or 1 unit when the DOI has no path id), an Explorer page 2 to 5, a followed entity's refresh 1, a paper page opened by arXiv id 1, a feed page 0 (the store serves it). An active reader's day is about 180 units (five searches, five Explorer pages, ten follows refreshed), so the day's 1,000 is five such days, or about 45 palette searches. It is also a tenth of the day's cap, as the minute's 300 is a tenth of the minute's ceiling. It is below five times a heavy reader (about 700 units: 20 searches, 20 Explorer pages, 40 follows) and below what a campus behind one address can ask: everything that is not the harvest has 5,500 units a day in all (below), and an allowance large enough for a campus would let two or three addresses spend that for everyone. Six addresses at their share still spend it.
- Lookups: opening a paper by DOI, work id or PMID, or searching for a DOI, is 1, an author's Explorer page 1 or 2, an author card in the reader 1 per author, a citation opened in the reader 1; feed cards ask for none. A heavy session is 30 to 60 and the worst minute about 60 (a sweep over a long byline). 300 a minute is five times that minute, and 3,000 a day is 50 heavy sessions behind one address. One address can now cause at most 3,000 KV writes and readings a day.

The daily allowances need an identifier of the caller that lasts the UTC day: an HMAC of the namespace, the day and the address (its /64 for IPv6), hashed again by the ledger client, kept with a count until the object's cleanup at most three days after its first request. Pablo authorized it on 2026-11-23, and `privacy.html` describes it. The lookups' day has 16 objects, a caller's first hex digit naming its own, because a lookup stops without its ledger: a flood of refused lookups can slow or fail one object in sixteen, not every reader's lookups. Billed misses share the day's one object, as before.

Only a miss is counted: an answer at the edge or in the shared store is served first, to a caller past its allowance too, and a request that joins a miss in flight spends nothing. A refusal is the same `429 { code: 'PROVIDER_RATE_LIMITED' }` with `x-papertok-budget-tier` as a tier's (a lookup's names `essential`), with `retry-after: 60` for the minute and `300` for the day, so the browser fails that request only: cards keep the metadata the store gave them, a paper page opened by arXiv id shows the arXiv record, an Explorer page shows its saved copy or its load-failed state, and the feed is not affected. People behind one NAT share an allowance, and many addresses can still spend the shared ceilings. A missing caller address or `PDF_RATE_LIMIT_SECRET` refuses the miss with `503 PROVIDER_QUOTA_NOT_CONFIGURED`, a lookup's too, and so does a missing ledger; a lookup whose ledger answers with an error or cannot be reached gets the same 503. A lookup miss therefore now waits for the ledger before OpenAlex is asked, where it used to reach the ledger only for its reading. The harvest is not a caller and none of this applies to it. Routes that have verified an account ask for their lookups by id in-process through `handleAccountOpenAlex` (the paper store's lookups of liked papers, the author metrics' identifiers): those carry no address, are bounded by the route's own allowance for the account and are not counted here.

<a id="harvest-share"></a>

**The harvest's part of the day (ENG-225).** The harvest's 4,000 units were a ceiling on the harvest only: readers could take the day past the harvest's 95% before the 02:30 run, or while it ran, and the feed got no new papers. Everything that is not the harvest (readers, agents, `/citation-graph`, share pages, emails) now has a part of the day of its own, 55% of the ceiling (`OPENALEX_REST_PERCENT` in `provider-runtime.ts`): the harvest's 95% less its 4,000 units of the 10,000-unit day. Each of those reservations names the harvest's two ledger subjects, and the ledger counts the day's usage less theirs and refuses the reservation when that, with its own units, would pass 55% of the ceiling, in the same transaction as every other check. So whatever the others ask, at whatever hour and from however many addresses, the harvest finds 40% of the ceiling unspent, and what the harvest spends frees nothing for them. That is its whole 4,000 at a ceiling of 10,000, 3,920 once a reading has lowered the ceiling by its 200-unit margin, and less on a day spend outside the ledger lowers the ceiling further; with `OPENALEX_GLOBAL_DAILY_LIMIT` unset the cap is 8,000 and the harvest's part 3,200. Two costs, both meant. `essential` stops there too, not at 100%: the last 5% of the day is spent by nobody. It is not a reserve for the digest: scheduled and test emails reserve in `exploration` inside this ledger and stop with everything else that is not the harvest, at 5,500 at the latest. Only spend outside the ledger, such as the health probe, lands there. And on a night the harvest spends little, what it leaves is not given to readers. On a normal night the harvest spends about 3,500 units, so exploration (60% of the whole day) and enrichment (80%) still close first, at about 2,500 and 4,500 units of the others' spend, and one paper being opened at 5,500. While the harvest has spent nothing, as before 02:30, all three close together at 5,500. A ceiling lowered by a reading lowers both parts alike. Such a refusal is tallied as the tier's own and answers `retry-after: 300`. Within their part, one address stops at its own share of the day (above).

**Observed ceiling.** OpenAlex reports the key's day on every answer: `x-ratelimit-remaining-usd` and `x-ratelimit-reset`. The relay files each reading with the day's ledger, free lookups and OpenAlex's own refusals included (`observeOpenAlexBudget`). A reading is what is left, in list calls of $0.0001, less a margin of 200 units (`OPENALEX_OBSERVATION_MARGIN`) for misses already reserved but not yet billed, about twenty searches in flight; the margin is an estimate, not a measurement. The ledger stores the day's usage plus that reading as the observed ceiling, and the latest reading replaces the last. The effective ceiling is the lower of `OPENALEX_GLOBAL_DAILY_LIMIT` and the observed ceiling, so the variable is both a cap and the fallback before the day's first reading or whenever the headers are missing. Spend outside the ledger (such as the health probe) and units reserved but never billed stop distorting the ceiling at the next reading, a refusal reporting $0 closes billed misses at once, and credit added mid-day reopens them without a deploy. A reading is dropped when a header is missing or not a number, or when the reset does not end the UTC day the relay reserved under (120 s tolerance), so a reading from yesterday's counter just after midnight cannot close the new day. The relay waits at most 250 ms for the ledger to take a reading (`OPENALEX_OBSERVATION_WAIT_MS`), alongside the KV write, and then answers without it, so a slow or stuck ledger cannot hold a free lookup or the readers sharing its miss; the next answer brings another reading. The citation graph does not take readings, and `/health/openalex` does not file one. Whether OpenAlex still serves free lookups once the key reaches $0 is unverified; the margin keeps the Worker's own traffic from taking it there.

**`/health/openalex/budget`.** One read of today's ledger object through its `peek` action, without spending and without calling OpenAlex. Same Origin gate as `/health/openalex`; a request with no `Origin` passes. Cached at the edge for a minute (`max-age=30, s-maxage=60`). A missing ledger binding is `503 PROVIDER_QUOTA_NOT_CONFIGURED`, an unreachable ledger `503 QUOTA_LEDGER_UNAVAILABLE`, both kept at the edge for ten seconds (`max-age=0, s-maxage=10`), so polling a failing ledger reads it once per location every ten seconds. Its 503s log as `/health/openalex/budget`, apart from the probe's. The body:

```
{ provider: 'openalex', day, resetsAt, unitUsd: 0.0001,
  cap,                    // OPENALEX_GLOBAL_DAILY_LIMIT as parsed
  observedCeiling,        // null until a reading for the day arrives
  observedAt,             // ISO time of that reading, or null
  ceiling,                // min(cap, observedCeiling ?? cap)
  used, remaining,        // remaining = max(0, ceiling - used)
  rest: { percent, limit, used },  // everything but the harvest: its part of the ceiling and what it has spent
  tiers: { essential | feed | enrichment | exploration: { percent, limit, share, used, refused, open } },  // share: feed only
  kinds: { search | list | graph | share: { used, refused } } }
```

`tiers[tier].used` is that tier's own units; `open` says whether a one-unit miss of the tier would be accepted now (`used + 1 <= limit`, with the whole day's `used`; for `feed` also the nightly run's own units `+ 1 <= share`, its 3,700 of the harvest's 4,000; for every other tier also `rest.used + 1 <= rest.limit`). It does not know the caller: an address past its own allowance for the minute or the day is refused while the tier is open. `feed.used` counts the runs new follows start too, so it can pass `share` while `feed.open` is still true. It counts units, not calls. Entity lookups cost nothing and never appear, and neither do the callers' allowances. Scheduled and test emails count in `exploration`. `refused` adds up the units of each miss refused by a tier's share or by the full ceiling, so a closed tier asked again counts again; a refusal by the minute ceiling is a burst, not a closed tier, and is not counted. Nor is a refusal by one of the harvest's two shares, which the ledger checks as subjects like the minute; `feed.open` shows the nightly run's share closing, and the body does not report the new follows' 300. A refusal by a part of the nightly run's share (category lanes, nightly followed lanes or author lookups) is not counted either, and the body does not report the parts: `feed.open` is for a nightly miss that names no part, such as enrichment's. Units reserved by a Worker deployed before the tiers count in `used` but in no tier. The body carries aggregates only: no subject hashes, minute rows, URLs, ids, queries or users.

`/sources/scopus` does not call Elsevier. `api.elsevier.com` is served by Cloudflare and so is this
Worker, so a subrequest never leaves Cloudflare's network and Elsevier answers it with
`500 GENERAL_SYSTEM_ERROR` — reproduced with a valid key, an invented key, and no key at all, while
the same request from other networks answers normally. Scopus is therefore reached through the Deno
Deploy egress in `proxy/README.md`, which is the only place the Elsevier key lives.

`/health/scopus` measures that whole chain. It runs one minimal search and reports whether the
egress is configured, whether an institutional token is in play, the upstream status, Elsevier's
error code (or the egress's own code, such as `PROXY_AUTH_REQUIRED`, when the egress answered), the
view that answered, whether that view carried an abstract, and the remaining
provider quota — never a key or a token. It tries `COMPLETE`, then `STANDARD`, then the endpoint
default, and records what each one answered, so a failure names which view was refused and why.
`/sources/scopus` walks the same views. Any 400, 401, 403 or 406 moves on to the next view.
Elsevier refuses a view with these statuses, but the same statuses answer other refusals, which
also walk the ladder. Three answers end the walk because no other view can fix them: the egress
refusing this Worker's secret (`PROXY_AUTH_REQUIRED`) or a query longer than it accepts
(`INVALID_QUERY`), and Elsevier refusing the key (`AUTHENTICATION_ERROR`). Every other answer, a
5xx or a 429 included, ends the walk at the view that received it, so an outage costs one call
per request instead of three. A probe costs one upstream call per view it tries, up to three unless
`SCOPUS_VIEW` pins one. The answer is served from the edge cache for ten minutes, and a miss
probes only within the live health probe ceiling described with `GET /health` below: one probe per
10 minutes app-wide, at most 144 a day. One cached entry serves every allowed origin; the
CORS header is put back for whoever is asking, so a monitor without an `Origin` and a browser with
one no longer cost two provider calls for one answer. Only `COMPLETE` returns `dc:description`, so an
account limited to `STANDARD` produces papers without abstracts.

The AI routes require a valid PaperTok Firebase ID token and keep provider credentials exclusively in the Worker.

`POST /tts/paragraph` reads one paragraph of a paper's text aloud, for the paper viewer's podcast tab. It takes `{ "text": "…" }` (at most 3,000 characters after whitespace is collapsed) with a Firebase ID token and answers `audio/mpeg`. Cartesia reads first, with `POST /tts/bytes` (`sonic-3.6-2026-08-27`, one fixed English voice, MP3 at 64 kbps). When Cartesia cannot (no `CARTESIA_API_KEY`, its day of characters spent, out of credits, busy, down or a refused key), ElevenLabs reads the paragraph with `POST /v1/text-to-speech/{voice_id}/with-timestamps` (`eleven_flash_v2_5`, one fixed English voice, `mp3_44100_64`), so one paper can mix the two voices. The audio is stored in the `TTS_AUDIO` R2 bucket as `tts/<hash>.mp3`, where the hash is a SHA-256 of the provider's model, voice, output format and the text, so a paragraph is synthesized once for every reader; a stored paragraph from either provider is served before anything is synthesized, Cartesia's when both exist. Before taking anything, a request for new audio reads, without reserving, whether the account could be charged for it: its paper is counted today or a paper is left, and the first configured provider's allowance for the reader has the paragraph's characters. A reader past either is refused with `AI_QUOTA_EXHAUSTED` (`quota.scope` `user`) before any R2 write. A day that looks spent while the paper is not counted may be a moment in another request for the same paper, which has taken the day's last slot and not yet marked the paper counted, or is giving the paper back and has not yet returned its slot. Both act under the paper's claim (below), so while the claim is held the request waits for their answer, a quarter of a second at a time within its deadline (then `AI_BUSY`), and once the claim is free it looks once more before refusing: two paragraphs of an account's last paper asked at once are both read. One request at a time makes a paragraph: it holds the paragraph's lease, a small R2 object `making/<hash>` (the Cartesia key's hash) carrying its owner's random token and an expiry 60 seconds after that request took it. The lease is taken with a create-only write, or, when it has expired or was given back, with a write conditional on the etag just read, so two requests never hold it at once; it is given back with a write conditional on the etag its holder wrote, so a request whose lease was taken over never clears the new holder's. A request that finds the lease held, or whose write of it R2 throttles (error 10058: R2 takes about one write a second to a key), looks for the stored audio every second instead of calling a provider; any other R2 error answers `AI_UNAVAILABLE` (503). It takes the lease itself if the first request failed or never gave it back, and answers `AI_BUSY` once it has less than a provider's 20 seconds left, so the viewer asks again. The request holding the lease is handed to `waitUntil`, so it stores its audio and gives the lease back even when its reader has left. The lease is given back after the reader has its answer, and a give-back R2 refuses with an error is retried after 1, 2 and 4 seconds, so a throttled write does not keep the paragraph from other requests for the lease's minute. A given-back lease holds `<token> released`. Each lease runs from its own start and outlasts a request's 34-second deadline, so it is never taken from a request still making the paragraph. Lease objects stay in the bucket, a few dozen bytes per paragraph ever made; an R2 lifecycle rule deleting `making/` objects a day old may clear them, since a lease is never live for more than a minute. The previous Worker version took the turn in the request ledger (`tts:making:<hash>`) instead, so while both versions serve, during a deploy or a rollback, a paragraph may be synthesized by one of each. Every write of a new MP3 is create-only, up to three attempts a second apart: the first MP3 written to each key is the only one, so every edge serves the same bytes, and only its writer saves the corresponding timings. Each MP3 carries a SHA-256 of its bytes in its custom metadata (`sha256`), and an ElevenLabs MP3 whose timings its writer saves next also carries `timings: 1`: a request that finds such a clip before its timings are stored waits up to three seconds for them before answering, since the viewer asks for them next. It waits whether it found the clip at its first look, while waiting for the paragraph, or after its own clip was beaten. A write that is refused, or that fails after R2 may have committed it, is settled by heading the stored MP3: when its `sha256` is this request's, the clip is this request's own (an earlier attempt committed with its answer lost) and its timings are saved; otherwise the request serves the stored clip. One whose writes all fail, with nothing stored, serves the clip it paid for without storing it, and the paragraph is made again on the next listen. ElevenLabs' character timings for the same text are stored beside its audio as `tts/<hash>.json` (`characters`, `character_start_times_seconds`, `character_end_times_seconds`); Cartesia's audio has none, and an ElevenLabs paragraph whose timings were not sent, or whose JSON failed to store in three attempts a second apart, keeps its audio without them. `{ "text": "…", "timings": true }` returns the stored timings as JSON, or `404 AI_TIMINGS_NOT_STORED` when the audio the paragraph is served with is not ElevenLabs' audio with timings. It never calls a provider or spends characters. For both audio and timings, the Worker checks the Cartesia key in the edge cache and then in R2 before checking the ElevenLabs key. A cached ElevenLabs clip therefore cannot hide a Cartesia clip in R2. The Worker streams stored MP3s with their byte length and caches them by audio key for an hour in the serving data center (`Cache-Control: public, max-age=3600` on the internal entry, tagged `tts-audio` and `tts-audio-<hash>`), including newly synthesized clips after the MP3 is stored in R2. Client responses still use `Cache-Control: private, no-store`. The viewer asks for them once per paragraph, as that paragraph starts playing, and marks the word being spoken from them. For Cartesia's audio it estimates the word from how far the clip has played, and for the browser's voice it uses the voice's own word events. Deploy the Worker before a frontend that asks for timings: an older Worker treats the request as a request for audio. A new paragraph reserves its length in characters in the request ledger before each provider is called, from that provider's day (`TTS_DAILY_ELEVENLABS_CHARS`, `TTS_DAILY_CARTESIA_CHARS`) and the reader's allowance at that provider (`TTS_DAILY_USER_CHARS`), and a failed call gives them back. A reader past their Cartesia allowance is refused without trying ElevenLabs. New audio needs `paperId` (400 `AI_INVALID_REQUEST` without it; stored audio does not). Before a provider is called, the first new paragraph of a paper in a UTC day takes one of the account's `TTS_DAILY_USER_PAPERS` in the request ledger: an object per account, paper and day (`tts:paper:<hash>`) holds a single use, taken only after the account's count accepted the paper, so the paper's later paragraphs that day pass, and a paper past the day's is refused with `AI_QUOTA_EXHAUSTED` (`quota.scope` `user`). While one request counts a paper, it holds the paper's claim (`tts:paper-claim:<hash>`), and a concurrent request for another of its paragraphs waits for the count's answer instead of counting the paper a second time. The claim is given back as soon as the paper is counted or refused, and is never held across a provider's call. It is a lease in the request ledger, apart from the object's counters (`claim` and `unclaim`): one request's random token holds it until that request gives it back or 60 seconds after it was taken, only its holder can give it back, and the ledger object's retention sweep keeps a claim still held and runs again when it ends. Without that, the object's alarm, which is the earliest any call set, could end a later claim early. The `tts:paper` mark, reserved only once the account's slot is, keeps a paper from being read uncounted; the claim keeps a paper from being counted twice, and keeps a give-back's slot its own: between releasing the mark and returning the slot, no other request may count the paper. A second object (`tts:paper-made:<hash>`) records that some of the paper's audio was made, or that a request which found the paper counted is making it: such a request marks it before paying a provider and then checks the paper is still counted. A paragraph that fails at both providers gives the paper back unless that object is taken, so a failure costs no paper. The give-back holds the paper's claim, releases the `tts:paper` mark, looks at the made object again and counts the paper again when a request marked it meanwhile, and only then returns the account's slot. It releases the mark, and returns the slot, only with at least 10 seconds left on its claim. With less, it stops, keeps the slot and counts the paper again, because the claim may end before that step lands, another request may count the paper meanwhile, and the slot returned would be that request's. A slow ledger then costs the reader a paper for the day, and never gives one away; a mark the ledger fails to release, or whose release answer is lost (the mark is then reserved again), keeps the paper counted with its slot, so the paper is never left open with its slot returned. The give-back gives its claim back in every case. An account in `AI_UNLIMITED_EMAILS` is not counted. A ledger that fails or cannot be reached refuses the paragraph with `AI_UNAVAILABLE` (503) before any provider is paid; a slot or characters whose reservation got no answer are not given back, since a release could return another paper's, and a counted mark whose reservation got no answer is released, and the slot returned only once that release is confirmed. Audio served comes with its stored name in the `x-tts-audio` header (`tts/<hash>`). Stored audio is served first, so it never counts. `POST /tts/papers` (Firebase ID token, at most 48 KB) holds the rest. `{ "usage": true }` answers `{ papersLeft, dailyPapers }` from a peek at that count, or `{ unlimited: true }`, and the podcast tab shows it under the paper's title as a "2/2" tag. With `"paperId"` it also answers `paperOpen`: whether that paper can be heard in PaperTok's voice without a new paper, because it was counted today or carries the voiced mark below. The podcast tab asks before preparing anything; with no papers left and `paperOpen` false it prepares nothing and offers the browser's voice, which then asks with `storedOnly`. When every paragraph the viewer prepared came with stored audio, it sends `{ "paperId": "…", "voiced": true, "audio": ["tts/<hash>", …] }` (at most 600 names); the Worker heads each `<name>.mp3` and, only when all are in the bucket, writes an empty `papers/<sha256 of the voices>/<sha256 of the id>` object, so the mark stands for audio Cartesia or ElevenLabs made and a change of voice clears it. `{ "papers": ["…"] }` (up to 60 ids) answers `{ voiced: [...] }`, the ids with that mark, and the feed's cards show "Audio ready" for them. The feed and usage lookup share an edge cache for marks. No Worker code deletes or replaces stored audio. A clip is deleted in R2 itself (the dashboard, `wrangler r2 object delete`, or a lifecycle rule), where no Worker runs, so there is no deletion path in which the Worker could clear the edge; and `caches.default.delete` from a Worker clears only the data center it runs in, never every one. Edge copies are therefore kept for an hour, not a year: a deleted clip stops being served everywhere within the hour. To remove one sooner, purge the zone by the cache tag `tts-audio-<hash>` (or `tts-audio` for every clip) or with Purge Everything; the entries live under internal `papertok.internal` keys, which purge by URL cannot reach. Cloudflare documents that `Cache-Tag` is kept on Cache API entries, but check a tag purge against a test clip before relying on it for a takedown. Clips an earlier version cached for a year under `read-aloud/<key>` are never read: clips are cached under `read-aloud-clip/<key>`. A mark is named by the paper id rather than its content, so a present mark is cached for a day and a missing one for five minutes. Writing a mark updates the positive cache entry immediately there. A mark is a hint for the feed and the podcast tab, not an allowance: new audio for a marked paper still takes one of the account's papers. The Worker checks only that every name it is given is stored, not that the names cover the paper: the paragraphs are cut from the paper's text in the browser and each arrives alone, so the Worker never knows a paper's full list of paragraphs, and a signed-in account can mark a paper with any stored audio. Binding names to a paper would need the Worker to sign each `x-tts-audio` for the paper it was served under, and the viewer to send those receipts back. When Cartesia failed for now (busy, down, slow) and ElevenLabs' day or the reader's ElevenLabs allowance is spent, the Cartesia error is reported, so the viewer retries or stops rather than switching to stored audio only. Each call has at most 20 seconds and both together 34, inside the viewer's 40-second wait. Errors use the AI routes' codes, from the last provider that failed, except as above: `AI_QUOTA_EXHAUSTED` (429, `quota.scope` is `user`, `global` or `provider` when the provider's characters are spent), `AI_BUSY` (a provider's concurrency limit or a busy service), `AI_NOT_CONFIGURED` (neither key, no bucket, or a key the provider refuses), `AI_TIMEOUT`, `AI_UNAVAILABLE`. When a reader opens the podcast tab, the viewer prepares three passages from the starting position (or those remaining at the end). The progress shows only that initial buffer. Play becomes available when it is ready; opening the tab does not start playback. Two background requests continue preparing the rest of the paper, leaving a third slot for a jump to uncached audio. Such a jump shows “Loading this passage…” and keeps Pause and seeking available. An `AI_BUSY` is retried up to three times. Once a paragraph is refused with `AI_QUOTA_EXHAUSTED`, the viewer sends `{ "text": "…", "storedOnly": true }`, which serves stored audio or answers with `404 AI_AUDIO_NOT_STORED` and never calls a provider, so stored paragraphs keep PaperTok's voice and only missing ones are read by the browser's speech synthesis. Any other failure stops the preparation and falls back the same way; the next press of play asks again for the paragraphs still missing. For `wrangler dev`, put `ELEVENLABS_API_KEY=…` and `CARTESIA_API_KEY=…` in the ignored `.dev.vars`, and pass a `PDF_RATE_LIMIT_SECRET` with `--var` for `/resources/full-text`; Wrangler simulates the bucket and the ledger locally.

The daily caps: `TTS_DAILY_ELEVENLABS_CHARS = "88000"` is a 31st of a month of ElevenLabs' Startup Grant (33,000,000 characters over 12 months, 2,750,000 a month), `TTS_DAILY_CARTESIA_CHARS = "258000"` is a 31st of a Cartesia plan of 8,000,000 credits a month, `TTS_DAILY_USER_PAPERS = "2"` is the account's new papers a day, and `TTS_DAILY_USER_CHARS = "200000"` bounds the characters behind them at each provider, a long paper or text sent under a paper's id (a paper's text is about 35,000 characters). The month itself is not a ledger period, so a month of full days stays inside each plan without counting it. To switch it on in production: `npx wrangler r2 bucket create papertok-tts-audio`, then `npx wrangler secret put ELEVENLABS_API_KEY` and `npx wrangler secret put CARTESIA_API_KEY`, then deploy the Worker before the frontend.

In production, `/ai/rewrite` and `/ai/annotate` use Anthropic's Claude (`AI_PROVIDER = "anthropic"`, the `ANTHROPIC_API_KEY` secret, `ANTHROPIC_MODEL = "claude-opus-5-5"`) via the official `@anthropic-ai/sdk`. Their quotas, prompts, caches and response shapes also support the other providers.

- **Effort, not temperature.** Every call sets `output_config.effort`: `low` for `/ai/annotate`, and the level's own depth for `/ai/rewrite` (`low` for beginner and university, `medium` for researcher). Opus 5.5 always thinks, and it rejects `temperature` and `top_p`, so neither is sent. Thinking tokens count against `max_tokens`, so an annotation allows 2,000 where the other providers allow 600; the answer is still cut to 700 characters.
- **Refusals.** Anthropic's safety classifier can decline a request with `stop_reason: "refusal"`. Every call sends the `server-side-fallback-2026-07-01` beta with `fallbacks: "default"`, so Anthropic re-runs a declined request on a substitute model inside the same call. A fallback in a streamed answer is a continuation: Anthropic marks the switch with a `fallback` content block and the fallback model carries on from the text the declining model had written ([Refusals and fallback, Streaming](https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback#streaming)). A rewrite therefore keeps its text and its line assembler across the switch, so a JSON line the declining model left half written is finished by the fallback model and sections already shown are followed by the fallback model's. A non-streamed answer (an annotation) omits the declining model's partial text, so it keeps the text after the last `fallback` block. The model that served the answer comes from the stream: the `fallback` block's `to.model`, or, when sticky routing sent the turn straight to the fallback model, the model named by `message_start` together with the `fallback_message` entry in `usage.iterations`. The rewrite then follows the same rule as a Gemini fallback: `done.model` and the stored `meta.model` name the fallback model, the entry is kept for `DEGRADED_CACHE_SECONDS` instead of 30 days, and a regenerate it answers does not replace a complete entry. When the whole chain declines, an annotation answers `AI_EMPTY_RESPONSE` and a rewrite ends with the sections already shown (or `AI_EMPTY_RESPONSE` with `finishReason: "SAFETY"` when there are none). Neither is cached, and the day's use is not given back: Anthropic read the request. The refusal category is logged as `detail` on the annotation line.
- **Errors and deadlines.** The SDK's typed errors map to the existing codes: 401, 403 and 404, and a 400 about the credit balance, to `AI_NOT_CONFIGURED`; 429, 503 and 529 to `AI_BUSY` (with `Retry-After` when Anthropic sends it); a timeout or abort to `AI_TIMEOUT` (an annotation whose budget ends the read of the response body is a timeout too, and keeps its use, since Anthropic may have billed the work); 400, 413 and 422 rejections to `AI_INVALID_REQUEST_UPSTREAM`; anything else to `AI_UNAVAILABLE`. An `error` event inside a stream that has produced no text is `AI_UNAVAILABLE` as well, and gives the use back. The SDK's own retries are off (`maxRetries: 0`), so one overload is one billed request. The annotation budget (14 s) and the rewrite's 150 s stream budget are the only deadlines. A rewrite is not retried on `AI_FALLBACK_MODEL`, which names a Gemini model.
- **What Claude reads.** A rewrite hands Claude the paper as the text Workers AI extracted, and as a `document` block with the PDF only when that fails, like NaN. A PDF page is billed as its text plus an image, so the text is the cheaper input.
- **Model and cost.** `ANTHROPIC_MODEL` in `wrangler.toml` chooses the rewrite and annotation model; the cache keys include it. List prices per million tokens (the claude-api reference of 2026-11-03; check Anthropic's pricing page before budgeting):

  | Model | Input | Output |
  | --- | --- | --- |
  | `claude-opus-5-5` (default) | $4 | $20 |
  | `claude-sonnet-5-5` | $2 | $10 |
  | `claude-haiku-5-5` | $0.10 | $0.50 (above 100,000 prompt tokens: $0.50 and $2.50) |

  Anthropic routes inference to any region it serves unless a request sets `inference_geo`; `"us"` keeps it in the United States at 1.1 times these prices. The Worker does not set it. The daily limits (`AI_DAILY_USER_LIMIT`, `AI_DAILY_GLOBAL_LIMIT`) count uses, not tokens, so they bound spend only through the per-use cost. One rewrite may write up to 24,000 tokens (university and researcher levels): $0.48 of output at Opus 5.5's price, before the paper as input. At `AI_DAILY_GLOBAL_LIMIT = "1000"` that is up to about $480 a day in output alone if every use ran to the ceiling; typical rewrites stop well short of it, but nothing measured here says how far. `claude-sonnet-5-5` halves that ceiling and `claude-haiku-5-5` cuts it forty-fold. Lower `AI_DAILY_GLOBAL_LIMIT` or switch model to change it.
- **Activation.** Run `npx wrangler secret put ANTHROPIC_API_KEY` and paste the key, then deploy the Worker (`npm run worker:deploy`): `AI_PROVIDER` and `ANTHROPIC_MODEL` are `wrangler.toml` variables and take effect only with a deploy. Then check `GET /health/ai`: it asks Anthropic for the configured model, so `available: true` means the model exists for this key; an 8-second deadline covers the whole response, and a response that stalls reports `AI_TIMEOUT`. It does not check the credit balance: an account with no credit still reports healthy while rewrite and annotation answer `AI_NOT_CONFIGURED`. To switch model, change `ANTHROPIC_MODEL` and deploy again.

### Full-paper translation pilot

`POST /ai/translate-paper` accepts `{ query, language, fingerprint }` from the reader. The browser builds the ordered chunks from the parsed LaTeXML document it already reads through `/resources/full-text`. It sends the reader’s full-text query and a SHA-256 fingerprint of the ordered chunks. The browser sends no article text with this request. A chunk is an array of prose strings. The browser leaves equations, inline code, links, citations, figures, tables, notes and references in the original article. Structured HTML from either arXiv renderer is eligible regardless of license. JATS, PDF-only papers, failed conversions and documents outside the size limits are ineligible. The title is translated when present in the structured text. The byline stays in the original.

The reader checks `GET /health/ai?capabilities=1` for `capabilities.fullPaperTranslation`. That request checks configuration without contacting a provider. When disabled, the POST returns 404 before authentication, quota accounting or exception reporting. A client should hide its translation control unless capabilities report it enabled. When enabled, the POST requires an allowed Origin and verified Firebase identity. It accepts up to 16 chunks, each up to 6,000 serialized UTF-8 bytes, and a request up to 1 KiB. Before fetching or parsing, the Worker reserves one of two verification attempts per account per UTC minute and reads the daily account and global job counters without charging them. The verification counter uses a hashed account key and is scheduled for deletion one minute after its window ends. The relay uses only the arXiv ID and validates each arXiv HTML redirect. If the reader loaded the article under a key that also included a DOI or Europe PMC ID, the arXiv-only lookup may miss that cache entry and contact arXiv or ar5iv again. The atomic job reservation still happens after source verification. It accepts HTML only at the arXiv or ar5iv repository origins for the same ID, parses it with the reader’s text pipeline and compares SHA-256 fingerprints of the ordered chunks. It rejects a missing article or fingerprint mismatch as `AI_INVALID_PAPER` and sends only the Worker-verified chunks. This check uses a 12-second budget and only translates articles whose HTML is at most 2 MiB. The route uses Claude Haiku 5.5 and requires `AI_PROVIDER = "anthropic"` and the existing `ANTHROPIC_API_KEY` secret.

The existing `REQUEST_QUOTA_LEDGER` atomically reserves one unit in a separate UTC-day bucket, with five per account and 25 across all accounts. Chunks share one reservation. A reserved request counts if it fails or is cancelled, and a new submission counts separately. The ledger retains its hashed account key and count under its existing cleanup scheduled within three days. Anthropic receives only the approved prose and a translation instruction with the target language. The Worker packs consecutive prose blocks up to the byte limit rather than starting a new chunk at each heading. Segments with no letters remain as published and never go to Anthropic. The request has a 430-second total deadline and allows up to 16 serial calls of up to 25 seconds each, with no SDK retries, provider fallbacks or thinking. The output limit is 14,000 tokens for Arabic, Bengali, Chinese (both scripts), Hebrew, Hindi, Japanese, Korean, Persian, Russian, Ukrainian and Urdu, and 6,000 for other targets. At [Haiku 5.5 list prices](https://platform.claude.com/docs/en/models/haiku-5-5/overview), the output ceiling for the 25 jobs reserved in one UTC day is $2.80 (`25 * 16 * 14,000 * $0.50 / 1,000,000`). Allowing an estimated 8,000 input tokens per call adds $0.32, for an estimated maximum of $3.12 for one daily allocation.

Success returns a private, no-store NDJSON stream. Each `{ type: "chunk", index, segments }` has the expected count of nonempty strings and zero-based index. The Worker retains the source?s leading and trailing punctuation and whitespace in each segment. After all chunks, `{ type: "done", count }` confirms completion. A failure after headers sends `{ type: "error", code }` and ends the stream. Preflight uses the existing AI error response. The app keeps validated results in reader memory across text and PDF views until cancelled, closed or the account changes. Disconnection stops further work once the Worker observes it. Neither source chunks sent for translation nor translations are persisted by this route. SDK request logging and OpenTelemetry tracing are disabled for this route. Error reports carry a fixed code.

Deploy this Worker with `FULL_PAPER_TRANSLATION_ENABLED` unset or `false`. No new credential, binding or migration is needed. Publish the reader UI and privacy text before activating. At activation, run `npx wrangler secret put FULL_PAPER_TRANSLATION_ENABLED` and enter `true` to deploy the flag. Set it to `false` to turn the route off.

After activation, check that `/health/ai?capabilities=1` reports `fullPaperTranslation: true`. In the signed-in production reader, open a short arXiv paper with structured LaTeXML, such as `2402.00070`, select Spanish and submit one translation job. Wait for “Showing the AI translation in Spanish.” Confirm that a body section is translated, the original remains available and the separate abstract action is gone. If the smoke test fails, set the flag to `false` and record the failure code before trying again.

### Other rewrite and annotation providers

From 2026-10-06 to 2026-11-19 rewrite and annotation answered through NaN Builders, an OpenAI-compatible EU cluster (`AI_PROVIDER = "nan"`, `NAN_API_KEY`, `NAN_MODEL = "deepseek-v4-flash"`); `AI_PROVIDER = "gemini"` switches rewrite and annotation to the Gemini models below. Every NaN call turns reasoning off through `chat_template_kwargs`: with it on, a rewrite spent its whole 16,384-token budget thinking and wrote nothing, and `reasoning_effort` is ignored on this model. `deepseek-v4-flash` takes `json_object` but not `json_schema`, so field contracts travel in the prompt. A rewrite hands NaN the paper as text: the Workers AI binding (`[ai] binding = "AI"`, used only for `toMarkdown`) converts the PDF in 1.5–3 s, and the first section arrives a few seconds later (a 15-page paper: first section at about 6 s, complete in about 33 s, measured 2026-10-06). When the conversion fails, NaN is handed the PDF itself, which works but costs about 45 s before the first token. NaN refuses with 402 when the model's monthly token allowance is spent (reported as `AI_QUOTA_EXHAUSTED`, resetting on the first of the month) and 429 at its 60 requests per minute or 7 concurrent requests per model (`AI_BUSY`). `/health/ai` probes only the provider `AI_PROVIDER` names; for NaN it checks that the configured `NAN_MODEL` is served and reports `paperText` for the binding.

With `AI_PROVIDER = "gemini"`, `/ai/rewrite` streams from `AI_REWRITE_MODEL` (or `AI_MODEL` when that is unset) and retries the call that opens the stream once on `AI_FALLBACK_MODEL` when Gemini answers `AI_BUSY`, `AI_UNAVAILABLE` or `AI_QUOTA_EXHAUSTED`. A rewrite the fallback model wrote is stored in the shared cache under the primary model's key for two minutes (`DEGRADED_CACHE_SECONDS`) instead of 30 days, and its `meta.model` names the fallback model, so readers in the next two minutes share it, and after that the primary model is asked again. A regenerate the fallback answers is not stored, so it does not replace the entry already there. The response parser preserves LaTeX commands even when a provider returns raw JSON backslashes.

Since prompt v3 the rewrite allocates the word budget across the whole document, including
discussion and conclusion. University requests up to 24,000 output tokens; its
previous 16,000-token ceiling cut JWST off before those final sections. Each level has
its own prompt version (`rewritePromptVersion` in `ai-rewrite.ts`), and that version is
the first part of the level's shared cache key. When a level's version moves, that
level's older shared rewrites are regenerated on the next open; the other levels keep
theirs. A summary saved in a reader's account is reopened whatever the prompt
version, until that reader chooses Write it again; it records the version that wrote it.

Prompt v4 keeps Beginner rewrites to the document: terms and units are explained only
with what the paper says, with no added conversions, dates, names or background facts.
When the paper leaves a general term of the field unexplained, the rewrite may add one
short gloss in words, written inside the paragraph as `(General term, not from the paper: …)`.
The prompt asks the model never to highlight it; no code enforces that. Only Beginner
moved to v4: its cache keys start with `paper-rewrite-v4`. University and Researcher
prompts did not change, so they stay at v3 and keep their `paper-rewrite-v3` keys and
cached rewrites.

The reader considers a rewrite complete only after a `done` event whose `sectionCount`
matches the received sections, with no error and no `truncated` flag. EOF alone is not
completion. Interrupted or truncated text remains readable with an incomplete notice
and a retry action, and is not stored in the browser's completed-rewrite cache.
The retry sends `retryIncomplete: true` in the POST body. This bypasses a shared
cache entry only when that entry is marked `truncated`; complete entries remain
reusable. A retry reserves a new quota use and replaces the entry when it produces
a cacheable result. A failed retry leaves the previous partial copy available to
normal opens. Missing, false or non-boolean retry values use the ordinary cache path.

A signed-in reader's complete rewrites are also kept in their own Firestore tree,
written by the browser under owner-only rules: `users/{uid}/summaries/{paperKey}.{level}`
holds the sections, model, source basis and prompt version, and
`users/{uid}/summaryHistory` holds the row the Settings history pages through (paper
key and id, level, title, PDF URL and the server time of the write). Reopening a paper
reads that copy before calling `/ai/rewrite`, so it reserves no use. A read that times
out is not taken as a missing copy: the reader does not call `/ai/rewrite`, and its Try
again reads the copy again. A read the rules refuse goes to `/ai/rewrite` as before copies
were kept, and the result is not saved over the copy that was not read. Writing it again
sends `regenerate: true`, which skips the shared cache read and reserves a use like any
generation. Only a complete result replaces the cache entry and the browser's own copy;
a regenerate cut short leaves both as they were. Missing, false or non-boolean
regenerate values use the ordinary cache path.

`/ai/rewrite` forwards each POST to a new `PaperRewriteSession` Durable Object through
the `PAPER_REWRITE_SESSION` binding. The existing handler verifies identity, validates
input, checks the shared cache and reserves quota inside that object. PDF conversion
and provider stream parsing run there too; the edge Worker only checks method/origin,
reads the request body (refusing one over 100,000 bytes with `413 AI_REQUEST_TOO_LARGE`)
and relays the response stream. It reads the body before forwarding because the object
can refuse before reading it, and a body still streaming into an object that has
answered throws in the runtime (locally, it stops `wrangler dev`). This uses the Durable Object CPU allowance instead
of the Workers Free 10 ms allowance. The object persists no state; the SQLite class
registration keeps it available on the Free plan. Generation still consumes the
account's daily Durable Object request and duration allowances.

Deploy the `v4` migration in `wrangler.toml` before serving this route. A missing
binding returns `AI_NOT_CONFIGURED`; an unavailable session returns `AI_UNAVAILABLE`.
There is no edge-execution fallback. Existing cache, quota, refund, heartbeat and
client-disconnect behavior remains owned by `handlePaperRewrite`.

The `AI rewrite` log line of a generated rewrite holds `grounding`. It is `passed` when
the text the model was given (the paper's metadata and extracted text) supports every
number in the rewritten headings and paragraphs, and `flagged` when it does not; both add
the count of unsupported numbers as `ungroundedNumbers`. The search for numbers computed
from source numbers runs at most 64 times per rewrite; numbers left after that count as
unsupported. It is `unchecked` when the model
read the PDF itself (Gemini, or a failed conversion) or wrote no section.
`worker/rewrite-grounding.ts` states what supports a number and which invented numbers it
lets through. The check runs after the `done` event and changes neither the cache nor the
stream, and the line holds no number or text from the rewrite. A rewrite served from the
cache logs no `grounding`.

The same line says what the model was handed once the PDF has been read. `source` is
`text` when the model got the extracted text and `pdf` when it got the PDF: Gemini always
gets the PDF, and Claude and NaN get it when the conversion failed. With `text`,
`textTruncated` is `true` when the text stopped at the 300,000-character extraction cap,
so the rewrite covers only the paper before the cut. `textChars` and `textReason` keep
their meaning and stay absent for Gemini. A line for a failure before the PDF was read
has no `source`.

The line also copies the provider's token counts from the stream, on success and on
failure: `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`. A count
the provider did not report is absent; the Worker never estimates one and logs no prices.
Claude reports its output count at the end of the stream, so a Claude stream that failed
before the end logs `inputTokens` but no `outputTokens`. The counts keep each provider's
meaning. Claude's `inputTokens` excludes the cache reads and writes, while Gemini's and
NaN's include the cache reads. Gemini reports its thinking apart, as `thoughtTokens`.
When Claude's server-side fallback made more than one attempt, `tokenAttempts` lists each
attempt's type, model and counts; the top-level counts are kept as Claude sent them. NaN reports counts only when its stream ends
with a `usage` chunk; the Worker does not ask it for one, so a NaN line usually has none.

The Worker limits AI usage per user and globally per UTC day with atomic reservations in the
`RequestQuotaLedger` Durable Object. A reservation is consumed before contacting the provider,
so concurrent tabs cannot exceed the configured limit and failed provider calls fail safely.
Migration `v5` deletes the retired `KimiBudgetLedger` class. The current
`RequestQuotaLedger` remains bound and unchanged.

Routes backed by PaperTok provider credentials (`/related`,
`/citation-graph`, `/sources/core`, `/sources/physics`, and `/sources/scopus`) require a valid
Firebase ID token. They also reserve an atomic per-user and global request allowance per UTC
minute through `RequestQuotaLedger`. Cache keys are built only from validated, output-affecting
parameters, so arbitrary query parameters cannot bypass provider caches.
Authentication is checked before route handling, while quota is reserved only after parameter
validation and a cache miss. Invalid queries and cached responses therefore cannot consume the
provider allowance.

Every route that requires a token also screens it locally before asking Identity Toolkit: three
base64url segments, an unexpired `exp`, and an `aud` matching `FIREBASE_PROJECT_ID` when that
variable is set. Nothing is verified here — the signature check stays with `accounts:lookup` — but
a string that could not have been issued by Firebase no longer costs an upstream call. The screen
runs after the identity cache, which only ever holds verified identities. The cache keeps one at the
edge for 60 s under the SHA-256 of its token: the uid, the lowercased email, whether Firebase marks
that address verified, whether the account owns it, the sign-in time and the display name (spaces
collapsed, at most 160 characters). Routes documented as having no identity cache ask Identity
Toolkit on every request.

A token Identity Toolkit refuses (a 400 such as `INVALID_ID_TOKEN` or `USER_NOT_FOUND`), or an
answer without a user, is `401 AUTH_REQUIRED`. When Identity Toolkit cannot be reached, stalls past
4 s, or answers 5xx or 429, the verifier answers `503 AUTH_UNAVAILABLE` and caches nothing, so the
next request asks again: an outage says nothing about the session, and a 401 would read as a
sign-out. The AI routes answer it as `503 AI_UNAVAILABLE`, the notification routes as
`503 EMAIL_UNAVAILABLE`, and the other protected routes pass `503 AUTH_UNAVAILABLE` through.

Notification routes use this same verifier, and digests greet the reader with
its verified display name. Only the settings read (`GET /notifications/preferences`)
uses the 60-second identity cache. `PUT /notifications/preferences`,
`POST /notifications/opt-in` and `POST /notifications/test` store the reader's
address and name or send mail, so
they ask Identity Toolkit on every request: account deletion purges the
subscription before it deletes Auth and once more after, and a cached identity
would let the deleted account's token create the subscription again. The method
decides, because telling a background sync from a save would mean reading the
body before authenticating, so the background sync the app sends 1.8 s after a
digest subscriber's follows, previews or settings change (including each load)
costs one more lookup than the cache would.
They still require
an email address whose ownership Firebase proves. Invalid credentials remain
`401 EMAIL_AUTH_REQUIRED`, missing configuration is `503 EMAIL_NOT_CONFIGURED`,
and a verifier that is unreachable or answers 5xx or 429 is `503 EMAIL_UNAVAILABLE`.
Recipient addresses use the shared verifier’s trimmed, lowercase form.

The publishing routes (`/lists/publish`, `/lists/update`, `/lists/unpublish`)
follow the same rule: each request is validated in full before a unit of the daily publishing
allowance (`PUBLIC_LIST_USER_DAILY_LIMIT`, `PUBLIC_LIST_GLOBAL_DAILY_LIMIT`) is reserved, so a
malformed body cannot consume one. Failures that did reach Firestore still consume theirs, which is
deliberate: they spend a read of the free-tier allowance, and the daily cap is what bounds it.
`/lists/publish` and the merge half of `/lists/update` pin their writes to the document version they
read, and retry once from a fresh read when they lose, so two tabs publishing or syncing at the same
moment can neither orphan a public document nor drop a paper from one. `/lists/unpublish` takes the
private list id from the share record, never from the request body.

After verifying identity, all three routes stop reading a request that exceeds
1,000,000 bytes, even without `Content-Length`, and return `413 PAYLOAD_TOO_LARGE`.
Invalid UTF-8, malformed JSON or a top-level value other than an object returns
`400 INVALID_BODY`. None of these errors spends a publishing unit.

Email digests require the `NOTIFICATION_STORE` KV binding, the `EMAIL_SUBSCRIPTIONS` Durable Object binding, `RESEND_API_KEY`, and `RESEND_FROM_EMAIL` on a verified Resend domain. The Worker verifies the Firebase ID token before storing a subscription, requires the account to have proven the address (`emailVerified`, or a Google or GitHub identity carrying the same address) so nobody can subscribe a stranger's inbox, derives the recipient address from Firebase rather than trusting client input, and sends every digest and unsubscribe page in English (`<html lang="en">`): PaperTok is English-only, so the stored `language` is always `en`, a legacy `language: 'es'` record simply receives English, and the unsubscribe page ignores a legacy `lang` query parameter and `Accept-Language`. Enabled legacy records without follows are marked invalid once and are never sent. A `PUT /notifications/preferences` without `sync` is the reader's own choice: `enabled: false` deletes the subscription and `enabled: true` creates or updates it. The app's background refresh of follows and previews sends `sync: true`, because its tab may have loaded before the reader unsubscribed or changed the digest elsewhere. A sync never creates or re-enables a subscription: it keeps the stored `enabled`, `maxPapers`, `frequency` and `language`, refreshes only the follows, interests, previews and the verified address and name, and answers with the stored preferences (`enabled: false` when there is no subscription). While the reader's object says a record may exist that the KV read cannot show (a phase 1 save reopened it and that record has not been read back or moved in), a sync answers `503 EMAIL_UNAVAILABLE` and writes nothing, and a later attempt works once KV returns the record. `GET /notifications/preferences` answers the same `503` in that state (also when the object holds reminder consent at version 0) instead of `enabled: false`, so Settings treats it as a failed read: it still reads reminder consent and keeps withdrawal available, though its row shows the digest as Off. In phase 1, where KV returns no record of it, a save that turns the digest on writes the record there, with the token the object holds and a new delivery state, so a record that was lost comes back at the reader's next save. In phase 2, where KV returns nothing that can move in, that save answers the same `503`, unless the KV read returned an older copy of the same subscription; see [Email digest subscription deploy](#email-digest-subscription-deploy) for the case where retrying never ends.

`POST /notifications/opt-in` starts the weekly email for a reader who said yes to it on the welcome screen, and only for a reader who has never decided about it. The body is JSON of at most 96 KiB. Its `consent` names the welcome wording the yes was given under (`src/utils/digest-consent.ts`): `{"consent":"topics-from-signup-1","interests":[…]}` for the wording that promises an email on the chosen subjects, which needs at least one leaf category in `interests` (the first 24 in alphabetical order are kept), or `{"consent":"first-follow-1","follows":[…],"previewItems":[…],"interests":[…]}`, with the items serialized as for the `PUT`, for the earlier wording that promised to start with the first follow, which needs at least one follow the digest covers (a journal is not one). A missing or unknown `consent` is `400 EMAIL_INVALID_REQUEST`, and a body that cannot keep its wording's promise is `409 EMAIL_FOLLOWS_REQUIRED`. One account may send ten of these requests per UTC hour: the eleventh answers `429 EMAIL_OPT_IN_RATE_LIMIT`. The unit is reserved in `REQUEST_QUOTA_LEDGER` under the hashed uid, after the body is validated and before the reader's object or KV is read, and is not given back; the ledger keeps the count for up to three days. Without the ledger binding, or when the ledger cannot answer, the route answers `503 EMAIL_UNAVAILABLE` and writes nothing. The app sends a welcome yes once with up to three retries, and an older pending yes once per session. The address, uid and name come only from the verified identity, as for the `PUT`. The answer is `{ outcome, preferences }`, with `preferences` as the `GET` returns them. The gate is the version of the reader's object. It is 0 only while nothing has reached that object: since phase 1, every save that subscribes, every unsubscribe (Settings, the email's link, the app's shut-off) and every account purge raises it inside the object's own transaction, and the object is not deleted while the account exists (a deleted account's object ends 30 days after the deletion, see below). So the route writes the subscription into the object with `write` at `expectedVersion: 0`, in both deploy phases, and answers `created`. KV gets only the two indexes, never a copy of the record, and neither index is the truth: the schedule, the unsubscribe link and every sync read the subscription from the reader's object, so an index only says where to look. The Worker writes both indexes after the object has accepted the subscription, and the object is never held while KV answers: every action of `EmailSubscriptionStore` is one storage transaction with no request inside it. An earlier design had the object write the indexes inside `blockConcurrencyWhile`. Cloudflare applies a 30 second timeout to that callback and [resets the Durable Object](https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile) when it is exceeded, so one KV put that hung reset the object and dropped the unsubscribe queued behind it. Now no index write, of an opt-in, a save or a sync, holds the object: an unsubscribe (Settings, the email's link, a mail client's one-click, the app's shut-off, account deletion) never waits behind one. In phase 1 each of those requests still makes its own KV read before it closes the object, as it did before this route, and the link has to read its token's index in both phases; a KV read that hangs delays that one request and holds nothing. The route writes the link index first and the schedule index only once the link is there, so a put that fails never leaves a reader the schedule reaches and whose unsubscribe link answers 400; a save or a sync of a reader whose record is in their object writes its indexes in the same order. The route waits for its two puts for at most 5 seconds in all (`INDEX_WRITE_DEADLINE_MS`) and writes nothing more once that has passed: a put that fails, or one still unanswered by then, is `503 EMAIL_UNAVAILABLE`, and the app's retry writes both again. After the puts the route asks the object what it holds (`announce`). When the subscription was cancelled or replaced meanwhile, it deletes the link index it wrote, deletes the schedule index too when the reader has no subscription, and answers from a fresh read. A put can also land late: after the route gave up, or after the reader's later Off or new On. That changes nothing. The schedule key of a reader this route subscribed only ever holds `{"uid"}`: the object marks such a reader (`resident`, kept while the account exists), and phase 1 writes them to their object again when they subscribe after a cancellation, never to KV. So a late put writes the value the key already holds, or an index for a reader with no subscription, which sends nothing and which the next schedule window removes in both phases. A late link index names a token the object no longer holds: its link cancels nothing, and using it deletes the index. Every link index is written with a 120-day expiry (`LINK_INDEX_TTL_SECONDS`), the same as the delivery state's, so one left this way, with no address, also after an account deletion, goes within 120 days of that write. Each email writes it again before it goes out (below), which renews its expiry, and a save that finds it missing writes it again. A subscription that gets no email for 120 days and is not saved meanwhile loses it: the links of its older emails then answer `400` until its next email or save, and Settings keeps working. When the route's cleanup of a cancelled opt-in fails, it is tried once more after a second, since KV refuses a second write to one key within a second; what is still left expires or goes with the next window, and the route answers from the object either way. The same holds for a save or a sync of such a reader, which puts its indexes from the Worker as for any reader whose record is in their object. A reader phase 2 moved is not marked `resident`: after a rollback to phase 1, a late schedule index of their sync can still replace the KV record they saved after a cancellation, as it could before this route. The route does not restore a missing index for such a reader; their app's next sync does. A reader who already has an enabled subscription gets `on`: the stored subscription is not changed. When that subscription is held in the object (phase 2, or a `resident` reader in phase 1) and one of its indexes is missing, the route writes both again the same way, so a retry after a failed index write repairs it; a read that misses a key that exists only costs a put of the same value. If the subscription changed or ended meanwhile, the route removes what it wrote and answers what a second read shows. A phase 1 KV record is its own schedule key, and the reader's app restores its link index at its next sync. A reader whose object a decision has reached and who has no subscription, or who has a disabled legacy record, gets `declined`, and nothing is written. A decision that lands first makes the write fail, and one that lands afterwards cancels the subscription like any other, so a repeated or delayed request never turns back on an email the reader turned off. `created` is answered at most once per uid, and the reader's object decides it, never a KV read: the write marks the subscription as unannounced in its own transaction, and the request that has written both indexes asks the object to announce it (`announce`); the one request the object says yes to answers `created`. That is the first attempt when all goes well, or the retry that completes a creation whose index write failed, whichever index failed and whoever restored it meanwhile. Every other request answers `on`, also one whose KV read misses an index that exists. A cancellation takes the mark with the subscription, and an answer lost after the object announced it is not repeated. While the object says a record may exist that the read cannot show (the `503` state above), the route answers `503 EMAIL_UNAVAILABLE` and writes nothing, and the app retries. An unsubscribe that a Worker from before phase 1 handled left no mark in the object, so it does not count as a decision. The record keeps the accepted wording as `welcomeConsent` for as long as the subscription lasts: later saves keep it, and every cancellation deletes it with the record. A subscription started in Settings has none. The route reads no ORCID or Firestore state and sends no email. Other methods on the path answer `405 EMAIL_METHOD_NOT_ALLOWED`. A Worker from before this route answers `405` for the whole path once the identity checks pass, so the request is never treated as a plain subscribe.

Once phase 2 is on, each reader's subscription lives in one `EmailSubscriptionStore` Durable Object per Firebase uid (`worker/email-subscription-store.ts`), never in KV: a save, a sync, an unsubscribe, the app turning the digest off, account deletion, the schedule's read and the last check before a send all go through it, and it answers every read with the last write. Each write raises the object's version and lands only on the version it was computed from, so a sync that lands after an unsubscribe finds no subscription and writes nothing, and a writer that lost a race computes again from the record that won. The subscription and its cleanup journal do not expire while the account exists (see [Email digest subscription deploy](#email-digest-subscription-deploy)); a deleted account's object ends 30 days after the deletion. KV keeps two indexes that only point at it: `notification:subscription:<uid>` (`{"uid"}`), which the schedule lists, and `notification:unsubscribe:<token>`, which the link reads. An object that is still open (never written, never closed by a cancellation) takes the KV record a Worker from before the object or a phase 1 save stored there, once, and only when the record's `revision` is the object's version (0 for a record no phase 1 save wrote): a stale KV read from before the last phase 1 save is not moved, so an old address or old follows never reach the object, and the reader reads as not subscribed until a read returns that save's record, and Settings' read answers `503 EMAIL_UNAVAILABLE` meanwhile (a record behind because that save's KV write failed never moves, since phase 2 no longer writes KV records; see the phase 2 precondition in [Email digest subscription deploy](#email-digest-subscription-deploy)); after that the KV value is never read as a subscription, however old it is. That move reads the record with the shortest cache KV allows (30 s) and reads it again after writing the object, undoing the move when that read no longer finds the record; both reads can come from the same 30 s cache, so the second one rarely sees a delete made at another location. That is why the switch has two phases, set by `EMAIL_SUBSCRIPTION_SOURCE` in `wrangler.toml`: while it is `kv` (phase 1) the KV record is the subscription as before, and each unsubscribe, account deletion and digest shutoff first marks the reader's object as closed (`mark`, strongly consistent) and then deletes the KV record, and each save marks it open again before writing KV; with `object` (phase 2) the object is the record. An object a cancellation closed never takes a KV record, so a stale KV copy of a reader who unsubscribed in phase 1 cannot bring the subscription back, and a phase 1 Worker that handles an unsubscribe after the reader moved drops the object's subscription too, so no reader keeps an active subscription whose link answers 400. A record without an unsubscribe token is not moved and is deleted from KV. [Email digest subscription deploy](#email-digest-subscription-deploy) gives the order, checks and rollback. A digest's draft records the version it was prepared from, and the send goes out only while the subscription still holds that version. In phase 2 that is the object's version, so any change saved to the subscription before that last check cancels it and releases the reservation, the next window prepares it again, and a reserved draft whose version is outdated is never retried. In phase 1 it is the KV record's version, which is the object version its save reopened (also stored as `revision`), so two saves never write the same version, even when one was computed from a stale KV read. The last check reads KV and then the object: a KV record whose revision is not the object's current version may be older than the last save, so the send is cancelled and its reservation released. The schedule does not prepare a digest from such a record either: the reader gets no digest, and no source is asked for papers, until a save or the app's next sync writes the record again, and each such reader counts once in the window's `failureCodes` as `EMAIL_SUBSCRIPTION_HELD`. A save whose KV write failed after it reopened the object leaves such a record while Settings shows the digest as on, so a sync that finds the record behind writes it again from what it synced, with a new mark, even when nothing changed. That write takes the digest size from the sync rather than from the record, which may predate the save the tab's settings came from; only whether the digest is on stays the stored value. A tab that loaded before the reader changed the size on another device can therefore bring the old size back, but only while the record it reads is behind. That check is the last step before the call to Resend, with nothing awaited in between, so an unsubscribe or a save confirmed before it cancels the send. A change saved while Resend is accepting the message does not stop that one digest, which still goes out as prepared. A draft without a version (reserved before drafts carried one, or prepared in phase 1 from a KV record no phase 1 save has written) goes out only while the record still has no version, so any save since, a new address or new follows included, cancels it; and a draft only ever goes to the address the subscription has when it is sent. The first send and the scheduled retry check the subscription again after they have taken the reservation, right before the send, and release the reservation when the reader unsubscribed, changed anything or changed address in between. When those fields are unchanged (and, in phase 1, the KV record is not behind), a sync writes nothing to the object and only restores a missing index, which happens when a save stored the subscription but lost that write, so the schedule reaches the reader and the unsubscribe link in its digests works. An unsubscribe that removes the index puts it back when a save from another tab subscribed the reader again in the meantime. An index a save wrote just after an unsubscribe points at no subscription: the schedule deletes it once the reader's object is written or closed (while it is still open, the key may hold a record a stale read missed, which a later window moves in), and puts it back when a save subscribed the reader again in the meantime.

Every KV key that holds or points at a subscription expires: `notification:subscription:<uid>` (in phase 1 the record itself, address included, and otherwise the `{"uid"}` index) and `notification:unsubscribe:<token>`, 120 days after their last write (`SUBSCRIPTION_KEY_TTL_SECONDS`, `LINK_INDEX_TTL_SECONDS`). Every write of either key sets that expiry; a sync that changes nothing writes neither, unless one is missing. While the subscription is active (on and, in phase 1, not behind its object), the schedule renews both once less than 90 days are left, by writing the unsubscribe link first (even if it is currently missing, so a lost link recovers and a failed link write leaves the schedule key due in the next window) and then the schedule key with the record it just read (or the `{"uid"}` index whenever the object holds the subscription, in phase 2 or after a rollback, even where KV still holds a record), so a reader who never opens the app keeps the digest and the link in every email they got keeps working. A missing unsubscribe link for a live subscription is also restored in the next window whatever the schedule key's expiry says, and phase 2 migration restores a missing link before extending the schedule index. Phase 2 renewal never writes anything but `{"uid"}`, and phase 1 never writes back a record whose `revision` is not the object's current version. A key the list shows without an expiry, written before keys had one, gets one unless the object holds no subscription and a cancellation closed it (a record predating `cancelledAt` is deleted in phase 1, or replaced with an expiring `{"uid"}` index when cleanup is pending; a record at or above `cancelledAt` belongs to a re-subscription made since the object read and is left alone; otherwise phase 2 leaves the deleted key alone so a cached read is never written back) or the value is a parsed record without an unsubscribe token (never written back; phase 1 deletes one without an expiry unless cleanup is pending). Renewal runs in a `finally` block after journal cleanup and digest processing, even when either fails, keeping pending cleanup discoverable through an expiring `{"uid"}`-only index. Renewals and those first expiries share a cap of 60 readers a window, so the first windows after the deploy give keys their expiry over several windows; at 21 windows a day that renews about 37,000 readers a month. Restoring a missing link while the schedule key still has more than 90 days left has a cap of its own, also 60 a window, so a backlog of missing links never uses up the renewals of keys that are due. Fixed warnings log aggregate counts without identifiers when a run is disabled while KV is configured, when keys are deferred by the renewal cap, and when phase 1 records behind their object have less than 30 days left before expiring. The unsubscribe links without an expiry are given one by a sweep, 100 a window with bounded concurrency (5 in flight), that skips links renewal or migration already wrote in the same run, advances past a link that fails both attempts (logging only the failed count in a fixed warning), stores its cursor in `notification:schedule:link-expiry-sweep`, writes `done:` and the time once it has passed every link, and starts again a month later, so links a Worker from before this one writes after a rollback get one too. So a key that a write in flight puts back after a cancellation or an account deletion, which then nothing deletes (a Settings save whose record write lands after the purge leaves the record with the address), goes 120 days after that write; the schedule never renews it, since the object is closed. After its writes the renewal reads the object again: a reader a phase 2 Worker moved in between has a written full record replaced with the `{"uid"}` index, a cancellation that landed in between has the written keys deleted once more (the cleanup journal keeps the schedule key, as the cancellation does), and a save that lands in between may find its record replaced by the renewed one, which then reads as behind until the app's next sync writes it again, as after a save whose KV write failed. Each renewal write or delete is tried once without a 1 s retry, so a delayed retry cannot land over a save made in that second and any failure stays due for the next window. The link sweep's writes (each link's write, the cursor write and the stale-cursor reset delete), a phase 1 save's record write and the cancellations' deletes of the schedule key are each tried once more a second later, since KV refuses a second write to one key within a second. A schedule that stops for more than 90 days, or a provider left unconfigured that long, lets the keys of readers who save nothing in that time expire: their digest stops, Settings shows it as off, and in phase 1 such a reader is one whose record was lost (see the unresolved case in [Email digest subscription deploy](#email-digest-subscription-deploy)), which their next save recovers.

Resend sends `List-Unsubscribe` and RFC 8058 `List-Unsubscribe-Post` headers on digests, not university verification links. Opening an unsubscribe link with `GET` only shows a confirmation page. The subscription is
deleted by the subsequent `POST` (including RFC 8058 one-click requests), preventing link
scanners and email previews from silently disabling notifications. Every answer on that route is
a page using the email palette (the PT mark and nameplate over the double rule, a serif
headline, one ink action), errors included, and every one carries the same `no-store`,
`no-referrer` and script-free CSP headers, since the token is in the URL. Every email of a
subscription carries the same link, so a link from any of them, not only the most recent, works
until that subscription is cancelled. A link that was already used, cut short or issued for an
earlier, cancelled subscription answers `400` with a page that says the link did not change the
reader's email settings and sends them to Settings, where they can turn email updates off (a
second `POST` from a link that just worked, while KV still holds its index, shows the
confirmation again); a link of a reader whose object holds no token, while KV cannot show that
the link's subscription is the current one, answers `503` and asks the reader to try again
later; a
missing `NOTIFICATION_STORE` binding answers `503`. In phase 1 a re-subscription saved between a
cancellation's close and its KV delete can still lose its record, described in
[Email digest subscription deploy](#email-digest-subscription-deploy). The CSP admits no web
fonts, so the page draws the digest's three voices from their local fallback stacks. Preference
request bodies are capped at 96 KiB.

Cron windows run every 20 minutes from 07:00 through 13:40 UTC, every day, so `/health/email` keeps seeing a fresh run. The digest is weekly for everyone since 2026-10: a subscription is due once on a Monday, whatever `frequency` it stored (a record saved as `daily` before the choice was retired is weekly too), and preferences always report and store `weekly`. Tuesday's and Wednesday's windows also reconcile the previous day's ledger. Later windows recover provider uncertainty or retry source failures after 40 minutes and authoritative empty selections after four hours. A digest whose latest attempt this week failed with `EMAIL_DIGEST_SOURCES_UNAVAILABLE`, and that has not been sent this week, may start a new digest on Tuesday only: that failure happens before any delivery is reserved, so nothing can have been sent. A local daily limit or Resend quota rejection holds the selected papers until the next UTC day, including Sunday to Monday. Retries can continue through the following week if later days also reach the limit. If an older edition goes out in a new week, the new weekly selection is tried on the next day. A monthly Resend quota can remain closed until its monthly reset, so the next-day retry is an attempt, not a guarantee of delivery. A short Resend API rate-limit rejection, including a 429 whose body cannot be read, can retry after 40 minutes on the same day and, if needed, on later days through Sunday. The schedule scans on Thursday through Sunday for that backlog. The daily ledger marks its first refused reservation for a PostHog error report, whether the refused send is a digest, a test or a verification email. Resend quota rejections also report an error. Both carry the safe `email_limit: reached` property without recipient data. This repository configures no alert for it: until someone creates a PostHog alert on `$exception` events with `email_limit` = `reached`, nobody is notified when sends are held back. The label is always `schedule`, even when the refused send was a test or verification email. A send whose outcome was uncertain is recovered through its existing reservation instead of starting a new one. Other failures do not start a new digest before the next Monday. The final 13:40 window is recovery-only and never starts a new delivery. Each run has a 12-minute processing budget, keeps three minutes in reserve before starting another three-subscription page, and persists its KV cursor so deferred users resume on the next window instead of starving behind the same users. Followed and exploration papers come from a rolling 10-day publication window. The citation section uses its own publication cutoff, described below. The first quota-refused attempt saves the selected papers, any citation section and the source report in the subscriber's generation-scoped delivery state. Daily retries use that selection even if a source is down or a paper ages out. It is cleared on delivery, on a change to follows or paper-count preference, or when a later edition is selected; disabling updates deletes the state, except one that a read returning a cached miss or a stale copy of a save from the last minute left without a name, which expires 120 days after its last write (see [Email digest subscription deploy](#email-digest-subscription-deploy)). An older held edition that finally sends in a new week leaves the current edition due for the following day. Sent-paper identity history is bounded at 400 keys, enough to cover the window at the maximum configured volume. A scheduled digest with spare capacity may add at most one high-signal exploration paper, but never substitutes exploration when every followed source needed for the selection is unavailable. Test emails omit the citation section.

The email is a single column in the app's light theme: navy ink on warm paper, with the PT mark as its only yellow. A greeting and a headline with the paper count open it. Editions with a lead paper add a welcome sentence and name any known fields. Each paper sits in its own box with a grey hairline on every side: the lead with an abstract excerpt when available and a button to read it, the rest with their titles and authors. No field, date, venue or citation line appears around a paper. Reading sections have prominent headings. The section for additional followed and discovery papers shows its count in parentheses. Discovery papers carry an "Outside your follows" label below their authors. Both buttons end in Phosphor's caret, served as `public/email/caret-right.png` because mail clients strip inline SVG; the frontend must be deployed before a Worker that links to it. The digest's subject names no paper: "Your papers for the week of 19 October", dated by the Monday of the week its papers were selected, so a held edition sent the following week keeps its own week and each week's subject differs. The date at the top of the email is the same selection date. The preheader gives the count and the lead title, which alone is cut at a word boundary. A test email with no papers leaves out the welcome sentence and the closing title. It does not invent a summary of the science or claim that a result is urgent. Each paper carries its field (`area`, one of the thirteen `CATEGORIES` keys) and, when its source has one, its abstract: arXiv supplies the primary category and the summary, OpenAlex the subfield or field of the work's `primary_topic` (never the topic's name) and its rebuilt abstract (`usableOpenAlexAbstract`, so an editorial's body is never shown), and the app's preview items carry the card's own `areaKeyForPaper` answer, which the Worker accepts only when it is a known key. A paper of no known field contributes no field name, and one without an abstract leads with no excerpt. The area lookup is imported from `src/utils/area-accent.ts`, which reads the dependency-free `src/data/category-taxonomy.ts` so the Worker bundle carries no React.

A subscription also stores the reader's chosen leaf categories (`interests`, ids only). The app sends them with a save or sync once the profile is the server's own copy; a save that leaves the field out keeps the stored ones, and only an explicit list, empty included, replaces them. They are read only while the subscription has no follow the digest covers: the edition is then "From your interests", the papers of the last seven days in each chosen leaf's lane of the paper store (D1), most cited first, one leaf after another, with no source or paid provider asked and no discovery pick (ENG-163). With neither follows nor interests, the Worker accepts an enabled subscription only when the reader has a production ORCID connection. The app turns an enabled digest off when all three sources are absent from confirmed follows and profile data.

**Cited your work.** For subscribers with a production ORCID connection, the Worker reads the iD from `users/{uid}.orcid` and uses the work decisions in `users/{uid}/orcid/works` whose `connectedAt` matches. It asks OpenAlex for the newest 200 works attributed to the iD, adds works marked "This is mine" and excludes works marked "Not mine" by DOI or OpenAlex ID. A marked DOI outside that page can also resolve through the paper store. The `cites:` query takes up to 100 OpenAlex work IDs, with confirmed works first. It looks for papers published after the last UTC date covered by a completed citation lookup or a delivered edition. A lookup that completes with no citing papers records its date at once, so a later send that week (for example once followed sources recover) does not lose those days. A held edition keeps its selection date as its cutoff even if sent later. Before the first saved cutoff, the lookup starts after the last delivery date or seven days before selection. It excludes previously sent papers, works in the reader's set, papers with incomplete author lists, and papers whose authors carry the reader's primary or observed ORCID iD. Up to three citing papers appear newest first and count toward the email's paper limit. An edition with no other papers can still be sent. The section can be held with the rest of the edition, and the Worker verifies the connection before sending the reserved draft.

The shared request quota ledger allows one citation lookup per Firebase uid per Monday-to-Sunday UTC week, including across cron retries. The hashed subject expires at the end of that week. An overlapping run that finds the lookup reserved leaves the edition to the reservation owner. After the owner records a non-delivery, retries can still collect followed or interest papers. If the run stops before recording an outcome, the reservation can block new selections for that reader until the next week. Each lookup makes at most two OpenAlex list calls with a five-second deadline each, without retries or an anonymous fallback. It reserves each call atomically at the exploration tier before sending it. Citation requests bypass the run's shared OpenAlex cache. If the Firestore read, budget reservation or OpenAlex request fails, the edition can still use the other sources and leaves the section out. Deploy the Worker with the [production ORCID credentials](#deployment) and Firestore service-account secrets to enable the section. Deploy the Worker before the frontend settings that allow ORCID-only opt-in.

Native arXiv topic follows are queried directly in one grouped request, with OpenAlex fallback when arXiv is unavailable. Followed and exploration requests to OpenAlex, OpenAIRE and arXiv have bounded timeouts and one bounded retry for rate limits, server failures, or network timeouts. Source attempts, successes, failures, retries, and stable failure codes are recorded without recipient data. An authoritative successful empty response remains an empty outcome; if every usable selection is empty while a required followed source remains unavailable, the run is marked transiently failed instead.

Within one schedule run, identical OpenAlex requests (the date-only exploration query, a followed author, topic, institution or search, a project's DOI lookup) are sent once and their parsed response is shared by every reader who asks. Each reader's relevance filter, follow attribution and sent-paper exclusion still run on that response separately, so no digest changes. The shared requests live only for the run, a failed one is dropped so a later reader retries it with its own bounded retry, and at most 200 answers are kept, past which a request goes upstream unshared. Test emails do not share. Per-source reports therefore separate the questions asked (`attempted`, `succeeded`, `failed`) from the HTTP calls made (`requestAttempts`, `retried`). OpenAIRE and arXiv requests are not shared.

`EMAIL_DAILY_SEND_LIMIT` is enforced by the `EmailDeliveryLedger` Durable Object, using one atomic object per UTC day for scheduled and test sends. The object stores each reservation in its own bounded value plus a small counter, so a full production day remains below Durable Object value limits. Each send reserves quota before provider contact and then commits or releases it. Scheduled reservations and provider idempotency UUIDs are deterministic per subscription generation and UTC day, preventing concurrent cron windows from sending twice while isolating a later resubscription. If a provider response is lost or is not definitively rejected, the exact bounded email draft is retained for one retry between 5 and 25 minutes later, made only while the reader's subscription is still the version and address the draft was prepared from, checked once more after the reservation is taken; an expired uncertain reservation is conservatively committed rather than risk a duplicate. Committed reservations discard the draft, keep bounded delivery metadata, and every daily object deletes itself after three days. The following day can reconcile a successful provider delivery after a KV write failure without querying scientific sources or sending again, but only while the delivery state has not caught up with the ledger: a reservation whose delivery is already recorded in `lastSentAt` is skipped, so yesterday's committed send cannot swallow today's digest. Provider logs contain only status and stable error codes. The KV emulation of the ledger is serialized only inside one isolate, so it is limited to tests and local runs and requires the explicit `EMAIL_DELIVERY_LEDGER_FALLBACK = "kv"` variable; a deployment with a configured provider and no Durable Object binding aborts the cron with `EMAIL_DELIVERY_LEDGER_MISSING` and reports it in `/health/email` instead of degrading silently.

`POST /notifications/test` sends a test edition to the account's own address. The citation lookup runs only for the scheduled digest. Before it reads any source, it reserves units in `REQUEST_QUOTA_LEDGER` under the hashed uid: one test per UTC minute (`EMAIL_TEST_RATE_LIMIT`, 429) and three per UTC day (`EMAIL_TEST_DAILY_LIMIT`, 429) for each account, and 20 per UTC day across all accounts (also `EMAIL_TEST_DAILY_LIMIT`). Unsubscribing does not reset these limits. A test that fails after its reservation keeps its units, because it has already called its sources. Without the ledger binding, the route answers 503 `EMAIL_UNAVAILABLE` before calling any source. `lastTestAt` in the preferences only reports when the last test was sent. A test also reserves its OpenAlex requests in the day's OpenAlex ledger, at the `exploration` tier of the budget tiers above. It sends at most one OpenAlex request per follow, for up to 24 follows (two with a retry); followed arXiv categories use OpenAlex only when arXiv fails, and a project reaches it only when OpenAIRE returns DOIs. A follow OpenAlex cannot filter by id, such as an author known only by name, is a search billed as ten units. Each attempt is reserved before it is sent, a retry after a timeout, a network error, a 429 or a 5xx included, so the ledger counts the calls OpenAlex receives. The tier closes at 60% of the day's ceiling, where readers' searches stop too, so test emails never take the day past that line and the enrichment, `feed` and essential tiers keep the 40% above it. When the tier refuses, the test sends no email and answers 429 `EMAIL_TEST_OPENALEX_BUDGET`; the app then says test emails are paused until 00:00 UTC at the latest. When the ledger cannot answer for OpenAlex, the test answers 503 `EMAIL_UNAVAILABLE`. In both cases the test fails whole: no email is built from the sources that did answer. A refused test keeps the test-email units it reserved first, like any failed test. The OpenAlex units it reserved before the refusal stay counted, and so does any request already in flight when the refusal came. After the first refusal the test asks the ledger for nothing more and sends nothing further to OpenAlex, so the follows it had not reached cost no units. Scheduled calls also reserve each upstream attempt at the exploration tier. A scheduled refusal affects only the source that was refused.

Subscription preferences and delivery state use separate, generation-scoped KV records with 120-day rolling retention. **Before an email goes out, its unsubscribe link is written to KV again** (`checkDraft`), before the reader's object is read for the last time: so an email never carries a link that answers `400`, whatever left the index missing, such as a save whose link write failed while a schedule index written late let the schedule find the reader. That write also renews the link's 120-day expiry. KV refuses a second write to one key within a second, and a test email follows a save that wrote that key, so the write is tried once more after a second, still before that last read. When KV cannot write it, nothing is sent: a first send is a failure with `EMAIL_UNSUBSCRIBE_LINK_UNAVAILABLE`, which the schedule retries like any failure, 40 minutes later; a retry, whose first attempt may have reached Resend, is not sent, and a later window settles it as uncertain, as for any retry that did not go out; a test email answers `503`. An index written there for a subscription that ended meanwhile is deleted again. **A deleted account's subscription object ends 30 days after the deletion.** Once the sign-in account is gone, account deletion asks the object to forget (`forget`), in a step of its own that reads no KV and is tried twice, so a KV purge that fails does not leave the object without an end date; nothing asks it before the Auth delete, since that can still be refused and the account kept. 30 days later the object's alarm deletes every key it holds, the version and the cancellation marks with them. Until then those marks keep a request that passed the identity check before the deletion from writing a subscription again, and let the schedule remove a KV index written late. While the cleanup journal still lists KV keys to delete, the end waits a day at a time, because the schedule needs the object to finish them, but for at most 30 more days; the keys still listed then expire on their own, except a schedule index, which can then stay. After the end the object reads as one never written: a KV record that a save racing the account deletion wrote after both purges, which the closed object would have shown as cancelled, is then read as held (`EMAIL_SUBSCRIPTION_HELD`) and kept, and a late link index answers its link with the try-again page until it expires. Cloudflare's point-in-time history keeps the deleted keys for up to 30 more days. An account that still exists keeps its object's marks until it is deleted. A quota-held paper selection is part of delivery state and is normally removed on delivery or a relevant preference change; if processing stops, it expires with that record. The separate records mean a scheduled write cannot overwrite a concurrent preference change, recreate a deleted subscription, or contaminate a later resubscription. Schedule summaries remain at `notification:schedule:last-run` and are also written to 14-day `notification:schedule:history:*` keys; each subscription stores separate PII-free digest and test outcomes. `/health/email` returns an unhealthy HTTP status when Resend is unavailable or the configured sender domain is unverified, the latest schedule is stale, or the delivery ledger is not the Durable Object, and exposes only aggregate freshness, processed/deferred/uncertain counts, and stable failure codes, never recipient data. A send-only Resend key cannot list domains, so the probe reports `EMAIL_SENDER_STATUS_UNKNOWN` and returns an unhealthy status until domain verification can be checked. The answer is served from the edge cache for five minutes, and a miss asks Resend only within the live health probe ceiling described with `GET /health` below.

**Live health probes.** `/health/openalex`, `/health/scopus` and `/health/email` call a provider on an edge-cache miss and need no session, and a request without an `Origin` passes. The edge cache is per data centre and nothing joins concurrent misses, so before calling the provider each miss reserves one probe in `REQUEST_QUOTA_LEDGER` for the current UTC window, app-wide: 6 per 10 minutes for OpenAlex, 1 per 10 minutes for Scopus and 6 per 5 minutes for email (Pablo, 2026-10-24). That is at most 864 OpenAlex list calls a day outside its ledger (about $0.09 of the $1 day), 144 Scopus probes and 1,728 Resend domain lists. Once the window is spent, a miss answers `429 HEALTH_PROBE_LIMITED` with `no-store` and a `retry-after` that ends with the window, without calling the provider; the email settings then say the status is unknown instead of unavailable and still let readers turn updates on or off, since saving preferences does not call Resend and a test send reports its own failure. It is a 429 because every 5xx is reported to PostHog (see Error monitoring). Without the binding, or when the ledger answers with an error, no probe runs and the route answers `503 PROVIDER_QUOTA_NOT_CONFIGURED`, also `no-store`; the email settings read that as status unknown too. A refusal is never cached, so the next probe admitted in that location refreshes its entry, and cache hits reserve nothing. Anyone can spend a window, and a location that finds it spent waits for the next one, so a `HEALTH_PROBE_LIMITED` answer says nothing about the provider.

`GET /health` needs no `Origin`. It returns `ok`, the existing configuration
booleans, and `version: { id, tag }` from `CF_VERSION_METADATA`. The tag is
`null` if the deployment was untagged. The entire version is `null` if the
binding is absent.

The response includes a `features` object with boolean configuration checks.
The Worker computes them from its environment without sending credentials or
calling providers. Signed-in routes still require Firebase authentication, and
requests still go through their normal quota checks. Use the live health
routes to check provider availability.

| Flag | Required configuration |
| --- | --- |
| `ai` | The provider the AI routes select has a credential that passes its local check. Anthropic requires the `sk-ant-` prefix, NaN requires `sk-`, and Gemini requires a nonempty printable ASCII token without spaces. `aiConfigured` reports the same value. |
| `orcid` | A supported ORCID registry, client ID and secret, a Firestore service account, and the request quota ledger binding. |
| `zotero` | Zotero client credentials and token key, and a Firestore service account. |
| `scopus` | The Scopus proxy URL and shared secret. |
| `email` | `NOTIFICATION_STORE`, `EMAIL_SUBSCRIPTIONS`, the Resend key and sender, and the durable delivery ledger. The legacy `emailConfigured` field checks the notification store, key and sender. |
| `publishing` | A Firestore service account and the request quota ledger. The legacy `publishingConfigured` field checks the service account. |
| `institutionLink` | A Firestore service account. |
| `accountDeletion` | A Firestore service account. When `NOTIFICATION_STORE` is bound, subscription cleanup also requires `EMAIL_SUBSCRIPTIONS`. |
| `institutionEmailVerification` | A Firestore service account, Resend key and sender, and both quota and delivery ledgers. |
| `openReviewLookup` | OpenReview username and password for lookups by ID. Public search works without them. |
| `semanticScholar` | A Semantic Scholar key for reliable search and related-paper requests. |
| `pdf`, `mcp` | The request quota ledger and a `PDF_RATE_LIMIT_SECRET` of at least 32 characters for caller rate limits. |

### Digest reminder consent and visits

- `GET /notifications/reactivation` returns `{ enabled, revision }`. It defaults
  to false at revision 0. `PUT /notifications/reactivation` accepts
  `{ enabled: true, revision }` to grant consent or `{ enabled: false }` to
  withdraw without first reading consent. Both return `{ enabled, revision }`.
  Turning it on requires an active weekly digest for the same email and
  Firebase's `emailVerified` flag. A request to enable reminders without an
  eligible subscription returns `409 EMAIL_REACTIVATION_REQUIRES_DIGEST`.
  A write that loses a race returns `409 EMAIL_REACTIVATION_CHANGED` and must
  be initiated again by the reader after the app refreshes the choice. If the KV copy is stale, reading or turning
  on consent returns `503 EMAIL_UNAVAILABLE` until KV catches up. The app
  keeps the last confirmed choice and offers a retry.
- `POST /notifications/visit` accepts `{ revision }` and returns `{ ok: true }`
  while that revision still has consent. An outdated revision returns
  `409 EMAIL_REACTIVATION_CHANGED`. The
  Worker verifies Firebase identity on every request to either route and
  selects the subscription using only the verified UID. Responses are private
  and uncached. The app asks to record a visit only when visible and opted in,
  at most once per clock hour per mounted session.
- The reader's subscription Durable Object stores consent and, once it
  records a visit, only the latest visit rounded down to the UTC hour. This
  applies in both subscription storage phases. The visit write checks consent
  and its revision in the same transaction as the hourly limit and expiry
  alarm. Each grant and withdrawal advances the consent revision so an older
  grant or visit cannot take effect afterward. The alarm
  deletes the visit 30 days after its stored hour. Every access to the object,
  including the schedule's read of each subscriber, ignores and deletes a visit
  that old, and schedules the alarm again when it is missing. After an alarm
  fails every retry, an expired visit therefore stays stored, unused, until the
  object's next access: usually the next morning's digest run, but a schedule
  that is disabled or deferred, or a reader without a schedule index, leaves it
  until the reader's app or another request next reads the object. This is
  what `privacy.html` states; the Settings checkbox summarizes it. Cloudflare's
  point-in-time recovery for the object's storage keeps a deleted visit for 30
  more days; PaperTok does not read or restore that history (the Worker never
  calls the bookmark API), and `privacy.html` says so. Withdrawing consent,
  unsubscribing in Settings or through the email link, and deleting the
  account also erase the visit. These routes send no email.

Publish the Worker before enabling the checkbox in the app. Once consent
can be saved, use a Worker revision that still erases visits on cancellation
and runs the expiry alarm for any rollback.

### Logs

Workers Logs stores the Worker's `console.*` lines. The per-request invocation logs are off
(`invocation_logs = false` in `wrangler.toml`), because each one would store the request's URL
with its search text or unsubscribe token. The stored lines are the route handlers' error details,
the AI rewrite and annotation outcomes, the email schedule summary, one
`{ "event": "slow_paper_store_ping", "totalMs": … }` line, and nothing else, for each minute's ping
of the paper store that takes more than 2 s (the paper store's ping in [Paper store](#paper-store)),
the nightly harvest's phase failures and its thin-leaves line (step 8 of [Paper store](#paper-store)), a fixed line,
`Feed walk has no kept order to go on with`, for each page with `skipsSeen` that goes on with a walk
(one past the first, or a first one that sends `continues`) and finds no order kept for its reader
(`readFeedPage`; it names no reader and no paper, and counts the walks that started again from the
top because another location answered, the cache evicted the entry early or the reader was away
more than 2 hours; a load's main page and follows' page each log one), one `slow_feed_request`
line for each `POST /store/papers` slower than 1.5 s (see Slow feed requests below), a fixed line,
`Feed quota ledger did not answer; request let through`, with the object's own error, for each feed
request whose call to the quota ledger threw (it names no reader; an error answer or a missing
binding logs nothing), a fixed line, `Next hour feed quota ledger did not open`, with the error or
the ledger's code, for each hour whose next feed quota object the minute cron could not open (it
names no reader), the daily receipt cleanup's `Author receipt cleanup failed` with an error
code or class name and `Author receipt cleanup stopped at its cap` with a count (neither names an
account or a paper; [Author save collection](#author-save-collection)), the portrait lines
`Author portrait cleanup deferred entries` with a count and `Uploaded author portrait lookup failed`
with an error class name (neither names an account or an iD), and one `{ route, status }`
line from `worker/index.ts` for every 429 or 5xx answer, including an uncaught throw (logged as
500). Its `route` is the fixed part of the path, such as `/openalex/works`, `/share` or
`/notifications/unsubscribe`, never an id, a query string or an address. On the Workers Free plan
Cloudflare keeps the lines for 3 days and stores up to 200,000 a day. Its Workers Logs page does
not say what Free does with lines past that number, so a sparse day in the dashboard does not prove
there were few failures. Those limits are from that page in October 2026; from 1 December 2026
Workers Logs moves to Cloudflare Observability pricing. Read the lines in the Cloudflare dashboard
under Workers & Pages → `papertok-report-api` → Observability, or live with `npx wrangler tail`.
Nothing alerts on them. Keep the `[observability]` block in `wrangler.toml`: without it, every
`wrangler deploy` switches Workers Logs off, whatever the dashboard says.

**Slow feed requests.** A `POST /store/papers` request that takes more than 1.5 s on the Worker,
from the router's first step to its answer or to its client leaving, writes one `slow_feed_request`
line (`worker/feed-timings.ts`). It exists to time a cold first page step by step (ENG-116). It
holds `route`, the answer's `status` or `aborted`, `totalMs`, `steps` and `counts`. It holds `code` only for an error
answer: the identity error (such as `AUTH_REQUIRED`), the feed's `PaperStoreError` code (such as
`RATE_LIMITED`) or `PAPER_STORE_FAILED`. It holds `cache` (`hit` or `miss`) only for a page that
looked for a kept order. It holds no reader, uid or hash of one, paper or work id, lane, category,
interest, follow, query text or URL. `status` is the answer the Worker produced, not proof that
the app received it. A line still shows `status` when the client left while the answer was on its
way, or when the runtime did not learn that the client left. The app's deadline starts once it
has the reader's ID token: 10 s for a first screen (a load that replaces the list while no cards
are shown) and 3.5 s for every other request, such as a refresh over shown cards or a next page.
It also counts network time, which `totalMs` does not. The line does not say which kind of request
it was, so only a `status` line with `totalMs` near or above 10 s is most likely an answer the app
had already given up on; one near or above 3.5 s is too when it was not a first screen.

The runtime cancels a request whose client went away, such as the app giving up at its deadline or a
closed tab, except for work handed to `waitUntil`. `enable_request_signal` in `wrangler.toml` makes
`request.signal` abort at that moment, and the router then writes the line with `aborted: true` in
place of `status` and `code`, provided the request has run for more than 1.5 s. Its `steps` are
the steps that finished; the one under way when the client left is missing, and `totalMs` includes
it. The router does not hand the answer to `waitUntil`, so an abandoned page stops as it did
before this line existed: it reads no more D1, starts no lookup of liked or asked papers at a
provider, and writes no ranking cache, which a retry's page 0 under the same key would otherwise
have lost to an older order. Work the page had already handed to `waitUntil` (registering its
follows, a like lookup) still finishes.

Each step is in milliseconds and appears only if the request ran it:

| Step | What it times |
| --- | --- |
| `auth` | `verifyFirebaseIdentity`: the 60 s identity cache, and on a miss Identity Toolkit and the cache write |
| `body` | reading the request body, at most 20 KB |
| `quota` | `reserveFeedRequest` in `REQUEST_QUOTA_LEDGER`, which runs beside `follows` |
| `follows` | for a page with follows, the followed lanes' harvest state from D1, read beside `quota` |
| `ids` | an `{ ids }` lookup: the works, any ingest of missing papers, and the rows |
| `likesWait` | More like this waiting for the liked paper's lookup, at most 1.5 s |
| `cacheRead` | a later page reading its kept order |
| `keys` | the works the likes, rejections and exclusions name, with the likes' and rejections' vectors, in one batch. It is read in the first wave and also counted inside `wave1` |
| `wave1` | the first D1 round trip of a ranking: `keys`, the candidates, the notable window and a "Best match" keyword feed's ranks, read together |
| `notableCheck` | notable eligibility cache lookups and any D1 batch for missing lanes. Runs beside the candidates' vector read or before it on a page that waits for eligibility. Included in `vectors` |
| `vectors` | the second read step, including vector cache lookups and any D1 rounds: the candidates' vectors, the notable check, the ungrouped likes' rows and `keepLiked`; every round, for a page without likes |
| `rankCpu` | similarity and the diversity pass |
| `walk` | `unseenRanks` for the page and the notable cards, and walks past dropped works |
| `works` | `readWorks` for the page's rows |
| `cacheWrite` | writing the ranking to this location's cache, when the page changed or ranked it |

The counts are `lanes`, `groups`, `candidates` (lane rows after merging), `notable` (offered
notable rows, when notable lanes were read), `vectors` (candidate and notable vectors from cache or D1),
and `vectorRounds` (D1 batches for candidate and notable vectors, when any were needed).
`notableCacheHits` counts warmed lanes and `vectorCacheHits` counts vectors found in the isolate cache.
Both hit counts appear only when positive. A page that reads its vectors
beside the notable check reads those of every paper of the day's notable slice, less the papers
the request names unless it has a liked vector (above), and counts the ones of papers the check
then drops too: for the same page and ranking, its `vectors` can be higher than in lines from
Worker versions that read them after the check, or that left out the named papers.
Rows read are not in the line: D1 analytics has them per statement.

On Workers, `Date.now()` moves only when I/O completes, so code that runs without I/O takes no
time on the clock. `rankCpu` therefore reads about 0 in production. The CPU spent parsing vectors
and ranking is counted in the next step that waits for I/O: `walk` when the page looks for unseen
papers, otherwise `works`. A page without likes scores the vectors of each round before it decides
whether to read another, so that CPU is in `vectors` whenever a round follows. `totalMs` includes it. The Node tests run on a real clock and
time each step as written. These lines are kept for 3 days like the others. Only slow requests write
one, so they stay far below the daily limit.


## PDF relay limits

`GET /pdf?url=` allows 30 valid requests per IP in each fixed UTC minute,
including edge-cache hits. The same `REQUEST_QUOTA_LEDGER` object handles
`api.papertok.app` and any other enabled hostname reaching this Worker. Concurrent requests reserve the caller allowance and the
upstream allowance in one storage transaction, before fetching the PDF. A miss
spends one unit of each; a hit spends only the caller allowance. Misses still
share `PDF_GLOBAL_MINUTE_LIMIT` (120 by default). A failure upstream keeps its
reservation because an attempt was made. Invalid URLs, disallowed Origins,
unsupported methods and OPTIONS preflights spend neither allowance.

The caller identity comes only from `CF-Connecting-IP`, which Cloudflare sets
on ingress. An IPv6 address counts as its /64 prefix, whatever its spelling. The Worker
computes an HMAC-SHA-256 over the PDF namespace, UTC minute and address using
`PDF_RATE_LIMIT_SECRET`; the quota client hashes this identifier before sending
it to the ledger. The stored counters contain no raw IP, account ID or paper URL.
The identifier changes each minute and is not sent to analytics or logs. Networks
behind NAT share one allowance. Cloudflare Worker subrequests may share a
Cloudflare-provided IP and therefore an allowance too.

The ledger schedules deletion for the end of that minute plus 60 seconds (at
most two minutes after reservation). Cloudflare alarm delays or failures can
retain the expired counters longer; they do not apply to the next minute. The daily OpenAlex and share
ledgers retain the existing three-day cleanup policy. The privacy notice
in [privacy.html](../privacy.html) describes this security processing.

An exhausted allowance returns JSON `PROVIDER_RATE_LIMITED`, HTTP 429,
`Cache-Control: no-store` and a CORS-exposed `Retry-After` with the seconds until
the next UTC minute. There is no HTML challenge. Limits reset at that boundary,
not 60 seconds after the first refusal; up to 60 requests can straddle two
adjacent windows, while no IP can consume more than 30 of either window's
upstream quota. Multiple IPs can still exhaust the shared ceiling. Missing or
invalid IP metadata, a missing/short secret or an unavailable ledger fails
closed, including for edge-cache hits. The reader uses its existing external-PDF
fallback on refusal; closing and reopening it after the reset retries loading.

### Provisioning and verification

Set a dedicated random secret of at least 32 characters before deploying this
handler. Do not reuse a provider key or put it in `VITE_*`. After approval of the
privacy change, provision it without printing it:

```bash
openssl rand -hex 32 | npx wrangler secret put PDF_RATE_LIMIT_SECRET
```

Use a disposable value of at least 32 characters in local `.dev.vars`. Requests
sent directly to a local Worker must also supply a test `CF-Connecting-IP`.
Never expose a local emulator as a trusted public ingress. Retain the same
production secret across deployments; rotating it during a minute changes the
caller identifier and grants a fresh caller allowance in that minute, while the
shared ceiling stays intact.

This implementation supersedes ENG-126's WAF proposal. Workers Paid and the
zone's WAF plan are separate: the inspected account has Workers Standard, while
`papertok.app` has Free Website. No WAF upgrade or rate-limit binding is required.
The native endpoint is disabled; the deployed frontend must use the custom domain.
Misses use one ledger call as before; edge-cache hits now also use one call and
write a caller counter, which adds metered Durable Object work. Browser-cache
hits make no Worker request and spend no quota.

Run `node --test worker/pdf-proxy.test.ts worker/index.test.ts worker/request-quota-ledger.test.ts`. The burst test must
accept 30 of 120 concurrent requests from one IP, refuse
90, and still accept an uncached PDF for another IP. Check cache hits with an
exhausted global ceiling, IPv6 normalization, minute-boundary recovery, missing
configuration and cleanup. These tests use mocked upstreams and no provider
quota. Run `npm run check` for the frontend build and Worker dry-run.

Before publication, verify the secret exists, the privacy notice is published
through Vercel, and both deployment paths are compatible. After Worker deployment,
verify the custom domain answers, the native host is disabled, allowed-Origin CORS
and the mobile reader's load,
refusal, external link and retry states. Test exhaustion only in isolated
infrastructure with mocked upstreams. A local test or dry-run does not establish
production deployment, Cloudflare header behavior or alarm delivery.

## Retired storage and deployment

Migration `0008_remove_unused_harvest_tables.sql` removes `paper_categories` and
`harvest_state`, which the corpus no longer reads. Apply pending D1 migrations
before deploying the Worker. The one exception so far is 0011, a one-time data
migration that cleared the weekly notable listing's marks: it was applied right
after the Worker that lists by year was deployed and before the harvest was
triggered (step 3 under **Paper store**), and it finds nothing to clear on a
fresh database. The old `papers` and `paper_vectors` tables remain
because the harvest still imports their records into the corpus.

List publication writes the public document, owner and private pointer atomically.
It no longer writes profile showcases or refreshes legacy pinned cards. Account
deletion still removes stored profile and showcase data. The rules accept a legacy
`onProfile` field so editing an existing list continues to work.

`SCOPUS_VIEW` optionally pins the Elsevier search view to `COMPLETE` or `STANDARD`.
Without it, `scopus-api.ts` tries `COMPLETE`, then `STANDARD`, then the upstream
default while the answer is a 400, 401, 403 or 406. Any other answer, a 5xx included,
ends the walk, and so does a refusal of the Worker's secret (`PROXY_AUTH_REQUIRED`), of the query
as sent (`INVALID_QUERY`) or of the Elsevier key (`AUTHENTICATION_ERROR`).
A pinned view is not retried with another view. Set it only on the Worker;
it does not enable Scopus discovery.

### Production Worker hostname

Production uses `https://api.papertok.app`. `workers_dev = false` disables the
native workers.dev hostname at deployment, and the frontend’s production
allowlist accepts only the custom domain. Local development can still use
localhost or 127.0.0.1. Verify the deployed frontend uses the custom domain
before publishing this setting; older bundles configured with the native host
would lose access to the API. The production bundle inspected on 25 October
2026 configures `https://api.papertok.app`.

## OpenAIRE

Project data comes from OpenAIRE's Graph API V3 (`https://api.openaire.eu/graph/v3`).
It replaces the Search API (`/search/projects`, `/search/publications`), whose
retirement OpenAIRE announced for 31 May 2026. `src/services/open-aire-records.ts`
builds the shared requests and validates the answers for the browser and the Worker.

| Caller | Request |
| --- | --- |
| Project search (browser) | `/projects` by `search`, `acronym` or `title` |
| Project page (browser), share pages (Worker) | `/projects?id=<OpenAIRE id>`, or `code=<grant code>&fundingShortName=<funder>` |
| Project badge on a card (browser) | `/research-products?pid=<DOI>&type=publication`, with the DOI bare and in lowercase as Graph stores it; when the DOI finds no publication, `originalId=oai:arXiv.org:<id without version>` |
| Project publications: Explorer and Following (browser), followed project lanes (Worker) | `/research-products` by `relProjectId=<OpenAIRE id>`, or `relProjectCode=<grant code>&relProjectFundingShortName=<funder>`, with `type=publication&sortBy=publicationDate DESC` |
| Project follows in the digest (Worker) | The same by `relProjectId`; a bare grant code is asked as `relProjectCode=<grant code>` alone |

- A grant code is not unique across funders, so a bare code is asked with the
  funder's short name wherever one is known: the project page, share pages, the
  Explorer list, Following and followed project lanes. The digest does not know
  it, because the Worker keeps no funder on a follow. A follow stored with a bare
  code therefore gets the publications of every funder that used it (100010 is an
  NHMRC, an SNSF and a UKRI grant). A follow stored with an OpenAIRE id names one
  project and is not affected. A publication's `projects[].funder` is the funder's
  full name; the card reads the short name (`EC`, not `European Commission`) from
  the publication's `isProducedBy` link.
- Unsorted, the first 30 of TAILOR's 1,428 publications were repository handles
  with no DOI or arXiv id; newest first, 28 of 30 had one (2026-10-23). Every
  project list is therefore sorted by publication date.
- Offset paging answers `400` once `page` × `pageSize` passes 10,000, so the
  Explorer's project list ends at page 333.
- Graph project records have no measures (citations, downloads, views) and no
  contract type. Those stay unknown: the project page has no citation stat. A
  `granted.currency` of `null` also stays unknown, and the project page and the
  project search rows then show the amount without a currency.
- An answer that is not a Graph list (`header.numFound` and `results`) is an
  error, not an empty project. The project page keeps the name its link carried,
  the Explorer list reports a load failure, a share page lookup fails instead of
  reporting a missing project, the digest records
  `EMAIL_SOURCE_OPENAIRE_INVALID_RESPONSE`, and a project lane fails its turn.
  The card shows no badge and keeps that failure, like a `429`, for 24 hours
  without asking again. It does not try the arXiv id after a failed DOI lookup,
  only after a DOI that Graph answered with no publication.

Every call is anonymous. OpenAIRE documents 60 requests an hour without a token
and 7,200 with a personal access token, but anonymous answers on 17, 23 and 25
October 2026 carried `x-ratelimit-limit: 7199`. Browser calls count against each
reader's address; share pages, the digest and project lanes leave from
Cloudflare's addresses. If the documented anonymous limit is enforced, a token
belongs in a Worker secret and covers only the Worker's calls. Deadlines cover the
response body: 10 seconds for browser lookups, 5 seconds for all of a project
search's requests together, 6 seconds for share pages, 5 seconds per digest
attempt with one retry after a `429`, a `5xx` or a network failure, and 10
seconds for a project lane.

## Public lookup caller limits

Public cache misses on `/arxiv`, `/oa`, `/institution-logo`, `/resources/figures`, `/resources/full-text`,
`/openalex/*` requests and `/share/*` lookups reuse the PDF relay’s
`CF-Connecting-IP` normalization and
`PDF_RATE_LIMIT_SECRET`. The caller is an IPv4 address or the /64 prefix of an IPv6
address (`normalizeCallerAddress` in `caller-quota.ts`): a network hands one subscriber at
least a /64, so counting each full IPv6 address gave one machine as many allowances as
addresses it used, on every route below (ENG-225). An IPv4-mapped IPv6 address counts as
its IPv4 address. The HMAC includes the route namespace and UTC minute (the UTC day, for
OpenAlex's daily allowances);
no raw address is sent to the quota ledger, analytics or logs. Configure that
existing secret before deploying these routes. Local requests need a test
`CF-Connecting-IP` header and a secret of at least 32 characters.

| Route | Per IP, per UTC minute | Shared protection |
| --- | --- | --- |
| `/arxiv` | 5 cache misses | The one-call-per-three-seconds beat, of which these requests take only every other seat (10 a minute, app-wide) |
| `/oa` | 120 cache misses | No shared quota; Unpaywall and Crossref deadlines still apply |
| `/institution-logo` | 60 cache misses | No shared quota; one 4 s deadline per icon |
| `/resources/figures` | 20 cache misses | The route's own 60/minute ceiling (`FIGURES_GLOBAL_MINUTE_LIMIT`) |
| `/resources/full-text` | 20 cache misses | The route's own 60/minute ceiling (`FULL_TEXT_GLOBAL_MINUTE_LIMIT`) |
| Billed `/openalex/*` | 300 units (30 searches or 300 lists), and 1,000 units per UTC day | Existing minute, daily and tier ceilings |
| `/openalex/*` lookups by id | 300 cache misses, and 3,000 per UTC day | None: a lookup costs no unit |
| `/share/*` | 20 uncached lookups | Existing 60/minute and 1,000/day lookup ceilings and provider budgets |
| `/mcp` | 30 tool calls, cache hits included; a request with an agent token is counted per account instead, and that account's write tools look up 60 papers and entities a minute, counted apart | The limits above of the routes its tools call (see [MCP server](#mcp-server)) |

OpenAlex and share attach the caller as the existing reservation’s second
subject (OpenAlex the caller's day as a third), so a refused caller spends no shared
quota. An OpenAlex lookup by id has no shared reservation: it takes a caller-only one,
day and minute together, in one of the lookups' 16 daily objects. Their minute-specific
and day-long identifiers expire with the daily ledgers’ three-day cleanup. arXiv, OA,
figures, full text and MCP each take a caller-only reservation, with cleanup
scheduled one minute after the window ends. arXiv gives that unit back when
pacing refuses a seat. Figures and full text take the caller's unit before
their minute ceiling: a caller past its 20 spends none of the 60, and a miss
the ceiling refuses gives the unit back. arXiv makes no call while the ledger
answers with errors (ENG-184); OA, figures, full text, OpenAlex and share do
not call their providers if the quota ledger is
unavailable. Missing caller identity or secret refuses lookup when a caller
reservation is required. A share refusal serves the generic page; other
refusals use `429 PROVIDER_RATE_LIMITED` with `Retry-After`.

Edge-cache hits and OpenAlex shared-cache hits reserve no
caller allowance. In-process paper harvesting uses its existing provider
budgets and pacing without a visitor IP. The public router cannot select those
harvest entry points, nor the agent entry points the MCP server calls. Test these paths with `node --test worker/index.test.ts
worker/open-access-route.test.ts worker/paper-feed.test.ts worker/paper-sources.test.ts`.

## MCP server

`POST /mcp` is a [Model Context Protocol](https://modelcontextprotocol.io)
server (ENG-91). A request without an `Authorization` header is public,
read-only and has no account: it lists and calls the three tools of phase 1.
Since those tools were published, what such a request sees changed is
`serverInfo.version` in the `initialize` answer, now `1.2.0`, the description
`tools/list` gives of `search_papers`' `limit`, and three answers: a `limit`
above 10 is read as 10 where it was `INVALID_ARGUMENTS` (whose text for a
`limit` that is no integer of 1 or more changed with it),
`get_paper` finds some arXiv preprints through OpenAlex that it answered with
arXiv's refusal, and a refusal of the 30 calls a minute carries a `message`
(all below). A request with an
agent token also gets the account tools its scopes allow: tools that read the
account, and tools that write to it for a token that asked for a write scope
(see [Agent tokens](#agent-tokens), [Account tools](#account-tools) and
[Account write tools](#account-write-tools)). `mcp-server.ts` implements the
Streamable HTTP transport without sessions or server-sent events: each POST
carries one JSON-RPC message and receives one `application/json` answer.
Notifications receive `202`; a message without a string `method` receives
`400` with `-32600`, as the server sends no requests a client could answer. GET
and every other method that reaches the handler receive `405`; the router
answers a CORS preflight (`OPTIONS`) itself, with `204`. Batches
receive `-32600`, and bodies above 16 KB receive `413`. It negotiates protocol
versions `2025-11-25` and `2025-06-18`. It does not speak `2025-03-26`, whose
transport requires batches (the two later versions dropped them): `initialize`
answers a client that asks for it with `2025-11-25`, and a request whose
`MCP-Protocol-Version` names it receives `400`. A request without the header,
`initialize` among them, is served; without sessions the server cannot tell
which version it was negotiated under, so it does not assume `2025-03-26` as
the transport suggests. A browser `Origin`
outside the allowlist receives `403`; remote clients send none. The official
SDK is not used, so the package lock is unchanged.

| Tool | Route asked in-process | Result |
| --- | --- | --- |
| `search_papers(query, sources?, since?, limit?)` | `/openalex/works?search=` filtered to the app's search types (`OPENALEX_SEARCH_TYPES`: articles, conference papers, reviews, preprints), and `/arxiv?search_query=all:"<query>"`, 10 results each whatever `limit` asks | Up to `limit` (default 5, at most 10; a larger `limit` is read as 10) papers merged with `PaperBuilder.deduplicate` (by DOI, arXiv id, or an identical title whose first authors can be one person: one surname with given names that agree, as "Ana Economist" and "Economist A" do and "Maria Garcia" and "Jose Garcia" do not; the `Unknown` the OpenAlex mappers write for a missing name is no name, and a title under 20 letters and digits, such as "Introduction", joins no two records whose DOIs differ unless one is arXiv's own) and ranked by title match with the app's `mergeRankedPapers`, plus the sources that refused or failed. A paper has OpenAlex's `openalex:W…` id when OpenAlex found it, else its arXiv id, and arXiv's categories when arXiv found it, else OpenAlex's concept names, or its topic names for a work without concepts. Unlike the app's search, which drops weak title matches when the query reads as a title, it keeps papers found only through their abstract |
| `get_paper(id)` | `/openalex/works/<id>` for a DOI, PubMed or OpenAlex id, as the app's paper page asks; `/arxiv?id_list=` for an arXiv id, and when the arXiv beat refuses the agent (about one try in two) or the arXiv relay fails, `/openalex/works?filter=locations.landing_page_url:` with the arXiv landing page, as the paper page falls back, and when that list does not hold the preprint `/openalex/works/doi:10.48550/arxiv.<id>`, one unbilled lookup by id: OpenAlex's filter leaves out some works whose record lists the landing page (arXiv:2503.13773 on 2026-11-28, which the lookup by DOI returned). A successful relay response with an unreadable feed or an Atom error entry returns `UPSTREAM_UNAVAILABLE` without an OpenAlex lookup | One paper from `formatOpenAlexWorkAsPaper` (as the paper page builds it) or `arxivRecordPaper`. An OpenAlex work keeps its `openalex:W…` id for OpenAlex, DOI and PMID lookups. Detail includes the source taxonomies available to the lookup (below). Successful fallback adds `fallback: { from: 'arxiv', to: 'openalex', code }` beside `paper`, where `code` is the arXiv error. The fallback returns the work only when its arXiv id is the one asked for, and otherwise arXiv's error; a valid arXiv listing without the paper is `NOT_FOUND` |
| `find_open_access(doi)` | `/oa` | `is_oa`, `oa_status`, best location, licence and up to 5 locations, with `omitted` counting the rest. It takes a DOI only: a paper known by its arXiv or OpenAlex id needs `get_paper` first for its DOI |

ENG-91's phase 1 also lists `get_citation_graph(id)` and `get_figures(arxiv_id)`.
The citation graph is an account tool: the browser's `/citation-graph` requires
a Firebase identity and charges each reader's share of the credential-backed
providers' minute allowance, so a caller without an account has no share to
charge. Figures are not offered yet. `/resources/figures` is public with a per-IP
allowance of 20 misses a minute, but it does not take the arXiv beat's seat:
each miss fetches arXiv's HTML rendering and ar5iv's at once. Offering it to
agents waits for a later phase (ENG-91).

Both paper tools include `taxonomySources` when they return categories, concepts or
topics. Its keys name those fields and its values are `arxiv` or `openalex`.
OpenAlex subjects retain their provider IDs. A search can return arXiv categories
alongside OpenAlex concepts and topics for the same paper. For ten minutes the
edge can reuse OpenAlex concepts and topics when the detail lookup returns
the same OpenAlex work ID. Cached arXiv categories require the same versionless
arXiv ID. DOI and PMID lookups use the IDs on the returned OpenAlex work.
Direct arXiv detail can therefore omit OpenAlex subjects seen in search, and
DOI detail can omit arXiv categories when OpenAlex supplies no arXiv ID.
A canonical arXiv DOI can identify the preprint for display and fallback matching.
Reading its cached categories requires an explicit arXiv ID or arXiv location
on the detail record. A DOI alone never authorizes cached enrichment.
Only taxonomy and its public paper identifiers enter this cache. A cache miss
or eviction leaves detail with the evidence from its own provider response.
The lookup makes the same provider requests either way.

The paper tools return the existing `Paper` shape without the provider's `raw` record,
the `summary` that repeats the abstract, the feed's internal fields (the
adapter's `provider` label among them) and `sourceType`, which
`mapOpenAlexWork` writes as `journal` for every work that is not a conference
paper, a repository preprint included. `get_paper` gives an OpenAlex work a
`journal` and `publisher` only when its primary source is a venue (a
`journal`, `conference` or `book series`), so a preprint on arXiv or SSRN,
the arXiv fallback's record included, names no repository as its journal, as
a search's record of it names none. They come with
bounded lists: 20 authors in a search and 100 in `get_paper` (about 7 KB), 10
institutions, 5 concepts, 5 names in `categories` (an OpenAlex record's concept
names, or its topic names when it has no concepts; an arXiv record's categories) and in `keywords` and `allCategories`
where they differ from it, and 3 topics. A search also cuts each abstract at the
last space within 1,500 characters and ends it with `…`; `get_paper` sends the
whole abstract (up to the 6,000 characters `usableOpenAlexAbstract` accepts). A
paper's `omitted` counts the entries each cut list left out and, for the
abstract, the characters (`{ abstract: 4300, authors: 1900 }`). A search then
sends its papers in rank order while they fit in 36,000 bytes of JSON and counts
the rest in the result's `omitted.papers`: ten papers of 2,000-author
collaborations with near-maximum abstracts come to five papers and about 33 KB. A field the source never gave stays
absent rather than carrying `PaperBuilder.create`'s default: no placeholder
abstract or title, no author name the OpenAlex mappers wrote for one OpenAlex
did not give (`Unknown`, `Unknown Author`: the author keeps its id, or is left
out when OpenAlex gave nothing of it), no `null` author field such as the
affiliation of an author without an institution, no empty list or string, no `referenceCount: 0` or `has*:
false` (no record a tool reads carries them), no `citationCount` unless
`citationCountKnown` is true, no `peerReviewed: false` on a preprint record,
whose `publicationStatus` already says preprint, and no `peerReviewed: true`
that rests on nothing but the DOI an arXiv record lists (`restsOnArxivDoi`).
An arXiv record that lists only arXiv's own DOI, a repository's or another
preprint server's (Zenodo, OSF, SSRN, bioRxiv, TechRxiv and the others
`arxivDoiSaysPublished` lists) keeps that DOI and stays a preprint, in the app
as in the tools. A client
reads a tool result up to a ceiling (Claude Code's default is about 25,000
tokens) and each result carries its payload as text and as structured content. Every public tool calls the existing route handler with the
caller's `CF-Connecting-IP`, so it uses the same argument validation, cache
keys, arXiv beat and per-IP miss limits as the browser (see
[Public lookup caller limits](#public-lookup-caller-limits)). ENG-91 puts
agents in the lowest budget tier, so the tools call the relays' agent entry
points:

- `handleAgentOpenAlex` bills every OpenAlex miss in the `exploration` tier: a
  search's ten units, and the one unit of each one-work list `get_paper` asks
  for, which a reader opening a paper spends in `essential`: the arXiv
  fallback, and the `filter=doi:` list for a DOI the relay cannot carry in its
  path (`doiPathId`). A lookup by id is a free entity lookup, counted against
  the caller's lookup allowances as a reader's is.
- `handleAgentArxiv` takes the beat's seat only for the current three-second
  period, never one ahead, and like any request from outside the Worker only a
  public (even) seat. Readers book seats up to four seconds ahead, so an agent
  never takes a seat a reader booked, and a search's own arXiv miss takes the
  seat of its period. An agent can still take the seat of a reader who
  arrives after it in the period's first two seconds: the next public seat is
  then more than four seconds away, so that reader is refused. An agent does
  not wait for its call to be spaced either: when the last arXiv call went out
  less than three seconds earlier, the lookup is refused. An
  odd period is never an agent's, so even on an idle Worker every agent arXiv
  miss in an odd period is refused: about half of uncached arXiv lookups,
  which a search lists under `unavailable` and `get_paper` answers from
  OpenAlex for one billed unit. That answer identifies OpenAlex as the fallback and keeps its
  `openalex:W…` id. Cached arXiv categories take precedence over OpenAlex names. A refused seat is
  `PROVIDER_RATE_LIMITED` with `retryAfterSeconds` counted to the start of the
  next public seat (1 to 6 seconds, rounded up), under `unavailable` in a
  search; `get_paper` then asks OpenAlex, and logs arXiv's refusal with
  `source: 'arxiv'` when OpenAlex has the paper.

Arguments are validated before any reservation; `sources` is read in any case
(`arXiv`, `OpenAlex`), and a DOI given as a `doi.org` link is percent-decoded
once (`https://doi.org/10.1234/a%3Fb` is `10.1234/a?b`), while a DOI given as
itself is read as written. Each `tools/call` then
reserves one unit of an MCP allowance of 30 calls per IP per UTC minute through
`reserveCallerMinute`; cache hits count too. A call with an agent token
reserves the unit against its account instead (`reserveAccountMinute`): 30
calls per account per UTC minute, from any address. A refusal, a missing
`PDF_RATE_LIMIT_SECRET` and a provider failure are tool results with
`isError: true` and a `code` (`PROVIDER_RATE_LIMITED` with
`retryAfterSeconds` and, for this allowance and for the write tools' lookups
([Account write tools](#account-write-tools)), a `message` that names the
allowance and says the same call can be sent again after that wait: the
routes' own refusals carry the code without one; `PROVIDER_QUOTA_NOT_CONFIGURED` for a missing secret or
ledger binding, `QUOTA_LEDGER_UNAVAILABLE` with `retryAfterSeconds` when the
ledger did not answer (logged as a 503), `NOT_FOUND`,
`INVALID_ARGUMENTS`, `UPSTREAM_RATE_LIMITED`, `UPSTREAM_TIMEOUT`,
`UPSTREAM_UNAVAILABLE`, and `SOURCES_UNAVAILABLE` when every searched source
failed, with `retryAfterSeconds` when every one was only rate limited), so the
client model can read them. An empty OpenAlex `results` array or an arXiv feed
with no entries is a successful empty search. Invalid JSON, a missing or
non-array `results` field, malformed XML, a missing feed root, non-whitespace
text directly inside the feed, or an arXiv API error entry marks that source
as `UPSTREAM_UNAVAILABLE`. A partial search returns the other source's
papers and lists the failed source under `unavailable`. If the arXiv relay
returns an unreadable feed or an Atom error entry, the tool reports
`UPSTREAM_UNAVAILABLE` without requesting an OpenAlex lookup.

A provider's `retry-after` becomes
`retryAfterSeconds` whether it gives seconds or an HTTP date in any of RFC
9110's three forms: a date already past is 1 second, a header that is neither
(`1.5`, `-5`, an ISO date) is 60 seconds, and a day is the most. An exception inside a tool call is
answered with `-32603` and the request's `id`, status 500. These answers are HTTP
200, so `callTool` writes the Workers Logs line itself for a rate limit or a 5xx-class
code, as `{route: '/mcp', tool, code, status}`, and reports the 5xx-class failures
to PostHog as the routes report theirs. A search writes that line for each
source that failed, with its `source`, whether or not the other source answered,
and none for `SOURCES_UNAVAILABLE` itself, so a search its sources only rate
limited is a 429 and never a server error. `get_paper` writes one with a
`source` for each failure its answer does not carry: arXiv's when the OpenAlex
fallback found the paper, OpenAlex's when the fallback failed and the answer is
arXiv's error. The server sends no search text, paper
id or other argument to logs or analytics.

To connect from Claude, add a custom connector with the URL
`https://api.papertok.app/mcp` in claude.ai (Settings, Connectors). In Claude
Code, run `claude mcp add --transport http papertok https://api.papertok.app/mcp`.
Neither sends a credential, so both get the three public tools. claude.ai calls
a custom connector from
Anthropic's servers rather than the reader's device, so its users share the
per-IP allowances of those addresses; Claude Code calls from the reader's own
address. Test with `node --test worker/mcp-server.test.ts worker/agent-token.test.ts`.

### Agent tokens

An agent that acts for a signed-in reader sends `Authorization: Bearer <agent
token>` on `/mcp`. `POST /mcp/token` exists so that a PaperTok client can ask
for that token with the reader's Firebase ID token and hand the agent only the
agent token; no client in this repository asks for one yet. Every signed-in
route accepts the ID token; `/mcp` alone accepts an agent token, and it accepts
no ID token.

`POST /mcp/token` (`agent-token.ts`) requires an `Origin` in the allowlist and
a Firebase ID token, which it checks with Identity Toolkit on every request
without the 60-second identity cache, because a token outlives that cache. The
body is optional: `{ "scopes": ["account:read", "lists:write"] }`, at most
1 KB. There are three scopes: `account:read` for the tools that read the
account, `lists:write` for `create_list` and `add_papers_to_list`, and
`feeds:write` for `create_feed`. An absent body, or one without `scopes`, asks
for `account:read` alone: a scope that writes is given only to a request that
names it, and a token carries exactly the scopes its request listed. The
answer is `{ token, expiresAt, scopes }` with `Cache-Control: no-store`;
`expiresAt` is an ISO date 30 minutes ahead.

Two allowances of the request-quota ledger bound the route, both per UTC
minute. One address can make 60 requests (`reserveCallerMinute`), signed in or
not; the unit is taken after the body is read and before Identity Toolkit is
asked, so a request past it costs no lookup. One account can then mint 20
tokens (`reserveAccountMinute`). A request without `CF-Connecting-IP` cannot be
counted and is answered `503`.

| Status | `code` | When |
| --- | --- | --- |
| 400 | `INVALID_BODY`, `INVALID_SCOPE` | The body is not a JSON object, or `scopes` is not a list of known scopes, each named once |
| 401 | `AUTH_REQUIRED` | No Firebase ID token, or one Identity Toolkit refuses. An agent token is refused here too |
| 403 | `ORIGIN_NOT_ALLOWED` | The `Origin` is missing or outside the allowlist |
| 204 | none | A CORS preflight (`OPTIONS`) from an allowed `Origin`, answered by the router |
| 405 | `METHOD_NOT_ALLOWED` | Any other method but POST |
| 413 | `PAYLOAD_TOO_LARGE` | A body above 1 KB |
| 429 | `AGENT_TOKEN_RATE_LIMITED` | The address's 60 requests or the account's 20 tokens of the minute are spent; `Retry-After` counts to the next minute |
| 502 | `AGENT_TOKEN_FAILED` | An error the route does not name; it is logged and reported |
| 503 | `AGENT_TOKEN_NOT_CONFIGURED` | `MCP_AGENT_TOKEN_SECRET` is missing or shorter than 32 characters; Identity Toolkit is not asked |
| 503 | `AUTH_NOT_CONFIGURED`, `AUTH_UNAVAILABLE` | `FIREBASE_WEB_API_KEY` is missing, or Identity Toolkit did not answer |
| 503 | `AGENT_TOKEN_QUOTA_NOT_CONFIGURED`, `QUOTA_LEDGER_UNAVAILABLE` | The ledger binding, `PDF_RATE_LIMIT_SECRET` or the request's `CF-Connecting-IP` is missing, or the ledger did not answer (with `Retry-After`) |

A token is `ptka1.<payload>.<signature>`, both parts base64url. The payload is
the JSON `{ uid, scopes, iat, exp }` with times in seconds. The signature is an
HMAC-SHA-256, keyed with `MCP_AGENT_TOKEN_SECRET`, of `papertok-agent-token:v1:`
followed by the payload part. Nothing is stored, so a token cannot be revoked
before it expires: signing out of PaperTok does not end it, and changing the
secret ends every token at once. `verifyAgentToken` refuses a token above 2,048
characters, another prefix, a signature that does not verify
(`crypto.subtle.verify`) or is not the one spelling of its bytes, a payload
that is not the JSON above, a scope outside the list and an `exp` that has
passed.

On `/mcp`, an `Authorization` header that is present must carry a valid agent
token. Any other value (an expired or changed token, a Firebase ID token,
another scheme, an empty header) is answered `401` with `WWW-Authenticate:
Bearer` and the JSON-RPC error `-32001`, whatever the message asks,
notifications included. The server never serves such a request as an anonymous
one. A Worker without the secret cannot check a signature, so it answers a
value shaped as an agent token (`ptka1`, three parts, at most 2,048 characters)
`503` with `-32002`; a value of any other shape is still `401`, since its
shape alone refuses it. With a valid token, `tools/list` adds the account tools
the token's scopes allow, and `initialize` words its instructions for those
scopes (`instructionsFor`): the opening says "Read-only" only for a token
without a write scope, the sentences that name the reading tools are sent only
with `account:read`, and a sentence about the write tools only with a write
scope. A request without a token gets the instructions it always got,
unchanged. Each `tools/call` is counted against the account. The subject of that
counter is an HMAC-SHA-256 of the namespace, the UTC minute and the Firebase
user ID, keyed with `PDF_RATE_LIMIT_SECRET`, so the ledger holds no user ID. A
tool's route still receives the caller's `CF-Connecting-IP`, so the routes'
per-address allowances count the address as before. An account tool called
without a token, or with a token that lacks its scope, is answered `-32602
Unknown tool`, as any name that is no tool.

Provision the secret as [Deployment](#deployment) shows, and keep it apart
from `PDF_RATE_LIMIT_SECRET`: one signs credentials, the other only keys
counters. A local Worker needs a disposable value of at least 32 characters in
`.dev.vars`. The Firebase emulators' tokens are refused by Identity Toolkit, so
`/mcp/token` cannot be exercised against them; the tests stub Identity
Toolkit's answer.

### Account tools

These five need the `account:read` scope and change nothing. They return each
paper by name: its identifiers, title, first authors and a date. Their sources
establish little more. A Semantic Scholar recommendation carries no review
status and often names a repository as its venue, an OpenCitations record has
only a work type to read a status from, and a saved copy holds what a card
showed. `get_paper` returns the paper itself.

| Tool | Asked | Result |
| --- | --- | --- |
| `find_similar_papers(id, limit?)` | `/related` in-process with the account, which answers from the cache the app's requests fill when both ask with the same identifier, and charges a miss to the account's share of the providers' minute. The cache key keeps the identifier's case: a tool sends a DOI lowercased and the app sends it as its record holds it, so a DOI with capitals has an entry for each. Semantic Scholar is asked by a publisher's DOI, else by arXiv id (it does not resolve arXiv's own DOIs); an OpenAlex or PubMed id is first looked up as `get_paper` looks it up, one unbilled OpenAlex work | Up to `limit` (default and most 10; a larger `limit` is read as 10) of Semantic Scholar's 20 recommendations in its order: `title`, up to 20 `authors` (names), `year`, `doi`, `arxivId` and an `id` for `get_paper` (the publisher's DOI, else the arXiv id) where the record has them. `omitted.papers` counts the recommendations past the limit and a paper's `omitted.authors` the names cut. No venue, review status, citation count, abstract or categories. A paper Semantic Scholar has not indexed is the error `PAPER_NOT_INDEXED`; one with neither a DOI nor an arXiv id is `INVALID_ARGUMENTS` |
| `get_citation_graph(id)` | `/citation-graph?doi=&limit=8` in-process with the account. The limit is the app's, so a tool and the app share one cache entry, and one set of billed OpenAlex calls (`exploration` tier), when they send the DOI in the same case; the key keeps the case, and a tool sends the DOI lowercased. An arXiv id is asked as arXiv's own DOI (`10.48550/arxiv.<id>`), and an OpenAlex or PubMed id is looked up for the work's DOI first | `references` and `citations`, up to 8 each: `id` (a DOI or `openalex:W…`), `title`, up to 5 `authors` (names; `omitted.authors` counts the names cut, of at most 20 the route keeps), `year`, `doi`, and `citationCount` where the route knows it. `counts` relays how many papers of each relation the sources list and `omitted` how many of those are not returned. `source`, `partial` and `degraded` are the route's: `degraded: true` means a source failed and the lists and counts can be short |
| `list_my_lists()` | One Firestore query of `users/{uid}/lists` for 51 documents, and a count when there are more | Up to 50 lists in document-id order: `id`, `name`, `paperCount`, `public` (true only when the Worker has set `publicShareId`) `updatedAt` when the list records it, and `url`, `https://papertok.app/lists/<id>`, which opens for that account only. `omitted.lists` counts the rest |
| `get_list(listId)` | `users/{uid}/lists/{listId}`, then one `batchGet` of the first 100 `paperIds` in `users/{uid}/savedPapers` | The list as above with `papers` in its order, up to 100 and inside 36,000 bytes of JSON; `omitted.papers` counts the rest. A paper has its PaperTok `id` and, from its saved copy, `title`, up to 5 `authors` (of at most 20 a copy keeps), `published`, `doi` and `arxivId`. A paper without a saved copy is `{ id, metadata: "unavailable" }`. An entry of `paperIds` that is not a usable document name (not text, empty, `.`, `..`, a name Firestore reserves (`__…__`) or above 500 characters) is not counted or returned. A `listId` of that kind is `INVALID_ARGUMENTS`, and a list that does not exist under this account is `NOT_FOUND` |
| `list_my_feeds()` | `users/{uid}/settings/customFeeds`, read through `parseCustomFeeds` as the app reads it | At most 8 feeds: `id`, `name`, `order` (`newest` or `best`), up to 20 `ingredients` (`area` and `category` by taxonomy id, `topic`, `author` and `journal` by OpenAlex id with `label`, `keyword` with `query`) and `url`, `https://papertok.app/feeds/<id>`, which opens for that account only. An account without the document has no feeds |

The `uid` of every Firestore path is the one in the agent token. No argument,
header or URL parameter names an account, and each tool refuses unknown
arguments. The three tools that read Firestore are not cached: nothing is
written to `caches.default`, and each call reads the documents again. One call
reads at most 101 documents (`get_list`), so an account's 30 calls a minute
read at most 3,030. Without the Firestore service account they fail with
`ACCOUNT_DATA_NOT_CONFIGURED`, logged as a 503; a Firestore or token-exchange
failure is `UPSTREAM_UNAVAILABLE`. `find_similar_papers` retries a short
Semantic Scholar or pacing refusal at most twice within an eleven-second
budget, using the existing provider and account allowances on every attempt.
It shares the HTTP route's two-second wait when Semantic Scholar sends no
`Retry-After`; an explicit provider wait is preserved. Waits over three seconds
and exhausted retries remain `UPSTREAM_RATE_LIMITED` or `PROVIDER_RATE_LIMITED`
with `retryAfterSeconds`. An outage remains `UPSTREAM_UNAVAILABLE` or
`UPSTREAM_TIMEOUT`; invalid credentials and configuration failures are not
retried. An account past its share of the providers' minute gets the routes'
`PROVIDER_RATE_LIMITED` from either tool.

### Account write tools

Three tools write to the account, each for a token that asked for its scope by
name. The caller is an AI agent, and text inside a paper may have steered it,
so the tools make private lists and custom feeds and add papers to private
lists, and nothing else: none publishes, deletes, renames, reorders or removes
a paper, and every call is bounded per UTC day. Their annotations say
`readOnlyHint: false`, `destructiveHint: false` and `openWorldHint: false`;
`idempotentHint` is true only for `add_papers_to_list`.

| Tool | Scope | Writes | Result |
| --- | --- | --- | --- |
| `create_list(name, paperIds?, requestId?)` | `lists:write` | `users/{uid}/lists/list_<24 hex>` and a copy of each paper in `users/{uid}/savedPapers`, in one commit | `{ list: { id, name, paperCount, public: false, url }, added: [{ id, title? }], notAdded: [{ id, code }] }`. `name` is 1 to 80 characters after whitespace is collapsed (`MAX_LIST_NAME_LENGTH`, which the app's name field uses too); `paperIds` at most 25. When ids were given and none could be added, nothing is created: `NO_PAPERS_ADDED` with `notAdded` |
| `add_papers_to_list(listId, paperIds)` | `lists:write` | `paperIds` and `updatedAt` of the list, and the new copies, in one commit pinned to the version of the list it read | `{ list, added, notAdded }`. 1 to 25 `paperIds`, appended in order without duplicates. A list that does not exist under this account is `NOT_FOUND`; one with `publicShareId` is `LIST_IS_PUBLIC`, because the app keeps a published list's public copy in step and this write would leave it behind. A list holds 500 papers (`MAX_LIST_PAPER_IDS`): a list already full is `LIST_FULL` with `limit`, and papers that do not fit are `notAdded` with `LIST_FULL`. A paper the list holds is `ALREADY_IN_LIST`, so the same call again is a success that writes nothing. When nothing is added and nothing was already there: `NO_PAPERS_ADDED`. A list that changed between the read and the write is read again, once; a second change is `LIST_CHANGED` |
| `create_feed(name, order?, fromPaperId \| ingredients, include?, requestId?)` | `feeds:write` | `feeds` and `updatedAt` of `users/{uid}/settings/customFeeds`, in a Firestore transaction on that document | `{ feed: { id, name, order, ingredients, url }, notAdded }`. `order` is `newest` (the default, as in the app) or `best`. See below |

**Papers.** Each id is read as `get_paper` reads it and looked up through the
same code (`paperOf`): the same relays, agent tier, arXiv pacing and
per-address allowances. At most four lookups run at once, and all of a call's
lookups share a 20-second deadline. A paper is filed under the id of the
record found, which is how the app keys it: the arXiv id of an arXiv record,
`openalex:W…` of an OpenAlex one. A paper asked for by arXiv id that OpenAlex
answered, because the arXiv beat refused the agent, is filed under the arXiv
id asked for, as the feed files that preprint. The same id names the saved
copy (`encodeFirestoreDocId`) and goes into `paperIds`. The copy is what
`buildSavedPaperPayload` makes of the tool's own paper record, the function
the app's save uses, so it holds only keys `firestore.rules` accepts and omits
what the record lacks; it has no `savedAt`, which stamps the reader's own
save. The record is `get_paper`'s without the cut of its categories to five
(`COPY_BOUNDS`): the copy keeps up to the 20 the app's own save keeps
(`storedClassification`), because the app does not ask again for a copy it
holds. A copy filed under an arXiv id that OpenAlex answered for has
`primaryCategory: ''` and no `categories`, the app's way of storing an unknown
classification: OpenAlex's subject names are not the preprint's arXiv
categories. It keeps arXiv's own when a search left them at the edge, and
OpenAlex's `primaryTopic` either way. A copy the account already holds is left
as it is. The app deletes no `savedPapers` document, so a copy outlives its
list until the account is deleted (`account-deletion.ts`). `notAdded` codes:
`INVALID_ID` (not an identifier), `DUPLICATE` (named twice, or two identifiers
of one paper), `LOOKUP_TIMEOUT`, and the lookup's own code (`NOT_FOUND`,
`PROVIDER_RATE_LIMITED` or `UPSTREAM_RATE_LIMITED` with `retryAfterSeconds`,
`UPSTREAM_UNAVAILABLE`, `UPSTREAM_TIMEOUT`).

The app's ids are not one scheme, so a paper filed here can be the same work
as a card the app keys otherwise: the paper page builds an OpenAlex work with
the bare id `W…` (`formatOpenAlexWorkAsPaper`), and the feed keys a paper a
specialist source listed by that source's id (`biorxiv:…`, `inspire:…`,
`crossref:…`). The list still opens the right paper, since its page is found
by the copy's DOI or arXiv id, but the save window of such a card does not
show the list as holding it.

**What the tools leave out.** The app's own save also writes the interaction
record (`users/{uid}/interactions`), counts the save in the interaction
profile the feed ranks by, and sends a `save_change` event. The tools write
none of these: an agent filing a paper is not the reader's signal. So a paper
an agent added is in its list and has a copy, but its card's Save control is
not lit, since that reads the interactions, and the paper does not move the
recommendations.

**The list document** is the one the app's "New list" writes: `id`, `name`,
`emoji` (`Folder`, the form's default), `paperIds`, `createdAt` as an ISO
string and `updatedAt` as a timestamp. It has no `color` (the app paints a
list without one by its id) and never `publicShareId`, `onProfile` or
`publicSyncedAt`. The rules accept only a fixed key list on update, so a
field outside it would refuse every later edit by the owner.

**`create_feed`.** With `fromPaperId` the Worker reads the paper's OpenAlex
work (an arXiv id as arXiv's own DOI, one unbilled lookup) and builds the
ingredients itself: its topics by their OpenAlex ids and names, the primary
one first, at most 3, and with `include: ["topics", "authors"]` its first 3
authors. No keyword is generated. With `ingredients`, each is validated by
`parseFeedIngredient`; a `topic`, `author` or `journal` is then looked up on
OpenAlex through the agent-tier relay (`/topics`, `/concepts` for a `C…` id,
`/authors`, `/sources`, with `select=id,display_name`, unbilled), at most 10 a
call, and stored with OpenAlex's name. A `label` the caller sent is never
stored. `notAdded` entries carry `index` (the place in `ingredients`) or the
`ingredient`, and a code: `INVALID_INGREDIENT`, `TOO_MANY_LOOKUPS`,
`LOOKUP_TIMEOUT`, `ENTITY_NOT_CONFIRMED` (OpenAlex answered with another id or
no usable name), the lookup's own code, or the limit `ingredientProblem`
names (`DUPLICATE`, `FEED_FULL`, `JOURNALS_FULL`, `ENTITIES_FULL`,
`KEYWORDS_FULL`). With no ingredient left: `NO_FEED_INGREDIENTS`. The
transaction reads the document through `parseCustomFeeds`, checks the eight
feeds (`FEED_LIMIT_REACHED` with `limit`), the name (`FEED_NAME_TAKEN`) and
the account's ceilings against it, adds the feed with `withFeedAdded` and
writes `{ feeds, updatedAt }` only when the app would read the list back
unaltered, as `changeCustomFeeds` does. A transaction that loses to another
write runs once more; a second loss is `FEEDS_CHANGED`. A new feed asks the
providers for nothing by itself. When the reader opens it, the app's
`/store/papers` request names its authors, topics, journals and keywords as
follows, which are written to `followed_lanes` and harvested within the
allowances described under [Paper store](#paper-store): 50 lanes a reader a
day, a keyword counting as three.

**`requestId`** (8 to 64 of `A-Z a-z 0-9 _ -`) makes a create repeatable: the
document id is the start of the SHA-256 of the account, the kind and the
`requestId`, so the same call names the same list or feed. A list is created
with a must-not-exist precondition. The first call with a `requestId` wins: a
later call with it returns the list or feed the first one made, with
`existing: true` and without `added` or `notAdded`, changes nothing and spends
nothing, whatever its other arguments ask for. The arguments are not compared,
so a caller that reuses a `requestId` for a different call reads that from
`existing: true` and the returned name, `paperCount` or ingredients. Without a
`requestId` the id is random.

**Limits.** A call of a write tool counts once against the account's 30 calls
a minute, as every call does. Each paper or OpenAlex entity it looks up counts
against a minute of its own: 60 lookups per account per UTC minute, for the
three tools together (`MCP_LOOKUP_MINUTE`; ledger namespace `mcp-lookups`,
with a subject derived as the calls' counter's is, by `reserveAccountMinute`).
A call's lookups are reserved whole
before the first is asked, so a `create_list` with 25 papers and an
`add_papers_to_list` with 25 more, a list of 50, fit in one minute and leave
10. A call the minute cannot hold is `PROVIDER_RATE_LIMITED` before any
lookup, with `limit`, `remaining` (the lookups a smaller call could still make
this minute) and a `message` that names the 60, says that nothing was written
and that the same call can be sent again after `retryAfterSeconds`; it stays
counted as a call, none of its lookups are counted, and the day's units it
had reserved (below) are given back. Before this rule a lookup was one more of
the 30 calls, so a call with 25 papers cost 26 and a list of 50 took two
minutes, in which the calls that found the papers counted too; Nicolás
authorized the separate count on 2026-11-28. An account can now make the
providers answer 60 lookups and 30 calls in a minute, where it could make 30
in all. A lookup of an arXiv id can be three requests: arXiv, one billed
OpenAlex list when arXiv's pacing refuses it, and the unbilled work by DOI.
The daily counts below are of what was written, not of what was looked up: a
paper that is not added is given back to the day, so lookups that find nothing
are bounded by this minute and by the addresses' allowances alone. Each lookup
still goes out with the caller's address, through
`paperOf` or the agent-tier relay, so the per-address allowances bound it as
they bound `get_paper`'s (300 lookups by id a minute and 3,000 a day, 300
billed units a minute and 1,000 a day, 5 arXiv misses a minute: see
[Public lookup caller limits](#public-lookup-caller-limits)); an account that
calls from several addresses has an allowance at each, as it had. Per
account and UTC day, in the request-quota ledger (`reserveAccountDay`):

| Counted | A day | Code |
| --- | --- | --- |
| Lists created | 20 | `LISTS_DAILY_LIMIT` |
| Feeds created | 20 | `FEEDS_DAILY_LIMIT` |
| Papers added, by either list tool | 200 | `PAPERS_DAILY_LIMIT` |

A refusal carries `limit`, `remaining` and `retryAfterSeconds` (to the next
UTC midnight). The units are reserved before any lookup or write: one list or
feed, and one paper for each id that could be looked up. A call gives back
what it did not write (`releaseRequestQuota`): the papers it did not add, and
everything when nothing was written. A request for more papers than are left
is refused whole, with `remaining` saying how many would fit. Arguments are
checked before anything is reserved, read or asked, and unknown arguments are
refused, so no argument sets an account, an emoji, a colour or a public flag.
A commit Firestore refuses is `UPSTREAM_UNAVAILABLE`. Every id that becomes a
document name is checked first: a `listId` or paper id that is empty, `.`,
`..` or a name Firestore reserves (`__…__`) is refused as an argument or left
out, not sent to Firestore.

## Author portraits

`GET /author-portrait?authorId=A…` or `?orcid=0000-…` returns
`{ portrait, status, reason? }` (`worker/author-portrait.ts`). An OpenAlex
author URL or an `https://orcid.org/` URL is normalized to its identifier, and
an ORCID iD must have a valid check digit. When both identifiers are supplied,
OpenAlex must give that author the same iD; a conflict is
`400 AUTHOR_PORTRAIT_IDENTITY_MISMATCH`. Any other query parameter, a repeated
parameter or a value that is not an identifier is `400`. An `authorId` is
looked up through the existing `/openalex` relay, with its caches and limits.
A request whose `Origin` is not an allowed origin is `403`, and only `GET` is
answered.

`status` is `found`, `not-found`, `not-configured` or `unavailable`. Only `found`
carries a portrait, with `imageUrl`, `source`, `sourceUrl`, `credit`,
`usageBasis`, `identityEvidence`, `checkedAt`, `width` and `height`, plus
`licenseUrl` for an image found on a profile. A `not-found` or `unavailable`
answer carries a fixed `reason`, such as `permission-unknown` or
`avatar-unconfirmed`, and no image URL or detail of a rejected profile.
`source` is `author`, `institutional`, `personal` or `github`. A photo the
author uploaded (below) is looked up first, before the external discovery
cache and whether or not external discovery is configured. It has
`source: author`, `usageBasis: author-permission` and
`identityEvidence: authenticated-orcid`.

External discovery runs only when `AUTHOR_PORTRAIT_ORCID_MODE` is set. With no
allowed hosts it still reads the ORCID record and a linked GitHub account, but
fetches no profile page, so it finds nothing. `wrangler.toml` sets
`public-noncommercial`, recorded there as chosen after Nicolas confirmed on
2026-12-01 that PaperTok has no revenue, and four hosts: `strdb.s.isct.ac.jp`,
`cris.maastrichtuniversity.nl`, `egonw.github.io` and
`chem-bla-ics.linkedchemistry.info`. An allowed host still has to pass the
identity and licence checks below.

| Setting | Meaning |
| --- | --- |
| `AUTHOR_PORTRAIT_ORCID_MODE=public-noncommercial` | Reads `/v3.0/<iD>/person`, and the activity sections it needs, from `pub.orcid.org` without a token. Use it only while PaperTok qualifies under ORCID's public API terms. |
| `AUTHOR_PORTRAIT_ORCID_MODE=member` | Reads the same sections from `api.orcid.org` with `AUTHOR_PORTRAIT_ORCID_TOKEN`. Without the token, external discovery is off. |
| `AUTHOR_PORTRAIT_ORCID_TOKEN` | Secret for member mode, sent as a bearer token only to `api.orcid.org`. The sign-in client's `ORCID_CLIENT_SECRET` is not this token. |
| `AUTHOR_PORTRAIT_ALLOWED_HOSTS` | Comma-separated exact hostnames whose profile pages and images may be fetched; the first 20 valid ones are used. A subdomain is not covered by its parent. Empty means no institutional or personal page is fetched. |

[ORCID's public API terms](https://info.orcid.org/public-client-terms-of-service/)
restrict use in revenue-generating products, and a public record grants no
rights to the photographs it links to. Member mode needs an ORCID membership
agreement, which nothing here obtains. These settings are separate from
`ORCID_ENVIRONMENT` and the sign-in flow; portraits always use the production
registry.

The resolver reads the record's public `/person` section for the researcher
URLs. It inspects at most three declared profiles on allowed hosts, which can
include the website of a GitHub account the record links to. There is no search
by name and no endpoint that fetches a caller's URL. A profile page must contain
a JSON-LD `Person` that names the exact iD in `@id`, `sameAs` or `identifier`,
as `https://orcid.org/<iD>` or the bare iD; a portrait found this way has
`identityEvidence: orcid`. A page that names no iD or another one is refused
(`identity-unverified`), even when it has the record's name, affiliation and
works: the owner of a record writes those, so they do not show that the page is
about the same person. A portrait that passes every check below has
`source: institutional` when the page's `Person` lists an affiliation with a URL
on the page's own host and a ROR id the record also lists. Only for such an
affiliation does the resolver read `/employments`, and `/educations` when
`/employments` has no match. The photo must be that person's `ImageObject`, with a
caption that contains their name and says portrait, headshot, photograph or
"photo of". The licence must be on the image itself: CC BY or CC BY-SA 2.0, 2.5,
3.0 or 4.0, or CC0 1.0, with a credit. The answer keeps that licence and credit
for display.

GitHub's API is asked, without a token, only about the first GitHub profile
the ORCID record links to, and only a user account counts. Its `avatar_url` counts only when an allowed
profile page names that exact image as the author's portrait, with a licence
as above. Identicon and default avatars are refused.

Profile and image requests use HTTPS on a hostname with a dot. They refuse
credentials, an explicit port, IPv4 and IPv6 literals, hostnames ending in a
dot and the suffixes `localhost`, `local`, `internal`, `test`, `invalid`,
`example`, `home` and `lan`. A redirect must stay on the same host, at most two
per resource. ORCID and GitHub's API are fixed hosts, and a GitHub avatar must
be on `avatars.githubusercontent.com` or `github.com`. Hostnames are not
resolved or pinned before the request, so the host list is what keeps the
Worker from fetching arbitrary addresses.

A metadata request has 12 seconds in total. It makes at most 12 requests to
ORCID, GitHub and profile hosts, redirects included, each with 4 seconds and
no retry. JSON and HTML bodies are cut off at 512,000 bytes and images at
2,000,000. An image must be PNG, JPEG or non-animated WebP, match its
`Content-Type`, and measure 32 to 4,096 pixels a side and at most 16 million
pixels. PNG chunk checksums are verified and trailing bytes are refused. The
Worker reads only the container; the browser decodes the pixels.

Each request that misses the edge cache and runs external discovery reserves
in the request quota ledger: 20 per caller per UTC minute, 100 app-wide per
minute and 1,000 app-wide per UTC day. The caller is the keyed
`cf-connecting-ip` (an IPv6 address counts by its /64). The daily counters
expire one minute after UTC midnight. A missing `PDF_RATE_LIMIT_SECRET` or
ledger is `503 PROVIDER_QUOTA_NOT_CONFIGURED`; a spent allowance is
`429 PROVIDER_RATE_LIMITED` with `Retry-After: 60`. A 429 from ORCID, GitHub
or a profile host keeps its own `Retry-After`. When uploads are configured,
a request that misses the edge copy of the uploaded-photo lookup (below)
reserves 60 per caller and 600 app-wide per minute before reading Firestore.

The edge caches a found portrait for a day, a miss for an hour and an
`unavailable` answer for two minutes, keyed by iD, mode, host list and resolver
version. When uploads are configured, the edge also keeps the uploaded-photo
answer for 60 seconds, under its own key, and the browser gets
`Cache-Control: no-store`. After an upload, a replacement or a removal the
metadata answer can therefore be up to a minute old in each Cloudflare
location. The photo route is not cached, so a removed image stops being served
at once, and for that minute the answer can still say `found` with an `imageUrl`
that answers `404`: the removed photo's, or the replaced one's, since its `v` is
no longer the current version. A client must treat a photo that fails to load
as no photo. A refused
allowance is not cached. When the Firestore read of that lookup fails, the
failure is not cached either: external discovery answers if it is configured,
and otherwise the request is `502 AUTHOR_PORTRAIT_UNAVAILABLE`. ORCID refusing the request, or a malformed `/person`
answer, is an error, not a missing portrait.

### Author-provided photos

`worker/author-portrait-upload.ts` owns these routes.
`POST /author-portrait/photo?orcid=<iD>&permission=author-permission` takes a
PNG or JPEG body. An optional `authorId=A…` must resolve to the same iD through
OpenAlex. The request needs an allowed `Origin`, a Firebase ID token checked
without the identity cache, and an account whose `users/{uid}.orcid` is that
iD on `orcid.org`. `permission=author-permission` is required and is stored
with the claim as the author's permission to publish the photo. The image must
be square, 64 to 512 pixels a side and at most 262,144 bytes. The Worker drops
optional PNG chunks other than `tRNS`, `sRGB`, `gAMA`, `cHRM` and `pHYs`, and
JPEG comment segments and `APP` segments (EXIF, text, colour profiles) other
than Adobe's `APP14` colour-transform marker (identifier `Adobe` and 7 bytes of
flags, nothing longer), before storing it. Two accounts can connect the same iD. Another account cannot replace or
remove a photo while its owner still holds the ORCID connection it was
published under (`409 PORTRAIT_ALREADY_CLAIMED`). Once the owner has lost that
connection (the account is gone, connected another iD or connected again), the
photo is no longer served, and an upload or removal by an account holding the
iD first revokes it as described below. If its owner publishes it again
meanwhile, the photo is kept: the upload answers `409 PORTRAIT_CHANGED`, and the
removal still answers for the caller's own photo. `DELETE /author-portrait/photo?orcid=<iD>`
removes the signed-in account's photo, and
`GET /author-portrait/ownership?orcid=<iD>` answers
`{ eligible, owned, orcid, reason? }` for the signed-in account, with
`reason: already-claimed` only for a photo whose owner still holds its connection.

`GET /author-portrait/photo?orcid=<iD>&v=<version>` serves the image to anyone.
A request with an `Origin` must use an allowed one. `v` is optional; when given
it must be the current version. Each read checks that the claim is active and
that its owner still holds the same ORCID connection. Image responses carry
`Cache-Control: no-store`. Public metadata never contains the Firebase user ID
or the storage key.

Each of these requests has 15 seconds, including reading the body and R2.
Before verifying identity or reading Firestore, each reserves a per-minute
allowance: 60 per caller and 600 app-wide for upload and ownership requests,
30 and 300 for removal, 120 and 1,200 for public image reads. An upload then
reserves one of 10 per account and 1,000 app-wide per UTC day. A missing ledger
or caller secret is `503`.

Ownership is kept in `authorPortraits/{orcid}` and `users/{uid}/orcid/portrait`,
and storage still in progress in `authorPortraitUploads/{version}`. The
Firestore rules give clients no access to any of the three. Images are stored
in the `AUTHOR_PORTRAITS` R2 bucket, `papertok-author-portraits`, under random
keys; create it with `npx wrangler r2 bucket create papertok-author-portraits`
before the first deploy that binds it. Without the bucket or the Firestore
service account, uploads answer `503 AUTHOR_PORTRAIT_NOT_CONFIGURED` and
metadata requests skip uploaded photos.

`POST /orcid/disconnect`, a completed connection that replaces an earlier one,
an upload for a different iD, and account deletion each revoke the account's
photo. Revocation first marks the claim inactive, then deletes the image and
previous image from R2, then deletes the claim and pointer. If R2 fails, the
inactive claim and pointer remain and the next attempt finishes. Uploads and
public reads check the connection date, so an upload begun under an older
connection cannot publish.

An upload writes its `authorPortraitUploads` record before R2 receives bytes,
and the commit that publishes the claim deletes that record. Cleanup marks a
record revoked before deleting its image, so an upload still in flight cannot
publish afterwards. When the minute cron fires on a minute that is a multiple
of ten, it takes at most 20 records past their `cleanupAfter` and moves
each one 10 minutes later before working on it. A slice that fails reaches the
Worker's error report, and a slice that defers records logs how many. Once its image is no longer a
published claim's, a record loses its account ID, iD and connection date. When
the image is not in R2 but its write may still land, the record keeps only the
random key and is retried a day later. These records can outlive account
deletion; they do not make an image public.

## Desktop releases and Preview access

`worker/desktop-releases.ts` serves the public Stable desktop update feed and
the private developer routes used by `PaperTok Preview`.

- **Public Stable feed (unauthenticated, cached 60 s, isolated from web `v*` tags):**
  - `GET /desktop/stable/latest` redirects to the latest `desktop-v*` GitHub Release.
  - `GET /desktop/stable/manifest/:platform` (`mac`, `mac-sig`, `win`, `linux`, `linux-arm64`) returns the manifest or macOS Ed25519 signature byte-for-byte from the latest `desktop-v*` release.
  - `GET /desktop/stable/download/:asset` validates the asset filename and redirects to the GitHub Release download URL.
- **Developer and Preview routes (`Cache-Control: no-store`, Firebase ID token verified with `allowCache: false`; empty lists authorize nobody):**
  - `GET /desktop/developer/status` confirms whether the signed-in account (`DESKTOP_DEVELOPER_UIDS` or `DESKTOP_PREVIEW_TESTER_UIDS`) may open `PaperTok Preview` and returns `canPublishReleases: true` only for `DESKTOP_DEVELOPER_UIDS`.
  - `GET /desktop/developer/overview` (`DESKTOP_DEVELOPER_UIDS` only) queries GitHub using `GITHUB_DESKTOP_TOKEN` and returns the latest and recent Stable releases, recent Preview builds, pending PRs and commits on `main`, `main` CI status, active and recent `desktop-release.yml` runs, and the last dispatch record.
  - `POST /desktop/developer/releases/dispatch` (`DESKTOP_DEVELOPER_UIDS` only) validates SemVer, `confirmVersion === version`, release notes, an optional `headSha` match against `heads/main` (`409 main_advanced` when `main` moved), and a KV lock (`NOTIFICATION_STORE`), then dispatches `.github/workflows/desktop-release.yml` for `channel: stable`.
  - `GET /desktop/preview/manifest/:platform` (`mac`, `mac-sig`, `win`, `linux`) and `GET /desktop/preview/download/:asset` (`DESKTOP_DEVELOPER_UIDS` or `DESKTOP_PREVIEW_TESTER_UIDS`) serve Preview manifests and installers from `DESKTOP_PREVIEW_BUCKET` (when bound) or the private `GITHUB_PREVIEW_REPO` (`mugar123/papertok-preview-releases`, tag `desktop-preview`) without exposing `GITHUB_DESKTOP_TOKEN` or signed upstream URLs.

Required and optional Worker secrets for Preview and developer releases:
- `DESKTOP_DEVELOPER_UIDS`: comma-separated Firebase UIDs allowed to use `PaperTok Preview`, view the **Releases** dashboard, and dispatch public releases.
- `DESKTOP_PREVIEW_TESTER_UIDS` (optional): comma-separated Firebase UIDs for beta testers allowed to use `PaperTok Preview` and receive private Preview updates without access to `/desktop/developer/overview`, `/desktop/developer/releases/dispatch`, or the **Releases** UI. Deploy the Worker before populating `DESKTOP_PREVIEW_TESTER_UIDS` and before shipping a Preview build that uses `canPublishReleases`.
- `GITHUB_DESKTOP_TOKEN`: fine-grained GitHub token with `Contents: Read`, `Pull requests: Read`, and `Actions: Read & Write` on `GITHUB_DESKTOP_REPO` (default `mugar123/papertok`), plus `Contents: Read` on `GITHUB_PREVIEW_REPO` (default `mugar123/papertok-preview-releases`).
