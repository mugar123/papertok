import { useEffect, useState, useSyncExternalStore } from 'react';
import type { EditorOverleafSession } from '../models/latex-editor.ts';
import { latexEditor } from '../services/latex-editor.ts';
import { overleafFailure, readOverleafAccount, signOutOfOverleaf } from '../services/overleaf-account.ts';
import { overleafAnswer } from '../utils/profile-session-caches.ts';
import { actionStart, sameAccount, toastError, toastForAccount } from '../components/ui/toast.ts';

/** How often the open sign-in window is asked whether someone has signed in through it. */
const SIGN_IN_POLL_MS = 1000;

function signedInNotice(session: EditorOverleafSession) {
  return `Signed in to Overleaf${session.email ? ` as ${session.email}` : ''}.`;
}

/**
 * The account's Overleaf session in the Mac app, for Settings and the editor's Overleaf dialog.
 * `account` comes from the session's answer, so it is there on the first paint once the app has
 * read it. Signing in happens in a window of the Mac app on Overleaf's own page: `waiting` lasts
 * while that window is open, and ends when someone signs in through it, closes it or cancels. A
 * sign-in left open on an earlier visit is picked up again. `shown` is false for a dialog that is
 * mounted closed: it reads the account when it opens, and goes on waiting for a sign-in it began.
 */
export function useOverleafAccount(uid: string, shown = true) {
  const account = useSyncExternalStore(overleafAnswer.subscribe, () => overleafAnswer.get(uid));
  const [phase, setPhase] = useState<'idle' | 'waiting' | 'leaving'>('idle');
  const [error, setError] = useState('');

  useEffect(() => {
    if (!shown) return undefined;
    let current = true;
    const startedAt = actionStart();
    // A sign-in finished in the window while nothing was asking is said here, as the wait says it.
    const signedOut = overleafAnswer.get(uid)?.connected === false;
    readOverleafAccount(uid).then(
      (session) => {
        if (!current) return;
        setError('');
        if (session.signingIn && !session.connected) setPhase('waiting');
        if (signedOut && session.connected) {
          setPhase('idle');
          toastForAccount(startedAt, signedInNotice(session), { type: 'success' });
        }
      },
      (cause: unknown) => { if (current) setError(overleafFailure(cause)); },
    );
    return () => { current = false; };
  }, [uid, shown]);

  useEffect(() => {
    if (phase !== 'waiting') return undefined;
    let current = true;
    const startedAt = actionStart();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      try {
        const session = await readOverleafAccount(uid);
        if (!current) return;
        if (session.connected) {
          setError('');
          setPhase('idle');
          toastForAccount(startedAt, signedInNotice(session), { type: 'success' });
          return;
        }
        if (!session.signingIn) {
          setPhase('idle');
          toastForAccount(startedAt, 'The sign-in window was closed before you signed in.');
          return;
        }
      } catch (cause) {
        if (current) {
          setPhase('idle');
          toastError(overleafFailure(cause), { startedAt });
        }
        return;
      }
      timer = setTimeout(() => { void ask(); }, SIGN_IN_POLL_MS);
    };
    timer = setTimeout(() => { void ask(); }, SIGN_IN_POLL_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [phase, uid]);

  return {
    account,
    phase,
    /** An account read that failed still leaves the sign-in button available. */
    error,
    clear() {
      setError('');
    },
    /** Opens the sign-in window, or brings it forward while it is open. */
    async signIn() {
      const startedAt = actionStart();
      try {
        await latexEditor.overleafLogin(uid);
        if (sameAccount(startedAt)) setPhase('waiting');
      } catch (cause) {
        setPhase('idle');
        toastError(overleafFailure(cause), { startedAt });
      }
    },
    async cancel() {
      const startedAt = actionStart();
      setPhase('idle');
      try {
        await latexEditor.overleafCancelLogin(uid);
      } catch (cause) {
        toastError(overleafFailure(cause), { startedAt });
      }
    },
    async signOut() {
      setPhase('leaving');
      const startedAt = actionStart();
      try {
        await signOutOfOverleaf(uid);
        toastForAccount(startedAt, 'Signed out of Overleaf.', { type: 'success' });
      } catch (cause) {
        toastError(overleafFailure(cause), { startedAt });
      } finally {
        setPhase('idle');
      }
    },
  };
}

export type OverleafAccountState = ReturnType<typeof useOverleafAccount>;
