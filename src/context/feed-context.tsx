import { isDesktop } from '../services/desktop.ts';
import { MOTION_BASE_S } from '../utils/motion-curves.ts';
import { mergeDeferredSources } from './feed-deferred-sources.ts';
import { openDesktopNotes, type DesktopNotes, type PaperNoteEdit } from '../services/desktop-paper-notes.ts';
import { useOrganizerBookmarks } from '../hooks/use-desktop-paper-notes.ts';
import type { PropsWithChildren } from 'react';
import type { Paper } from '../models/paper.ts';
import type { FollowEntity } from '../utils/following.ts';
import type { CuratedSetName, InteractionDocumentData, InteractionEvent, InteractionProfile, ProfileSignals } from '../utils/interaction-profile.ts';
import type { ProfileLoadResult } from '../utils/interaction-profile-loader.ts';
import type { RecentProperties, RecommendationContext } from '../utils/recommendation-engine.ts';
import type { FeedSnapshot } from './feed-snapshot.ts';
import type { LastVisitStatus } from '../utils/feed-loading-state.ts';
import type { LibraryEntry, LibraryState } from './library-entry.ts';
import type { MarkWriteOptions } from './write-mark.ts';
import type { InterestRunSignals } from '../utils/recent-feed-pages.ts';
interface PendingReRank { sourcePaperId: string | null; handle: number | null; isTimeout: boolean; requestedAt: number }
export interface RecommendationProfileSnapshot extends RecommendationContext {
  userId: string | null; ready: boolean; userPreferences: string[]; followedAuthors: string[];
  followedEntities: FollowEntity[]; notInterestedIds: string[]; readPaperIds: string[];
}
export interface FeedContextValue {
  papers: Paper[]; loading: boolean; error: string | null; hasMore: boolean; isRefreshing: boolean;
  /** A failed load waits for its one automatic retry. */
  autoRetryPending: boolean;
  /** `error` is a reset's (a refresh or a new list), not a next page's. */
  resetFailed: boolean;
  /** The list shows the last visit's cards because the first load failed (ENG-188). */
  lastVisit: LastVisitStatus;
  /** Shown cards whose abstract a running request may still supply. */
  loadingAbstractIds: ReadonlySet<string>;
  likedPaperIds: Set<string>; notInterestedIds: Set<string>; savedPaperIds: Set<string>; readPaperIds: Set<string>;
  personalLibrary: Record<string, LibraryEntry>; libraryPapers: Record<string, Partial<Paper>>;
  /** Whether the library has answered for this account and profile. */
  personalLibraryReady: boolean;
  readLaterStatus: 'idle' | 'loading' | 'ready' | 'failed';
  ensureReadLater: () => Promise<void>;
  desktopNotes: DesktopNotes;
  /**
   * The signed-in account's likes, saves and reads are still being read, so the sets
   * say nothing yet. Short, and it always ends: when the profile applies, when
   * the read fails or applying it throws, and at the latest after the start
   * budget (`INTERACTIONS_NETWORK_TIMEOUT_MS`), the same moment the feed may
   * start. After a read that ended without a profile the controls act on what
   * they show.
   */
  savedMarksPending: boolean;
  saveStateFor: (id: string) => { saved: boolean; readLater: boolean | undefined };
  ensurePersonalLibrary: (preview?: LibraryPreview) => Promise<void>;
  lastLibraryBatch: () => number | undefined;
  interactionIdFor: InteractionIdFor;
  libraryCopyFor: (paper: Partial<Paper>) => { id: string; paper: Partial<Paper> } | null;
  feedMode: string; setFeedMode: (mode: string) => void;
  /**
   * `seenFallback`: a page of papers shown before, carried by a load that
   * skipped past it. `retriesTimeout`: the automatic retry of a first screen
   * that timed out (automaticRetry). `listShown`: whether cards are on
   * screen, from a caller that emptied or filled the list just before, which
   * this render's `papers` does not show yet (waitsAsFirstScreen).
   */
  loadPapers: (reset?: boolean, mode?: string | null, pageOverride?: number, options?: { loadType?: FeedLoadType; attempt?: FeedLoadAttempt; keepThroughVisible?: boolean; seenFallback?: { page: number; papers: Paper[] }; relaxExclusions?: boolean; retriesTimeout?: boolean; listShown?: boolean }) => Promise<void>;
  /** Whether a next-page load started, or waits for the commit of the load that just ended. */
  loadMore: (attempt?: FeedLoadAttempt) => boolean; refreshFeed: (attempt?: FeedLoadAttempt) => Promise<void>;
  getRecommendationProfileSnapshot: () => RecommendationProfileSnapshot;
  /** Whether the account's stored interactions are in the profile. The snapshot's `ready` also turns true when they take too long. */
  interactionProfileLoaded: boolean;
  /** The paper ids of the examples For You plans its ranking from (likes, saves, long reads), newest first. */
  getPositiveExampleIds: () => string[];
  /** What a new list of the reader's interests asks the corpus with (Most recent): read-only, a new identity only when the reader's topics change. */
  getInterestRunSignals: () => InterestRunSignals;
  reportVisiblePaper: (id: string | null) => void;
  markPaperViewed: (id: string, viewerId: string | null | undefined) => void;
  // `surface` on a like, a save, a view, a skip and an opened PDF: the card's
  // own (PaperCard's `analyticsSurface`). Only a For You card's ('feed') counts
  // toward the share of notable cards (forYouCardNotable).
  toggleLike: (paper: Paper, surface?: string, options?: MarkWriteOptions) => Promise<void>;
  markNotInterested: (paper: Paper) => Promise<void>;
  undoNotInterested: (paper: Paper, atIndex?: number | null) => Promise<void>;
  /**
   * `restores`: the save puts back a removal that did not stand, such as the
   * quick save's when its unsave is refused or the reader taps Undo, and
   * restores exactly what that unsave took from the counts, whichever surface
   * it reports.
   */
  markSaved: (paper: Paper | string, options?: { throwOnError?: boolean; surface?: string; restores?: boolean; interactionId?: string }) => Promise<void>;
  /**
   * `rollback`: takes back a markSaved that did not stand, such as a refused
   * save, and puts back what a profile loaded since then holds, when that
   * profile can tell (takeBacksOnProfile).
   */
  unmarkSaved: (paper: Paper | string, options?: { throwOnError?: boolean; rollback?: boolean; interactionId?: string }) => Promise<void>;
  markAsRead: (paper: Paper) => Promise<void>;
  unmarkAsRead: (paper: Paper | string, options?: MarkWriteOptions) => Promise<void>;
  /** Flips Read later, or sets it to `value` when one is given. */
  toggleReadLater: (paper: Paper, value?: boolean, options?: MarkWriteOptions & { interactionId?: string }) => Promise<boolean>;
  saveReadingMetadata: (paper: Paper, metadata: { note?: string; tags?: string[] }, edit?: PaperNoteEdit) => Promise<void>;
  trackViewTime: (paper: Paper, seconds: number, surface?: string) => Promise<void>;
  trackPdfOpened: (paper: Paper, surface?: string) => Promise<void>;
  trackSkip: (paper: Paper, surface?: string) => Promise<void>;
  trackSkips: (papers: Paper[], surface?: string) => Promise<void>;
  trackPdfBounce: (paper: Paper) => Promise<void>;
}

/* eslint-disable react-refresh/only-export-components -- the context module exports its provider together with its hook */
import { useContext, useState, useCallback, useEffect, useMemo, useRef, useLayoutEffect, startTransition } from 'react';
import { FeedContext } from './contexts.ts';
import { db } from '../services/firebase.ts';
import { getDoc, setDoc, updateDoc, deleteField, increment, writeBatch } from 'firebase/firestore';
import { trackBeforeProfileLoad } from '../services/analytics-service.ts';
import { useAnalyticsConsent } from './privacy-context.tsx';
import { useAuth } from './auth-context.tsx';
import { auth } from '../services/firebase.ts';
import { useFollowing } from './following-context.tsx';
import { fetchPapers, clearCache } from '../services/arxiv-service.ts';
import { getDeviceInfo } from '../utils/device.ts';
import { getAllLeafCategories } from '../data/categories.ts';
import { enrichPapersBatch } from '../services/open-alex-service.ts';
import {
  applyRecommendationScore,
  diversifiedWeightedShuffle,
  logRankingBatch,
  nearbyExplorationCategories,
  paperAffinitySignals,
  pickExplorationCategories,
  readRecommendationWeights,
} from '../utils/recommendation-engine.ts';
import { reRankHoldMs } from '../utils/feed-re-rank-timing.ts';
import {
  readProfileDriftCheckedAt,
  readSeenPaperIds,
  saveProfileDriftCheckedAt,
} from '../utils/user-scoped-storage.ts';
import { feedSeenIds } from '../utils/seen-paper-filter.ts';
import { recordPmfSurveyPaper } from '../utils/pmf-survey.ts';
import { addViewedPapers, leavesLoadedAccount, markSeenLatest, recordCardView, seenPapersForAccount, viewedPaperIds } from './feed-viewed-papers.ts';
import { PAGE_SIZE, canFetchNextPage, continuesWalk, hasSeenRanking, isEmptyFirstPage, pageAfterLoad, planUnshowablePage, showsNoPaper } from './feed-pagination.ts';
import { planPreferencesRefresh, scheduleRefresh } from './feed-preferences-refresh.ts';
import { startFeedLoad, type FeedLoadType, type FeedLoadAttempt } from './feed-load-telemetry.ts';
import { automaticRetry, emptyFirstPageError, feedFailureEventStep, feedLoadOutcome } from './feed-load-failure.ts';
import { cardsBeforePage, joinFeedPage, notablePassedOver, notablePlaceAfterDismissal, notableRequest, reRankAfterReader, withoutDismissedCard } from './feed-notable-cards.ts';
import { fetchFollowedEntityCandidates, mergeFollowEntityMatches } from './feed-follows.ts';
import { lastVisitAfterLoad, lastVisitOnFailedReset, showsLastVisit, type LastVisit } from '../utils/feed-loading-state.ts';
import { lastVisitCards, loadOverList, readFeedSnapshot, restoredReaderCardId, writeFeedSnapshot } from './feed-snapshot.ts';
import { corpusOrder, forYouCardNotable, profileEvent, sampleNotableEvery } from './feed-temporal-lean.ts';
import { createLibraryUpdater, mergeLibraryRecords, libraryCopyOf, serializeInteractionPaper, libraryAfterInteraction, loadedAfterInteraction, readLaterChange, withLibraryCopy } from './library-entry.ts';
import { unmarkRead } from './unmark-read.ts';
import { markChanges, markKey, markStartsOn, writeMark } from './write-mark.ts';
import { saveRollbacks, takeBacksOnProfile } from './save-rollback.ts';
import { storedClassification } from '../models/paper.ts';
import { mergeFeedEvidence, withPaperEvidenceOf } from '../models/paper-evidence.ts';
import { abstractExcerpt } from '../utils/reading-library.ts';
import { copyForMergeWrite } from '../utils/stored-copy-write.ts';
import { savedPaperDocRef } from '../services/saved-paper-store.ts';
import { buildInteractionAliasIndex, preferredSaveId, resolveInteractionId, type InteractionIdFor } from '../utils/interaction-aliases.ts';
import {
  createEmptyInteractionProfile,
  curatedIds,
  isPaperKnown,
  lacksLearnedAffinities,
  leanAfterEvent,
  readProfileSignals,
  recordInteractionEvent,
  seedLearnedAffinities,
} from '../utils/interaction-profile.ts';
import {
  hasInteractionProfile,
  loadInteractionProfile,
  unavailableInteractionProfile,
} from '../utils/interaction-profile-loader.ts';
import {
  createInteractionProfileClient,
  fetchLibraryRecords, type LibraryPreview,
  interactionDocRef,
  flushAllInteractionProfiles,
  flushInteractionProfileNow,
  scheduleInteractionProfileFlush,
} from '../services/interaction-profile-store.ts';
import { fetchCorpusPage, fetchCorpusPapers } from '../services/paper-store-service.ts';
import {
  abstractsInFlight,
  cardsGivenTopic,
  getOpenAlexEnrichmentId,
  mergeFeedAbstracts,
  mergeOpenAlexEnrichment,
  needsOpenAlexEnrichment,
  preserveFeedAbstracts,
} from '../utils/feed-enrichment.ts';
import { OWN_LISTS_FRESH_MS } from '../utils/profile-session-caches.ts';
import { settleWithin } from '../utils/async-timing.ts';
import { classifyFeedPublications, dropUnreachedPublications, withLateEuropePmcAnswer, withLateOpenAlexAnswer } from '../services/feed-publication-service.ts';
import { isFeedPublication } from '../services/feed-publication-rules.ts';
import { dedupeInteractionPapers, definedFields, selectSemanticProfilePositiveIds } from '../utils/feed-interactions.ts';
import { MAIN_CATEGORIES, coldAddedInterests, dormantCategories, interestProgress } from '../utils/interest-memory.ts';
import { FOLLOWED_PER_PAGE, awaitScreenSources, feedPlanFor, followedCorpusRequest, mainCorpusRequest, waitsAsFirstScreen, waitsForMainPage, type FeedPlan } from './feed-corpus-requests.ts';
import { fetchICiteMetrics } from '../services/i-cite-service.ts';
import { mergeICiteEnrichment } from '../services/i-cite-records.ts';
import { enrichPubmedIds } from '../services/europe-pmc-service.ts';
import { recoverFeedAbstracts } from '../services/feed-abstract-service.ts';
import { abstractWaitIds, openAbstractWait, type AbstractWaits } from '../utils/feed-abstract-wait.ts';
import { feedSeedsStale, isOwnWork } from '../utils/publication-seeds.ts';
import { refreshFeedSeeds } from '../services/orcid-feed-seeds-service.ts';
import { readFeedSeeds, type FeedSeeds } from '../services/orcid-feed-seeds-store.ts';
// topicRetrievalService carries a ~32 KB gzip topic table and only matters
// once a feed load actually ranks followed topics, so it loads on first use
// instead of riding in the boot graph of every route.
const loadTopicRetrieval = () => import('../services/topic-retrieval-service.ts');

// How long exploration and the follows may hold a page, counted from the start
// of the load: past it, the page is shown without them, unless a first screen
// (or follows on a blocking next page) was still awaiting its main page when
// they answered (awaitScreenSources).
const FEED_SOURCE_RENDER_BUDGET_MS = 4000;
const OPTIONAL_SOURCE_RENDER_BUDGET_MS = 3500;
const OPENALEX_FEED_REQUEST_TIMEOUT_MS = 6500;
const INTERACTIONS_NETWORK_TIMEOUT_MS = 5000;
// When a reader's kept publications are read again from ORCID (ENG-251): after the first screens.
const PUBLICATION_SEEDS_REFRESH_DELAY_MS = 20_000;
const isForYouMode = (mode: string | null) => mode === 'top' || mode === null;
// Upper bound on the reading-library records fetched on demand by the library
// screens. How many queries that costs depends on the `in` operator's cap,
// which is stated once in `utils/firestore-limits.ts` and nowhere else — this
// comment used to do the arithmetic itself and was still quoting a cap
// Firestore had already raised. It is reached only by an account with hundreds
// of deliberately kept papers.
const PERSONAL_LIBRARY_MAX_RECORDS = 600;
// How often a device re-checks the aggregate against its subcollection. The
// check costs a count aggregation, so it must stay off the normal feed load: at
// this cadence it is a rounding error, and drift only appears after a session
// that could not write the aggregate at all.
const PROFILE_DRIFT_CHECK_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

function feedPreferenceSignature(preferences: string[] | null) {
  return [...(preferences || [])].sort().join('|');
}

// The exploration cards a page adds from categories near the reader's:
// FIRST_SCREEN_EXPLORATION on the first screen, up to NEARBY_EXPLORATION_MAX
// after it, and RANDOM_EXPLORATION more from random ones when the reader is bored.
const FIRST_SCREEN_EXPLORATION = 2;
const NEARBY_EXPLORATION_MAX = 8;
const RANDOM_EXPLORATION = 2;

// The For You feed's engagement goes out every this many cards: how many were
// skipped, read past the reader's median, liked and saved. Counts only, so
// the event names no paper, topic or account.
const ENGAGEMENT_WINDOW_CARDS = 20;
interface EngagementWindow { cards: number; skips: number; deepReads: number; likes: number; saves: number }
const emptyEngagementWindow = (): EngagementWindow => ({ cards: 0, skips: 0, deepReads: 0, likes: 0, saves: 0 });

// What the scoring reads of the interest memory: the list's plan holds it.
type ScoringMemory = Partial<Pick<FeedPlan, 'dormantCategories'>> & Pick<FeedPlan, 'interestProgress' | 'coldAdded'>;
const NO_INTEREST_MEMORY: ScoringMemory = Object.freeze({ interestProgress: {}, coldAdded: [] });

