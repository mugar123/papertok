import { sourceFeedFailure } from './source-feed-failure.ts';
import type { PropsWithChildren } from 'react';
import type { Paper } from '../models/paper.ts';
type FollowingResult = Awaited<ReturnType<typeof fetchFollowingUpdates>>;
interface StoredUpdates {
  items?: Paper[]; seenIds?: string[]; signature?: string;
  nextOrder?: string[];
  meta?: Omit<FollowingResult, 'papers'>; savedAt?: string;
}
export interface FollowingUpdatesContextValue {
  items: Paper[]; seenIds: Set<string>; loading: boolean; refreshing: boolean;
  takeFailureReport: (() => boolean) | undefined;
  error: unknown; meta: Omit<FollowingResult, 'papers'>; lastUpdatedAt: string | null;
  refresh: (options?: { silent?: boolean }) => Promise<void>;
  markSeen: (paper: string | Partial<Paper>) => void;
}

/* eslint-disable react-refresh/only-export-components -- the context module exports its provider together with its hook */
import { useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FollowingUpdatesContext } from './contexts.ts';
import { doc, getDoc, serverTimestamp, setDoc } from 'firebase/firestore';
import { db } from '../services/firebase.ts';
import { fetchFollowingUpdates } from '../services/following-updates-service.ts';
import { followingRefreshTurns, settleFollowingRefresh } from './following-refresh.ts';
import { useAuth } from './auth-context.tsx';
import { useFollowing } from './following-context.tsx';
import {
  compactSeenIds,
  followingRefreshPlan,
  getFollowingSignature,
  getFollowingUpdatePaperKey,
  getFollowingUpdatesStorageKey,
  isCurrentFollowingRequest,
  isFollowingCacheFresh,
  keepPapersOfFollows,
} from '../utils/following-updates.ts';

const CACHE_TTL_MS = 15 * 60 * 1000;
// How long a seen mark waits before it is written to storage and Firestore.
// Longer than any snap plus the settle the card takes after it, so the write
// lands on a still feed; short enough that a reader leaving the page a
// moment later still finds the write done (and pagehide flushes anyway).
const SEEN_PERSIST_DELAY_MS = 1500;
const requestsInFlight = new Map<string, ReturnType<typeof fetchFollowingUpdates>>();

function readLocalState(userId: string | null): StoredUpdates {
  try {
    return JSON.parse(localStorage.getItem(getFollowingUpdatesStorageKey(userId)) || '{}');
  } catch {
    return {};
  }
}

function writeLocalState(userId: string, value: StoredUpdates) {
  try {
    localStorage.setItem(getFollowingUpdatesStorageKey(userId), JSON.stringify(value));
  } catch {
    // A full or unavailable localStorage should not block the inbox.
  }
}

