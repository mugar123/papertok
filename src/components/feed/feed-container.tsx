import type { AnimationEvent, FocusEventHandler, PropsWithChildren, ReactNode, RefObject, UIEvent } from 'react';
import type { MotionProps, Variants } from 'framer-motion';
import type { ReaderMenu } from './paper-menu.tsx';
import type { Paper } from '../../models/paper.ts';

interface FeedSource {
  papers: Paper[];
  loading: boolean;
  error?: unknown;
  takeFailureReport?: () => boolean;
  hasMore?: boolean;
  /** Whether a load started. */
  loadMore?: () => boolean;
  // A source without one (the Similar layer's fixed list) gets no refresh pill.
  refresh?: () => void;
  isRefreshing?: boolean;
  onPaperViewed?: (paper: Paper) => void;
  surface?: string;
  endCard?: ReactNode;
  /** The source's own empty state; a retry button of its own takes FeedRetryRefContext. */
  emptyState?: ReactNode;
  initialLoadPending?: boolean;
  /** "Not interested" removes the paper from this source only, instead of telling the account. */
  dismissal?: { hide: (paper: Paper) => void; restore: (paper: Paper) => void; label: string; hint: string };
}
interface FeedContainerProps {
  onOpenPdf?: (paper: Paper, menu: ReaderMenu) => void;
  /** Opens the list picker; `surface` is the card's (PaperCard's `onPickList`). */
  onSaveToList?: (paper: Paper, surface?: string) => void;
  source?: FeedSource | null;
  scrollKey?: string;
  landmark?: { label: string; heading: string } | null;
  /** The navbar tab this feed is; without it, the tab its scroll key names, if any. */
  tabPath?: string;
}
import { useRef, useEffect, useContext, useEffectEvent, useLayoutEffect, useCallback, useMemo, useReducer, useState, startTransition } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { DesktopNavigationContext } from '../../context/desktop-navigation-context.ts';
import { AnimatePresence, motion } from 'framer-motion';
import { useActivePage } from '../../hooks/use-active-page.ts';
import { createPortal } from 'react-dom';
import { ToolbarSlotContext } from '../../context/contexts.ts';
import { useSimilarFeedState } from '../../hooks/use-similar-feed.ts';
import { ArrowsClockwise } from '@phosphor-icons/react/dist/csr/ArrowsClockwise';
import { Check } from '@phosphor-icons/react/dist/csr/Check';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import { Button } from '../ui/button.tsx';
import { useFeed } from '../../context/feed-context.tsx';
import { useAuth } from '../../context/auth-context.tsx';
import { toast } from 'sonner';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { desktopShortcut, platformKeys, primaryModifier } from '../../services/desktop.ts';
import { getUiErrorMessage } from '../../utils/error-messages.ts';

import useQuickSave from '../../hooks/use-quick-save.ts';
import { interactionMarksOf } from '../../utils/interaction-aliases.ts';
import useWaitFocus from '../../hooks/use-wait-focus.ts';
import { FeedRetryRefContext } from './feed-retry-context.ts';
import PaperCard from './paper-card.tsx';
import SkeletonCard from './skeleton-card.tsx';
import {
  MOUNT_WINDOW_IDLE_TIMEOUT_MS,
  MOUNT_WINDOW_RADIUS,
  MOUNT_WINDOW_RESUME_RADIUS,
  MOUNT_WINDOW_SETTLE_MS,
  growMountWindow,
  inMountWindow,
  initialMountWindow,
  mountWindowCovers,
  resumeIndex,
  windowReachingReader,
} from '../../utils/feed-mount-window.ts';
import Petri from '../onboarding/petri.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { FEED_DISPLAY_STATES, FEED_EMPTY, feedAtomVeilCopy, feedStatusText, feedTailState, firstLoadSettled, getFeedDisplayState, lastVisitNote, nextPageStatusText, showsLastVisit, refreshEndBeat, refreshStatusText, type RefreshEnd, type RefreshWatch } from '../../utils/feed-loading-state.ts';
import { feedResumeMemory, forYouScrollKey } from '../../utils/feed-resume-memory.ts';
import { SKIP_EXIT_MS, SKIP_RETURN_MS, skipExitSlot } from '../../utils/feed-skip-exit.ts';
import useMediaQuery from '../../hooks/use-media-query.ts';
import { bindFeedNavigation } from './feed-navigation.ts';
import { bindFeedWheel } from './feed-wheel.ts';
import { feedHeight } from './feed-height.ts';
import { arrowKeyMovesFeed } from '../../utils/feed-arrow-keys.ts';
import { pullStartFrom, pullTakesOver, pullProgress, pullTravelPx, pullOutcome } from '../../utils/feed-pull-to-refresh.ts';
import { feedTabPathForSurface, tabSwipeTarget } from '../../utils/feed-tab-swipe.ts';
import { useFeedTabs } from '../../hooks/use-feed-tabs.ts';
import { dismissalFor } from '../../utils/feed-dismissal.ts';
import { LONG_PRESS_MS } from './long-press.ts';
import { createNextPageSentinel, type NextPageRetries } from './next-page-sentinel.ts';
import './feed-container.css';
import { EASE_OUT, EASE_OUT_EXPO, EASE_OUT_QUAD } from '../../utils/motion-curves.ts';

// Per-surface memory of the card each feed was left on: the Siguiendo feed
// shares this container with For You and must not clobber its place. The
// paper's id is what the restore actually follows (utils/feed-mount-window.ts):
// the index is only as good as the order it was taken from, and Following's
// order can move between two visits. The memory writes through to
// sessionStorage once the scroll settles, so it outlives the reload the tab
// gives itself after a deploy (utils/feed-resume-memory.ts). FeedContext reads
// For You's place from the same memory.
const resumeMemory = feedResumeMemory;

/**
 * The card a feed opens on, and the memory row that answer came out of.
 *
 * Three places need the same answer and must not disagree: the mount
 * window's first guess, the window re-anchored when the papers arrive late,
 * and `activeIndex` before any scroll event has reported one. A window
 * anchored on card N while `activeIndex` is still 0 mounts exactly one card
 * (`MOUNT_WINDOW_RESUME_RADIUS` is 0) carrying `data-active="false"`, which
 * paints complete for a frame and then blanks and refades the whole card
 * body the moment the scroll event lands (paper-card.css).
 */
function resumeAnchor(papers: Paper[], scrollKey: string) {
  const saved = resumeMemory.get(scrollKey);
  return { saved, index: resumeIndex({ papers, savedPaperId: saved.paperId, savedIndex: saved.index }) };
}
/** A control a retry's focus can land on inside a card. */
const CARD_CONTROL = ':is(a[href], button:not(:disabled)):not([inert], [hidden], [inert] *, [hidden] *)';
/** Depth of the band under the navbar in which the mouse asks for the pill. */
const REFRESH_HOVER_BAND_PX = 120;
// How long the feed takes to dip out of sight when a refresh starts. The same
// 180ms is written in feed-container.css (`.feed-container--refreshing`); change
// both together. Everything this number is used for here is about waiting
// until the cover is actually down.
const REFRESH_DIP_MS = 180;
// The beat between "Mark as read" and the feed moving on: the menu leaves
// first (the dialog's 150ms; the phone drawer is nine tenths down by then), so
// the paper is seen bare for a moment before it goes.
const READ_ADVANCE_DELAY_MS = 240;
// How long the pull's landing pose is held (`landPull`). It only has to cover
// the frame or two React takes to give the pill `is-visible` through
// `isRefreshing`, plus the transition that takes it there; after that the
// pose is the same with the attribute and without it.
const PULL_LANDING_MS = 420;
// Lo que tarda la píldora en meterse bajo la barra (`.feed-refresh`, 280ms de
// recorrido). La cara se queda en «Actualizado» todo ese rato y sólo vuelve a
// «Actualizar» cuando ya no se la ve.
const PILL_EXIT_MS = 300;

// Whether a modal outside the feed is open, so the feed's keys stand down. A
// modal Base UI has hidden behind a newer one (`aria-hidden`) — the explorer's
// paper overlay under the Similar layer — owns no keys.
function modalOverFeed(feed: Element) {
  if (feed.closest('[inert]')) return true;
  return [...document.querySelectorAll('[aria-modal="true"]')]
    .some(modal => !modal.contains(feed) && !modal.closest('[aria-hidden="true"]'));
}
// El relevo de caras de la píldora, y una sola regla: las dos caras NO se
// leen a la vez.
//
// Se cruzaban. `AnimatePresence` en modo `sync` con las caras apiladas en la
// misma celda de rejilla, así que en mitad del cambio lo que había sobre esos
// catorce píxeles eran dos textos distintos y dos iconos distintos
// superpuestos: la misma doble exposición que la transición de página ya
// aprendió a no hacer. Ahora la que se va sube y se apaga, y la que llega
// arranca cuando aquella ya es ilegible. El retardo es algo MENOR que la
// salida a propósito: solapan los últimos 40ms, con la saliente por debajo
// del 15%, para que tampoco haya un fotograma de píldora vacía.
//
// Only the face moves when Updated arrives. The pill used to pulse on top
// of the face's spring, which marked the same moment twice.
const FACE_OUT_S = 0.14;
const FACE_IN_DELAY_S = 0.08;
function refreshFaceMotion(phase: string, reduced: boolean | null): Pick<MotionProps, 'initial' | 'animate' | 'exit'> {
  if (reduced) {
    return {
      initial: { opacity: 0 },
      animate: { opacity: 1, transition: { duration: 0.12, delay: FACE_IN_DELAY_S, ease: 'linear' } },
      exit: { opacity: 0, transition: { duration: FACE_OUT_S, ease: 'linear' } },
    };
  }
  // `transform` entero y no el atajo `y`: esto corre en el mismo instante en
  // que el feed se remonta —fotogramas de 90-173ms, medidos— y una cadena de
  // transform es lo que el compositor puede llevarse fuera del hilo. Un atajo
  // se recompone en JS en cada fotograma, que es justo lo que ahí no hay.
  // The leaving face blurs, so the few frames where both show read as one change.
  const exit = {
    opacity: 0,
    transform: 'translateY(-6px)',
    filter: 'blur(2px)',
    transition: { duration: FACE_OUT_S, ease: EASE_OUT_QUAD },
  };
  // «Actualizado» es la única que llega con muelle: es la respuesta a lo que
  // el lector pidió y se le deja aterrizar. El resorte lleva el recorrido y
  // nada más — la opacidad va en su propio reloj, más corto, para que la cara
  // sea legible antes de terminar de asentarse y el rebote no se lea como un
  // parpadeo.
  if (phase === 'done') {
    return {
      initial: { opacity: 0, transform: 'translateY(8px)' },
      animate: {
        opacity: 1,
        transform: 'translateY(0px)',
        filter: 'blur(0px)',
        transition: {
          transform: { type: 'spring', duration: 0.32, bounce: 0.2, delay: FACE_IN_DELAY_S },
          opacity: { duration: 0.16, delay: FACE_IN_DELAY_S, ease: EASE_OUT_QUAD },
        },
      },
      exit,
    };
  }
  return {
    initial: { opacity: 0, transform: 'translateY(6px)' },
    animate: {
      opacity: 1,
      transform: 'translateY(0px)',
      filter: 'blur(0px)',
      transition: { duration: 0.2, delay: FACE_IN_DELAY_S, ease: EASE_OUT_QUAD },
    },
    exit,
  };
}
const SCROLL_IDLE_DELAY_MS = 120;
const SCROLL_INTERACTION_SETTLE_MS = 220;
// Whether the veil's heading holds the focus, read as the veil's exit starts
// and as the feed's status region takes new words.
const holdsFocus = (heading: RefObject<HTMLElement | null>) => heading.current !== null && heading.current === document.activeElement;

