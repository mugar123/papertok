/**
 * The version shown when a signed-in account is owed a notice
 * (see utils/nudges.ts). Until 0.4, later edits update the policy page silently
 * for accounts with a notice record at or after PRIVACY_NOTICE_BASELINE_VERSION.
 *
 * Whoever makes such a change to privacy.html sets the version to its new date
 * and rewrites the change to say the main changes since the previous version, in
 * at most three short bullets, the first leading with the change a reader would
 * most want to know. The dialog has to hold them on a phone's screen, so the full
 * list stays on the page. PRIVACY_POLICY_CHANGE_EVIDENCE below is rewritten with it.
 * Raising the date means re-reading `git diff <previous version>..HEAD --
 * privacy.html`, not only the commits you made: a merge brings in others'
 * edits to the page. privacy.test.ts fails while the version and the page's date
 * disagree. A second change on a day that already has a version takes a suffix
 * ('2026-10-25.2'), so the account record identifies the text behind the notice.
 */
export const PRIVACY_POLICY_VERSION = '2026-12-06';

/**
 * When the announced policy text went live, as an ISO UTC instant on or before
 * the day of the version (a page edited after midnight UTC is dated later than
 * its text went live). Only accounts created before it can be owed a notice.
 * Keep it at or AFTER the moment the page text behind everything the summary
 * announces is live in production, never before: an earlier instant skips the
 * accounts created between it and that moment who may still need a notice.
 * A later instant can also include accounts created under the new text. Page
 * text that only describes this notice does not count, nor does the notice's
 * own deploy. When the announced text ships in the same PR, that moment is
 * not known yet: set a time after the merge, raise it before merging if the
 * merge slips, and lower it to the deployment's success time once it is live.
 * Whenever a change to the page needs announcing, bump the page's date,
 * PRIVACY_POLICY_VERSION and this instant together.
 *
 * The page's 5 November text adds, since 3 November, the in-app reader
 * (#424): a paper's text comes through PaperTok's server, while its figures,
 * and a PDF shown on a computer, load straight from the repository, which
 * receives the reader's IP address; and the Wikidata and Wikipedia lookups the
 * explorer's pages (already on main, undescribed until now) and the reader's
 * author preview make from the browser, which Asier chose on 2026-11-05 to
 * describe rather than route through the Worker.
 *
 * Version 2026-11-07 adds what the email subscription stores when the digest
 * is filled from the subjects a reader chose, and that it is kept in Workers KV
 * or, once moved, a Durable Object of the account (ENG-163, #442), and what
 * usage analytics records when a paper opens in the app's viewer (#458). The
 * email wording holds for both deploy phases, so phase 2 needs no new notice.
 * Both texts ship with #442, which merges before #458 so that no build sends
 * viewer events before this notice. This instant follows the rule above: it
 * stands after #442's merge, at the last moment the version's day allows. If the merge
 * falls after it, move the page's "Last updated" date, PRIVACY_POLICY_VERSION
 * and this instant to the merge day before merging; once Vercel reports the
 * merge live, lower this instant to that success time.
 *
 * Version 2026-11-12 adds custom feeds: the feeds a reader creates, kept with
 * the account; what a request for one of those feeds sends; the papers removed
 * from a feed, kept in the browser and sent with that feed's requests; that an
 * author, topic, journal or keyword search put in a feed joins the list of
 * things the catalogue collects papers for, as a follow does (journals joined
 * the same day, without a version of their own); and the three usage events:
 * creating or opening a feed records its order, creating one also the counts of
 * what it holds, deleting one only that it happened, and none records its
 * name. The text ships with the frontend pull request of custom feeds
 * (ENG-197); the Worker half is #476. This instant follows the rule above: it
 * stands after that merge, at the last moment the version's day allows. If the
 * merge falls after it, move the page's "Last updated" date,
 * PRIVACY_POLICY_VERSION and this instant to the merge day before merging; once
 * Vercel reports the merge live, lower this instant to that success time.
 *
 * Version 2026-11-14 withdraws a sentence of 2026-11-12: a request for one of
 * the reader's own feeds sent no filter of the papers they viewed, and a
 * refresh of the feed now sends one, so the feed starts with the papers they
 * have not seen (Nicolás chose the announcement on 2026-11-14). It also
 * announces the metadata of the papers in the reader's lists and favorites
 * that the browser keeps since #502. The page's mentions of journals in a
 * feed (#493) and of the Most recent tab (#478) joined the 2026-11-12 text
 * without a version and are not announced. The text ships with the pull
 * request that makes a custom feed's refresh skip seen papers. This instant
 * follows the rule above: it stands after that merge, at the last moment the
 * version's day allows. If the merge falls after it, move the page's "Last
 * updated" date, PRIVACY_POLICY_VERSION and this instant to the merge day
 * before merging; once Vercel reports the merge live, lower this instant to
 * that success time.
 *
 * Version 2026-11-15 adds Zotero: the encrypted key and the item and note keys
 * kept while a reader has Zotero connected, what a send gives Zotero, and the
 * usage event that records only whether a send worked. It takes its own
 * version because 2026-11-14 went live with the feed refresh notice. This
 * instant follows the rule above for a text that ships with its own pull
 * request.
 *
 * Version 2026-11-20 adds ORCID: the iD and the record's name kept while a
 * reader has ORCID connected, the access token that is not stored, and My
 * profile, shown only to the reader, whose works the browser loads from
 * ORCID's public API, with the works OpenAlex links to the iD and the
 * identifiers of those the reader marks as theirs or not. It ships with the
 * pull request that adds the ORCID routes and My profile, and this instant
 * follows the rule above for such a text: it stands at the end of the day
 * the merge is planned for. If the merge falls after it, move the page's
 * "Last updated" date, PRIVACY_POLICY_VERSION and this instant to the merge
 * day before merging, and lower it to the deployment's success time once it
 * is live.
 *
 * Version 2026-11-20.2 adds the reading level, broad areas of interest and
 * optional role linked to an account in survey analytics (#526). Since the
 * first 20 November version, My profile also lists citing papers and frequent
 * coauthors (#527). The survey text ships with this PR, so its provisional
 * cutoff is the last whole second of the planned merge day. If the merge slips
 * past the cutoff, move the date, version and cutoff to the merge day.
 * Set the cutoff to the deployment's success time once the text is live.
 *
 * Version 2026-11-20.4 adds weekly save contributions from verified-email
 * accounts, the default-on setting and how readers can exclude future saves.
 * The text ships with #531. Use the end of the planned merge day until the
 * deployment succeeds, then use its success time. If the merge slips to a
 * later UTC day, update the page date, version and cutoff before merging.
 *
 * Version 2026-11-20.5 adds Anthropic and its processing regions. The same
 * provisional cutoff applies until the page ships with #532.
 *
 * Version 2026-11-20.6 describes the browser's week-one return mark and the
 * existing PostHog events used to measure returns. Version 2026-11-20.7 adds
 * account and browser storage of interest priorities, mix and area levels,
 * including guest choices awaiting sign-in.
 * Version 2026-11-20.8 adds the optional ORCID citation lookup for weekly emails.
 * Version 2026-11-20.9 adds the session sample for activity before a profile loads.
 *
 * Version 2026-11-23.10 adds the daily per-address share of the OpenAlex
 * allowance, kept under a protected identifier derived from the address and the
 * day and scheduled for deletion within three days, and says that Cloudflare's
 * 30-day recovery history may keep a deleted request counter of any kind. It
 * ships with #578 in the 23 November release batch, so this instant stands at
 * the last moment of that day. If the merge slips to a later UTC day, move the
 * page's "Last updated" date, this version and this instant to the merge day
 * before merging, and lower this instant to the deployment's success time once
 * it is live. Its summary also carries the point of the 20 November text that
 * Pablo asked to repeat (rewrites and explanations by Anthropic may run outside
 * the EU), which accounts without a notice record since 7 November may not have
 * seen. The page text is live from the merge, but the notice waits for
 * PRIVACY_NOTICE_SHOWN_FROM below: Pablo asked on 2026-11-23 that it appear no
 * earlier than 30 November, with the 0.4 changes. That instant says when the
 * dialog may open, not who is owed it: who is still decided by this instant.
 *
 * Version 2026-11-23.11 adds Voice in the reader (ENG-119): the paragraph text
 * sent to Cartesia, or to ElevenLabs, which keeps it in its request history,
 * when Cartesia cannot answer; the audio PaperTok stores in R2 and plays to
 * every listener of the same paragraph; and the usage event that records only
 * that a paper was read aloud. Asier authorized both providers and what they
 * receive on 2026-11-17, first as version 2026-11-17. It ships with the
 * read-aloud pull request after 2026-11-23.10, and its summary carries that
 * version's points too, since the notice for 2026-11-23.10 has not opened yet.
 * The same rule applies: if the merge slips to a later UTC day, move the page's
 * date, this version and the instant below to the merge day before merging.
 *
 * Version 2026-11-24.12 says PaperTok no longer asks for or uses Essential and
 * Curiosity choices, the feed mix or reading levels by area (ENG-229), and that
 * saving interests removes what an account still holds. It also dates the
 * page text #605 removed with AI translation (ENG-230): the translation request
 * to Anthropic, its daily counter and the browser's remembered language. Both
 * collect less, so the summary keeps the changes of 2026-11-23.10 and .11,
 * whose notice has not opened yet, and this instant stays where they put it.
 *
 * Version 2026-11-24.13 takes out the page's three mentions of followed
 * journals: a reader no longer follows a journal, and the journal follows
 * stored are deleted. It also collects less, so the summary and this instant
 * stay as 2026-11-24.12 left them.
 *
 * Version 2026-11-25.14 says the account also keeps the latest app version the
 * fit survey was shown for, and deletes it with the account (ENG-249), so the
 * survey is asked once per version across devices. Before, only each browser
 * kept that version. It is one version string, no answer, used only to ask
 * less often, so the summary and this instant stay as 2026-11-24.12 left them.
 *
 * Version 2026-11-26.15 describes the agent token of the MCP server (ENG-91):
 * an AI assistant a reader connects to their account receives that account's
 * lists and custom feed definitions when it asks, and its calls, and the
 * requests for a token, are counted per account under an identifier derived
 * from the account and the minute; requests for a token are counted per
 * address too. With a token that was asked for with a write scope the
 * assistant can create private lists and custom feeds in the account and add
 * papers to private lists, which are stored as the reader's own are and
 * counted per account and day; it cannot publish or delete. The reader can
 * delete those lists and feeds, and the copies of the papers stay until the
 * account is deleted, as the copies of the reader's own saves do. The Worker
 * answers such a request once this version is deployed, and no code in this
 * repository asks for a token yet. Nicolás decided on 2026-11-26 that the
 * notice, which has not opened yet, announces it: the second bullet says it,
 * and the third keeps the OpenAlex count and the Anthropic point without the
 * deletion schedule and Cloudflare's recovery history, which stay on the page,
 * so the three fit the dialog. This instant follows the rule above for a text
 * that ships with its own pull request: Vercel reported #631 deployed at
 * 10:01:15Z on 26 November, and the instant stands a few minutes later
 * because that status does not say when papertok.app began serving it.
 *
 * Version 2026-11-26.16 describes the Mac app's chat with the reader's own
 * agent (Claude Code, Codex or Antigravity): the messages, the open paper's
 * text, the project's name and notes and the titles of its other chats go to
 * that agent and from it to its provider, under the reader's own account with
 * them; the agent can read the project's folder; the chats, notes and paper
 * copies stay in the app's folder on that Mac, per account, until the project
 * or the account is deleted there; and the account keeps the version of the
 * Mac app's announcement of it that it was shown (`settings/agentIntro`,
 * #633). Nicolás authorized storing and sending this on 2026-11-26. The
 * notice's second bullet already announces the assistant a reader connects,
 * the three bullets are at the dialog's limit, and what reaches PaperTok's
 * servers is the key requests and MCP calls 2026-11-26.15 already describes
 * and the one-version record, so the summary and this instant stay as
 * 2026-11-26.15 left them.
 *
 * Version 2026-11-27.17 ships with the Mac app 0.1.21. It adds the highlights
 * and notes the reader's agent makes in the open paper when Settings → Agents
 * allows it (on by default): they are stored with the reader's highlights in
 * the account as `kind: 'agent'`, a note is text the agent's model wrote, and
 * Zotero sends leave them out. It also adds the files a reader copies into a
 * project, which stay on that Mac and reach the agent's provider only through
 * the agent, and puts back what the Mac app keeps on that Mac per account
 * (notes, tags, saved and Read later state, highlights, list order, the
 * weekly-totals and Zotero answers), which the Mac tree's versions 14 and 15
 * described and 2026-11-26.16 left out. The agent's highlights are new data in
 * the account written by an AI model, so the second bullet now announces them
 * and says the setting starts on. To keep the three bullets within the
 * dialog's limit, the first drops "in the reader" and a "your" and says
 * "plays" for "listens to", and the third drops "now".
 * It also corrects the claim that searches and lookups never leave the
 * browser: the browser asks Crossref, DataCite, Europe PMC, INSPIRE, OpenAIRE,
 * ORCID and ROR directly, with paper, project or institution identifiers,
 * institution names and, for ROR, OpenAIRE and Crossref, search text, and ROR
 * receives every search of three or more words that runs the Papers or
 * Authors results. None of it carries account data. The summary, at its
 * 520-character limit, leaves it out until Nicolás decides whether to
 * announce it; record that decision here.
 *
 * Version 2026-12-02 adds public author photos, verified external portrait
 * sources and private upload ownership records. The cutoff records when the
 * updated policy was confirmed live, before uploads were activated.
 * Version 2026-12-02.2 adds local editor projects, notes, drafts and project
 * details, Reader notes and highlights rendered in exported or shared source,
 * Overleaf session storage and collaboration, and source text, build logs and
 * Reader annotation details sent through the reader's agent.
 * Its cutoff is provisional until the updated app and policy are published.
 *
 * Version 2026-12-04 adds that the Mac app keeps, with each chat, what became
 * of each version the agent offered for the Reader (added, kept in the chat or
 * not added, why, and any error message), and that the agent's next turn in
 * that chat is told that outcome, with up to 400 characters of the error when
 * the paper did not compile or the change was refused. Nicolás decided on
 * 2026-12-04 not to announce it, so the summary, this instant and
 * PRIVACY_NOTICE_SHOWN_FROM stay as 2026-12-02.2 left them.
 *
 * Version 2026-12-05 adds that when the edited version is shown as a PDF,
 * because the paper's template has no Reader text, the text included with a
 * turn of the reader's agent is the published original's and not that
 * version's. Nothing new is stored or sent. Nicolás decided on 2026-12-05 not
 * to announce it, so the summary, this instant and PRIVACY_NOTICE_SHOWN_FROM
 * stay as 2026-12-02.2 left them.
 *
 * Version 2026-12-05.2 adds that the Mac app keeps, per account on that Mac,
 * whether Overleaf is signed in, beside the weekly-totals and Zotero answers,
 * so Settings and the editor can show it while they check. The Overleaf name
 * and email are not kept there, and nothing new leaves the Mac. It is not
 * announced, so the summary, this instant and PRIVACY_NOTICE_SHOWN_FROM stay
 * as 2026-12-02.2 left them.
 *
 * Version 2026-12-06 (main's 2026-12-06.17) says how For you uses a connected ORCID's public
 * works (#636, kept in `users/{uid}/orcid/works`: up to 10 works and up to
 * 1,000 work identifiers, deleted on disconnect), now that the ORCID
 * invitation (#568) and My profile say they can help shape For you; Pablo
 * approved both on 2026-12-04. It also lists the browser-only record of
 * whether the account answered that invitation. Neither is something the
 * notice's three bullets announce, and they are at the dialog's limit, so
 * the summary, this instant and PRIVACY_NOTICE_SHOWN_FROM stay as 2026-12-02.2 left them.
 */
