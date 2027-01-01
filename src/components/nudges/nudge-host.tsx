import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { isDesktop } from '../../services/desktop.ts';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { EnvelopeSimple } from '@phosphor-icons/react/dist/csr/EnvelopeSimple';
import { IdentificationBadge } from '@phosphor-icons/react/dist/csr/IdentificationBadge';
import { useLocation, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useAuth } from '../../context/auth-context.tsx';
import { useEmailNotifications } from '../../context/email-notifications-context.tsx';
import { useFeed } from '../../context/feed-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { PRIVACY_NOTICE_SHOWN_FROM, PRIVACY_POLICY_EFFECTIVE_AT, PRIVACY_POLICY_VERSION } from '../../legal/privacy-policy.ts';
import { EMAIL_NOT_CONFIGURED_REASON } from '../../utils/email-health.ts';
import { ANALYTICS_CONSENT, canSendAnalytics, trackPmfSurvey } from '../../services/analytics-service.ts';
import { analyticsSessionContext } from '../../services/analytics-session.ts';
import { auth } from '../../services/firebase.ts';
import { readAccountPmfSurvey, saveAccountPmfSurvey } from '../../services/pmf-survey-service.ts';
import { readAccountPrivacyNotice, saveAccountPrivacyNotice } from '../../services/privacy-notice-service.ts';
import { readAccountAgentIntro, saveAccountAgentIntro } from '../../services/agent-intro-service.ts';
import { AGENT_INTRO_VERSION, agentIntroStatus, loadAgentIntroRecord, recordAgentIntroShown } from '../../utils/agent-intro.ts';
import { lazyWithPreload } from '../../utils/lazy-preload.ts';
import {
  AGENT_INTRO_ID,
  answerAgentIntro,
  NUDGE_DWELL_MS,
  ORCID_NUDGE_ID,
  PMF_SURVEY_ID,
  PRIVACY_NOTICE_ID,
  VISIT_START,
  accountAnswerPending,
  answerPrivacyNotice,
  chooseVisitNotice,
  emailNudgeProblem,
  feedCardsStay,
  heldAccountNotice,
  loadAccountNotice,
  modalIsOpen,
  noticeOnScreen,
  orcidNudgeAnswered,
  orcidNudgeOffered,
  privacyCardsCover,
  privacyDialogOpen,
  privacyNoticeStatus,
  readDismissedNudges,
  readingMinutePassed,
  recordPrivacyNoticeShown,
  rememberNudgeDismissal,
  rememberOrcidNudgeAnswer,
  syncLocalPrivacyNotice,
  visitChoiceGates,
  visitNudgeCandidates,
  visitReaderReady,
  type AccountNoticeRecord,
  type VisitNotices,
} from '../../utils/nudges.ts';
import { adoptAccountPmfSurvey, pmfSurveyAreas, pmfSurveyDue, pmfSurveyOffered, pmfSurveyVersionCovers, recordPmfSurveyDay, recordPmfSurveyShown, syncLocalPmfSurvey, type PmfSurveyAnswer, type PmfSurveyShown } from '../../utils/pmf-survey.ts';
import { setCardsCovered } from '../../utils/visible-time.ts';
import { pinAnalyticsContext } from '../pdf/viewer-outcome.ts';
import { REMINDER_TOASTER } from '../ui/sonner.tsx';
import { actionStart, sameAccount, toastForAccount } from '../ui/toast.ts';
import PmfSurvey from './pmf-survey.tsx';
import PrivacyNotice from './privacy-notice.tsx';

// The Mac app's own chunk: the web never loads it.
const AgentIntro = lazyWithPreload(() => import('./agent-intro.tsx'));