// The `<main>` landmark is opt-in (via the `landmark` prop) rather than baked
// into every return: the Similar layer renders a feed too, and it is an
// overlay over a page, not a page of its own. Sólo lo pasa quien ES la raíz de una ruta: app.tsx
// para `/feed` y FollowingFeedPage para `/following`. Todas las ramas —feed,
// esqueleto, error, vacío y el vacío que trae la fuente— lo comparten, porque
// una pantalla sin papers sigue siendo la página y necesita su landmark y su
// encabezado igual que la que los tiene.
/**
 * How the atom gives way to the paper.
 *
 * The atom screen and the feed were two return branches of this component,
 * so React swapped one for the other in a single frame: the atom, then a
 * paper composing in, with nothing between. The screen is now a veil laid
 * over the same container the cards mount into, and it leaves as the first
 * card composes: the ground fades over 0.42 s while the atom shrinks and
 * rises out of the way and the copy settles, on the curve everything on the
 * card arrives with. Labels rather than objects on the children: inside a
 * variant tree a child animates on the parent's label, not on an object of
 * its own, so the atom's `gone` plays the frame the veil's does.
 *
 * Except while the veil's heading holds a retry's focus (useWaitFocus): a
 * fading heading is a focus no one can see, and a card under a fading veil
 * is covered, so neither can hold the focus during the cross-fade (ENG-175).
 * Then the ground and the copy stay whole while the atom leaves, the card
 * composes underneath (its arrival, --motion-base, is shorter than the
 * atom's exit), and the veil goes in the commit that moves the focus to the
 * card. AnimatePresence hands `gone` the heading's ref as `custom`.
 */
const ATOM_VEIL_VARIANTS: Variants = {
  shown: { opacity: 1 },
  gone: (heading: RefObject<HTMLElement | null>) => (holdsFocus(heading)
    ? { opacity: 1 }
    : { opacity: 0, transition: { duration: 0.42, ease: EASE_OUT_EXPO } }),
};
const LAUNCH_VEIL_VARIANTS: Variants = {
  shown: { opacity: 1 },
  gone: (heading: RefObject<HTMLElement | null>) => (holdsFocus(heading)
    ? { opacity: 1 }
    : { opacity: 0, transition: { duration: 0.3, ease: 'linear' } }),
};
const ATOM_VARIANTS = {
  shown: { opacity: 1, transform: 'translateY(0px) scale(1)' },
  gone: { opacity: 0, transform: 'translateY(-16px) scale(0.62)', transition: { duration: 0.36, ease: EASE_OUT_EXPO } },
};
const ATOM_COPY_SHOWN = { opacity: 1, transform: 'translateY(0px)' };
const ATOM_COPY_VARIANTS: Variants = {
  shown: ATOM_COPY_SHOWN,
  gone: (heading: RefObject<HTMLElement | null>) => (holdsFocus(heading)
    ? ATOM_COPY_SHOWN
    : { opacity: 0, transform: 'translateY(6px)', transition: { duration: 0.24, ease: EASE_OUT } }),
};
const ATOM_VEIL_REDUCED_VARIANTS: Variants = {
  shown: { opacity: 1 },
  gone: (heading: RefObject<HTMLElement | null>) => (holdsFocus(heading)
    ? { opacity: 1 }
    : { opacity: 0, transition: { duration: 0.12 } }),
};
// How long the status region is in the page, empty, before its first words.
const STATUS_REGION_SETTLE_MS = 300;
// The empty states fade in (`.feed-empty`). The focus entering one ends the
// fade at once, as when a retry fails again and the focus returns to Try
// again before the first paint: a fade under the focus is a ring no one can
// see (ENG-175). A finished fade stays finished while the state keeps its
// class, so the state does not fade in again when the focus leaves, which a
// `:focus-within` rule would do.
const endFade: FocusEventHandler<HTMLElement> = (event) => {
  for (const fade of event.currentTarget.getAnimations()) fade.finish();
};

// `className` porque los estados vacíos NO son `.feed-wrapper`: son
// `.feed-empty`, con su propio `margin-top: var(--nav-total)`. Envolver uno
// dentro del otro sumaría el hueco de la barra dos veces, así que el landmark
// ES el contenedor en cada rama en vez de un nivel más.
function FeedLandmark({ landmark, className = 'feed-wrapper', nodeRef, status, statusSaidBy = null, children }: PropsWithChildren<{
  landmark: FeedContainerProps['landmark'];
  className?: string;
  nodeRef?: (node: HTMLElement | null) => void;
  status?: string;
  // The heading that says `status` itself while it holds the focus: the
  // veil's, where a retry's focus waits (useWaitFocus).
  statusSaidBy?: RefObject<HTMLElement | null> | null;
}>) {
  // A live region speaks a change to its text, not the text it is inserted
  // with, and the feed's first render is often already a wait. So the region
  // goes in empty, and its first words wait until screen readers have taken
  // it in: words set in the frame after it is inserted are often not spoken.
  const statusRef = useRef<HTMLSpanElement | null>(null);
  const [regionReady, setRegionReady] = useState(false);
  useEffect(() => {
    const settle = setTimeout(() => { setRegionReady(true); }, STATUS_REGION_SETTLE_MS);
    return () => { clearTimeout(settle); };
  }, []);
  // A screen reader reads the heading the focus lands on, so words that
  // heading says when they arrive stay unsaid here: the wait is heard once
  // (ENG-177). Decided as the words change, which is the commit the focus
  // lands, and kept until they change again: the heading has said them even
  // if the focus or the veil has gone by the time the region settles.
  const saidByFocus = useEffectEvent(() => statusSaidBy !== null && holdsFocus(statusSaidBy));
  const saidRef = useRef(false);
  useEffect(() => {
    saidRef.current = saidByFocus();
  }, [status]);
  useEffect(() => {
    if (regionReady && statusRef.current) statusRef.current.textContent = saidRef.current ? '' : status ?? '';
  }, [status, regionReady]);
  const statusRegion = <span ref={statusRef} className="visually-hidden" role="status" />;
  if (!landmark) {
    return <div ref={nodeRef} className={className} onFocus={endFade}>{statusRegion}{children}</div>;
  }
  return (
    <main ref={nodeRef} className={className} aria-label={landmark.label} onFocus={endFade}>
      <h1 className="visually-hidden">{landmark.heading}</h1>
      {statusRegion}
      {children}
    </main>
  );
}

/**
 * `source` swaps WHERE the papers come from while every interaction (like,
 * save, read, view tracking) keeps flowing into the recommendation profile
 * through useFeed. Shape: { papers, loading, error, hasMore, loadMore,
 * refresh, isRefreshing, emptyState, endCard, onPaperViewed }.
 *
 * `endCard` is a node the source appends as one more snap item once the feed
 * has genuinely run out — same height, same snapping, same swipe.
 */