// `feedRouteActive` says whether the route that actually renders this feed is
// on screen. The provider wraps every route so its consumers (save modal, PDF
// viewer) exist everywhere, but the multi-source fetch fan-out must not:
// measured in production, a signed-in visit to a public page fired the full
// source cascade for a feed nobody was looking at.
export function FeedProvider({ children, feedRouteActive = true }: PropsWithChildren<{ feedRouteActive?: boolean }>) {
  const { user, userPreferences, deselectedPreferences, addedPreferences, followedAuthors, orcid } = useAuth();
  const { followedEntities, loading: followingLoading } = useFollowing();
  // Capture the choices that generated the request. Reading them for the
  // first time when a late answer lands could label an old batch as current.
  const journalIds = useMemo(() => isDesktop()
    ? followedEntities.filter(entity => entity.type === 'journal').map(entity => entity.canonicalId).sort()
    : undefined, [followedEntities]);
  const journalKey = journalIds?.join('|') ?? null;
  const pageJournalKey = useRef<string | null>(null);
  const [papers, setPapers] = useState<Paper[]>([]);
  const [abstractWaits, setAbstractWaits] = useState<AbstractWaits>([]);
  const loadingAbstractIds = useMemo(() => abstractWaitIds(abstractWaits), [abstractWaits]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which load `error` belongs to: a failed refresh is the pill's to report,
  // a failed next page the feed tail's (ENG-176).
  const [resetFailed, setResetFailed] = useState(false);
  // The request whose automatic retry is due. A retry's timer clears only its
  // own: an older timer that fires after a newer failure must not end its wait.
  const [autoRetryFor, setAutoRetryFor] = useState<number | null>(null);
  const autoRetryPending = autoRetryFor !== null;
  // The list shows the last visit's cards in place of a failed first load
  // (lastVisitCards), until a load brings fresh papers: 'updating' while the
  // automatic retry is due or running, 'not-updated' once it failed too. It
  // holds the date those cards were saved, which a refresh cannot empty.
  const [lastVisit, setLastVisit] = useState<LastVisit>({ status: null });
  const [hasMore, setHasMore] = useState(true);
  const [page, setPage] = useState(0);
  const [feedMode, setFeedMode] = useState('top'); // Default to TikTok algorithm
  const [isRefreshing, setIsRefreshing] = useState(false);

  // Per-mode cache: { recent: { papers, page, hasMore }, top: { ... } }
  const feedCache = useRef<Record<string, FeedSnapshot>>({});
  const feedExcludedIds = useRef<string[]>([]);
  // The list's plan, made with its first page like the exclusions above
  // (feedPlanFor): null until a page plans one.
  const feedPlan = useRef<FeedPlan | null>(null);
  // What the scoring reads of the interest memory while no plan exists (before
  // the first page, or after a restore): derived from the state it follows,
  // and kept while that state holds so the score cache is not defeated.
  const unplannedMemory = useRef<{
    signals: ProfileSignals; selected: string[] | null; deselected: string[]; added: string[]; memory: ScoringMemory;
  } | null>(null);

  const [likedPaperIds, setLikedPaperIds] = useState(new Set<string>());
  const [notInterestedIds, setNotInterestedIds] = useState(new Set<string>());
  const [savedPaperIds, setSavedPaperIds] = useState(new Set<string>());
  const [readPaperIds, setReadPaperIds] = useState(new Set<string>());
  const [libraryState, setRenderedLibraryState] = useState<LibraryState>({ personalLibrary: {}, libraryPapers: {} });
  const [{ getLibraryState, setLibraryState, setPersonalLibrary }] = useState(() => createLibraryUpdater(setRenderedLibraryState));
  const { personalLibrary, libraryPapers } = libraryState;
  const [recommendationProfileUserId, setRecommendationProfileUserId] = useState<string | null>(null);
  const recommendationProfileReady = Boolean(user?.uid && recommendationProfileUserId === user.uid);

  // Mirror refs to prevent stale closures in asynchronous recommendation processes
  const likedPaperIdsRef = useRef(likedPaperIds);
  const savedPaperIdsRef = useRef(savedPaperIds);
  const readPaperIdsRef = useRef(readPaperIds);
  const libraryStateRef = useRef(libraryState);
  const loadPapersRef = useRef<FeedContextValue['loadPapers'] | null>(null);
  const autoRetryUsedRef = useRef(false);
  const notInterestedIdsRef = useRef(notInterestedIds);
  const isTraversingNetwork = useRef(false);
  const feedRequestId = useRef(0);
  // Whether a feed load is running. Set and cleared with `setLoading`, and
  // visible at once: `loading` reaches a callback only after React commits it.
  const feedLoadInFlight = useRef(false);
  // A non-reset load asked of a closure rendered before the last load ended,
  // with the request and session it was asked in. The next committed
  // loadPapers runs it, unless a load starts or the account changes first.
  const loadAfterCommit = useRef<{ args: Parameters<FeedContextValue['loadPapers']>; requestId: number; sessionId: number } | null>(null);
  const feedSessionId = useRef(0);
  const activeUserId = useRef(user?.uid || null);
  // Initial ref values that read storage or allocate go through a lazy
  // useState: the provider re-renders on every feed change, and useRef(value)
  // would evaluate them each time only to discard them.
  const [initialSeenPapers] = useState(() => readSeenPaperIds(user?.uid));
  const sessionSeenPapers = useRef(initialSeenPapers);
  // Whether the Worker's last main page said it skips seen papers: the
  // requests after it hold only the most recent of them (`feedSeenIds`).
  const workerSkipsSeen = useRef(false);
  // The derived aggregate that replaced the full interactions scan. Kept in a
  // ref because every interaction mutates it synchronously while the durable
  // write is coalesced behind it.
  const [initialInteractionProfile] = useState(createEmptyInteractionProfile);
  const interactionProfile = useRef(initialInteractionProfile);
  // Follows each pending change to a paper's like, read or Read later mark, so
  // every write's answer leaves the mark as Firestore will hold it (see writeMark).
  const [markChangeLog] = useState(markChanges);
  // What a refused save, or the list picker's Undo, puts back (see saveRollbacks).
  const [saveRollback] = useState(saveRollbacks);
  // False until a profile has actually been read back for this account. Writing
  // a half-built aggregate over a good one would silently reset the user's
  // recommendations, which is worse than skipping a session's deltas: the
  // interaction documents are still the source of truth either way.
  const interactionProfileHydrated = useRef(false);
  // The account whose profile is currently reflected in the state above.
  const loadedProfileUserId = useRef<string | null>(null);
  // Bumped every time a profile is applied. Consumers of the reading library
  // depend on it so they retry once the ids they need actually exist.
  const [interactionProfileGeneration, setInteractionProfileGeneration] = useState(0);
  const personalLibraryStatus = useRef<{ userId: string | null; generation: number; state: 'idle' | 'loading' | 'ready'; lastBatch?: number }>({ userId: null, generation: -1, state: 'idle' });
  // Which account and profile generation the library last answered for, so
  // screens can tell a library still loading from one that is empty.
  const desktopNotes = useMemo(() => openDesktopNotes(user?.uid), [user?.uid]);
  useLayoutEffect(() => desktopNotes?.mount(), [desktopNotes]);
  const [personalLibraryReadyFor, setPersonalLibraryReadyFor] = useState<string | null>(null);

  useEffect(() => { likedPaperIdsRef.current = likedPaperIds; }, [likedPaperIds]);
  useEffect(() => { savedPaperIdsRef.current = savedPaperIds; }, [savedPaperIds]);
  useEffect(() => { readPaperIdsRef.current = readPaperIds; }, [readPaperIds]);
  useEffect(() => { libraryStateRef.current = libraryState; }, [libraryState]);
  useEffect(() => { notInterestedIdsRef.current = notInterestedIds; }, [notInterestedIds]);
  // Read by handlers that must keep one identity across re-ranks: a handler
  // that lists `papers` in its deps is handed anew to every mounted card on
  // every `setPapers`, and that alone re-rendered 28 of 30 cards per swipe
  // (measured 2026-09-11, ~200 ms of React work at each card change).
  const papersRef = useRef(papers);
  useEffect(() => { papersRef.current = papers; }, [papers]);
  // Read when a load fails, which can be after the reader left /feed.
  const feedRouteActiveRef = useRef(feedRouteActive);
  useEffect(() => { feedRouteActiveRef.current = feedRouteActive; }, [feedRouteActive]);
  // The app_error of a failed load the reader has not seen yet (off /feed, or
  // behind cards), sent once they do.
  const pendingFailureEventRef = useRef<ReturnType<typeof feedFailureEventStep>['hold']>(null);
  // What the ranking reads from the interaction profile, read out again after
  // every event. The profile is the one owner; nothing writes these maps.
  const profileSignals = useRef<ProfileSignals>(readProfileSignals(null));
  // A guest's lean, for this session only (ENG-166, decision 8). A signed-in
  // reader's is their profile's (`temporal`).
  const guestLean = useRef(0);
  const readerLean = useCallback(() => (activeUserId.current ? profileSignals.current.temporal.lean : guestLean.current), []);
  const [initialRecommendationWeights] = useState(() => readRecommendationWeights());
  const recommendationWeights = useRef(initialRecommendationWeights);
  const boredomLevel = useRef(0); // 0 = happy, higher = more bored
  // Cold users get more patience before the algorithm assumes boredom; returning
  // users have a formed profile, so their bubble deserves earlier puncturing.
  const COLD_BOREDOM_THRESHOLD = 5;
  const RETURNING_BOREDOM_THRESHOLD = 3;
  const getBoredomThreshold = () => {
    const interactionCount = likedPaperIdsRef.current.size
      + savedPaperIdsRef.current.size
      + readPaperIdsRef.current.size;
    return interactionCount > 0 ? RETURNING_BOREDOM_THRESHOLD : COLD_BOREDOM_THRESHOLD;
  };

  // Every interaction folds into the aggregate synchronously and the durable
  // write is coalesced behind a short debounce, so a burst of skips costs one
  // write rather than one per card.
  // The curated id sets are exact up to their caps. Anything evicted past a cap
  // lives on in the profile's Bloom filter, which keeps the feed's never-repeat
  // guarantee intact for accounts old enough to overflow them.
  const isKnownPaper = useCallback(
    (paperId: string) => isPaperKnown(interactionProfile.current, paperId),
    [],
  );

  // The reader's publications For you ranks by, and the names of their works
  // it leaves out (ENG-251, src/utils/publication-seeds.ts), as the account
  // keeps them for its ORCID connection. Read once per account and
  // connection; when they are missing or stale they are read again from ORCID
  // after the feed has settled, at most once a session, and a failure keeps
  // what was there.
  const publicationSeeds = useRef<FeedSeeds['seeds']>([]);
  const ownWorkKeys = useRef<ReadonlySet<string>>(new Set());
  const seedsRefreshTried = useRef(new Set<string>());
  // For you only (ENG-251): the reader's works stay in Most recent.
  const feedModeRef = useRef(feedMode);
  useEffect(() => { feedModeRef.current = feedMode; }, [feedMode]);
  const isOwnPaper = useCallback((paper: Pick<Paper, 'id' | 'doi' | 'arxivId'>, mode: string | null) => (
    isForYouMode(mode) && isOwnWork(paper, ownWorkKeys.current)
  ), []);
  const orcidId = orcid?.id ?? null;
  const orcidHost = orcid?.host ?? null;
  const orcidConnectedAt = orcid?.connectedAt ?? null;
  // The connection whose kept publications are missing or stale, once read.
  const [seedsStaleFor, setSeedsStaleFor] = useState<string | null>(null);
  const keepFeedSeedsRef = useRef<(kept: FeedSeeds | null, connection: string) => void>(() => {});
  useEffect(() => {
    // A plan made with the previous connection's publications must not ask for later pages.
    if (publicationSeeds.current.length > 0) feedPlan.current = null;
    publicationSeeds.current = [];
    ownWorkKeys.current = new Set();
    const uid = user?.uid;
    if (!uid || !orcidId || !orcidHost || !orcidConnectedAt) return;
    let live = true;
    const connection = `${uid}:${orcidId}:${orcidConnectedAt}`;
    const keep = (kept: FeedSeeds | null, from: string) => {
      if (!live || !kept || from !== connection) return;
      publicationSeeds.current = kept.seeds;
      const keys = new Set(kept.keys);
      ownWorkKeys.current = keys;
      if (keys.size === 0) return;
      // Keys that arrive after cards are on screen, or after a restored list,
      // still take the reader's works out of it. The plan the list was asked
      // with stands; its next refresh plans with the publications.
      const own = (paper: Paper) => isOwnWork(paper, keys);
      if (isForYouMode(feedModeRef.current)) setPapers(current => (current.some(own) ? current.filter(paper => !own(paper)) : current));
      const cached = feedCache.current.top;
      if (cached?.papers?.some(own)) feedCache.current.top = { ...cached, papers: cached.papers.filter(paper => !own(paper)) };
    };
    keepFeedSeedsRef.current = keep;
    readFeedSeeds(uid, orcidConnectedAt).then((kept) => {
      keep(kept, connection);
      if (live && feedSeedsStale(kept.keptAt)) setSeedsStaleFor(connection);
    }, (error) => {
      console.warn('The publications the feed ranks by could not be read', error);
    });
    return () => {
      live = false;
    };
  }, [user?.uid, orcidId, orcidHost, orcidConnectedAt]);

  // Kept publications that are missing or stale are read again from ORCID
  // and OpenAlex, as My profile reads them: only while the feed is on screen,
  // well after its first screen, at most once a session per connection, and
  // not when another tab or My profile kept fresh ones meanwhile
  // (refreshFeedSeeds reads them first).
  useEffect(() => {
    const uid = user?.uid;
    const connection = uid && orcidId && orcidHost && orcidConnectedAt ? `${uid}:${orcidId}:${orcidConnectedAt}` : null;
    if (!feedRouteActive || !connection || seedsStaleFor !== connection || seedsRefreshTried.current.has(connection)) return;
    const timer = setTimeout(() => {
      seedsRefreshTried.current.add(connection);
      refreshFeedSeeds(uid!, { id: orcidId!, host: orcidHost!, connectedAt: orcidConnectedAt }).then(
        kept => keepFeedSeedsRef.current(kept, connection),
        (error) => { console.warn('The publications the feed ranks by could not be read again', error); },
      );
    }, PUBLICATION_SEEDS_REFRESH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [feedRouteActive, seedsStaleFor, user?.uid, orcidId, orcidHost, orcidConnectedAt]);

  // Visible cards checkpoint their views before a webview can close without
  // cleanup. Dwell, skips and known notable papers also report here. Papers
  // merely loaded stay in sessionSeenPapers and can return on the next visit.
  const markPaperViewed = useCallback((paperId: string, viewerId: string | null | undefined) => {
    recordCardView(paperId, viewerId, {
      activeUserId: activeUserId.current,
      signedInUid: auth.currentUser?.uid,
      sessionSeen: sessionSeenPapers.current,
    });
  }, []);

  // What this account viewed on any device, as its aggregate has it, is passed
  // over on load like what this browser viewed.
  const carryViewedPapers = useCallback((profile: InteractionProfile) => {
    addViewedPapers(sessionSeenPapers.current, profile);
  }, []);

  const { trackEvent } = useAnalyticsConsent();
  useEffect(() => {
    const { send, hold } = feedFailureEventStep(pendingFailureEventRef.current, {
      kind: 'screen_changed', screen: { feedVisible: feedRouteActive, error, shownPapers: papers.length },
    });
    pendingFailureEventRef.current = hold;
    if (send) void trackEvent('app_error', send);
  }, [feedRouteActive, error, papers.length, trackEvent]);
  const engagementWindow = useRef(emptyEngagementWindow());
  // Only cards of this feed count: the Following feed reports its views
  // through the same handlers.
  const countEngagement = useCallback((paperId: string, change: Partial<EngagementWindow>) => {
    if (!papersRef.current.some(paper => paper.id === paperId)) return;
    const counts = engagementWindow.current;
    (Object.keys(change) as Array<keyof EngagementWindow>).forEach((key) => {
      counts[key] += change[key] || 0;
    });
    if (counts.cards < ENGAGEMENT_WINDOW_CARDS) return;
    engagementWindow.current = emptyEngagementWindow();
    void trackEvent('feed_engagement', {
      cards: counts.cards,
      skips: counts.skips,
      deep_reads: counts.deepReads,
      likes: counts.likes,
      saves: counts.saves,
    });
  }, [trackEvent]);

  const feedCardNotable = useCallback((paper: Pick<Paper, 'id' | '_notable'>, surface: string | undefined) => forYouCardNotable(papersRef.current, paper, surface), []);

  // The paper, when there is one, lends the event its OpenAlex concepts and
  // authors, its area and its date (profileEvent). Called before the re-rank
  // it feeds, so that re-rank sees it. A guest's events only move the guest's
  // lean.
  const recordProfileEvent = useCallback((event: InteractionEvent, paper?: Partial<Paper> | null) => {
    const userId = user?.uid;
    if (!userId) {
      guestLean.current = leanAfterEvent(guestLean.current, profileEvent(event, paper));
      return;
    }
    recordInteractionEvent(interactionProfile.current, profileEvent(event, paper));
    profileSignals.current = readProfileSignals(interactionProfile.current);
    void trackBeforeProfileLoad(event, interactionProfileHydrated.current, () => auth.currentUser?.uid === userId);
    if (!interactionProfileHydrated.current) return;
    scheduleInteractionProfileFlush(userId, interactionProfile.current);
  }, [user?.uid]);

  // The late-enrichment merges each call this once more (OpenAlex, then
  // iCite) after the feed has already rendered, just to persist the enriched
  // papers into the same snapshot key. Debounced: a 500ms setTimeout that a
  // second call for the SAME (userId, signature) within the window replaces,
  // so back-to-back merges from the same load pay for one serialisation of up
  // to 30 papers instead of two. Keyed by a map rather than one slot: a mode
  // switch or a preference edit can leave a previous load's late-enrichment
  // still in flight when a new one starts, and those two target different
  // storage keys — collapsing them into a single pending write would silently
  // drop whichever one lost.
  const pendingSnapshotWritesRef = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; flush: () => void }>());
  const scheduleFeedSnapshotWrite = useCallback((userId: string | null, signature: string, snapshot: FeedSnapshot) => {
    const writeKey = `${userId}:${signature}`;
    const pending = pendingSnapshotWritesRef.current.get(writeKey);
    if (pending) clearTimeout(pending.timer);
    const flush = () => {
      pendingSnapshotWritesRef.current.delete(writeKey);
      writeFeedSnapshot(userId, signature, snapshot);
    };
    pendingSnapshotWritesRef.current.set(writeKey, { timer: setTimeout(flush, 500), flush });
  }, []);

  useEffect(() => {
    const flush = () => {
      void flushAllInteractionProfiles();
      // Every snapshot debounced behind a 500ms timer must land before a tab
      // closing inside that window loses it — the feed relies on it to
      // restore on the next visit. Same guarantee as the interaction-profile
      // flush above, and on the same two events.
      pendingSnapshotWritesRef.current.forEach((pending) => {
        clearTimeout(pending.timer);
        pending.flush();
      });
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // The reading library used to arrive with the feed's profile load because both
  // came out of the same full scan. It holds a serialised paper per record, so
  // it is now fetched only by the screens that render it, from the ids the
  // aggregate already knows, in bounded `in` batches.
  // The id a reader's marks for a paper live under. A mark is keyed by the
  // id the feed gave the paper the day it was made — `openalex:W…`, `arxiv:…`,
  // a Semantic Scholar hash — and the same paper comes back under another of
  // those from a shared link hydrated by DOI, or from the feed served by
  // another source. The stored copies the library loads carry the DOI and
  // arXiv id beside the id the mark lives under, so they are the alias table
  // (utils/interaction-aliases.ts). Every mark written from here goes under
  // the resolved id, so a paper never ends up half-liked under two ids.
  const interactionAliasIndex = useMemo(() => buildInteractionAliasIndex([
    ...Object.entries(libraryPapers),
    ...Object.entries(personalLibrary).map(([id, entry]): [string, Partial<Paper>] => [id, entry?.paper]),
  ]), [libraryPapers, personalLibrary]);
  // An exact match for a Like can hide a bookmark under a different provider ID.
  const organizerBookmarks = useOrganizerBookmarks(savedPaperIds.size ? desktopNotes : null);
  const savedAliasIndex = useMemo(() => {
    const index = buildInteractionAliasIndex(Array.from(savedPaperIds, id =>
      [id, libraryCopyOf(personalLibrary, libraryPapers, id)]));
    for (const [alias, owner] of organizerBookmarks) {
      if (savedPaperIds.has(owner) && !index.has(alias)) index.set(alias, owner);
    }
    return index;
  }, [savedPaperIds, personalLibrary, libraryPapers, organizerBookmarks]);
  const interactionIdFor = useCallback<InteractionIdFor>((paper, purpose) => {
    const id = resolveInteractionId(paper, interactionAliasIndex, id =>
      likedPaperIds.has(id) || savedPaperIds.has(id) || readPaperIds.has(id)
      || Boolean(personalLibrary[id]) || Boolean(libraryPapers[id]));
    if (!purpose || !id) return id;
    const copy = libraryCopyOf(personalLibrary, libraryPapers, id);
    if (purpose === 'saveIdentity') return preferredSaveId(copy, id);
    // A card can lack the DOI linking its stored Like to a separate bookmark.
    const saved = (candidate: string) => savedPaperIds.has(candidate);
    const owner = resolveInteractionId(paper, savedAliasIndex, saved);
    if (owner && saved(owner)) return owner;
    const alias = resolveInteractionId(copy, savedAliasIndex, saved);
    if (alias && saved(alias)) return alias;
    return id;
  }, [interactionAliasIndex, savedAliasIndex, likedPaperIds, savedPaperIds, readPaperIds, personalLibrary, libraryPapers]);
  // A queued press can start before React paints the preceding change.
  const saveStateFor = useCallback((id: string) => ({
    saved: savedPaperIdsRef.current.has(id),
    readLater: getLibraryState().personalLibrary[id]?.readLater,
  }), [getLibraryState]);
  const withInteractionId = useCallback(<T extends Partial<Paper>,>(paper: T): T => {
    if (!paper || typeof paper !== 'object') return paper;
    const id = interactionIdFor(paper);
    return id === paper.id ? paper : { ...paper, id };
  }, [interactionIdFor]);
  // The copy the library holds for this paper, under whichever id, with that id.
  const libraryCopyFor = useCallback((paper: Partial<Paper>) => {
    const id = interactionIdFor(paper);
    if (!id) return null;
    const copy = libraryCopyOf(personalLibrary, libraryPapers, id);
    return copy ? { id, paper: copy } : null;
  }, [interactionIdFor, libraryPapers, personalLibrary]);

  // A list may join a read started by the account menu or a previous visit.
  const lastLibraryBatch = useCallback(() => {
    const status = personalLibraryStatus.current;
    if (status.userId === user?.uid && status.generation === interactionProfileGeneration) return status.lastBatch;
    return undefined;
  }, [interactionProfileGeneration, user?.uid]);

  // Read later can open before the feed profile arrives, even if its stream stalls.
  const [readLaterStatus, setReadLaterStatus] = useState<FeedContextValue['readLaterStatus']>('idle');
  const readLaterRequest = useRef<{ store: DesktopNotes; loadedAt?: number; edits?: Set<string> } | null>(null);
  const ensureReadLater = useCallback(async () => {
    const owner = auth.currentUser;
    if (!desktopNotes || !owner || owner.uid !== user?.uid) {
      setReadLaterStatus('failed');
      return;
    }
    const previous = readLaterRequest.current?.store === desktopNotes ? readLaterRequest.current : null;
    if (previous?.edits) return;
    if (previous?.loadedAt !== undefined && performance.now() - previous.loadedAt < OWN_LISTS_FRESH_MS) return;
    let hasPages = Boolean(previous);
    const beforeRead = getLibraryState();
    // Protect both optimistic marks already on screen and changes made during the query.
    const edits = new Set(Object.keys(beforeRead.personalLibrary).filter(id =>
      markChangeLog.takesBack(markKey(owner.uid, 'readLater', id), !beforeRead.personalLibrary[id].readLater)));
    const request = { store: desktopNotes, edits };
    readLaterRequest.current = request;
    // A complete earlier answer, and its count in the sidebar, stands while it is refreshed.
    if (previous?.loadedAt === undefined) setReadLaterStatus('loading');
    // Firebase can replace its user object while the same account stays signed in.
    const currentRequest = () => auth.currentUser?.uid === owner.uid
      && activeUserId.current === owner.uid && readLaterRequest.current === request;
    try {
      const { records } = await desktopNotes.loadReadLater({
        onBatch(rows) {
          if (!currentRequest()) return;
          hasPages = true;
          setLibraryState(current => mergeLibraryRecords(current, beforeRead, rows, 'sample'));
        },
      });
      if (!currentRequest()) return;
      setLibraryState(current => mergeLibraryRecords(current, beforeRead, records, { readLaterEdits: edits }));
      readLaterRequest.current = { store: desktopNotes, loadedAt: performance.now() };
      setReadLaterStatus('ready');
    } catch (error) {
      if (!currentRequest()) return;
      // Keep returned pages through a late profile. Only an in-flight read
      // has an edit set, and only a complete one has a freshness timestamp.
      readLaterRequest.current = hasPages ? { store: desktopNotes } : null;
      console.warn('Could not load Read later', error);
      setReadLaterStatus('failed');
    }
  }, [desktopNotes, getLibraryState, markChangeLog, setLibraryState, user?.uid]);

  const ensurePersonalLibrary = useCallback(async (preview?: LibraryPreview) => {
    const userId = user?.uid;
    if (!userId) return;
    if (isDesktop() && loadedProfileUserId.current !== userId) return;
    const status = personalLibraryStatus.current;
    // Keyed by generation as well as account: an attempt made before the profile
    // arrived saw no ids, and must not latch the library shut for the session.
    if (status.userId === userId
      && status.generation === interactionProfileGeneration
      && status.state !== 'idle') return;
    const request = {
      userId, generation: interactionProfileGeneration, state: 'loading' as const, lastBatch: performance.now(),
    };
    personalLibraryStatus.current = request;

    try {
      const profile = interactionProfile.current;
      // `liked` joins the three curated sets, and joins them LAST so the cap
      // below still favours the reading library proper.
      //
      // It is here because of what the lists screen had to do without it.
      // Favorites is assembled from the liked ids, and no read on this path
      // ever fetched them — so opening it went out for every paper one card
      // click at a time, on a connection the mount was already using. Liked ids
      // are already in the aggregate, and the fan-out that fetches them is this
      // one; asking for them here costs one larger bounded read instead of a
      // second round trip per list.
      const paperIds = [...new Set([
        ...curatedIds(profile, 'read'),
        ...curatedIds(profile, 'readLater'),
        ...curatedIds(profile, 'saved'),
        ...curatedIds(profile, 'liked'),
      ])].slice(0, PERSONAL_LIBRARY_MAX_RECORDS);

      const beforeRead = getLibraryState();
      const { records, fromCache } = await (desktopNotes ? desktopNotes.readLibrary(paperIds, {
        paperId: preview?.paperId,
        paperIds: preview?.paperIds,
        onBatch(records) {
          if (personalLibraryStatus.current !== request) return;
          request.lastBatch = performance.now();
          preview?.onBatch(records);
        },
      }) : fetchLibraryRecords(userId, paperIds));
      if (personalLibraryStatus.current !== request) return;
      if (activeUserId.current !== userId) {
        // Abandoned, not finished. Leaving the status on 'loading' would make
        // every later call short-circuit on a library that was never filled,
        // and the guard below is what a page reads to decide it can stop
        // showing a skeleton.
        personalLibraryStatus.current = { userId, generation: -1, state: 'idle' };
        return;
      }

      const source = fromCache ? (isDesktop() ? 'desktopCache' : 'cache')
        : readLaterRequest.current?.loadedAt !== undefined ? 'sampleAfterReadLater' : 'sample';
      setLibraryState(current => mergeLibraryRecords(current, beforeRead, records, source));
      // A cache-served answer is worth showing but not worth latching: with
      // the backend unreachable, getDocs resolves against the in-memory cache
      // (empty on a fresh page) instead of rejecting. Marking that 'ready'
      // froze an empty library for the session; 'idle' lets the next caller
      // ask again once the network is back.
      personalLibraryStatus.current = {
        userId,
        generation: fromCache ? -1 : interactionProfileGeneration,
        state: fromCache ? 'idle' : 'ready',
      };
      if (!fromCache) setPersonalLibraryReadyFor(`${userId}:${interactionProfileGeneration}`);
    } catch (error) {
      if (personalLibraryStatus.current !== request) return;
      console.error('Error loading reading library:', error);
      personalLibraryStatus.current = { userId, generation: -1, state: 'idle' };
    }
  }, [desktopNotes, getLibraryState, interactionProfileGeneration, setLibraryState, user?.uid]);

  // --- TIKTOK-STYLE SCORING & RE-RANKING ---
  const calculateAndAttachScore = useCallback((paper: Paper, recentPropsCount: Partial<RecentProperties> = {}) => {
    const signals = profileSignals.current;
    // The list's plan holds the memory still while its pages load, and the
    // score cache is validated by its references.
    let memory: ScoringMemory | undefined = feedPlan.current ?? undefined;
    if (!memory) {
      const kept = unplannedMemory.current;
      if (kept?.signals === signals && kept.selected === userPreferences && kept.deselected === deselectedPreferences
        && kept.added === addedPreferences) {
        memory = kept.memory;
      } else {
        const input = {
          selected: userPreferences ?? [],
          deselected: deselectedPreferences,
          added: addedPreferences,
          examples: signals.positiveExamples,
          exposure: signals.categoryExposure,
          affinities: signals.categoryAffinities,
        };
        // With nothing picked the memory has nothing to weigh, and nothing sleeps.
        memory = !userPreferences?.length ? NO_INTEREST_MEMORY : {
          dormantCategories: dormantCategories(userPreferences, deselectedPreferences),
          interestProgress: interestProgress(input),
          coldAdded: coldAddedInterests(input),
        };
        unplannedMemory.current = { signals, selected: userPreferences, deselected: deselectedPreferences, added: addedPreferences, memory };
      }
    }
    return applyRecommendationScore(paper, {
      userPreferences,
      followedEntities,
      categoryAffinities: signals.categoryAffinities,
      conceptAffinities: signals.conceptAffinities,
      authorAffinities: signals.authorAffinities,
      sessionAffinities: signals.sessionAffinities,
      interactionCount: signals.interactionCount,
      interestProgress: memory.interestProgress,
      coldAdded: memory.coldAdded,
      dormantCategories: memory.dormantCategories,
      temporalPreference: readerLean(),
      weights: recommendationWeights.current,
      recentPropsCount
    });
  }, [userPreferences, deselectedPreferences, addedPreferences, followedEntities, readerLean]);

  // The card the reader is on: as FeedContainer reports it (on the restore
  // after a reload and on every scroll), the successor markNotInterested
  // moves it to, or, after a snapshot restored on another page, the card
  // FeedContainer will open on. None means the first card: after a refresh,
  // or in a tab with no place kept. A ref, not state: it moves on every
  // scroll event and nothing needs to re-render for it — reRankFeed reads it
  // inside its functional setPapers.
  //
  // A preferences-change reset replaces the list without resetting this ref or
  // scrolling to top, so it can name a paper no longer in papers — then
  // reRankFeed and the merge lock only the top few cards, and a late Crossref
  // answer removes no card. Not enforced.
  const visiblePaperIdRef = useRef<string | null>(null);
  // The card just before a notable card the reader met and dismissed: the
  // next page counts its notable place from there (notablePlaceAfterDismissal).
  // The account's own, cleared when the account changes.
  const notableAfterRef = useRef<string | null>(null);
  // When the feed last moved. FeedContainer reports the visible paper from
  // its scroll handler, so this doubles as the scroll heartbeat the deferred
  // re-rank below waits out: a re-rank landing inside the snap animation is
  // what it exists to avoid.
  const feedScrolledAtRef = useRef(0);
  const reportVisiblePaper = useCallback((paperId: string | null) => {
    visiblePaperIdRef.current = paperId || null;
    feedScrolledAtRef.current = Date.now();
  }, []);

  /**
   * PAP-60, D6. Past the first page, OpenAlex answers after a card is shown,
   * and a card from a source with no classification of its own takes its
   * field from that answer's topic. A like, save, read or Read later before
   * it stored the card without the topic, so the card showed a field and the
   * copy, once reloaded, none. The topic is added to each stored copy that
   * has none, and to the copies the library holds in memory. Nothing else in
   * a copy changes: its categories and classificationVersion are the evidence
   * it was stored with, and the interaction's timestamp dates the reader's
   * action, not this write.
   */
  const keepLateTopics = useCallback((cards: Paper[]) => {
    const userId = user?.uid;
    if (!userId) return;
    cards.forEach((card) => {
      const { primaryTopic } = storedClassification(card);
      const paperId = withInteractionId(card).id;
      const saved = savedPaperIdsRef.current.has(paperId);
      if (!primaryTopic || (!saved && !likedPaperIdsRef.current.has(paperId)
        && !readPaperIdsRef.current.has(paperId) && !personalLibrary[paperId])) return;
      setPersonalLibrary((current) => {
        const entry = current[paperId];
        return entry?.paper && !entry.paper.primaryTopic
          ? { ...current, [paperId]: { ...entry, paper: { ...entry.paper, primaryTopic } } }
          : current;
      });
      setLibraryState(current => {
        const copy = current.libraryPapers[paperId];
        return copy && !copy.primaryTopic
          ? { ...current, libraryPapers: { ...current.libraryPapers, [paperId]: { ...copy, primaryTopic } } }
          : current;
      });
      void (async () => {
        // A record kept without a copy has no field to complete.
        const interaction = await getDoc(interactionDocRef(userId, paperId));
        const copy = interaction.data()?.paper;
        if (copy && !copy.primaryTopic) await updateDoc(interaction.ref, { 'paper.primaryTopic': primaryTopic });
        if (!saved) return;
        // The save sheet names this document by the card's own id; a paper
        // saved under another of its ids has none here.
        const savedPaper = await getDoc(savedPaperDocRef(userId, card.id));
        if (savedPaper.exists() && !savedPaper.data().primaryTopic) await updateDoc(savedPaper.ref, { primaryTopic });
      })().catch(error => console.error('Error storing a late OpenAlex topic:', error));
    });
  }, [setLibraryState, setPersonalLibrary, withInteractionId, personalLibrary, user?.uid]);
  // followShownPapers keeps one identity across renders; it reaches the
  // current marks through this.
  const keepLateTopicsRef = useRef(keepLateTopics);
  useEffect(() => { keepLateTopicsRef.current = keepLateTopics; }, [keepLateTopics]);

  // Requests that answer after the cards of a restored snapshot are shown
  // change those cards in place, and the feed cache and snapshot with them,
  // while the account stays the same. Only the cards in `waiting` say their
  // abstract is loading, so only they can receive one, until their requests
  // settle. A confirmed book, or a card a late OpenAlex or Europe PMC answer
  // calls retracted, leaves only if the reader has not reached it. A null
  // request has nothing left to answer.
  const followShownPapers = useCallback(({ mode, sessionId, signature, waiting, openAlex, iCite, europePmc, recovery, publications }: {
    mode: string; sessionId: number; signature: string; waiting: ReadonlySet<string>;
    openAlex: ReturnType<typeof enrichPapersBatch> | null;
    iCite: ReturnType<typeof fetchICiteMetrics> | null;
    europePmc: ReturnType<typeof enrichPubmedIds> | null;
    recovery: ReturnType<typeof recoverFeedAbstracts> | null;
    publications: ReturnType<typeof classifyFeedPublications>;
  }) => {
    const update = (change: (current: Paper[]) => Paper[]) => {
      if (feedSessionId.current !== sessionId) return;
      setPapers(current => {
        const next = change(current);
        // The merges return a new list even when every card object is
        // unchanged. Such an answer must not re-render or rewrite the snapshot.
        if (next.length === current.length && next.every((paper, index) => paper === current[index])) return current;
        const cachedMode = feedCache.current[mode];
        if (cachedMode) {
          feedCache.current[mode] = { ...cachedMode, papers: next, notableAfter: notableAfterRef.current };
          scheduleFeedSnapshotWrite(activeUserId.current, signature, feedCache.current[mode]);
        }
        return next;
      });
    };
    const fillable = openAbstractWait(setAbstractWaits, waiting, [openAlex, europePmc, recovery].filter(request => request !== null));
    void openAlex?.then((records) => {
      if (!records || Object.keys(records).length === 0) return;
      const loading = fillable();
      update(current => withLateOpenAlexAnswer(current, records, loading, visiblePaperIdRef.current));
      // Out here, not in the update: React may run a state updater twice.
      if (feedSessionId.current !== sessionId) return;
      const shown = papersRef.current;
      keepLateTopicsRef.current(cardsGivenTopic(shown, mergeOpenAlexEnrichment(shown, records)));
    });
    void iCite?.then((metrics) => {
      if (!metrics || Object.keys(metrics).length === 0) return;
      update(current => mergeICiteEnrichment(current, metrics));
    });
    void europePmc?.then((records) => {
      if (!records || records.size === 0) return;
      const loading = fillable();
      update(current => withLateEuropePmcAnswer(current, records, loading, visiblePaperIdRef.current));
    });
    void recovery?.then((records) => {
      if (records.length === 0) return;
      const loading = fillable();
      update(current => preserveFeedAbstracts(current, mergeFeedAbstracts(current, records), loading));
    });
    void publications.then((classified) => {
      update(current => dropUnreachedPublications(current, classified, visiblePaperIdRef.current));
    });
  }, [scheduleFeedSnapshotWrite]);

  const reRankFeed = useCallback((sourcePaperId: string | null = null) => {
    // A transition: reordering the unseen queue re-renders every card whose
    // position moved, and as a synchronous update that was a 200-250 ms
    // block landing right as the reader arrived on a card. Time-sliced, it
    // yields to the scroll and the wheel between cards.
    startTransition(() => setPapers(prevPapers => {
      if (!prevPapers || prevPapers.length <= 1) return prevPapers;
      // Lock the cards the reader is on or about to reach: the interacted
      // paper when there is one, and the visible one always — a reload puts
      // the reader deep in the list, and the profile load's anchorless
      // re-rank used to shuffle that card away (2026-09-04).
      // The notable cards keep their places; the ranking orders the other cards.
      const reRanked = reRankAfterReader(prevPapers, [sourcePaperId, visiblePaperIdRef.current], (others, locked) => (
        diversifiedWeightedShuffle(others, {
          scorePaper: calculateAndAttachScore,
          weights: recommendationWeights.current,
          initialPapers: locked,
        })
      ));
      if (!reRanked) return prevPapers;
      logRankingBatch('rerank queue', reRanked.queue);

      return [...reRanked.locked, ...reRanked.queue];
    }));
  }, [calculateAndAttachScore]);

  const reRankFeedRef = useRef(reRankFeed);
  useLayoutEffect(() => {
    reRankFeedRef.current = reRankFeed;
  }, [reRankFeed]);

  // Re-ranking used to run synchronously on the card-snap path (58-151ms
  // longtasks measured in production, right when the just-settled card should
  // be responsive). Deferring it to idle takes it off that path entirely: the
  // snap observer returns immediately, and the reorder — which only affects
  // cards further down the queue — lands whenever the main thread next has
  // spare time.
  //
  // `requestIdleCallback` alone is not enough: Safari only shipped it in 16.4,
  // and a permanently busy tab could starve it forever. So every scheduling
  // call carries a `timeout`, which forces the browser to run it anyway, and
  // the `setTimeout` fallback (unconditionally scheduled, no idle gating to
  // starve) covers browsers with no `requestIdleCallback` at all.
  //
  // Only one re-rank is ever pending: a later call while one is already
  // queued just updates which paper it should split around, rather than
  // resetting the timer — a stream of calls inside the timeout window must
  // not be able to push the deadline out indefinitely.
  //
  // Idle is not enough on its own. The main thread IS idle while the
  // compositor runs the snap to the next card, so an idle callback armed by
  // the card that just left (its view time lands as it crosses the half-way
  // mark) fired ~400 ms later — inside that animation, or on the frame it
  // settled. Measured 2026-09-22 on the production bundle: one reorder per
  // swipe, ~20 snap items re-attached and re-laid out, plus the render of
  // every card whose position moved. The reorder is held while the feed is
  // still moving and released once the scroll report has been quiet for a
  // beat, bounded so a reader who never pauses still gets it
  // (utils/feed-re-rank-timing.ts has the two clocks and why).
  const pendingReRankRef = useRef<PendingReRank | null>(null);
  const scheduleReRank = useCallback((sourcePaperId: string | null) => {
    if (pendingReRankRef.current) {
      pendingReRankRef.current.sourcePaperId = sourcePaperId;
      return;
    }
    const pending: PendingReRank = { sourcePaperId, handle: null, isTimeout: false, requestedAt: Date.now() };
    const run = () => {
      const hold = reRankHoldMs({ now: Date.now(), scrolledAt: feedScrolledAtRef.current, requestedAt: pending.requestedAt });
      if (hold > 0) {
        pending.isTimeout = true;
        pending.handle = setTimeout(run, hold);
        return;
      }
      pendingReRankRef.current = null;
      reRankFeedRef.current(pending.sourcePaperId);
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      pending.handle = window.requestIdleCallback(run, { timeout: 800 });
    } else {
      pending.isTimeout = true;
      pending.handle = setTimeout(run, 120);
    }
    pendingReRankRef.current = pending;
  }, []);

  // A deferred re-rank that fires after this provider unmounts would be a
  // `setState` on a dead component — React 19 swallows it silently, so it
  // would never surface as a warning or a test failure, only as a re-rank
  // that quietly never happened.
  useEffect(() => () => {
    const pending = pendingReRankRef.current;
    if (!pending) return;
    pendingReRankRef.current = null;
    if (pending.isTimeout) clearTimeout(pending.handle as number);
    else window.cancelIdleCallback?.(pending.handle as number);
  }, []);

  const traverseAndExpandNetwork = useCallback(async (paper: Paper) => {
    const sessionId = feedSessionId.current;
    if (!activeUserId.current) return;
    if (isTraversingNetwork.current) {
      console.log("[Recommender] Expansion in progress; request ignored to avoid saturating the API.");
      return;
    }
    
    isTraversingNetwork.current = true;
    try {
      // The corpus papers closest to this one, within the reader's interests
      // and the paper's own category: the corpus ranks by likeness to it alone,
      // once it has embedded it.
      const categories = [...new Set([paper.primaryCategory, ...(userPreferences || [])].filter(Boolean) as string[])].slice(0, MAIN_CATEGORIES);
      const related = categories.length > 0
        ? await fetchCorpusPage({
          categories, positiveIds: [paper.id], negativeIds: curatedIds(interactionProfile.current, 'notInterested').slice(0, 24),
          excludedIds: [...sessionSeenPapers.current].reverse().slice(0, 200), page: 0, pageSize: 15, waitForLikes: true,
        }).then(answer => answer.papers, () => [])
        : [];
      if (sessionId !== feedSessionId.current) return;

      const newGraphPapers = related.filter(candidate =>
        !likedPaperIdsRef.current.has(candidate.id) &&
          !savedPaperIdsRef.current.has(candidate.id) &&
          !readPaperIdsRef.current.has(candidate.id) &&
          !notInterestedIdsRef.current.has(candidate.id) &&
          !sessionSeenPapers.current.has(candidate.id) &&
          !isKnownPaper(candidate.id) &&
          !isOwnPaper(candidate, feedModeRef.current)
      ).slice(0, 5);

        if (newGraphPapers.length > 0) {
          newGraphPapers.forEach(p => {
            p._type = 'graph';
            p._isGraphCandidate = true;
            calculateAndAttachScore(p);
            sessionSeenPapers.current.add(p.id); // Mark as seen to avoid duplicate fetches
          });

          // Insert them in the papers queue ahead of the user
          setPapers(current => {
            if (current.findIndex(p => p.id === paper.id) === -1) return current; // paper not found in current feed

            // The corpus fetch above is a network round trip: the reader may
            // have swiped on while it was in flight, so the paper the
            // interaction named is no longer where they are. Anchor on the
            // deeper of the two (final review, 2026-09-04). The new papers join
            // the unread queue, which the weighted shuffle re-ranks; the
            // notable cards keep their places, as in reRankFeed.
            const reRanked = reRankAfterReader(current, [paper.id, visiblePaperIdRef.current], (others, locked) => (
              diversifiedWeightedShuffle(others, {
                scorePaper: calculateAndAttachScore,
                weights: recommendationWeights.current,
                initialPapers: locked,
              })
            ), newGraphPapers);
            if (!reRanked) return current;
            logRankingBatch('graph expansion', reRanked.queue);

            return [...reRanked.locked, ...reRanked.queue];
          });
          
          console.log(`[Recommender] Inserted ${newGraphPapers.length} related papers into the feed.`);
        }
    } catch (err) {
      console.error('[Recommender] Failed to expand the paper network:', err);
    } finally {
      if (sessionId === feedSessionId.current) isTraversingNetwork.current = false;
    }
  }, [calculateAndAttachScore, isKnownPaper, isOwnPaper, userPreferences]);

  // Load user interactions
  useEffect(() => {
    let cancelled = false;
    let semanticIdleHandle: number | null = null;
    const userId = user?.uid || null;
    const sessionId = ++feedSessionId.current;

    activeUserId.current = userId;
    pageJournalKey.current = null;
    sessionSeenPapers.current = seenPapersForAccount(userId);
    notableAfterRef.current = null;
    guestLean.current = 0;
    feedExcludedIds.current = [];
    feedPlan.current = null;

    // Switching accounts, or signing out, must clear the previous account's
    // papers immediately. This is the only place allowed to blank the sets: a
    // profile that merely failed to load leaves them alone.
    if (leavesLoadedAccount(loadedProfileUserId.current, userId)) {
      // A write still waiting may answer after the same account signs back
      // in: what it sent to the screen is gone with these sets.
      markChangeLog.screenReplaced();
      saveRollback.screenReplaced();
      setLikedPaperIds(new Set<string>());
      setNotInterestedIds(new Set<string>());
      setSavedPaperIds(new Set<string>());
      setReadPaperIds(new Set<string>());
      setLibraryState({ personalLibrary: {}, libraryPapers: {} });
      interactionProfile.current = createEmptyInteractionProfile();
      profileSignals.current = readProfileSignals(null);
      engagementWindow.current = emptyEngagementWindow();
      interactionProfileHydrated.current = false;
      loadedProfileUserId.current = null;
      readLaterRequest.current = null;
      setReadLaterStatus('idle');
      personalLibraryStatus.current = { userId: null, generation: -1, state: 'idle' };
    }
    if (!userId) {
      return () => {
        if (feedSessionId.current === sessionId) feedSessionId.current += 1;
        activeUserId.current = null;
      };
    }

    // Real Firebase mode
    //
    // This used to read the whole `interactions` subcollection, one Firestore
    // read per paper the account had ever scrolled past. It now reads a single
    // aggregate document that is maintained incrementally on every interaction.
    // The old two-phase getDocsFromCache/getDocs dance is gone with it: offline
    // persistence is deliberately off, so that cache is memory-only and empty on
    // a cold load, and it only ever paid off on a remount inside one session.
    // A single document read is a single round trip, so the timeout guard below
    // is all the protection the feed still needs against a slow Firestore.
    /**
     * Everything a profile changes once it is in hand, in one place, so the
     * answer that arrives late does exactly what the answer in time does.
     */
    const applyInteractionProfile = (result: Exclude<ProfileLoadResult, { status: 'unavailable' }>) => {
      try {
        const { profile } = result;
        if (result.repairedDrift) {
          console.info(
            `[Recommender] Aggregate repaired: it was missing ${result.drift!.missing} documents `
            + `(${result.drift!.accounted} contabilizados frente a ${result.drift!.actual} reales).`,
          );
        }
        if (result.rebuilt) {
          console.info(
            `[Recommender] Profile rebuilt from ${result.documentsRead} interactions`
            + `${result.truncated ? ' (truncado en el tope duro)' : ''}.`,
          );
        }
        interactionProfile.current = profile;
        carryViewedPapers(profile);
        // A profile that genuinely came back — including a legitimately empty one
        // for a new account — is safe to write back.
        interactionProfileHydrated.current = true;
        loadedProfileUserId.current = userId;

        // getDocs returned these ids ordered by document id, and the lists that
        // render them still expect exactly that order.
        const orderedSet = (name: CuratedSetName) => new Set(curatedIds(profile, name).sort());
        const liked = orderedSet('liked');
        const notInterested = orderedSet('notInterested');
        const saved = orderedSet('saved');
        const read = orderedSet('read');

        // These sets and the library put every mark back where the profile
        // has it, so a move an answer sent before is no longer on screen. A
        // write still waiting that is refused puts back what the profile
        // holds, when the profile can tell (takeBacksOnProfile).
        takeBacksOnProfile({ marks: markChangeLog, saves: saveRollback }, userId, { liked, read, saved }, result);
        setLikedPaperIds(liked);
        setNotInterestedIds(notInterested);
        setSavedPaperIds(saved);
        setReadPaperIds(read);
        // The reading library is no longer a side effect of the feed's profile
        // load. It carries a serialised paper per record, which is exactly the
        // payload that must not ride along on every feed load, so the screens
        // that render it call ensurePersonalLibrary() instead.
        // A late profile must keep the Mac's independently loaded Read later rows.
        if (!readLaterRequest.current) setLibraryState(current => ({ ...current, personalLibrary: {} }));
        // Bumping the generation gives ensurePersonalLibrary a new identity, so
        // the screens that already asked for the library while the profile was
        // still loading ask again now that it has ids to work with.
        setInteractionProfileGeneration(generation => generation + 1);
        profileSignals.current = readProfileSignals(profile);
        setRecommendationProfileUserId(userId);

        // The liked and saved papers, as the paper corpus enriched them, seed
        // the concept and author affinities when the profile has none. An
        // overlay, not a gate: the sample is capped and runs after the first
        // page has the network, so a large liked library cannot stall the first
        // cards. The sample comes from the aggregate's own order (newest first):
        // `liked`/`saved` above are Sets sorted by id for the lists, and cutting
        // those to 24 kept the alphabetically-first likes forever (audit
        // 2026-09-02, A3).
        // Decided now, before the reader's first event adds entries of its own.
        const needsLearnedSeed = lacksLearnedAffinities(profile);
        const positiveIds = needsLearnedSeed
          ? selectSemanticProfilePositiveIds(curatedIds(profile, 'liked'), curatedIds(profile, 'saved'))
          : [];
        const scheduleIdle = typeof requestIdleCallback === 'function'
          ? (fn: () => void) => requestIdleCallback(fn, { timeout: 2500 })
          : (fn: () => void) => setTimeout(fn, 0);
        const semanticIdleHandleId = scheduleIdle(() => {
          void (async () => {
            // A profile that arrived late replaces this one, and owns the work.
            const superseded = () => cancelled || interactionProfile.current !== profile;
            if (superseded() || positiveIds.length === 0) return;
            const stored = await fetchCorpusPapers(positiveIds).catch((error) => {
              console.warn('Liked papers unavailable for the affinity seed', error);
              return [];
            });
            if (superseded()) return;
            const seedExamples = stored.map(paper => paperAffinitySignals(paper));
            if (seedExamples.length > 0) {
              seedLearnedAffinities(profile, seedExamples);
              profileSignals.current = readProfileSignals(profile);
              scheduleInteractionProfileFlush(userId, profile);
              reRankFeedRef.current();
            }
          })();
        });
        semanticIdleHandle = semanticIdleHandleId;
      } catch (err) {
        if (!cancelled) console.error('Error applying the interaction profile:', err);
      }
    };
    const loadInteractions = async () => {
      interactionProfileHydrated.current = false;
      try {
        const client = createInteractionProfileClient(userId);
        const checkedAt = readProfileDriftCheckedAt(userId);
        const checkDrift = Date.now() - checkedAt > PROFILE_DRIFT_CHECK_INTERVAL_MS;
        // Recorded whatever the outcome: a check that fails must not retry on
        // every single load.
        if (checkDrift) saveProfileDriftCheckedAt(userId, Date.now());

        const profileLoad = loadInteractionProfile({
          readAggregate: client.readAggregate,
          listInteractionPage: client.listInteractionPage,
          writeAggregate: client.writeAggregate,
          countInteractions: client.countInteractions,
          checkDrift,
          userId,
        });
        const settled = await settleWithin(profileLoad, INTERACTIONS_NETWORK_TIMEOUT_MS);
        if (cancelled) return;

        const result = settled.status === 'fulfilled'
          ? settled.value
          : unavailableInteractionProfile({ reason: 'timeout' });

        // UNAVAILABLE means the profile could not be determined, not that it is
        // empty. Overwriting the sets here is what made a user with 39 likes see
        // none, so this path touches nothing: whatever is already on screen for
        // this account stays, and the aggregate stays unwritten.
        if (!hasInteractionProfile(result)) {
          console.warn(
            `[Recommender] Profile unavailable (${result.reason}); keeping the current state.`,
          );
          // The budget decides when the feed may start, not whether the
          // profile counts. The read behind it keeps going (patientRead in
          // interaction-profile-store.ts: it kicks a dead stream and re-asks),
          // and an answer that lands after the budget used to be dropped on
          // the floor — the account then scrolled without its likes, its
          // saved papers or its affinities until a reload. Now it applies the
          // moment it arrives, exactly as an answer in time would have.
          if (settled.status === 'timed_out') {
            profileLoad.then((lateResult) => {
              if (cancelled || !hasInteractionProfile(lateResult)) return;
              console.info('[Recommender] Profile arrived after the budget; applying it now.');
              applyInteractionProfile(lateResult);
            }).catch(() => {});
          }
          return;
        }

        applyInteractionProfile(result);
      } catch (err) {
        if (!cancelled) console.error('Error loading interactions:', err);
      } finally {
        if (!cancelled) setRecommendationProfileUserId(userId);
      }
    };

    void loadInteractions();

    return () => {
      cancelled = true;
      if (semanticIdleHandle != null) {
        if (typeof cancelIdleCallback === 'function') {
          try { cancelIdleCallback(semanticIdleHandle); }
          catch { clearTimeout(semanticIdleHandle); }
        } else {
          clearTimeout(semanticIdleHandle);
        }
      }
      // Anything still sitting in the write debounce belongs to the account we
      // are leaving, so it has to land before the profile ref is reused.
      if (userId && interactionProfileHydrated.current) void flushInteractionProfileNow(userId);
      if (feedSessionId.current === sessionId) feedSessionId.current += 1;
      feedRequestId.current += 1;
      activeUserId.current = null;
    };
  }, [carryViewedPapers, isKnownPaper, user?.uid, markChangeLog, saveRollback, setLibraryState]);

  // The account and interests whose snapshot is on screen. Both effects below
  // restore on a cold mount; the second must not read the snapshot again once
  // the first has shown it, or it would undo what the requests below applied.
  const restoredFeedKeyRef = useRef('');
  // A snapshot can be saved before its page's requests answered, and nothing
  // restarts them after a reload. The restored cards ask again: Crossref for
  // types still unknown, and the abstract sources for a card one can still fill.
  const restoreFeedSnapshot = useCallback((snapshot: FeedSnapshot, mode: string, signature: string) => {
    const key = `${activeUserId.current}:${signature}`;
    const restoredJournals = isDesktop() ? (snapshot.journalIds ?? []).join('|') : null;
    if (restoredFeedKeyRef.current === key && pageJournalKey.current === restoredJournals) return;
    restoredFeedKeyRef.current = key;
    pageJournalKey.current = restoredJournals;
    feedCache.current[mode] = snapshot;
    feedExcludedIds.current = snapshot.excludedIds ?? [];
    feedPlan.current = null;
    // The restore shows these cards in this session, as a load would: a refresh
    // must not offer them again. Only a card's own report makes one "viewed".
    snapshot.papers.forEach(paper => sessionSeenPapers.current.add(paper.id));
    // Only the feed reports the card the reader is on, and a reload can open
    // another page. Until it reports, the card it will open on stands in, so a
    // late book and a re-rank keep each card on its side of the reader.
    visiblePaperIdRef.current ??= restoredReaderCardId(activeUserId.current, snapshot.papers);
    notableAfterRef.current = snapshot.notableAfter ?? null;
    setPapers(snapshot.papers.filter(paper => !isOwnPaper(paper, mode)));
    setPage(snapshot.page || 0);
    setHasMore(snapshot.hasMore !== false);

    const waiting = abstractsInFlight(snapshot.papers, { openAlex: true, europePmc: true, recovery: true });
    const pending = snapshot.papers.filter(paper => waiting.has(paper.id));
    const enrichmentIds = [...new Set(pending.filter(needsOpenAlexEnrichment).map(getOpenAlexEnrichmentId).filter(Boolean))];
    const pmids = [...new Set(pending.map(paper => paper.pmid).filter(Boolean))] as string[];
    followShownPapers({
      mode, sessionId: feedSessionId.current, signature, waiting,
      openAlex: enrichmentIds.length > 0
        ? enrichPapersBatch(enrichmentIds, { timeoutMs: OPENALEX_FEED_REQUEST_TIMEOUT_MS }).catch((err): Awaited<ReturnType<typeof enrichPapersBatch>> => {
          console.error('OpenAlex feed enrichment failed', err);
          return {};
        })
        : null,
      iCite: null,
      europePmc: pmids.length > 0
        ? enrichPubmedIds(pmids).catch((err) => {
          console.warn('Europe PMC feed enrichment failed', err);
          return new Map();
        })
        : null,
      recovery: pending.length > 0 ? recoverFeedAbstracts(pending) : null,
      publications: classifyFeedPublications(snapshot.papers),
    });
  }, [followShownPapers, isOwnPaper]);

  // --- BOREDOM DETECTION ---
  // Tracks consecutive fast skips in the current session to detect user disengagement.
  // When the user rapidly swipes past papers, boredomLevel rises and triggers exploration.
  // Load papers when preferences are available
  const loadPapers = useCallback(async (reset = false, mode?: string | null, pageOverride?: number, { loadType = reset ? 'refresh' : 'load_more', attempt = 'original', keepThroughVisible = false, seenFallback, relaxExclusions = false, retriesTimeout = false, listShown }: Parameters<FeedContextValue['loadPapers']>[3] = {}) => {
    if (!userPreferences || userPreferences.length === 0) return;
    if (!recommendationProfileReady) return;
    // The ref, not `loading`: the scroll sentinel can fire before React commits
    // the reset load's `loading`, and the first-page load it started replaced
    // the reset one.
    if (!reset && feedLoadInFlight.current) return;
    // Rendered while a load that has since ended was running: `papers` lack
    // the page it showed, so this load would hold its page for enrichment as
    // a first screen does and rank it as if no card were shown. The
    // short-page continuation's timer usually fires before React commits
    // that page.
    if (!reset && loading) {
      loadAfterCommit.current = {
        args: [reset, mode, pageOverride, { loadType, attempt, keepThroughVisible, seenFallback, relaxExclusions, retriesTimeout, listShown }],
        requestId: feedRequestId.current,
        sessionId: feedSessionId.current,
      };
      return;
    }

    const activeMode = mode || feedMode;
    if (reset) pageJournalKey.current = journalKey;
    const requestId = ++feedRequestId.current;
    feedLoadInFlight.current = true;
    const activeSessionId = feedSessionId.current;

    setLoading(true);
    setError(null);
    setAutoRetryFor(null);
    pendingFailureEventRef.current = feedFailureEventStep(pendingFailureEventRef.current, { kind: 'load_started' }).hold;

    // A fresh load starts on the corpus's first page, the follows' included:
    // the ranking puts the reader's closest papers there.
    const currentPage = pageOverride ?? (reset ? 0 : page);
    // This page's one notable place in so many cards, drawn from the account's
    // engagement with notable and recent cards (ENG-166). A guest has none,
    // and draws from the prior.
    const notableEvery = sampleNotableEvery(profileSignals.current.temporal);
    // How the page joins the list, with the card the reader is on when it does.
    const pageJoin = () => ({ reset, keepThroughVisible, visiblePaperId: visiblePaperIdRef.current, notableAfter: notableAfterRef.current, every: notableEvery });
    const cardsBefore = cardsBeforePage(papers, pageJoin());
    // A follow change's first page goes on with the session's walk, under its snapshot.
    const continues = continuesWalk({ reset, keepThroughVisible, currentPage, relaxExclusions, workerSkipsSeen: workerSkipsSeen.current });
    // The snapshot lasts as long as the page offsets, including cache misses
    // and browser restores. Removing newly seen rows would skip unread rows.
    if (currentPage === 0 && !continues) {
      feedExcludedIds.current = relaxExclusions ? [] : [...new Set([
        ...[...sessionSeenPapers.current].reverse(),
        ...curatedIds(interactionProfile.current, 'read'),
        ...curatedIds(interactionProfile.current, 'liked'),
        ...curatedIds(interactionProfile.current, 'saved'),
      ])].slice(0, 200);
    }
    const excludedIds = feedExcludedIds.current;

    const isAvailablePaper = (paper: Paper) => (
      isFeedPublication(paper)
      && !notInterestedIdsRef.current.has(paper.id)
      && !readPaperIdsRef.current.has(paper.id)
      && !likedPaperIdsRef.current.has(paper.id)
      && !savedPaperIdsRef.current.has(paper.id)
      && !sessionSeenPapers.current.has(paper.id)
      && !isKnownPaper(paper.id)
      && !isOwnPaper(paper, activeMode)
    );

    // Whether this load's store requests wait the first screen's deadline.
    const loadShape = { reset, hasPapers: papers.length > 0, listShown, retriesTimeout };
    const firstScreen = waitsAsFirstScreen(loadShape);
    const mainWaitsLonger = waitsForMainPage(loadShape);
    const telemetry = startFeedLoad({
      loadType, attempt, firstScreen, track: trackEvent,
      isCurrentAccount: () => feedSessionId.current === activeSessionId && activeUserId.current === user?.uid && auth.currentUser?.uid === user?.uid,
    });
    let degraded = false;
    try {
      // Inside the try, so a throw still releases feedLoadInFlight.
      const corpusPlan = feedPlan.current = feedPlanFor(feedPlan.current, currentPage, {
        selected: userPreferences,
        deselected: deselectedPreferences,
        added: addedPreferences,
        examples: profileSignals.current.positiveExamples,
        exposure: profileSignals.current.categoryExposure,
        affinities: profileSignals.current.categoryAffinities,
        publications: publicationSeeds.current,
      }, interactionProfile.current);
      let newPapers: Paper[] = [];
      let deferredSources: Promise<Paper[][]> | undefined;
      let rankingSeen = false;
      if (activeMode === 'top' || activeMode === null) {
        const allCategories = getAllLeafCategories();
        
        // A followed topic fills only the follows' places (FOLLOWED_PER_PAGE).
        // The main request asks for the reader's interests alone, so a topic
        // of an area they removed or never picked takes none of its places
        // and does not order it (ENG-137); it used to widen the main request
        // (audit 2026-09-02, A4).

        // ─── STEP 2: Choose query mode based on temporal preference ───
        const queryMode = corpusOrder(readerLean());
        const negativeIds = curatedIds(interactionProfile.current, 'notInterested').slice(0, 24);
        // The seen papers the main page and the follows' page send. A profile
        // that arrives late (applyInteractionProfile) or More like this adds
        // to the session's while the requests run, and a paper the Worker sent
        // as unseen does not then say that the reader has seen their ranking.
        const seenSent = new Set(feedSeenIds(sessionSeenPapers.current, workerSkipsSeen.current));
        const shared = { page: currentPage, order: queryMode, negativeIds, excludedIds, seen: seenSent, firstScreen };

        // ─── STEP 3: The reader's categories and follows, from the paper corpus ───
        // One request stands for every source the feed reads: the Worker
        // harvests, merges and enriches them once a day (worker/paper-store.ts)
        // and ranks each interest group of the plan by its own examples. It
        // asks for the fifteen the page shows, and says what the reader has
        // seen: a Worker that skips seen papers sends the next fifteen they
        // have not, however many pages they saw before. A paper asked for and
        // left out joins the seen papers below, so it does not come back.
        // The follows are optional: they join the page if they answer in time.
        // Start exploration beside the main request, within the same render budget.
        const explorationRequests: Promise<Paper[]>[] = [];
        const currentBoredom = boredomLevel.current;
        
        // Adjacent categories within the user's parent areas, chosen by what
        // exploring each of them has returned so far.
        const nearbyCats = pickExplorationCategories(
          nearbyExplorationCategories(userPreferences, profileSignals.current.categoryAffinities, deselectedPreferences),
          profileSignals.current.categoryExposure,
        );

        const boredomThreshold = getBoredomThreshold();
        const exploreCount = currentBoredom >= boredomThreshold
          ? Math.min(NEARBY_EXPLORATION_MAX, Math.floor((currentBoredom - boredomThreshold) / 2) + 5)
          : 5; // Baseline exploration: cold-start users deserve real serendipity

        const explore = (categories: string[], count: number) => fetchCorpusPage({
          categories: categories.slice(0, MAIN_CATEGORIES),
          page: Math.floor(Math.random() * 30 / count),
          pageSize: count,
          order: queryMode,
          negativeIds,
          excludedIds,
          firstScreen: shared.firstScreen,
        }).then(({ papers }) => {
          papers.forEach(p => {
            p._type = 'exploration';
            p._debugScore = { isExploration: true };
          });
          return papers;
        }, (e: unknown) => {
          console.error('Error fetching explore papers:', e);
          return [];
        });
        if (nearbyCats.length > 0) {
          explorationRequests.push(explore(nearbyCats, reset ? FIRST_SCREEN_EXPLORATION : exploreCount));
        }

        // If highly bored, pull from completely random categories outside user areas
        if (!reset && currentBoredom >= boredomThreshold * 1.5) {
          const randomCats = allCategories
            .filter(c => !userPreferences.includes(c.id) && !nearbyCats.includes(c.id) && !deselectedPreferences.includes(c.id))
            .map(c => c.id)
            .sort(() => 0.5 - Math.random())
            .slice(0, 2);
          if (randomCats.length > 0) explorationRequests.push(explore(randomCats, RANDOM_EXPLORATION));
        }

        // ─── STEP 4: Followed topics, authors, institutions and projects ───
        const followedCandidates = followedEntities.length > 0
          ? loadTopicRetrieval().then(module => fetchFollowedEntityCandidates(
            followedCorpusRequest(corpusPlan, followedEntities, follow => module.getFollowedTopicCategoryIds([follow]), { ...shared, firstScreen: mainWaitsLonger }),
          ))
          : Promise.resolve<Paper[]>([]);
        const { main, optional: [followedPapers, ...explorationAnswers] } = await awaitScreenSources(
          fetchCorpusPage({
            ...mainCorpusRequest(corpusPlan, shared),
            firstScreen: mainWaitsLonger,
            continues,
            // Unseen notable papers for the places of the largest page this
            // load can show: the corpus's fifteen, the follows' six and the
            // exploration cards (two on the first screen, up to ten after it);
            // and the spares. A page has one place at least.
            notable: notableRequest(cardsBefore, PAGE_SIZE + FOLLOWED_PER_PAGE + (reset ? FIRST_SCREEN_EXPLORATION : NEARBY_EXPLORATION_MAX + RANDOM_EXPLORATION), visiblePaperIdRef.current, notableAfterRef.current, notableEvery),
          }, { onVersion: telemetry.recordWorkerVersion }).then(answer => {
            rankingSeen = hasSeenRanking(answer, seenSent);
            workerSkipsSeen.current = answer.skipsSeen;
            return answer.papers;
          }),
          [
            { answer: followedCandidates, budgetMs: OPTIONAL_SOURCE_RENDER_BUDGET_MS, waitWithMain: mainWaitsLonger },
            ...explorationRequests.map(answer => ({ answer, budgetMs: FEED_SOURCE_RENDER_BUDGET_MS })),
          ],
          firstScreen,
          isDesktop() ? {
            canShow: candidates => candidates.filter(paper => !paper._notable && isAvailablePaper(paper)).length >= PAGE_SIZE,
            defer: remaining => { deferredSources = remaining; },
          } : undefined,
        );
        const mainFailure = 'error' in main ? main : null;
        if (mainFailure) {
          degraded = true;
          console.error('Error fetching main papers:', mainFailure.error);
        }
        const mainPapers = 'value' in main ? main.value : [];
        mainPapers.forEach(p => { p._type = 'exploit'; });

        // Only give up when the follows cannot bootstrap the feed either, nor
        // the seen papers carried from an earlier page.
        const explorationPapers = explorationAnswers.flat();
        if (mainFailure && followedPapers.length === 0 && explorationPapers.length === 0 && !seenFallback?.papers?.length) {
          // The store's own error, so the reader's error state keeps its cause.
          throw mainFailure.error;
        }

        // ─── STEP 6: Merge, deduplicate, score, and shuffle ───
        const allFetched = [...mainPapers, ...followedPapers, ...explorationPapers];
        
        const uniqueMap = new Map<string, Paper>();
        allFetched.forEach(p => {
          const existing = uniqueMap.get(p.id);
          if (existing) {
            uniqueMap.set(p.id, {
              ...withPaperEvidenceOf(existing, p),
              _followedEntityMatches: mergeFollowEntityMatches(existing._followedEntityMatches, p._followedEntityMatches),
            });
          } else {
            uniqueMap.set(p.id, p);
          }
        });
        
        const corePapers = Array.from(uniqueMap.values());
        newPapers = corePapers;

      } else {
        newPapers = await fetchPapers(userPreferences, currentPage * PAGE_SIZE, PAGE_SIZE, activeMode);
      }
      if (requestId !== feedRequestId.current) return;

      if ((!reset || keepThroughVisible) && newPapers.some(paper => paper.corpusUpdatedAt !== undefined || paper.acceptedConference || paper.studyType || paper.trialRegistration)) {
        const userId = activeUserId.current;
        const signature = feedPreferenceSignature(userPreferences);
        setPapers(current => {
          if (feedSessionId.current !== activeSessionId) return current;
          const next = mergeFeedEvidence(current, newPapers);
          const cached = feedCache.current[activeMode];
          if (next !== current && cached) {
            const snapshot = { ...cached, papers: next };
            feedCache.current[activeMode] = snapshot;
            scheduleFeedSnapshotWrite(userId, signature, snapshot);
          }
          return next;
        });
      }

      // Keep the raw candidates until here: an entirely excluded page still
      // proves that the provider has results and pagination should continue.
      let filtered = newPapers.filter(isAvailablePaper);
      // A notable paper the feed does not show counts as viewed.
      notablePassedOver(newPapers, isAvailablePaper).forEach(paper => markPaperViewed(paper.id, activeUserId.current));
      // A paper the feed does not show (one the reader saw, liked, saved, read
      // or dismissed, or a book) becomes the newest of the seen papers, so the
      // next request holds it even when it had left the 2,000 a request holds,
      // and a Worker that skips seen papers walks past it.
      newPapers.forEach(paper => { if (!isAvailablePaper(paper)) markSeenLatest(sessionSeenPapers.current, paper.id); });

      // No paper on this page can be shown: try a later page before showing
      // seen papers again, unless the reader has seen their whole ranking.
      // From a Worker that skips seen papers, the next page passes over the
      // ones this page left out.
      if (showsNoPaper(filtered)) {
        // Shown before, but never liked, saved, read or dismissed.
        const bypassSeen = newPapers.filter((p) =>
          isFeedPublication(p) &&
          !notInterestedIdsRef.current.has(p.id) && 
          !readPaperIdsRef.current.has(p.id) &&
          !likedPaperIdsRef.current.has(p.id) &&
          !savedPaperIdsRef.current.has(p.id) &&
          !isKnownPaper(p.id) &&
          !isOwnPaper(p, activeMode)
        );
        // `filtered` holds only this page's unseen notable cards now.
        const plan = planUnshowablePage({
          candidateCount: newPapers.length, currentPage, seenFallback, shownBeforeHere: bypassSeen, notableHere: filtered, reset, rankingSeen,
          excludedCount: activeMode === 'top' || activeMode === null ? excludedIds.length : 0,
        });
        if (plan.kind === 'relax-exclusions') {
          telemetry.finish({ result: 'continued' });
          return loadPapersRef.current?.(reset, activeMode, plan.page, { loadType, attempt: 'continuation', keepThroughVisible, relaxExclusions: true, retriesTimeout, listShown });
        }
        if ((activeMode === 'top' || activeMode === null) && isEmptyFirstPage(reset, newPapers.length, seenFallback)) {
          throw emptyFirstPageError();
        }
        if (plan.kind === 'next-page') {
          telemetry.finish({ result: 'continued' });
          const nextPageToFetch = plan.page;
          console.log(`Every paper on page ${currentPage} was seen or acted on, fetching page ${nextPageToFetch} automatically...`);
          const loadNextPage = () => {
            if (requestId === feedRequestId.current && feedSessionId.current === activeSessionId) {
              return loadPapersRef.current?.(reset, activeMode, nextPageToFetch, { loadType, attempt: 'continuation', keepThroughVisible, seenFallback: plan.seenFallback, relaxExclusions, retriesTimeout, listShown });
            }
          };
          // A reset goes on as this same load: the first screen keeps waiting
          // instead of showing an empty feed for a moment, and a refresh still
          // replaces the list rather than extending the old one.
          if (reset) return loadNextPage();
          // This load ends here, so the next page's load is not refused as a second one.
          feedLoadInFlight.current = false;
          setLoading(false);
          setPage(nextPageToFetch);
          setTimeout(loadNextPage, 0);
          return;
        }
        if (plan.kind === 'show-seen') {
          console.log('No later page has a paper the reader has not seen; showing seen papers again.');
          filtered = plan.papers;
        }
      }

      // The page shows every paper it asked for, in the reader's order: the
      // corpus's fifteen, the follows' and exploration's. The notable cards
      // keep the corpus's order and take only their places; one left out is
      // still unseen, and a later page gets it again.
      const notableCards = filtered.filter(paper => paper._notable);
      filtered = filtered.filter(paper => !paper._notable);
      if (activeMode === 'top' || activeMode === null) {
        filtered = diversifiedWeightedShuffle(filtered, {
          scorePaper: calculateAndAttachScore,
          weights: recommendationWeights.current,
          initialPapers: reset && !keepThroughVisible ? [] : papers,
        });
        // The corpus enriched these papers when it stored them: the page is
        // shown as it arrived.
        logRankingBatch('fresh feed', filtered);
      }

      // The papers this load shows are not offered again this session. They are
      // not "viewed" until a card reports it (markPaperViewed), so the next load
      // may show one the reader never reached. A notable card counts once it
      // has its place, below.
      filtered.forEach(p => sessionSeenPapers.current.add(p.id));

      // The page joins the list as it is now, not `papers` as this load found
      // it (joinFeedPage). A follow change refreshes the ranking but the
      // reader keeps their place: the cards through the visible one stay, the
      // fresh page lands below them. A plain reset still replaces all.
      const addPage = (shown: Paper[]) => joinFeedPage(shown, filtered, notableCards, pageJoin());
      const { nextPage, hasMore: nextHasMore } = pageAfterLoad(newPapers.length, currentPage, seenFallback);
      const snapshotUserId = activeUserId.current;
      const preferenceSignature = feedPreferenceSignature(userPreferences);
      // A load that brings no card the list lacks leaves the last visit's
      // cards with their saved date and note (loadOverList). A notable card
      // counts only where the join gives it a place.
      const loaded = loadOverList({ listed: papersRef.current, joined: addPage(papersRef.current), lastVisit });

      setPapers(current => {
        const nextPapers = addPage(current);
        const listed = new Set(nextPapers.map(p => p.id));
        notableCards.forEach(p => { if (listed.has(p.id)) sessionSeenPapers.current.add(p.id); });
        // The cache and the snapshot keep the list the reader sees.
        feedCache.current[activeMode] = { papers: nextPapers, page: nextPage, hasMore: nextHasMore, notableAfter: notableAfterRef.current, excludedIds, savedAt: loaded.savedAt, journalIds };
        // This write is synchronous and bypasses the debounce map on purpose —
        // it's the primary persist, not a merge, so it should land immediately.
        // But it shares its localStorage key (userId, preferenceSignature) with
        // whatever an in-flight enrichment's `scheduleFeedSnapshotWrite` may
        // already have pending from an earlier `loadPapers` call (feedSessionId
        // does not guard this key — only `traverseAndExpandNetwork` bumps it):
        // an enrichment can schedule against a smaller, older cache object,
        // and if this fresher write lands before that timer fires, the stale
        // one would overwrite it 500ms later and regress the snapshot. Cancel
        // any pending write for this exact key first so this fresher write is
        // always the one left standing.
        const snapshotWriteKey = `${snapshotUserId}:${preferenceSignature}`;
        const pendingSnapshotWrite = pendingSnapshotWritesRef.current.get(snapshotWriteKey);
        if (pendingSnapshotWrite) {
          clearTimeout(pendingSnapshotWrite.timer);
          pendingSnapshotWritesRef.current.delete(snapshotWriteKey);
        }
        writeFeedSnapshot(snapshotUserId, preferenceSignature, feedCache.current[activeMode]);
        return nextPapers;
      });
      if (deferredSources) {
        void deferredSources.then(sources => {
          const incoming = sources.flat();
          const currentPlan = () => feedSessionId.current === activeSessionId
            && feedPlan.current === corpusPlan && auth.currentUser?.uid === snapshotUserId;
          if (!incoming.length || !currentPlan()) return;
          const available = new Set([...incoming, ...notableCards].filter(isAvailablePaper).map(paper => paper.id));
          incoming.forEach(paper => {
            if (available.has(paper.id) && !notableCards.some(notable => notable.id === paper.id)) {
              sessionSeenPapers.current.add(paper.id);
            }
          });
          startTransition(() => setPapers(current => {
            if (!currentPlan()) return current;
            const next = mergeDeferredSources(current, incoming, {
              isAvailable: paper => available.has(paper.id),
              visiblePaperId: visiblePaperIdRef.current,
              notable: notableCards,
              notableAfter: notableAfterRef.current,
              every: notableEvery,
              rank: (queue, locked) => diversifiedWeightedShuffle(queue, {
                scorePaper: calculateAndAttachScore,
                weights: recommendationWeights.current,
                initialPapers: locked,
              }),
            });
            if (next === current) return current;
            next.forEach(paper => { if (paper._notable) sessionSeenPapers.current.add(paper.id); });
            const cached = feedCache.current[activeMode];
            if (cached) {
              feedCache.current[activeMode] = { ...cached, papers: next };
              scheduleFeedSnapshotWrite(snapshotUserId, preferenceSignature, feedCache.current[activeMode]);
            }
            return next;
          }));
        }).catch(error => { console.error('Could not add complementary feed papers:', error); });
      }
      setPage(nextPage);
      setHasMore(nextHasMore);
      telemetry.finish({ result: filtered.length + notableCards.length > 0 ? 'success' : 'empty', degraded });
      autoRetryUsedRef.current = false; // successful load re-arms the safety retry
      setLastVisit(current => lastVisitAfterLoad(current, loaded.added));

      // A short first screen should fill itself even before the reader reaches
      // the scroll sentinel. Use the same bounded pagination as excluded pages;
      // a competing load or reset cancels this scheduled continuation. The
      // joined list exists only inside the update above, so this counts from
      // the list this load found: a card removed since can skip a
      // continuation, which the scroll sentinel then makes up for, and a card
      // inserted since can ask for one page more.
      if (addPage(papers).length < PAGE_SIZE && canFetchNextPage(newPapers.length, currentPage)) {
        setTimeout(() => {
          if (requestId === feedRequestId.current && feedSessionId.current === activeSessionId) {
            void loadPapersRef.current?.(false, activeMode, nextPage);
          }
        }, 0);
      }

    } catch (failure) {
      if (requestId === feedRequestId.current) {
        telemetry.finish({ result: 'error', error: failure });
        const { error: shownError, autoRetry } = feedLoadOutcome(failure);
        const retryDue = reset && autoRetry && !autoRetryUsedRef.current;
        // A first load that failed with nothing on screen shows the cards of
        // the account's last saved feed the reader has not seen, with or
        // without an automatic retry (ENG-188).
        const lastVisitStep = lastVisitOnFailedReset({ nothingShown: papersRef.current.length === 0 && feedSessionId.current === activeSessionId, retryDue, lastVisit, error: shownError });
        const lastVisitShown = reset && lastVisitStep.readSaved
          ? lastVisitCards(activeUserId.current, feedPreferenceSignature(userPreferences), isAvailablePaper)
          : null;
        setError(shownError);
        // Under the last visit's cards the tail offers Try again for a next
        // page, as under any shown list.
        setResetFailed(reset && !lastVisitShown && !showsLastVisit(lastVisit.status));
        if (lastVisitShown) {
          // Nothing is on screen, so no snapshot is either.
          restoredFeedKeyRef.current = '';
          restoreFeedSnapshot({ papers: lastVisitShown.papers, page: 0, hasMore: true, savedAt: lastVisitShown.savedAt, journalIds }, activeMode, feedPreferenceSignature(userPreferences));
          setLastVisit({ status: lastVisitStep.shown, savedAt: lastVisitShown.savedAt });
        } else if (reset) {
          setLastVisit(lastVisitStep.kept);
        }
        // One event per failed attempt, sent where the load runs: a remounted
        // feed screen showing the same error must not send it again. Off /feed,
        // or behind a card that still hides the error, it is held until the
        // failed feed is on screen. A load whose automatic retry is due sends
        // it too, although the feed's wait covers its error.
        const { send, hold } = feedFailureEventStep(pendingFailureEventRef.current, {
          kind: 'load_failed',
          failure,
          screen: { feedVisible: feedRouteActiveRef.current, error: shownError, shownPapers: papersRef.current.length },
        });
        pendingFailureEventRef.current = hold;
        if (send) void trackEvent('app_error', send);
        // A transient multi-source failure used to require a manual reload.
        // Retry ONCE per session automatically; further failures keep the
        // error state with its manual "Try again" so there is no cascade.
        // While the retry is due, the feed shows its wait, not the error.
        if (reset && autoRetry && !autoRetryUsedRef.current) {
          autoRetryUsedRef.current = true;
          setAutoRetryFor(requestId);
          const retry = automaticRetry(failure, firstScreen);
          setTimeout(() => {
            setAutoRetryFor(current => (current === requestId ? null : current));
            if (requestId === feedRequestId.current && feedSessionId.current === activeSessionId) {
              // Fresh papers join below the card the reader is on.
              void loadPapersRef.current?.(true, activeMode, undefined, { loadType, attempt: 'automatic_retry', keepThroughVisible: keepThroughVisible || Boolean(lastVisitShown), retriesTimeout: retry.retriesTimeout });
            }
          }, retry.pauseMs);
        }
      }
    } finally {
      telemetry.finish({ result: 'superseded' });
      if (requestId === feedRequestId.current) {
        feedLoadInFlight.current = false;
        setLoading(false);
      }
    }
  }, [
    userPreferences, deselectedPreferences, addedPreferences, page, papers, loading, feedMode,
    profileSignals, isKnownPaper, isOwnPaper, markPaperViewed, readerLean,
    calculateAndAttachScore, followedEntities, journalIds, journalKey, recommendationProfileReady, trackEvent, user?.uid,
    lastVisit, restoreFeedSnapshot, scheduleFeedSnapshotWrite,
  ]);

  const preferencesSignatureRef = useRef<string | null>(null);
  const restoredSnapshotKeyRef = useRef('');

  useEffect(() => {
    const signature = feedPreferenceSignature(userPreferences);
    const restoreKey = user?.uid && signature ? `${user.uid}:${signature}` : '';
    if (restoredSnapshotKeyRef.current === restoreKey) return;

    const snapshot = readFeedSnapshot(user?.uid, signature);
    return scheduleRefresh(restoredSnapshotKeyRef, restoreKey, () => {
      setLastVisit({ status: null });
      if (snapshot?.papers?.length) {
        restoreFeedSnapshot(snapshot, feedMode, signature);
      } else if (restoreKey) {
        restoredFeedKeyRef.current = '';
        setPapers([]);
        setPage(0);
        setHasMore(true);
      }
    });
  }, [feedMode, isKnownPaper, restoreFeedSnapshot, user?.uid, userPreferences]);

  // A changed set of interests must invalidate the cached feed and replace it.
  // A plain cold mount must not: restoring the snapshot and then firing a
  // replacing refresh swapped the cards out from under the reader 1–8.6 s in
  // (measured 2026-08-22), and chased already-seen pages through up to three
  // extra source waves. On cold mount the snapshot stands on its own and the
  // infinite-scroll sentinel fetches the next page when the reader nears the
  // end — fresh content arrives below the current card instead of on top of it.
  useEffect(() => {
    const signature = feedPreferenceSignature(userPreferences);
    const plan = planPreferencesRefresh({
      applied: preferencesSignatureRef.current,
      signature,
      ready: recommendationProfileReady,
      onFeedRoute: feedRouteActive,
      // Another route can restore the page before the reader changes journals
      // and opens For You for the first time.
      restored: restoredFeedKeyRef.current === `${activeUserId.current}:${signature}` && pageJournalKey.current === journalKey,
    });
    if (plan.action === 'forget') preferencesSignatureRef.current = null;
    if (plan.action === 'keep-restored') preferencesSignatureRef.current = signature;
    if (plan.action !== 'load') return;

    feedCache.current = {};
    const snapshot = readFeedSnapshot(user?.uid, signature);
    return scheduleRefresh(preferencesSignatureRef, signature, () => {
      if (snapshot?.papers?.length) {
        restoreFeedSnapshot(snapshot, feedMode, signature);
        if (plan.coldMount) return;
      } else {
        setPapers([]);
        setPage(0);
        setHasMore(true);
      }
      void loadPapers(true, null, undefined, { loadType: plan.coldMount ? 'initial' : 'refresh', listShown: Boolean(snapshot?.papers?.length) });
    });
  }, [feedMode, feedRouteActive, isKnownPaper, journalKey, loadPapers, recommendationProfileReady, restoreFeedSnapshot, user?.uid, userPreferences]);

  // The last following signature the FEED applied, or null while there is no
  // account to have one. Null, not '': the tree no longer remounts when the
  // uid arrives (account-scope.ts adopts the first account at the same
  // generation), so with '' recorded while the session was still unknown, the
  // account's real follows landing read as a follow CHANGE — a re-rank and,
  // with the profile ready, a replacing reload — on every signed-in cold load.
  const followingSignatureRef = useRef<string | null>(null);
  // The following signature whose replacing reload ran or was not due.
  const followingReloadRef = useRef<string | null>(null);

  useEffect(() => {
    // Warm the topic table as soon as a topic follow is known, off the feed's
    // critical path, so loadPapers meets a resident module.
    if (followedEntities.some(entity => entity?.type === 'topic')) void loadTopicRetrieval();
    if (followingLoading) return;
    const signature = followedEntities
      .map(entity => `${entity.type}:${entity.canonicalId}`)
      .sort()
      .join('|');
    // Off the feed route nothing is compared nor recorded: a follow toggled
    // from an entity page is picked up on the next visit to the feed, against
    // the last signature the feed applied — so following and unfollowing on
    // the way costs nothing, and no source cascade fires for a feed nobody is
    // looking at (reported 2026-09-07, same rule as the preferences effect).
    if (!feedRouteActive) return;
    if (!user?.uid) {
      followingSignatureRef.current = null;
      followingReloadRef.current = null;
      return;
    }
    // A local journal can change while the first remote follows are pending.
    // If preferences already require a new first page, let that load cover
    // both changes instead of starting another request.
    const journalsChanged = journalKey !== null && pageJournalKey.current !== null && pageJournalKey.current !== journalKey;
    if ((followingSignatureRef.current === null && !journalsChanged)
      || (journalsChanged && preferencesSignatureRef.current !== feedPreferenceSignature(userPreferences))) {
      followingSignatureRef.current = signature;
      followingReloadRef.current = signature;
      return;
    }
    if (followingSignatureRef.current !== signature) {
      followingSignatureRef.current = signature;
      reRankFeed();
    }
    if (followingReloadRef.current === signature) return;
    if (!recommendationProfileReady) {
      followingReloadRef.current = signature;
      return;
    }
    feedCache.current = {};
    // mergeFreshFeedPage keeps the cards through the visible one and lands
    // the fresh ranking below them. reRankFeed() above changes papers
    // whenever it reorders anything, changing loadPapers' identity, so this
    // effect's cleanup can clear the timer before it fires. The reload is
    // recorded only when the timer runs, so the next run schedules it again
    // without re-ranking twice.
    return scheduleRefresh(followingReloadRef, signature, () => {
      void loadPapers(true, null, undefined, { keepThroughVisible: true });
    });
  }, [feedRouteActive, followedEntities, followingLoading, isKnownPaper, journalKey, loadPapers, reRankFeed, recommendationProfileReady, user?.uid, userPreferences]);

  // Save current papers to cache before switching, then restore or fetch
  const handleSetFeedMode = useCallback((newMode: string) => {
    if (newMode === feedMode) return;

    // Save current state to cache
    feedCache.current[feedMode] = { papers, page, hasMore, excludedIds: feedExcludedIds.current, journalIds: feedCache.current[feedMode]?.journalIds };

    // Check if we have cached data for the new mode
    const cached = feedCache.current[newMode];
    if (cached && cached.papers.length > 0) {
      feedExcludedIds.current = cached.excludedIds ?? [];
      feedPlan.current = null;
      // Re-filter cached papers to ensure newly liked/saved papers are removed
      const refiltered = cached.papers.filter(p => 
        !notInterestedIdsRef.current.has(p.id) && 
        !readPaperIdsRef.current.has(p.id) &&
        !likedPaperIdsRef.current.has(p.id) &&
        !savedPaperIdsRef.current.has(p.id) &&
        !isKnownPaper(p.id) &&
        !isOwnPaper(p, newMode)
      );
      
      setPapers(refiltered);
      setPage(cached.page);
      setHasMore(cached.hasMore);
      setFeedMode(newMode);
    } else {
      // No cache — fetch fresh
      setPapers([]);
      setPage(0);
      setHasMore(true);
      setFeedMode(newMode);
      setTimeout(() => loadPapers(true, newMode, undefined, { listShown: false }), 0);
    }
  }, [feedMode, hasMore, isKnownPaper, isOwnPaper, loadPapers, page, papers]);

  // A due automatic retry is the next load. The scroll sentinel stays mounted
  // under the first wait's veil, and must not start pages in front of it.
  // The sentinel marks the retries it makes by itself after a failed page, and
  // counts only those that started: loadPapers also refuses a load while the
  // reader's interests or profile are not ready.
  const loadMore = useCallback((attempt?: FeedLoadAttempt) => {
    if (!hasMore || feedLoadInFlight.current || autoRetryPending) return false;
    void loadPapers(false, undefined, undefined, { attempt });
    return feedLoadInFlight.current || loadAfterCommit.current !== null;
  }, [autoRetryPending, hasMore, loadPapers]);

  // Keep a ref to the latest loadPapers so refreshFeed never captures a stale closure
  useLayoutEffect(() => {
    loadPapersRef.current = loadPapers;
    const stored = loadAfterCommit.current;
    if (!stored) return;
    loadAfterCommit.current = null;
    // From a timer: a load started inside this effect would add a render
    // before the browser shows the page. Checked when it fires, like the
    // continuation timer's call: after another load or an account change,
    // the stored page no longer follows the cards on screen.
    setTimeout(() => {
      if (stored.requestId === feedRequestId.current && stored.sessionId === feedSessionId.current) {
        void loadPapersRef.current?.(...stored.args);
      }
    }, 0);
  }, [loadPapers]);

  const refreshFeed = useCallback(async (attempt?: FeedLoadAttempt) => {
    setIsRefreshing(true);
    clearCache();
    feedCache.current = {};
    // We intentionally DO NOT clear papers here to prevent a black screen flash.
    // loadPapers will overwrite them once the fresh data arrives.
    
    // On Mac, a single beat covers the card's 180 ms exit. A slower request
    // keeps the spinner until its papers arrive.
    try {
      await Promise.all([
        // reset=true, mode=null. FeedContainer jumps to the top for a
        // refresh, and its scroll event can arrive before the new cards and
        // name an old one: the reader is on the first card.
        loadPapersRef.current?.(true, null, undefined, { attempt })?.then(() => { visiblePaperIdRef.current = null; }),
        new Promise((resolve) => setTimeout(resolve, isDesktop() ? MOTION_BASE_S * 1000 : 800))
      ]);
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  const toggleLike = useCallback(async (paperInput: Paper, surface?: string, options?: MarkWriteOptions) => {
    const paper = withInteractionId(paperInput);
    const userId = user?.uid;
    const isCurrentlyLiked = markStartsOn(options, likedPaperIds.has(paper.id));
    // Read at the tap, for the reverse event of a refusal too.
    const notable = feedCardNotable(paperInput, surface);

    // ─── BOREDOM RESET & GRAFO EXPANSION: liking = highly engaged ───
    if (!isCurrentlyLiked) {
      boredomLevel.current = 0;
      void traverseAndExpandNetwork(paper);
      countEngagement(paperInput.id, { likes: 1 });
    }
    // By updater: a refusal that lands after another like changed must move
    // only this paper back, not restore the set as it was when this call began.
    // `restores` on the undo of a refused change, and on a press that takes
    // back one still waiting: the like that takes back an unlike restores what
    // that unlike took from the counts.
    const showLiked = (liked: boolean, restores = false) => {
      recordProfileEvent({
        paperId: paper.id,
        kind: liked ? 'like' : 'unlike',
        category: paper.primaryCategory,
        notable,
        restores,
      }, paper);
      setLikedPaperIds((ids) => {
        const next = new Set(ids);
        if (liked) next.add(paper.id);
        else next.delete(paper.id);
        return next;
      });
    };

    const storedPaper = isCurrentlyLiked ? undefined : serializeInteractionPaper(paper, getLibraryState());
    const entryBeforeWrite = getLibraryState().personalLibrary[paper.id];
    await writeMark({
      show: (takesBack) => {
        showLiked(!isCurrentlyLiked, takesBack);
        reRankFeed(paper.id);
      },
      undo: () => showLiked(isCurrentlyLiked, true),
      failure: 'Error saving like:',
      afterWrite: options?.afterWrite,
      throwOnError: options?.throwOnError,
      onRemoved: options?.onRemoved,
      stillSignedIn: () => auth.currentUser?.uid === userId,
      changes: markChangeLog,
      markKey: markKey(userId, 'like', paper.id),
      from: isCurrentlyLiked,
      to: !isCurrentlyLiked,
      isOn: () => likedPaperIdsRef.current.has(paper.id),
      write: async () => {
        if (!userId) return;
        const ref = interactionDocRef(userId, paper.id);
        await setDoc(ref, definedFields({
          liked: !isCurrentlyLiked,
          paperTitle: paper.title, paperAuthors: paper.authors?.slice(0, 3),
          paperCategory: paper.primaryCategory,
          paperAbstract: abstractExcerpt(paper) || undefined,
          // The same copy a save keeps. A like used to store only the title
          // and three authors, so the row on the Liked tab knew no DOI, no
          // arXiv id and no year for the paper — nothing to build a link or a
          // kicker from. Written on like only; an unlike changes the flag.
          paper: storedPaper && copyForMergeWrite(storedPaper),
          timestamp: new Date().toISOString(),
          deviceType: getDeviceInfo().type,
        }), { merge: true });
        if (storedPaper && auth.currentUser?.uid === userId) {
          setLibraryState(current => ({
            personalLibrary: libraryAfterInteraction(current.personalLibrary, paper.id, storedPaper, entryBeforeWrite),
            libraryPapers: loadedAfterInteraction(current.libraryPapers, paper.id, storedPaper),
          }));
        }
        void trackEvent('like_change', {
          action: isCurrentlyLiked ? 'remove' : 'add', paper_id: paper.id,
        });
      },
    });
  }, [withInteractionId, recordProfileEvent, countEngagement, feedCardNotable, user?.uid, likedPaperIds, reRankFeed, traverseAndExpandNetwork, trackEvent, markChangeLog, getLibraryState, setLibraryState]);

  const markNotInterested = useCallback(async (paperInput: Paper) => {
    const paper = withInteractionId(paperInput);
    const userId = user?.uid;
    const newNotInterested = new Set(notInterestedIdsRef.current);
    newNotInterested.add(paper.id);
    setNotInterestedIds(newNotInterested);
    // The card being removed is the one the reader is on: its successor slides
    // into the viewport and is where they now are. Without it the re-rank below
    // finds no anchor in the removed id and falls back to the top, reshuffling
    // everything under the reader (final review, 2026-09-04).
    const papers = papersRef.current;
    const removedIndex = papers.findIndex((p) => p.id === paper.id);
    const successorId = removedIndex >= 0
      ? (papers[removedIndex + 1]?.id ?? papers[removedIndex - 1]?.id ?? null)
      : null;
    const readerCardId = visiblePaperIdRef.current;
    notableAfterRef.current = notablePlaceAfterDismissal(papers, paper.id, readerCardId, notableAfterRef.current);
    // The slide fires no scroll event, so FeedContainer does not report the
    // successor. A late Crossref answer reads this ref to keep the reader's card.
    if (readerCardId === paper.id) visiblePaperIdRef.current = successorId;
    setPapers((prev) => withoutDismissedCard(prev, paper.id, readerCardId));
    recordProfileEvent({
      paperId: paper.id,
      kind: 'notInterested',
      category: paper.primaryCategory,
    }, paper);
    reRankFeed(successorId || paper.id);

    if (userId) {
      try {
        const ref = interactionDocRef(userId, paper.id);
        await setDoc(ref, definedFields({
          notInterested: true, paperCategory: paper.primaryCategory,
          paperAbstract: abstractExcerpt(paper) || undefined,
          timestamp: new Date().toISOString(),
          deviceType: getDeviceInfo().type,
        }), { merge: true });
      } catch (err) {
        console.error('Error saving not interested:', err);
      }
    }
  }, [withInteractionId, reRankFeed, recordProfileEvent, user?.uid]);

  // Takes a "Not interested" back. With `atIndex`, the paper returns to this
  // list there, at the card the reader is on, so it comes back where they let
  // it go. Following renders a list of its own filtered by `notInterestedIds`
  // and passes none: the set alone brings it back there.
  const undoNotInterested = useCallback(async (paperInput: Paper, atIndex: number | null = null) => {
    const paper = withInteractionId(paperInput);
    const userId = user?.uid;
    const newNotInterested = new Set(notInterestedIdsRef.current);
    newNotInterested.delete(paper.id);
    setNotInterestedIds(newNotInterested);
    if (atIndex !== null) {
      setPapers((prev) => {
        if (prev.some((p) => p.id === paperInput.id)) return prev;
        const at = Math.min(Math.max(atIndex, 0), prev.length);
        return [...prev.slice(0, at), paperInput, ...prev.slice(at)];
      });
      // As in markNotInterested: the swap fires no scroll event.
      visiblePaperIdRef.current = paperInput.id;
    }
    recordProfileEvent({
      paperId: paper.id,
      kind: 'undoNotInterested',
      category: paper.primaryCategory,
    }, paper);

    if (userId) {
      try {
        await updateDoc(interactionDocRef(userId, paper.id), { notInterested: deleteField() });
      } catch (err) {
        console.error('Error undoing not interested:', err);
      }
    }
  }, [withInteractionId, recordProfileEvent, user?.uid]);

  const markAsRead = useCallback(async (paperInput: Paper) => {
    const paper = withInteractionId(paperInput);
    const userId = user?.uid;
    if (!userId) return;
    // A Reading history removal answered after this must leave the mark on,
    // and this mark stays even if its own write is refused. A tap before React
    // draws a refused unmark's undo finds the read already told.
    const key = markKey(userId, 'read', paper.id);
    const restores = markChangeLog.takesBack(key, true);
    const moves = markChangeLog.stand(key, true, readPaperIdsRef.current.has(paper.id));
    // Built from the queued state, not the ref: an answered Reading history
    // removal may have queued its move before React drew it.
    setReadPaperIds((ids) => new Set(ids).add(paper.id));
    const readAt = new Date().toISOString();
    const storedPaper = serializeInteractionPaper(paper, getLibraryState());
    setPersonalLibrary(current => withLibraryCopy(current, paper.id, storedPaper, { readAt }, libraryPapers[paper.id]));

    // The card stays where it is: the reader marked it read, they did not ask
    // for it to vanish. `readPaperIdsRef` keeps it out of the next load.

    try {

      if (moves) {
        recordProfileEvent({
          paperId: paper.id,
          kind: 'read',
          restores,
          category: paper.primaryCategory,
          timestamp: readAt,
        });
      }
      const ref = interactionDocRef(userId, paper.id);
      await setDoc(ref, definedFields({
        read: true,
        paperTitle: paper.title, paperAuthors: paper.authors?.slice(0, 3),
        paperCategory: paper.primaryCategory,
        timestamp: readAt,
        readAt,
        paper: copyForMergeWrite(storedPaper),
        deviceType: getDeviceInfo().type,
      }), { merge: true });
    } catch (err) {
      console.error('Error saving read status:', err);
    }
  }, [getLibraryState, setPersonalLibrary, withInteractionId, libraryPapers, recordProfileEvent, user?.uid, markChangeLog]);

  const trackViewTime = useCallback(async (paper: Paper, timeInSeconds: number, surface?: string) => {
    const userId = user?.uid;
    if (timeInSeconds < 1) return;
    markPaperViewed(paper.id, userId);
    // A second on screen is the use the survey counts; a skip and a paper a
    // load passes over are not (utils/pmf-survey.ts).
    recordPmfSurveyPaper({ paperId: paper.id, viewerId: userId, signedInUid: auth.currentUser?.uid });
    
    // ─── BOREDOM RESET: user is engaging, not bored ───
    if (timeInSeconds >= 5) {
      boredomLevel.current = Math.max(0, boredomLevel.current - 3);
    }
    
    // Against the median as it stood before this view moves it.
    countEngagement(paper.id, {
      cards: 1,
      deepReads: timeInSeconds >= profileSignals.current.dwellMedianSeconds ? 1 : 0,
    });
    recordProfileEvent({
      paperId: paper.id,
      kind: 'viewTime',
      category: paper.primaryCategory,
      viewTime: timeInSeconds,
      notable: feedCardNotable(paper, surface),
    }, paper);
    // A long read moves the account's lean (interaction-profile.ts). It no
    // longer walks the citation network: that was an OpenAlex call for a
    // reader who did nothing, and in the PAP-86 audit's model of a signed-in
    // session those walks were about a tenth of its OpenAlex units (modelled,
    // not measured). A like, a save or an opened PDF still expands the graph.
    if (timeInSeconds >= 3.0) {
      // Off the snap path: the reader is settled on this card, not watching
      // the rest of the queue reorder underneath it.
      scheduleReRank(paper.id);
    }

    if (userId) {
      try {
        const ref = interactionDocRef(userId, paper.id);
        await setDoc(ref, definedFields({
          viewTime: increment(timeInSeconds),
          paperCategory: paper.primaryCategory,
          timestamp: new Date().toISOString(),
        }), { merge: true });
      } catch (err) {
        console.error('Error tracking view time:', err);
      }
    }
  }, [markPaperViewed, scheduleReRank, recordProfileEvent, countEngagement, feedCardNotable, user?.uid]);

  const trackPdfOpened = useCallback(async (paper: Paper, surface?: string) => {
    const userId = user?.uid;
    // ─── BOREDOM RESET & GRAFO EXPANSION: opening PDF = highly engaged ───
    boredomLevel.current = 0;
    void traverseAndExpandNetwork(paper);

    recordProfileEvent({
      paperId: paper.id,
      kind: 'openedPdf',
      category: paper.primaryCategory,
      notable: feedCardNotable(paper, surface),
    }, paper);
    reRankFeed(paper.id);

    if (userId) {
      try {
        const ref = interactionDocRef(userId, paper.id);
        await setDoc(ref, definedFields({
          openedPdf: true,
          paperCategory: paper.primaryCategory,
          timestamp: new Date().toISOString(),
          deviceType: getDeviceInfo().type,
          context: 'feed',
        }), { merge: true });
      } catch (err) {
        console.error('Error tracking PDF open:', err);
      }
    }
  }, [reRankFeed, recordProfileEvent, feedCardNotable, traverseAndExpandNetwork, user?.uid]);

  const trackSkips = useCallback(async (papersToSkip: Paper[], surface?: string) => {
    const userId = user?.uid;
    const skippedPapers = dedupeInteractionPapers(papersToSkip);
    if (skippedPapers.length === 0) return;

    // A fast gesture may cross several cards. Keep every recommendation signal,
    // but score and re-rank the remaining queue only once after the gesture.
    boredomLevel.current = Math.min(20, boredomLevel.current + skippedPapers.length);
    const timestamp = new Date().toISOString();
    skippedPapers.forEach((paper) => {
      markPaperViewed(paper.id, userId);
      countEngagement(paper.id, { cards: 1, skips: 1 });
      recordProfileEvent({
        paperId: paper.id,
        kind: 'skip',
        category: paper.primaryCategory,
        timestamp,
        notable: feedCardNotable(paper, surface),
      }, paper);
    });
    // Off the snap path, same as trackViewTime: a fling across several cards
    // must not pay a synchronous re-rank per card it crosses.
    scheduleReRank(skippedPapers[skippedPapers.length - 1].id);

    if (userId) {
      try {
        const batch = writeBatch(db);
        const deviceType = getDeviceInfo().type;

        skippedPapers.forEach((paper) => {
          const ref = interactionDocRef(userId, paper.id);
          batch.set(ref, definedFields({
            skip: increment(1),
            paperCategory: paper.primaryCategory,
            timestamp,
            deviceType,
            context: 'feed',
          }), { merge: true });
        });

        await batch.commit();
      } catch (err) {
        console.error('Error tracking skips:', err);
      }
    }
  }, [markPaperViewed, scheduleReRank, recordProfileEvent, countEngagement, feedCardNotable, user?.uid]);

  const trackSkip = useCallback((paper: Paper, surface?: string) => trackSkips([paper], surface), [trackSkips]);

  const trackPdfBounce = useCallback(async (paper: Paper) => {
    const userId = user?.uid;
    // The PDF was opened and closed at once.
    recordProfileEvent({
      paperId: paper.id,
      kind: 'pdfBounce',
      category: paper.primaryCategory,
    }, paper);
    reRankFeed(paper.id);

    if (userId) {
      try {
        const ref = interactionDocRef(userId, paper.id);
        await setDoc(ref, definedFields({
          pdfBounce: increment(1),
          paperCategory: paper.primaryCategory,
          timestamp: new Date().toISOString(),
          deviceType: getDeviceInfo().type,
          context: 'feed',
        }), { merge: true });
      } catch (err) {
        console.error('Error tracking PDF bounce:', err);
      }
    }
  }, [reRankFeed, recordProfileEvent, user?.uid]);

  const markSaved = useCallback(async (paperOrIdInput: Paper | string, options?: { throwOnError?: boolean; surface?: string; restores?: boolean; interactionId?: string }) => {
    const paperOrId = typeof paperOrIdInput === 'string' ? paperOrIdInput
      : options?.interactionId ? { ...paperOrIdInput, id: options.interactionId } : withInteractionId(paperOrIdInput);
    const userId = user?.uid;
    if (auth.currentUser?.uid !== userId) return;
    const paperId = typeof paperOrId === 'string' ? paperOrId : paperOrId?.id;
    if (!paperId || savedPaperIdsRef.current.has(paperId)) return;
    saveRollback.marked(paperId);

    const paper = typeof paperOrId === 'object'
      ? paperOrId
      : papers.find(p => p.id === paperId);

    // ─── BOREDOM RESET: saving = highly engaged ───
    boredomLevel.current = 0;
    // Expand network via OpenAlex
    if (paper) void traverseAndExpandNetwork(paper);

    const nextSaved = new Set(savedPaperIdsRef.current);
    nextSaved.add(paperId);
    savedPaperIdsRef.current = nextSaved;
    setSavedPaperIds(nextSaved);
    countEngagement(typeof paperOrIdInput === 'string' ? paperOrIdInput : paperOrIdInput.id, { saves: 1 });
    recordProfileEvent({
      paperId,
      kind: 'save',
      category: paper?.primaryCategory,
      notable: feedCardNotable(typeof paperOrIdInput === 'string' ? { id: paperOrIdInput } : paperOrIdInput, options?.surface),
      restores: options?.restores,
    }, paper);
    // Saving is the strongest positive signal; react immediately like the rest.
    reRankFeed(paperId);

    if (userId) {
      const storedPaper = paper && serializeInteractionPaper(paper, getLibraryState());
      const entryBeforeWrite = getLibraryState().personalLibrary[paperId];
      try {
        const ref = interactionDocRef(userId, paperId);
        const interactionData: InteractionDocumentData & { deviceType: string } = {
          saved: true,
          timestamp: new Date().toISOString(),
          deviceType: getDeviceInfo().type,
        };

        if (paper?.title) interactionData.paperTitle = paper.title;
        if (paper?.authors?.length) interactionData.paperAuthors = paper.authors.slice(0, 3);
        if (paper?.primaryCategory) interactionData.paperCategory = paper.primaryCategory;
        if (abstractExcerpt(paper)) interactionData.paperAbstract = abstractExcerpt(paper);
        // The same copy a like keeps. The library reads this record before any
        // savedPapers document, and without a copy a saved paper had no field
        // to show (PAP-60).
        await setDoc(ref, storedPaper
          ? { ...interactionData, paper: copyForMergeWrite(storedPaper) }
          : interactionData, { merge: true });
        desktopNotes?.markChanged(paperId, { saved: true });
        if (storedPaper && auth.currentUser?.uid === userId) {
          setLibraryState(current => ({
            personalLibrary: libraryAfterInteraction(current.personalLibrary, paperId, storedPaper, entryBeforeWrite),
            libraryPapers: loadedAfterInteraction(current.libraryPapers, paperId, storedPaper),
          }));
        }
      } catch (err) {
        console.error('Error saving recommendation interaction:', err);
        if (options?.throwOnError) throw err;
      }
      // PAP-60, D6. The Save button and the save sheet write the savedPapers
      // document, and the button writes Read later, before this mark. A late
      // OpenAlex answer in that time found the paper unmarked and left its
      // copies without the topic the feed's card now carries.
      const written = typeof paperOrIdInput === 'object' ? paperOrIdInput : paper;
      const shown = written && papersRef.current.find(card => card.id === written.id);
      if (written && shown) keepLateTopicsRef.current(cardsGivenTopic([written], [shown]));
    }
  }, [desktopNotes, withInteractionId, papers, reRankFeed, recordProfileEvent, countEngagement, feedCardNotable, traverseAndExpandNetwork, user?.uid, saveRollback, getLibraryState, setLibraryState]);

  /**
   * The way back from markSaved: the paper has left every list and Read later,
   * so the Save button must go dark again. The saved-paper document stays —
   * it is the metadata copy the lists hydrate from, and a later save simply
   * merges over it. The interaction keeps `saved: false` rather than losing
   * the field, the same flag a rebuild of the aggregate reads.
   */
  const unmarkSaved = useCallback(async (paperOrIdInput: Paper | string, options?: { throwOnError?: boolean; rollback?: boolean; interactionId?: string }) => {
    const paperOrId = typeof paperOrIdInput === 'string' ? paperOrIdInput
      : options?.interactionId ? { ...paperOrIdInput, id: options.interactionId } : withInteractionId(paperOrIdInput);
    const userId = user?.uid;
    if (auth.currentUser?.uid !== userId) return;
    const paperId = typeof paperOrId === 'string' ? paperOrId : paperOrId?.id;
    if (!paperId || !savedPaperIdsRef.current.has(paperId)) return;
    if (!saveRollback.comesOff(paperId, Boolean(options?.rollback))) return;

    const paper = typeof paperOrId === 'object'
      ? paperOrId
      : papers.find(p => p.id === paperId);
    const nextSaved = new Set(savedPaperIdsRef.current);
    nextSaved.delete(paperId);
    savedPaperIdsRef.current = nextSaved;
    setSavedPaperIds(nextSaved);
    // Gives back exactly what markSaved lent.
    recordProfileEvent({
      paperId,
      kind: 'unsave',
      category: paper?.primaryCategory,
    }, paper);
    reRankFeed(paperId);

    if (userId) {
      try {
        await setDoc(interactionDocRef(userId, paperId), {
          saved: false,
          timestamp: new Date().toISOString(),
        }, { merge: true });
        desktopNotes?.markChanged(paperId, { saved: false });
      } catch (err) {
        console.error('Error removing the saved mark:', err);
        if (options?.throwOnError) throw err;
      }
    }
  }, [desktopNotes, withInteractionId, papers, reRankFeed, recordProfileEvent, user?.uid, saveRollback]);

  const unmarkAsRead = useCallback(async (paperOrId: Paper | string, options?: MarkWriteOptions) => {
    const userId = user?.uid;
    if (!userId) return;
    // A card names its paper by its own id; the read mark lives under the interaction id.
    const paperId = typeof paperOrId === 'string' ? paperOrId : withInteractionId(paperOrId).id;
    await unmarkRead(paperId, {
      setReadIds: setReadPaperIds,
      setLibrary: setPersonalLibrary,
      write: () => updateDoc(interactionDocRef(userId, paperId), {
        read: deleteField(),
        readAt: deleteField(),
      }),
      onUnmarked: () => {
        recordProfileEvent({ paperId, kind: 'unread' });
        if (options?.afterWrite) options.onRemoved?.();
      },
      onRestored: () => recordProfileEvent({ paperId, kind: 'read', restores: true }),
      throwOnError: options?.throwOnError,
      afterWrite: options?.afterWrite,
      stillSignedIn: () => auth.currentUser?.uid === userId,
      changes: markChangeLog,
      markKey: markKey(userId, 'read', paperId),
      isRead: () => readPaperIdsRef.current.has(paperId),
    });
  }, [setPersonalLibrary, withInteractionId, recordProfileEvent, user?.uid, markChangeLog]);

  const toggleReadLater = useCallback(async (paperInput: Paper, value?: boolean, options?: MarkWriteOptions & { interactionId?: string }) => {
    const paper = options?.interactionId ? { ...paperInput, id: options.interactionId } : withInteractionId(paperInput);
    const userId = user?.uid;
    if (auth.currentUser?.uid !== userId) return false;
    if (!userId || !paper?.id) return false;
    const currentLibrary = getLibraryState();
    const previous = currentLibrary.personalLibrary[paper.id];
    const nextValue = value ?? !previous?.readLater;
    const updatedAt = new Date().toISOString();
    const storedPaper = serializeInteractionPaper(paper, getLibraryState());
    const change = readLaterChange(paper.id, previous, {
      copy: storedPaper, readLater: nextValue, updatedAt, late: Boolean(options?.afterWrite), loaded: currentLibrary.libraryPapers[paper.id],
    });

    await writeMark({
      show: () => {
        readLaterRequest.current?.edits?.add(paper.id);
        setPersonalLibrary(change.show);
        recordProfileEvent({
          paperId: paper.id,
          kind: 'readLater',
          value: nextValue,
          category: paper.primaryCategory,
          timestamp: updatedAt,
        });
      },
      undo: options?.throwOnError ? () => {
        if (!setPersonalLibrary(change.undo)) return false;
        recordProfileEvent({ paperId: paper.id, kind: 'readLater', value: Boolean(previous?.readLater) });
      } : undefined,
      write: async () => {
        await setDoc(interactionDocRef(userId, paper.id), definedFields({
          readLater: nextValue,
          paper: copyForMergeWrite(storedPaper),
          paperTitle: paper.title,
          paperAuthors: paper.authors?.slice(0, 3) || [],
          paperCategory: paper.primaryCategory || '',
          libraryUpdatedAt: updatedAt,
        }), { merge: true });
        desktopNotes?.markChanged(paper.id, { readLater: nextValue });
      },
      failure: 'Error updating read later:',
      afterWrite: options?.afterWrite,
      throwOnError: options?.throwOnError,
      onRemoved: options?.onRemoved,
      stillSignedIn: () => auth.currentUser?.uid === userId,
      changes: markChangeLog,
      markKey: markKey(userId, 'readLater', paper.id),
      // A removal from Read later (`afterWrite`) starts from a saved paper,
      // not from whatever the screen showed when it was asked for.
      from: markStartsOn(options, Boolean(previous?.readLater)),
      to: nextValue,
      isOn: () => Boolean(libraryStateRef.current.personalLibrary[paper.id]?.readLater),
    });
    return nextValue;
  }, [desktopNotes, getLibraryState, setPersonalLibrary, withInteractionId, recordProfileEvent, user?.uid, markChangeLog]);

  const saveReadingMetadata = useCallback(async (paperInput: Paper, { note = '', tags = [] }: { note?: string; tags?: string[] }, edit?: PaperNoteEdit) => {
    const paper = edit && desktopNotes ? { ...paperInput, id: edit.id } : withInteractionId(paperInput);
    const userId = user?.uid;
    if (!userId || !paper?.id) return;
    const normalizedTags = [...new Set(tags.map(tag => tag.trim()).filter(Boolean))].slice(0, 12);
    const updatedAt = new Date().toISOString();
    const storedPaper = serializeInteractionPaper(paper, getLibraryState());

    const metadata = { note: note.trim(), tags: normalizedTags };
    const apply = (value: typeof metadata) => setPersonalLibrary(current => withLibraryCopy(current, paper.id, storedPaper, {
      note: value.note, tags: value.tags, updatedAt,
    }, libraryPapers[paper.id]));
    if (!desktopNotes) apply(metadata);

    try {
      const copy = definedFields({
        paper: copyForMergeWrite(storedPaper),
        paperTitle: paper.title,
        paperAuthors: paper.authors?.slice(0, 3) || [],
        paperCategory: paper.primaryCategory || '',
        libraryUpdatedAt: updatedAt,
      });
      if (desktopNotes) {
        if (!edit) throw new Error('A paper edit needs its original fields');
        apply(await desktopNotes.write(edit, metadata, copy));
      }
      recordProfileEvent({
        paperId: paper.id,
        kind: 'metadata',
        category: paper.primaryCategory,
        timestamp: updatedAt,
      });
      if (!desktopNotes) await setDoc(interactionDocRef(userId, paper.id), { ...copy, ...metadata }, { merge: true });
    } catch (err) {
      console.error('Error saving reading metadata:', err);
      if (desktopNotes) throw err;
    }
  }, [desktopNotes, getLibraryState, setPersonalLibrary, withInteractionId, libraryPapers, recordProfileEvent, user?.uid]);

  const getRecommendationProfileSnapshot = useCallback(() => ({
    userId: user?.uid || null,
    ready: recommendationProfileReady,
    userPreferences: [...(userPreferences || [])],
    followedAuthors: [...(followedAuthors || [])],
    followedEntities: followedEntities.map(entity => ({ ...entity })),
    categoryAffinities: { ...profileSignals.current.categoryAffinities },
    conceptAffinities: { ...profileSignals.current.conceptAffinities },
    authorAffinities: { ...profileSignals.current.authorAffinities },
    sessionAffinities: { ...profileSignals.current.sessionAffinities },
    interactionCount: profileSignals.current.interactionCount,
    temporalPreference: readerLean(),
    weights: { ...recommendationWeights.current },
    notInterestedIds: Array.from(notInterestedIdsRef.current),
    readPaperIds: Array.from(readPaperIdsRef.current),
  }), [followedAuthors, followedEntities, recommendationProfileReady, user?.uid, userPreferences, readerLean]);

  // Read-only and stable: a reader of the examples never re-renders this context's consumers.
  const getPositiveExampleIds = useCallback(() => profileSignals.current.positiveExamples.map(example => example.id), []);

  // Read-only: loadPapers' plan inputs, rejections and exclusions, with what
  // the reader viewed on a card in place of the session's seen set, which
  // also holds what For you only loaded. A new identity only when the
  // reader's topics change, the one input this context does not keep in a ref.
  const getInterestRunSignals = useCallback((): InterestRunSignals => {
    const profile = interactionProfile.current;
    const viewed = viewedPaperIds(activeUserId.current, profile);
    return {
      plan: feedPlanFor(null, 0, {
        // No topics plan no groups, so a new list asks for nothing, as For you loads nothing.
        selected: userPreferences ?? [],
        deselected: deselectedPreferences,
        added: addedPreferences,
        examples: profileSignals.current.positiveExamples,
        exposure: profileSignals.current.categoryExposure,
        affinities: profileSignals.current.categoryAffinities,
      }),
      negativeIds: curatedIds(profile, 'notInterested').slice(0, 24),
      excludedIds: [...new Set([
        ...[...viewed].reverse(),
        ...curatedIds(profile, 'read'),
        ...curatedIds(profile, 'liked'),
        ...curatedIds(profile, 'saved'),
      ])].slice(0, 200),
      viewedIds: viewed,
    };
  }, [userPreferences, deselectedPreferences, addedPreferences]);

  // Every function key below is already `useCallback`-wrapped (or, for
  // `setFeedMode`/`loadPapers`, deliberately re-created when the state its own
  // logic needs — papers/page/feedMode/hasMore — actually changes; see the
  // per-key audit in the Task 11 report). Wrapping only this object and not
  // those would be a `useMemo` that never hits: it recomputes whenever any
  // dependency below gets a new identity, and an unwrapped function has a new
  // identity on every render regardless of what it reads.
  //
  // Every one of those functions that touches the signed-in user depends on
  // `user?.uid`, never on bare `user` — deliberately, and it matters for all
  // twelve of them at once, not just individually. Firebase re-emits
  // `currentUser` with the same uid but a new object identity on every token
  // refresh; `user` itself is therefore not stable across that refresh, only
  // `user.uid` is. Because this whole object is a single `useMemo`, a single
  // function anywhere in this dependency list still keying off bare `user`
  // would invalidate the entire memo — and therefore re-render every
  // consumer of this context — on every token refresh, even though every
  // other function narrowed for nothing. Narrowing eleven of twelve buys
  // nothing; it has to be all of them or none. If a new action is added here
  // and it touches the signed-in user, read `user?.uid` into a local
  // `userId` as its first statement (see `toggleLike` for the pattern) and
  // depend on `user?.uid`, not `user` — unless it genuinely needs a field of
  // `user` beyond the id, which none of the current ones do.
  // Generation 0 is before the profile arrived, when the library has no ids to ask for.
  const interactionProfileLoaded = recommendationProfileReady && interactionProfileGeneration > 0;
  const personalLibraryReady = interactionProfileGeneration > 0
    && personalLibraryReadyFor === `${user?.uid}:${interactionProfileGeneration}`;

  const value = useMemo(() => ({
    papers, loading, error, autoRetryPending, resetFailed, lastVisit: lastVisit.status, hasMore, isRefreshing, loadingAbstractIds,
    likedPaperIds, notInterestedIds, savedPaperIds, readPaperIds, personalLibrary,
    // Only a signed-in reader has marks to wait for.
    libraryPapers, personalLibraryReady, interactionProfileLoaded, desktopNotes, savedMarksPending: Boolean(user?.uid) && !recommendationProfileReady,
    ensurePersonalLibrary, lastLibraryBatch, ensureReadLater, readLaterStatus,
    interactionIdFor, libraryCopyFor, saveStateFor,
    feedMode, setFeedMode: handleSetFeedMode,
    loadPapers, loadMore, refreshFeed,
    getRecommendationProfileSnapshot, getPositiveExampleIds, getInterestRunSignals,
    reportVisiblePaper, markPaperViewed,
    toggleLike, markNotInterested, undoNotInterested, markSaved, unmarkSaved, markAsRead, unmarkAsRead,
    toggleReadLater, saveReadingMetadata,
    trackViewTime, trackPdfOpened, trackSkip, trackSkips, trackPdfBounce
  }), [
    papers, loading, error, autoRetryPending, resetFailed, lastVisit, hasMore, isRefreshing, loadingAbstractIds,
    likedPaperIds, notInterestedIds, savedPaperIds, readPaperIds, personalLibrary,
    libraryPapers, personalLibraryReady, interactionProfileLoaded, desktopNotes, recommendationProfileReady, user?.uid,
    ensurePersonalLibrary, lastLibraryBatch, ensureReadLater, readLaterStatus,
    interactionIdFor, libraryCopyFor, saveStateFor,
    feedMode, handleSetFeedMode,
    loadPapers, loadMore, refreshFeed,
    getRecommendationProfileSnapshot, getPositiveExampleIds, getInterestRunSignals,
    reportVisiblePaper, markPaperViewed,
    toggleLike, markNotInterested, undoNotInterested, markSaved, unmarkSaved, markAsRead, unmarkAsRead,
    toggleReadLater, saveReadingMetadata,
    trackViewTime, trackPdfOpened, trackSkip, trackSkips, trackPdfBounce,
  ]);

  return <FeedContext.Provider value={value}>{children}</FeedContext.Provider>;
}

export function useFeed() {
  const context = useContext(FeedContext);
  if (!context) throw new Error('useFeed must be used within a FeedProvider');
  return context;
}
