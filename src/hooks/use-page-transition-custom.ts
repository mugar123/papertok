import { createContext, useContext, useMemo, useState } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';
import { directionForHistoryIndex } from '../utils/route-direction.ts';
import { lateralTabDirection } from '../utils/tab-direction.ts';
import { useFeedTabs } from './use-feed-tabs.ts';
import { isReaderPageRoute } from '../components/pdf/cited-paper-route.ts';
import { isDesktop } from '../services/desktop.ts';
import { SETTINGS_PAGES, settingsPageAt, settingsPageHref } from '../components/settings/settings-pages.ts';

/** The settings pages' place in the Mac app's toolbar, and the memory `lateralTabDirection` keeps for them. */
const SETTINGS_TAB_ORDER = SETTINGS_PAGES.map(settingsPageHref);
const settingsTabMemory: { index?: number; direction?: number | null } = {};

/**
 * Computed once, in `App`, and read from here by every `PageTransition`.
 *
 * It has to be exactly once. Both direction helpers keep a module-level memory
 * of the entry they last answered for, and a `Routes` carrying its own
 * `location` prop — which is how `App` renders it — gives its subtree a
 * location context of its OWN. So the outgoing page, which `AnimatePresence`
 * keeps mounted through its exit, sees the location it was rendered for rather
 * than the one being navigated to. Measured with `PageTransition`
 * calling the hook itself: on a switch from For you to Following the leaving
 * page re-rendered, asked about "/" while the memory had already moved to
 * "/following", and got -1 — dragging the shared memory back to the tab it was
 * leaving and mis-reporting `data-nav-direction` for the rest of the run. One
 * caller, one answer, handed down.
 */
const PageTransitionCustomContext = createContext<ReturnType<typeof usePageTransitionCustom>>({ direction: 0, lateral: false, historyDirection: 0, exploration: false, overReader: false });

export const PageTransitionCustomProvider = PageTransitionCustomContext.Provider;

/** What `PageTransition` reads. Never recomputes; never touches the memory. */
export function usePageTransitionCustomValue() {
  return useContext(PageTransitionCustomContext);
}

/**
 * What the route transition needs to know, for the page arriving AND the one
 * leaving.
 *
 * `App` passes this to `AnimatePresence` as well as letting `PageTransition`
 * read it, and the reason is the leaving page. `AnimatePresence` keeps the
 * previous `Routes` ELEMENT mounted while it exits — the same React element,
 * not a re-render — so the outgoing `PageTransition` never learns that the
 * navigation happened and would resolve its `exit` variant against whatever
 * `custom` it was mounted with. Measured before `App` passed this down: the
 * first tab switch after arriving at the bar still ran the 200ms hierarchy
 * exit and left in the direction it had mounted with, while the incoming page
 * correctly used the lateral one — the two halves of one handover disagreeing.
 * Every switch after that was right, which is what made it easy to miss.
 * `AnimatePresence`'s own `custom` is the supported way to hand an exiting
 * child a fresh value.
 *
 * It lives here rather than beside `PageTransition` because a component file
 * that also exports a function breaks Fast Refresh for the whole module.
 *
 * **Call this once per render pass, from `App`, and nowhere else** — see the
 * context above for what a second caller does to the shared memory.
 */
export function usePageTransitionCustom() {
  // The index distinguishes Back from Forward. An explicit push can
  // reuse the index of a desktop reader that closed on the same route.
  const historyDirection = directionForHistoryIndex(
    typeof window !== 'undefined' ? window.history.state?.idx : null,
    undefined,
    useNavigationType(),
  );
  // History cannot answer between the navbar's own tabs: every tab press is a
  // push, so the index only ever grows and both going to Following and coming
  // back from it reported 1. The bar's order is what knows which way is which;
  // `lateralTabDirection` returns null for anything that is not a tab-to-tab
  // move, and history keeps the question. The order is the bar's, the
  // reader's custom feeds included.
  const feedTabs = useFeedTabs();
  const tabOrder = useMemo(() => feedTabs.map(tab => tab.path), [feedTabs]);
  const location = useLocation();
  // Both pages use the motion of the page on top. On Back that is the
  // previous entry, even when the page being revealed is the feed.
  const overReader = isReaderPageRoute(location);
  const detail = isDesktop() && (/^\/(explorer|public\/entity|paper)\//.test(location.pathname) || overReader || location.state?.fromAgent === true);
  const [entry, setEntry] = useState({ key: location.key, detail, previousDetail: false });
  if (entry.key !== location.key) setEntry({ key: location.key, detail, previousDetail: entry.detail });
  const exploration = historyDirection === -1 ? entry.previousDetail : detail;
  // In the Mac app the settings pages are toolbar tabs too (app.tsx keys each
  // as its own route there), with a memory of their own. Both bars answer on
  // every render, so each forgets where it was when the reader leaves it.
  const feedStep = lateralTabDirection(location.pathname, undefined, tabOrder);
  const page = settingsPageAt(location.pathname);
  const settingsStep = lateralTabDirection(page ? settingsPageHref(page) : location.pathname, settingsTabMemory, isDesktop() ? SETTINGS_TAB_ORDER : []);
  // A chat link can lead to another visible feed tab. While it covers
  // the reader (and on Back), its depth takes precedence over tab order.
  const lateral = exploration ? null : feedStep ?? settingsStep;
  // An explicit still navigation suppresses motion without losing the
  // history direction used for scroll restoration.
  if (location.state?.pageMotion === 'still') return { direction: 0, lateral: false, still: true, historyDirection, overReader };
  return { direction: lateral ?? historyDirection, lateral: lateral !== null, historyDirection, exploration, overReader };
}
