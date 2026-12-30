# Contributing to PaperTok

Thanks for helping improve PaperTok. The project is evolving quickly, so focused changes with
clear verification are easiest to review.

## Local Setup

```bash
git clone https://github.com/mugar123/papertok.git
cd papertok
npm ci
cp .env.example .env.local
npm run dev
```

Firebase values are required for authenticated flows. Protected scientific-provider, AI, and
email credentials belong in Cloudflare Worker secrets and must never be added to `.env.local`
as `VITE_*` values.

## Branches that need no web preview

For changes limited to tests, documentation or Worker code, you can name the
branch `<author-name>/no-web-preview-<feature>`, for example
`nicolas/no-web-preview-worker-tests`. Use a regular branch name if you need a
web preview or the change could affect the web build.

[Vercel counts builds canceled by the Ignored Build Step](https://vercel.com/docs/builds/managing-builds)
against the deployment limit. The [branch rule](vercel.json) prevents Vercel
from creating that deployment. It matches the branch name alone, so if the
work grows to include web changes, move it to a regular branch before review.
GitHub checks still run. Merges to `main` still trigger the usual deployment.

## Before Opening a Pull Request

```bash
npm run check
```

This runs the secret scan, ESLint (with type-aware rules), knip, TypeScript checks, Node
tests, Vite build and Worker dry-run. Run `npm run test:rules` separately with Java and
firebase-tools as described in [`tests/README.md`](tests/README.md). CI runs the same
commands; a pull request also needs Documentation, Verification and Review sections
filled in as described in [documentation maintenance](#documentation-maintenance)
and `.github/workflows/pr-body.yml`. A pull request that changes `firestore.rules`
or `firestore.indexes.json` also needs its deploy line in `## Production`, as
described in [Firestore rules and indexes](#firestore-rules-and-indexes).

On macOS, full checks in the same Git clone run one at a time. If an
agent is already checking another worktree, leave your check queued.
Starting it again just adds another run. Each worktree runs all the steps
and gets its own result, even if the previous check failed.

The Mac uses `lockf` on a file in the shared Git directory. The file stays
there between runs. Its presence does not mean a check is active. Separate
clones, focused tests and individual commands such as `npm run lint` can
still overlap. Linux and Windows run the steps without the queue.

ESLint and knip findings are fixed, not recorded or suppressed. A disable directive is only
for a constraint a dependency or platform imposes, on one line, with its reason after `--`.
knip reports unused files, exports and dependencies; `knip.jsonc` lists the entry points it
cannot discover and the reason for each.

The check also runs on Windows, in PowerShell or cmd. `.gitattributes` checks text files out
with LF, which some fixture tests expect. A working tree checked out before that file existed
keeps its CRLF files, and so can one that later checks out an older branch; each worktree has
its own. If `git ls-files --eol` lists any `w/crlf` file, refresh the working tree you are in.
`git reset --hard` discards uncommitted changes, so commit or stash them first:

```bash
git rm -r --cached -q .
git reset --hard
```

Also verify the affected workflow manually when the change involves navigation, animations,
loading states, authentication, or responsive layout.

### Native editor verification

Follow [Build PaperTok Preview](README.md#build-papertok-preview) for the Mac
toolchain and app commands. The Electron development profile is separate from
the packaged app. Check that external links leave the app window and that a
reload stops the previous window's agent turns. Use disposable profiles and
the [Firebase emulators](worker/README.md#local-testing) for signed-in checks.
`npm run mac:dev` uses regular Firebase. `npm run dev:emulators` launches
the web app with local Auth and Firestore. Use the local tests below for
desktop flows you cannot exercise with emulator accounts. The WebKit import
runs only in the default packaged profile. Check it with the temporary
databases in the Electron tests. Verify existing Chromium values win, a
failed import can retry, and success or a permanent skip ends future attempts.
The WebKit data must remain intact.

Source editing and export work without a compiler. Install MacTeX or BasicTeX
for manual PDF builds. The build uses `pdflatex`, `xelatex` or `lualatex` from
`/Library/TeX/texbin`, `/usr/local/bin` or the `PATH`, and
local BibTeX when a required bibliography is missing its `.bbl` file.
XeLaTeX and LuaLaTeX build only on macOS.
It does not install missing packages or run Biber. Converting LaTeX to Reader
text needs no TeX installation. Figures drawn in code, such as TikZ, are compiled
with `pdflatex` when it is installed, and keep only their caption without it.
PDF builds and the Reader text use Ghostscript, when installed, to convert EPS figures.
The Rust tests of those figures compile TikZ, pgfplots, circuitikz and bussproofs
snippets with the `standalone` class, which MacTeX has and BasicTeX lacks.
See the [editor architecture](ARCHITECTURE.md#the-editor-mac-app)
for import, compilation and collaboration limits.

The Mac build reads the target directory from Cargo. To reuse a shared
target in a worktree, source `macos/cargo-env.sh` from the PaperTok checkout
that provides it before building. A fresh clone can use Cargo's default
target directory. Run the bridge, frontend and native checks separately
from the Vite build.

```sh
node --test scripts/electron/*.test.ts
node --test src/services/latex-editor.test.ts src/services/agent-session.test.ts src/utils/agent-instructions.test.ts
node --test src/utils/reader-source.test.ts src/services/reader-latex-sync.test.ts src/services/reader-print.test.ts src/services/reader-version-publish.test.ts
node --test src/components/editor/use-edited-version.test.ts src/services/editor-live-build.test.ts src/components/pdf/pdf-viewer.test.ts
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
npm run check
```

Use a paper with structured text and no original source. After an agent
rewrites a passage, choose **Add to Reader**. Check that **My version**
opens in **Text** and that no PDF is prepared until you choose **PDF**.
While it is prepared, check **Cancel**, return to Text, switch tabs and choose PDF
again: one job must serve them all, and focus must move to My version after Cancel.
A failure must wait for **Try again**, however often PDF is
reopened. Repeat the edit during preparation and confirm a late PDF
cannot attach to the newer version. Undoing the only saved version should
remove a paper without original source from the project list.

Check the engine fallback with a source that loads `fontspec`, one with
`% !TEX program = lualatex`, and one for PDFLaTeX that contains a character it is
not set up for and the fonts of XeLaTeX have. Each must build with an installed engine.
Use a character those fonts lack and check that the build fails and its log names the
character. Then break the source for every engine and check that the log ends with the
reason for each.

Check the offline print path without a TeX installation and with text no engine can
typeset. Include non-Latin text, math, tables, embedded images and a
single-page PDF figure. Check that remote, damaged, oversized and multipage
figures have an unavailable notice. A failed PDF must leave Text readable
and offer a retry.

For a paper whose structured text has figures on the web and no original source, ask the
agent for a change with the network on and then off. Offline, nothing must be prepared
and the message must ask to try again. For a figure that LaTeX cannot use, such as a
GIF, check that the agent names it, that the LaTeX says `[Figure unavailable in LaTeX]`
and that Editor reports the count when **My version** opens.

Under **Paper**, select **My version** and open **Editor**. Verify that
`my-version.tex` contains the edited passage. Change it, let autosave finish
and reopen the project. A new agent edit must leave unpublished changes
intact, even after a restart. Choose **Build PDF** and check that Reader
keeps the previous text until **Open in Reader**. Exercise conversion
failure and change the source both during compilation and after a successful
build. A stale preview must never replace the saved text. Repeat with an
original project linked to Overleaf and check its files stay unchanged.
Ask the agent to change My version as well. Check that it reads, writes and builds
only its staged copy, and that `my-version.tex` changes only after **Add to Reader**.
Select **Original** under Paper to reopen that project in Editor.

Use a disposable source project with a figure to check import,
editing, save/reopen, stale revisions, Reader annotations, ZIP export and PDF builds.
Exercise missing source, malformed archives, a failed build, account changes,
keyboard operation and dirty-buffer conflict resolution. For agent tests, ask
the reader agent to translate one passage, add the version and inspect
the changed source, retained figures and note. Check that **Discard**, a stopped turn
and an unanswered offer leave the project unchanged. Live agent calls can consume
the reader's own provider allowance; report any use.

Save Reader highlights with and without passage notes, then open the original project and
check unique automatic matches, colors and numbered PDF footnotes. Repeated
quotes, unsupported ranges and missing passages must require placement rather
than selecting guessed text. Check updates, confirmed deletion and repeated
sync without duplicated footnotes. Cached, pending, unavailable or capped
reads must not delete existing source annotations. A failed or optimistic
Reader write must not become an authoritative source update.

Ask the agent to translate wrapped LaTeX text and confirm that stable
annotation tokens preserve highlights and passage-note controls in the native
Reader. Personal notes belong in the Notes panel and remain numbered footnotes
in the Editor PDF; scientific footnotes stay in both documents. Removing or
corrupting a wrapper must block compilation and the agent's offer. Test source
and annotation revision conflicts during manual placement. Offline, edits
remain available; building without a first verified snapshot fails, while a
previously verified local snapshot remains usable with its freshness warning.
Check that exported source and explicit Overleaf sync include generated notes
and highlights, while private annotation metadata stays local. Editing TeX
must not rewrite the original Reader annotations in Firestore.

Use the sidebar's five recent projects and **View all** to reopen both kinds
of project on the Editor tab. Check cached loading, refresh failure/retry,
ordering after a save, and account isolation. Merely viewing a paper must not
persist an index entry. Metadata refresh and a read-only reopen must not change
its activity order. Check that older projects use the source timestamp or
the saved build time for a text-only copy. Missing or damaged index data
must leave saved files intact.

Keep separate LaTeX drafts for Original and My version on the same paper,
including a draft set aside after a conflict. Close the reader,
restart, then sign out and back into the same emulator account. Check that they
return and that another account cannot see them. Explicit discard and account
deletion must remove the intended drafts. Exercise the local-storage budget or
a refused storage write and confirm that the editor says the newer draft was
not kept. These checks cover separate persistence from saved native source.

Build a valid edited paper and open it in Reader, switch back to Original,
then reopen the edited native text. Change the source and verify the stale-build
state. A failed build must preserve the older document and Editor PDF, without
reporting a new success. Ask the agent to translate the paper, then choose **Add to Reader**
while staying in Reader. Check the source edits, native paragraphs, highlights,
notes and citations, including paragraphs that wrap onto more lines. Switch
between Reader and Editor rapidly, with pointer and keyboard and with reduced
motion. Neither view may remain blank or covered by an animation. Listen must
read the selected version; edited passages use local voices for their languages.
Check an unavailable local voice and a failed native-text conversion, then retry. With source editing disabled, no
editor tool should be available. Test account changes and stopped turns
before a pending publication completes.

Save a user annotation and an agent annotation while reading a source build.
Verify that it updates after confirmation without opening Editor. Rapid
saves must coalesce; loading saved annotations alone must keep the selected
Original or My version. Check that translated notes open from their passages
and retain their saved identities. Build once with a captured `.bbl` and once
from `.bib` sources, then change the bibliography and rebuild. Check a generated
TikZ figure whose drawing extends beyond its labels, including its crop and
captions in the native Reader.

For version history, save a source edit, add an agent version, and restore an
earlier version with a figure. Confirm that the source just replaced can be
restored in turn, that private notes and Overleaf sessions stay unchanged, and
that restore is blocked during live editing or while a draft needs a decision.
Check autosave grouping, retention of the initial source and expiration of old
versions under the retention limit. Corrupt or incomplete stored files must
fail without leaving a partially restored project.

For reconstruction, use a paper with full reader text and parsed figures but
no available original source. Check the preserved text and figure files, missing
asset warnings, immutable provenance, and dispatch to the existing agent. Check
that abstract-only, cut text and PDF-only views cannot start reconstruction.
Include MathML fractions, merged table cells and recorded conversion errors;
check that the structured supplement preserves them and the agent reports gaps.
Reject complete material over the native UTF-8 limit or the agent's line-read
limit instead of shortening it. Missing author information must remain unknown.
Review equations, citations and figures in the generated result; do not count
creating the scaffold as a completed reconstruction.

Overleaf verification needs an account and a disposable shared project. Check
clone and adoption separately, then sync edits in both directions. With live
editing enabled in PaperTok and the same project open on Overleaf, make changes
on both sides, including concurrent edits to the same passage; confirm the
result on both sides. Test comments, read-only access, a dropped connection,
explicit sync and reconnect. Record which of these ran against Overleaf;
synthetic protocol and OT tests cannot establish live service compatibility.

### TypeScript and runtime checks

Application code in `src/`, `worker/`, `proxy/` and `tests/` uses TypeScript.
Every configuration enables `strict: true`, `allowJs: false` and
`erasableSyntaxOnly`. `npm run typecheck` generates Worker declarations from
`wrangler.toml`, then runs `tsc --noEmit` for each environment. Each project
keeps an ignored `.tsbuildinfo` file beside its configuration so repeat checks
can reuse previous results. Deleting these files forces a fresh check. Vite and
Wrangler still build the application.

| Configuration | Files and runtime types |
| --- | --- |
| `tsconfig.json` | Frontend sources; DOM, React and Vite |
| `tsconfig.test.json` | Frontend tests; Node 22, DOM and Vite |
| `worker/tsconfig.json` | Worker sources; Wrangler-generated bindings and runtime |
| `worker/tsconfig.test.json` | Worker tests and two frontend tests that import Worker modules; Node 22 and Wrangler runtime types |
| `tsconfig.node.json` | Rules tests, maintained scripts and root tool configs; Node 22 |
| `proxy/tsconfig.json` | Proxy sources; Deno and Web Worker APIs |
| `proxy/tsconfig.test.json` | Proxy tests; Node 22 and Deno |

Worker production types exclude Node. The Worker test configuration uses bundler
module resolution for the frontend dependencies it also exercises; those tests
still execute directly in Node. Generated bindings live in the ignored
`worker-configuration.d.ts`. Run `npm run worker:types` after changing bindings.
`worker/env.ts` derives optional local bindings and adds the secrets read by the
Worker without replacing Wrangler's declarations.

Use Node 22.18 or later for native type stripping. CI selects Node 22;
Node 22.23.3 and Node 24.21.0 run the `.ts` tests without a stripping flag.
`npm test` discovers `.test.ts` files under `src/`, `worker/`, `proxy/`,
`scripts/` and `eslint-rules/`.
The rules suite runs separately through `npm run test:rules`.
ESLint loads `eslint.config.ts` with `unstable_native_nodejs_ts_config`, using
the same Node runtime without a separate TypeScript loader.
To keep type information within Node’s default heap, `npm run lint` checks
the repository in two passes. The second covers every `.test.ts` file the
first leaves out. Both report findings. Supplying extra ESLint options
runs one pass so a formatter or fix sees the whole repository. That mode
can need more memory.

Use explicit relative extensions such as `./helper.ts` and `import type` for
types. Enums, value namespaces and parameter properties are rejected. Node does
not execute `.tsx`, so behavior that needs a test lives in a `.ts` module the
test imports. Wiring that only exists in React (what a provider does with its
failures, what a route element redirects to) is tested by rendering the app's
own code in jsdom: `tests/dom/` loads the `.tsx` modules through
Vite's module runner, stands in for `services/firebase.ts` and for the Worker's
`fetch` (and, when a test passes `renderFeed({ profile })`, for the
interaction profile's load), and `renderFeed` and `renderApp` mount the
provider tree and the whole app. Tests are still `.test.ts` files that call `createElement`, and still run
under `node --test`. Tests never read source files and match their text: ESLint rejects
it, and a structural rule over source belongs in `eslint.config.ts`. Deliberately
incomplete or invalid test inputs retain their original values: local type
assertions describe the fixture boundary, not runtime validation.

The shared paper contract and its parts live in `src/models/paper.ts`.
`PaperBuilder` and its consumers import that contract. Use `Partial<Paper>` for
enrichment metadata rather than a separate provider or component paper type.
Missing metadata stays optional. A zero citation count with
`citationCountKnown: false` is unknown; only a known zero is a confirmed count.
The legacy adapter can return a partial stored record without normalizing it.

Tailwind scans `.js`, `.jsx`, `.ts` and `.tsx` files in `src/` for utilities.
It skips `.test.ts` files and `src/test-support/` so test fixtures cannot
change the shipped CSS.

Import each Phosphor icon from its own module, for example
`import { BellSimpleIcon } from '@phosphor-icons/react/dist/csr/BellSimple'`.
Use `@phosphor-icons/react/lib` for shared types. Importing the package root
loads thousands of modules in Node tests. Vite groups the icons needed at
startup and leaves icons used only on lazy routes with those routes.
The build still requires `VITE_PAPER_API_BASE_URL`.

Remaining JavaScript has a separate execution or ownership boundary:
`public/sw-html-warm.js` is copied directly into the service worker;
`scripts/diagnostics/` contains manual probes. These files are outside
the application TypeScript configs. Existing JavaScript lint coverage remains.

## Coding agents

Agent instructions live in [`AGENTS.md`](AGENTS.md) and the skills in `.agents/skills/`.
`.claude/settings.json` applies to every Claude Code session in the repository: it blocks
recording ESLint suppressions, asks before an edit to a file that defines a check
(`eslint.config.ts`, `eslint-rules/`, `knip.jsonc`, `package.json`, tsconfig files,
workflows, the full check launcher and the hook scripts), refuses edits to generated bindings
and local secrets, and lints the files changed on the branch and in the working tree before
the session can finish.
`.claude/agents/reviewer.md` reviews a diff in a context that did not write it.

## Pull Request Scope

- Keep unrelated refactors out of bug fixes.
- Add or update tests for ranking, provider mapping, deduplication, localization, and Worker
  contracts.
- Document new routes, providers, environment variables, and persistence.
- Write user-facing copy in English.
- Explain any API quota, caching, privacy, or fallback implications.
- When a change to `privacy.html` needs announcing, update its "Last updated" date and set
  `PRIVACY_POLICY_VERSION`, `PRIVACY_POLICY_EFFECTIVE_AT` (at or after the moment the page text
  behind everything the summary announces is live in production, never before: a later instant
  only tells a few new accounts too, an earlier one skips accounts that read the old page; text
  that only describes the notice itself does not count) and the summary (at most three short
  bullets with the main changes; the page keeps the full list), with the page sentences behind
  each of its clauses, in `src/legal/privacy-policy.ts`. The
  app shows that summary to eligible accounts in a dialog on /feed after onboarding.
  Until release 0.4, any record at or after the baseline settles later changes too.
  A notice that must wait for a date opens no earlier than `PRIVACY_NOTICE_SHOWN_FROM`
  (read against the reader's clock); it does not change who is owed it.
  As soon as the dialog opens, the current version is written to the account
  (`users/{uid}/settings/privacyNotice`, `src/services/privacy-notice-service.ts`) and to the
  browser, so Got it, Escape, the close button, a press outside and leaving /feed all settle it
  on every device. A browser without a copy asks the account first: until it answers, neither
  the dialog nor a nudge is chosen, and if the read fails the dialog stays shut for the rest
  of the visit. Guests and accounts created at or after that time do not see it, and their
  account is not asked; an account still onboarding waits until it finishes. Every account
  is exempt from notices through `PRIVACY_NOTICE_BASELINE_VERSION` (2026-11-07, which went
  out when only the browser remembered it). Leave the baseline there. Deploy the Firestore
  rules for that document before a frontend whose version is later than the baseline.
  Until then the account read is refused, so that version's dialog opens for nobody.
  On a visit with a qualifying browser copy, the app uses the account transaction to
  copy the version actually shown if the account has no record or an older one.
  A failed write leaves the browser copy available to retry on a later visit.

- The Mac app's one-time announcement of the reader's own agent keeps its record in its own
  account document, like `privacyNotice`: `users/{uid}/settings/agentIntro`
  (`{ shownVersion }`, a dated version). Deploy the Firestore rules for that document before
  a Mac app build that reads it; until then the read is refused, and the app must keep the
  announcement shut when the read fails. `privacy.html` describes the record (in the table
  of what the account keeps and in what account deletion removes) no later than the first
  Mac app build that writes it.

- For release 0.4, replace the once-per-account rule in
  [`privacyNoticeOwed`](src/utils/nudges.ts) with notices for material changes.
  Mark a change as material when it adds a provider or data processor, stores or shares
  new personal data, or adds a new purpose for using personal data. Show existing
  accounts notices only for material changes, at most once per account per day.
  Bumping the app version alone does not switch this rule.

For large features or recommendation changes, open an issue first so the behavior and success
criteria can be discussed.

Changes listed in [decisions that need authorization](AGENTS.md#decisions-that-need-authorization),
such as a new ranking rule or a new agent skill, need a person to approve their impact. Record
each approval in the PR's `## Authorized decisions` section.

## Production delivery

After every Worker deploy, run `node scripts/production-smoke.ts` and confirm
the version tag matches the deployed commit. The daily production smoke
workflow reports failures in a GitHub issue. See the
[Worker deployment instructions](worker/README.md#deployment).

### Firestore rules and indexes

Vercel and the Worker deploy separately from Firestore. From the release
checkout, deploy Firestore rules and indexes before merging the web change
that needs them, then verify the deployed configuration from that same checkout.

```sh
firebase deploy --only firestore:rules,firestore:indexes --project papertok-168df
node scripts/firestore-rules-check.ts --firebase-cli-token
```

Between that deploy and the web merge, the daily check reports that the deployed
rules differ from `main`, because it compares them with `main`. Merge in the
same release window so that the monitoring issue closes on the next run.

Wait for new composite indexes to reach `READY` before merging. For a PR that
changes `firestore.rules`, put `Deploy Firestore rules before the web merge.` in
its `## Production` section. For `firestore.indexes.json`, put
`Deploy Firestore indexes before the web merge.` there. Use both lines when
both files change. The PR check enforces the statement. Each must be a line of
its own, plain or after a list marker; a checkbox (`- [ ] Deploy…`) or other
wording does not count. The release operator
performs the deploy and checks the result.

The check reads the active rules release and index configuration for the default
database. It ignores carriage returns in the rules file and checks composite
indexes, declared single-field overrides and exemptions, and TTL policies.
It reports unexpected composites, single-field overrides, and TTL policies.
It requires declared indexes and TTL policies to be ready and submits synthetic writes to the Rules API
against the active source. Create cases, including onboarding, send `resource: null`
explicitly. Omitting `resource` triggers a null-value error when rules compare
it to `null`. Rules tests use synthetic identities and mock document lookups.
The ORCID fixture uses an opaque connection string because the simulator
otherwise converts the ISO string stored by the Worker into a timestamp.
The synthetic writes are a sample of the web's writes: sign-up, interest and
digest settings, the settings documents, ORCID, highlights, author save receipts
and paper interactions. Saved papers, lists, following and summaries have no case.

#### Configure the daily Firestore check

Nico (`mugar123`) owns the check's key. Nico sets up the service account, the role,
the environment and its secret once for `mugar123/papertok`, and rotates the key
yearly, whenever someone with write access leaves and whenever it may have been
exposed. Nico may change that interval.

1. Create a dedicated service account in Google Cloud project `papertok-168df`.
   Grant [Firebase Rules Viewer](https://docs.cloud.google.com/iam/docs/roles-permissions/firebaserules#firebaserules.viewer)
   (`roles/firebaserules.viewer`) to read the release and source.
2. Create and grant a project custom **Firestore Smoke Reader** role with
   `firebaserules.rulesets.test`, `datastore.indexes.list`, and
   `datastore.indexes.get`. These allow `projects:test` and read access to index
   and TTL configuration. See the [Firebase Rules permission table](https://firebase.google.com/docs/projects/iam/permissions/)
   and [Firestore IAM permission table](https://docs.cloud.google.com/firestore/docs/security/iam#required_permissions_for_api_methods).
   Grant the account no other role. In particular, it must have no
   `datastore.entities.*`, `firebaserules.releases.update` or
   `firebaserules.rulesets.create` permission: anyone holding the key can
   request any OAuth scope, so only IAM limits what the key can do.
3. Create a JSON key for that service account. If an organization policy blocks
   key creation, the alternative is Workload Identity Federation for GitHub
   Actions, which the workflow and the check do not support yet.
4. In the upstream GitHub repo, open **Settings → Environments**, create (or
   open) the `firestore-check` environment, and set its branch rule before saving
   the key. The Production smoke job uses it, and a run that names a missing
   environment creates one with no restrictions. The rules apply to the whole
   job: a run they reject or hold skips the production probe and the monitoring
   issue too.
   - Under **Deployment branches and tags**, choose **Selected branches and
     tags** and add only `main`. Do not use **Protected branches only**, and add
     no tag rule.
   - Add no required reviewer or wait timer: either would hold every scheduled run.
   - Under **Environment secrets**, save the entire JSON as
     `FIREBASE_RULES_READER_KEY`, then remove the downloaded key from disk. Do not
     save it as a repository secret, which every branch can read; delete one if
     it exists.

   Never print this variable or run the step with `set -x`: GitHub cannot
   reliably mask a JSON secret in logs. An absent secret fails the Firestore step
   with `not configured` and contributes to the same production monitoring issue.
5. Keep `main` closed to direct pushes: its ruleset must require a pull request.
   That does not stop someone with write access from merging a workflow that
   reads the environment, so anyone with write access can reach the key. The key
   can only read the project's security rules (the source of every Firestore and
   Cloud Storage ruleset, not only the deployed one) and Firestore's index and
   field settings, and test rules in the simulator; it cannot read or change
   user data or deploy rules. Rotate it whenever someone with write access
   leaves. Never use `firestore-check` from a workflow that runs on `main` while
   it handles others' input, such as one triggered by `pull_request_target`,
   `workflow_run` or `issue_comment`: the branch rule would let it use the key.
6. After merge, run **Production smoke** from `main` and confirm that both the
   production probe and the Firestore step pass.

For local runs, `--firebase-cli-token` uses the refresh token saved by
`firebase login` in `~/.config/configstore/firebase-tools.json` (or under
`$XDG_CONFIG_HOME`). Use a Firebase CLI account with access to the production
rules and indexes. The check does not write to Firestore or change the CLI login.

## Documentation maintenance

[ARCHITECTURE.md](ARCHITECTURE.md#documentation-owners) identifies the primary
document for each topic. Update affected documentation and Mermaid diagrams in
the same PR as the behavior change. Link to the primary source instead of
copying its contracts, commands or configuration into another overview.

```mermaid
flowchart TD
    Change["Code or configuration change"]
    Author["Author reviews affected documentation and diagrams"]
    Evidence["PR states what changed in docs, or why no update is needed"]
    CI["CI checks the statement, local links and heading fragments"]
    Review["Reviewer checks documented claims against the final diff"]
    Ready["Documentation ready for merge"]

    Change --> Author --> Evidence
    Evidence --> CI --> Ready
    Evidence --> Review --> Ready

    classDef author fill:#eff6ff,stroke:#2563eb,color:#172554
    classDef check fill:#f5f3ff,stroke:#7c3aed,color:#4c1d95
    classDef done fill:#f0fdfa,stroke:#0f766e,color:#134e4a
    class Change,Author,Evidence author
    class CI,Review check
    class Ready done
```

Every PR needs a `## Documentation` section containing one of these statements:

- `Updated:` followed by the documents or diagrams changed and what they describe.
- `Not needed:` followed by the reason existing documentation remains accurate.

The existing `pr-body` workflow checks that this explanation exists alongside
verification and review evidence. Its checker is checked out from the base
commit, so a PR's edits to `scripts/check-pr-body.ts` do not judge its own
description. It runs on `pull_request`, because GitHub refuses
`pull_request_target` on public repositories by default, so a PR can still edit
the workflow file itself: the check is a reviewing aid, not a guarantee. The new requirement
takes effect after this checker reaches the base branch. A changed Markdown file
or a passing check does not prove its claims are correct.

The reviewer checks the final diff against the affected primary documents,
including existing prose and diagrams that the author did not edit. For each
contradiction, identify the document and claim, the source file that contradicts
it, and the correction. Verify authentication, provider selection, environment
variables, persistence, API contracts and deployment instructions when affected.
For Mermaid changes, render each changed diagram and check its labels and arrows
against the linked source files.

The existing CI `check` job checks local Markdown links and heading fragments with
[Lychee](https://github.com/lycheeverse/lychee), pinned to 0.24.2. It reads tracked
and untracked Markdown files, excluding the vendored
`.agents/skills/impeccable/` tree. New maintained Markdown documents are
included automatically. Network requests are disabled: external URLs and paths
written only as inline code are not validated.

With Lychee 0.24.2 installed, run the same checks locally from the repository root:

```bash
node --test scripts/check-pr-body.test.ts
git ls-files --cached --others --exclude-standard '*.md' ':!:.agents/skills/impeccable/**' | lychee --config .lychee.toml --files-from -
```

The PR check also runs when its description is edited. It reads the event JSON
as data, without executing PR text, and needs no provider credentials. It lists
the PR's changed files through the GitHub API with the workflow's own token.
`npm run check` also tests the PR-body checker; CI runs link validation as a step
in the `check` job. The repository ruleset already requires `check` and `pr-body`,
so both gates block merging without adding a separate required status. Local
`npm run check` does not invoke Lychee; use the command above for local links.

## Desktop builds and release channels

PaperTok ships two side-by-side Electron desktop apps built from the same
codebase across macOS, Linux, and Windows (`scripts/build-desktop.ts`,
`electron-builder.config.mjs`):

- `PaperTok` (`channel=stable`, bundle ID `app.papertok.desktop`, public GitHub Releases tagged `desktop-vX.Y.Z` served through `/desktop/stable/*`).
- `PaperTok Preview` (`channel=preview`, bundle ID `app.papertok.desktop.preview`, restricted to `DESKTOP_DEVELOPER_UIDS` and optional beta testers in `DESKTOP_PREVIEW_TESTER_UIDS`, served privately through `/desktop/preview/*`; the **Releases** dashboard in the sidebar is shown only to `DESKTOP_DEVELOPER_UIDS`).

Local commands:

```bash
npm run desktop:dev
npm run desktop:build:stable
npm run desktop:build:preview
```

Changes confined to `.test.ts` files under `src/` and `scripts/electron/` or
to helpers in `src/test-support/` run in CI without triggering a desktop
Preview. A push to `main` that also changes a desktop build input still
triggers a Preview build. Only test code should import modules from
`src/test-support/`.

Set `ELECTRON_SKIP_BINARY_DOWNLOAD=1` in web-only environments such as Vercel
and CI jobs that do not launch Electron. `.github/workflows/desktop-release.yml`
builds macOS, Linux (`ubuntu-24.04` with `libdbus-1-dev`, `libwayland-dev`,
`pkg-config`), and Windows in parallel, signs macOS manifests with Ed25519 in
an isolated post-build step, and supports optional SignPath Foundation signing
on Windows stable releases.

## Diagnostics

Manual API probes are documented in [`scripts/diagnostics/README.md`](scripts/diagnostics/README.md). They are intentionally excluded from lint
and automated tests because many hit live services and may consume provider quota.

## Security

Do not commit API keys, Firebase service credentials, email-provider tokens, private user
data, or captured authenticated responses. If a secret is exposed, revoke it before removing
it from Git history.