// The one place that decides whether anybody is told or asked anything, and when.
//
// The rules it keeps, in order of how badly each one hurts when broken:
//   · Once per device, forever. A nudge that comes back is not a nudge.
//   · One per visit, and never two at once. The corner belongs to the reader.
//   · Not until a minute in, and only on the feed — asking somebody something
//     before they have read a line is asking a stranger for a favour.
// Guests are out entirely: they already have one thing being asked of them.
//
// A privacy policy change takes the visit's turn before any nudge. Only
// signed-in accounts are told, in a dialog that opens once the feed shows its
// first cards, never over its loading or error screen; utils/nudges.ts decides
// who is owed it, and when that takes the account's own record, the dialog
// and the visit's choice of a notice wait for the read (a failed read releases
// the choice). Once the dialog is open on screen the version is recorded
// as told for the account, in the account and in this browser
// (recordPrivacyNoticeShown), so it does not return on a later visit or another
// device however it was closed. It stays open until the reader closes it,
// and any close spends the visit's turn (answerPrivacyNotice). Both are picked
// on the feed, a nudge where it was before the notice existed
// (visitChoiceGates). The dialog is shown on the feed only, and leaving the
// feed closes it; a nudge stays on every route until it is dismissed
// (noticeOnScreen). The notice takes the turn on
// arrival, before the cards and before a failed profile read is retried: a
// visit whose feed never shows cards (an error, an empty feed) or whose profile
// never loads shows neither the dialog nor a nudge. A change of account
// remounts this component, which clears what was picked for the previous reader.
//
// The ORCID notice is the last candidate: offered to a signed-in reader whose
// profile the server confirmed with no iD connected, from the first visit on a
// later calendar day than the account's creation, and only when neither an
// email problem nor the survey is. Its button opens My profile and counts as
// the answer, which is kept for the account and not the device; a
// connection made in this tab puts it away, and it is not shown on My profile,
// where the Connect button is (noticeOnScreen).
//
// The product-market fit survey is one of the visit's candidates like a nudge,
// picked after the minute of reading on the feed, and shown like the privacy
// dialog: over the feed's cards, never over another modal, only on the feed.
// utils/pmf-survey.ts decides who is due; each mount, and each time the tab
// is shown again, counts the day for the account. It is not offered while
// analytics is off, nor away from production (localhost, Vercel previews),
// where its answers would go nowhere, nor before 0.4 (pmfSurveyOffered). Once open, its version counts as asked
// for the account, on every device, however it is closed, and it does not
// open again in the visit. Leaving the feed closes it as a dismissal.
//
// In the Mac app, the announcement of the reader's own agent (agent-intro.tsx)
// is one more dialog of this kind, owed once to each signed-in, onboarded
// account (utils/agent-intro.ts). It is chosen at once on the feed like the
// privacy dialog, but only in a visit the privacy change does not take, and
// opens over the first cards, never over another modal. It is recorded as
// shown once open, in the account and on this Mac, however it is then closed;
// its account read, when needed, holds the visit's choice the way the privacy
// read does, and a failed one releases it.

// The product version this bundle was built from (package.json, through vite.config.ts).
const APP_VERSION: string = import.meta.env.VITE_APP_VERSION;

const COPY = {
  en: {
    surveyThanks: 'Thanks for answering',
    dismissHint: 'Closing this reminder dismisses it for future visits.',
    'orcid-connect': {
      title: 'Connect your ORCID iD',
      body: 'See your publications and recent citations.',
      cta: 'Open My profile',
    },
    'email-down': {
      'not-configured': {
        title: 'Email updates are paused',
        body: `${EMAIL_NOT_CONFIGURED_REASON}.`,
      },
      unavailable: {
        title: 'Email updates are paused',
        body: 'The email service is unavailable, so we can’t send digests right now.',
      },
      cta: 'Settings',
    },
  },
};

function subscribeToModals(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal', 'data-open'] });
  return () => observer.disconnect();
}

// Another tab's writes; this tab's own are read on its next render.
function subscribeToOtherTabs(onChange: () => void) {
  window.addEventListener('storage', onChange);
  return () => window.removeEventListener('storage', onChange);
}

// A hidden tab does not open the dialog, so a tab in the background cannot use
// up the notice before anybody has seen it.
function subscribeToTabVisibility(onChange: () => void) {
  document.addEventListener('visibilitychange', onChange);
  return () => document.removeEventListener('visibilitychange', onChange);
}

