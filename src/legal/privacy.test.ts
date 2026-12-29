/**
 * The privacy page as a Vite entry: what the built document must say, and
 * what it must never load.
 *
 * HTML comments are stripped before asserting, so a comment that names the
 * thing we forbid cannot pass the check for its absence, and one that quotes
 * the thing we require cannot pass the check for its presence.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PRIVACY_NOTICE_SHOWN_FROM, PRIVACY_POLICY_CHANGE, PRIVACY_POLICY_CHANGE_EVIDENCE, PRIVACY_POLICY_EFFECTIVE_AT, PRIVACY_POLICY_VERSION } from './privacy-policy.ts';

const ROOT = new URL('../../', import.meta.url);
const read = (rel: string|URL) => readFileSync(fileURLToPath(new URL(rel, ROOT)), 'utf8');
const stripHtmlComments = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '');

test('the page lives at the repo root as a Vite entry, not in public/', () => {
  assert.ok(existsSync(fileURLToPath(new URL('privacy.html', ROOT))), 'privacy.html at the root');
  assert.ok(!existsSync(fileURLToPath(new URL('public/privacy.html', ROOT))), 'public/privacy.html must be gone or it would shadow the built page');
});

test('the document is English and canonical at /privacy.html', () => {
  const html = stripHtmlComments(read('privacy.html'));
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/papertok\.app\/privacy\.html" \/>/);
  assert.match(html, /<title>Privacy policy — PaperTok<\/title>/);
});

test('the document loads no font or script from outside the site', () => {
  const html = stripHtmlComments(read('privacy.html'));
  assert.doesNotMatch(html, /googleapis|gstatic|cdnjs|jsdelivr|unpkg/);
});

test('the summary up top says the five things a reader needs', () => {
  const html = stripHtmlComments(read('privacy.html'));
  const block = html.match(/<section class="lp-short"[\s\S]*?<\/section>/)?.[0];
  assert.ok(block, 'an "In short" section');
  const items = block.match(/<li>/g) || [];
  assert.equal(items.length, 5);
  assert.match(block, /without an account/);
  assert.match(block, /cookies/);
  assert.match(block, /sold/);
  assert.match(block, /Settings/);
  // Settings needs an account; a visitor is told where their switch is.
  assert.match(block, /Privacy button/);
  assert.match(block, /mailto:nicomg60@gmail\.com/);
});

test('every section of the Spanish policy survives the translation', () => {
  const html = stripHtmlComments(read('privacy.html'));
  const headings = [...html.matchAll(/<h2[^>]*>([^<]+)<\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(headings, [
    'In short',
    'Who is responsible',
    'You can use PaperTok without an account',
    'What is collected if you create an account',
    'What is public and what is not',
    'University email verification',
    'Zotero',
    'ORCID',
    'Author photos',
    'Email updates',
    'Analytics',
    'Scientific sources and AI features',
    'Who it is shared with',
    'How long it is kept',
    'Your rights',
    'Storage in your browser',
    'Changes',
  ]);
});

test('the page says papers you liked, saved or opened reach the catalogue and Workers AI, without the reader', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  assert.doesNotMatch(html, /your likes [^.]*not sent to it/);
  // Opening a paper asks for related ones by its id, as a like does (FeedContext's network expansion).
  assert.match(html, /opening a paper [^.]*related[^.]*identifier/);
  assert.match(html, /paper you liked, saved or opened that the catalogue does not have yet is added/);
  assert.match(html, /papers you liked, saved or opened have no vector[^.]*sent to it[^.]*without your identity/);
});

test('the page says analytics records opening a paper\'s connections or similar papers and what is done in the connections map', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // connections_open, similar_open and connections_interact in analytics-service.ts.
  assert.match(html, /also record when you open a paper's connections or its similar papers, and what you do in the connections map, such as switching to the list or centring the graph on another paper/);
});

test('the page says what the server keeps of the feed order ranked for a reader, where, for how long, and, up top too, that deleting the account leaves it to expire', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // worker/paper-feed.ts `rankingCache`: a walk's order lasts WALK_KEPT_MS from its last page.
  assert.match(html, /keeps the order it ranked for you, and how far down it you got, for up to 2 hours after your last page/);
  // wrangler.toml `[placement] region` places the fetch handler, and so this cache write, near
  // Frankfurt; Cloudflare picks the data center and may change it, so the page names no fixed city.
  assert.match(html, /kept in the cache of the Cloudflare data center where that server runs \(placed near Frankfurt; Cloudflare may move it to a nearby data center\)/);
  assert.match(html, /Deleting your account does not remove it sooner/);
  const summary = html.match(/<section class="lp-short".*?<\/section>/)?.[0] ?? '';
  assert.match(summary, /delete your account, and everything in it, [^<]*The feed order the server keeps for you is not deleted with it; it expires on its own, at most 2 hours after your last page/);
});

test("the page says the server counts a signed-in reader's requests per account, not only their volume", () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // The ledger keys per-account limits (feed, follows, embedding, provider minutes) by a SHA-256 of the uid.
  assert.doesNotMatch(html, /not who makes them/);
  assert.match(html, /counts them per account, under a hashed account identifier[^.]*three days/);
});

test('the page names the public pages a shared link opens as places for the Privacy button', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  const where = html.match(/with the <strong>Privacy<\/strong> button ([^.]*)\./)?.[1];
  assert.ok(where, 'the policy no longer says where the Privacy button is');
  assert.match(where, /welcome screens/);
  // The sentence Pablo approved on 2026-10-25, word for word.
  assert.ok(
    where.endsWith('screens and of the public pages a shared link opens: a paper, a list, an author, institution, journal, topic or project page, and the page for a link that no longer works'),
    where,
  );
  assert.doesNotMatch(where, /\bfeed\b/);
});

test('the page says figure lookups count against the caller address like the other public lookups', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // worker/source-api.ts gives /resources/figures a per-address allowance through worker/caller-quota.ts.
  assert.match(html, /When the in-app reader requests a paper's text or its PDF, an AI assistant sends a request to\s+PaperTok's MCP server, or a public request looks up\s+papers, paper figures,\s+open-access links or a shared page, that server uses the IP address/);
  // reserveCallerMinute (worker/caller-quota.ts) schedules every per-minute caller counter, figures included, for deletion a minute after its window.
  assert.match(html, /The arXiv, paper-figure and open-access lookup counters use the same cleanup schedule/);
});

test('the page describes who sees the once-per-account announcement until 0.4', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // Guests and accounts created at or after the effective time are not told (nudges.ts privacyNoticeOwed).
  assert.match(html, /Until PaperTok 0\.4, you will see the current announcement in the app if you sign in to an account created before the change took effect and have no record of seeing an announcement from 7 November 2026 or later/);
  assert.match(html, /Once your account has that record, later changes will appear here without another announcement on any device/);
  // PRIVACY_NOTICE_BASELINE_VERSION (src/legal/privacy-policy.ts) settles 2026-11-07 for every account.
  assert.match(html, /The announcement of the 7 November 2026 change is no longer shown, including to accounts that had not seen it/);
  // users/{uid}/settings/privacyNotice (src/services/privacy-notice-service.ts) is listed with the account's data.
  assert.match(html, /<td>The latest version of this policy whose change announcement you were shown<\/td>/);
  // Account deletion removes users/{uid}/settings, where the record lives (USER_SUBCOLLECTIONS in worker/account-deletion.ts).
  assert.match(html, /That deletes [^.]*the record of the latest policy announcement you were shown/);
});

test('the in-app notice announces the version this page is dated', () => {
  const html = stripHtmlComments(read('privacy.html'));
  const shown = html.match(/<p class="lp-updated">Last updated ([^<]+)\.<\/p>/)?.[1];
  assert.ok(shown, 'a "Last updated" date');
  assert.match(PRIVACY_POLICY_VERSION, /^\d{4}-\d{2}-\d{2}(\.\d+)?$/);
  const day = new Date(`${PRIVACY_POLICY_VERSION.slice(0, 10)}T00:00:00Z`);
  const dated = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(day);
  const revision = PRIVACY_POLICY_VERSION.split('.')[1];
  assert.equal(revision ? `${dated} (revision ${revision})` : dated, shown, 'a dated change to this page bumps PRIVACY_POLICY_VERSION and its summary in src/legal/privacy-policy.ts');
});

test('the current notice explains local editor retention and sharing with collaborators and the agent provider', () => {
  const notice = PRIVACY_POLICY_CHANGE.join(' ');
  assert.match(notice, /source projects, figures and notes on this Mac per account/i);
  assert.match(notice, /alongside compiled PDFs, history, drafts and project details/i);
  assert.match(notice, /Signing out leaves them/i);
  assert.match(notice, /deleting your account in the Mac app removes its local copies/i);
  assert.match(notice, /Connecting Overleaf stores its session on this Mac/i);
  assert.match(notice, /Sync and live editing share source, Reader notes and highlights with its collaborators/i);
  assert.match(notice, /source text, build logs and Reader annotation details it reads to its provider under your account/i);
});

test('the notice start is an ISO UTC instant that is not before the effective time', () => {
  // An unparsable start would let the notice open at once (privacyNoticeOwed compares against NaN).
  assert.match(PRIVACY_NOTICE_SHOWN_FROM, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  const from = Date.parse(PRIVACY_NOTICE_SHOWN_FROM);
  assert.ok(!Number.isNaN(from), 'it parses');
  assert.ok(from >= Date.parse(PRIVACY_POLICY_EFFECTIVE_AT), 'the notice does not start before the text is live');
});

test('the effective time is an ISO UTC instant no later than the day of the announced version', () => {
  assert.match(PRIVACY_POLICY_EFFECTIVE_AT, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  const at = new Date(PRIVACY_POLICY_EFFECTIVE_AT);
  assert.ok(!Number.isNaN(at.getTime()), 'it parses');
  // A page edited after midnight UTC may be dated later than the instant its text went live.
  const endOfVersionDay = Date.parse(PRIVACY_POLICY_VERSION.slice(0, 10) + 'T23:59:59.999Z');
  assert.ok(at.getTime() <= endOfVersionDay, 'the text went live no later than the day the page is dated');
});

test('the page says a sign-in that continues in the tab briefly keeps its trip in session storage', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // auth-identity-service.ts keeps { providerId, surface, returnTo } until the page comes back or is restored after Back.
  assert.match(html, /session storage briefly holds the provider, the part of the app that asked and the page to return to[^.]*removed when the page comes back[^.]*after Back/);
});

test('the in-app summary is short: at most three bullets, its lead change up front, the full list left to the page', () => {
  assert.ok(PRIVACY_POLICY_CHANGE.length >= 1 && PRIVACY_POLICY_CHANGE.length <= 3, 'one to three bullets');
  for (const bullet of PRIVACY_POLICY_CHANGE) {
    const sentences = bullet.match(/[.!?](\s|$)/g)?.length ?? 0;
    assert.ok(sentences >= 1 && sentences <= 2, `one or two sentences: "${bullet}"`);
  }
  // The dialog has to fit it on a phone's screen; the page has every detail.
  const characters = PRIVACY_POLICY_CHANGE.join(' ').length;
  assert.ok(characters <= 520, characters + ' characters');
  const { lead } = PRIVACY_POLICY_CHANGE_EVIDENCE;
  const at = PRIVACY_POLICY_CHANGE[0].indexOf(lead);
  assert.ok(at >= 0 && at < 40, `"${lead}" is in the first bullet's lead clause`);
});

test("every clause of the in-app summary is the page's own words", () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  const { clauses, unsaid } = PRIVACY_POLICY_CHANGE_EVIDENCE;
  assert.ok(clauses.length > 0, 'the summary names where on the page it comes from');
  const summary = PRIVACY_POLICY_CHANGE.join(' ');
  for (const [said, onPage] of clauses) {
    assert.ok(summary.includes(said), 'the summary says "' + said + '"');
    assert.match(html, onPage);
  }
  for (const [claim, why] of unsaid) assert.doesNotMatch(summary, claim, why);
});

test("the page says the Mac app's agent highlights stay in the account and out of Zotero, and what the Mac app keeps until sign-out", () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // use-passage-annotations.ts writes `kind: 'agent'` to users/{uid}/highlights; worker/zotero.ts leaves that kind out.
  assert.match(html, /Those highlights and notes are saved with your own highlights in your PaperTok account, marked as made by your agent/);
  assert.match(html, /Highlights made by the AI, and those your agent made in the Mac app, are not sent\./);
  // closeAccountSession clears the desktop notes, highlights, list order and settings answers (account-session.ts).
  assert.match(html, /The Mac app keeps more under your account identifier, and signing out clears it:[^.]*a record for each paper you read, liked, saved or put in Read later[^.]*highlights[^.]*the order you put your lists in[^.]*weekly totals for authors, whether Zotero is connected and whether Overleaf is signed in/);
});

test('the page distinguishes persistent editor projects and drafts from pending viewed-paper details', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  assert.match(html, /A local list keeps project details: paper identifiers, titles, authors, available abstracts, publication and citation information, source links and the last project activity time/);
  assert.match(html, /Details of a paper you only view wait in memory until a source project exists; changing accounts discards those pending details/);
  assert.match(html, /Signing out leaves the local copies, including the project list/);
  assert.match(html, /The Mac editor keeps unsaved drafts in the app's local storage under your account identifier, with a record for each paper and source project/);
  assert.match(html, /Closing the reader, quitting the app and signing out keep them/);
  assert.match(html, /A conflicting draft waits for your choice before it can be saved/);
  assert.match(html, /discarding a draft removes it/);
  assert.match(html, /Deleting the account from Settings in the Mac app removes that account's drafts, and clearing the app's local storage removes them too/);
  assert.match(html, /Drafts are not sent to Overleaf until they become saved edits and you synchronize or have enabled live editing/);
  assert.match(html, /Editor source, notes, drafts, project details and Overleaf sessions are not sent to PaperTok analytics/);
  assert.match(html, /PaperTok does not cloud-sync editor projects, their local history, drafts or the project list/);
});

test('Reader notes rendered into LaTeX are disclosed as exported and shared source, while the authoritative account notes stay separate', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  assert.match(html, /Notes become numbered footnotes in the compiled PDF, and highlights keep their colors/);
  assert.match(html, /In the edited Reader, your notes appear through the Reader's note controls/);
  assert.match(html, /The generated source files containing those notes and highlights are included in source exports/);
  assert.match(html, /including Reader notes and highlights, to Overleaf, where project collaborators can read it/);
  assert.match(html, /The original annotations remain in your PaperTok account; editing LaTeX does not change them there/);
  assert.match(html, /General paper and project notes have no selected passage and are not inserted as footnotes/);
  assert.match(html, /Any older source-only notes remain in private local metadata and are not included in exports or sent to Overleaf/);
  assert.match(html, /This includes Reader notes and highlights copied into source that the agent reads/);
  assert.match(html, /These Reader tools cannot list your existing highlights, remove them or write over them/);
  assert.match(html, /With editor access enabled, the agent can also read the saved Reader annotation details described below/);
  assert.match(html, /Opening the source project also gives the agent the saved annotation quotes, notes, colors and placement status, including annotations not yet placed in LaTeX/);
  assert.match(html, /Those annotation details go to the agent's provider even when they have not been inserted into source/);
  assert.doesNotMatch(html, /PaperTok gives it no way to list your highlights/);
});

test('the page names the sources the browser asks directly, ROR among them, and what they receive', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  // ror-service.ts, open-aire-service.ts, data-cite-service.ts, feed-publication-service.ts,
  // inspire-abstract-service.ts, europe-pmc-service.ts and orcid-service.ts fetch their APIs from the
  // browser; open-alex-client.ts sends OpenAlex through the Worker.
  assert.doesNotMatch(html, /Those queries <strong>do not leave from your browser/);
  assert.match(html, /the searches and lookups your browser sends straight to Crossref, DataCite, Europe PMC, INSPIRE, OpenAIRE, ORCID, ROR and Wikimedia/);
  assert.match(html, /your browser sends ROR the search text: for a search of three or more words, to recognise an institution named in it/);
  assert.match(html, /These sources receive the search text, names or identifiers looked up, your IP address and the headers your browser sends with any request/);
  assert.match(html, /<li><strong>ROR<\/strong> \(Research Organization Registry\)/);
});

test('the page lists the notice key among what the browser keeps and what removes it, and says it is remembered once shown', () => {
  const html = stripHtmlComments(read('privacy.html')).replace(/\s+/g, ' ');
  const storage = html.match(/<h2>Storage in your browser<\/h2>.*?<h2>/)?.[0] ?? '';
  // NudgeHost keeps the version once the dialog opens or the account's record says so
  // (recordPrivacyNoticeShown and adoptAccountNotice in utils/nudges.ts).
  assert.match(storage, /This browser also keeps, under your account identifier, a copy of the latest policy version whose announcement your account was shown[^.]*sign out and in again/);
  // deleteConfirmedAccount (components/settings) removes the key in the browser the account is deleted from.
  assert.match(storage, /Clearing the site's data removes the copy, and so does deleting the account from Settings in this browser/);
  const changes = html.match(/<h2>Changes<\/h2>.*?<\/p>/)?.[0] ?? '';
  assert.match(changes, /Once the announcement is shown, your account remembers that version however you close it/);
  assert.doesNotMatch(changes, /Hide for now/);
});
