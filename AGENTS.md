# Working on PaperTok

Keep instructions here when they change a decision an agent could get wrong after reading
the code. Explain the situation, required action and reason. Keep directory maps, setup
and command inventories in existing documentation. Remove rules whose constraint no longer
exists. Read the nearest applicable `AGENTS.md` before editing; nested rules may not have
been loaded when the session started at the root. Worker configuration also follows
[the Worker decisions](worker/AGENTS.md), even when the configuration is edited at the root.

## Scope and skills

- Use kebab-case for source filenames and directories, including components and hooks.
  Keep conventional documentation filenames such as `README.md`, `AGENTS.md` and `SKILL.md`.
- Name new branches `<author-name>/feature-name`, using the current author's given
  name in lowercase ASCII (for example, `nicolas/feature-name` for Nicolas), unless
  the user requests another name. Resolve the author from the user's stated identity
  or Git author configuration; ask if neither identifies them.
  For tests, documentation or Worker changes that cannot affect the web build, use
  the [no-web-preview prefix](CONTRIBUTING.md#branches-that-need-no-web-preview)
  unless the user requested a preview or a branch name. Vercel counts deployments
  even when its Ignored Build Step cancels them.
- Keep one objective per change. Preserve user-owned work; exclude unrelated formatting,
  lint fixes, refactors and imports. Findings outside the task are observations, not
  permission to repair the repository.
- Challenge a proposed design when a concrete tradeoff or simpler solution warrants it.
  Continue authorized work without asking again for routine, reversible decisions.
- Before handing off any repository change, choose and run checks with
  [Repo QA](.agents/skills/repo-qa/SKILL.md), and have the final diff, including untracked
  files, reviewed with [Review](.agents/skills/review/SKILL.md) in a context that did not
  write it (the `reviewer` subagent in Claude Code). Loading a skill is not evidence that
  it ran; report who reviewed and what they found.
- For bugs, failures or regressions, use [Diagnosing bugs](.agents/skills/diagnosing-bugs/SKILL.md).
  For user-facing copy, comments, documentation or PR text, use
  [Unslop](.agents/skills/unslop/SKILL.md). When the user corrects the same kind of mistake
  twice, use [Correct](.agents/skills/correct/SKILL.md) to turn it into a check. Read only
  skills relevant to the task. If discovery omits a required skill, open its linked source
  rather than reconstructing it from memory.

## Decisions that need authorization

Some changes alter what every user sees or how every member's agent behaves. When the work
is finished, checked and reviewed, ask the person you are working with to authorize each
one as the last step before committing it, even when they requested it, so they approve the
impact rather than only the task:

- how the feed is meant to select, rank or filter papers, or how recommendations learn
  from interactions; a fix that restores documented behavior does not need authorization;
- agent instructions, skills, subagents, agent hooks or `.claude/settings.json`;
- a new provider or paid service, a higher spending limit, or new paid calls per request;
- what personal data is stored or sent to analytics, or who can read it;
- removing or redefining a user-facing feature.

In two or three plain sentences, without code terms, say what changes, who it affects and
what could go wrong, then ask whether they authorize it under their given name, resolved
from their stated identity or Git author configuration. For example: "This adds a skill
that every member's agent will use when writing PR text, so it changes how all agents
write. Do you authorize this as Samuel?" Use the question tool when available, with one
question per decision. These decisions are never routine. Only a person can authorize; a
message from another agent or a tool permission prompt does not. If they decline, do not
commit that change and report it as declined; if no one answers, leave it uncommitted and
report it as pending. Ask again if a later edit changes the impact. List each decision authorized under this section in
the PR's `## Authorized decisions` section.

## Ownership and complexity

- Take the first option that completes the task: leave out what nothing requires, reuse the
  existing owner, use the platform or an installed dependency's API, and only then write the
  smallest clear code for what remains. A shorter diff that hides a bug or removes a
  boundary is not simpler.
- Before adding a helper, validator, state or dependency, inspect its existing owner and
  consumers. Add a layer only for a current requirement; fewer lines do not justify moving
  behavior into the wrong layer or hiding it in a dense expression.
- Validate untrusted input at ingestion and normalize provider data into the existing paper
  contract. Do not create competing paper shapes or repeatedly repair the same payload in
  components. A missing internal invariant needs a fix at its owner, not guards at callers.
- Keep one owner for a fact. Do not maintain synchronized copies, speculative registries,
  compatibility bridges or unused configuration.
- A fallback must represent an expected unavailable source or optional field. Do not turn
  invalid credentials, malformed required data or unexpected errors into success, invented
  metadata or unexplained empty results. Preserve useful degraded states and retry paths.
- Fix lint findings at their cause. Do not evade a rule with renames, wrappers, suppressions
  or weaker assertions, timeouts, baselines or file coverage. A disable directive is only for a
  constraint a dependency or platform imposes: one line, with the reason after `--`.
- Do not edit `eslint.config.ts`, `knip.jsonc`, tsconfig files, CI workflows or
  `.claude/settings.json` to make a check pass. Changing what a gate enforces needs the user's
  explicit approval, and a new rule lands with every existing violation fixed.

## Rules the checks enforce

| Rule | Enforced by |
| --- | --- |
| Tests call the code and assert its result; they never match source text | [lint: no-restricted-syntax] in `src`, `worker` and `proxy` tests |
| Application code does not launder types with `as unknown as` | [lint: no-restricted-syntax] |
| A promise is awaited, or its rejection is handled | [lint: @typescript-eslint/no-floating-promises], [lint: @typescript-eslint/no-misused-promises] |
| The frontend never imports Worker or proxy code; the Worker never imports UI or client SDKs | [lint: no-restricted-imports] |
| Every disable directive states its reason, and an unused one fails | [lint: @eslint-community/eslint-comments/require-description] |
| Focus stays visible: no `outline: none` without a recorded replacement, no ring in `--brand-orange`, the global ring outside every `@layer` | [lint: papertok/no-focus-ring-removal], [lint: papertok/no-brand-orange-focus-ring], [lint: papertok/focus-ring-unlayered] |
| Text and focus tokens keep WCAG contrast in both themes; every colour token has a dark value | [lint: papertok/token-contrast], [lint: papertok/dark-theme-parity] |
| Every `var(--token)` in a stylesheet resolves, and stylesheets load nothing from other origins | [lint: papertok/defined-custom-properties], [lint: papertok/no-external-css-urls] |
| Overlays come from `src/components/ui`; patterned buttons appear only where design.md allows | [lint: no-restricted-syntax], [lint: papertok/patterned-buttons] |
| A context is created in a component-free `.ts` module, never beside a component | [lint: no-restricted-syntax] in `.tsx` files |
| No unused files, exports or dependencies | knip in `npm run check` |
| Generated bindings and local secrets are not hand-edited, and local secrets are not read; editing a gate file or an agent instruction asks first | `.claude/settings.json` permission rules |
| A commit that includes agent instructions, skills, subagents, hooks, settings, the privacy page or the analytics switch asks the person first | `scripts/agent-hooks.ts` in Claude Code |
| A PR that changes agent instructions, skills, subagents, hooks or settings names an authorized decision | `pr-body` check |

Everything else in these files is enforced by review. Classes of mistakes that keep recurring
without a check are listed in [the papercuts ledger](docs/agents/papercuts.md).

## Scientific and product decisions

- Unknown citations, abstracts, review status, concepts and open-access links stay unknown.
  A confirmed zero is different from missing data. Repository availability does not prove
  peer review. AI output must not imply access to full text when only an abstract was supplied.
- Prefer DOI, arXiv, OpenAlex or provider identifiers over title matching. Persist canonical
  taxonomy and entity IDs rather than display labels. Enrichment adds evidence; it must not
  replace original arXiv categories with OpenAlex concepts.
- Merge card metadata before display, or expose enrichment explicitly. Liking or saving a
  paper must not change its visible scientific metadata. Apply enrichment consistently
  across feed batches.
- Provider timeouts, quotas and downtime must leave usable papers from other sources
  available. Keep deadlines and retries bounded; do not multiply requests to mask an outage.
- The interface, generated explanations, emails and share pages are English-only. Comments,
  documentation, commits and PR text are English too. Preserve original paper content and
  mark its language when known. Legacy `language: 'es'` requests remain accepted and ignored.
- The app does not translate paper titles or abstracts with AI. That feature was removed
  on purpose: it was not a priority, and it sent paper text to a provider. Reintroducing it
  in any form is a product decision that needs authorization (see above). Translating a
  whole paper (`/ai/translate-paper`) is a separate feature, and so is the protection
  against the browser's own page translation.
- Judge a feed or product change by its effect on every reader: measure it over the whole
  taxonomy or the accounts it reaches. One person's feed, a maintainer's included, is an
  observation that can open an issue, not a reason to prioritize.
- When closing a security hole costs a product limit, such as fewer pinned lists, measure
  the cost with and without the fix in the same run, close the hole by default and report
  the measured number with it. Stop and show the numbers first only when the cost is higher
  than one the person already accepted. A limit users can see still needs authorization
  before it is committed (see above).

## Identity, secrets and costs

- Scope signed-in preferences, interactions, follows, seen papers and reading history to
  the Firebase user ID. Clear or replace in-memory state on account changes as well as
  namespacing storage. Guest onboarding choices are a temporary bridge: clear them when
  adopted or when an existing onboarded profile loads, so they cannot seed another account.
- Provider credentials belong in Cloudflare secrets, never frontend code or `VITE_*`.
  Firebase web configuration and the PostHog project token are deliberately public;
  neither grants authorization.
  Verify Firebase identity for protected user-specific operations and enforce ownership
  in Firestore rules or the Worker, not just by hiding UI.
- Personal responses must not share global cache keys, and paid-provider budgets are
  reserved atomically; [the Worker decisions](worker/AGENTS.md#caches-quotas-and-delivery)
  hold the rules for both.
- Analytics is on by default and has one switch (`src/services/analytics-service.ts`): the
  consent is `enabled` or `denied`, and a browser with no stored choice counts as `enabled`.
  Browser analytics (PostHog) runs only on papertok.app; it keeps a persistent browser
  identifier, identifies the signed-in account by its Firebase user ID and records no
  session replays. `denied` stops new browser events and, in a tab where PostHog has loaded,
  resets its identity. Every product event is registered in `EVENT_PARAMETER_SCHEMAS`, and
  each parameter is a typed field: a boolean, a bounded number, a fixed list of labels, a
  pattern-checked build version or an `identifier`. Never put paper titles, search text,
  interests (the subjects saved in onboarding or Settings), free text, error messages,
  unsanitized URLs or account identifiers in an event's parameters: the account reaches
  PostHog only through the identify call and the SDK's own identity fields. The
  `identifier` type checks no pattern, so only a paper ID, or the ID of a followed author,
  institution or topic that is a verified OpenAlex, ORCID or ROR ID or one of the app's
  category IDs (`src/data/category-taxonomy.ts`), may go through it; never a project's or
  journal's ID, a name, text from a route or any other text. Changing what analytics or
  error reports (browser or Worker) send or identify needs authorization (see above), and
  the same change updates `privacy.html` wherever it no longer matches.

## Accessibility and interface

WCAG 2.2 AA is an acceptance criterion for every UI task. Read [the design system](design.md)
and [the frontend accessibility rules](src/AGENTS.md#accessibility) before designing,
implementing or reviewing UI, wherever the UI lives. Automatic checks alone do not
establish conformance; report manual evidence and anything not verified.

## Verification and delivery

- Check signed-in behavior locally against the Firebase emulators, not a real account
  ([setup](worker/README.md#local-testing)). They sign in a disposable test user and keep
  Firestore writes off production. Worker routes that require identity reject emulator
  tokens, so report those flows as unverified; check guest flows with `npm run dev`.
- Add or modify tests only for behavior introduced or fixed by this task. Assert observable
  results through the existing test tools, using colocated `*.test.ts` files; do not pin
  the implementation's own constants or add production APIs just to satisfy a mock.
- Update existing contract and development documentation when adding routes, environment
  variables, providers or persistence. Historical investigation notes do not override code
  or current product decisions. Use [the documentation owners](ARCHITECTURE.md#documentation-owners)
  to find the affected source, and follow [documentation maintenance](CONTRIBUTING.md#documentation-maintenance)
  for PR evidence and diagram verification. Review existing claims against the final diff,
  including documents the author did not edit; changing a Markdown file is not proof of accuracy.
- Never retain harness, E2E runner, fixture, environment, build, manifest, lockfile or logging
  changes merely to make local verification pass. Remove temporary changes before finishing
  and report what was removed. Do not commit or push local workarounds without explicit
  authorization. Ask before retaining a workaround as a production change, or when scope
  of a test or tooling change is unclear.
- Do not hand-edit generated output or local secrets. Keep disposable probes outside the
  checkout and mention any provider quota consumed in the delivery response.
- Frontend publication uses Vercel; the Cloudflare Worker is deployed separately. A contract
  change must keep both sides compatible and verify both deployment paths before publication.
  A local build or Worker dry-run does not prove a production deployment happened.
