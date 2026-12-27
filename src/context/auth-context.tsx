import type { Dispatch, PropsWithChildren, SetStateAction } from 'react';
import type { User } from 'firebase/auth';
import type { DocumentReference, DocumentSnapshot } from 'firebase/firestore';

export type AppUser = Pick<User, 'uid' | 'displayName' | 'email' | 'photoURL'> & {
  providerData: Array<Pick<User['providerData'][number], 'providerId'> & Partial<Pick<User['providerData'][number], 'email' | 'displayName'>>>;
  metadata?: Pick<User['metadata'], 'creationTime'>;
};
type ReadingPreferences = ReturnType<typeof normalizeReadingPreferences>;
interface StoredProfile {
  onboardingComplete?: boolean;
  preferences?: string[];
  selectedCategories?: string[];
  deselectedPreferences?: unknown;
  addedPreferences?: unknown;
  followedAuthors?: string[];
  readingPreferences?: Parameters<typeof normalizeReadingPreferences>[0];
  emailDigestOptIn?: boolean;
  institution?: Parameters<typeof normalizeInstitution>[0];
  orcid?: unknown;
}
export interface AuthContextValue {
  user: AppUser | null;
  loading: boolean;
  error: string | null;
  onboardingComplete: boolean;
  userPreferences: string[] | null;
  // Subareas this account removed from its interests; always empty for a guest.
  deselectedPreferences: string[];
  // Subareas this account added to its interests after onboarding; always
  // empty for a guest.
  addedPreferences: string[];
  followedAuthors: string[];
  readingPreferences: ReadingPreferences;
  emailDigestPending: boolean;
  profileLoadError: string | null;
  /** The profile held is the server's answer, not only this device's cache, so a field it lacks (the ORCID iD) is known to be missing. */
  profileConfirmed: boolean;
  signInProviders: string[];
  institution: ReturnType<typeof normalizeInstitution>;
  /** The ORCID iD an ORCID sign-in proved for this account, or null. */
  orcid: OrcidConnection | null;
  /** A redirect sign-in came back without a session: the sign-in dialog opens again. */
  reopenSignIn: boolean;
  /** `surface` names the place that asked, for analytics (auth-identity-service.ts). */
  signInWithGoogle: (surface?: string) => Promise<{ isNewUser: boolean; providerId: string }>;
  signInWithGitHub: (surface?: string) => Promise<{ isNewUser: boolean; providerId: string }>;
  linkSignInMethod: typeof linkSignInProvider;
  openInstitutionSettings: () => void;
  linkInstitution: typeof linkInstitutionAccount;
  completeInstitutionVerification: typeof completeInstitutionVerificationAccount;
  unlinkInstitution: () => Promise<void>;
  completeOrcidConnection: (code: string, state: string) => Promise<OrcidConnection>;
  disconnectOrcid: () => Promise<void>;
  refreshOrcid: () => Promise<OrcidConnection | null>;
  signOut: () => Promise<void>;
  completeOnboarding: (preferences: string[]) => Promise<void>;
  settleEmailDigestOptIn: () => Promise<void>;
  updatePreferences: (preferences: string[]) => Promise<void>;
  setUserPreferences: Dispatch<SetStateAction<string[] | null>>;
  toggleFollowAuthor: (authorName: string) => Promise<void>;
  updateReadingPreferences: (updates: Partial<ReadingPreferences>) => Promise<ReadingPreferences>;
  retryProfileLoad: () => void;
}