export const PRIVACY_POLICY_EFFECTIVE_AT = '2026-12-02T23:59:59Z';

/**
 * The earliest instant (ISO UTC) at which the in-app notice may open, read
 * against the reader's own clock (privacyNoticeOwed in utils/nudges.ts). Until
 * then nobody is owed it, and no account is asked for its record. A clock set
 * ahead shows it early, one set behind shows it late; the page itself is
 * unaffected. Release 0.4 replaces the once-per-account rule and decides what
 * becomes of it; set a new one only when a notice has to wait for something the
 * page does not.
 */
export const PRIVACY_NOTICE_SHOWN_FROM = '2026-12-02T23:59:59Z';

/**
 * Notices through this version are retired for every account. A recorded
 * version at or after it counts as a notice shown. The 2026-11-07 notice went
 * live at 08:04Z that day when only each browser remembered it, so a reader
 * who had seen it would have seen it again on every new browser or device.
 * Pablo retired that notice for all accounts on 2026-11-07 (ENG-196).
 * Keep this date. Raising it would retire later notices and could make
 * accounts with older records eligible to see another notice.
 */
export const PRIVACY_NOTICE_BASELINE_VERSION = '2026-11-07';

/** At most three short bullets, the dialog's whole message, in display order. */
export const PRIVACY_POLICY_CHANGE: readonly string[] = [
  'The Mac editor keeps source projects, figures and notes on this Mac per account, alongside compiled PDFs, history, drafts and project details. Signing out leaves them; deleting your account in the Mac app removes its local copies.',
  'Connecting Overleaf stores its session on this Mac. Sync and live editing share source, Reader notes and highlights with its collaborators.',
  'When editing, your agent sends source text, build logs and Reader annotation details it reads to its provider under your account.',
];

