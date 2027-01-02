import type { PropsWithChildren } from 'react';
import type { NotificationPreferences } from '../services/email-notification-service.ts';
export interface EmailNotificationsContextValue {
  preferences: Required<NotificationPreferences>;
  loading: boolean; saving: boolean; testing: boolean; error: unknown;
  health: Awaited<ReturnType<typeof getEmailNotificationHealth>>;
  notificationDataReady: boolean; hasFollows: boolean;
  /** The digest can cover follows, chosen categories or citations through ORCID. */
  digestCovered: boolean;
  hasCitationSource: boolean;
  /** Turning the digest on or sending a test may send the follows in hand: a follow it lists, or the server's own answer that there is none. */
  digestSendReady: boolean;
  /** The app turned the digest off this session because there was nothing left for it to cover. */
  digestTurnedOff: boolean;
  savePreferences: (preferences: NotificationPreferences) => Promise<Required<NotificationPreferences>>;
  sendTest: (preferences?: NotificationPreferences) => Promise<Awaited<ReturnType<typeof sendEmailNotificationTest>>>;
}

/* eslint-disable react-refresh/only-export-components -- the context module exports its provider together with its hook */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { EmailNotificationsContext } from './contexts.ts';
import { type AppUser, useAuth } from './auth-context.tsx';
import { useFollowing } from './following-context.tsx';
import { useFollowingUpdates } from './following-updates-context.tsx';
import { useLanguage } from './language-context.tsx';
import { useAnalyticsConsent } from './privacy-context.tsx';
import {
  EmailNotificationServiceError,
  getEmailNotificationPreferences,
  getEmailNotificationHealth,
  hasDigestFollows,
  saveEmailNotificationPreferences,
  sendEmailNotificationTest,
} from '../services/email-notification-service.ts';
import { emailServiceState } from '../utils/email-health.ts';
import { digestInterestsToSend, digestProfileInterests, digestShutoffDue, digestShutoffNoticeShown, digestSyncAllowed } from '../utils/digest-shutoff.ts';
import { getFollowingSignature } from '../utils/following-updates.ts';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from '../services/firebase.ts';
import { normalizeOrcidConnection } from '../services/orcid-connection-service.ts';

const DEFAULT_PREFERENCES: Required<NotificationPreferences> = {
  enabled: false,
  frequency: 'weekly',
  maxPapers: 5,
  language: 'en',
  email: '',
  lastSentAt: null,
  lastTestAt: null,
};

// Each request reads the current Firebase user. Signing back in with the same uid starts a new session.
function requireSession(user: AppUser | null) {
  if (!user || auth.currentUser !== user) throw new EmailNotificationServiceError('EMAIL_AUTH_REQUIRED', 401);
}