/* eslint-disable react-refresh/only-export-components -- the context module exports its provider together with its hook */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AuthContext } from './contexts.ts';
import { useConnectionReturn } from '../hooks/use-connection-return.ts';
import { auth, db } from '../services/firebase.ts';
import { invalidateAuthorPortrait } from '../services/author-portrait-service.ts';
import { onAuthStateChanged, signOut as firebaseSignOut } from 'firebase/auth';
import type { RedirectSignInOutcome } from '../services/auth-identity-service.ts';
import {
  SIGN_IN_PROVIDERS,
  abandonRedirectTrip,
  completeRedirectSignIn,
  linkSignInProvider,
  providerIdsOf,
  signInEvents,
  signInFailure,
  signInWithProvider,
} from '../services/auth-identity-service.ts';
import { trackProductEvent } from '../services/analytics-service.ts';
import { deleteField, doc, getDoc, getDocFromCache, getDocFromServer, setDoc } from 'firebase/firestore';
import {
  linkInstitution as linkInstitutionAccount,
  completeInstitutionVerification as completeInstitutionVerificationAccount,
  pendingInstitutionVerification,
  normalizeInstitution,
  unlinkInstitution as unlinkInstitutionAccount,
} from '../services/institution-service.ts';
import type { OrcidConnection } from '../services/orcid-connection-service.ts';
import {
  completeOrcid,
  disconnectOrcid as disconnectOrcidAccount,
  normalizeOrcidConnection,
} from '../services/orcid-connection-service.ts';
import {
  DEFAULT_READING_PREFERENCES,
  normalizeReadingPreferences,
} from '../utils/user-settings.ts';
import { settleWithin } from '../utils/async-timing.ts';
import { isReadTimeout, patientRead } from '../utils/bounded-read.ts';
import { documentIsAuthoritative } from '../utils/cache-authority.ts';
import { saveStoredOnboarding } from '../utils/user-scoped-storage.ts';
import { adoptOnboardedProfile, closeAccountSession, openAccountSession } from './account-session.ts';
import { forgetSettingsAnswers } from '../utils/profile-session-caches.ts';
import { confirmOnboardingWrite, profileReadOutcome, profileServerConfirmed, readAccountProfile } from './profile-load.ts';
import { writeOptimistically } from './optimistic-write.ts';
import { clearRewriteCache } from '../services/paper-rewrite-service.ts';
import { forgetAccountToasts } from '../components/ui/toast.ts';
import { accountLooksOnboarded } from '../utils/account-onboarding.ts';
import { nextAdded, nextDeselected } from '../utils/interest-memory.ts';
import { clearGuestInterests, readGuestInterests } from '../utils/guest-interests.ts';
import { toggleFollowedAuthor } from '../utils/followed-authors.ts';

const PROFILE_CACHE_TIMEOUT_MS = 800;
const PROFILE_NETWORK_TIMEOUT_MS = 7000;

// Per-area priorities, the feed mix and per-area reading levels were retired on
// 2026-11-24 (ENG-229). Saving interests removes what an account still holds;
// the Firestore rules keep accepting both keys for documents that have them.
const RETIRED_INTEREST_SETTINGS = { interestMix: deleteField(), areaPreferences: deleteField() };

// The redirect sign-in this page load comes back from, if any, read once and
// at import: its destination is back in auth-return.ts before the first
// render, so before any session can arrive (auth-identity-service.ts).
const returningSignIn = completeRedirectSignIn();