/** Each notice clause names the page text supporting it. */
export const PRIVACY_POLICY_CHANGE_EVIDENCE: {
  lead: string;
  clauses: readonly (readonly [said: string, onPage: RegExp])[];
  unsaid: readonly (readonly [claim: RegExp, why: string])[];
} = {
  lead: 'The Mac editor keeps source projects',
  clauses: [
    ['The Mac editor keeps source projects, figures and notes on this Mac per account', /The Mac LaTeX editor stores source projects, their figures and local copies of your Reader notes on this Mac, separately for each PaperTok account/],
    ['alongside compiled PDFs, history', /It also keeps compiled PDFs, edited Reader text with its figures, and local version history in that account's project/],
    ['drafts', /The Mac editor keeps unsaved drafts in the app's local storage under your account identifier/],
    ['project details', /A local list keeps project details: paper identifiers, titles, authors, available abstracts, publication and citation information, source links and the last project activity time/],
    ['Signing out leaves them', /Signing out leaves the local copies/],
    ['deleting your account in the Mac app removes its local copies', /Deleting your account in the Mac app removes that account's editor copies on this Mac/],
    ['Connecting Overleaf stores its session on this Mac', /Connecting Overleaf stores its session on this Mac in your account's private editor folder/],
    ['Sync and live editing share source, Reader notes and highlights with its collaborators', /Sync and live editing send that source, including Reader notes and highlights, to Overleaf, where project collaborators can read it/],
    ['When editing, your agent sends', /When you ask your agent to work in the editor, it can read the open paper's LaTeX project and edit a private copy of it through PaperTok's local tools, including translating text/],
    ['source text, build logs', /Source text it reads goes to that agent's provider under your own account\. Build logs returned by its tools also go to that provider and may include source excerpts/],
    ['Reader annotation details it reads to its provider under your account', /Opening the source project also gives the agent the saved annotation quotes, notes, colors and placement status, including annotations not yet placed in LaTeX\. Those annotation details go to the agent's provider even when they have not been inserted into source/],
  ],
  unsaid: [
    [/signing out (deletes|removes)/i, 'sign-out retains source and the saved Overleaf session'],
    [/all copies|every device/i, 'account deletion on this Mac does not remove exports or other devices'],
    [/all (papers|source).*automatically/i, 'the agent reads source when it uses the editor tools'],
  ],
};