export default function NudgeHost() {
  const { user, loading: authLoading, onboardingComplete, profileLoadError, userPreferences, readingPreferences, orcid, profileConfirmed } = useAuth();
  const { health, loading: emailLoading } = useEmailNotifications();
  const location = useLocation();
  const navigate = useNavigate();

  const [dismissed, setDismissed] = useState(() => readDismissedNudges());
  // What this visit picked, whether its choice is made and its minute of
  // reading has passed (utils/nudges.ts). State and not a ref, because the
  // choice is read during render — the same shape (and the same reason) as the
  // guest interests sheet.
  const [visit, setVisit] = useState<VisitNotices>(VISIT_START);
  const { picked, dwellDone } = visit;

  // The day this visit began, so the account's first session is told apart from later ones.
  const [visitStart] = useState(() => new Date());

  const gates = visitChoiceGates({ user, loading: authLoading, onboardingComplete, pathname: location.pathname });
  const { signedIn } = gates;
  const readerReady = visitReaderReady({ user, loading: authLoading, onboardingComplete, profileLoadError });
  // This account's own answer, read on every render like the privacy notice's.
  const orcidAnswered = useSyncExternalStore(
    subscribeToOtherTabs,
    () => orcidNudgeAnswered(user?.uid),
    () => false,
  );
  const orcidOffered = orcidNudgeOffered({ orcid, readerReady, profileConfirmed, answered: orcidAnswered, accountCreated: user?.metadata?.creationTime, now: visitStart });
  const emailProblem = emailNudgeProblem({ loading: emailLoading, health });
  const analyticsOn = useAnalyticsConsent().consent !== ANALYTICS_CONSENT.DENIED;
  const surveyOffered = analyticsOn && canSendAnalytics() && pmfSurveyOffered(APP_VERSION);

  useEffect(() => {
    if (!signedIn || dwellDone) return undefined;
    const timer = window.setTimeout(() => setVisit(readingMinutePassed), NUDGE_DWELL_MS);
    return () => window.clearTimeout(timer);
  }, [signedIn, dwellDone]);

  // The account's record of the version it was shown, once read. Kept with its
  // uid, so a read for one account never decides for the next.
  const [accountNotice, setAccountNotice] = useState<AccountNoticeRecord | null>(null);
  // The uid whose read failed in this visit, so the visit stops waiting for it.
  const [accountReadFailedFor, setAccountReadFailedFor] = useState<string | null>(null);
  const uid = user?.uid;
  const noticeSyncAttemptedFor = useRef<string | null>(null);

  // The account transaction checks its own version. Keep this off the dialog's
  // decision path and leave failed attempts for the next visit.
  useEffect(() => {
    if (!signedIn || !uid || noticeSyncAttemptedFor.current === uid) return;
    const sync = syncLocalPrivacyNotice({ uid, saveToAccount: saveAccountPrivacyNotice });
    if (!sync) return;
    noticeSyncAttemptedFor.current = uid;
    void sync.catch((error: unknown) => {
      console.warn('Could not sync the browser privacy notice record to the account', error);
    });
  }, [signedIn, uid]);

  // A tab kept open overnight, as an installed app often is, counts the day it
  // is used on again.
  useEffect(() => {
    if (!uid) return undefined;
    const recordDay = () => {
      if (document.visibilityState === 'visible') recordPmfSurveyDay(uid, new Date(), APP_VERSION);
    };
    recordDay();
    return subscribeToTabVisibility(recordDay);
  }, [uid]);

  // An ask this browser recorded before the account kept it reaches the
  // account once per visit, so the other devices learn of it. A failure is
  // left for the next visit.
  const surveySyncAttemptedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!surveyOffered || !signedIn || !uid || surveySyncAttemptedFor.current === uid) return;
    surveySyncAttemptedFor.current = uid;
    void syncLocalPmfSurvey({ uid, saveToAccount: saveAccountPmfSurvey })?.catch((error: unknown) => {
      console.warn('Could not sync the browser fit survey record to the account', error);
    });
  }, [surveyOffered, signedIn, uid]);

  // Read only while it can decide something: as the visit's choice falls due,
  // and while the survey is the notice picked. Another tab that showed it
  // settles it here too.
  const surveyMatters = surveyOffered && signedIn && (picked === PMF_SURVEY_ID || (dwellDone && !visit.choiceMade));
  const surveyDueHere = useSyncExternalStore(
    subscribeToOtherTabs,
    () => surveyMatters && pmfSurveyDue(uid, APP_VERSION),
    () => false,
  );

  // Once this browser finds the survey due, as the visit's choice falls due,
  // the account says whether another device already asked. The choice waits
  // for that answer (surveyPending), so it is the account's record of that
  // moment that decides. The survey is due only if the record, kept here for
  // the visit, does not cover this version; it is also copied to this browser
  // (adoptAccountPmfSurvey), so the next visit here is settled without asking.
  // A failed read is not repeated in the visit, and asks nobody in it.
  const [surveyAccountRead, setSurveyAccountRead] = useState<{ uid: string; ok: boolean; version: string | null } | null>(null);
  const surveyAccountPending = surveyDueHere && Boolean(uid) && surveyAccountRead?.uid !== uid;
  useEffect(() => {
    if (!surveyAccountPending || !uid) return undefined;
    const controller = new AbortController();
    readAccountPmfSurvey(uid, controller.signal).then(version => {
      if (controller.signal.aborted) return;
      adoptAccountPmfSurvey(uid, version);
      setSurveyAccountRead({ uid, ok: true, version });
    }, (error: unknown) => {
      if (controller.signal.aborted) return;
      console.warn('Could not read whether the fit survey was asked', error);
      setSurveyAccountRead({ uid, ok: false, version: null });
    });
    return () => controller.abort();
  }, [surveyAccountPending, uid]);
  const surveyAccount = uid && surveyAccountRead?.uid === uid ? surveyAccountRead : null;
  const surveyDue = surveyDueHere && Boolean(surveyAccount?.ok) && !pmfSurveyVersionCovers(surveyAccount?.version, APP_VERSION);

  // Read again on every render and whenever another tab writes storage, so a
  // notice shown in another tab puts away the one waiting here as well.
  const privacyStatus = useSyncExternalStore(
    subscribeToOtherTabs,
    () => privacyNoticeStatus({
      user,
      signedIn,
      version: PRIVACY_POLICY_VERSION,
      effectiveAt: PRIVACY_POLICY_EFFECTIVE_AT,
      shownFrom: PRIVACY_NOTICE_SHOWN_FROM,
      account: accountNotice,
    }),
    () => 'settled' as const,
  );
  const privacyOwed = privacyStatus === 'owed';
  // Whether the account is being asked and its read for this uid has not failed.
  const privacyPending = accountAnswerPending({ status: privacyStatus, uid, failedFor: accountReadFailedFor });

  // Asked only when nothing else settles it, and not again in this visit once a
  // read for the uid has failed (a profile retry included): the notice stays
  // unshown until the next visit asks again. An answer that lands after the
  // account changed is dropped.
  useEffect(() => {
    if (!privacyPending || !uid) return undefined;
    const controller = new AbortController();
    void loadAccountNotice({ uid, read: readAccountPrivacyNotice, signal: controller.signal }).then(answer => {
      if (answer === 'failed') setAccountReadFailedFor(uid);
      else if (answer) setAccountNotice(answer);
    });
    return () => controller.abort();
  }, [privacyPending, uid]);

  // The agent announcement's standing, read the same way: this Mac's copy, then
  // the account's record for this uid, asked once a visit.
  const macApp = isDesktop();
  const [introAccount, setIntroAccount] = useState<AccountNoticeRecord | null>(null);
  const [introReadFailedFor, setIntroReadFailedFor] = useState<string | null>(null);
  const introStatus = useSyncExternalStore(
    subscribeToOtherTabs,
    () => agentIntroStatus({ uid, eligible: macApp && signedIn, version: AGENT_INTRO_VERSION, account: introAccount }),
    () => 'settled' as const,
  );
  const introOwed = introStatus === 'owed';
  const introPending = accountAnswerPending({ status: introStatus, uid, failedFor: introReadFailedFor });
  const introAsked = introPending && !privacyPending && !privacyOwed && !visit.choiceMade;
  useEffect(() => {
    if (!introAsked || !uid) return undefined;
    const controller = new AbortController();
    void loadAgentIntroRecord({ uid, read: readAccountAgentIntro, signal: controller.signal }).then(answer => {
      if (answer === 'failed') setIntroReadFailedFor(uid);
      else if (answer) setIntroAccount(answer);
    });
    return () => controller.abort();
  }, [introAsked, uid]);

  // Picked during render rather than in an effect: this derives state from
  // state, which an effect would turn into a second render pass — and the
  // linter says so, twice. Same shape the guest interests sheet uses.
  const chosen = chooseVisitNotice(visit, {
    gates,
    privacyOwed,
    privacyPending,
    surveyPending: surveyAccountPending,
    agentIntroOwed: introOwed,
    agentIntroPending: introPending,
    eligible: visitNudgeCandidates({ emailProblem: Boolean(emailProblem), surveyDue, orcidOffered, dismissed }),
    dismissed,
  });
  if (chosen !== visit) setVisit(chosen);

  // Keep checking visibility and other dialogs until the Mac can render the
  // introduction. A Suspense fallback would count as shown before it appeared.
  const [introReady, setIntroReady] = useState(false);
  useEffect(() => {
    if (picked !== AGENT_INTRO_ID) return;
    void AgentIntro.preload().then(() => setIntroReady(true), (error: unknown) => {
      console.warn('Could not load the agent introduction', error);
    });
  }, [picked]);

  // The dialog waits for the For You feed's first cards (/feed renders this
  // context's list), so it never covers the loading or error screen. Nor does
  // it open over another modal: one still open, or still playing its exit, is
  // waited for. Reminders wait for dialogs and recent actions to leave.
  const cardsShown = useFeed().papers.length > 0;
  // Whether the privacy or survey dialog was open on the previous render.
  const [noticeOpen, setNoticeOpen] = useState(false);

  const onScreen = noticeOnScreen({
    picked, signedIn: readerReady, pathname: location.pathname, privacyOwed, surveyDue, agentIntroOwed: introOwed,
    dialogOpen: noticeOpen, orcidConnected: Boolean(orcid), orcidAnswered,
  });
  const dialogShown = onScreen === PRIVACY_NOTICE_ID || onScreen === PMF_SURVEY_ID || (onScreen === AGENT_INTRO_ID && introReady);
  const emailNotice = onScreen === 'email-down' && emailProblem ? COPY.en['email-down'][emailProblem] : null;
  const orcidNotice = onScreen === ORCID_NUDGE_ID;
  const watchModals = (dialogShown && cardsShown && !noticeOpen) || Boolean(emailNotice) || orcidNotice;
  const subscribe = useCallback((onChange: () => void) => (watchModals ? subscribeToModals(onChange) : () => undefined), [watchModals]);
  const modalOpen = useSyncExternalStore(subscribe, () => watchModals && (
    modalIsOpen(document) || (Boolean(emailNotice || orcidNotice) && !!document.querySelector('[data-sonner-toast]:not(.pt-reminder)'))
  ), () => false);
  const tabVisible = useSyncExternalStore(subscribeToTabVisibility, () => document.visibilityState === 'visible', () => false);
  const dialogOpen = privacyDialogOpen({ shown: dialogShown, cardsShown, modalOpen, tabVisible, wasOpen: noticeOpen });
  if (dialogOpen !== noticeOpen) setNoticeOpen(dialogOpen);
  const privacyOpen = dialogOpen && onScreen === PRIVACY_NOTICE_ID;
  const surveyOpen = dialogOpen && onScreen === PMF_SURVEY_ID;
  // The survey, once open, has had the visit's turn however it closes, leaving
  // the feed included, so it does not open again in this visit.
  if (noticeOpen && !dialogOpen && picked === PMF_SURVEY_ID) setVisit(current => ({ ...current, picked: null }));
  // Open, the version counts as told for the rest of the visit too.
  const heldNotice = heldAccountNotice({ dialogOpen: privacyOpen, uid, version: PRIVACY_POLICY_VERSION, account: accountNotice });
  if (heldNotice !== accountNotice) setAccountNotice(heldNotice);
  const introOpen = dialogOpen && onScreen === AGENT_INTRO_ID;

  // The cards under the open dialog stop counting their time on screen. When
  // the reader closes it, they count again. When it
  // closes because the feed is going (feedCardsStay), they stay paused while
  // the feed plays its exit. A layout effect, so the cover is lifted before the
  // next page's cards start their trackers in that commit's effects, and those
  // are not taken for leaving ones.
  const cardsStay = feedCardsStay({ readerReady, pathname: location.pathname });
  useLayoutEffect(() => {
    setCardsCovered(...privacyCardsCover({ dialogOpen, cardsStay }));
  }, [dialogOpen, cardsStay]);
  // Unmounted with the whole account's tree, its cards included.
  useLayoutEffect(() => () => setCardsCovered(false, { leaving: true }), []);

  // Recorded once the dialog is on screen, so the version counts as told
  // however it is then closed. Back is not routed to the dialog: like the app's
  // other dialogs (lists, email updates, the search palette), this one pushes no
  // history entry, so Back goes where it would without it. Unlike them it opens
  // unasked, so on a cold start at /feed Back leaves PaperTok (an installed app
  // closes) instead of closing the dialog; it was already recorded, so it does
  // not return. Only the full-screen reader, PDF viewer and Similar layer
  // borrow an entry (use-overlay-history.ts).
  useEffect(() => {
    recordPrivacyNoticeShown({ uid, dialogOpen: privacyOpen, version: PRIVACY_POLICY_VERSION, saveToAccount: saveAccountPrivacyNotice });
  }, [uid, privacyOpen]);

  // Base UI mounts the popup after the host opens it. A ref can attach more
  // than once, including in Strict Mode.
  const introShownFor = useRef<string | null>(null);
  const presentIntro = useCallback(() => {
    if (!uid || introShownFor.current === uid) return;
    introShownFor.current = uid;
    setIntroAccount({ uid, version: AGENT_INTRO_VERSION });
    recordAgentIntroShown({ uid, dialogOpen: true, version: AGENT_INTRO_VERSION, saveToAccount: saveAccountAgentIntro });
  }, [uid, setIntroAccount]);

  // The survey's version counts as asked once it is on screen, as the privacy
  // notice's counts as told. When it closes without an answer from the dialog,
  // because the reader left the feed (Back included), that is its dismissal.
  // Both of its events describe the reader as they were when it opened: their
  // reading level and the broad areas of their interests. A change to either
  // while it is open does not reopen it.
  // Firebase can switch accounts before this effect runs with the prior
  // profile. Verify the account at opening, then let analytics recheck the
  // pinned account and consent when it captures either event.
  const shownSurvey = useRef<PmfSurveyShown | null>(null);
  const surveyReader = useEffectEvent(() => ({ readingLevel: readingPreferences.aiExplanationLevel, areas: pmfSurveyAreas(userPreferences) }));
  useEffect(() => {
    const shown = recordPmfSurveyShown({
      uid,
      surveyOpen,
      version: APP_VERSION,
      reader: surveyReader(),
      track: (eventName, params, stillValid) => trackPmfSurvey(eventName, params, { stillValid }),
      signedInUid: auth.currentUser?.uid,
      stillValid: pinAnalyticsContext(analyticsSessionContext),
      saveToAccount: saveAccountPmfSurvey,
    });
    shownSurvey.current = shown;
    return () => shown?.close();
  }, [uid, surveyOpen]);

  const closePrivacy = useCallback(() => setVisit(answerPrivacyNotice), []);
  const closeIntro = useCallback(() => setVisit(answerAgentIntro), []);

  const answerSurvey = useCallback((answer: PmfSurveyAnswer) => {
    shownSurvey.current?.answer(answer);
    setVisit(current => ({ ...current, picked: null }));
    if (answer !== 'dismissed') toast.success(COPY.en.surveyThanks);
  }, []);

  const openPage = useEffectEvent((path: string) => { void navigate(path); });
  useEffect(() => {
    if (!uid || modalOpen || (!emailNotice && !orcidNotice)) return undefined;
    const { title, body } = emailNotice ?? COPY.en[ORCID_NUDGE_ID];
    const startedAt = actionStart();
    let active = true;
    const answer = (openDestination: boolean) => {
      // Sonner also calls onDismiss for programmatic removal. A toast leaving
      // after sign-out or behind a dialog can still receive a click.
      if (!active || !sameAccount(startedAt)) return;
      active = false;
      if (emailNotice) setDismissed(rememberNudgeDismissal('email-down'));
      else rememberOrcidNudgeAnswer(uid);
      setVisit(current => ({ ...current, picked: null }));
      if (openDestination) openPage(emailNotice ? '/settings/notifications' : '/profile');
    };
    const Icon = emailNotice ? EnvelopeSimple : IdentificationBadge;
    const id = toastForAccount(uid, title, {
      // The desktop app keeps reminders at the bottom right, clear of the bar and header controls.
      toasterId: isDesktop() ? REMINDER_TOASTER : undefined,
      className: 'pt-reminder',
      description: <>{body} <span className="visually-hidden">{COPY.en.dismissHint}</span></>,
      icon: <Icon size={16} aria-hidden="true" />,
      duration: Infinity,
      closeButton: true,
      action: {
        label: <>{emailNotice ? COPY.en['email-down'].cta : COPY.en[ORCID_NUDGE_ID].cta}<ArrowRight size={14} aria-hidden="true" /></>,
        onClick: () => answer(true),
      },
      onDismiss: shown => { if (!shown.delete) answer(false); },
    });
    if (id === undefined) return undefined;
    return () => {
      active = false;
      toast.dismiss(id);
    };
  }, [uid, modalOpen, emailNotice, orcidNotice]);

  return (
    <>
      <PrivacyNotice open={privacyOpen} onClose={closePrivacy} />
      <PmfSurvey open={surveyOpen} onAnswer={answerSurvey} />
      {introReady && signedIn && <AgentIntro open={introOpen} onPresented={presentIntro} onClose={closeIntro} />}
    </>
  );
}