export function AuthProvider({ children }: PropsWithChildren) {
  const [user, setUser] = useState<AppUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [onboardingComplete, setOnboardingComplete] = useState(false);
  const [userPreferences, setUserPreferences] = useState<string[] | null>(null);
  const previousUid = useRef<string | null>(null);
  const [deselectedPreferences, setDeselectedPreferences] = useState<string[]>([]);
  const [addedPreferences, setAddedPreferences] = useState<string[]>([]);
  const [followedAuthors, setFollowedAuthors] = useState<string[]>([]);
  const [readingPreferences, setReadingPreferences] = useState<ReadingPreferences>(DEFAULT_READING_PREFERENCES);
  // A yes to the email digest given in the guest welcome, saved on the
  // account at onboarding and waiting for the first follow: the digest is
  // built from follows, so EmailNotificationsContext turns the subscription
  // on then and settles this flag.
  const [emailDigestPending, setEmailDigestPending] = useState(false);
  const [profileLoadError, setProfileLoadError] = useState<string | null>(null);
  const [profileConfirmed, setProfileConfirmed] = useState(false);
  // Which doors this account has (F5). Kept in state rather than read from
  // `user.providerData` at render time because linking does not always
  // re-emit an auth state change, and a settings row that still says
  // "Connect" right after connecting is a row nobody trusts.
  const [signInProviders, setSignInProviders] = useState<string[]>([]);
  // The university a verified address resolved to, written by the Worker
  // (institution-link.js) and read here with the rest of the user document.
  const [institution, setInstitution] = useState<ReturnType<typeof normalizeInstitution>>(null);
  // The ORCID iD the Worker wrote after an ORCID sign-in (worker/orcid.ts),
  // read with the rest of the user document like the institution.
  const [orcid, setOrcid] = useState<OrcidConnection | null>(null);
  const [profileReloadKey, setProfileReloadKey] = useState(0);
  const [reopenSignIn, setReopenSignIn] = useState(false);

  // A redirect sign-in reports here what a popup's press reports in
  // useProviderSignIn, on the one provider that lives as long as the page.
  // Without a session the dialog it left from opens again (app.tsx), as it
  // stays open after a closed or failed popup.
  useEffect(() => {
    let live = true;
    const report = (outcome: RedirectSignInOutcome) => {
      for (const [name, params] of signInEvents(outcome.providerId, outcome.surface, outcome)) {
        void trackProductEvent(name, params);
      }
    };
    void returningSignIn.then((outcome) => {
      if (!live || !outcome) return;
      report(outcome);
      if (outcome.result === 'error') setError(outcome.code);
      if (outcome.result !== 'success' && !auth.currentUser) setReopenSignIn(true);
    });
    // Back from the provider, Safari can show this page again from its
    // back/forward cache instead of loading it: no load reads the trip, and
    // the dialog is still on screen, so the trip ends here as cancelled.
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      const abandoned = abandonRedirectTrip();
      if (abandoned) report(abandoned);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => {
      live = false;
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  useEffect(() => {

    let authChangeId = 0;
    let disposed = false;
    const handleAuthChange = async (currentUser: User | null) => {
      const changeId = ++authChangeId;
      const uid = currentUser?.uid ?? null;
      const outgoingUid = previousUid.current;
      if (outgoingUid && outgoingUid !== uid) {
        clearGuestInterests();
        // Also when another tab signed out: a read still out in this one must not land.
        forgetSettingsAnswers(outgoingUid);
      }
      previousUid.current = uid;
      // Here rather than in signOut: another tab can end this session too.
      clearRewriteCache();
      forgetAccountToasts(currentUser?.uid ?? null);
      setLoading(true);
      setProfileLoadError(null);
      setProfileConfirmed(false);
      setUser(currentUser);
      setFollowedAuthors([]);
      setDeselectedPreferences([]);
      setAddedPreferences([]);
      setReadingPreferences(DEFAULT_READING_PREFERENCES);
      setEmailDigestPending(false);
      setSignInProviders(providerIdsOf(currentUser));
      setInstitution(null);
      setOrcid(null);
      pendingInstitutionVerification({ currentUser: () => currentUser });

      if (currentUser) {
        setReopenSignIn(false);
        const storedOnboarding = openAccountSession(currentUser.uid);
        if (storedOnboarding?.complete) {
          setOnboardingComplete(true);
          setUserPreferences(storedOnboarding.preferences);
        } else {
          setOnboardingComplete(false);
          setUserPreferences(null);
        }
        const userRef = doc(db, 'users', currentUser.uid) as DocumentReference<StoredProfile>;
        const isCurrent = () => !disposed && changeId === authChangeId;
        const applyProfile = (snapshot: DocumentSnapshot<StoredProfile>) => {
          if (!snapshot?.exists() || !isCurrent()) return false;
          const data = snapshot.data();
          const onboarded = accountLooksOnboarded(data);
          setOnboardingComplete(onboarded);
          const preferences = data.preferences || data.selectedCategories || null;
          setUserPreferences(preferences);
          setFollowedAuthors(data.followedAuthors || []);
          // Anything but a list of strings counts as none.
          setDeselectedPreferences(Array.isArray(data.deselectedPreferences) ? data.deselectedPreferences.filter((id): id is string => typeof id === 'string') : []);
          setAddedPreferences(Array.isArray(data.addedPreferences) ? data.addedPreferences.filter((id): id is string => typeof id === 'string') : []);
          setReadingPreferences(normalizeReadingPreferences(data.readingPreferences));
          setEmailDigestPending(data.emailDigestOptIn === true);
          setInstitution(normalizeInstitution(data.institution));
          setOrcid(normalizeOrcidConnection(data.orcid));
          // An account that already chose its interests is the authority on
          // them. A guest pick left waiting on this device would only ever
          // seed the NEXT new account here with someone else's areas.
          if (onboarded) adoptOnboardedProfile(currentUser.uid, Array.isArray(preferences) ? preferences : []);
          return true;
        };

        // The server is the authority on whether the document exists. A
        // remembered onboarding only decided the paint while this read was
        // in flight; it does not get to overrule a missing document.
        const applyRemote = (snapshot: DocumentSnapshot<StoredProfile>) => {
          if (!applyProfile(snapshot)) {
            setOnboardingComplete(false);
            setUserPreferences(null);
            saveStoredOnboarding(currentUser.uid, { complete: false, preferences: [] });
          }
        };
        // This used to be one `getDoc` under a seven-second guillotine. Against
        // a listen stream that had died under the client — a laptop back from
        // sleep, a network changed under the tab — the read never answered,
        // the seven seconds ended in "your profile could not be loaded", and
        // Retry asked the same dead stream again. `patientRead` kicks the
        // stream at DEFAULT_STALL_MS and re-asks on the rebuilt one; `isAnswer`
        // refuses the cache-served absence the kick flushes, which is not the
        // server's word on whether the document exists; and an answer that
        // lands after the verdict still applies, clearing the error itself.
        const { remote, hydratedFromCache } = await readAccountProfile({
          readCached: () => getDocFromCache(userRef),
          applyCached: snapshot => {
            if (!isCurrent() || snapshot.metadata.hasPendingWrites) return false;
            const hydrated = applyProfile(snapshot);
            if (hydrated) setLoading(false);
            return hydrated;
          },
          readRemote: () => patientRead(() => getDoc(userRef), {
            attempts: 1,
            ms: PROFILE_NETWORK_TIMEOUT_MS,
            label: 'account profile',
            isAnswer: snapshot => !snapshot.metadata.hasPendingWrites && documentIsAuthoritative(snapshot),
            onLateResult: (snapshot) => {
              if (!isCurrent()) return;
              setProfileLoadError(null);
              applyRemote(snapshot);
              setProfileConfirmed(profileServerConfirmed({ kind: 'apply', snapshot }));
              setLoading(false);
            },
          }),
          cacheTimeoutMs: PROFILE_CACHE_TIMEOUT_MS,
          remoteTimeoutMs: PROFILE_NETWORK_TIMEOUT_MS,
        });
        if (!isCurrent()) return;

        const outcome = profileReadOutcome(remote, hydratedFromCache);
        if (outcome.kind === 'apply') {
          applyRemote(outcome.snapshot);
          setProfileConfirmed(profileServerConfirmed(outcome));
        } else if (outcome.kind === 'failed') {
          setProfileLoadError(outcome.code);
          if (remote.status === 'rejected' && !isReadTimeout(remote.reason)) {
            console.error('Error fetching user data', remote.reason);
          } else {
            console.warn('Profile loading exceeded the timeout');
          }
        }
      } else {
        setOnboardingComplete(false);
        setUserPreferences(null);
      }
      if (!disposed && changeId === authChangeId) setLoading(false);
    };
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => { void handleAuthChange(currentUser); });

    return () => {
      disposed = true;
      authChangeId += 1;
      unsubscribe();
    };
  }, [profileReloadKey]);

  const retryProfileLoad = useCallback(() => {
    setProfileLoadError(null);
    setProfileReloadKey(key => key + 1);
  }, []);

  // No reactive read besides state setters and module-level constants, so this
  // never needs to be recreated — every context consumer that depends on it
  // (both sign-in buttons below) inherits that stability.
  const signInWith = useCallback(async (providerId: string, surface?: string) => {
    setError(null);
    setReopenSignIn(false);

    try {
      return await signInWithProvider(providerId, undefined, { surface });
    } catch (err) {
      // Closing the window, or pressing again so a new one replaces it, is the
      // reader's own choice, not a failure to report.
      if (signInFailure(err).result === 'error') {
        setError((err as { code?: string } | null)?.code || 'AUTH_FAILED');
      }
      throw err;
    }
  }, []);

  const signInWithGoogle = useCallback(
    (surface?: string) => signInWith(SIGN_IN_PROVIDERS.google, surface),
    [signInWith],
  );
  const signInWithGitHub = useCallback(
    (surface?: string) => signInWith(SIGN_IN_PROVIDERS.github, surface),
    [signInWith],
  );

  /**
   * Attaches a second sign-in method to the account already in session (F5).
   * Both providers open the same uid afterwards, so nothing in Firestore moves
   * and nothing needs migrating. Errors are classified by the service and
   * thrown on: the caller shows them next to the button that was pressed,
   * rather than in the page-wide banner meant for a failed sign-in.
   */

  const linkSignInMethod = useCallback(async (providerId: string) => {
    const result = await linkSignInProvider(providerId);
    setSignInProviders(providerIdsOf(result.user || auth.currentUser));
    return result;
  }, []);

  const { openInBrowser: openInstitutionSettings } = useConnectionReturn(user?.uid || '', 'Institution', async session => {
    const snapshot = await patientRead(() => getDocFromServer(doc(db, 'users', session.uid)), {
      attempts: 1, ms: PROFILE_NETWORK_TIMEOUT_MS, label: 'University verification',
    });
    return normalizeInstitution(snapshot.data()?.institution);
  }, institutionOnReturn => {
    setInstitution(institutionOnReturn);
    return true;
  });

  // The Worker writes the field and answers with what it wrote; that answer is
  // applied here, guarded by uid like the profile writes below, so an account
  // switched during verification cannot inherit the other's.
  const linkInstitution = useCallback(async (email: string) => {
    const userId = user?.uid;
    const linked = await linkInstitutionAccount(email);
    if (auth.currentUser?.uid === userId) setInstitution(linked);
    return linked;
  }, [user?.uid]);

  const completeInstitutionVerification = useCallback(async (link: string) => {
    const userId = user?.uid;
    const linked = await completeInstitutionVerificationAccount(link);
    if (auth.currentUser?.uid === userId) setInstitution(linked);
    return linked;
  }, [user?.uid]);

  const unlinkInstitution = useCallback(async () => {
    const userId = user?.uid;
    await unlinkInstitutionAccount();
    if (auth.currentUser?.uid === userId) setInstitution(null);
  }, [user?.uid]);

  // The same for ORCID: the Worker writes the field, and its answer is
  // applied only while the account that asked is still signed in.
  const completeOrcidConnection = useCallback(async (code: string, state: string) => {
    const userId = user?.uid;
    const connection = await completeOrcid(code, state);
    if (orcid) invalidateAuthorPortrait({ orcid: orcid.id });
    invalidateAuthorPortrait({ orcid: connection.id });
    if (auth.currentUser?.uid === userId) setOrcid(connection);
    return connection;
  }, [orcid, user?.uid]);

  const refreshOrcid = useCallback(async () => {
    const session = auth.currentUser;
    if (!session) return null;
    const snapshot = await patientRead(() => getDocFromServer(doc(db, 'users', session.uid)), {
      attempts: 1, ms: PROFILE_NETWORK_TIMEOUT_MS, label: 'ORCID connection',
    });
    const connection = normalizeOrcidConnection(snapshot.data()?.orcid);
    if (auth.currentUser === session) setOrcid(connection);
    return connection;
  }, []);

  const disconnectOrcid = useCallback(async () => {
    const userId = user?.uid;
    await disconnectOrcidAccount();
    if (orcid) invalidateAuthorPortrait({ orcid: orcid.id });
    if (auth.currentUser?.uid === userId) setOrcid(null);
  }, [orcid, user?.uid]);

  // `user?.uid` rather than `user`: Firebase re-emits `currentUser` on token
  // refresh with the same uid but a new object reference, and that must not
  // recreate a function whose only reactive read is the id.
  const signOut = useCallback(async () => {
    const signingOutUserId = user?.uid;

    try {
      await firebaseSignOut(auth);
      closeAccountSession(signingOutUserId);
    } catch (err) {
      setError((err as { code?: string } | null)?.code || 'AUTH_FAILED');
    }
  }, [user?.uid]);

  // The flag flips only once the document holds it. Flipping first sent the
  // onboarding on its way (its effect navigates the moment the flag is true)
  // while the write was still in flight, so a refused write — a list over the
  // rules' cap, a rule that changed under the client — failed against an
  // unmounted page, left no local memory either, and the next reload asked
  // the same questions again. The
  // failure reaches handleFinish's catch, on screen, with the pick intact.
  const completeOnboarding = useCallback(async (preferences: string[]) => {
    const guestAnswer = readGuestInterests();
    const guestLevel = guestAnswer?.readingLevel;
    // Only an explicit yes reaches the account.
    const guestEmailDigest = guestAnswer?.emailDigest === true;
    const guestReading = guestLevel
      ? normalizeReadingPreferences({ ...readingPreferences, aiExplanationLevel: guestLevel })
      : null;

    const userId = user?.uid;
    if (userId) {
      // Throws unless the write is fulfilled in time: the flag and the
      // preferences below stay unflipped.
      await confirmOnboardingWrite(
        setDoc(doc(db, 'users', userId), {
          onboardingComplete: true,
          ...(guestReading ? { readingPreferences: guestReading } : {}),
          preferences,
          ...RETIRED_INTEREST_SETTINGS,
        }, { merge: true }),
        PROFILE_NETWORK_TIMEOUT_MS,
      );
      if (auth.currentUser?.uid !== userId) throw new Error('The account changed while onboarding was saving.');
      if (guestReading) setReadingPreferences(guestReading);
      // The email opt-in is its own write, after the onboarding's and never
      // awaited by it: the frontend and the Firestore rules deploy separately,
      // and a refusal here (rules that do not know the field yet, a stalled
      // connection) must cost the reader the opt-in, not the account. They can
      // still turn email on in Settings.
      if (guestEmailDigest) {
        void settleWithin(
          setDoc(doc(db, 'users', userId), { emailDigestOptIn: true }, { merge: true }),
          PROFILE_NETWORK_TIMEOUT_MS,
        ).then((optIn) => {
          if (optIn.status !== 'fulfilled') {
            console.warn('Could not save the email digest opt-in', (optIn as { reason?: unknown }).reason || optIn.status);
            return;
          }
          if (auth.currentUser?.uid === userId) setEmailDigestPending(true);
        });
      }
      // The interests a guest picked before signing up have now reached the
      // profile (the onboarding pre-selects from them); the bridge is done.
      adoptOnboardedProfile(userId, preferences);
    }
    setUserPreferences(preferences);
    setOnboardingComplete(true);
  }, [readingPreferences, user?.uid]);

  const updatePreferences = useCallback(async (newPreferences: string[]) => {
    const userId = user?.uid;
    if (userId) {
      const deselected = nextDeselected(userPreferences ?? [], newPreferences, deselectedPreferences);
      const added = nextAdded(userPreferences ?? [], newPreferences, addedPreferences, deselectedPreferences);
      const patch = {
        preferences: newPreferences,
        deselectedPreferences: deselected,
        addedPreferences: added,
        ...RETIRED_INTEREST_SETTINGS,
      };
      await setDoc(doc(db, 'users', userId), patch, { merge: true });
      if (auth.currentUser?.uid !== userId) return;
      // An unconfirmed edit must not seed a list that will keep its plan.
      setDeselectedPreferences(deselected);
      setAddedPreferences(added);
      saveStoredOnboarding(userId, { complete: true, preferences: newPreferences });
    }
    setUserPreferences(newPreferences);
  }, [addedPreferences, deselectedPreferences, user?.uid, userPreferences]);

  // Needs the previous list itself, not just its owner's id: the new array is
  // written to Firestore in this same call,
  // so a functional state update alone would not hand it back for that.
  const toggleFollowAuthor = useCallback(async (authorName: string) => {
    const { next, patch } = toggleFollowedAuthor(followedAuthors, authorName);
    setFollowedAuthors(next);

    const userId = user?.uid;
    if (userId) {
      await setDoc(doc(db, 'users', userId), patch, { merge: true });
    }
  }, [followedAuthors, user?.uid]);

  // Same reasoning: `previous` is what a failed write rolls back to, read from
  // the closure rather than from a functional update the error path could not
  // reach.
  const updateReadingPreferences = useCallback((updates: Partial<ReadingPreferences>) => {
    const userId = user?.uid;
    return writeOptimistically({
      previous: readingPreferences,
      next: normalizeReadingPreferences({ ...readingPreferences, ...updates }),
      apply: setReadingPreferences,
      startedBy: userId,
      signedInUid: () => auth.currentUser?.uid,
      write: async (next) => {

        if (userId) {
          await setDoc(doc(db, 'users', userId), {
            readingPreferences: next,
          }, { merge: true });
        }
      },
    });
  }, [readingPreferences, user?.uid]);

  // The pending yes is spent once the subscription exists (or the reader has
  // since decided for themselves), so a later unsubscribe is never undone.
  const settleEmailDigestOptIn = useCallback(async () => {
    const userId = user?.uid;
    if (!userId) return;
    await setDoc(doc(db, 'users', userId), { emailDigestOptIn: deleteField() }, { merge: true });
    if (auth.currentUser?.uid === userId) setEmailDigestPending(false);
  }, [user?.uid]);

  // Every key here is either a primitive/state value (already stable — React
  // only replaces it when its own setter is called) or one of the callbacks
  // above, each wrapped in `useCallback` with the narrowest deps its body
  // actually reads. Wrapping this object without that would have changed
  // nothing: a `useMemo` recomputes whenever anything in its dependency list
  // has a new identity, and an unwrapped function has a new identity every
  // render regardless of what it reads.
  const value = useMemo(() => ({
    user,
    loading,
    error,
    onboardingComplete,
    userPreferences,
    deselectedPreferences,
    addedPreferences,
    followedAuthors,
    readingPreferences,
    emailDigestPending,
    profileLoadError,
    profileConfirmed,
    signInProviders,
    institution,
    orcid,
    reopenSignIn,
    signInWithGoogle,
    signInWithGitHub,
    linkSignInMethod,
    openInstitutionSettings,
    linkInstitution,
    completeInstitutionVerification,
    unlinkInstitution,
    completeOrcidConnection,
    disconnectOrcid,
    refreshOrcid,
    signOut,
    completeOnboarding,
    settleEmailDigestOptIn,
    updatePreferences,
    setUserPreferences,
    toggleFollowAuthor,
    updateReadingPreferences,
    retryProfileLoad,
  }), [
    addedPreferences, completeOnboarding, completeInstitutionVerification, completeOrcidConnection, deselectedPreferences, disconnectOrcid, emailDigestPending, error, followedAuthors, institution, linkInstitution,
    linkSignInMethod, loading, onboardingComplete, openInstitutionSettings, orcid, profileConfirmed, profileLoadError, readingPreferences, refreshOrcid,
    reopenSignIn, retryProfileLoad, setUserPreferences, settleEmailDigestOptIn, signInProviders, signInWithGitHub,
    signInWithGoogle, signOut, toggleFollowAuthor, unlinkInstitution, updatePreferences,
    updateReadingPreferences, user, userPreferences,
  ]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
