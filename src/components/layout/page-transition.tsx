import type { AnimationEvent, PropsWithChildren } from 'react';
import { Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { usePresence, usePresenceData } from 'framer-motion';
import { usePageTransitionCustomValue } from '../../hooks/use-page-transition-custom.ts';
import { PageArrivalProvider, PageLeavingProvider } from '../../hooks/use-page-arrival.ts';
import RouteFallback from './route-fallback.tsx';
import { EXIT_SAFETY_MS, isArrivalMotion, isLeavingMotion, pageMotionFor } from './page-motion.ts';
import { startOnFirstFrame } from '../../utils/start-on-first-frame.ts';
import './page-transition.css';

/**
 * Where each history entry was scrolled to when its page left, by the
 * entry's own key, so the way back can put the page where the reader left it
 * BEFORE its first frame.
 *
 * The browser used to do this by itself, and did it wrong for this app:
 * `html { scroll-behavior: smooth }` (global.css) made its restoration a
 * glide, and it ran late. Measured 2026-09-18, author -> back to an
 * institution left at 600px: the page mounted at 0, and from 58ms to 294ms
 * the browser slid it down 2, 11, 29 … 557, 600 — a vertical travel laid
 * over the reveal's own horizontal one, with the content it was sliding
 * towards only half there. So restoration is ours: instant, before the first
 * frame after mount layout updates, from this map. `manual` stops the browser from
 * doing its own on top. A reload now starts at the top like a new tab does
 * (the feed keeps its own place in sessionStorage regardless).
 */
if (typeof window !== 'undefined' && 'scrollRestoration' in window.history) {
  window.history.scrollRestoration = 'manual';
}
const SCROLL_MEMORY_MAX = 32;
const scrollMemory = new Map<string, number>();
function rememberScroll(key: string, top: number) {
  if (!key) return;
  scrollMemory.delete(key);
  scrollMemory.set(key, top);
  if (scrollMemory.size > SCROLL_MEMORY_MAX) scrollMemory.delete(scrollMemory.keys().next().value!);
}

/**
 * Hides a page on its way out, painting and pointer alike. A page leaving over the Mac app's reader
 * is clipped to nothing instead, as the reader is (paper-reader.css): `visibility` is inherited, so
 * hiding it restyled every element of the page, over half a second for an author's page of 21,000
 * elements, in the frames that hand a long paper back. Clipped, the page can still be focused until
 * it unmounts, a commit later; the reader restores focus once the page has left.
 */
function hideLeaving(root: HTMLElement) {
  if (root.dataset.overReader === undefined) root.style.visibility = 'hidden';
  else root.style.clipPath = 'inset(50%)';
}

type PageTransitionProps = PropsWithChildren<{ overReader?: boolean }>;

export default function PageTransition(props: PageTransitionProps) {
  // Mount the animation owner with the content. An inner boundary lets a cold
  // route consume its entrance while only the loading fallback is painted.
  return <Suspense fallback={<RouteFallback />}><TransitionPage {...props} /></Suspense>;
}

/**
 * One route page, and how it arrives or leaves.
 *
 * Two pages share the screen during a navigation (`AnimatePresence
 * mode="sync"` in app.tsx): the deeper one on top, the other underneath,
 * opaque and still. Which is which — and whether this page moves at all —
 * is `pageMotionFor`'s table, written to `data-page-motion` for
 * page-transition.css to animate. Everything visible is CSS keyframes on
 * opacity and transform: predetermined motion that has to stay smooth while
 * the arriving page mounts 1300px of content, which JS-driven values do not.
 * framer-motion is only the bookkeeper here — who is still present, and the
 * navigation the leaving page must answer to.
 *
 * Measured before this (signed in, chunk warm): `mode="wait"` left two frames
 * with no page painted between the feed going and the entity arriving, the
 * exit accelerated on an ease-in, and the whole handover took ~500ms.
 */
function TransitionPage({ children, overReader }: PageTransitionProps) {
  // `present` flips to false the moment the router leaves this page;
  // AnimatePresence keeps it mounted until `safeToRemove` is called.
  const [present, safeToRemove] = usePresence();
  // The navigation this page belongs to. On the way OUT it is the one that
  // ejects it — AnimatePresence hands it down as `custom` (usePresenceData),
  // the supported channel for an exiting child — and the provider `App` fills
  // once per render answers the same for the page arriving. This component
  // never computes a direction itself: the page leaving is kept mounted under
  // a <Routes location={…}> that still names the route it came from, and
  // asking there answered for the wrong one (see use-page-transition-custom.ts).
  const presenceCustom = usePresenceData() as ReturnType<typeof usePageTransitionCustomValue> | undefined;
  const providerCustom = usePageTransitionCustomValue();
  const { direction, lateral, still, historyDirection = 0, exploration, overReader: destinationOverReader } = presenceCustom ?? providerCustom;

  const rootRef = useRef<HTMLDivElement | null>(null);
  // Routes retains the outgoing location during exit. A replace while this
  // page is present must use its new key when saving the scroll position.
  const { key: locationKey } = useLocation();
  // The window scroll this page had, kept while it is present. Read at the
  // moment it leaves it would already be the value the browser restored on a
  // popstate, and a page that left at 800px would jump to its top for its
  // last 180ms.
  const scrollYRef = useRef(0);
  // The direction this page ARRIVED with: the reset below runs once, and
  // must not re-run when the context changes to the navigation that ejects it.
  const [arrival, setArrival] = useState({ direction: historyDirection, key: locationKey });
  // True once the arrival animation has ended: the page drops its motion
  // attribute, and with it the stacking context it needed while animating.
  const [settled, setSettled] = useState(false);

  // The direction this page ARRIVED with, frozen for the attribute below. On
  // the way out `direction` is the navigation that ejects the page, and the
  // held feed's cards took that flip as a new arrival: `paper-card.css` keeps
  // them at rest under `[data-nav-direction="-1"]`, the attribute became "1"
  // in the commit that made the page `hold`, and `appear` replayed from
  // opacity 0 under an entity page still near-transparent. State, so a page
  // re-entered while leaving takes the new arrival's direction.
  const [arrivedWith, setArrivedWith] = useState(direction);
  // And whether it arrived by a STEP ALONG THE BAR, frozen the same way and
  // for the same cards. A tab is the feed the reader left, resumed on the
  // card they were on, whichever way along the bar it sits — but the bar's
  // order gave For you -1 and Following +1, so one feed came back at rest
  // and the other replayed its whole composition under a page already
  // sliding in. Measured 2026-09-17 (production build, signed in): For you
  // -> Following had the title at 0.29, the abstract at 0 and the actions at
  // 0 while the page was at 29 px, and the actions were still at 0.41 when
  // the page had settled at 300 ms; Following -> For you had every piece at
  // 1 from the first frame. `paper-card.css` reads this beside the direction.
  const [arrivedLateral, setArrivedLateral] = useState(lateral);

  // A page re-entered while it was leaving — back, then forward, before its
  // exit finished — is a new arrival: it animates in again instead of
  // snapping to rest with the `settled` of its first visit. State adjusted
  // during render, the documented way to reset state when a prop changes.
  const [wasPresent, setWasPresent] = useState(present);
  if (present !== wasPresent) {
    setWasPresent(present);
    if (present) {
      setArrival({ direction: historyDirection, key: locationKey });
      setSettled(false);
      setArrivedWith(direction);
      setArrivedLateral(lateral);
    }
  }

  const motion = present && settled ? 'rest' : pageMotionFor({ direction, lateral, present });
  const leavingOverReader = overReader && motion === 'leave';
  // The reader itself holds under the arriving page. The route behind it already
  // finished pageDim when the reader opened and would never get another animationend.
  const skipMotion = still || (destinationOverReader && motion === 'hold');

  // A cached author can mount a long list before its first paint. Keep both halves of the
  // handover on their first keyframes until that frame, including pages outside the reader.
  useLayoutEffect(() => {
    if (skipMotion || motion === 'rest') return undefined;
    const root = rootRef.current;
    const stop = startOnFirstFrame(() => root, motion);
    return () => {
      stop();
      if (root) delete root.dataset.live;
    };
  }, [motion, skipMotion]);

  // Handed to everything inside the page, so a settle in there does not animate
  // a second displacement while this one is travelling. A callback, not a flag:
  // it is asked at the moment of a commit and answers from the DOM — the
  // attribute this render wrote, and whether the animation is still running —
  // rather than from a `settled` that is one React commit behind the frame the
  // page actually stopped on. See use-page-arrival.ts for the measurement.
  const isArriving = useCallback(() => {
    const root = rootRef.current;
    if (!root || !isArrivalMotion(root.dataset.pageMotion)) return false;
    if (root.dataset.live !== root.dataset.pageMotion) return true;
    return root.getAnimations().some((animation) => animation.playState === 'running' || animation.playState === 'paused');
  }, []);
  const isLeaving = useCallback(() => isLeavingMotion(rootRef.current?.dataset.pageMotion), []);

  // A new page starts at the top, and a page come back to starts where it
  // was left. The first used to happen by accident: with the pages in
  // sequence the document emptied between exit and entrance and the scroll
  // clamped to 0. With both mounted it never empties, and an entity's scroll
  // would carry into the next. The second is `scrollMemory` above, read by
  // the entry's key. `instant`, because `html { scroll-behavior: smooth }`
  // would turn either into a visible glide.
  // An arrival seen twice is a page the Mac app kept hidden (route-pages.tsx)
  // and shows again: it goes back to where it was, whichever way it came.
  const arrivedRef = useRef<typeof arrival>(undefined);
  const readScrollKey = useEffectEvent(() => locationKey);
  useLayoutEffect(() => {
    if (!present) return;
    const shownAgain = arrivedRef.current === arrival;
    arrivedRef.current = arrival;
    if (!shownAgain && arrival.direction === 0) return;
    // A replace (such as typing a search) updates `locationKey` while keeping
    // `arrival.key`; restore under the current key when a kept page returns.
    const top = shownAgain
      ? (scrollMemory.get(readScrollKey()) ?? scrollMemory.get(arrival.key) ?? 0)
      : arrival.direction < 0 ? (scrollMemory.get(arrival.key) ?? 0) : 0;
    if (top > 0) window.scrollTo({ top, behavior: 'instant' });
    // Child layout effects can add controls such as Read more. Restore after
    // those commits, before paint, so browser anchoring cannot shift the target.
    const frame = window.requestAnimationFrame(() => window.scrollTo({ top, behavior: 'instant' }));
    return () => window.cancelAnimationFrame(frame);
  }, [arrival, present]);

  // Track the scroll only while present. A layout effect so the listener is
  // gone in the mutation phase of the commit that ejects the page — before
  // the arriving page's reset above can fire a scroll event into it.
  useLayoutEffect(() => {
    if (!present) return undefined;
    const record = () => { scrollYRef.current = window.scrollY; };
    record();
    window.addEventListener('scroll', record, { passive: true });
    return () => {
      window.removeEventListener('scroll', record);
      // A page the Mac app hides instead of unmounting never stops being present.
      rememberScroll(locationKey, scrollYRef.current);
    };
  }, [present, locationKey]);

  // Out of flow the same frame it stops being present: the stylesheet makes
  // a leaving page `position: fixed`, and this lifts it by the scroll it had,
  // so what was on screen stays on screen while it goes.
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    root.style.top = present ? '' : `${-scrollYRef.current}px`;
    if (leavingOverReader && scrollYRef.current) root.style.setProperty('--page-scroll-y', `${scrollYRef.current}px`);
    else root.style.removeProperty('--page-scroll-y');
    if (present) {
      root.style.visibility = '';
      root.style.clipPath = '';
    }
    // Filed under the entry the reader may step back to (`scrollMemory`).
    else rememberScroll(locationKey, scrollYRef.current);
  }, [present, locationKey, leavingOverReader]);

  // `safeToRemove` is a new function on every AnimatePresence render, so an
  // effect keyed on it would restart the clock on any app state change during
  // the exit; the ref keeps the latest one and the clock keys on presence.
  const safeToRemoveRef = useRef(safeToRemove);
  // And whether it is present now, for the check `handleAnimationEnd` defers to the next frame.
  const presentRef = useRef(present);
  useLayoutEffect(() => {
    safeToRemoveRef.current = safeToRemove;
    presentRef.current = present;
  });

  // Hide before paint. AnimatePresence registers the exit in its own layout
  // effect, after this child's, so release the page in the passive effect.
  useLayoutEffect(() => {
    if (present || !skipMotion) return;
    if (rootRef.current) hideLeaving(rootRef.current);
  }, [present, skipMotion]);

  // The safety clock: a background tab or a cancelled animation never fires
  // `animationend`, and a page that never hands itself back is a page
  // AnimatePresence keeps forever. Handing back is not always enough either:
  // AnimatePresence waits for EVERY registrant of the page's presence context,
  // and a motion element inside the page whose exit never settles would leave
  // this root mounted — fixed, opaque, and painting over the live page. Hidden,
  // the worst case is a page that vanishes 700ms early. Cleared if the page
  // becomes present again. Over the reader the leave only starts on its first
  // painted frame, which a long commit (the reader restored with its text)
  // delays, so the clock starts there too.
  useEffect(() => {
    if (present) return undefined;
    if (skipMotion) {
      safeToRemoveRef.current?.();
      return undefined;
    }
    const root = rootRef.current;
    let timer = 0;
    const arm = () => {
      timer = window.setTimeout(() => {
        if (root) hideLeaving(root);
        if (safeToRemoveRef.current) safeToRemoveRef.current();
      }, EXIT_SAFETY_MS);
    };
    const frame = overReader ? requestAnimationFrame(arm) : 0;
    if (!overReader) arm();
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [present, overReader, skipMotion]);

  // The cards and the hero animate too, and their `animationend` bubbles up
  // here; only the root's own counts.
  const handleAnimationEnd = useCallback((event: AnimationEvent<HTMLDivElement>) => {
    const root = rootRef.current;
    if (!root || event.target !== root) return;
    const done = () => {
      if (presentRef.current) setSettled(true);
      else {
        // Nested motion elements may keep this presence context mounted after
        // the route finishes. Hide its held frame before the arriving page
        // drops its stacking context, even if removal has to wait for them.
        hideLeaving(root);
        if (safeToRemoveRef.current) safeToRemoveRef.current();
      }
    };
    // Back during Mac exploration is one animation (page-transition.css).
    if (event.animationName === 'pageLeaveOverReader') {
      done();
      return;
    }
    // The root otherwise runs TWO animations at once: the travel, which owns the
    // clock and the tuned per-frame curve, and a shorter fade that covers or
    // uncovers early so two text pages are never both legible (page-transition.css
    // says why). The short one ends first, and acting on it would settle a page
    // still moving and hand a leaving page back halfway out. Ask the element
    // which of its own animations are still running rather than naming them:
    // a fade added later is then handled without touching this. Asked on the
    // next frame, where the style it needs is computed for painting anyway:
    // asked here, between frames, it recalculated styles of its own, 58-128 ms
    // with a long paper in the Mac app's reader.
    requestAnimationFrame(() => {
      if (!root.isConnected) return;
      if (root.getAnimations().some((animation) => animation.playState === 'running' || animation.playState === 'paused')) return;
      done();
    });
  }, []);

  // `data-nav-direction` is for the page's own content: coming back (-1) is a
  // return to something that was there, so the feed's cards resume at rest
  // instead of arriving again (paper-card.css reads this). `data-nav-lateral`
  // says the same of a step between tabs, in either direction. The leaving page
  // keeps the direction it ARRIVED with, not the one that ejects it — `arrivedWith`
  // and `arrivedLateral`, frozen above — or its own cards would read the eject
  // as a fresh arrival and replay `appear` under the page covering them. `inert` takes the
  // leaving page — two `<main>` landmarks and a duplicate heading for up to
  // 220ms otherwise — out of the accessibility tree and the tab order, the
  // way `pointer-events: none` (page-transition.css) already takes it out of
  // the pointer's. `data-over-reader` lifts a page opened from the Mac app's
  // reader over that reader while it arrives and while it leaves. Leaving, it
  // is `aria-hidden` rather than `inert`, and keeps the pointer out with a
  // sheet of its own (page-transition.css): `inert` and `pointer-events` are
  // inherited, so they restyle every element of the page in the commit that
  // restores the reader with its text, and the first frame waits for it.
  return (
    <div
      ref={rootRef}
      className="page-transition"
      data-over-reader={overReader || undefined}
      data-exploration={exploration || undefined}
      data-nav-direction={present ? direction : arrivedWith}
      data-nav-lateral={(present ? lateral : arrivedLateral) || undefined}
      data-leave-direction={present ? undefined : direction}
      data-page-motion={motion}
      inert={(!present && !leavingOverReader) || undefined}
      aria-hidden={leavingOverReader || undefined}
      onAnimationEnd={handleAnimationEnd}
    >
      <PageArrivalProvider value={isArriving}>
        <PageLeavingProvider value={isLeaving}>
          {children}
        </PageLeavingProvider>
      </PageArrivalProvider>
    </div>
  );
}