export default function FeedContainer({ onOpenPdf, onSaveToList, source = null, scrollKey: surfaceKey, landmark = null, tabPath: ownTabPath }: FeedContainerProps) {
  const feed = useFeed();
  const { user, loading: authLoading } = useAuth();
  // For You's place is the account's (forYouScrollKey).
  const desktopNavigation = useContext(DesktopNavigationContext);
  // In the Mac app Refresh is a button of the toolbar's for as long as this
  // feed is the page on screen; one on its way out leaves it to the next.
  const toolbarSlot = useContext(ToolbarSlotContext);
  const onScreen = useActivePage();
  const routeKey = useLocation().key;
  const scrollKey = surfaceKey ?? forYouScrollKey(user?.uid);
  const { trackEvent } = useAnalyticsConsent();
  const analyticsSurface = source?.surface || (scrollKey === 'following' ? 'following' : 'feed');
  const {
    trackPdfOpened,
    likedPaperIds, savedPaperIds, readPaperIds, interactionIdFor, toggleLike, markNotInterested, undoNotInterested, markAsRead, unmarkAsRead,
    markPaperViewed, trackViewTime, trackSkip, trackSkips: trackSkippedPapers,
  } = feed;
  const papers = source ? source.papers : feed.papers;
  const loading = source ? source.loading : feed.loading;
  const error = source ? source.error : feed.error;
  const hasMore = source ? Boolean(source.hasMore) : feed.hasMore;
  const loadMore = useMemo(
    () => (source ? (source.loadMore || (() => false)) : feed.loadMore),
    [source, feed.loadMore],
  );
  // Read off the context value so the call is not a method call on `feed` (a closure, no `this`).
  const refreshOwnFeed = feed.refreshFeed;
  const refreshFeed = useCallback((attempt?: 'manual_retry') => {
    if (source) source.refresh?.();
    else void refreshOwnFeed(attempt);
  }, [source, refreshOwnFeed]);
  const isRefreshing = source ? Boolean(source.isRefreshing) : feed.isRefreshing;
  const dismissal = useMemo(() => dismissalFor(source, {
    hide: paper => { void markNotInterested(paper); },
    restore: (paper, atIndex) => { void undoNotInterested(paper, atIndex); },
  }), [source, markNotInterested, undoNotInterested]);
  // Only the For You feed owns the context's list; Following and the Similar
  // layer render a `source` of their own and must not anchor For You's
  // re-rank on a card it does not have.
  const reportVisiblePaper = source ? null : feed.reportVisiblePaper;
  const loadingAbstractIds = source ? undefined : feed.loadingAbstractIds;
  // Only once nothing more is coming: a page still loading or still pending
  // would put the ending in front of papers the reader has not seen yet.
  const endCard = source?.endCard ?? null;
  const showEndCard = Boolean(endCard) && papers.length > 0 && !loading && !hasMore;
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');

  const handleViewTime = useCallback((paper: Paper, seconds: number, surface?: string) => {
    source?.onPaperViewed?.(paper);
    void trackViewTime(paper, seconds, surface);
  }, [source, trackViewTime]);
  const feedRef = useRef<HTMLDivElement | null>(null);
  // El scroller, además de en el ref: el oyente del hover (más abajo) tiene
  // que atarse al envoltorio VIVO, y un ref no despierta a nadie cuando
  // cambia. `feedRef` se sigue poniendo aquí porque de él leen el scroll, el
  // resume, el tirón y el salto del refresco, que corren con el nodo ya
  // montado y no necesitan enterarse de nada.
  const [feedNode, setFeedNode] = useState<HTMLDivElement | null>(null);
  const [swipeNode, setSwipeNode] = useState<HTMLElement | null>(null);
  const attachFeed = useCallback((node: HTMLDivElement | null) => {
    feedRef.current = node;
    setFeedNode(node);
  }, []);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const nextPageRetriesRef = useRef<NextPageRetries>({ failedAt: null, used: 0 });
  // Whether the next page on its way is an automatic retry of a failed one, so
  // the tail's status keeps the failure's words (nextPageStatusText). Kept as
  // state because the status reads it while rendering.
  const [nextPageRetrying, setNextPageRetrying] = useState(false);
  // Whether the reader asked again with the tail's Try again under the last
  // visit's cards, so that attempt's failure is spoken (nextPageStatusText).
  const [askedUnderLastVisit, setAskedUnderLastVisit] = useState(false);
  // The card currently snapped into view, derived in handleScroll from the
  // same scrollTop/clientHeight math the keyboard-nav effect below already
  // uses. It tracks the scroll position on every scroll, and the mount
  // window grows toward it (`windowReachingReader`). But the mount window can
  // trail it and briefly leave zero cards active, not the wrong one: right
  // after a resume the window is exactly the one card resumed onto
  // (`MOUNT_WINDOW_RESUME_RADIUS` is 0), and right after any mount the
  // first idle growth waits out `MOUNT_WINDOW_SETTLE_MS` (feed-mount-window.ts).
  // A swipe that outruns the window in that stretch — one ordinary swipe
  // suffices on resume — sets activeIndex to a card still rendered as a
  // `.feed-snap-item--pending` placeholder. It self-heals there: nothing
  // resets activeIndex in between, so the window still reaches the target
  // card once it grows.
  // Seeded from the same anchor the mount window uses, never from a bare 0:
  // a resumed feed mounts card N and nothing else, and a 0 here would hand
  // that card `data-active="false"` for the first painted frame — complete,
  // then blanked and refaded over 280ms plus 175ms of stagger the instant
  // the scroll event corrected it. The restore effect below re-seeds it for
  // the other resume shape, a reload whose papers had not arrived yet.
  const [activeIndex, setActiveIndex] = useState(() => resumeAnchor(papers, scrollKey).index);
  // One gesture's worth of state. `phase` is 'idle' until a touch lands
  // somewhere a pull may begin, 'pending' until its first move says which
  // way it is going, and 'owning' once it is ours — from there the feed is
  // stopped from scrolling under it.
  const pullRef = useRef({ phase: 'idle', startY: 0, startX: 0, startedAt: 0 });
  // The touch listeners are attached once per scroller, not per render, so
  // what they need from the render lives here instead of in their closure.
  const pullDepsRef = useRef({ refresh: refreshFeed, isRefreshing });
  const pullLandingTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshPillRef = useRef<HTMLButtonElement | null>(null);
  // Whether the scroll back to the top is still owed (see the effect below).
  const refreshJumpOwedRef = useRef(false);
  // Desktop: the pill lives hidden under the navbar and shows while the mouse
  // is in the band beneath it. Touch: it shows as the pull progresses.
  const [refreshPillHover, setRefreshPillHover] = useState(false);
  // True until the pointer leaves the hover band once. Stops the pill from
  // flashing when the feed returns under a cursor that never left the band.
  const refreshHoverLockedRef = useRef(true);
  // The beat of the refresh that just ended, while it lasts.
  const [refreshEnd, setRefreshEnd] = useState<RefreshEnd | null>(null);
  const refreshStatus = refreshStatusText({ isRefreshing, end: refreshEnd, hasPapers: papers.length > 0 });
  // La píldora se va SIEMPRE diciendo «Actualizado».
  //
  // Al terminar el beat, la cara volvía al verbo. Ese cruce no informa de
  // nada — no ha pasado nada entre uno y otro — y no tenía dónde ocurrir sin
  // que se viera: con el dedo la píldora se esconde en cuanto el beat acaba,
  // así que el texto cambiaba mientras se marchaba; con el ratón quieto en la
  // franja cambiaba delante del lector, que veía deshacerse la respuesta a lo
  // que acababa de pedir. Ahora la cara se queda puesta hasta que la píldora
  // está fuera de vista y vuelve al verbo debajo de la barra: la próxima vez
  // que asome ya viene ofreciéndose.
  // The same hold keeps "Not updated" on the face after a refresh that failed.
  const [heldEnd, setHeldEnd] = useState<RefreshEnd | null>(null);
  // Si el botón tiene el foco de teclado, el CSS lo saca (`:focus-visible`)
  // sin pasar por el estado — así que la cola tiene que contar con él o la
  // cara volvería al verbo delante de quien refrescó con el teclado.
  // `:focus-visible` y no `:focus` a secas: un clic con el ratón también deja
  // el botón enfocado, y eso dejaría «Actualizado» clavado para siempre.
  const [refreshPillFocused, setRefreshPillFocused] = useState(false);
  const refreshWatchRef = useRef<RefreshWatch>('idle');
  const refreshBeatTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [showLoader, setShowLoader] = useState(false);
  const [initialFeedReady, setInitialFeedReady] = useState(false);
  // The cards mounted right now: a window around the card this feed was left
  // on, grown outwards in idle chunks until it covers every paper. Mounting
  // the whole feed in the same commit as the tab switch was what blocked the
  // main thread for ~200 ms at a time and froze the transition.
  // Read by the scroll handler, which must not be re-created on every
  // papers change; refreshed after each commit, which is before any scroll.
  const papersRef = useRef(papers);
  useEffect(() => { papersRef.current = papers; }, [papers]);
  const [mountWindow, setMountWindow] = useState(
    () => {
      const { saved, index } = resumeAnchor(papers, scrollKey);
      return initialMountWindow({
        total: papers.length,
        anchorIndex: index,
        radius: saved.paperId ? MOUNT_WINDOW_RESUME_RADIUS : MOUNT_WINDOW_RADIUS,
      });
    },
  );
  // A refresh replaces a whole batch. On Mac, keep the visible card until
  // the jump to the top, then grow the new batch in idle time as on entry.
  const refreshingDesktop = Boolean(desktopNavigation) && isRefreshing;
  if (refreshingDesktop && (mountWindow.lo > 0 || mountWindow.hi > MOUNT_WINDOW_RADIUS + 1)) {
    setMountWindow(initialMountWindow({ total: papers.length }));
  }
  // When this container mounted: the first growth of the window waits out the
  // page transition from here (feed-mount-window.ts says why). Stamped in an
  // effect, not during render — the clock is not a pure read — so `null`
  // means "this commit".
  const mountedAtRef = useRef<number | null>(null);
  useEffect(() => {
    mountedAtRef.current = performance.now();
  }, []);
  // Papers that arrive after the first render (a first load, a source that
  // answers late) find an empty window: derive one anchored on the resumed
  // card, or it would grow from the top and leave that card a blank slot
  // until it got there. Derived, not set in an effect, so the first paint
  // with papers already has the right cards in it.
  const anchoredWindow = useMemo(() => {
    if (mountWindow.hi !== 0) return windowReachingReader(mountWindow, activeIndex, papers.length);
    if (papers.length === 0) return mountWindow;
    const { saved, index } = resumeAnchor(papers, scrollKey);
    return initialMountWindow({
      total: papers.length,
      anchorIndex: index,
      radius: saved.paperId ? MOUNT_WINDOW_RESUME_RADIUS : MOUNT_WINDOW_RADIUS,
    });
  }, [mountWindow, papers, scrollKey, activeIndex]);
  useEffect(() => {
    if (refreshingDesktop || mountWindowCovers(anchoredWindow, papers.length)) return undefined;
    // `requestIdleCallback` where it exists, so a chunk never lands inside a
    // frame the transition or a scroll needs; a short timeout elsewhere. The
    // idle wait itself starts once the page transition has had its time: a
    // chunk scheduled straight after mount ran inside the entrance (idle, as
    // the browser saw it) and froze it for the length of the task.
    const schedule = typeof window.requestIdleCallback === 'function'
      ? (fn: () => void) => window.requestIdleCallback(fn, { timeout: MOUNT_WINDOW_IDLE_TIMEOUT_MS })
      : (fn: () => void) => setTimeout(fn, 32);
    const cancel = typeof window.cancelIdleCallback === 'function'
      ? (id: number) => window.cancelIdleCallback(id)
      : (id: number) => clearTimeout(id);
    const sinceMount = mountedAtRef.current === null ? 0 : performance.now() - mountedAtRef.current;
    let handle: number | null = null;
    let retry: number | null = null;
    // Not while the feed is moving. The main thread is idle for exactly as
    // long as the compositor is running the snap to the next card, so an
    // idle chunk armed by a page arriving mid-swipe mounted two cards inside
    // the animation (measured 2026-09-22: 125-150 ms commits at 4x CPU, on
    // the frames the snap was landing). `feed-container--scrolling` is the
    // scroll handler's own signal; it clears SCROLL_IDLE_DELAY_MS after the
    // last scroll event, which is when the chunk is asked for again.
    const grow = () => {
      handle = null;
      if (feedRef.current?.classList.contains('feed-container--scrolling')) {
        retry = setTimeout(() => { handle = schedule(grow); }, SCROLL_IDLE_DELAY_MS);
        return;
      }
      // Offscreen cards yield to input and navigation while React prepares them.
      startTransition(() => setMountWindow(growMountWindow(anchoredWindow, papers.length)));
    };
    const timer = setTimeout(() => {
      handle = schedule(grow);
    }, Math.max(0, MOUNT_WINDOW_SETTLE_MS - sinceMount));
    return () => {
      clearTimeout(timer);
      clearTimeout(retry!);
      if (handle !== null) cancel(handle);
    };
  }, [anchoredWindow, papers.length, refreshingDesktop]);
  const initialLoadStartedRef = useRef(false);
  const scrollIdleTimerRef = useRef<number | null>(null);
  const skipFlushTimerRef = useRef<number | null>(null);
  // Each skipped paper with the surface of the card it was skipped on: a For
  // You card's or a paper opened from its Connections.
  const pendingSkippedPapersRef = useRef(new Map<string, { paper: Paper; surface?: string }>());
  // The card on its way out of the feed, and the removal waiting for it to
  // get there. Only ever one: a second skip lands the first one first.
  const [skipExit, setSkipExit] = useState<ReturnType<typeof skipExitSlot>>(null);
  const skipExitRef = useRef<(NonNullable<ReturnType<typeof skipExitSlot>> & { commit: () => void }) | null>(null);
  const skipExitTimerRef = useRef<number | null>(null);
  // The paper an Undo brought back: pinned over the slot it returns to while
  // it travels in (`landed` false), at rest in flow afterwards. The ref holds
  // the one in flight; the scroll position to hold when it lands is its own.
  const [returning, setReturning] = useState<{ id: string; height: number; landed: boolean } | null>(null);
  const returningRef = useRef<{ id: string; height: number; landed: boolean } | null>(null);
  const returnLandingTopRef = useRef<number | null>(null);
  const readAdvanceTimerRef = useRef<number | null>(null);
  const getInteractionState = useCallback((paper: Paper) => interactionMarksOf(
    paper, { liked: likedPaperIds, saved: savedPaperIds, read: readPaperIds }, interactionIdFor,
  ), [interactionIdFor, likedPaperIds, readPaperIds, savedPaperIds]);

  const flushPendingSkips = useCallback(() => {
    const skipped = Array.from(pendingSkippedPapersRef.current.values());
    pendingSkippedPapersRef.current.clear();
    if (skipped.length === 0) return;

    if (trackSkippedPapers) {
      for (const surface of new Set(skipped.map(entry => entry.surface))) {
        void trackSkippedPapers(skipped.filter(entry => entry.surface === surface).map(entry => entry.paper), surface);
      }
      return;
    }
    skipped.forEach(({ paper, surface }) => void trackSkip(paper, surface));
  }, [trackSkip, trackSkippedPapers]);

  const schedulePendingSkipFlush = useCallback(() => {
    if (skipFlushTimerRef.current) clearTimeout(skipFlushTimerRef.current);
    skipFlushTimerRef.current = setTimeout(flushPendingSkips, SCROLL_INTERACTION_SETTLE_MS);
  }, [flushPendingSkips]);

  // Lands the pending removal, whether the exit finished, was cut short by
  // another skip, or never ran at all. Idempotent: the animation and the
  // clock both call it, and whichever arrives second finds nothing to do.
  const flushSkipExit = useCallback(() => {
    const pending = skipExitRef.current;
    if (!pending) return;
    skipExitRef.current = null;
    if (skipExitTimerRef.current) clearTimeout(skipExitTimerRef.current);
    skipExitTimerRef.current = null;
    setSkipExit(null);
    pending.commit();
  }, []);

  // Runs the card out of the feed, then removes it. `commit` is the removal
  // itself — it differs by surface, and by whether there is a session — so
  // this only owns the going.
  const beginSkipExit = useCallback((paperId: string, commit: () => void) => {
    flushSkipExit();
    const slot = skipExitSlot({
      papers: papersRef.current,
      paperId,
      cardHeight: feedRef.current ? feedHeight(feedRef.current) : 0,
    });
    // Nothing to animate — a card the list does not have, or a container that
    // has not been measured. The skip still happens, at once, as it always did.
    if (!slot) {
      commit();
      return;
    }
    skipExitRef.current = { ...slot, commit };
    setSkipExit(slot);
    // The clock is the backstop, not the mechanism: `animationend` normally
    // gets there first. Without it, an exit that never runs — a rule that
    // turns the animation off, a browser that skips it — would strand the
    // card in the feed with the skip never recorded.
    skipExitTimerRef.current = setTimeout(flushSkipExit, SKIP_EXIT_MS + 120);
  }, [flushSkipExit]);

  const handleSkipExitEnd = useCallback((event: AnimationEvent) => {
    // The card is full of animations of its own and they all bubble to here,
    // so the exit has to name itself. Both halves of it start with this.
    if (!String(event.animationName).startsWith('feedSkipExit')) return;
    flushSkipExit();
  }, [flushSkipExit]);

  // The paper joins the flow where it was pinned. If the reader is on that
  // slot, the scroller would stay snapped to the card the paper covered,
  // which is about to move one slot down, and carry the reader with it; the
  // slot is held instead, in the commit that lands the paper, before paint.
  const landReturn = useCallback(() => {
    const current = returningRef.current;
    if (!current) return;
    returningRef.current = null;
    const container = feedRef.current;
    const index = papersRef.current.findIndex(item => item.id === current.id);
    if (container && index >= 0 && Math.round(container.scrollTop / current.height) === index) {
      returnLandingTopRef.current = index * current.height;
    }
    setReturning({ ...current, landed: true });
  }, []);
  useLayoutEffect(() => {
    const top = returnLandingTopRef.current;
    returnLandingTopRef.current = null;
    if (top !== null && feedRef.current) feedRef.current.scrollTop = top;
  }, [returning]);
  // `animationend` lands the paper; this clock is only for a travel that
  // never runs. It starts with the commit that pins the card, not on the Undo
  // press — mounting the card back takes frames of its own (about 300ms in
  // dev) — and it is wide, because landing early is what shows: a clock
  // started on the press landed the card 74px short of its place, a jump,
  // and in a browser that transitions `.pc`'s transform out of an interrupted
  // animation, a lurch to the right and back. Landing late shows nothing:
  // the pinned card is already exactly where it lands.
  useEffect(() => {
    if (!returning || returning.landed) return undefined;
    const timer = setTimeout(landReturn, SKIP_RETURN_MS + 600);
    return () => clearTimeout(timer);
  }, [landReturn, returning]);

  const handleReturnEnd = useCallback((event: AnimationEvent) => {
    // Named like the exit: the card's own animations bubble here too.
    if (String(event.animationName).startsWith('feedSkipReturn')) landReturn();
  }, [landReturn]);

  // Undo brings the paper back the way the exit took it, reversed: out of
  // flow, pinned over the card the reader is on, and in from the right. The
  // card is opaque, so it covers that card as it travels; only when it lands
  // does it join the flow, and the card it covered moves one slot down
  // unseen. Put back in flow at once, the paper pushed that card away in one
  // frame and slid in over an empty background (measured 2026-10-21).
  // An exit still running when Undo arrives has not reached
  // the dismissal yet: dropping it is the whole undo.
  const handleUndoNotInterested = useCallback((paper: Paper) => {
    const container = feedRef.current;
    const height = container ? feedHeight(container) : 0;
    // The toast outlives the page: with the feed gone (or not yet measured)
    // there is nothing to animate, and the mark is still taken back.
    if (!container || height <= 0) {
      dismissal.restore(paper, null);
      return;
    }
    landReturn();
    returningRef.current = { id: paper.id, height, landed: false };
    setReturning(returningRef.current);
    if (skipExitRef.current?.id === paper.id) {
      clearTimeout(skipExitTimerRef.current!);
      skipExitRef.current = null;
      skipExitTimerRef.current = null;
      setSkipExit(null);
      return;
    }
    dismissal.restore(paper, source ? null : Math.round(container.scrollTop / height));
  }, [landReturn, source, dismissal]);

  const handleNotInterested = useCallback((paper: Paper) => {
    beginSkipExit(paper?.id, () => { dismissal.hide(paper); });
    toast(dismissal.label, {
      action: { label: 'Undo', onClick: () => handleUndoNotInterested(paper) },
    });
  }, [beginSkipExit, handleUndoNotInterested, dismissal]);

  const handleSkip = useCallback((paper: Paper, surface?: string) => {
    source?.onPaperViewed?.(paper);
    if (!paper?.id) return;
    pendingSkippedPapersRef.current.set(paper.id, { paper, surface });
    schedulePendingSkipFlush();
  }, [schedulePendingSkipFlush, source]);

  // Restore scroll position instantly before browser paints. Must run only once
  // per mount: re-assigning scrollTop on later papers.length changes (infinite
  // scroll appends) cancels any in-flight momentum and makes scrolling stutter.
  const restoreAttemptedRef = useRef(false);
  useLayoutEffect(() => {
    if (restoreAttemptedRef.current || papers.length === 0) return;
    restoreAttemptedRef.current = true;
    // The paper the reader was on, wherever it is in this order. Reported to
    // the context here, not left to the scroll event the programmatic
    // scrollTop fires later: the profile load's re-rank must find the anchor
    // already set.
    const { saved, index } = resumeAnchor(papers, scrollKey);
    reportVisiblePaper?.(papers[index]?.id ?? null);
    // The other resume shape: a reload restores its place before the papers
    // have arrived, so the seed above could only answer 0. This runs in a
    // layout effect, so React flushes the re-render BEFORE the browser
    // paints and the resumed card still never shows a frame at rest.
    setActiveIndex(index);
    // A place restored from storage after a reload has an index and no pixel
    // offset; either says there is somewhere to go back to.
    if (feedRef.current && (saved.scrollTop > 0 || saved.index > 0)) {
      const el = feedRef.current;
      const prevBehavior = el.style.scrollBehavior;
      el.style.scrollBehavior = 'auto'; // Force instant jump
      // Each snap item is one container height tall, so the card's index is
      // its offset; the raw offset only stands in when the height is unknown.
      const height = feedHeight(el);
      el.scrollTop = height > 0 ? index * height : saved.scrollTop;

      requestAnimationFrame(() => {
        el.style.scrollBehavior = prevBehavior;
      });
    }
    // A reload before the first scroll must resume this card, including index
    // zero. A new webview has no session place and can skip its viewed cards.
    resumeMemory.remember(scrollKey, {
      scrollTop: feedRef.current?.scrollTop ?? saved.scrollTop,
      index,
      paperId: papers[index]?.id ?? null,
    });
    resumeMemory.persist(scrollKey);
  }, [papers, reportVisiblePaper, scrollKey]);

  const hasPapers = papers.length > 0;
  useEffect(() => {
    if (!desktopNavigation || !feedNode || !hasPapers) return;
    const visible = () => papersRef.current[Math.round(feedNode.scrollTop / feedHeight(feedNode))]?.id;
    return desktopNavigation.feed(scrollKey, {
      route: routeKey,
      similar: analyticsSurface === 'similar',
      visible,
      find: id => papersRef.current.findIndex(paper => paper.id === id),
      scroll: at => {
        const top = at * feedHeight(feedNode);
        if (Math.abs(feedNode.scrollTop - top) > 1) feedNode.scrollTo({ top, behavior: 'instant' });
      },
    });
  }, [analyticsSurface, desktopNavigation, feedNode, hasPapers, routeKey, scrollKey]);

  useEffect(() => {
    if (loading) initialLoadStartedRef.current = true;
    if (firstLoadSettled({ hasPapers: papers.length > 0, loadStarted: initialLoadStartedRef.current, loading, error })) {
      setInitialFeedReady(true);
    }
  }, [error, loading, papers.length]);

  // The main feed's failed reset waits for its automatic retry under the wait
  // it was in, the first one or an emptied feed's (ENG-116).
  const autoRetryPending = !source && feed.autoRetryPending;
  const tail = feedTailState({ loading, hasMore, error, hasPapers: papers.length > 0, autoRetryPending, resetFailed: !source && feed.resetFailed });

  // Only show the atom loader if loading takes more than 1.5s. A failed load
  // waiting for its automatic retry is already under the atom veil, which
  // stays up through the retry instead of dropping to the skeleton.
  useEffect(() => {
    if (papers.length === 0 && autoRetryPending) {
      const keepTimer = setTimeout(() => setShowLoader(true), 0);
      return () => clearTimeout(keepTimer);
    }
    if (papers.length === 0 && loading && !error) {
      const timer = setTimeout(() => setShowLoader(true), 1500);
      return () => clearTimeout(timer);
    }
    const hideTimer = setTimeout(() => setShowLoader(false), 0);
    return () => clearTimeout(hideTimer);
  }, [autoRetryPending, papers.length, loading, error]);

  // Back to the top on a manual refresh — behind the cover, not in front of
  // it. It used to scroll smoothly the moment the refresh started, which from
  // the seventh card is seven viewport-heights of papers streaming past while
  // the reader waits for different ones: a long second movement to read, on
  // top of the one the veil is already making. Now it is a jump, taken once
  // the veil is down, where there is nothing to see. Waiting matters — at
  // frame 0 the fade has not started and the jump would be in the clear.
  useEffect(() => {
    if (!isRefreshing) {
      // A refresh off a warm cache can land before the veil is all the way
      // down, and the jump is still owed: take it here, with what cover there
      // is, rather than let the cleanup swallow it and leave the reader on
      // the card they asked to be refreshed away from. Unmount never reaches
      // this branch, so leaving the feed never scrolls it.
      if (refreshJumpOwedRef.current) {
        refreshJumpOwedRef.current = false;
        feedRef.current?.scrollTo({ top: 0, behavior: 'auto' });
      }
      return undefined;
    }
    refreshJumpOwedRef.current = true;
    const t = setTimeout(() => {
      refreshJumpOwedRef.current = false;
      feedRef.current?.scrollTo({ top: 0, behavior: 'auto' });
    }, REFRESH_DIP_MS);
    return () => clearTimeout(t);
  }, [isRefreshing]);

  useEffect(() => {
    return () => {
      if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
      if (skipFlushTimerRef.current) clearTimeout(skipFlushTimerRef.current);
      // Leaving the feed while a card is still on its way out: the skip is
      // the reader's, not the animation's, so it lands anyway.
      flushSkipExit();
      // Leaving mid-settle (a tab switch right after a fling) must not lose
      // the place the settle timer was about to write.
      resumeMemory.persist(scrollKey);
    };
  }, [scrollKey, flushSkipExit]);

  // Infinite scroll: observe sentinel element. After a failed page the
  // sentinel waits for the reader or a pause (next-page-sentinel.ts).
  useEffect(() => {
    const root = feedRef.current;
    if (!sentinelRef.current || !root) return;

    const next: (attempt?: 'automatic_retry') => boolean = loadMore;
    const sentinel = createNextPageSentinel({
      failed: Boolean(error), hasMore, loading, retries: nextPageRetriesRef.current, page: document,
      loadMore: attempt => {
        const started = next(attempt);
        if (started) setNextPageRetrying(attempt === 'automatic_retry');
        return started;
      },
    });
    const observer = new IntersectionObserver(
      (entries) => sentinel.report(entries[0].isIntersecting),
      {
        root,
        // Two full cards of runway ahead of the 100%-tall tail slot (so 300%
        // below the viewport bottom): loadPapers' next-page main request waits
        // up to 10 s when the Worker's 60 s auth cache or ranking cache is cold,
        // and starting two cards before the tail keeps normal scrolling ahead
        // of it. If a fast scroll still reaches the tail, the tail slot waits
        // cleanly instead of cutting off at 3.5 s.
        rootMargin: '0px 0px 300% 0px',
        threshold: 0,
      }
    );

    observer.observe(sentinelRef.current);
    return () => {
      observer.disconnect();
      sentinel.stop();
    };
  }, [error, hasMore, loading, loadMore]);

  const navigationRef = useRef<ReturnType<typeof bindFeedNavigation> | null>(null);
  useLayoutEffect(() => {
    if (!desktopNavigation || !feedNode) return;
    const wheel = bindFeedWheel(feedNode, () => navigationRef.current?.settle());
    const navigation = bindFeedNavigation(feedNode, () => clearTimeout(readAdvanceTimerRef.current!), wheel);
    navigationRef.current = navigation;
    return () => {
      wheel.disconnect();
      navigation.disconnect();
      navigationRef.current = null;
    };
  }, [desktopNavigation, feedNode]);

  const scrollToCard = useCallback((container: HTMLElement, index: number) => {
    if (container !== feedRef.current) return;
    if (navigationRef.current) return navigationRef.current.move(index, prefersReducedMotion);
    container.scrollTo({ top: index * feedHeight(container), behavior: prefersReducedMotion ? 'instant' : 'smooth' });
  }, [prefersReducedMotion]);

  useEffect(() => {
    if (!feedNode) return undefined;
    const moved = () => { feedNode.dataset.moved = ''; };
    feedNode.addEventListener('scroll', moved, { once: true, passive: true });
    return () => feedNode.removeEventListener('scroll', moved);
  }, [feedNode]);

  // Implement keyboard arrow navigation on desktop
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const container = feedRef.current;
      if (!container || (desktopNavigation && (e.defaultPrevented || !onScreen || isRefreshing))) return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const activeTarget = e.target instanceof Element ? e.target : null;
        // An expanded abstract keeps the arrows while focused, just as it
        // keeps the wheel. A panel on a card already left must not trap them.
        if (desktopNavigation && activeTarget?.closest('.pc--visible .pc-abstract--open')) return;
        if (!arrowKeyMovesFeed({ target: activeTarget, key: e.key, feed: container }) || modalOverFeed(container)) return;

        e.preventDefault();
        const direction = e.key === 'ArrowDown' ? 1 : -1;
        const itemCount = papers.length + (loading || tail === 'failed' ? 1 : 0) + (showEndCard ? 1 : 0);
        if (navigationRef.current) return navigationRef.current.step(direction, e.repeat, itemCount, prefersReducedMotion);
        const height = feedHeight(container);
        if (!height) return;
        const current = Math.round(container.scrollTop / height);
        const nextIndex = current + direction;
        if (nextIndex >= 0 && nextIndex < itemCount) scrollToCard(container, nextIndex);
      }
    };

    // Base UI stops arrow keys at the edge of a dialog (its popup's
    // `COMPOSITE_KEYS`), so a feed inside one — the Similar layer — listens on
    // that dialog. The page's own feed listens on the window.
    const dialog = feedNode?.closest<HTMLElement>('[role="dialog"]');
    if (dialog) {
      dialog.addEventListener('keydown', handleKeyDown);
      return () => dialog.removeEventListener('keydown', handleKeyDown);
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [desktopNavigation, onScreen, isRefreshing, papers.length, loading, tail, showEndCard, feedNode, scrollToCard, prefersReducedMotion]);

  const handleRetry = useCallback(() => {
    refreshFeed('manual_retry');
  }, [refreshFeed]);
  // While its refresh runs the pill is `aria-disabled`, not `disabled`, which
  // would drop its keyboard focus to the page (ENG-178), so a press is
  // ignored here instead.
  const handleRefreshPill = useCallback(() => {
    if (isRefreshing) return;
    refreshFeed();
  }, [isRefreshing, refreshFeed]);

  const hasRefresh = papers.length > 0 && (!source || Boolean(source.refresh));
  // ⌘R, Safari's Reload, presses the Mac toolbar's Refresh, and only while
  // that button is there to see: not while Similar papers covers the feed (the
  // toolbar then offers Return to feed), a modal is open or a menu or popup
  // has focus, whose card the new papers would pull from under it.
  const similarOpen = Boolean(useSimilarFeedState()?.similar);
  const refreshShortcut = Boolean(toolbarSlot) && onScreen && hasRefresh && !similarOpen;
  const pressRefreshShortcut = useEffectEvent(() => handleRefreshPill());
  useEffect(() => {
    if (!refreshShortcut) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (!primaryModifier(event) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'r') return;
      const feed = feedRef.current;
      if (event.defaultPrevented || !feed || modalOverFeed(feed) || document.activeElement?.closest('[role="menu"], [role="dialog"], [role="alertdialog"]')) return;
      event.preventDefault();
      if (!event.repeat) pressRefreshShortcut();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [refreshShortcut]);

  // The pull's progress goes to the WRAPPER, not to the pill: the papers
  // follow the finger too, and the wrapper is the one ancestor both they and
  // the pill hang off. Written to the element, so a drag never re-renders.
  // A data attribute, not a class: `className` on `.feed-wrapper` is a JSX
  // literal that React rewrites on every commit, and the commit that starts
  // the refresh lands on the very frame the finger lets go. `setAttribute`
  // rather than `dataset.x =`, which the lint reads as mutating a ref value.
  const setPull = useCallback((progress: number, travelPx = 0) => {
    const wrapper = feedRef.current?.parentElement;
    if (!wrapper) return;
    wrapper.style.setProperty('--pull', String(progress));
    wrapper.style.setProperty('--pull-y', `${travelPx.toFixed(1)}px`);
    wrapper.setAttribute('data-pull', progress > 0 ? 'pulling' : '');
  }, []);

  // A pull that refreshes does not let go: it lands. Resetting to zero would
  // leave the pill with no state for the frame or two before React gives it
  // `is-visible`, and with no state its transition is the one that LEAVES —
  // a half-shown pill, a retreat and a jump back, all inside 100ms. The
  // landing pose is the working pose letter for letter, so when React
  // arrives there is nothing to correct; and the papers sink on the veil's
  // clock instead of springing back, so thumb to veil reads as one movement.
  const landPull = useCallback(() => {
    const wrapper = feedRef.current?.parentElement;
    if (!wrapper) return;
    wrapper.style.setProperty('--pull', '1');
    wrapper.style.setProperty('--pull-y', '0px');
    wrapper.setAttribute('data-pull', 'landing');
    clearTimeout(pullLandingTimerRef.current);
    pullLandingTimerRef.current = setTimeout(() => {
      if (wrapper.getAttribute('data-pull') === 'landing') wrapper.setAttribute('data-pull', '');
    }, PULL_LANDING_MS);
  }, []);
  useEffect(() => () => clearTimeout(pullLandingTimerRef.current), []);
  useEffect(() => {
    pullDepsRef.current = { refresh: refreshFeed, isRefreshing };
  });


  // Fine pointer only: a touch also fires a synthetic mousemove where it
  // landed, and a tap on the card's top edge is not a request for the pill.
  // Listened for on the wrapper — the parent of both the scroller and the
  // pill — never on the scroller itself: the pill is the scroller's sibling,
  // so with the listener there, the cursor reaching the pill was a
  // `mouseleave` for the scroller, the pill hid, the cursor was back over
  // the scroller, the pill showed… a blink for as long as the mouse stayed.
  //
  // Hover starts locked. Coming back from a topic/author/project remounts
  // the feed under a cursor that never left the band; closing the save sheet
  // is the same. The first mousemove would flash the pill. Stay hidden until
  // the pointer leaves the band once; after that, hover works as before.
  // A pointerdown outside the wrapper (sheet, modal, navbar) re-locks.
  const handleMouseMove = useCallback((e: MouseEvent, wrapper: HTMLElement) => {
    if (!window.matchMedia('(pointer: fine)').matches) return;
    const inBand = e.clientY - wrapper.getBoundingClientRect().top < REFRESH_HOVER_BAND_PX;
    if (refreshHoverLockedRef.current) {
      if (inBand) {
        setRefreshPillHover((prev) => (prev ? false : prev));
        return;
      }
      refreshHoverLockedRef.current = false;
    }
    setRefreshPillHover((prev) => (prev === inBand ? prev : inBand));
  }, []);
  // Enganchado al NODO, no a una lectura del ref en el primer commit. Las dos
  // dependencias de antes —`handleMouseMove` y `publicMode`— eran estables, así
  // que el efecto corría una sola vez por montaje; y el scroller sólo existe en
  // la rama del feed, de modo que un montaje que empezara en el esqueleto leía
  // el ref en null, salía por la puerta de arriba y no volvía a correr cuando
  // llegaban los papers. El feed de invitado no declara `initialLoadPending`:
  // cargar sin papers lo lleva siempre al esqueleto, y en esa carga la franja
  // no ofrecía la píldora nunca. Medido el 12-09: 37 mousemove llegaban al
  // envoltorio y CDP no le veía un solo oyente.
  useEffect(() => {
    const wrapper = feedNode?.parentElement;
    if (!wrapper) return undefined;
    const onMove = (e: MouseEvent) => handleMouseMove(e, wrapper);
    const onLeave = () => {
      refreshHoverLockedRef.current = true;
      setRefreshPillHover(false);
    };
    const onPointerDownCapture = (event: PointerEvent) => {
      const t = event.target;
      if (!(t instanceof Element)) return;
      if (wrapper.contains(t)) return;
      refreshHoverLockedRef.current = true;
      setRefreshPillHover(false);
    };
    wrapper.addEventListener('mousemove', onMove, { passive: true });
    wrapper.addEventListener('mouseleave', onLeave);
    document.addEventListener('pointerdown', onPointerDownCapture, true);
    return () => {
      wrapper.removeEventListener('mousemove', onMove);
      wrapper.removeEventListener('mouseleave', onLeave);
      document.removeEventListener('pointerdown', onPointerDownCapture, true);
    };
  }, [feedNode, handleMouseMove]);

  // A short beat once a refresh ends, before the pill hides again: Updated,
  // or Not updated after a refresh that failed over the cards (ENG-176).
  // Long enough for the face crossfade to enter, hold, and leave — 600ms
  // clipped the Updated → Refresh exit mid-fade. While a new refresh runs,
  // `refreshPhase` already prefers refreshing over a beat, so a beat still
  // running is replaced when that refresh ends, not when it starts. The error
  // is read as the refresh's own load ends, not followed: a next page that
  // fails under the spinner is the tail's to report (`refreshEndBeat`). A failure
  // whose automatic retry is due waits for that retry's outcome. The hold's
  // timer lives in a ref: the loads the watch follows must not cancel it.
  const refreshErrorAtEnd = useEffectEvent(() => error);
  useEffect(() => {
    const { watch, end } = refreshEndBeat({ watch: refreshWatchRef.current, isRefreshing, autoRetryPending, loading, error: refreshErrorAtEnd() });
    refreshWatchRef.current = watch;
    if (!end) return;
    setRefreshEnd(end);
    setHeldEnd(end);
    clearTimeout(refreshBeatTimerRef.current);
    refreshBeatTimerRef.current = setTimeout(() => setRefreshEnd(null), prefersReducedMotion ? 500 : 1000);
  }, [isRefreshing, autoRetryPending, loading, prefersReducedMotion]);
  useEffect(() => () => clearTimeout(refreshBeatTimerRef.current), []);

  // El otro extremo de la cola: «Actualizado» se suelta cuando la píldora ya
  // no se ve, más lo que tarda en llegar debajo de la barra (`PILL_EXIT_MS`).
  // No hay flanco que recordar aquí — la condición es un estado, no un
  // instante: mientras el ratón siga en la franja la píldora sigue delante y
  // la cara no tiene por qué cambiar, y si vuelve a la franja antes de que el
  // temporizador dispare, el cleanup lo cancela y sigue siendo la misma
  // visita. `pillOnScreen` lleva el foco de teclado además de las tres
  // condiciones de `is-visible`, porque `:focus-visible` también la saca.
  const pillOnScreen = refreshPillHover || refreshPillFocused || isRefreshing || refreshEnd !== null;
  useEffect(() => {
    if (!heldEnd || pillOnScreen) return undefined;
    const t = setTimeout(() => setHeldEnd(null), PILL_EXIT_MS);
    return () => clearTimeout(t);
  }, [heldEnd, pillOnScreen]);

  const handleOpenPdf = useCallback((paper: Paper, surface: string | undefined, menu: ReaderMenu) => {
    void trackPdfOpened(paper, surface);
    onOpenPdf!(paper, menu);
  }, [onOpenPdf, trackPdfOpened]);

  const handleSaveToList = useQuickSave(onSaveToList!, analyticsSurface);

  // Marking a paper read means the reader is done with it, so the feed moves
  // on to the next one. The paper itself stays where it was: scrolling back
  // finds it, read. A paper the list does not hold (the related card inside a
  // card) and the last snap item have no next one, and nothing moves.
  // Undo takes the mark back and, if the reader is still on the paper the
  // feed moved them to, returns them to the one they marked.
  const handleMarkAsRead = useCallback((paper: Paper) => {
    void markAsRead(paper);
    // A visitor's mark is not kept (markAsRead needs an account), so there is
    // nothing to confirm and no reason to move them on.
    if (!user) return;
    const container = feedRef.current;
    const height = container ? feedHeight(container) : 0;
    const indexOfPaper = () => papersRef.current.findIndex(item => item.id === paper.id);
    const index = indexOfPaper();
    const canAdvance = !!container && index >= 0 && height > 0
      && (index + 1) * height <= container.scrollHeight - height + 1;
    const isOnCard = (card: number) => container && feedRef.current === container
      && (navigationRef.current?.destination ?? Math.round(container.scrollTop / feedHeight(container))) === card;
    clearTimeout(readAdvanceTimerRef.current!);
    if (canAdvance) {
      readAdvanceTimerRef.current = setTimeout(() => {
        // The reader scrolled away during the beat: their scroll wins.
        if (isOnCard(index)) scrollToCard(container, index + 1);
      }, READ_ADVANCE_DELAY_MS);
    }
    toast('Marked as read', {
      action: {
        label: 'Undo',
        onClick: () => {
          clearTimeout(readAdvanceTimerRef.current!);
          void unmarkAsRead(paper);
          const at = indexOfPaper();
          if (canAdvance && at >= 0 && isOnCard(at + 1)) scrollToCard(container, at);
        },
      },
    });
  }, [markAsRead, scrollToCard, unmarkAsRead, user]);
  useEffect(() => () => clearTimeout(readAdvanceTimerRef.current!), []);

  /**
   * El `setActiveIndex` de aquí va en transición, y conviene saber exactamente
   * cuánto compra eso: en este Mac, NADA. Medido sobre el bundle de producción
   * y contra control en el mismo árbol, con y sin la transición, el scroll mide
   * igual — mediana 16,7ms, p95 16,8ms, cero fotogramas largos y CERO bloqueo
   * en ambos. Se queda como seguro para aparatos lentos, no como arreglo.
   *
   * La medida que lo motivó estaba hecha sobre el servidor de DESARROLLO, y ahí
   * cada cambio de tarjeta metía un fotograma largo de 50 a 94ms atribuido a
   * `performWorkUntilDeadline`. Eso era sobrecoste de React en modo dev, que
   * infla el coste de render varias veces: en producción no existe. **No vuelvas
   * a medir fluidez del feed en dev.** El coste de render de `PaperCard` es real
   * pero el hilo principal lo absorbe de sobra en un aparato de escritorio; en
   * un móvil de gama media podría acercarse al perfil de dev, y es para ese caso
   * para el que esto está aquí.
   *
   * What does hold, and keeps this safe: the card no longer receives
   * `activeIndex` in any form. Nothing visual depends on it (clips enter
   * through an IntersectionObserver at 15% and the `appear` arrival has no condition),
   * so a value that lands a frame or two late makes nothing flicker.
   *
   * The resume effect's `setActiveIndex` is NOT a transition: there the value
   * must be set before the mount window decides, or the card the reader
   * returns to mounts alone and fades its whole body in again.
   */
  const handleScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    const container = event.currentTarget;
    const height = desktopNavigation ? feedHeight(container) : container.clientHeight;
    const index = height > 0 ? Math.round(container.scrollTop / height) : 0;
    // Fires on every scroll event, but useState bails out of re-rendering
    // when the value is unchanged (Object.is), so every tick that doesn't
    // cross a card boundary is a no-op here.
    startTransition(() => setActiveIndex(index));
    const paperId = papersRef.current[index]?.id || resumeMemory.get(scrollKey).paperId;
    resumeMemory.remember(scrollKey, {
      scrollTop: container.scrollTop,
      index,
      paperId,
    });
    reportVisiblePaper?.(paperId);
    if (!container.classList.contains('feed-container--scrolling')) {
      container.classList.add('feed-container--scrolling');
    }

    if (scrollIdleTimerRef.current) clearTimeout(scrollIdleTimerRef.current);
    scrollIdleTimerRef.current = setTimeout(() => {
      container.classList.remove('feed-container--scrolling');
      // One storage write per settled scroll, not one per scroll event.
      resumeMemory.persist(scrollKey);
      if (desktopNavigation && container.isConnected) {
        const settledHeight = feedHeight(container);
        if (!settledHeight) return;
        const at = Math.round(container.scrollTop / settledHeight);
        const paper = papersRef.current[at];
        if (paper && Math.abs(container.scrollTop - at * settledHeight) <= 1) {
          desktopNavigation.card(scrollKey, paper.id);
        }
      }
    }, SCROLL_IDLE_DELAY_MS);

    if (pendingSkippedPapersRef.current.size > 0) {
      schedulePendingSkipFlush();
    }
  }, [desktopNavigation, reportVisiblePaper, schedulePendingSkipFlush, scrollKey]);

  const displayState = getFeedDisplayState({
    sessionPending: Boolean(desktopNavigation && !source && authLoading),
    hasPapers: papers.length > 0,
    loading,
    error,
    isRefreshing,
    showLoader,
    // A source says for itself whether it is still on its first load (the
    // Following feed does); the main feed derives it from its own history.
    initialLoadPending: (source ? Boolean(source.initialLoadPending) : !initialFeedReady) && (!error || autoRetryPending),
    autoRetryPending,
    hasSourceEmptyState: Boolean(source?.emptyState),
  });
  const atomVeil = feedAtomVeilCopy({ displayState, loading, isRefreshing, autoRetryPending });
  // The veil's element while it is in the page, through its exit and until
  // it unmounts, also when the feed gives way to the error or empty state
  // midway. The feed under it is inert meanwhile, so the keyboard cannot
  // reach the container or a card the veil still covers (ENG-175).
  const [veilElement, setVeilElement] = useState<HTMLDivElement | null>(null);
  // Keep the first status through the crossfade so even a cache hit spans
  // the live region's settling time. Errors and empty states have no exit.
  const [launching, endLaunch] = useState(() => Boolean(atomVeil && desktopNavigation && !source && authLoading));
  if (launching && !atomVeil && (!veilElement || !papers.length)) endLaunch(false);
  const checkingSession = launching && (authLoading || !user);
  const lastVisit = source ? null : feed.lastVisit;
  const feedStatus = launching ? 'Gathering papers…'
    : feedStatusText({ refreshStatus, veil: atomVeil !== null, lastVisit });
  const lastVisitShown = lastVisitNote(lastVisit);
  // A new stretch of the last visit's cards starts with nothing asked.
  if (askedUnderLastVisit && !showsLastVisit(lastVisit)) setAskedUnderLastVisit(false);
  // Try again, Check again and Explore again leave as the reload they start
  // begins: the focus waits on the veil's heading, then lands on the retry
  // button if the wait ends in one, or on the shown card's first control.
  // The veil stays in the page while it leaves over the cards, so the focus
  // waits on its heading until the veil has gone, rather than land on a
  // control the veil still covers (ENG-175, WCAG 2.4.11); the veil keeps that
  // heading in sight meanwhile (ATOM_VEIL_VARIANTS). AnimatePresence removes
  // the veil in a render of its own; `veilLeft` renders the feed again then,
  // so the focus moves on.
  const veilHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const [, veilLeft] = useReducer((exits: number) => exits + 1, 0);
  // A refresh under the veil has no cards to dip: the veil already covers
  // it, and the cards it leaves over must be whole when a retry's focus lands
  // on them. Kept until the refresh ends, which can come after the veil has
  // gone.
  const [refreshUnderVeil, setRefreshUnderVeil] = useState(false);
  if (isRefreshing && atomVeil !== null && !refreshUnderVeil) setRefreshUnderVeil(true);
  if (!isRefreshing && refreshUnderVeil) setRefreshUnderVeil(false);
  const retryButtonRef = useWaitFocus(
    () => veilHeadingRef.current,
    () => feedRef.current?.querySelector<HTMLElement>(
      `.feed-snap-item:not(.feed-snap-item--pending):not(.feed-snap-item--tail) ${CARD_CONTROL}`,
    ) ?? null,
    loading || isRefreshing || autoRetryPending,
  );
  // The tail's Try again leaves as the page it asks for starts: the focus
  // waits on the tail, then returns to Try again if that page fails too, or
  // goes to the card the reader is on, which the page now fills.
  const tailRef = useRef<HTMLDivElement | null>(null);
  // The next-page sentinel preloads two cards ahead. Its off-screen
  // SVG should not force style and layout on every frame of the paper.
  const watchTail = useCallback((slot: HTMLDivElement | null) => {
    if (!slot || !desktopNavigation || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      const row = entries.at(-1);
      if (row) slot.toggleAttribute('data-offscreen', !row.isIntersecting || !row.intersectionRatio);
    }, { root: feedNode, threshold: 0.001 });
    observer.observe(slot);
    return () => observer.disconnect();
  }, [desktopNavigation, feedNode]);
  const tailRetryRef = useWaitFocus(
    () => (loading ? tailRef.current : null),
    () => feedRef.current?.children[activeIndex]?.querySelector<HTMLElement>(CARD_CONTROL) ?? null,
    loading,
  );
  const feedFailed = displayState === FEED_DISPLAY_STATES.ERROR;
  const takeFailureReport = source?.takeFailureReport;
  useEffect(() => {
    if (feedFailed && takeFailureReport?.()) void trackEvent('app_error', { kind: 'feed_load_failed' });
  }, [feedFailed, takeFailureReport, trackEvent]);

  // Pull-to-refresh, touch only, and only where the pill exists: a source
  // without a refresh of its own (the Similar layer) has nothing to pull.
  // utils/feed-pull-to-refresh.ts says where a pull may begin and how it ends.
  // Native listeners, not React's: React registers `touchmove` at the root as
  // passive, so `preventDefault` inside an `onTouchMove` prop is ignored —
  // and stopping the scroll is the whole point once the pull is ours.
  const canPull = papers.length > 0 && (!source || Boolean(source.refresh));
  useEffect(() => {
    const el = feedNode;
    if (!el || !canPull) return undefined;
    const state = pullRef.current;
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      const box = el.getBoundingClientRect();
      const startY = pullStartFrom({
        target: event.target as Element | null,
        scrollTop: el.scrollTop,
        clientY: touch.clientY,
        containerTop: box.top,
        containerHeight: box.height,
      });
      state.phase = startY === null ? 'idle' : 'pending';
      state.startY = startY ?? 0;
      state.startX = touch.clientX;
      state.startedAt = performance.now();
    };
    const onMove = (event: TouchEvent) => {
      if (state.phase === 'idle') return;
      const touch = event.touches[0];
      if (!touch) return;
      if (state.phase === 'pending') {
        if (touch.clientY === state.startY && touch.clientX === state.startX) return;
        if (!pullTakesOver({
          startY: state.startY, startX: state.startX, currentY: touch.clientY, currentX: touch.clientX,
        })) {
          state.phase = 'idle';
          return;
        }
        state.phase = 'owning';
      }
      if (event.cancelable) event.preventDefault();
      setPull(
        pullProgress({ startY: state.startY, currentY: touch.clientY }),
        pullTravelPx({ startY: state.startY, currentY: touch.clientY }),
      );
    };
    const onEnd = (event: TouchEvent) => {
      const owning = state.phase === 'owning';
      state.phase = 'idle';
      if (!owning) return;
      const touch = event.changedTouches[0];
      if (!touch) { setPull(0, 0); return; }
      const outcome = pullOutcome({
        startY: state.startY,
        endY: touch.clientY,
        elapsedMs: performance.now() - state.startedAt,
      });
      const { refresh, isRefreshing: running } = pullDepsRef.current;
      // Released short of a refresh is a spring: everything goes back.
      // Released into one is a hand-over: see `landPull`. A page still
      // loading does not stop it: a refresh replaces that load, as the
      // pill's button already does.
      if (outcome === 'refresh' && !running) {
        landPull();
        refresh();
      } else {
        setPull(0, 0);
      }
    };
    const onCancel = () => {
      state.phase = 'idle';
      setPull(0, 0);
    };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: false });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onCancel, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onCancel);
    };
  }, [feedNode, canPull, setPull, landPull]);

  const navigate = useNavigate();
  const tabPath = ownTabPath ?? feedTabPathForSurface(surfaceKey);
  const feedTabs = useFeedTabs();
  const tabPaths = useMemo(() => feedTabs.map(tab => tab.path), [feedTabs]);
  useEffect(() => {
    const el = swipeNode;
    if (!el || !tabPath) return undefined;
    let start: { x: number; y: number; at: number } | null = null;
    const onStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      const ignored = (event.target as Element | null)?.closest?.('.related-sheet');
      start = touch && event.touches.length === 1 && !ignored ? { x: touch.clientX, y: touch.clientY, at: event.timeStamp } : null;
    };
    const onEnd = (event: TouchEvent) => {
      const touch = event.changedTouches[0];
      if (!start || !touch || event.timeStamp - start.at >= LONG_PRESS_MS) return;
      const to = tabSwipeTarget({
        from: tabPath,
        paths: tabPaths,
        startX: start.x,
        dx: touch.clientX - start.x,
        dy: touch.clientY - start.y,
        viewportWidth: window.innerWidth,
      });
      start = null;
      if (to) void navigate(to);
    };
    const onCancel = () => { start = null; };
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onCancel, { passive: true });
    return () => {
      el.removeEventListener('touchstart', onStart);
      el.removeEventListener('touchend', onEnd);
      el.removeEventListener('touchcancel', onCancel);
    };
  }, [swipeNode, tabPath, tabPaths, navigate]);




  // Las ramas de abajo también llevan el landmark. La auditoría vio
  // `/following` en su estado VACÍO, que es el que la cuenta de pruebas
  // alcanza, y ahí no había ni `<main>` ni `<h1>`: el landmark vivía sólo en
  // la rama con papers. Un estado de la página sigue siendo la página.
  if (displayState === FEED_DISPLAY_STATES.ERROR) {
    return (
      <FeedLandmark nodeRef={setSwipeNode} status={feedStatus} landmark={landmark} className="feed-empty">
        <EmptyState
          role="alert"
          art={<Petri pose="upset" className="feed-error-petri" />}
          title={'Error loading papers'}
          actions={(
            <Button ref={retryButtonRef} size="sm" onClick={handleRetry}>
              <ArrowsClockwise size={16} aria-hidden="true" />
              {'Try again'}
            </Button>
          )}
        >
          {getUiErrorMessage(error, 'FEED_LOAD_FAILED')}
        </EmptyState>
      </FeedLandmark>
    );
  }

  if (displayState === FEED_DISPLAY_STATES.SKELETON) {
    return (
      <FeedLandmark nodeRef={setSwipeNode} status={feedStatus} landmark={landmark}>
        <div className="feed-container">
          <div className="feed-snap-item"><SkeletonCard /></div>
        </div>
      </FeedLandmark>
    );
  }

  if (displayState === FEED_DISPLAY_STATES.SOURCE_EMPTY) {
    // Alternative sources bring their own empty state; Siguiendo must never
    // fall back to the generic For You copy that asks users to broaden their interests.
    return (
      <FeedLandmark nodeRef={setSwipeNode} status={feedStatus} landmark={landmark} className="feed-empty">
        <FeedRetryRefContext.Provider value={retryButtonRef}>{source!.emptyState}</FeedRetryRefContext.Provider>
      </FeedLandmark>
    );
  }

  if (displayState === FEED_DISPLAY_STATES.EMPTY && !atomVeil && error === FEED_EMPTY) {
    return (
      <FeedLandmark nodeRef={setSwipeNode} status={feedStatus} landmark={landmark} className="feed-empty">
        <EmptyState
          role="status"
          art={<Petri pose="flask" className="feed-error-petri" />}
          title={'No papers for your topics yet'}
          actions={(
            <>
              <Button size="sm" role="link" render={<Link to="/settings/discovery" />}>{'Add topics'}</Button>
              <Button ref={retryButtonRef} size="sm" variant="outline" onClick={handleRetry}>
                <ArrowsClockwise size={16} aria-hidden="true" />
                {'Check again'}
              </Button>
            </>
          )}
        >
          {'The topics you picked have no papers in PaperTok yet. Add more topics, or check again after the next update.'}
        </EmptyState>
      </FeedLandmark>
    );
  }

  if (displayState === FEED_DISPLAY_STATES.EMPTY && !atomVeil) {
    return (
      <FeedLandmark nodeRef={setSwipeNode} status={feedStatus} landmark={landmark} className="feed-empty">
        <div className="atom-loader">
          <Petri pose="flask" className="petri-loader" />
        </div>
        <h2>{'Searching for discoveries...'}</h2>
        <p>
          {'There are no papers in your categories yet. Try broadening your interests.'}
        </p>
        <button ref={retryButtonRef} className="feed-retry-btn" onClick={() => refreshFeed()}>
          {'Explore again'}
        </button>
      </FeedLandmark>
    );
  }

  if (displayState === FEED_DISPLAY_STATES.FEED || atomVeil) {
  const shownEnd = refreshEnd ?? heldEnd;
  const refreshPhase = isRefreshing ? 'refreshing' : shownEnd === 'updated' ? 'done' : shownEnd === 'failed' ? 'failed' : 'idle';
  const refreshLabels = { refreshing: 'Refreshing…', done: 'Updated', failed: 'Not updated', idle: 'Refresh' };
  const refreshLabel = refreshLabels[refreshPhase];
  const faceMotion = refreshFaceMotion(refreshPhase, prefersReducedMotion);
  // In the Mac toolbar the button is its icon alone, as a Mac toolbar's are:
  // the words stay as its name and the tooltip says the shortcut.
  const refreshIconSize = toolbarSlot ? 17 : 14;
  const refreshLabelClass = `feed-refresh-label${toolbarSlot ? ' visually-hidden' : ''}`;
  const refreshButton = hasRefresh && (
    <button
      type="button"
      ref={refreshPillRef}
      className={`feed-refresh${toolbarSlot ? ' feed-refresh--toolbar navbar-toolbar-btn' : ''}${refreshPillHover || isRefreshing || refreshEnd ? ' is-visible' : ''}${isRefreshing ? ' is-refreshing' : ''}`}
      title={toolbarSlot ? `Refresh (${desktopShortcut('⌘R')})` : undefined}
      aria-keyshortcuts={toolbarSlot ? platformKeys('Meta+R') : undefined}
      onClick={handleRefreshPill}
      onFocus={(event) => setRefreshPillFocused(event.currentTarget.matches(':focus-visible'))}
      onBlur={() => setRefreshPillFocused(false)}
      aria-disabled={isRefreshing || undefined}
      aria-busy={isRefreshing || undefined}
    >
      <span className="feed-refresh-face">
        {/* El medidor. Lleva todas las etiquetas apiladas e invisibles, y
            es lo único que decide el ancho de la píldora: con una caja
            quieta las caras sólo se cruzan, sin que nada se mueva de
            sitio. Antes lo hacía un `layout` de framer sobre la cara, y
            como la píldora va centrada (`left: 50%` + `translate: -50%`)
            su propia caja se re-centraba en el mismo fotograma sin estar
            animada: de ahí el texto yéndose a la izquierda, volviendo, y
            yéndose otra vez al acabar el refresco. */}
        <span className="feed-refresh-gauge" aria-hidden="true">
          {Object.values(refreshLabels).map((label) => (
            <span key={label} className="feed-refresh-content">
              <ArrowsClockwise size={refreshIconSize} aria-hidden="true" />
              <span className={refreshLabelClass}>{label}</span>
            </span>
          ))}
        </span>
        <AnimatePresence initial={false}>
          <motion.span
            key={refreshPhase}
            className="feed-refresh-content"
            initial={faceMotion.initial}
            animate={faceMotion.animate}
            exit={faceMotion.exit}
          >
            {refreshPhase === 'done' && <Check size={refreshIconSize} aria-hidden="true" />}
            {refreshPhase === 'failed' && <Warning size={refreshIconSize} aria-hidden="true" />}
            {(refreshPhase === 'refreshing' || refreshPhase === 'idle') && (
              <ArrowsClockwise
                size={refreshIconSize}
                aria-hidden="true"
                className={`feed-refresh-icon${refreshPhase === 'refreshing' ? ' feed-refresh-icon--spinning' : ''}`}
              />
            )}
            <span className={refreshLabelClass}>{refreshLabel}</span>
          </motion.span>
        </AnimatePresence>
      </span>
    </button>
  );
  return (
    <FeedLandmark
      nodeRef={setSwipeNode}
      status={feedStatus}
      statusSaidBy={atomVeil ? veilHeadingRef : null}
      landmark={checkingSession && landmark ? { label: 'PaperTok', heading: 'Welcome' } : landmark}
    >
      {toolbarSlot ? onScreen && createPortal(refreshButton, toolbarSlot) : refreshButton}
      {/* The status region already speaks these words; this is their
          visible copy, so it is hidden from screen readers (ENG-188). */}
      {lastVisitShown && papers.length > 0 && (
        <p className="feed-last-visit" aria-hidden="true">{lastVisitShown}</p>
      )}
      {/* Inert while the veil is in the page (`veilElement`). During the wait
          the container holds only the loading tail and the sentinel, an
          overflowing scroller with nothing focusable that Chrome makes a tab
          stop; as the veil leaves, the cards' controls stay under it until
          it has gone. Either way a focus there could not be seen. */}
      <div
        className={`feed-container${isRefreshing && !refreshUnderVeil ? ' feed-container--refreshing' : ''}`}
        ref={attachFeed}
        tabIndex={desktopNavigation ? -1 : undefined}
        onScroll={handleScroll}
        inert={veilElement !== null}
      >
        {papers.map((paper, index) => (
          !inMountWindow(anchoredWindow, index) && !(refreshingDesktop && index === activeIndex) ? (
            // Outside the mount window: a full-height slot, so the scroll
            // extent and the snap points are already those of the finished
            // feed. It becomes a card when the window reaches it.
            <div key={paper.id} className="feed-snap-item feed-snap-item--pending" aria-hidden="true" />
          ) : (
          <div
            key={paper.id}
            {...(desktopNavigation && { role: 'article', 'aria-label': paper.title, tabIndex: -1 })}
            className={`feed-snap-item${skipExit?.id === paper.id ? ' feed-snap-item--leaving' : ''}${returning?.id === paper.id ? ` feed-snap-item--returned${returning.landed ? '' : ' feed-snap-item--returning'}` : ''}${readPaperIds?.has(interactionIdFor(paper)!) ? ' feed-snap-item--read' : ''}`}
            style={skipExit?.id === paper.id
              ? { top: `${skipExit.top}px`, height: `${skipExit.height}px` }
              : returning?.id === paper.id && !returning.landed ? { top: `${index * returning.height}px`, height: `${returning.height}px` } : undefined}
            onAnimationEnd={skipExit?.id === paper.id ? handleSkipExitEnd : returning?.id === paper.id && !returning.landed ? handleReturnEnd : undefined}
          >
            <PaperCard
              paper={paper}
              {...getInteractionState(paper)}
              onLike={toggleLike}
              onNotInterested={handleNotInterested}
              notInterestedHint={dismissal.hint}
              onMarkAsRead={handleMarkAsRead}
              onUnmarkAsRead={unmarkAsRead}
              markPaperViewed={markPaperViewed}
              trackViewTime={handleViewTime}
              trackSkip={handleSkip}
              onOpenPdf={handleOpenPdf}
              onSaveToList={handleSaveToList}
              onPickList={onSaveToList}
              getInteractionState={getInteractionState}
              analyticsSurface={analyticsSurface}
              position={index + 1}
              abstractLoading={Boolean(loadingAbstractIds?.has(paper.id))}
              hideScrollHint={index !== 0}
            />
          </div>
          )
        ))}

        {/* The wait at the end of the feed. It used to be a SkeletonCard
            mounted for exactly as long as `loading`, which failed three ways
            (measured 2026-10-06, production build): on a phone its blocks
            were the colour of their own ground, so the reader sat on an empty
            screen; on a desktop it was a boxed card the real card no longer
            resembles; and a load that chains a second page dropped `loading`
            for a commit, so the slot left, the scroll extent shrank under a
            reader parked on it, and it came back. It is now the feed's own
            loading mark — the atom of the first load — and it stays the last
            snap item for as long as more can come, so it is already there
            when the reader reaches it and never leaves from under them.
            Keyed by the count, so the slot the page lands on is a new element:
            kept as the same one, the browser re-snapped to it after the
            insert (a snapped element stays snapped) and carried the reader
            past the fifteen papers that had just arrived.
            A failed page keeps the slot, with the failure and Try again
            (feedTailState): the same element, so its status region speaks
            the failure. */}
        {tail && (
          <div key={`tail-${papers.length}`} ref={watchTail} className="feed-snap-item feed-snap-item--tail">
            {/* Where Try again's focus waits (tailRetryRef); never a tab stop. */}
            <div ref={tailRef} className="feed-tail" tabIndex={-1}>
              <div className="atom-loader feed-tail-atom" aria-hidden="true">
                {tail === 'failed'
                  ? <Petri pose="upset" className="feed-error-petri" />
                  : <Petri pose="flask" className="petri-loader" />}
              </div>
              <p className="feed-tail-label" aria-hidden="true">
                {tail === 'failed' ? 'Could not load more papers' : 'Loading more papers…'}
              </p>
              {tail === 'failed' && (
                <Button ref={tailRetryRef} size="sm" onClick={() => { if (loadMore()) { setNextPageRetrying(false); setAskedUnderLastVisit(showsLastVisit(lastVisit)); } }}>
                  <ArrowsClockwise size={16} aria-hidden="true" />
                  {'Try again'}
                </Button>
              )}
              {/* Spoken only while a page is actually on its way, or once it
                  failed: the slot is mounted ahead of the load, and a fresh
                  one after every page, so a live region carrying the words
                  from the start would speak for waits that are not
                  happening. Under the veil there is no page to add to, and a
                  refresh's load is not a next page: the landmark's status
                  speaks for those waits. */}
              <span className="visually-hidden" role="status">{nextPageStatusText({ loading, hasPapers: papers.length > 0, failed: tail === 'failed', retrying: nextPageRetrying, refreshing: isRefreshing, lastVisit, asked: askedUnderLastVisit })}</span>
            </div>
          </div>
        )}

        {showEndCard && (
          <div className="feed-snap-item feed-snap-item--end">{endCard}</div>
        )}

        {/* Sentinel for infinite scroll */}
        {hasMore && <div ref={sentinelRef} className="feed-sentinel" />}
      </div>

      {/* The wait, over the container rather than instead of it. While the
          papers are on their way this is the whole screen; the frame they
          land, the cards mount underneath and this recedes over them. Not a
          live region: it is inserted with its words, which a region does not
          speak, and the landmark's status announces the wait instead, unless
          a retry's focus waits on the heading, which then says it. */}
      <AnimatePresence custom={veilHeadingRef} onExitComplete={veilLeft}>
        {atomVeil && (
          <motion.div
            key="atom-veil"
            ref={setVeilElement}
            className="feed-empty feed-empty--veil"
            data-launch={launching || undefined}
            variants={launching ? LAUNCH_VEIL_VARIANTS : prefersReducedMotion ? ATOM_VEIL_REDUCED_VARIANTS : ATOM_VEIL_VARIANTS}
            initial={false}
            animate="shown"
            exit="gone"
          >
            <motion.div className="atom-loader" aria-hidden="true" variants={launching || prefersReducedMotion ? undefined : ATOM_VARIANTS}>
              <Petri pose="flask" className="petri-loader" />
            </motion.div>
            <motion.div className="feed-empty-copy" variants={launching || prefersReducedMotion ? undefined : ATOM_COPY_VARIANTS}>
              {/* Where a retry button's focus waits (useWaitFocus); never a tab stop. */}
              <h2 ref={veilHeadingRef} tabIndex={-1}>
                {launching ? feedStatus : atomVeil === 'gathering'
                  ? ('Gathering papers...')
                  : ('Searching for discoveries...')}
              </h2>
              {!launching && <p>Connecting to scientific sources to bring you the latest research</p>}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </FeedLandmark>
  );
  }

  return null;
}
