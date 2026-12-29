import type { PropsWithChildren } from 'react';
import { useMemo, useState } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../../context/auth-context.tsx';
import { peekAuthReturn } from '../../utils/auth-return.ts';
import { getUiErrorMessage } from '../../utils/error-messages.ts';
import { Button } from '../ui/button.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import './protected-route.css';
import Petri from '../onboarding/petri.tsx';
import { isDesktop } from '../../services/desktop.ts';
export default function ProtectedRoute({ children, requireOnboarding = true }: PropsWithChildren<{ requireOnboarding?: boolean }>) {
  const location = useLocation();
  const {
    user,
    loading,
    onboardingComplete,
    profileLoadError,
    retryProfileLoad,
  } = useAuth();

  // One `state` object per destination, not per render. `<Navigate>` navigates
  // again whenever its `state` prop changes, so a fresh literal re-issued the
  // redirect on every auth update — three times per bounce — and a route
  // already leaving under AnimatePresence kept sending the new account to the
  // onboarding "to return to /feed", over the destination it had just reached.
  // The Mac app has no links into a search, so one met without a session, or
  // by an account that did not run it, was a previous account's. Signing in
  // or finishing the onboarding returns to Search, not to that query.
  const foreignSearch = isDesktop() && location.pathname === '/search'
    && (!user || (Boolean(location.state?.searchOwner) && location.state.searchOwner !== user.uid));
  const requestedPath = foreignSearch ? '/search' : `${location.pathname}${location.search}`;
  const signInState = useMemo(() => ({ authRequired: true, returnTo: requestedPath }), [requestedPath]);
  // A new account can be sent to the onboarding from a route other than the
  // one it asked for, so "return to this route" would be the wrong one. The
  // destination the sign-in is carrying wins, read once at mount: taking it
  // later would change the state and re-issue the redirect.
  const [carriedDestination] = useState(peekAuthReturn);
  const onboardingReturnTo = carriedDestination ?? requestedPath;
  const onboardingState = useMemo(() => ({ returnTo: onboardingReturnTo }), [onboardingReturnTo]);

  if (loading) {
    // The feed route brings its own wait. FeedContainer lays an atom veil over
    // the container from its first paint and lifts it as the first card
    // composes, so the gate hands the route over now and that veil is the
    // boot screen too: one atom from the first frame to the papers. The gate
    // used to draw an atom of its own here and swap it for the veil the frame
    // the session resolved — a new SVG with the electrons back at the start
    // of their orbits, a different copy, the atom a step higher — and, since
    // `AnimatePresence initial={false}` (app.tsx) keeps PageTransition from
    // entering on the first render, nothing between the two. Nothing under
    // the veil can act before the session is known: the feed only loads once
    // it has preferences and a profile (FeedContext's loadPapers).
    if (location.pathname === '/feed') {
      return children;
    }

    // The desktop wait is announced; on the web the brand name under the flask is decoration.
    const desktop = isDesktop();
    return (
      <div className="profile-loading" role={desktop ? 'status' : undefined}>
        <Petri pose="flask" className="petri-loader" />
        <p aria-hidden={desktop ? undefined : true}>PaperTok</p>
      </div>
    );
  }

  if (!user) {
    // There is no sign-in page and no guest feed: a visitor lands on the
    // onboarding with the sign-in dialog open (app.tsx reads `authRequired`).
    // The route they asked for travels with them, and App sends them there
    // once a session exists, instead of dropping everyone on the feed. The
    // feed is the home address, so a visitor arriving there gets the welcome
    // without a dialog over it.
    return <Navigate to="/onboarding" replace state={location.pathname === '/feed' ? undefined : signInState} />;
  }

  if (profileLoadError) {
    return (
      <main className="profile-load-error">
        <EmptyState
          as="h1"
          role="alert"
          art={<Petri pose="upset" />}
          title="Your profile didn’t load"
          actions={<Button onClick={retryProfileLoad}>Try again</Button>}
        >
          {getUiErrorMessage(profileLoadError, 'PROFILE_LOAD_FAILED')}
        </EmptyState>
      </main>
    );
  }

  if (requireOnboarding && !onboardingComplete) {
    return <Navigate to="/onboarding" replace state={onboardingState} />;
  }

  return children;
}
