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

## Troubleshooting

### Node version

PaperTok needs Node 22.18 or later ([Run locally](README.md#run-locally));
CI runs Node 22. Check yours from the repository root:

```bash
node --version
```

Below 22.18, the repo's own test command cannot run the `.ts` tests: Node's
native type stripping is what lets `node --test` execute them, and `npm test`
passes no stripping flag. Install Node 22.18 or later — for example,
`nvm install 22` if you use nvm — then re-run `node --version` to confirm.

### Sign-in fails with `auth/unauthorized-domain`

The app shows "This domain is not authorized for sign-in." Firebase only
allows sign-in from the domains listed under Authentication → Settings →
Authorized domains in the Firebase console, and the app's `authDomain` is
`papertok.app` ([`src/services/firebase.ts`](src/services/firebase.ts)). Add
the hostname serving the app — `localhost` for local development — hostname
only, without a port. Check whether it is already listed first: Firebase
projects created after 28 April 2025 no longer include `localhost` by
default. Only someone with access to the project's Firebase console can add
a domain.

Without console access, use the emulators instead: `npm run dev:emulators`
signs in a disposable test account (`tester@example.com`) with no real Google
or GitHub sign-in. It needs firebase-tools and Java 21 or later. Worker
routes that require production identity reject emulator tokens, so those
flows cannot be verified that way; see
[local testing](worker/README.md#local-testing).

### The Worker is not running

The feed, AI features, email notifications, publishing public lists,
institution access and account deletion all need the Cloudflare Worker. Start it in a second
terminal:

```bash
npx wrangler dev --local --port 8787
```

`.env.local` points the frontend at `http://localhost:8787`. Without the
Worker, the app still loads and Google/GitHub sign-in still works — Firebase
is direct — and in development arXiv falls back to the Vite dev proxy, but
the Worker-backed features above fail, and so do OpenAlex requests: with
`.env.local` in place they are routed to the Worker, and only a setup with
`VITE_PAPER_API_BASE_URL` unset sends them direct to OpenAlex. Reading a shared public list needs no Worker — it reads
the document from Firestore directly — but publishing one does. A production
build without `VITE_PAPER_API_BASE_URL` aborts: `vite build` refuses to ship
a bundle that reaches no backend.

### A feature answers 503

A feature that needs a provider secret it does not have answers 503 with a
code naming the missing piece, for example `AI_NOT_CONFIGURED`,
`SCOPUS_NOT_CONFIGURED` or `OPENREVIEW_NOT_CONFIGURED`. The Worker itself
keeps running. For which secret each feature needs and how to set it, see
[Deployment](worker/README.md#deployment).

### The build warns about a large bundle

`npm run build` prints:

```text
(!) Some chunks are larger than 500 kB after minification.
```

That is Vite's default 500 kB chunk-size warning: the app entry chunk
(`dist/assets/index-*.js`) is larger than the limit. It is a warning, not a
failure — the build still succeeds and the bundle is still written. Do not
silence it in an unrelated change; if the chunk keeps growing, open an issue
about it instead.

### Run one focused test before `npm run check`

Tests are colocated `*.test.ts` files under `src/`, `worker/`, `proxy/`,
`scripts/` and `eslint-rules/`. Run one file on its own for a fast signal
before the full check:

```bash
node --test worker/router.test.ts
```

or the entry-point and routing tests together:

```bash
node --test worker/index.test.ts worker/router.test.ts
```

Then run the full check, which needs `.env.local` in place for the build:

```bash
npm run check
```

The Firestore rules suite runs separately and needs the emulators; see
[`tests/README.md`](tests/README.md).

## Before Opening a Pull Request

```bash
npm run check
```

This runs the secret scan, ESLint (with type-aware rules), knip, TypeScript checks, Node
tests, Vite build and Worker dry-run. Run `npm run test:rules` separately with Java and
firebase-tools as described in [`tests/README.md`](tests/README.md). CI runs the same
commands; a pull request also needs Documentation, Verification and Review sections
filled in as described in [documentation maintenance](#documentation-maintenance)
and `.github/workflows/pr-body.yml`.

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

### TypeScript and runtime checks

Application code in `src/`, `worker/`, `proxy/` and `tests/` uses TypeScript.
Every configuration enables `strict: true`, `allowJs: false` and
`erasableSyntaxOnly`. `npm run typecheck` generates Worker declarations from
`wrangler.toml`, then runs `tsc --noEmit` for each environment. Vite and Wrangler
still compile the application; TypeScript does not emit a second build.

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

Use explicit relative extensions such as `./helper.ts` and `import type` for
types. Enums, value namespaces and parameter properties are rejected. Node does
not execute `.tsx`, so behavior that needs a test lives in a `.ts` module the
test imports. Wiring that only exists in React (what a provider does with its
failures, what a route element redirects to) is tested by rendering the app's
own code in jsdom: `tests/dom/` loads the `.tsx` modules through
Vite's module runner, stands in for `services/firebase.ts` and for the Worker's
`fetch`, and `renderFeed` and `renderApp` mount the provider tree and the whole
app. Tests are still `.test.ts` files that call `createElement`, and still run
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

Tailwind's `@source` includes `.ts` and `.tsx`. Vite keeps its existing chunk
strategy and required-backend guards.

Remaining JavaScript has a separate execution or ownership boundary:
`public/sw-html-warm.js` is copied directly into the service worker;
`scripts/diagnostics/` contains manual probes. These files are outside
the application TypeScript configs. Existing JavaScript lint coverage remains.

## Coding agents

Agent instructions live in [`AGENTS.md`](AGENTS.md) and the skills in `.agents/skills/`.
`.claude/settings.json` applies to every Claude Code session in the repository: it blocks
recording ESLint suppressions, asks before an edit to a file that defines a check
(`eslint.config.ts`, `eslint-rules/`, `knip.jsonc`, `package.json`, tsconfig files,
workflows, the hook scripts), refuses edits to generated bindings and local secrets, and, before
a session can finish, lints the files changed on the branch and in the working tree.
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
as data, without executing PR text, and needs no provider credentials.
`npm run check` also tests the PR-body checker; CI runs link validation as a step
in the `check` job. The repository ruleset already requires `check` and `pr-body`,
so both gates block merging without adding a separate required status. Local
`npm run check` does not invoke Lychee; use the command above for local links.

## Diagnostics

Manual API probes are documented in [`scripts/diagnostics/README.md`](scripts/diagnostics/README.md). They are intentionally excluded from lint
and automated tests because many hit live services and may consume provider quota.

## Security

Do not commit API keys, Firebase service credentials, email-provider tokens, private user
data, or captured authenticated responses. If a secret is exposed, revoke it before removing
it from Git history.

