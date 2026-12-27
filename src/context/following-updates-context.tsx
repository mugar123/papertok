import { sourceFeedFailure } from './source-feed-failure.ts';
import type { PropsWithChildren } from 'react';
import type { Paper } from '../models/paper.ts';
type FollowingResult = Awaited<ReturnType<typeof fetchFollowingUpdates>>;
interface StoredUpdates {
  items?: Paper[]; seenIds?: string[]; signature?: string;
  // The last N marks still need to reach the account after a failed read or write.
  pendingSeenCount?: number;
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
import { auth, db } from '../services/firebase.ts';
import { patientRead } from '../utils/bounded-read.ts';
import { documentIsFromServer } from '../utils/cache-authority.ts';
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
    const saved: StoredUpdates | null = JSON.parse(localStorage.getItem(getFollowingUpdatesStorageKey(userId)) || '{}');
    if (!saved || typeof saved !== 'object') return {};
    if (!Array.isArray(saved.seenIds)) delete saved.seenIds;
    return saved;
  } catch {
    return {};
  }
}

function writeLocalState(userId: string, value: StoredUpdates) {
  // Sign-out can clear this cache before React runs the provider's cleanup.
  if (auth.currentUser?.uid !== userId) return;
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
  const seenIdsRef = useRef(seenIds);
  const showSeenIds = useCallback((next: Set<string>) => {
    seenIdsRef.current = next;
    setSeenIds(next);
  }, []);
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [failure, setFailure] = useState<ReturnType<typeof sourceFeedFailure> | null>(null);
  const error = failure?.error ?? null;
  const [meta, setMeta] = useState({ checkedEntities: 0, totalEntities: 0, failedEntities: 0 });
  const [lastUpdatedAt, setLastUpdatedAt] = useState<string | null>(null);
  const signature = useMemo(() => getFollowingSignature(followedEntities), [followedEntities]);
  // The account and follows a response must still belong to when it lands.
  const activeRequestRef = useRef({ userId, signature });

  useLayoutEffect(() => {
    activeRequestRef.current = { userId, signature };
    return () => {
      if (activeRequestRef.current.userId === userId) activeRequestRef.current = { userId: null, signature: '' };
    };
  }, [signature, userId]);

  // The account owns seen marks. A change of follows only invalidates the papers.
  const pendingSeenRef = useRef<Set<string> | null>(null);
  const scheduleSeenPersist = useRef<(() => void) | null>(null);
  useEffect(() => {
    pendingSeenRef.current = null;
    const { seenIds: cached, pendingSeenCount = 0 } = userId ? readLocalState(userId) : {};
    const local = compactSeenIds(cached);
    const synced = Number.isSafeInteger(pendingSeenCount) && pendingSeenCount > 0
      ? local.slice(0, -pendingSeenCount) : local;
    seenIdsRef.current = new Set(local);
    let state: 'idle' | 'reading' | 'ready' = 'idle';
    const restore = setTimeout(() => {
      setSeenIds(seenIdsRef.current);
      if (userId && state === 'idle') sync();
    }, 0);
    if (!userId) return () => clearTimeout(restore);

    const account = doc(db, 'users', userId, 'settings', 'followingUpdates');
    const controller = new AbortController();
    let savedThrough = synced.length;
    let pending = synced.length < local.length;
    let recovering = pending;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const acknowledge = (saved: Iterable<string>) => {
      if (!recovering || controller.signal.aborted) return;
      // Another tab can have queued more papers or signed out during the write.
      const current = readLocalState(userId);
      const confirmed = new Set(saved);
      if (!current.pendingSeenCount || !current.seenIds?.slice(-current.pendingSeenCount).every(id => confirmed.has(id))) return;
      recovering = false;
      delete current.pendingSeenCount;
      writeLocalState(userId, current);
    };

    function sync() {
      if (state === 'reading' || auth.currentUser?.uid !== userId) return;
      if (state === 'ready') {
        if (!pending) return;
        pending = false;
        const through = seenIdsRef.current.size;
        const seenIds = compactSeenIds([...seenIdsRef.current]);
        void setDoc(account, { seenIds, updatedAt: serverTimestamp() }, { merge: true }).then(() => {
          savedThrough = Math.max(savedThrough, through);
          acknowledge(seenIds);
        }).catch(error => {
          if (controller.signal.aborted || through <= savedThrough) return;
          pending = true;
          // Avoid serializing the inbox a second time on successful writes.
          if (!recovering) {
            const current = readLocalState(userId);
            if (current.seenIds?.at(-1) === seenIds.at(-1)) {
              recovering = true;
              writeLocalState(userId, { ...current, pendingSeenCount: Math.min(seenIds.length, through - savedThrough) });
            }
          }
          console.warn('Could not save the updates state', error);
        });
        return;
      }

      // Even with merge enabled Firestore replaces the whole array. Only a
      // server answer can tell us which other devices' marks to keep.
      state = 'reading';
      void patientRead(() => getDoc(account), {
        signal: controller.signal,
        label: 'following updates',
        isAnswer: documentIsFromServer,
      }).then(snapshot => {
        if (controller.signal.aborted) return;
        const remote = new Set(snapshot.exists() ? compactSeenIds(snapshot.data().seenIds) : []);
        // Keep the server's order for shared IDs. A full local cache may
        // already have dropped the oldest one to make room for a new mark.
        const unsent = [...seenIdsRef.current].slice(synced.length);
        if (remote.size) {
          const localOnly = synced.filter(id => !remote.has(id));
          savedThrough = localOnly.length + remote.size;
          showSeenIds(new Set([...localOnly, ...remote, ...unsent]));
        }
        if (pending) {
          pending = unsent.some(id => !remote.has(id));
          if (!pending) acknowledge(remote);
        }
        state = 'ready';
        sync();
      }).catch(error => {
        if (controller.signal.aborted) return;
        state = 'idle';
        console.warn('Could not sync the updates state', error);
      });
    }

    const flush = () => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      const seenIds = compactSeenIds([...seenIdsRef.current]);
      recovering ||= state !== 'ready';
      writeLocalState(userId, {
        ...readLocalState(userId), seenIds,
        pendingSeenCount: recovering ? Math.min(seenIds.length, seenIdsRef.current.size - savedThrough) : undefined,
      });
      pending = true;
      sync();
    };
    // Serializing the cached papers during a swipe interrupts the snap.
    scheduleSeenPersist.current = () => { timer ??= setTimeout(flush, SEEN_PERSIST_DELAY_MS); };
    const reconnect = () => { if (pending) sync(); };
    const hide = () => { if (document.visibilityState === 'hidden') flush(); };
    window.addEventListener('online', reconnect);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('online', reconnect);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', hide);
      clearTimeout(restore);
      pendingSeenRef.current = null;
      scheduleSeenPersist.current = null;
      controller.abort();
      flush();
    };
  }, [showSeenIds, userId]);

  useEffect(() => {
    const restore = setTimeout(() => {
      if (!userId) {
        showItems([]);
        return;
      }
      const local = readLocalState(userId);
      if (local.signature === signature && Array.isArray(local.items)) {
        showItems(local.items);
        setMeta(local.meta || { checkedEntities: 0, totalEntities: followedEntities.length, failedEntities: 0 });
        setLastUpdatedAt(local.savedAt || null);
      }
    }, 0);
    return () => clearTimeout(restore);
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

  // Cards from one swipe share a batch. A late observer from a previous
  // account must never add a paper to the new account's batch.
  // Reading the set through a ref keeps this callback stable across swipes.
  const markSeen = useCallback((paper: string | Partial<Paper>) => {
    if (activeRequestRef.current.userId !== userId) return;
    const key = typeof paper === 'string' ? paper : getFollowingUpdatePaperKey(paper);
    if (!key || seenIdsRef.current.has(key)) return;
    if (pendingSeenRef.current) {
      pendingSeenRef.current.add(key);
      return;
    }
    const pending = new Set([key]);
    pendingSeenRef.current = pending;
    queueMicrotask(() => {
      if (pendingSeenRef.current !== pending) return;
      pendingSeenRef.current = null;
      const next = new Set([...seenIdsRef.current, ...pending]);
      if (next.size === seenIdsRef.current.size) return;
      showSeenIds(next);
      scheduleSeenPersist.current?.();
    });
  }, [showSeenIds, userId]);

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
