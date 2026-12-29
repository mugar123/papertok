import { EMAIL_NOT_CONFIGURED_CODE, emailServiceState } from './email-health.ts';
import { PRIVACY_NOTICE_BASELINE_VERSION } from '../legal/privacy-policy.ts';

type NudgeStorage = Pick<Storage, 'getItem' | 'setItem'>;
/**
 * The feed chooses one notice per visit. An explicit answer dismisses email
 * reminders on this device and ORCID reminders for the signed-in account.
 * An email reminder requires a confirmed problem from the health endpoint.
 */

export const NUDGE_DISMISSED_KEY = 'papertok_nudges_dismissed';

/** A minute of reading before anything asks for attention. */
export const NUDGE_DWELL_MS = 60_000;

function browserStorage() {
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function resolveStorage(storage: NudgeStorage | null | undefined) {
  return storage === undefined ? browserStorage() : storage;
}

/** The ids this device has already answered. Anything else reads as none. */
export function readDismissedNudges(storage?: NudgeStorage | null) {
  try {
    const raw = resolveStorage(storage)?.getItem(NUDGE_DISMISSED_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/** Keep the dismissal for this visit even if the browser blocks storage. */
export function rememberNudgeDismissal<T>(id: T, storage?: NudgeStorage | null) {
  const next: (string | T)[] = readDismissedNudges(storage);
  if (!next.includes(id)) next.push(id);
  try {
    resolveStorage(storage)?.setItem(NUDGE_DISMISSED_KEY, JSON.stringify(next));
  } catch {
    // The visit's own state is the fallback; nothing else to do here.
  }
  return next;
}

const PRIVACY_NOTICE_KEY = 'papertok_privacyNotice';

// The account's own record (users/{uid}/settings/privacyNotice) says which
// version it was shown, on any device; this key is this browser's copy, so a
// reader it already covers is settled without asking the account. Neither is a
// consent: they record that a notice was on screen, not that it was accepted.
// Unlike the nudges above, kept per reader: each account that signs in on this
// device has to be told separately. It is not swept at sign-out, so signing in
// again does not repeat a notice already shown. Deleting the account does
// remove it (forgetPrivacyNotice).
function privacyNoticeKey(uid: string) {
  return `${PRIVACY_NOTICE_KEY}:${encodeURIComponent(uid)}`;
}

/** The newest policy version this reader was shown the notice for on this device, if any. */
export function readPrivacyNoticeAck(uid: string, storage?: NudgeStorage | null) {
  try {
    return resolveStorage(storage)?.getItem(privacyNoticeKey(uid)) ?? null;
  } catch {
    return null;
  }
}

/** For a deleted account: its uid has no business staying in this browser. */
export function forgetPrivacyNotice(uid: string, storage?: (NudgeStorage & Pick<Storage, 'removeItem'>) | null) {
  try {
    (storage === undefined ? browserStorage() : storage)?.removeItem(privacyNoticeKey(uid));
  } catch {
    // Clearing site data removes it too.
  }
}

/**
 * Orders policy versions ('2026-10-25', '2026-10-25.2'): by date, then by the
 * numeric suffix, so '.10' follows '.2'. A value that is not a version covers
 * nothing, so it reads as older than every version.
 */
function policyVersionRank(version: string | null) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?$/.exec(version ?? '');
  return match ? { day: match[1], suffix: Number(match[2] ?? 0) } : null;
}

export function policyVersionCovers(acknowledged: string | null, version: string) {
  const had = policyVersionRank(acknowledged);
  const owed = policyVersionRank(version);
  if (!had || !owed) return acknowledged === version;
  return had.day !== owed.day ? had.day > owed.day : had.suffix >= owed.suffix;
}

/**
 * Keeps the newest version shown: another tab still running an older bundle
 * must not write its version over a newer one this reader was shown.
 */
export function rememberPrivacyNotice(uid: string, version: string, storage?: NudgeStorage | null) {
  try {
    const target = resolveStorage(storage);
    if (policyVersionCovers(readPrivacyNoticeAck(uid, target), version)) return;
    target?.setItem(privacyNoticeKey(uid), version);
  } catch {
    // The dialog still stays open until it is closed; it returns next visit.
  }
}

/**
 * Called by NudgeHost after each commit: once the privacy dialog is open on
 * screen for a signed-in account, `version` counts as told for that account,
 * however the dialog is then closed (Got it, the X, Escape, a press outside,
 * Back, or closing the tab). It is written to this browser and handed to
 * `saveToAccount` for the account's own record. A failed save is reported and
 * left: this browser's copy still settles it here, and another device may show
 * it once more. Nothing is recorded before it opens or without an account.
 */
export function recordPrivacyNoticeShown({ uid, dialogOpen, version, storage, saveToAccount }: { uid: string | null | undefined; dialogOpen: boolean; version: string; storage?: NudgeStorage | null; saveToAccount: (uid: string, version: string) => Promise<void> }) {
  if (!dialogOpen || !uid) return;
  rememberPrivacyNotice(uid, version, storage);
  saveToAccount(uid, version).catch((error: unknown) => {
    console.warn('Could not record in the account that the privacy notice was shown', error);
  });
}

/** Copies the version actually seen to the account, including the browser-only baseline. */
export function syncLocalPrivacyNotice({ uid, storage, saveToAccount }: { uid: string; storage?: NudgeStorage | null; saveToAccount: (uid: string, version: string) => Promise<void> }) {
  const shown = readPrivacyNoticeAck(uid, storage);
  if (shown && policyVersionCovers(shown, PRIVACY_NOTICE_BASELINE_VERSION)) return saveToAccount(uid, shown);
  return undefined;
}

/**
 * Whether a reader still has to hear about policy `version`. Versions through
 * the baseline are retired for everyone. Until 0.4, a recorded version at or
 * after the baseline settles later changes too. Only signed-in
 * accounts are told: a guest has no creation date, so a first-time visitor
 * could not be told apart from someone who read the old policy. An account
 * created at or after `effectiveAt` (an ISO instant: when the change went
 * live) started under the policy as it is and has nothing to be told; one whose
 * creation time is unknown is told. Nobody is told before `shownFrom` (an ISO
 * instant, read against `now`, the reader's clock in milliseconds): the notice
 * waits for it, whatever the effective instant says.
 */
export function privacyNoticeOwed({ version, effectiveAt, shownFrom, now = Date.now(), acknowledged, accountCreated, signedIn }: { version: string; effectiveAt: string; shownFrom?: string; now?: number; acknowledged: string | null; accountCreated?: string | null; signedIn: boolean }) {
  if (!signedIn || policyVersionCovers(PRIVACY_NOTICE_BASELINE_VERSION, version)) return false;
  if (shownFrom && now < new Date(shownFrom).getTime()) return false;
  // Release 0.4 replaces this rule with material-change notices, capped at one per account per day.
  if (policyVersionCovers(acknowledged, PRIVACY_NOTICE_BASELINE_VERSION)) return false;
  const created = accountCreated ? new Date(accountCreated) : null;
  if (!created || Number.isNaN(created.getTime())) return true;
  return created.getTime() < new Date(effectiveAt).getTime();
}

/**
 * Whether the privacy dialog may be on screen: signed in, onboarded and with a
 * profile that loaded. While the profile read has failed, ProtectedRoute shows
 * its retry screen instead of the feed, so the dialog has no feed to open over
 * (app.tsx's showNavbar asks the same).
 */
export function visitReaderReady({ user, loading, onboardingComplete, profileLoadError }: { user: unknown; loading: boolean; onboardingComplete: boolean; profileLoadError: string | null }) {
  return Boolean(user) && !loading && onboardingComplete && !profileLoadError;
}

/**
 * The account's own record of the newest version it was shown, as read for
 * `uid`: `version` is null when the account has none.
 */
export interface AccountNoticeRecord { uid: string; version: string | null }

/**
 * Takes the account's answer for `uid`: what it records is kept as this
 * browser's copy, so the next visit here is settled without asking again, and
 * the record NudgeHost holds for the visit is handed back.
 */
export function adoptAccountNotice(uid: string, version: string | null, storage?: NudgeStorage | null): AccountNoticeRecord {
  if (version) rememberPrivacyNotice(uid, version, storage);
  return { uid, version };
}

/**
 * The record NudgeHost holds once the privacy dialog is open: `version` counts
 * as told for the rest of the visit, whatever this browser and the account then
 * manage to keep, so leaving the feed with the dialog open and coming back does
 * not open it again. Before it opens, without an account, or once held, it is
 * `account` itself, so the render that calls it settles.
 */
export function heldAccountNotice({ dialogOpen, uid, version, account }: { dialogOpen: boolean; uid: string | null | undefined; version: string; account: AccountNoticeRecord | null }): AccountNoticeRecord | null {
  if (!dialogOpen || !uid || (account?.uid === uid && account.version === version)) return account;
  return { uid, version };
}

/**
 * Asks the account for its record (`read`) and adopts the answer
 * (adoptAccountNotice). `'failed'` for a failed read, which is reported and
 * never taken for an account with no record. Null for an answer that lands
 * after `signal` was aborted (the reader signed out or switched account, or
 * the host unmounted), which is dropped unadopted and unreported.
 */
export async function loadAccountNotice({ uid, read, signal, storage }: { uid: string; read: (uid: string, signal: AbortSignal) => Promise<string | null>; signal: AbortSignal; storage?: NudgeStorage | null }): Promise<AccountNoticeRecord | 'failed' | null> {
  try {
    const version = await read(uid, signal);
    return signal.aborted ? null : adoptAccountNotice(uid, version, storage);
  } catch (error) {
    if (signal.aborted) return null;
    console.warn('Could not read whether the privacy notice was shown', error);
    return 'failed';
  }
}

/**
 * Whether the visit still waits for the account's answer (chooseVisitNotice's
 * `privacyPending`): the account is being asked (`ask-account`) and its read
 * for this uid has not failed. A failed read is not repeated in the visit, so
 * the notice cannot become owed in it, and waiting on would only keep a nudge
 * from the visit.
 */
export function accountAnswerPending({ status, uid, failedFor }: { status: 'settled' | 'ask-account' | 'owed'; uid: string | null | undefined; failedFor: string | null }) {
  return status === 'ask-account' && Boolean(uid) && failedFor !== uid;
}

/**
 * Where the privacy notice stands for the signed-in reader, from what NudgeHost
 * knows: `settled` (not owed), `ask-account` (only the account's own record can
 * tell) or `owed`. Kept here so the arguments that decide who is told are
 * tested, not only the rule itself.
 *
 * The baseline, then this browser's copy for the uid, then the account's
 * creation time settle it without asking the account, so a version the
 * baseline covers, a new account and a reader this browser already told never
 * make that read. Otherwise it waits for the account's record (`account`),
 * which counts only for the same uid: before it is read, while a read has
 * failed or when it belongs to the previous account, nothing is owed, so the
 * dialog never opens on a guess and then has to be taken back.
 */
export function privacyNoticeStatus({ user, signedIn, version, effectiveAt, shownFrom, now, account, storage }: { user: { uid: string; metadata?: { creationTime?: string | null } } | null | undefined; signedIn: boolean; version: string; effectiveAt: string; shownFrom?: string; now?: number; account: AccountNoticeRecord | null; storage?: NudgeStorage | null }): 'settled' | 'ask-account' | 'owed' {
  if (!user) return 'settled';
  const told = (acknowledged: string | null) => !privacyNoticeOwed({
    version,
    effectiveAt,
    shownFrom,
    now,
    acknowledged,
    accountCreated: user.metadata?.creationTime,
    signedIn,
  });
  if (told(readPrivacyNoticeAck(user.uid, storage))) return 'settled';
  if (account?.uid !== user.uid) return 'ask-account';
  return told(account.version) ? 'settled' : 'owed';
}

/** The only route a notice is picked on, and the privacy dialog shown on. */
const NUDGE_PATH = '/feed';

/**
 * Whether `pathname` is the feed route. React Router (and app.tsx, which sets no
 * caseSensitive) also match '/feed/', '/Feed' and '/FEED'.
 */
function isFeedPath(pathname: string) {
  return pathname.replace(/\/+$/, '').toLowerCase() === NUDGE_PATH;
}

/**
 * Who may be told or asked something, and where each notice may be chosen.
 * `signedIn` is an account signed in and onboarded, also while its profile
 * read has failed; the minute of reading runs while it is true. The email
 * nudge keeps the rule it had before the privacy notice existed: chosen at
 * '/feed' exactly. The privacy notice is chosen on every spelling of the feed
 * route (isFeedPath). While the profile read has failed it is not shown
 * (visitReaderReady), and it keeps the visit's turn until a retry loads the
 * profile, as it does while the feed has no cards.
 */
export function visitChoiceGates({ user, loading, onboardingComplete, pathname }: { user: unknown; loading: boolean; onboardingComplete: boolean; pathname: string }) {
  const signedIn = Boolean(user) && !loading && onboardingComplete;
  return { signedIn, nudge: signedIn && pathname === NUDGE_PATH, privacy: signedIn && isFeedPath(pathname) };
}

// The desktop reader and citation graph share the toolbar, but still cover the feed a nudge belongs to.
export function modalIsOpen(root: { querySelector(selector: string): unknown }) {
  return root.querySelector('[aria-modal="true"], .pdf-overlay[data-open], .related-sheet--window[data-open]:not([data-under-reader])') !== null;
}

/**
 * Whether the privacy dialog is open. It opens when the notice is on screen
 * (`shown`), the feed shows its first cards (`cardsShown`) and no other modal is
 * open, so it never lands over the feed's loading or error screen, a paper or
 * another dialog: it waits for the cards, and for that dialog to close. Once
 * open it stays open, under any modal opened over it, until the reader closes
 * it or leaves the feed. `wasOpen` is the value this returned on the previous
 * render; `cardsShown`, `modalOpen` and `tabVisible` only matter while the
 * dialog is closed (open, it is a modal itself). A hidden tab does not open it:
 * opening records the version as told, and nobody would have seen the notice.
 * The survey dialog opens and stays open on the same terms.
 */
export function privacyDialogOpen({ shown, cardsShown, modalOpen, tabVisible, wasOpen }: { shown: boolean; cardsShown: boolean; modalOpen: boolean; tabVisible: boolean; wasOpen: boolean }) {
  return shown && (wasOpen || (cardsShown && !modalOpen && tabVisible));
}

/**
 * Whether the feed's cards stay on screen as the privacy dialog closes. They do
 * while a ready reader (visitReaderReady) is still on the feed route, which is
 * when the dialog closed because the reader closed it.
 * Otherwise it closed because the feed is going: another route (each pathname
 * mounts its own page, which plays its exit before it unmounts), a sign-out or
 * the profile retry screen. Those cards leave with it (visible-time.ts).
 */
export function feedCardsStay({ readerReady, pathname }: { readerReady: boolean; pathname: string }) {
  return readerReady && isFeedPath(pathname);
}

/**
 * The arguments NudgeHost passes to setCardsCovered (visible-time.ts): the cards
 * are covered while the dialog is open. Once it closes they count again if they
 * stay (feedCardsStay), and otherwise leave paused with the feed.
 */
export function privacyCardsCover({ dialogOpen, cardsStay }: { dialogOpen: boolean; cardsStay: boolean }): [covered: boolean, options: { leaving: boolean }] {
  return [dialogOpen, { leaving: !dialogOpen && !cardsStay }];
}

export const PRIVACY_NOTICE_ID = 'privacy-change';

/** The product-market fit survey (utils/pmf-survey.ts), picked like a nudge and shown like the privacy dialog. */
export const PMF_SURVEY_ID = 'pmf-survey';

/** The Mac app's announcement of the reader's own agent (agent-intro.ts), shown like the privacy dialog. */
export const AGENT_INTRO_ID = 'agent-intro';

/** The notice that tells a reader without a connected ORCID iD what connecting gives them. */
export const ORCID_NUDGE_ID = 'orcid-connect';

const ORCID_NUDGE_KEY_PREFIX = 'papertok_orcidNudgeDismissed:';

// Unlike the device-wide list above, this answer belongs to the account: it is
// about that account's own profile, so another account signing in on this
// browser is asked on its own. Like the privacy notice and the survey version,
// it is kept across sign-outs, so signing in again does not ask again, and an
// account deletion removes it (forgetOrcidNudge).
function orcidNudgeKey(uid: string) {
  return `${ORCID_NUDGE_KEY_PREFIX}${encodeURIComponent(uid)}`;
}

/** Whether this account has answered the ORCID notice on this browser. Unreadable storage reads as not answered. */
export function orcidNudgeAnswered(uid: string | null | undefined, storage?: NudgeStorage | null) {
  if (!uid) return false;
  try {
    return resolveStorage(storage)?.getItem(orcidNudgeKey(uid)) === '1';
  } catch {
    return false;
  }
}

/** Remembers that this account answered the ORCID notice. A failed write leaves the visit's own state as the fallback. */
export function rememberOrcidNudgeAnswer(uid: string, storage?: NudgeStorage | null) {
  try {
    resolveStorage(storage)?.setItem(orcidNudgeKey(uid), '1');
  } catch {
    // The visit's choice is spent; the next visit asks again.
  }
}

/** For a deleted account: its uid has no business staying in this browser. */
export function forgetOrcidNudge(uid: string, storage?: (NudgeStorage & Pick<Storage, 'removeItem'>) | null) {
  try {
    (storage === undefined ? browserStorage() : storage)?.removeItem(orcidNudgeKey(uid));
  } catch {
    // Clearing site data removes it too.
  }
}

function calendarDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Whether `now` falls on a later calendar day (on this device) than the one
 * the account was created, so the account's first session is behind it. An
 * unknown or unreadable creation time is not past it: nothing is offered on a
 * guess.
 */
export function pastFirstSession(accountCreated: string | null | undefined, now: Date) {
  const created = accountCreated ? new Date(accountCreated) : null;
  if (!created || Number.isNaN(created.getTime())) return false;
  return calendarDay(created) < calendarDay(now);
}

/**
 * Whether the ORCID notice may be chosen for this visit: the profile loaded
 * (`readerReady`) and the server confirmed it (`profileConfirmed`, which a
 * profile painted from this device's cache is not: an iD connected elsewhere
 * would read as none while the server read is slow or has failed), no iD is
 * connected, the account has not answered the notice and is past its first
 * session.
 */
export function orcidNudgeOffered({ orcid, readerReady, profileConfirmed, answered = false, accountCreated, now }: { orcid: object | null; readerReady: boolean; profileConfirmed: boolean; answered?: boolean; accountCreated: string | null | undefined; now: Date }) {
  return readerReady && profileConfirmed && !answered && !orcid && pastFirstSession(accountCreated, now);
}

/**
 * The nudges this visit may pick from. The ORCID notice comes last: it is
 * offered only when neither a problem with email nor the survey is pending, so
 * those keep the visit's turn and it waits for a later one. An email problem
 * the reader already dismissed is not pending, or it would use up the visit's
 * choice on nothing for as long as the outage lasts.
 */
export function visitNudgeCandidates({ emailProblem, surveyDue, orcidOffered, dismissed = [] }: { emailProblem: boolean; surveyDue: boolean; orcidOffered: boolean; dismissed?: string[] }) {
  const emailPending = emailProblem && !dismissed.includes('email-down');
  return [
    ...(emailPending ? ['email-down'] : []),
    ...(surveyDue ? [PMF_SURVEY_ID] : []),
    ...(orcidOffered && !emailPending && !surveyDue ? [ORCID_NUDGE_ID] : []),
  ];
}

/**
 * The picked notice, while it may be on screen. A nudge, once picked on the
 * feed, stays on every route until it is dismissed, as it did before the
 * privacy notice existed. The privacy dialog is shown only to a signed-in reader
 * on the feed, since elsewhere a paper may be open as a modal, and comes back
 * when the reader returns to the feed while it is still owed. Once it is no
 * longer owed (`privacyOwed`, privacyNoticeStatus on every render) it does not
 * open: shown in another tab, it is settled here too. A dialog already open
 * here (`dialogOpen`, from the previous render) stays until the reader closes
 * it or leaves the feed, although opening it recorded it as told. The survey
 * dialog follows the same rules, with `surveyDue` (pmfSurveyDue) in place of
 * `privacyOwed`, and the agent announcement with `agentIntroOwed`
 * (agentIntroStatus). The ORCID notice stays on every route but My profile
 * until the reader connects or answers it, including an answer in another tab,
 * and only while the reader is signed in and ready (a profile retry hides it).
 */
export function noticeOnScreen({ picked, signedIn, pathname, privacyOwed, surveyDue = false, agentIntroOwed = false, dialogOpen = false, orcidConnected = false, orcidAnswered = false }: { picked: string | null; signedIn: boolean; pathname: string; privacyOwed: boolean; surveyDue?: boolean; agentIntroOwed?: boolean; dialogOpen?: boolean; orcidConnected?: boolean; orcidAnswered?: boolean }) {
  if (picked === ORCID_NUDGE_ID) return !signedIn || orcidConnected || orcidAnswered || pathname.replace(/\/+$/, '').toLowerCase() === '/profile' ? null : picked;
  const owedFor: Record<string, boolean> = { [PRIVACY_NOTICE_ID]: privacyOwed, [PMF_SURVEY_ID]: surveyDue, [AGENT_INTRO_ID]: agentIntroOwed };
  if (picked === null || !(picked in owedFor)) return picked;
  return signedIn && isFeedPath(pathname) && (owedFor[picked] || dialogOpen) ? picked : null;
}

/** One of the pending ones, at random, or nothing at all. */
export function pickNudge({ eligible = [], dismissed = [], random = Math.random }: { eligible?: string[]; dismissed?: string[]; random?: () => number } = {}) {
  const pending = eligible.filter(id => !dismissed.includes(id));
  if (pending.length === 0) return null;
  const index = Math.min(pending.length - 1, Math.floor(random() * pending.length));
  return pending[index];
}

/**
 * What the visit shows: the privacy change when it is owed, which takes the
 * turn before anything else, then the agent announcement when it is owed,
 * otherwise one of the pending nudges, or nothing.
 */
export function pickVisitNotice({ privacyOwed, agentIntroOwed = false, eligible = [], dismissed = [], random }: { privacyOwed: boolean; agentIntroOwed?: boolean; eligible?: string[]; dismissed?: string[]; random?: () => number }) {
  if (privacyOwed) return PRIVACY_NOTICE_ID;
  return agentIntroOwed ? AGENT_INTRO_ID : pickNudge({ eligible, dismissed, random });
}

/**
 * Whether the visit's notice is chosen now, on the feed. A privacy change owed
 * to the reader is chosen at once, so its dialog opens with the feed's first
 * cards (privacyDialogOpen): a minute into reading it would interrupt the card
 * being read. A nudge waits for the minute of reading.
 */
export function visitChoiceDue({ privacyOwed, dwellDone }: { privacyOwed: boolean; dwellDone: boolean }) {
  return privacyOwed || dwellDone;
}

/**
 * One visit's notices, as NudgeHost keeps them: the notice picked (`null` for
 * none), whether the visit's choice has been made and whether the minute of
 * reading has passed.
 */
export interface VisitNotices { picked: string | null; choiceMade: boolean; dwellDone: boolean }

export const VISIT_START: VisitNotices = { picked: null, choiceMade: false, dwellDone: false };

/** The visit once its minute of reading has passed (NudgeHost's timer). */
export function readingMinutePassed(visit: VisitNotices): VisitNotices {
  return visit.dwellDone ? visit : { ...visit, dwellDone: true };
}

/**
 * The visit with its notice chosen once that is due (visitChoiceDue), or
 * `visit` itself while it is not, or was already made: one choice per visit, so
 * a re-render, a navigation or the email health answer landing cannot start a
 * second one. Each notice is a candidate only where its gate is open
 * (visitChoiceGates), so a route or state where only the other one may be
 * chosen does not spend the visit's choice. While the account is still being
 * asked whether the privacy notice is owed (`privacyPending`, privacyNoticeStatus's
 * `ask-account`), it may yet be, so the choice waits for the answer instead of
 * going to a nudge or to nothing, as when the minute of reading passes in a tab
 * that was suspended during the read. Once a read fails it stops waiting
 * (accountAnswerPending). In the same way, while the account is being asked
 * whether the fit survey was already asked on another device (`surveyPending`),
 * a nudge choice waits for the answer, so the survey is neither dropped from
 * the visit nor chosen on an answer read too early. An owed privacy notice or
 * agent announcement does not wait for it.
 *
 * The agent announcement (`agentIntroOwed`, `agentIntroPending`) is chosen on
 * the same gate and at once, like the privacy change, but only when the
 * privacy change is not owed: one dialog per visit, the privacy change first.
 * While the privacy change is owed the announcement's read is not waited for.
 */
export function chooseVisitNotice(visit: VisitNotices, { gates, privacyOwed, privacyPending = false, surveyPending = false, agentIntroOwed = false, agentIntroPending = false, eligible, dismissed, random }: { gates: { nudge: boolean; privacy: boolean }; privacyOwed: boolean; privacyPending?: boolean; surveyPending?: boolean; agentIntroOwed?: boolean; agentIntroPending?: boolean; eligible?: string[]; dismissed?: string[]; random?: () => number }): VisitNotices {
  const owed = gates.privacy && privacyOwed;
  const introOwed = gates.privacy && agentIntroOwed;
  if (visit.choiceMade || (gates.privacy && (privacyPending || (!privacyOwed && agentIntroPending)))) return visit;
  if (!owed && !introOwed && gates.nudge && surveyPending) return visit;
  if (!visitChoiceDue({ privacyOwed: owed || introOwed, dwellDone: gates.nudge && visit.dwellDone })) return visit;
  return { ...visit, choiceMade: true, picked: pickVisitNotice({ privacyOwed: owed, agentIntroOwed: introOwed, eligible, dismissed, random }) };
}

/**
 * The visit after the reader closes the privacy dialog, with Got it or any
 * other way: it spends the visit's one notice, so a nudge waits for the next
 * visit.
 */
export function answerPrivacyNotice(visit: VisitNotices): VisitNotices {
  return visit.picked === PRIVACY_NOTICE_ID ? { ...visit, picked: null } : visit;
}

/** The visit after the agent announcement closes, however it was closed: the visit's notice is spent. */
export function answerAgentIntro(visit: VisitNotices): VisitNotices {
  return visit.picked === AGENT_INTRO_ID ? { ...visit, picked: null } : visit;
}

/**
 * What, if anything, is wrong with email — as reported by the service itself.
 *
 * `code` is the discriminant, not `configured`: the context's initial state is
 * `{ configured: false, available: false, code: null }`, which is what "we have
 * not heard back" looks like. Reading that as a fault would announce an outage
 * to everyone on every cold load, including when the health request never
 * lands. And a service that says it is available is believed, whatever else it
 * reports. A check the Worker did not run leaves the status unknown
 * (`emailServiceState`), which is not a fault either.
 */
export function emailNudgeProblem({ loading = false, health = {} }: { loading?: boolean; health?: { code?: string | null; available?: boolean; configured?: boolean } | null } = {}): 'not-configured' | 'unavailable' | null {
  if (loading || !health?.code || emailServiceState(health) !== 'down') return null;
  return health.code === EMAIL_NOT_CONFIGURED_CODE ? 'not-configured' : 'unavailable';
}