export function EmailNotificationsProvider({ children }: PropsWithChildren) {
  const { user, emailDigestPending, settleEmailDigestOptIn, userPreferences, orcid } = useAuth();
  const { language } = useLanguage();
  const { trackEvent, markActivation } = useAnalyticsConsent();
  const userEmail = user?.email || '';
  const { accountFollows, loading: followsLoading, error: followsError, confirmed: followsConfirmed } = useFollowing();
  const { items: updates, loading: updatesLoading } = useFollowingUpdates();
  // A journal can keep a card visible with an old author match until
  // Following refreshes. Only current account follows can credit it by ID.
  const items = useMemo(() => updates.flatMap(paper => {
    const matches = paper._followedEntityMatches;
    if (!matches?.some(match => typeof match === 'object' && match.type === 'journal')) return [paper];
    const kept = matches.filter(match => {
      if (typeof match === 'string') return true;
      if (match.type === 'journal') return false;
      return accountFollows.some(follow => follow.type === match.type && follow.canonicalId === match.canonicalId);
    });
    return kept.length ? [{ ...paper, _followedEntityMatches: kept }] : [];
  }), [accountFollows, updates]);
  const [preferences, setPreferences] = useState<Required<NotificationPreferences>>({ ...DEFAULT_PREFERENCES, language, email: userEmail });
  const [loading, setLoading] = useState(Boolean(user));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [digestTurnedOffFor, setDigestTurnedOffFor] = useState<string | null>(null);
  const [health, setHealth] = useState<Awaited<ReturnType<typeof getEmailNotificationHealth>>>({
    configured: false,
    available: false,
    provider: null,
    code: null,
    senderMode: null,
    permissionLimited: false,
  });
  const loadedForUser = useRef<string | null>(null);
  const userId = user?.uid || null;
  const followSignature = useMemo(() => getFollowingSignature(accountFollows), [accountFollows]);
  const previewSignature = useMemo(() => items.slice(0, 20).map(item => item.updateKey || item.id || item.doi).join('|'), [items]);
  const notificationDataReady = !followsLoading && !followsError;
  // No save, sync or opt-in sends an empty follow list.
  const hasFollows = hasDigestFollows(accountFollows);
  // The reader's chosen categories fill the digest while nothing it covers is
  // followed (ENG-163). Only their leaf ids reach the Worker.
  // The profile is read once per session by AuthContext, so a tab left open
  // would send categories changed since on another device, or shut the digest
  // off on a list emptied there. The digest listens to the profile itself, like
  // the follows, and trusts only the server's copy.
  const [liveProfile, setLiveProfile] = useState<{ uid: string; interests: string[]; hasCitationSource: boolean; confirmed: boolean } | null>(null);
  useEffect(() => {
    if (!userId) return undefined;
    return onSnapshot(doc(db, 'users', userId), { includeMetadataChanges: true }, (snapshot) => {
      const data = snapshot.data();
      const connection = normalizeOrcidConnection(data?.orcid);
      const hasCitationSource = connection?.host === 'orcid.org' && Boolean(connection.connectedAt);
      const next = { ...digestProfileInterests(data, snapshot.metadata.fromCache), hasCitationSource };
      // The same answer keeps the same object, so a metadata-only snapshot
      // does not schedule another digest sync.
      setLiveProfile(current => (
        current?.uid === userId && current.confirmed === next.confirmed && current.interests.join() === next.interests.join()
          && current.hasCitationSource === next.hasCitationSource
          ? current
          : { uid: userId, ...next }
      ));
    }, (listenError) => {
      console.warn('Could not follow the profile for the email digest', listenError);
      setLiveProfile(current => (current?.uid === userId ? { ...current, confirmed: false } : null));
    });
  }, [userId]);
  const profileForUser = liveProfile?.uid === userId ? liveProfile : null;
  // Until the listener answers, the categories in hand only decide what the
  // settings screen shows; nothing unconfirmed is sent.
  const fallbackInterests = useMemo(() => digestProfileInterests({ preferences: userPreferences }, true).interests, [userPreferences]);
  const interests = profileForUser ? profileForUser.interests : fallbackInterests;
  const hasCitationSource = profileForUser?.hasCitationSource ?? (orcid?.host === 'orcid.org' && Boolean(orcid.connectedAt));
  const digestCovered = hasFollows || interests.length > 0 || hasCitationSource;
  const interestsConfirmed = profileForUser?.confirmed ?? false;
  const sentInterests = digestInterestsToSend({ interests, interestsConfirmed });
  // An empty follow list read from the cache must not replace the follows the
  // Worker stores, whether a sync, a save that turns the digest on or a test
  // sends it. Turning the digest off sends no follows to keep, so it stays open.
  const digestSendReady = digestSyncAllowed({ hasFollows, followsConfirmed, interestsConfirmed });

  // The same reset `FollowingContext` does, and for the same reason: the tree
  // above is no longer rebuilt when the session resolves
  // (utils/account-scope.ts), so `useState(Boolean(user))` no longer catches the
  // account arriving and a cold load would render these preferences as
  // loaded-and-empty. Keyed on the account alone, so the effect below re-running
  // on `language` or `userEmail` cannot re-close the gate and flicker the
  // settings screen.
  const [previousUser, setPreviousUser] = useState(user);
  if (previousUser !== user) {
    setPreviousUser(user);
    setSaving(false);
    setTesting(false);
    setError(null);
    if (previousUser?.uid !== user?.uid) {
      setLoading(Boolean(userId));
      setPreferences({ ...DEFAULT_PREFERENCES, language, email: userEmail });
    }
  }

  useEffect(() => {
    if (!userId) return undefined;
    let cancelled = false;
    loadedForUser.current = userId;
    void Promise.allSettled([getEmailNotificationPreferences(), getEmailNotificationHealth()])
      .then(([preferencesResult, healthResult]) => {
        if (cancelled) return;
        if (preferencesResult.status === 'fulfilled') {
          const next = preferencesResult.value;
          setPreferences({ ...DEFAULT_PREFERENCES, ...next, language, email: next.email || userEmail });
        } else {
          setError(preferencesResult.reason);
        }
        if (healthResult.status === 'fulfilled') setHealth(healthResult.value);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [language, userEmail, userId]);

  /**
   * Both callbacks below write the subscription to the server, so both are a
   * place a subscription can begin — and the event that records it is a delta,
   * which only fires for whichever one the user reaches first. While only
   * `savePreferences` reported, anyone who enabled the toggle and pressed
   * «Enviar prueba» was subscribed for real and silently: by the time they
   * pressed «Guardar cambios» the delta was already spent, and
   * `newsletter_change` never arrived once in three months. Applying every
   * saved response through here keeps the two ends of that decision in one
   * place.
   */
  const applySavedPreferences = useCallback((saved: NotificationPreferences, wasEnabled: boolean) => {
    requireSession(user);
    const normalized = { ...DEFAULT_PREFERENCES, ...saved, language, email: saved.email || userEmail };
    setPreferences(normalized);
    if (normalized.enabled !== wasEnabled) {
      void trackEvent('newsletter_change', {
        action: normalized.enabled ? 'subscribe' : 'unsubscribe',
      });
      if (normalized.enabled) void markActivation();
    }
    return normalized;
  }, [language, markActivation, trackEvent, user, userEmail]);

  const savePreferences = useCallback(async (nextPreferences: NotificationPreferences) => {
    requireSession(user);
    if (!notificationDataReady) throw new EmailNotificationServiceError('EMAIL_DATA_LOADING');
    if (nextPreferences.enabled && !digestCovered) {
      throw new EmailNotificationServiceError('EMAIL_FOLLOWS_REQUIRED', 409);
    }
    if (nextPreferences.enabled && !digestSendReady) throw new EmailNotificationServiceError('EMAIL_DATA_LOADING');
    setSaving(true);
    setError(null);
    try {
      const wasEnabled = preferences.enabled;
      const saved = await saveEmailNotificationPreferences(
        { ...nextPreferences, language },
        accountFollows,
        items,
        { interests: sentInterests },
      );
      return applySavedPreferences(saved, wasEnabled);
    } catch (saveError) {
      if (auth.currentUser === user) setError(saveError);
      throw saveError;
    } finally {
      if (auth.currentUser === user) setSaving(false);
    }
  }, [applySavedPreferences, digestCovered, digestSendReady, accountFollows, items, language, notificationDataReady, sentInterests, preferences.enabled, user]);

  const sendTest = useCallback(async (nextPreferences: NotificationPreferences = preferences) => {
    requireSession(user);
    if (!notificationDataReady) throw new EmailNotificationServiceError('EMAIL_DATA_LOADING');
    if (!digestCovered) throw new EmailNotificationServiceError('EMAIL_FOLLOWS_REQUIRED', 409);
    if (!digestSendReady) throw new EmailNotificationServiceError('EMAIL_DATA_LOADING');
    setTesting(true);
    setError(null);
    try {
      const wasEnabled = preferences.enabled;
      const saved = await saveEmailNotificationPreferences(
        { ...nextPreferences, enabled: true, language },
        accountFollows,
        items,
        { interests: sentInterests },
      );
      const normalized = applySavedPreferences(saved, wasEnabled);
      const result = await sendEmailNotificationTest();
      requireSession(user);
      if (result.preferences) {
        setPreferences(current => ({ ...current, ...result.preferences }));
      }
      return { ...result, preferences: result.preferences || normalized };
    } catch (testError) {
      if (auth.currentUser === user) setError(testError);
      throw testError;
    } finally {
      if (auth.currentUser === user) setTesting(false);
    }
  }, [applySavedPreferences, digestCovered, digestSendReady, accountFollows, items, language, notificationDataReady, sentInterests, preferences, user]);

  // A yes from the guest welcome, carried out here, to the address the account
  // signs in with: the subscription starts with the first follow, as the
  // welcome promised when the reader said yes, even though a
  // digest turned on in Settings can run on chosen categories alone. Once per
  // session; a failure keeps the flag and the next session tries again. Once
  // it exists — or the reader already turned email on themselves — the flag is
  // spent, so a later unsubscribe in Settings is never undone.
  const optInAttemptedFor = useRef<string | null>(null);
  const emailServiceDown = emailServiceState(health) === 'down';
  useEffect(() => {
    if (
      !emailDigestPending
      || !userId
      || loading
      || error
      || loadedForUser.current !== userId
      || optInAttemptedFor.current === userId
      || !notificationDataReady
      || updatesLoading
    ) return undefined;
    if (preferences.enabled) {
      optInAttemptedFor.current = userId;
      settleEmailDigestOptIn()
        .catch(settleError => console.warn('Could not settle the email digest opt-in', settleError));
      return undefined;
    }
    if (!hasFollows || emailServiceDown) return undefined;
    // A beat after the follow lands, like the digest sync below, so a burst
    // of follows becomes one subscription carrying all of them.
    const optInTimeout = setTimeout(() => {
      optInAttemptedFor.current = userId;
      savePreferences({ ...preferences, enabled: true })
        .then(() => settleEmailDigestOptIn())
        .catch(optInError => console.warn('Could not start the email digest the reader opted into', optInError));
    }, 1200);
    return () => clearTimeout(optInTimeout);
  }, [emailDigestPending, emailServiceDown, error, hasFollows, loading, notificationDataReady, preferences, savePreferences, settleEmailDigestOptIn, updatesLoading, userId]);

  useEffect(() => {
    if (
      !preferences.enabled
      || !userId
      || followsLoading
      || followsError
      || updatesLoading
      || !digestCovered
      || !digestSendReady
      || loadedForUser.current !== userId
    ) return undefined;
    let cancelled = false;
    const syncTimeout = setTimeout(() => {
      // Firebase can switch accounts before React unmounts the previous reader's providers.
      if (auth.currentUser?.uid !== userId) return;
      // These preferences may predate an unsubscribe or a change made on
      // another device. The Worker answers a sync with the stored
      // subscription, so a reader who turned the digest off sees Off here and
      // this effect stops syncing. The answer skips applySavedPreferences:
      // the reader made no choice in this tab, so there is no
      // newsletter_change to report.
      saveEmailNotificationPreferences({ ...preferences, language }, accountFollows, items, { sync: true, interests: sentInterests })
        .then(saved => {
          if (cancelled || auth.currentUser?.uid !== userId) return;
          setPreferences(current => {
            const next = { ...DEFAULT_PREFERENCES, ...saved, language, email: saved.email || userEmail };
            // An identical answer keeps the same object; a new one would
            // rerun this effect and sync again.
            return (Object.keys(next) as (keyof NotificationPreferences)[]).some(field => next[field] !== current[field]) ? next : current;
          });
        })
        .catch(syncError => console.warn('Could not synchronize the notification digest', syncError));
    }, 1800);
    return () => {
      cancelled = true;
      clearTimeout(syncTimeout);
    };
  }, [digestCovered, digestSendReady, followSignature, accountFollows, followsError, followsLoading, items, language, preferences, previewSignature, sentInterests, updatesLoading, userEmail, userId]);

  // Nothing left for the digest to cover with the digest on: no follow it
  // lists, no chosen category and no production ORCID connection. The Worker refuses an empty subscription and
  // the sync above stops, so the stored one would keep emailing what was last
  // synced (ENG-163). Turn it off through the same save the toggle uses, once,
  // and only when the follows and the profile are the server's own answer.
  const shutoffAttemptedFor = useRef<string | null>(null);
  useEffect(() => {
    if (digestCovered) {
      shutoffAttemptedFor.current = null;
      return;
    }
    if (!userId || loading || loadedForUser.current !== userId || auth.currentUser?.uid !== userId) return;
    if (!digestShutoffDue({
      enabled: preferences.enabled,
      followsConfirmed,
      interestsConfirmed,
      digestCovered,
      attempted: shutoffAttemptedFor.current === userId,
    })) return;
    shutoffAttemptedFor.current = userId;
    saveEmailNotificationPreferences({ ...preferences, enabled: false, language }, accountFollows, items)
      .then(saved => {
        if (auth.currentUser?.uid !== userId) return;
        // Like the sync, this skips applySavedPreferences: the reader did not
        // unsubscribe, so there is no newsletter_change to report.
        setPreferences({ ...DEFAULT_PREFERENCES, ...saved, language, email: saved.email || userEmail });
        setDigestTurnedOffFor(userId);
      })
      .catch(shutoffError => console.warn('Could not turn the digest off with nothing left for it to cover', shutoffError));
  }, [accountFollows, digestCovered, followsConfirmed, interestsConfirmed, items, language, loading, preferences, userEmail, userId]);

  const localizedPreferences = useMemo(
    () => ({ ...preferences, language }),
    [language, preferences],
  );

  const value = useMemo(() => ({
    preferences: localizedPreferences,
    loading,
    saving,
    testing,
    error,
    health,
    notificationDataReady,
    hasFollows,
    hasCitationSource,
    digestCovered,
    digestSendReady,
    digestTurnedOff: digestShutoffNoticeShown({
      turnedOffFor: digestTurnedOffFor,
      userId,
      enabled: localizedPreferences.enabled,
      digestCovered,
    }),
    savePreferences,
    sendTest,
  }), [digestCovered, digestSendReady, digestTurnedOffFor, error, hasCitationSource, hasFollows, health, loading, localizedPreferences, notificationDataReady, savePreferences, saving, sendTest, testing, userId]);

  return <EmailNotificationsContext.Provider value={value}>{children}</EmailNotificationsContext.Provider>;
}

export function useEmailNotifications() {
  const context = useContext(EmailNotificationsContext);
  if (!context) throw new Error('useEmailNotifications must be used within an EmailNotificationsProvider');
  return context;
}
