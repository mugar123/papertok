import { sourceFeedFailure } from './source-feed-failure.ts';
import type { PropsWithChildren } from 'react';
import type { CollectionReference } from 'firebase/firestore';
import type { FollowEntity, FollowInput } from '../utils/following.ts';
export interface FollowingContextValue {
  followedEntities: FollowEntity[];
  /** Only account follows, stable when the reader changes journals on this Mac. */
  accountFollows: FollowEntity[];
  followedByType: Record<string, FollowEntity[]>;
  loading: boolean;
  /** Why the follow list could not be read; a refused follow or unfollow is thrown by `toggleFollow` instead. */
  error: unknown;
  takeFailureReport: (() => boolean) | undefined;
  /** The account follows are the server's own answer, with no pending writes. */
  confirmed: boolean;
  /** Starts reading the follow list again when it failed or has not arrived. */
  retry: () => void;
  isFollowing: (entity: FollowInput) => boolean;
  isFollowPending: (entity: FollowInput) => boolean;
  toggleFollow: (entity: FollowInput) => Promise<boolean>;
}

/* eslint-disable react-refresh/only-export-components -- the context module exports its provider together with its hook */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { FollowingContext } from './contexts.ts';
import { useDesktopJournalFollows } from './desktop-journal-follows.ts';
import { collection, deleteDoc, doc, onSnapshot, serverTimestamp, setDoc } from 'firebase/firestore';
import { isDesktop } from '../services/desktop.ts';
import { db } from '../services/firebase.ts';
import { getRorInstitution, normalizeRorId } from '../services/ror-service.ts';
import { useAuth } from './auth-context.tsx';
import { useAnalyticsConsent } from './privacy-context.tsx';
import {
  FollowsUnavailableError,
  type FollowListState,
  createFollowEntity,
  createFollowKey,
  followActionKeys,
  followChangeEvent,
  followSnapshotAction,
  followsEntity,
  migrateLegacyAuthors,
  planFollowToggle,
  splitRetiredFollows,
} from '../utils/following.ts';
import { finishLegacyAuthorsMigration } from '../utils/following-migration.ts';
import { forgetFollowAttempts } from '../components/following/follow-refused-toast.ts';

const EMPTY_LOCALIZED_INSTITUTION_NAMES = Object.freeze<Record<string, Record<string, string>>>({});

/**
 * How long the app waits for the first snapshot of `following` before it stops
 * blocking on it. Long enough that a healthy connection never sees it. The
 * custom feeds wait as long for theirs.
 */
export const FIRST_SNAPSHOT_GRACE_MS = 6500;

