# Papercuts

Classes of mistakes that no check enforces yet. Each entry says what gets through and what
would catch it. An entry leaves this file when its check lands; the check is then the record.
Use the [Correct](../../.agents/skills/correct/SKILL.md) skill to work one down.

## Behavior inside components has no test runner

Node does not execute `.tsx`, so logic written inside a component, context or hook that
imports Firebase is untested unless it is moved into a `.ts` module. These behaviors were
held only by tests that matched source text, which were removed on 2026-10-24; nothing
checks them now:

- `rewritePaper`'s stream and saved-copy handling beyond `rewriteKeeping`: a stream error is
  not overwritten by a later `done`, end of stream before any section is an error, a broken
  connection keeps the received sections as incomplete, Try again asks the server to replace a
  truncated cached rewrite, a saved copy opens without a Worker request, a failed read stops
  with `AI_SAVED_SUMMARY_READ_FAILED` and is not kept over the copy, and the cache clears on an
  account change. Needs the Worker fetch, saved-summary store and API base passed in.
- Analytics `surface` values: a value missing from the sanitizer's allowlist is dropped without
  warning. Event names are typed; surfaces are not.
- `SaveToListModal` writes only from `handleCreateList` and `handleSave`.
- `fetchLibraryRecords` fans out through `mapWithConcurrency`, not an unbounded `Promise.all`.
- The onboarding flow refuses more than `USER_PREFERENCES_MAX` interests.
- `firebase.ts` registers the Firestore stall recovery at module scope.
- The feed retries a `FEED_LOAD_FAILED` first page once; `completeOnboarding` sets the flag only
  after `confirmOnboardingWrite` resolves. The decisions are tested in `src/context/`; the
  ordering inside the context is not.
- The notable cards (PAP-99): `loadPapers` asks the corpus with the session's seen set and
  `notableRequest` for its largest page, marks the `notablePassedOver` papers viewed, joins the
  page on the list as it is when the page arrives, and adds a notable card to the seen set only
  once it has a place; the restore stands `restoredReaderCardId` in for the visible card;
  `markNotInterested` takes the card out with `withoutDismissedCard` and keeps
  `notablePlaceAfterDismissal`'s card for the next page, the snapshot carries it and the account
  change clears it; view and skip events carry `notable`. The
  decisions are tested in `src/context/`; the wiring inside the context is not.
- The seen filter (PAP-103): `loadPapers` sends the session's seen set with its main page and
  its follows' page, the 2,000 newest once a main answer said `skipsSeen` (`feedSeenIds`),
  makes the papers a page leaves out the newest of it (`markSeenLatest`), and gives
  `planUnshowablePage` `hasSeenRanking`'s answer for the main page. The decisions are tested
  in `src/context/` and `src/utils/`; the wiring inside the context is not.
- `PaperCard` shows a notable card's metadata line as any other card's, with the paper's own
  year and citation count, and groups every citation count with `toLocaleString('en-US')`.
- `FeedContainer` keys For You's place by the account (`forYouScrollKey`), and `App` clears
  every feed's place when the account changes (`feedResumeMemory.clear`).
- The router keeps `useTransitions={false}` and keys the provider tree on `accountScopeKey`.
- Every route `app.tsx` declares is matched by the `vercel.json` rewrite and normalizes to a
  named analytics path; the sitemap and `robots.txt` agree on protected routes.
- A visitor's `PrivacyPopover` sits in the header of every page a shared link opens, and only when
  no user is signed in: the public paper page's bar, the public list's header (wait and list),
  the explorer's hero, its skeleton and its not-found and error state in public mode, and the
  404 page. A session still being restored counts as no user on all but the 404 page, which
  waits for `loading`.
- Landmarks: each routed page has one `<main>` and one `<h1>`, every `<nav>` has a name, and
  the skip link targets a focusable `#main-content`.

→ Move the decision into a `.ts` module next to the component and test it there, as
`src/components/search/recent-search-owner.ts` does. A component render test runner would cover
what cannot be moved.

## Defensive guards against values the types rule out

`@typescript-eslint/no-unnecessary-condition` reports about 1,300 optional chains and checks
on values whose type is never missing. Many are the "guard at every caller" AGENTS.md forbids,
but some protect provider data that is typed more optimistically than it arrives.

→ Enable `noUncheckedIndexedAccess` first (about 400 type errors), fix the provider types at
their boundary, then enable the rule.

## Source files over 1,000 lines

Eleven files exceed 1,000 lines; the largest are `worker/email-notifications.ts`,
`entity-explorer.tsx` and `paper-card.tsx`. Agents add to the nearest large file.

→ A `max-lines` rule once those files are split by owner.

## Display labels used as keys

AGENTS.md says to persist canonical IDs, not labels. Nothing detects a `Set` of titles or a
comparison against display copy.

## Review is attested, not evidenced

The `pr-body` check requires a Review section, but cannot tell whether a review ran or what it
covered.

## Authorized decisions are partly checked

The `pr-body` check requires the section when a PR changes an `AGENTS.md`, a skill, a
subagent, the agent hooks or `.claude/settings.json`, and in Claude Code a hook asks the
person before a commit that includes one of those files, `privacy.html` or the analytics
switch. Nothing checks the decisions a path cannot identify: feed ranking, a paid provider
or limit, personal data and a removed feature. Nothing checks that the named person
approved what the section says, and the `pr-body` check skips the section, with a warning,
when GitHub does not list the PR's files. The checker runs from the base commit, so the
first PR after this check reached main is the first one it judged: a warning there means the
token cannot list the files and the section is not being checked at all.

## Workflow actions pinned to a commit

Every `uses:` in `.github/workflows` is pinned to a 40-character SHA today, by convention.

→ zizmor or actionlint in CI.
