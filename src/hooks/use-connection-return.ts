import { isDesktop } from '../services/desktop.ts';
import type { User } from 'firebase/auth';
import { useCallback, useEffect, useEffectEvent, useState } from 'react';
import { toast } from 'sonner';
import { openDesktopLink } from '../services/desktop-links.ts';
import { auth } from '../services/firebase.ts';
import { getUiErrorMessage } from '../utils/error-messages.ts';
import { toastError } from '../components/ui/toast.ts';

/** Recheck the initiating account on return from the system browser. A cancelled trip can be started again. */
export function useConnectionReturn<T>(uid: string, provider: 'ORCID' | 'Zotero' | 'Institution', read: (session: User) => Promise<T>, accept: (answer: T) => boolean, paperId = '') {
  const session = auth.currentUser?.uid === uid ? auth.currentUser : null;
  const [trip, setTrip] = useState<{ paperId: string; session: typeof session; manual: boolean } | null>(null);
  if (trip && (trip.paperId !== paperId || trip.session !== session)) setTrip(null);
  const waiting = trip !== null && trip.paperId === paperId && trip.session === session;
  const readLatest = useEffectEvent(read);
  const acceptLatest = useEffectEvent(accept);

  useEffect(() => {
    if (!trip || !waiting) return;
    const oneReturn = provider === 'Institution';
    const sessionAtStart = trip.session;
    let live = true;
    let reading = false;
    let recheck = false;
    async function check() {
      if (!live || !sessionAtStart || auth.currentUser !== sessionAtStart) return;
      if (reading) {
        recheck = true;
        return;
      }
      reading = true;
      try {
        const answer = await readLatest(sessionAtStart);
        if (!live || auth.currentUser !== sessionAtStart) return;
        if (acceptLatest(answer)) {
          recheck = false;
          setTrip(null);
        } else if (trip?.manual && !recheck) {
          setTrip(null);
          toast(`${provider} is still disconnected. You can start the connection again.`);
        }
      } catch (error) {
        if (live && auth.currentUser === sessionAtStart) {
          if (oneReturn) setTrip(null);
          toastError(getUiErrorMessage(error, oneReturn ? 'INSTITUTION_LINK_FAILED' : `${provider.toUpperCase()}_FAILED`));
        }
      } finally {
        reading = false;
        if (recheck) {
          recheck = false;
          void check();
        }
      }
    }
    const onFocus = () => { void check(); };
    window.addEventListener('focus', onFocus, { once: oneReturn });
    if (trip.manual || (!oneReturn && document.hasFocus())) onFocus();
    return () => {
      live = false;
      window.removeEventListener('focus', onFocus);
    };
  }, [provider, waiting, trip]);

  const openInBrowser = useCallback(() => {
    if (!isDesktop()) return false;
    if (session && auth.currentUser === session) {
      const next = { paperId, session, manual: false };
      setTrip(next);
      const page = provider === 'ORCID' ? '/profile' : '/settings/profile';
      openDesktopLink(`https://papertok.app${page}`, () => setTrip(active => active === next ? null : active));
    }
    return true;
  }, [paperId, provider, session]);

  return {
    waiting,
    openInBrowser,
    check: () => setTrip({ paperId, session, manual: true }),
  };
}