export function FollowingProvider({ children }: PropsWithChildren) {
  const { user, followedAuthors } = useAuth();
  useEffect(() => forgetFollowAttempts, [user?.uid]);
  const { trackEvent, markActivation } = useAnalyticsConsent();
  const [followedEntities, setFollowedEntities] = useState<FollowEntity[]>([]);
  const [loading, setLoading] = useState(Boolean(user));
  const [failure, setFailure] = useState<ReturnType<typeof sourceFeedFailure> | null>(null);
  const error = failure?.error ?? null;
  const [snapshotFromServer, setSnapshotFromServer] = useState(false);
  const [pendingFollowKeys, setPendingFollowKeys] = useState(new Set<string>());
  const [institutionLocalizationState, setInstitutionLocalizationState] = useState({
    userId: '',
    names: EMPTY_LOCALIZED_INSTITUTION_NAMES,
  });
  const legacyMigrationAttempted = useRef(false);
  const institutionLocalizationPending = useRef(new Set<string>());
  // The legacy authors, reachable from inside the subscription without being a
  // dependency of it. See the two effects below.
  const followedAuthorsRef = useRef(followedAuthors);
  // Mirrored in an effect, like the other stale-closure guards in this app
  // (see FeedContext): a ref must not be written during render.
  useEffect(() => { followedAuthorsRef.current = followedAuthors; }, [followedAuthors]);
  // `listed` while the follows in hand are a snapshot Firestore sent for the
  // account below: `waiting` before the first one arrives, and `failed` once a
  // snapshot error ends the listener and puts the legacy authors in its place.
  // A ref, not state: the migration effect and toggleFollow only need to read
  // it, and writing it from the snapshot callback keeps it correct before the
  // re-render it triggers.
  const followList = useRef<FollowListState>('waiting');
  const [listenAttempt, setListenAttempt] = useState(0);
  const localizedInstitutionNames = institutionLocalizationState.userId === user?.uid
    ? institutionLocalizationState.names
    : EMPTY_LOCALIZED_INSTITUTION_NAMES;

  // What the remount used to do, done in place.
  //
  // `useState(Boolean(user))` above was a correct reading of the account only
  // because this provider was rebuilt once the account was known: `App` keyed
  // it on `user?.uid`, and that key flipped when `onAuthStateChanged` answered.
  // It is keyed on a generation now (utils/account-scope.ts) and a session
  // merely BECOMING KNOWN no longer rebuilds anything — so on a cold load this
  // mounts with `user` still null and `loading` reads false while the uid is on
  // its way. A `loading: false` with nothing in hand is an unconfirmed absence
  // presented as an answer: "you follow nobody" to an account that follows
  // fifty, and the gate `FeedContext` waits on before it loads a feed at all.
  //
  // State adjusted during render — the documented way to reset state when a
  // prop changes — rather than in an effect: the gate then closes in the very
  // render the uid appears instead of a commit later, and there is no
  // cascading render for `react-hooks/set-state-in-effect` to object to. Every
  // other piece of state here is already right for an empty account, so
  // `loading` is the only one that has to be re-read.
  const accountId = user?.uid || null;
  const { journals, toggleJournal } = useDesktopJournalFollows(accountId);
  const [loadingAccount, setLoadingAccount] = useState(accountId);
  if (loadingAccount !== accountId) {
    setLoadingAccount(accountId);
    setLoading(Boolean(accountId));
    // The last account's server answer confirms nothing about this one.
    setSnapshotFromServer(false);
  }

  useEffect(() => {
    if (!user?.uid) {
      return undefined;
    }

    followList.current = 'waiting';
    legacyMigrationAttempted.current = false;
    const followsCollection = collection(db, 'users', user.uid, 'following') as CollectionReference<FollowEntity>;
    /**
     * The grace period before the app stops waiting for the first snapshot.
     *
     * It has to exist: FeedContext will not load a feed while `loading` is
     * true, so a listener that never delivers would leave the app on an empty
     * screen. But clearing `loading` on a timer and saying nothing else was a
     * timeout presented as an answer — an account that follows fifty people
     * rendered as an account that follows nobody, and the settings screen
     * offered to help them start following someone.
     *
     * So it clears `loading` *and* raises `error`. The listener stays attached
     * and Firestore reconnects on its own, so the first real snapshot clears
     * the error and the screen heals with no user action.
     */
    let timeoutFailure: ReturnType<typeof sourceFeedFailure> | null = null;
    const loadingTimeout = window.setTimeout(() => {
      setLoading(false);
      timeoutFailure = sourceFeedFailure(new FollowsUnavailableError());
      setFailure(timeoutFailure);
    }, FIRST_SNAPSHOT_GRACE_MS);

    // With metadata changes, so the server confirming the same documents the
    // cache gave (none, for an account that follows nothing) still reaches
    // the callback (`followSnapshotAction`), and `confirmed` can turn true.
    // Both editions ignore legacy journal documents. The web keeps its
    // existing cleanup. Desktop only acts on choices made on this Mac.
    const retiring = new Set<string>();
    const unsubscribe = onSnapshot(followsCollection, { includeMetadataChanges: true }, (snapshot) => {
      const action = followSnapshotAction(snapshot, followList.current);
      if (action === 'wait') return;
      window.clearTimeout(loadingTimeout);
      followList.current = 'listed';
      setSnapshotFromServer(!snapshot.metadata.fromCache);
      if (action === 'list') {
        const { kept, toDelete } = splitRetiredFollows(
          snapshot.docs.map(item => ({ id: item.id, follow: { ...item.data(), followKey: item.id } })),
          retiring,
        );
        if (!isDesktop()) {
          for (const id of toDelete) {
            deleteDoc(doc(followsCollection, id)).catch((deleteError: unknown) => {
              retiring.delete(id);
              console.warn('Could not delete a retired journal follow', deleteError);
            });
          }
        }
        setFollowedEntities(kept);
      }
      // Whatever went wrong before, this is an answer worth acting on.
      timeoutFailure = null;
      setFailure(null);
      setLoading(false);
    }, (snapshotError) => {
      window.clearTimeout(loadingTimeout);
      followList.current = 'failed';
      setSnapshotFromServer(false);
      console.error('Error loading follows', snapshotError);
      // A timeout and a later rejection can belong to the same listener attempt.
      setFailure(timeoutFailure ? { ...timeoutFailure, error: snapshotError } : sourceFeedFailure(snapshotError));
      setFollowedEntities(migrateLegacyAuthors(followedAuthorsRef.current));
      setLoading(false);
    });
    return () => {
      window.clearTimeout(loadingTimeout);
      unsubscribe();
    };
    // Keyed on the account and nothing else. `followedAuthors` used to be a
    // dependency, and it is a fresh array on every profile apply — which
    // AuthContext does twice per sign-in, once from cache and once from the
    // server. That tore down and rebuilt the only Firestore listener in the app
    // at least twice per sign-in, re-reading the whole collection each time.
    // The migration below is what actually needs those authors, so it reads
    // them itself. `listenAttempt` is `retry` starting it again.
  }, [user?.uid, listenAttempt]);

  // A listener ended by an error stays closed, and one still waiting may be
  // waiting on a connection that has since come back: Try again on the
  // Following page starts it again instead of only refreshing the papers.
  // The error stays until the new listener answers, so the page does not
  // read the wait as an account that follows nothing.
  const retry = useCallback(() => {
    if (followList.current !== 'listed') setListenAttempt(current => current + 1);
  }, []);

  /**
   * One-off migration of the pre-`following` author list.
   *
   * Split out of the subscription on purpose: it is the only thing that needed
   * `followedAuthors`, and keeping it here means the listener no longer
   * restarts every time that array is replaced by an identical one. It waits
   * for a real snapshot, because migrating against an empty placeholder would
   * re-create follows the user had already removed.
   */
  useEffect(() => {
    const userId = user?.uid;
    if (!userId) return;
    if (followList.current !== 'listed' || legacyMigrationAttempted.current) return;
    if (followedAuthors.length === 0) return;

    legacyMigrationAttempted.current = true;
    const followsCollection = collection(db, 'users', userId, 'following');
    const missingLegacy = migrateLegacyAuthors(followedAuthors)
      .filter((legacy) => !followsEntity(followedEntities, legacy));

    void (async () => {
      try {
        await Promise.all(missingLegacy.map((legacy) => setDoc(
          doc(followsCollection, createFollowKey(legacy.type, legacy.canonicalId)),
          { ...legacy, followedAt: serverTimestamp() },
          { merge: true },
        )));
        await setDoc(
          doc(db, 'users', userId),
          finishLegacyAuthorsMigration(followedAuthors),
          { merge: true },
        );
      } catch (migrationError) {
        console.warn('No se pudieron migrar todos los seguimientos', migrationError);
      }
    })();
  }, [user?.uid, followedAuthors, followedEntities]);

  useEffect(() => {
    if (!user?.uid) return undefined;
    const userId = user.uid;
    const candidates = followedEntities.filter((follow) => {
      if (follow.type !== 'institution' || follow.metadata?.localizedNames?.en) return false;
      const followKey = follow.followKey || createFollowKey(follow.type, follow.canonicalId);
      const pendingKey = `${userId}:${followKey}`;
      const rorId = normalizeRorId(follow.externalIds?.ror || follow.canonicalId);
      return rorId
        && !localizedInstitutionNames[followKey]
        && !institutionLocalizationPending.current.has(pendingKey);
    });
    if (candidates.length === 0) return undefined;

    let cancelled = false;
    candidates.forEach((follow) => {
      const followKey = follow.followKey || createFollowKey(follow.type, follow.canonicalId);
      institutionLocalizationPending.current.add(`${userId}:${followKey}`);
    });

    void Promise.all(candidates.map(async (follow) => {
      const followKey = follow.followKey || createFollowKey(follow.type, follow.canonicalId);
      const pendingKey = `${userId}:${followKey}`;
      try {
        const institution = await getRorInstitution(follow.externalIds?.ror || follow.canonicalId);
        return institution?.localized_names
          ? [followKey, institution.localized_names] as const
          : null;
      } catch {
        return null;
      } finally {
        institutionLocalizationPending.current.delete(pendingKey);
      }
    })).then((entries) => {
      if (cancelled) return;
      const validEntries = entries.filter(Boolean) as (readonly [string, Record<string, string>])[];
      if (validEntries.length === 0) return;
      setInstitutionLocalizationState(current => ({
        userId,
        names: {
          ...(current.userId === userId ? current.names : {}),
          ...Object.fromEntries(validEntries),
        },
      }));
    });

    return () => {
      cancelled = true;
    };
  }, [followedEntities, localizedInstitutionNames, user?.uid]);

  const isFollowing = useCallback((entity: FollowInput) => (
    followsEntity(entity.type === 'journal' ? journals : followedEntities, entity)
  ), [followedEntities, journals]);
  const isFollowPending = useCallback((input: FollowInput) => {
    const entity = createFollowEntity(input);
    return entity ? followActionKeys(entity).some(key => pendingFollowKeys.has(key)) : false;
  }, [pendingFollowKeys]);

  const toggleFollow = useCallback(async (input: FollowInput) => {
    const entity = createFollowEntity(input);
    if (!entity || !user?.uid) return false;
    if (entity.type === 'journal') return toggleJournal(entity);
    const pendingKeys = followActionKeys(entity);
    if (pendingKeys.some(key => pendingFollowKeys.has(key))) return followsEntity(followedEntities, entity);

    const { existing: existingFollow, next } = planFollowToggle(followedEntities, entity);
    const wasFollowing = Boolean(existingFollow);
    setFollowedEntities(current => current === followedEntities ? next : planFollowToggle(current, entity, !wasFollowing).next);
    setPendingFollowKeys(current => new Set([...current, ...pendingKeys]));

    try {
      const followRef = doc(db, 'users', user.uid, 'following', createFollowKey(entity.type, entity.canonicalId));
      if (wasFollowing) {
        const existingKey = existingFollow!.followKey || createFollowKey(existingFollow!.type, existingFollow!.canonicalId);
        await deleteDoc(doc(db, 'users', user.uid, 'following', existingKey));
      }
      else await setDoc(followRef, { ...entity, followedAt: serverTimestamp() });
      void trackEvent('follow_change', followChangeEvent(entity, wasFollowing));
      if (!wasFollowing) void markActivation();
      return !wasFollowing;
    } catch (toggleError) {
      // A refused write is the caller's to report (follow-refused-toast.ts),
      // never `error`: that is the follow list failing to load, and a first
      // follow refused would read as a list of none that could not be read.
      setFollowedEntities(current => planFollowToggle(current, existingFollow ?? entity, wasFollowing).next);
      throw toggleError;
    } finally {
      setPendingFollowKeys(current => {
        const updated = new Set(current);
        for (const key of pendingKeys) updated.delete(key);
        return updated;
      });
    }
  }, [followedEntities, markActivation, pendingFollowKeys, toggleJournal, trackEvent, user]);

  const localizedFollowedEntities = useMemo(() => followedEntities.map((entity) => {
    if (entity.type !== 'institution' || entity.metadata?.localizedNames?.en) return entity;
    const followKey = entity.followKey || createFollowKey(entity.type, entity.canonicalId);
    const localizedNames = localizedInstitutionNames[followKey];
    return localizedNames
      ? {
        ...entity,
        metadata: {
          ...(entity.metadata || {}),
          localizedNames,
        },
      }
      : entity;
  }), [followedEntities, localizedInstitutionNames]);

  const visibleFollows = useMemo(() => (
    journals.length ? [...localizedFollowedEntities, ...journals] : localizedFollowedEntities
  ), [journals, localizedFollowedEntities]);
  const followedByType = useMemo(() => visibleFollows.reduce<Record<string, FollowEntity[]>>((groups, entity) => {
    groups[entity.type] = [...(groups[entity.type] || []), entity];
    return groups;
  }, {}), [visibleFollows]);

  const value = useMemo(() => ({
    followedEntities: visibleFollows,
    accountFollows: localizedFollowedEntities,
    followedByType,
    loading,
    error,
    takeFailureReport: failure?.takeReport,
    confirmed: snapshotFromServer && !loading && !error && pendingFollowKeys.size === 0,
    retry,
    isFollowing,
    isFollowPending,
    toggleFollow,
  }), [error, failure, followedByType, isFollowPending, isFollowing, loading, localizedFollowedEntities, pendingFollowKeys.size, retry, snapshotFromServer, toggleFollow, visibleFollows]);

  return <FollowingContext.Provider value={value}>{children}</FollowingContext.Provider>;
}

const followStateUnknown = (entity: FollowInput) => entity.type !== 'journal' || !isDesktop();

export function useFollowing() {
  const context = useContext(FollowingContext);
  if (!context) throw new Error('useFollowing must be used within a FollowingProvider');
  // Keep account follow controls pending until their snapshot arrives.
  // Journal choices on this Mac are already available.
  return context.loading ? { ...context, isFollowPending: followStateUnknown } : context;
}