export function FollowingUpdatesProvider({ children }: PropsWithChildren) {
  const { user } = useAuth();
  const userId = user?.uid || null;
  const { followedEntities, loading: followsLoading } = useFollowing();
  const [items, setItems] = useState<Paper[]>([]);
  // Mirrors `items` synchronously, as `seenIdsRef` below mirrors `seenIds`:
  // a refresh hands the papers on screen to the service, which keeps them for
  // the follows that have not answered it, and a refresh that starts in the
  // same tick as the restore below must already see what it restored.
  const itemsRef = useRef(items);
  const showItems = useCallback((next: Paper[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);
  const refreshTurns = useRef(followingRefreshTurns());
  const [seenIds, setSeenIds] = useState(new Set<string>());
  // Mirrors `seenIds` synchronously — assigned at every `setSeenIds` call
  // site in this file, in the same statement/microtask that produces the
  // next value, never via an effect. That's what makes it safe to read as
  // "the current set" from async callbacks (a `.then()`, a queued
  // microtask): a ref written on an effect lag would still be stale at
  // those points, but one written synchronously alongside every state
  // update never is, since JS callbacks never interleave with each other.
  const seenIdsRef = useRef(seenIds);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<ReturnType<typeof sourceFeedFailure> | null>(null);
  const error = failure?.error ?? null;
  const [meta, setMeta] = useState({ checkedEntities: 0, totalEntities: 0, failedEntities: 0 });
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const initializedForUser = useRef<string | null>(null);
  const signature = useMemo(() => getFollowingSignature(followedEntities), [followedEntities]);
  // The account and follows a response must still belong to when it lands.
  const activeRequestRef = useRef({ userId, signature });

  useLayoutEffect(() => {
    activeRequestRef.current = { userId, signature };
    return () => {
      if (activeRequestRef.current.userId === userId) activeRequestRef.current = { userId: null, signature: '' };
    };
  }, [signature, userId]);

  useEffect(() => {
    let cancelled = false;
    const restoreTimeout = setTimeout(() => {
      if (cancelled) return;
      if (!userId) {
        showItems([]);
        const emptySeen = new Set<string>();
        seenIdsRef.current = emptySeen;
        setSeenIds(emptySeen);
        initializedForUser.current = null;
        return;
      }

      const local = readLocalState(userId);
      const restoredSeen = new Set(compactSeenIds(local.seenIds || []));
      seenIdsRef.current = restoredSeen;
      setSeenIds(restoredSeen);
      if (local.signature === signature && Array.isArray(local.items)) {
        showItems(local.items);
        setMeta(local.meta || { checkedEntities: 0, totalEntities: followedEntities.length, failedEntities: 0 });
        setLastUpdatedAt(local.savedAt || null);
      }
    }, 0);

    if (!userId || initializedForUser.current === userId) {
      return () => {
        cancelled = true;
        clearTimeout(restoreTimeout);
      };
    }
    initializedForUser.current = userId;
    getDoc(doc(db, 'users', userId, 'settings', 'followingUpdates'))
      .then((snapshot) => {
        if (cancelled || !snapshot.exists()) return;
        const remoteSeen = compactSeenIds(snapshot.data().seenIds || []);
        const merged = new Set([...seenIdsRef.current, ...remoteSeen]);
        seenIdsRef.current = merged;
        setSeenIds(merged);
      })
      .catch(loadError => console.warn('Could not sync the updates state', loadError));
    return () => {
      cancelled = true;
      clearTimeout(restoreTimeout);
    };
  }, [followedEntities.length, showItems, signature, userId]);

  // A delivery from the service, as each follow answers (see
  // fetchFollowingUpdates): the items the page ranks are replaced by the
  // papers merged so far, and the page keeps the cards already on screen in
  // place (`mergeOrderedPapers`) and appends what is new. Measured with
  // fourteen follows on a cold cache, the feed used to show its discovery
  // screen for 6.5 s and then every card at once; the first follow answers
  // in ~300 ms. `loading` stays up until the last delivery, which is also the
  // one that writes the cache and sets `lastUpdatedAt`.
  const applyProgress = useCallback((partial: FollowingResult) => {
    if (!isCurrentFollowingRequest(activeRequestRef.current, { userId, signature })) return;
    if (!partial?.papers?.length) return;
    showItems(partial.papers);
    setMeta({
      checkedEntities: partial.checkedEntities,
      totalEntities: partial.totalEntities,
      failedEntities: partial.failedEntities,
    });
  }, [showItems, signature, userId]);

  const refresh = useCallback(async ({ silent = false } = {}) => {
    if (!userId || followsLoading) return;
    if (!followedEntities.length) {
      // No follow is left to fail: an earlier refresh's error goes with them,
      // so the empty state shows instead of an error Try again cannot clear.
      setFailure(null);
      showItems([]);
      setMeta({ checkedEntities: 0, totalEntities: 0, failedEntities: 0 });
      setLastUpdatedAt(new Date().toISOString());
      return;
    }

    const requestKey = `${userId}:${signature}`;
    const plan = followingRefreshPlan(followedEntities, () => readLocalState(userId).nextOrder);
    let request = requestsInFlight.get(requestKey);
    if (!request) {
      request = fetchFollowingUpdates(plan.ordered, {
        onProgress: partial => {
          // Until one source answers, a rotating batch only carries copies
          // of the previous cards. Keep the originals and their metadata.
          if (!plan.nextOrder || partial.checkedEntities > partial.failedEntities) applyProgress(partial);
        },
        previous: itemsRef.current,
      }).finally(() => requestsInFlight.delete(requestKey));
      requestsInFlight.set(requestKey, request);
    }

    if (silent) setLoading(true);
    else setRefreshing(true);
    setFailure(null);

    const isCurrent = () => isCurrentFollowingRequest(activeRequestRef.current, { userId, signature });
    await settleFollowingRefresh(request, {
      isCurrent,
      ownsTurn: refreshTurns.current.take(),
      apply: (result) => {
        const savedAt = new Date().toISOString();
        showItems(result.papers);
        setMeta({
          checkedEntities: result.checkedEntities,
          totalEntities: result.totalEntities,
          failedEntities: result.failedEntities,
        });
        setLastUpdatedAt(savedAt);
        const local = readLocalState(userId);
        writeLocalState(userId, {
          ...local,
          items: result.papers,
          nextOrder: plan.nextOrder,
          meta: {
            checkedEntities: result.checkedEntities,
            totalEntities: result.totalEntities,
            failedEntities: result.failedEntities,
          },
          signature,
          savedAt,
        });
      },
      fail: (refreshError) => {
        // A whole batch can depend on one unavailable provider. Give the
        // remaining follows their turn without redating the last answer.
        if (plan.nextOrder) writeLocalState(userId, { ...readLocalState(userId), nextOrder: plan.nextOrder });
        console.error('Error loading followed updates', refreshError);
        setFailure(sourceFeedFailure(refreshError));
      },
      // Only the latest refresh started ends the spinner; when the follows
      // that replaced these start none (a fresh cache, or no follow left),
      // this one is still the latest (context/following-refresh.ts).
      endLoading: () => {
        setLoading(false);
        setRefreshing(false);
      },
    });
  }, [applyProgress, followedEntities, followsLoading, showItems, signature, userId]);

  // The signature, not the follow array's identity, says what to fetch.
  const refreshSilently = useEffectEvent(() => refresh({ silent: true }));
  useEffect(() => {
    if (!userId || followsLoading) return undefined;
    if (isFollowingCacheFresh(readLocalState(userId), signature, CACHE_TTL_MS)) return undefined;
    const refreshTimeout = setTimeout(refreshSilently, 0);
    return () => clearTimeout(refreshTimeout);
  }, [followsLoading, signature, userId]);

  const persistSeenIds = useCallback(async (nextSeenIds: string[]) => {
    if (!userId) return;
    const compact = compactSeenIds(nextSeenIds);
    const local = readLocalState(userId);
    writeLocalState(userId, { ...local, seenIds: compact });
    try {
      await setDoc(doc(db, 'users', userId, 'settings', 'followingUpdates'), {
        seenIds: compact,
        updatedAt: serverTimestamp(),
      }, { merge: true });
    } catch (persistError) {
      console.warn('Could not save the updates state', persistError);
    }
  }, [userId]);

  // The persisted write, off the scroll path. `persistSeenIds` re-reads and
  // re-serialises the whole local state — the items with their abstracts
  // included — and it used to run in the same task as the card leaving the
  // screen, which is the middle of the snap to the next one. It now waits
  // for the reader to be still (SEEN_PERSIST_DELAY_MS) and always writes the
  // freshest set, so a fling across several cards is one write, taken after
  // the feed has come to rest. A tab hidden or closed inside that window
  // flushes first, the way FeedContext flushes its own debounced writes.
  const pendingSeenPersistRef = useRef<{ timer: ReturnType<typeof setTimeout> } | null>(null);
  const flushSeenPersist = useCallback(() => {
    const pending = pendingSeenPersistRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingSeenPersistRef.current = null;
    void persistSeenIds([...seenIdsRef.current]);
  }, [persistSeenIds]);
  const scheduleSeenPersist = useCallback(() => {
    if (pendingSeenPersistRef.current) return;
    pendingSeenPersistRef.current = { timer: setTimeout(flushSeenPersist, SEEN_PERSIST_DELAY_MS) };
  }, [flushSeenPersist]);
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushSeenPersist();
    };
    window.addEventListener('pagehide', flushSeenPersist);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushSeenPersist);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushSeenPersist();
    };
  }, [flushSeenPersist]);

  // A fast scroll or a fling across several cards calls this once per card,
  // and each call used to run its own JSON parse-plus-stringify of the whole
  // seen list through `persistSeenIds`. Accumulating in this ref and flushing
  // once per microtask coalesces however many cards were marked in the same
  // tick into a single state update; the persisted write is scheduled from
  // here and taken later, once the feed is still (`scheduleSeenPersist`).
  // Nothing reads `seenIds` synchronously right after calling this: the
  // one place that keys off it (the ranking effect in FollowingFeedPage) only
  // recomputes when `items` itself changes, by design, so the microtask delay
  // is invisible to it.
  //
  // The merge reads `seenIdsRef.current` rather than going through
  // `setSeenIds`'s functional-updater form, and the persist is scheduled
  // here, outside any updater. A functional updater is not a safe place for
  // this: React Router v7 navigations run inside `startTransition`
  // (app.tsx) under a `<Suspense>` boundary, so a transition render that
  // suspends on a lazy chunk gets discarded and re-rendered — but the
  // updater would already have run and already have fired the localStorage
  // write and the unawaited Firestore `setDoc` for state that never
  // committed. Worse, on a lane rebase the updater re-runs against an older
  // `current` and can persist a *smaller* set; since `persistSeenIds` is
  // async and `setDoc` is last-write-wins, that stale, shorter write can
  // land after a fuller one and resurface already-seen cards. `seenIdsRef`
  // avoids both failure modes because it is written synchronously, in the
  // same statement that computes each next value, at every `setSeenIds`
  // call site in this file (see its declaration above) — never mirrored via
  // an effect, so it is never stale when this microtask reads it, and
  // reading it here doesn't re-run on a discarded/rebased render the way an
  // updater body would.
  //
  // The early return reads the ref too, not `seenIds` state, and that is
  // what keeps this callback's identity stable across a session. With
  // `seenIds` in the dependency list, every card marked seen minted a new
  // `markSeen`; FollowingFeedPage folds it into the `source` it hands
  // FeedContainer, whose per-card callbacks derive from `source`, so every
  // mounted PaperCard lost its memo and re-rendered — and re-subscribed its
  // IntersectionObserver — on the very frame the outgoing card crossed the
  // half-way mark. Measured 2026-09-22 (production bundle, 23 cards, 4x CPU
  // throttle): two full-feed renders per swipe, 100-135 ms each, inside the
  // snap animation. The state update below still happens, once per batch;
  // what no longer happens is the function changing under its consumers.
  const pendingSeenRef = useRef<Set<string> | null>(null);
  const markSeen = useCallback((paper: string | Partial<Paper>) => {
    const key = typeof paper === 'string' ? paper : getFollowingUpdatePaperKey(paper);
    if (!key || seenIdsRef.current.has(key)) return;
    if (!pendingSeenRef.current) {
      pendingSeenRef.current = new Set<string>();
      queueMicrotask(() => {
        const pending = pendingSeenRef.current!;
        pendingSeenRef.current = null;
        const next = new Set(seenIdsRef.current);
        let changed = false;
        pending.forEach((pendingKey) => {
          if (!next.has(pendingKey)) {
            next.add(pendingKey);
            changed = true;
          }
        });
        if (!changed) return;
        seenIdsRef.current = next;
        setSeenIds(next);
        scheduleSeenPersist();
      });
    }
    pendingSeenRef.current.add(key);
  }, [scheduleSeenPersist]);

  // The cards of a follow just removed leave with it, before any refresh.
  const shownItems = useMemo(() => keepPapersOfFollows(items, followedEntities), [followedEntities, items]);
  const value = useMemo(() => ({
    items: shownItems,
    seenIds,
    loading,
    refreshing,
    error,
    takeFailureReport: failure?.takeReport,
    meta,
    lastUpdatedAt,
    refresh,
    markSeen,
  }), [error, failure, shownItems, lastUpdatedAt, loading, markSeen, meta, refreshing, refresh, seenIds]);

  return <FollowingUpdatesContext.Provider value={value}>{children}</FollowingUpdatesContext.Provider>;
}

export function useFollowingUpdates() {
  const context = useContext(FollowingUpdatesContext);
  if (!context) throw new Error('useFollowingUpdates must be used within a FollowingUpdatesProvider');
  return context;
}
