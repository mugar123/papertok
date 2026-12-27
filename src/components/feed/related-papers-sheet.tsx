import type { CSSProperties, ReactNode, RefObject, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, FocusEvent as ReactFocusEvent } from 'react';
import type { Paper, PaperAuthor } from '../../models/paper.ts';
import type { CitationGraph, GraphPage } from '../../services/citation-graph-service.ts';
import { useIsPresent } from 'framer-motion';
import { PausedRouteContext, ShellReaderContext, TitlebarSlotContext } from '../../context/contexts.ts';
import { Component, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { ArrowRight } from '@phosphor-icons/react/dist/csr/ArrowRight';
import { ArrowSquareOut } from '@phosphor-icons/react/dist/csr/ArrowSquareOut';
import { BookmarkSimple } from '@phosphor-icons/react/dist/csr/BookmarkSimple';
import { CalendarDots } from '@phosphor-icons/react/dist/csr/CalendarDots';
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { CornersOut } from '@phosphor-icons/react/dist/csr/CornersOut';
import { Crosshair } from '@phosphor-icons/react/dist/csr/Crosshair';
import { DownloadSimple } from '@phosphor-icons/react/dist/csr/DownloadSimple';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { GitBranch } from '@phosphor-icons/react/dist/csr/GitBranch';
import { Graph } from '@phosphor-icons/react/dist/csr/Graph';
import { ListBullets } from '@phosphor-icons/react/dist/csr/ListBullets';
import { Minus } from '@phosphor-icons/react/dist/csr/Minus';
import { Plus } from '@phosphor-icons/react/dist/csr/Plus';
import { Stack } from '@phosphor-icons/react/dist/csr/Stack';
import { Warning } from '@phosphor-icons/react/dist/csr/Warning';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import useMediaQuery from '../../hooks/use-media-query.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { ContextMenuItem, ContextMenuCopy } from '../ui/context-menu.tsx';
import { PaperCopyItems } from './paper-copy-items.tsx';
import { desktopShortcut, isDesktop, primaryModifier } from '../../services/desktop.ts';
import { combineCitationGraphPages, storeCitationGraphPage, cachedCitationGraphPages, citationGraphExportPapers, getCitationGraph, getCitationGraphDoi } from '../../services/citation-graph-service.ts';
import type { ConnectionEntry, ConnectionFilter } from './citation-index.ts';
import { ALL_CONNECTIONS, authorsLine, indexConnections, filterConnections, relationInk, scopeRelation } from './citation-index.ts';
import { CitationIndexPanel, ConnectionControls } from './citation-index-panel.tsx';
import { MapSkeleton, PlaceholderRow, TableColumns, TableSkeleton } from './connection-skeleton.tsx';
import { LoadConnections } from './load-connections.tsx';
import { citationArcs, citationChart, citationLabels, citationTitle, publicationYears } from './citation-chart.ts';
import { downloadCitationFile, papersToBibTeX } from '../../utils/reading-library.ts';
import { normalizedProviderId, paperIdentities } from '../../utils/interaction-aliases.ts';
import { isSignInRequiredError } from '../../utils/sign-in-required.ts';
import type { CitationMapView } from '../../utils/citation-map.ts';
import {
  CITATION_MAP_FITTED,
  CITATION_MAP_GEOMETRY,
  DESKTOP_CITATION_MAP,
  buildCitationMapLayout,
  citationMapFrame,
  citationMapSpan,
  citationMapWindow,
  heldCitationMapSlots,
  nearestCitationLink,
} from '../../utils/citation-map.ts';
import { MOTION_SHEET_S } from '../../utils/motion-curves.ts';
import { shellTakesEscape, useCoveredHost } from '../../hooks/use-shell-layer.ts';
import { useCitationMapZoom } from '../../hooks/use-citation-map-zoom.ts';
import { useSkeletonHandover } from '../../hooks/use-skeleton-handover.ts';
import type { CitationTimelineHandle } from './citation-timeline.tsx';
import { CitationTimeline } from './citation-timeline.tsx';
import { STAR_PATH } from '../../utils/star-path.ts';
import { areaAccentForPaper } from '../../utils/area-accent.ts';
import {
  buildRelatedPaperEntries,
  getRelatedPaperIdentity,
  stepRelatedPaperTrail,
} from '../../utils/related-paper-transition.ts';
import ScientificText from '../scientific-text.ts';
import { Toggle } from '../ui/toggle.ts';
import { EmptyState } from '../ui/empty-state.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.tsx';
import useClipTooltip from '../../hooks/use-clip-tooltip.ts';
import { Button } from '../ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '../ui/dropdown-menu.tsx';
import { DesktopBack } from '../ui/desktop-back.tsx';
import { DesktopCitationControls } from '../ui/desktop-citation-controls.tsx';
import Petri from '../onboarding/petri.tsx';
import { useLanguage } from '../../context/language-context.tsx';
import { useAnalyticsConsent } from '../../context/privacy-context.tsx';
import { usePopupOpenOnMount } from '../../hooks/use-popup-open-on-mount.ts';
import { Drawer, DrawerClose, DrawerContent, DrawerTitle } from '../ui/drawer.tsx';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../ui/dialog.tsx';
import useIsPhone from '../../hooks/use-is-phone.ts';

const INITIAL_GRAPH: CitationGraph = {
  nextPage: null,
  references: [],
  citations: [],
  counts: { references: 0, citations: 0 },
  source: '',
  partial: false,
  degraded: false,
};

// An index can return the centre under a different id on any page. Filter once
// per page so the map, the sidebar, the full list and the export agree.
function withoutCentre(page: CitationGraph, center: Partial<Paper>) {
  const doi = getCitationGraphDoi(center);
  const origin = new Set(paperIdentities(center));
  const work = normalizedProviderId(center.openAlexId);
  if (work) origin.add(work);
  const neighbour = (paper: Paper) => getCitationGraphDoi(paper) !== doi
    && !origin.has(normalizedProviderId(paper.openAlexId))
    && !paperIdentities(paper).some(key => origin.has(key));
  return {
    ...page,
    references: page.references.filter(neighbour),
    citations: page.citations.filter(neighbour),
  };
}

/** A desktop graph asked for a moment ago opens with its papers instead of waiting for them again. */
function withKnownGraph(graphs: Record<string, GraphLoad>, center: Partial<Paper>): Record<string, GraphLoad> {
  const doi = getCitationGraphDoi(center);
  if (graphs[doi]) return graphs;
  const pages = cachedCitationGraphPages(center).map(page => withoutCentre(page, center));
  return pages.length ? { ...graphs, [doi]: { status: 'done', pages } } : graphs;
}

/**
 * On the web, centring on a neighbour is a move inside one space:
 * the node travels up to the rule while everything else fades, and the new
 * neighbourhood is drawn around it. `LEAVE` is how long that trip takes;
 * `PLACEHOLDER` is how long the sheet waits, after the node lands, before it
 * admits it is waiting — with the answer in the service cache the skeleton
 * never appears at all. On the desktop the skeleton stands from the start and
 * hands over to the papers.
 */
const WALK = { SETTLE: 40, LEAVE: 40 + MOTION_SHEET_S * 1000, PLACEHOLDER: 320 };

interface CitationVisit {
  paper: Partial<Paper>;
  view: string;
  scroll: number;
  left: number;
  trigger?: { row: string; onPlot: boolean };
  filter?: ConnectionFilter;
  openedPaper?: Partial<Paper>;
}

interface GraphLoad {
  status: 'pending' | 'done' | 'error' | 'signin';
  pages?: CitationGraph[];
  page?: GraphPage;
}

function formatCount(value: unknown, locale = 'es-ES') {
  return new Intl.NumberFormat(locale).format(Math.max(0, Number(value) || 0));
}

function citationLabel(paper: Partial<Paper>, formatter: Intl.NumberFormat) {
  const count = paper.citationCount;
  if (!paper.citationCountKnown || count == null || !Number.isFinite(count) || count < 0) return 'citations unknown';
  return `${formatter.format(Math.max(0, count))} ${count === 1 ? 'citation' : 'citations'}`;
}

/** The node label has room for one word: the first author's family name. */
function nodeAuthorLabel(paper: Partial<Paper>, firstOnly = false) {
  const first = paper?.authors?.[0];
  const name = String((first as PaperAuthor)?.name || first || '').trim();
  if (name) return (firstOnly ? name.split(/,\s+|\s+(?:and|&)\s+/)[0] : name).split(/\s+/).pop();
  return firstOnly ? '' : String(paper?.title || '').split(/\s+/)[0] || '';
}

function shortTitle(title: unknown, max: number) {
  const text = String(title || '').trim();
  return text.length > max ? `${text.slice(0, max).trim()}…` : text;
}

/** A step of the walked path, shortened to fit: the whole title is its name,
    and resting on it shows that title, but only when the step is cut —
    shortened here or ellipsed by its width (a phone's narrower crumb). */
function PathCrumb({ title, max, current, onSelect }: { title: string | undefined; max: number; current: boolean; onSelect: () => void }) {
  const text = shortTitle(title, max);
  const { ref, ...tooltip } = useClipTooltip<HTMLButtonElement>(text !== String(title || '').trim());
  return (
    <Tooltip {...tooltip}>
      <TooltipTrigger
        render={(
          <button
            ref={ref}
            type="button"
            className={`graph-crumb ${current ? 'is-current' : ''}`}
            onClick={onSelect}
            aria-current={current ? 'true' : undefined}
            aria-label={title}
          />
        )}
      >
        {text}
      </TooltipTrigger>
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  );
}

const RELATION_LABEL = { reference: 'Cited by this paper', citation: 'Cites this paper' } as const;

type MapPoint = ReturnType<typeof buildCitationMapLayout>['nodes'][number];

/** The map a filter has just replaced, kept while the papers it took away fade. */
interface MapSwap {
  /** Tells a second filter from the one it interrupts, so its papers fade from the start. */
  id: number;
  /** How far the papers of an interrupted filter had faded. Those that return resume from there. */
  from: number;
  plot: string;
  width: number;
  height: number;
  layout: ReturnType<typeof buildCitationMapLayout>;
  labels: ReturnType<typeof citationLabels>;
  arcs: ReturnType<typeof citationArcs>;
}

// One target can hold papers in both directions. Use a neutral marker and
// no arrow until the user expands it into its individual connections.
function pointRelation(node: MapPoint) {
  return node.neighbors.some(item => item.relation !== node.relation) ? null : node.relation;
}

// On a dense map every zoom repositions dozens of stars. Share one floating
// tooltip between their triggers rather than maintaining a portal per paper.
function MapTooltips({ children }: { children: ReactNode }) {
  return (
    <Tooltip<Partial<Paper>>>
      {({ payload }) => (
        <>
          <div className="graph-points">{children}</div>
          <TooltipContent lang={payload?.language}>{payload?.title}</TooltipContent>
        </>
      )}
    </Tooltip>
  );
}

/**
 * The map's zoom as a figure, and said to assistive tech once it has
 * settled: a gesture can change it every frame.
 */
function ZoomReadout({ percent }: { percent: number }) {
  const [said, setSaid] = useState(percent);
  useEffect(() => {
    const timer = setTimeout(() => setSaid(percent), 500);
    return () => clearTimeout(timer);
  }, [percent]);
  return (
    <>
      <span className="graph-zoom-value" aria-hidden="true">{percent}%</span>
      <span className="sr-only" role="status">{`Zoom ${said}%`}</span>
    </>
  );
}

function CitationTableSection({ relation, summary, entries, filter, placeholders, hasMore, emptyPage, children }: {
  relation: keyof typeof RELATION_LABEL; summary: string; entries: readonly ConnectionEntry[]; filter: ConnectionFilter;
  placeholders: number; hasMore: boolean; emptyPage?: boolean; children: ReactNode;
}) {
  const rows = useRef<HTMLUListElement>(null);
  const count = entries.length;
  const previous = useRef({ entries, filter, placeholders });
  useLayoutEffect(() => {
    const { entries: earlier, filter: prior, placeholders: slots } = previous.current;
    previous.current = { entries, filter, placeholders };
    if (!slots || placeholders || filter !== prior) return undefined;
    // A highly cited new result can sort ahead of the rows already on screen.
    // Only animate new keys in the viewport, never the existing papers they moved.
    const known = new Set(earlier.map(entry => entry.key));
    const view = rows.current?.closest('.graph-table')?.getBoundingClientRect();
    const arrived: HTMLElement[] = [];
    for (const [index, entry] of entries.entries()) {
      if (known.has(entry.key)) continue;
      const row = rows.current?.children[index];
      if (!(row instanceof HTMLElement)) continue;
      const box = row.getBoundingClientRect();
      if (view && (box.bottom < view.top || box.top > view.bottom)) continue;
      arrived.push(row);
      row.style.setProperty('--graph-arrival-delay', `${30 * Math.min(arrived.length - 1, slots - 1)}ms`);
    }
    arrived.forEach(row => {
      row.setAttribute('data-arrival-held', '');
      row.classList.add('graph-row-arriving');
    });
    // Rendering a page of rows, and the effects that follow it, can hold
    // the next frame back for most of the arrival. The rows wait at its
    // first frame until they have been painted, then the arrival starts.
    const release = () => arrived.forEach(row => row.removeAttribute('data-arrival-held'));
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(release); });
    return () => {
      cancelAnimationFrame(frame);
      release();
    };
  }, [entries, filter, placeholders]);

  const reduceMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const skeleton = placeholders > 0 && (
    <motion.div key={count} aria-hidden="true" className="graph-table-skeleton"
      exit={{ opacity: 0 }} transition={{ duration: 0.12, ease: 'easeOut' }}>
      {Array.from({ length: placeholders }, (_, i) => (
        <PlaceholderRow key={i} />
      ))}
    </motion.div>
  );
  return (
    <section data-relation={relation} aria-label={RELATION_LABEL[relation]} style={{ '--node-accent': relationInk(relation) }}>
      <div className="graph-table-head">
        <h4 className="graph-table-section">
          {RELATION_LABEL[relation]} <span>{summary}</span>
        </h4>
        <TableColumns />
      </div>
      <ul ref={rows}>{children}</ul>
      {emptyPage && <p className="graph-page-gap">No linked records on this page. Scroll down for the next page.</p>}
      {hasMore && <div className="graph-page-end" aria-hidden="true" />}
      {reduceMotion ? skeleton : <AnimatePresence initial={false} mode="popLayout">{skeleton}</AnimatePresence>}
    </section>
  );
}

interface CitationTableProps {
  scrollRef: RefObject<HTMLDivElement | null>;
  filter: ConnectionFilter;
  loading: boolean;
  /** No paper to show yet, only their skeleton. */
  waiting: boolean;
  canLoad: boolean;
  emptyPage: number;
  onNearEnd: () => void;
  children: ReactNode;
}

class CitationTable extends Component<CitationTableProps> {
  private observer?: IntersectionObserver;

  componentDidMount() {
    this.watchPageEnds();
  }

  componentWillUnmount() {
    this.observer?.disconnect();
    this.observer = undefined;
  }

  // A page can add rows above the reader in either section. Measure the first
  // visible paper before React moves it, including when placeholders appear.
  getSnapshotBeforeUpdate(previous: CitationTableProps) {
    const root = this.props.scrollRef.current;
    if (previous.loading === this.props.loading || previous.filter !== this.props.filter || this.props.emptyPage || !root?.scrollTop) return null;
    const view = root.getBoundingClientRect();
    const top = view.top + (root.querySelector('.graph-table-head')?.getBoundingClientRect().height ?? 0);
    for (const row of root.querySelectorAll('.graph-row')) {
      const box = row.getBoundingClientRect();
      if (box.top >= view.bottom) break;
      if (box.bottom > top) return { row, top: box.top };
    }
    return null;
  }

  componentDidUpdate(previous: CitationTableProps, _state: object, saved: { row: Element; top: number } | null) {
    const { scrollRef, filter, canLoad, emptyPage } = this.props;
    const root = scrollRef.current;
    if (root && saved?.row.isConnected) {
      const shift = saved.row.getBoundingClientRect().top - saved.top;
      if (shift) root.scrollTop += shift;
    }
    if (previous.filter.scope !== filter.scope || previous.canLoad !== canLoad || previous.emptyPage !== emptyPage) {
      this.watchPageEnds();
    }
  }

  private watchPageEnds() {
    this.observer?.disconnect();
    this.observer = undefined;
    const { scrollRef, emptyPage, canLoad } = this.props;
    const root = scrollRef.current;
    if (!root || !canLoad) return;
    const gap = emptyPage && root.querySelector('.graph-page-gap');
    if (gap) {
      const offset = gap.getBoundingClientRect().top - root.getBoundingClientRect().top;
      if (offset < 0) root.scrollBy({ top: offset, behavior: 'instant' });
    }
    const observer = new IntersectionObserver(entries => {
      if (this.observer === observer && entries.some(entry => entry.isIntersecting)) this.props.onNearEnd();
    }, { root, rootMargin: emptyPage ? '0px' : '0px 0px 180px' });
    this.observer = observer;
    root.querySelectorAll('.graph-page-end').forEach(end => observer.observe(end));
  }

  render() {
    const { scrollRef, waiting, emptyPage, children } = this.props;
    return (
      <div className="related-list graph-table" ref={scrollRef} tabIndex={emptyPage ? 0 : undefined} role="region" aria-label="Citation list" aria-busy={waiting}>
        {children}
      </div>
    );
  }
}

/**
 * A centred Base UI Dialog (ui/dialog.jsx) on a wider screen, and a Drawer
 * (ui/drawer.jsx) on a phone: a bottom sheet a thumb can swipe away, the same
 * split the save window makes.
 * PaperCard mounts the sheet and unmounts it on `onClose`, so the sheet owns
 * its open state — mounted closed and opened on the next frame, which is the
 * price of arriving instead of appearing (`usePopupOpenOnMount`: the drawer's
 * whole entrance lives in `data-starting-style`, and Base UI does not give
 * that to a popup that was already open on its first render). Every way out
 * — the X, Escape, the scrim, a swipe, a paper chosen from the list — takes
 * `open` down, the primitive plays the exit (the drawer's slide, or the
 * settle-and-fade of `is-selecting-paper` in paper-card.css) and only then,
 * from `onOpenChangeComplete(false)`, is the parent told: `onSelectPaper`
 * when a paper is waiting, `onClose` otherwise. The primitive also owns the
 * focus trap, Escape and the restore.
 *
 * `inline` is the third form: no popup at all, the panel the rail's
 * Connections tile puts where the card's abstract was. The tile is its name
 * and its way back, so it draws no title and no X, and with no exit to wait
 * for, a chosen paper reaches the parent at once.
 *
 * The Mac app has a fourth, at any window width: the same Dialog laid over
 * the page (`related-sheet--window` in paper-card.css), under the title bar
 * and beside the sidebar, which both stay usable. The title bar holds its
 * Back, and the centre paper's header its views. Without that bar it takes
 * the whole window, with a header of its own. A picked star shows its paper
 * in the connections inspector, and the list is a table whose rows open their
 * paper at once, since a row already says everything the strip would. It
 * arrives and leaves as a page does (page-transition.css), at once from the
 * keyboard.
 */
function InlineRoot({ children }: { children: ReactNode }) {
  return children;
}

/** A sidebar or title bar link can update the page under the graph without leaving it, as Home does on the feed. */
function CloseOnNavigation({ active, onClose }: { active: boolean; onClose: () => void }) {
  const { key } = useLocation();
  const [openedOn] = useState(key);
  const moved = active && key !== openedOn;
  const close = useEffectEvent(onClose);
  useEffect(() => { if (moved) close(); }, [moved]);
  return null;
}

export default function RelatedPapersSheet({ paper, inline = false, initialView = 'map', pointerOpen = false, detail, detailOpen = false, returnFocus, onClose, onPreparePaper, onSelectPaper, onPickList }: { paper: Paper; inline?: boolean; initialView?: 'map' | 'list'; pointerOpen?: boolean; detail?: (covered: boolean, instant: boolean, graphOpen: boolean) => ReactNode; detailOpen?: boolean; returnFocus?: RefObject<HTMLButtonElement | null>; onClose: () => void; onPickList?: (paper: Paper, surface?: string) => void | Promise<void>; onPreparePaper?: (paper: Paper) => unknown; onSelectPaper: (paper: Paper, origin?: HTMLElement | null) => void }) {
  const { locale } = useLanguage();
  // All stars share one formatter for their accessible citation counts.
  const countFormatter = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const isPhone = useIsPhone();
  const windowed = isDesktop() && !inline;
  const { open, setOpen } = usePopupOpenOnMount(!windowed || pointerOpen);
  const [pointerMotion, setPointerMotion] = useState(pointerOpen);
  const readerOpen = useContext(ShellReaderContext);
  const paused = useContext(PausedRouteContext);
  const present = useIsPresent();
  // The outgoing page is still mounted while Search takes focus.
  const covered = windowed && (paused || readerOpen || !present);
  const slot = useContext(TitlebarSlotContext);
  const shell = windowed && slot ? slot : null;
  const host = useCoveredHost(open && !covered && Boolean(shell));
  // Back uncovers the same graph, already drawn. Only a new pointer
  // interaction should start a fresh transition.
  if (covered && pointerMotion) setPointerMotion(false);
  const [arriving, setArriving] = useState(pointerOpen);
  if (covered && arriving) setArriving(false);
  const drawer = isPhone && !windowed;
  const Root = inline ? InlineRoot : drawer ? Drawer : Dialog;
  const Content = inline ? 'section' : drawer ? DrawerContent : DialogContent;
  const Title = drawer ? DrawerTitle : DialogTitle;
  const Close = drawer ? DrawerClose : DialogClose;
  const [history, setHistory] = useState<{ entries: CitationVisit[]; index: number }>({
    entries: [{ paper, view: initialView, scroll: 0, left: 0 }], index: 0,
  });
  const current = history.entries[history.index];
  const trail = history.entries.slice(0, history.index + 1).map(visit => visit.paper);
  const { view, paper: center } = current;
  const filter = current.filter ?? ALL_CONNECTIONS;
  const search = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const locate = useRef<{ key: string; scroll: number } | null>(null);
  const [graphs, setGraphs] = useState<Record<string, GraphLoad>>(() => (windowed ? withKnownGraph({}, paper) : {}));
  const [isSelectionReady, setIsSelectionReady] = useState(false);
  const [selectedPaperKey, setSelectedPaperKey] = useState<string | null>(null);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  // The node (or its edge) under a mouse: lifted, its edge inked, the rest
  // stepped back. Touch has no hover; a tap focuses instead.
  const [drawerHover, setDrawerHover] = useState<string | null>(null);
  const hover = useRef<{ key: string | null; elements: Map<string, Element[]> }>({ key: null, elements: new Map() });
  const setHoveredKey = useCallback((key: string | null) => {
    if (!windowed) return setDrawerHover(key);
    const state = hover.current;
    if (key === state.key) return;
    if (state.key) state.elements.get(state.key)?.forEach(element => element.removeAttribute('data-hover'));
    state.key = key;
    if (key) state.elements.get(key)?.forEach(element => element.setAttribute('data-hover', ''));
    scrollRef.current?.toggleAttribute('data-link-hovered', Boolean(key));
  }, [windowed]);
  // Opening the window puts a connection under the stationary pointer. Wait
  // for a move before highlighting it and dimming the rest of the map.
  const waitingForMove = useRef(Boolean(returnFocus));
  const hoverProps = (key: string) => ({
    onPointerEnter: (event: ReactPointerEvent) => {
      if ((!windowed || !waitingForMove.current) && event.pointerType === 'mouse') setHoveredKey(key);
    },
    onPointerLeave: () => setHoveredKey(null),
    ...(windowed ? {
      onPointerMove: (event: ReactPointerEvent) => {
        if (event.pointerType === 'mouse') setHoveredKey(key);
      },
      onFocus: (event: ReactFocusEvent<HTMLButtonElement>) => {
        if (event.currentTarget.matches(':focus-visible')) setHoveredKey(key);
      },
      onBlur: () => setHoveredKey(null),
    } : {}),
  });
  // The desktop selection is a connection, not a plot coordinate. Zooming
  // can regroup the same paper into a different point.
  const selectionOrigin = useRef<HTMLButtonElement | null>(null);
  function setView(view: string, key?: string) {
    if (key) locate.current = { key, scroll: scrollRef.current?.scrollTop ?? 0 };
    setFocusedKey(null);
    setHoveredKey(null);
    setHistory(previous => ({ ...previous, entries: previous.entries.map((visit, index) =>
      index === previous.index ? { ...visit, view, scroll: 0, left: 0, trigger: undefined } : visit) }));
  }
  const timelineRef = useRef<CitationTimelineHandle | null>(null);
  // The sideways places a zoomed map's stars hold from one layout to the
  // next, for as long as the fitted map they grew from is the same one.
  const [heldSlots, setHeldSlots] = useState<{ from: object; slots: ReadonlyMap<string, number> } | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  const [lastSwap, setSwap] = useState<MapSwap | null>(null);
  useEffect(() => {
    if (!lastSwap) return undefined;
    // The last label to arrive is done 300ms after the press (citation-index.css).
    const timer = setTimeout(() => setSwap(null), 300);
    return () => clearTimeout(timer);
  }, [lastSwap]);
  const [phase, setPhase] = useState('idle');
  const [travel, setTravel] = useState<{ x: number; y: number; accent: string } | null>(null);
  const [hasTravelled, setHasTravelled] = useState(false);
  const [previousCenter, setPreviousCenter] = useState({ x: 0, y: 0 });
  const [hasSlid, setHasSlid] = useState(true);
  // A hop from a scrolled map (the Mac window, zoomed): for one frame the
  // centre and its chip are placed where they stood in the view, unslid,
  // since the scroll goes back to the start in the same frame.
  const [placing, setPlacing] = useState(false);
  const [placeholderFor, setPlaceholderFor] = useState('');
  // A return from List or a group splitting on zoom can remount stars
  // already in view. Only a new centre gets another entrance.
  const [isMapReturning, setIsMapReturning] = useState(false);
  // A list arrives with the panel only: one reached by switching (Graph and
  // Similar, map and list) just stands there.
  const [hasSwitched, setHasSwitched] = useState(false);

  const closingRef = useRef(false);
  const mountedRef = useRef(false);
  const pendingSelectionRef = useRef<{ paper: Paper; key: string; view: string } | null>(null);
  const paperOrigin = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const viewToggleRef = useRef<HTMLButtonElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  // Back is outside the dialog when the title bar holds it, where Escape
  // would no longer clear a selection or a filter first.
  const homeRef: RefObject<HTMLElement | null> = shell ? popupRef : closeButtonRef;
  const walkTimersRef = useRef<number[]>([]);
  const walkingRef = useRef(false);
  const resizeRef = useRef<{ disconnect: () => void } | null>(null);
  const onCloseRef = useRef(onClose);
  const onPreparePaperRef = useRef(onPreparePaper);
  const onSelectPaperRef = useRef(onSelectPaper);
  const prefersReducedMotion = useMediaQuery('(prefers-reduced-motion: reduce)');
  const { trackEvent } = useAnalyticsConsent();
  // Sent from press handlers, and `open_paper` from the hand-over in
  // finishSelection, never from a render or an effect, so a re-render, the
  // graph's load or a StrictMode remount cannot send one twice. `inView` is
  // the view the press happened in; a switch reports the view it switched to.
  const track = useCallback((action: string, inView = view) => {
    void trackEvent('connections_interact', { action, view: inView });
  }, [trackEvent, view]);

  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);
  useEffect(() => { onPreparePaperRef.current = onPreparePaper; }, [onPreparePaper]);
  useEffect(() => { onSelectPaperRef.current = onSelectPaper; }, [onSelectPaper]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pendingSelectionRef.current = null;
      walkTimersRef.current.forEach(clearTimeout);
      resizeRef.current?.disconnect();
    };
  }, []);

  // A picked paper's preview closes on a press anywhere else, as a popover
  // would. Presses on the preview, or on another star, line or row (which
  // pick their own paper), are left to their own handlers.
  useEffect(() => {
    if (!focusedKey || windowed) return undefined;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Element
        && event.target.closest('.graph-peek, .graph-plot, .related-item')) return;
      setFocusedKey(null);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [focusedKey, windowed]);

  const later = useCallback((ms: number, action: () => void) => {
    walkTimersRef.current.push(setTimeout(() => {
      if (mountedRef.current) action();
    }, ms));
  }, []);

  const finishClose = useCallback(() => {
    if (!mountedRef.current || !closingRef.current) return;
    closingRef.current = false;
    onCloseRef.current();
  }, []);

  const finishSelection = useCallback(() => {
    if (!mountedRef.current) return;
    const pendingSelection = pendingSelectionRef.current;
    if (!pendingSelection) return;
    pendingSelectionRef.current = null;
    closingRef.current = false;
    // Counted at the hand-over, not the press: a sheet removed during its
    // exit opens nothing, and its press must not count as an open.
    track('open_paper', pendingSelection.view);
    onSelectPaperRef.current(pendingSelection.paper);
  }, [track]);

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    pendingSelectionRef.current = null;
    setIsSelectionReady(false);
    setOpen(false);
  }, [setOpen]);

  const requestPaper = useCallback((relatedPaper: Partial<Paper>, paperKey: string, origin?: HTMLElement | null) => {
    if (closingRef.current) return;
    onPreparePaperRef.current?.(relatedPaper as Paper);
    if (windowed) {
      paperOrigin.current = origin ?? null;
      setIsMapReturning(true);
      // Opening a different row does not dismiss the inspector. Dismissing it
      // here would scroll the list away from the button that will regain focus.
      setHistory(previous => ({
        index: previous.index,
        entries: [...previous.entries.slice(0, previous.index),
          { ...previous.entries[previous.index], openedPaper: relatedPaper }],
      }));
      track('open_paper');
      onSelectPaperRef.current(relatedPaper as Paper, origin);
      return;
    }
    pendingSelectionRef.current = { paper: relatedPaper as Paper, key: paperKey, view };
    closingRef.current = true;
    setSelectedPaperKey(paperKey);
    setIsSelectionReady(true);
    setOpen(false);
    // Inline there is no exit to wait for.
    if (inline) finishSelection();
  }, [setOpen, inline, finishSelection, view, windowed, track]);

  // The primitive has finished the exit — the parent hears of it here and
  // nowhere else. A paper chosen from the sheet is handed over; anything
  // else was a dismissal.
  const handleOpenChangeComplete = useCallback((nextOpen: boolean) => {
    if (nextOpen) return;
    if (pendingSelectionRef.current) finishSelection();
    else finishClose();
  }, [finishClose, finishSelection]);

  const centerDoi = getCitationGraphDoi(center);
  const centerEntry = centerDoi ? graphs[centerDoi] : null;
  const pages = centerEntry?.pages;
  const graph = useMemo(() => (pages && combineCitationGraphPages(pages)) || INITIAL_GRAPH, [pages]);
  const connectionCount = graph.references.length + graph.citations.length;
  const hasRows = connectionCount > 0;
  const status = centerEntry?.status ?? 'pending';
  const canRetryPage = status === 'error' || graph.degraded;
  const pageNotice = status === 'error' ? 'Could not load connections.'
    : status === 'signin' ? 'Sign in to load more connections.'
      : graph.degraded ? 'Could not load some connections.' : '';
  const reportedCitations = Math.max(graph.counts.citations, center.citationCountKnown ? center.citationCount ?? 0 : 0);

  // Fetch one page ahead on opening the list. A heavily cited work can have thousands of pages.
  const nextListPage = windowed && open && view === 'list' && status === 'done' && pages?.length === 1 && !graph.degraded ? graph.nextPage : null;
  const fetchingPage = status === 'pending' || Boolean(nextListPage);
  const listContinues = windowed && view === 'list' && status === 'done' && graph.nextPage && !graph.degraded;
  const graphStatus = !centerDoi ? 'unavailable' : hasRows ? 'ready'
    : fetchingPage ? 'loading' : listContinues ? 'ready' : status === 'done' ? 'empty' : status;

  useEffect(() => {
    if (!centerDoi || (centerEntry && centerEntry.status !== 'pending' && !nextListPage)) return;
    let cancelled = false;
    const page = nextListPage ?? centerEntry?.page ?? (windowed ? { page: 1 } : undefined);
    getCitationGraph(center, page).then(result => {
      if (cancelled) return;
      const part = result && windowed ? withoutCentre(result, center) : result ?? INITIAL_GRAPH;
      const pages = storeCitationGraphPage(centerEntry?.pages ?? [], (page?.page ?? 1) - 1, part);
      setGraphs(previous => ({ ...previous, [centerDoi]: { status: 'done', pages } }));
    }).catch(error => {
      if (cancelled) return;
      setGraphs(previous => ({ ...previous, [centerDoi]: { ...centerEntry, page,
        status: isSignInRequiredError(error) ? 'signin' : 'error' } }));
    });
    return () => { cancelled = true; };
  }, [center, centerDoi, centerEntry, windowed, nextListPage]);

  function loadPage(retry: boolean) {
    if (!centerEntry || fetchingPage || (!retry && !graph.nextPage)) return;
    if (windowed && hasRows) setIsMapReturning(true);
    let page = graph.nextPage;
    if (retry) {
      const gap = pages?.findIndex(part => part.degraded) ?? -1;
      page = status === 'error' ? centerEntry.page ?? null : gap > 0 ? pages![gap - 1].nextPage : { page: 1 };
    }
    setGraphs(previous => ({ ...previous, [centerDoi]: { status: 'pending', pages, page: page ?? undefined } }));
  }

  // On the web, a fast response to a new centre should never flash the placeholder.
  useEffect(() => {
    if (windowed || graphStatus !== 'loading') return undefined;
    const timer = setTimeout(() => {
      if (mountedRef.current) setPlaceholderFor(centerDoi);
    }, WALK.PLACEHOLDER);
    return () => clearTimeout(timer);
  }, [windowed, graphStatus, centerDoi]);
  // Keep the old plot inert while the heading and fetch follow the new visit.
  const previous = history.entries[history.index - 1];
  const pendingPages = windowed && view === 'map' && graphStatus === 'loading' && previous?.view === 'map'
    ? graphs[getCitationGraphDoi(previous.paper)]?.pages : undefined;
  const retaining = Boolean(pendingPages?.length);
  const plotCenter = retaining ? previous.paper : center;
  const plotGraph = useMemo(() => pendingPages ? combineCitationGraphPages(pendingPages) ?? graph : graph, [pendingPages, graph]);
  const showPlaceholder = !retaining && graphStatus === 'loading' && (windowed || trail.length === 1 || placeholderFor === centerDoi);
  const measurePlot = useCallback((node: HTMLDivElement | null) => {
    resizeRef.current?.disconnect();
    resizeRef.current = null;
    if (!node || typeof ResizeObserver === 'undefined') return;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (!rect || !mountedRef.current) return;
      // The reader parks the desktop dialog with display:none. Treating its zero
      // box as a resize discards the stars, their zoom and the paper's focus target.
      if (windowed && (!rect.width || !rect.height)) return;
      // A resize can split groups on an existing chart. Their edges are
      // already in place, so the new stars need to appear there too.
      if (windowed && node.querySelector('.graph-branches')) setIsMapReturning(true);
      node.setAttribute('data-resizing', '');
      clearTimeout(settle);
      settle = setTimeout(() => node.removeAttribute('data-resizing'), 200);
      setBox({ width: Math.round(rect.width), height: Math.max(0, Math.round(rect.height) - CITATION_MAP_GEOMETRY.yearRailHeight) });
    });
    observer.observe(node);
    resizeRef.current = { disconnect: () => { clearTimeout(settle); observer.disconnect(); } };
  }, [windowed]);

  const [spacing, setSpacing] = useState<'compressed' | 'proportional'>('compressed');
  const years = useMemo(() => windowed ? publicationYears(plotCenter, plotGraph.references, plotGraph.citations) : [], [plotCenter, plotGraph, windowed]);
  // Two years alone already use the full width of the continuous scale.
  const hasGaps = years.length > 2 && years[years.length - 1] - years[0] + 1 > years.length;
  const columns = spacing === 'compressed' && hasGaps ? years : null;
  const whole = useMemo(() => citationChart({
    width: view === 'map' ? box.width : 0,
    height: box.height,
    mostCited: windowed,
    center: plotCenter,
    references: view === 'map' ? plotGraph.references : [],
    citations: view === 'map' ? plotGraph.citations : [],
  }, columns), [box.width, box.height, plotCenter, plotGraph, windowed, view, columns]);

  // A filter stands its own side of the graph alone. A paper it hides takes no
  // room, joins no group and answers no press. The scales are the whole map's,
  // and a paper with a star there keeps its place, so filtering moves nothing.
  const plotScope = (retaining ? previous.filter : current.filter)?.scope ?? 'all';
  const only = scopeRelation(plotScope);
  const fitted = useMemo(() => (only && whole.ready ? citationChart({
    width: box.width,
    height: box.height,
    mostCited: true,
    only,
    slots: new Map(whole.nodes.map(node => [node.key, node.offset])),
    center: plotCenter,
    references: plotGraph.references,
    citations: plotGraph.citations,
  }, columns) : whole), [only, whole, box.width, box.height, plotCenter, plotGraph, columns]);

  // Where the index filters take the map: the fitted map, and the view that frames each
  // side with the centre. A side with no papers has nowhere to go.
  const jumps = useMemo(() => {
    const centre = whole.overview.filter(spot => spot.relation === 'center');
    const frame = (relation: 'reference' | 'citation') => {
      const side = whole.overview.filter(spot => spot.relation === relation);
      return side.length ? citationMapFrame([...side, ...centre], box, whole.reserve) : null;
    };
    return { all: CITATION_MAP_FITTED, references: frame('reference'), citations: frame('citation') };
  }, [whole.overview, whole.reserve, box]);
  const frameOf = (scope: ConnectionFilter['scope']) => (scope !== 'unmapped' && jumps[scope]) || CITATION_MAP_FITTED;
  const reportView = useCallback((shown: CitationMapView) => {
    const years = citationMapWindow(shown.left, Math.round(box.width * shown.x), box.width, whole.reserve.x);
    timelineRef.current?.show(years.start, years.end);
  }, [box.width, whole.reserve.x]);
  const entries = useMemo(() => windowed ? indexConnections(graph.references, graph.citations) : [], [graph, windowed]);
  const { rows, counts } = useMemo(() => filterConnections(entries, filter), [entries, filter]);
  const orderedSections = useMemo(() => ({
    references: rows.filter(entry => entry.relation === 'reference'),
    citations: rows.filter(entry => entry.relation === 'citation'),
  }), [rows]);
  const largestCount = useMemo(() => entries.reduce((largest, { paper }) =>
    paper.citationCountKnown ? Math.max(largest, paper.citationCount ?? 0) : largest, 0), [entries]);
  const unmapped = useMemo(() => entries.filter(entry => !entry.mapped).length, [entries]);
  const noCoordinates = hasRows && entries.length === unmapped && windowed && view === 'map';
  const plotIndex = retaining ? history.index - 1 : history.index;
  const canZoom = windowed && view === 'map' && graphStatus === 'ready' && whole.ready && !noCoordinates;
  const plotKey = `${plotIndex}:${getCitationGraphDoi(plotCenter)}:${spacing}`;
  const mapZoom = useCitationMapZoom({
    enabled: canZoom || retaining,
    box,
    reserve: whole.reserve,
    scrollRef,
    resetKey: plotKey,
    home: frameOf(plotScope),
    reducedMotion: prefersReducedMotion,
    onView: reportView,
  });
  const isZoomed = mapZoom.zoom.x > 1 || mapZoom.zoom.y > 1;
  // A zoomed map is the same map laid out larger: the stars of the fitted one
  // keep the sideways places they took there, more papers join them, and each
  // of those keeps the place it takes (`heldSlots`), so no star hops back to
  // its year the moment the zoom gives it room.
  const fittedSlots = useMemo(() => new Map([...whole.nodes, ...fitted.nodes].map(node => [node.key, node.offset])), [whole.nodes, fitted.nodes]);
  const slots = isZoomed && heldSlots?.from === whole ? heldSlots.slots : fittedSlots;
  const { width: zoomedWidth, height: zoomedHeight } = mapZoom.size;
  const layout = useMemo(() => (isZoomed ? citationChart({
    width: zoomedWidth,
    height: zoomedHeight,
    mostCited: true,
    only,
    slots,
    fittedWidth: box.width,
    center: plotCenter,
    references: plotGraph.references,
    citations: plotGraph.citations,
  }, columns) : fitted), [isZoomed, zoomedWidth, zoomedHeight, box.width, only, slots, plotCenter, plotGraph, fitted, columns]);
  if (isZoomed) {
    if (!isMapReturning && phase === 'idle') setIsMapReturning(true);
    const next = heldCitationMapSlots(slots, layout.nodes);
    if (next !== slots) setHeldSlots({ from: whole, slots: next });
  } else if (heldSlots) {
    setHeldSlots(null);
  }
  // Two numbers, not an object: the stars' renderer closes over them.
  const plotWidth = isZoomed ? zoomedWidth : box.width;
  const plotHeight = isZoomed ? zoomedHeight : box.height;
  const labels = useMemo(() => windowed ? citationLabels(layout, plotWidth, plotHeight) : null,
    [windowed, layout, plotWidth, plotHeight]);
  const arcs = useMemo(() => windowed ? citationArcs(layout) : null, [windowed, layout]);
  // What the filter took away, moved to where the map in front of it now stands those years and counts.
  const swap = lastSwap?.plot === plotKey ? lastSwap : null;
  const leaving = useMemo(() => {
    if (!swap) return null;
    const stay = new Set(layout.nodes.map(node => node.key));
    const move = (axis: 'x' | 'y', from: number, to: number) => {
      const [before, after] = [from, to].map(size => citationMapSpan(size, axis, whole.reserve[axis]));
      const scale = after.length / before.length;
      return { scale, shift: after.start - before.start * scale };
    };
    const [x, y] = [move('x', swap.width, plotWidth), move('y', swap.height, plotHeight)];
    return {
      were: new Set(swap.layout.nodes.map(node => node.key)),
      years: new Set(swap.layout.yearTicks.map(tick => tick.year)),
      counts: new Set(swap.layout.ticks.map(tick => tick.value)),
      nodes: swap.layout.nodes.filter(node => !stay.has(node.key)),
      place: (node: MapPoint) => ({ x: x.shift + node.x * x.scale, y: y.shift + node.y * y.scale }),
      transform: `translate(${x.shift} ${y.shift}) scale(${x.scale} ${y.scale})`,
    };
  }, [swap, layout, plotWidth, plotHeight, whole.reserve]);
  // The whole range under the map: every paper the scales were drawn for, where the fitted map would stand it.
  const timeline = useMemo(() => {
    const span = citationMapSpan(box.width, 'x', whole.reserve.x);
    const { first, last } = whole.years;
    const yearAt = (x: number) => first + ((x - span.start) / span.length) * (last - first);
    return {
      dots: whole.overview.map((spot, index) => ({
        key: `${spot.relation}:${index}`,
        x: span.start + spot.x * span.length,
        y: spot.y,
        accent: spot.relation === 'center' ? 'var(--accent-primary)' : relationInk(spot.relation),
        centre: spot.relation === 'center',
        hidden: Boolean(only) && spot.relation !== 'center' && spot.relation !== only,
      })),
      years: whole.yearTicks.filter(tick => typeof tick.year === 'number'),
      // Only years with papers: the strip also holds the scale's margin and,
      // beside a centre with no year, its own column.
      describe: (start: number, end: number) => {
        const [min, max] = [Math.ceil(first), Math.floor(last)];
        const year = (x: number) => Math.min(max, Math.max(min, yearAt(x)));
        const label = (value: number) => columns?.[value - 1] ?? value;
        const [from, to] = [label(Math.ceil(year(start))), label(Math.floor(year(end)))];
        const now = label(Math.round(year((start + end) / 2)));
        return { text: to > from ? `${from} to ${to}` : String(now), now, min: label(min), max: label(max) };
      },
    };
  }, [box.width, whole, only, columns]);

  const focusedNode = useMemo(
    () => layout.nodes.find(node => node.key === focusedKey) || null,
    [layout.nodes, focusedKey],
  );
  const listEntries = useMemo(() => ({
    references: buildRelatedPaperEntries(graph.references),
    citations: buildRelatedPaperEntries(graph.citations),
  }), [graph]);
  const offMapCount = listEntries.references.length + listEntries.citations.length - layout.nodes.length;
  const focusedListPaper = useMemo(() => {
    if (focusedNode) return focusedNode.paper;
    const all = [...listEntries.references, ...listEntries.citations];
    return all.find(entry => `list:${entry.key}` === focusedKey)?.paper || null;
  }, [focusedNode, listEntries, focusedKey]);

  const requestCentre = useCallback((targetPaper: Partial<Paper>, origin: { x: number; y: number } | null, currentCenter: { x: number; y: number }, trigger?: CitationVisit['trigger']) => {
    if (walkingRef.current || closingRef.current || !getCitationGraphDoi(targetPaper)) return;
    locate.current = null;
    const scroll = scrollRef.current?.scrollTop ?? 0;
    const left = scrollRef.current?.scrollLeft ?? 0;
    const nextLength = windowed ? history.index + 2 : stepRelatedPaperTrail(history.entries.slice(0, history.index + 1).map(visit => visit.paper), targetPaper).length;
    track(nextLength > history.index + 1 ? 'centre' : 'back');
    const appendToTrail = () => {
      if (windowed) setGraphs(previous => withKnownGraph(previous, targetPaper));
      setHistory(previous => {
        const parents = previous.entries.slice(0, nextLength - 1);
        if (windowed) parents[parents.length - 1] = { ...parents[parents.length - 1], scroll, left, trigger, openedPaper: undefined };
        return { entries: [...parents, { paper: targetPaper, view: windowed ? view : 'map', scroll: 0, left: 0 }], index: parents.length };
      });
    };
    setIsMapReturning(false);
    walkTimersRef.current.forEach(clearTimeout);
    walkTimersRef.current = [];

    setHoveredKey(null);
    // The full-window plot can change both axes and its viewport. Fetch the
    // next graph now and reveal it at its own coordinates when it arrives.
    if (prefersReducedMotion || !origin) {
      appendToTrail();
      setFocusedKey(null);
      return;
    }

    walkingRef.current = true;
    setPhase('leaving');
    setTravel({ x: origin.x, y: origin.y, accent: areaAccentForPaper(targetPaper) });
    setHasTravelled(false);
    later(WALK.SETTLE, () => setHasTravelled(true));
    later(WALK.LEAVE, () => {
      // The mark slides from where the centre stood to the spot its new year
      // and citation count earn, so the departing position is captured here.
      // A zoomed map goes back to the fitted one here, so the spot is taken
      // in the view, and a map that was scrolled places the mark on it before
      // it is let slide.
      const scrolled = { x: scrollRef.current?.scrollLeft ?? 0, y: scrollRef.current?.scrollTop ?? 0 };
      setPlacing(scrolled.x !== 0 || scrolled.y !== 0);
      setPreviousCenter({ x: currentCenter.x - scrolled.x, y: currentCenter.y - scrolled.y });
      setHasSlid(false);
      appendToTrail();
      setFocusedKey(null);
      setTravel(null);
      setPhase('arriving');
      later(WALK.SETTLE, () => {
        setPlacing(false);
        setHasSlid(true);
      });
      later(WALK.LEAVE, () => {
        setPhase('idle');
        walkingRef.current = false;
      });
    });
  }, [later, prefersReducedMotion, track, history, windowed, view, setHoveredKey]);

  const goToVisit = useCallback((index: number) => {
    if (index === history.index || !history.entries[index]) return;
    locate.current = null;
    walkingRef.current = false;
    if (index < history.index) track('back');
    walkTimersRef.current.forEach(clearTimeout);
    walkTimersRef.current = [];
    setPhase('idle');
    setTravel(null);
    setHasSlid(true);
    setPlacing(false);
    setFocusedKey(null);
    setHoveredKey(null);
    // Going back is not a discovery: it does not get the travelling animation.
    setIsMapReturning(windowed);
    setHistory(previous => ({ index, entries: previous.entries.slice(0, index + 1) }));
  }, [history, track, windowed, setHoveredKey]);

  const isWalking = trail.length > 1;
  // A view switch counts only when some graph can show in that view: this
  // centre's, once it loads, or an earlier one Back returns to. Without a
  // DOI, after an error or on an empty first graph, none ever does.
  const canShowGraph = graphStatus === 'ready' || graphStatus === 'loading' || Boolean(graph.nextPage) || isWalking;
  const previousCentre = isWalking ? trail[trail.length - 2] : null;
  const previousIdentity = previousCentre ? getRelatedPaperIdentity(previousCentre) : '';
  const isLeaving = phase === 'leaving';
  const isArriving = phase === 'arriving';

  const graphEmptyLabel = isWalking
    ? ('OpenCitations has no links for this work. That happens with very recent papers, and with anything published where nobody deposits their citations.')
    : ('No linked references or later works were found for this paper.');

  const visibleStatus = graphStatus;
  const isSelectingPaper = Boolean(selectedPaperKey) && isSelectionReady;
  // Which side of the dot the label sits on. Decided from the settled column,
  // so it commits once and the slide below carries the crossing.
  const chipOnLeft = layout.chipSide === 'left';
  const isMap = view === 'map';
  const isList = view === 'list';
  const awaitingFirstPage = !pages?.length && visibleStatus === 'loading';
  const instant = !pointerMotion || covered;
  const arrivingRows = useSkeletonHandover(current, windowed && (isMap ? visibleStatus === 'loading' : awaitingFirstPage), instant,
    () => (isMap ? rows : [...orderedSections.references, ...orderedSections.citations]).map(entry => entry.key));
  // A map kept from the last centre never showed the placeholders.
  const mapHandover = useSkeletonHandover(current, windowed && isMap && showPlaceholder, instant, () => []);
  // Only the short states shrink the sheet: a map that is still loading keeps
  // its frame, because the frame is what the loading state is made of.
  const sheetStatus = visibleStatus === 'loading' ? 'ready' : visibleStatus;

  const byPaper = useMemo(() => {
    const keys = { reference: new Map<Partial<Paper>, string>(), citation: new Map<Partial<Paper>, string>() };
    for (const entry of entries) keys[entry.relation].set(entry.paper, entry.key);
    return keys;
  }, [entries]);

  // A point can stand for several papers at this scale. Keep a selected group
  // intact while zooming, even when its members split into separate stars.
  const { pointFor, members } = useMemo(() => {
    const pointFor = new Map<string, string>();
    const members = new Map<string, Set<string>>();
    function link(point: string, entry: { paper: Partial<Paper>; relation: ConnectionEntry['relation'] }) {
      const row = byPaper[entry.relation].get(entry.paper);
      if (!row) return;
      pointFor.set(row, point);
      if (!members.has(point)) members.set(point, new Set());
      members.get(point)!.add(row);
    }
    if (windowed) {
      for (const node of layout.nodes) {
        link(node.key, node);
        for (const neighbor of node.neighbors) link(node.key, neighbor);
      }
      for (const neighbor of layout.centerNeighbors) link('center', neighbor);
    }
    return { pointFor, members };
  }, [layout, byPaper, windowed]);
  // Back fits the map, so a paper that had its own star can now share a point.
  const centreTrigger = (key: string) => {
    const row = members.get(key)?.values().next().value;
    return { row: row ?? key, onPlot: row !== undefined };
  };
  const pointButton = useCallback((row: string) => {
    const point = pointFor.get(row);
    return point ? scrollRef.current?.closest('.graph-stage')?.querySelector<HTMLButtonElement>(`[data-node-key="${CSS.escape(point)}"]:enabled`) : null;
  }, [pointFor]);
  // The paper dialog returns focus to its opener. If the window changed size
  // while reading, that star may now belong to a group with a different button.
  useLayoutEffect(() => {
    if (detail || covered || !paperOrigin.current || !current.openedPaper) return;
    const origin = paperOrigin.current;
    paperOrigin.current = null;
    if (origin.isConnected) return;
    const row = byPaper.reference.get(current.openedPaper) ?? byPaper.citation.get(current.openedPaper);
    const target = row ? pointButton(row) : null;
    (target ?? homeRef.current)?.focus({ preventScroll: true });
  }, [byPaper, covered, current.openedPaper, detail, homeRef, pointButton]);
  const previousVisits = useRef(history.index);
  useLayoutEffect(() => {
    const depth = history.index;
    if (windowed && previousVisits.current !== depth) {
      // A map its filter framed is already in place.
      if (!retaining && !isZoomed) scrollRef.current?.scrollTo(current.left, current.scroll);
      const { trigger } = current;
      const target = trigger && (trigger.onPlot ? pointButton(trigger.row)
        : popupRef.current?.querySelector<HTMLButtonElement>(`[data-centre="${CSS.escape(trigger.row)}"]`));
      (target ?? homeRef.current)?.focus({ preventScroll: true });
      if (target && (trigger?.onPlot || target.closest('.graph-index'))) target.scrollIntoView({ block: 'nearest' });
    }
    previousVisits.current = depth;
  }, [current, history.index, homeRef, pointButton, windowed, retaining, isZoomed]);

  const matches = useMemo(() => rows.length === entries.length ? null
    : new Set(rows.map(row => pointFor.get(row.key))), [rows, entries.length, pointFor]);
  const focusedEntry = entries.find(entry => entry.key === focusedKey);
  const pointKey = (key: string | null) => key && (pointFor.get(key) ?? key);
  const litKey = pointKey(windowed ? focusedKey : drawerHover || focusedKey);
  useLayoutEffect(() => {
    if (!windowed) return;
    if (!isMap) {
      hover.current.elements.clear();
      return;
    }
    const workspace = scrollRef.current?.closest('.graph-workspace');
    if (!workspace) return;
    const elements = new Map<string, Element[]>();
    for (const element of workspace.querySelectorAll<HTMLElement>('[data-node-key], [data-link-key], [data-open-key]')) {
      const { nodeKey, linkKey, openKey } = element.dataset;
      const key = nodeKey ?? linkKey ?? (openKey && pointFor.get(openKey));
      if (!key) continue;
      if (!elements.has(key)) elements.set(key, []);
      const linked = elements.get(key)!;
      linked.push(element);
      // A hovered row keeps its own identity when zoom splits a group.
      if (openKey) elements.set(openKey, linked);
    }
    const previous = hover.current.key;
    setHoveredKey(null);
    hover.current.elements = elements;
    if (previous && elements.has(previous)) setHoveredKey(previous);
  }, [windowed, isMap, pointFor, rows, focusedKey, setHoveredKey]);
  // Leaving a search or a group keeps the side of the graph on view.
  const unsearched: ConnectionFilter = { ...ALL_CONNECTIONS, order: filter.order, scope: filter.scope === 'unmapped' ? 'all' : filter.scope };
  const changeFilter = (next: ConnectionFilter, animate = false) => {
    locate.current = null;
    if (isList && scrollRef.current) scrollRef.current.scrollTop = 0;
    if (!windowed || (focusedEntry && !filterConnections([focusedEntry], next).rows.length)) setFocusedKey(null);
    setHoveredKey(null);
    setHistory(previous => ({ ...previous, entries: previous.entries.map((visit, index) =>
      index === previous.index ? { ...visit, filter: next } : visit) }));
    if (canZoom && scopeRelation(next.scope) !== only) {
      const fading = scrollRef.current?.querySelector('div.graph-leaving');
      setIsMapReturning(true);
      setSwap(animate && !prefersReducedMotion && labels && arcs ? {
        id: (lastSwap?.id ?? 0) + 1,
        from: fading ? Number(getComputedStyle(fading).opacity) : 0,
        plot: plotKey, width: plotWidth, height: plotHeight, layout, labels, arcs,
      } : null);
      mapZoom.showSide(frameOf(next.scope), animate);
    }
  };
  const showGroup = (point: string) => {
    const group = members.get(point);
    if (!group) return;
    changeFilter({ ...unsearched, group });
    search.current?.focus();
  };
  const showDetails = (key: string, anchor: HTMLButtonElement, animate: boolean) => {
    if (isLeaving || selectedPaperKey) return;
    const row = members.get(key)?.values().next().value ?? key;
    if (focusedKey === row) {
      setFocusedKey(null);
      return;
    }
    if (windowed && !rows.some(entry => entry.key === row)) {
      changeFilter(unsearched);
    }
    track('select_node');
    setFocusedKey(row);
    if (!windowed) return;
    selectionOrigin.current = anchor;
    setIsMapReturning(true);
    const point = pointFor.get(row);
    if (point && isZoomed) {
      const node = point === 'center' ? { x: layout.centerX, y: layout.centerY } : layout.nodes.find(candidate => candidate.key === point);
      const scroll = scrollRef.current;
      if (node && scroll && (node.x - scroll.scrollLeft < 55 || node.x - scroll.scrollLeft > box.width - 12 ||
        node.y - scroll.scrollTop < 24 || node.y - scroll.scrollTop > box.height - 12)) {
        mapZoom.flyTo({ ...mapZoom.zoom, left: node.x - box.width / 2, top: node.y - box.height / 2 }, animate);
      }
    }
  };
  const returnToSelection = (key: string) => {
    const trigger = selectionOrigin.current;
    return trigger?.isConnected ? trigger : pointButton(key) ?? search.current;
  };
  const dismissSelection = () => {
    const target = focusedKey && returnToSelection(focusedKey);
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    setFocusedKey(null);
  };
  // Keep the connection under the reader's hand when they use Show on map
  // and switch back. The two views use the same stable row key.
  const revealConnection = useEffectEvent((key: string, anchor: HTMLButtonElement, scroll: number) => {
    const list = anchor.closest<HTMLElement>('.graph-table');
    if (list) {
      list.scrollTop = scroll;
      // Another page on the map can change this paper's place in the sorted list.
      const row = anchor.getBoundingClientRect();
      const view = list.getBoundingClientRect();
      const header = anchor.closest('section')?.querySelector('.graph-table-head');
      if (row.top > view.bottom || row.bottom < (header?.getBoundingClientRect().bottom ?? view.top)) {
        anchor.scrollIntoView({ block: 'nearest' });
      }
    } else anchor.scrollIntoView({ block: 'nearest' });
    anchor.focus({ preventScroll: true });
    if (isMap) showDetails(key, anchor, false);
  });
  useLayoutEffect(() => {
    if (!locate.current) return;
    const { key, scroll } = locate.current;
    if (!isMap) locate.current = null;
    const container = isMap ? search.current?.closest('.graph-index') : scrollRef.current;
    const anchor = container?.querySelector<HTMLButtonElement>(`[data-open-key="${CSS.escape(key)}"]`);
    if (anchor) revealConnection(key, anchor, scroll);
  }, [isMap]);
  const menu = useDesktopMenu();
  const connectionMenu = (related: Partial<Paper>, key: string, mapped = false) =>
    menu('Connection actions', (trigger, afterClose) => (
      <>
        <ContextMenuItem aria-keyshortcuts="Meta+O" disabled={Boolean(selectedPaperKey) || isLeaving}
          onClick={() => afterClose(() => requestPaper(related, key, focusedKey === key ? returnToSelection(key) : trigger))}>
          <ArrowSquareOut size={15} />Open paper
        </ContextMenuItem>
        {mapped && <ContextMenuItem aria-keyshortcuts="Shift+Meta+G"
          onClick={() => afterClose(() => setView('map', key))}>
          <Graph size={15} />Show on map
        </ContextMenuItem>}
        {key !== 'center' && getCitationGraphDoi(related) && <ContextMenuItem aria-keyshortcuts="Meta+G" disabled={Boolean(selectedPaperKey) || phase !== 'idle'}
          onClick={() => afterClose(() => requestCentre(related, null, { x: layout.centerX, y: layout.centerY }, centreTrigger(key)))}>
          <Crosshair size={15} />Centre the graph here
        </ContextMenuItem>}
        {onPickList && <ContextMenuItem aria-keyshortcuts="Shift+Meta+S" onClick={() => afterClose(() => { void onPickList(related as Paper, 'connections'); })}>
          <BookmarkSimple size={15} />Save to list…
        </ContextMenuItem>}
        <PaperCopyItems paper={related} />
        <ContextMenuCopy value={papersToBibTeX([related])} shortcut="Meta+B">Copy BibTeX</ContextMenuCopy>
      </>
    ));

  // The link goes with the map, so focus lands on the switch it pressed.
  const showList = () => {
    track('switch_view', 'list');
    setHasSwitched(true);
    setView('list');
    viewToggleRef.current?.focus();
  };

  const zoomPercent = Math.round(Math.sqrt(mapZoom.zoom.x * mapZoom.zoom.y) * 100);
  // A hop from a scrolled map holds the chip with its mark until both slide.
  const chipAt = placing && isArriving && !hasSlid ? previousCenter : { x: layout.centerX, y: layout.centerY };
  const centerLabel = labels?.get('center');

  const findConnections = () => {
    search.current?.focus();
    search.current?.select();
  };
  const zoomLimit = mapZoom.zoom.x >= DESKTOP_CITATION_MAP.maxZoomX && mapZoom.zoom.y >= DESKTOP_CITATION_MAP.maxZoomY;
  const mapMenu = (group?: string) => menu(group ? 'Paper group' : 'Map actions', (_trigger, afterClose) => (
    <>
      {group && <ContextMenuItem aria-keyshortcuts="Meta+O" onClick={() => afterClose(() => showGroup(group))}>
        <Stack size={15} />Show papers at this point
      </ContextMenuItem>}
      <ContextMenuItem aria-keyshortcuts="Meta+F" onClick={() => afterClose(findConnections)}>
        <MagnifyingGlass size={15} />Find connections
      </ContextMenuItem>
      <ContextMenuItem aria-keyshortcuts="Meta+0" disabled={!isZoomed} onClick={() => mapZoom.flyTo(CITATION_MAP_FITTED, false)}>
        <CornersOut size={15} />Fit the map
      </ContextMenuItem>
      <ContextMenuItem aria-keyshortcuts="Meta+=" disabled={!canZoom || zoomLimit} onClick={() => mapZoom.zoomBy(DESKTOP_CITATION_MAP.step, false)}>
        <Plus size={15} />Zoom in
      </ContextMenuItem>
      <ContextMenuItem aria-keyshortcuts="Meta+-" disabled={!isZoomed} onClick={() => mapZoom.zoomBy(1 / DESKTOP_CITATION_MAP.step, false)}>
        <Minus size={15} />Zoom out
      </ContextMenuItem>
      <ContextMenuItem aria-keyshortcuts="Meta+L" onClick={() => afterClose(showList)}>
        <ListBullets size={15} />View full list
      </ContextMenuItem>
      {isWalking && <ContextMenuItem aria-keyshortcuts="Meta+ArrowLeft" onClick={() => afterClose(() => goToVisit(0))}>
        <ArrowLeft size={15} />Return to starting paper
      </ContextMenuItem>}
    </>
  ));

  const overlap = labels?.get('overlap');
  const otherCount = layout.centerNeighbors.length;
  const otherLabel = `Show ${otherCount} other ${otherCount === 1 ? 'paper' : 'papers'} at this point`;
  const otherText = overlap ? `+${otherCount}` : `${otherCount} at centre`;
  const renderOtherPapers = () => windowed && otherCount > 0 && (
    <button type="button" data-node-key="center"
      className={overlap ? `graph-node graph-center-group${litKey === 'center' ? ' is-hovered' : ''}` : 'graph-off-map'}
      style={overlap && { left: overlap.x, top: overlap.y, width: overlap.width, transformOrigin: `${layout.centerX - overlap.x}px ${layout.centerY - overlap.y}px` }}
      {...hoverProps('center')} {...mapMenu('center')}
      disabled={Boolean(selectedPaperKey) || isLeaving}
      onClick={() => showGroup('center')} aria-label={`${otherText}. ${otherLabel}`} title={otherLabel}>
      {overlap ? <span className="graph-point-count">{otherText}</span> : otherText}
    </button>
  );
  const renderMark = (node: MapPoint, label: ReturnType<NonNullable<typeof labels>['get']>, late?: boolean) => {
    const author = nodeAuthorLabel(node.paper, windowed);
    return (
      <>
        <span className="graph-node-dot" aria-hidden="true">
          <svg className="graph-node-star" viewBox="0 0 24 24"><path d={STAR_PATH} /></svg>
        </span>
        {windowed ? label && (
          <span className={late ? 'graph-node-label is-late' : 'graph-node-label'} aria-hidden="true" data-align={label.side}
            style={{ left: label.x - node.x + 12, top: label.y - node.y + 12, width: label.width }}>
            {!label.compact && <strong lang={node.paper.language}>{citationTitle(node.paper.title)}</strong>}{' '}
            <span><b>{author || (label.compact ? citationTitle(node.paper.title) : '')}</b> {node.paper.year}</span>
          </span>
        ) : <span className="graph-node-label" aria-hidden="true"><b>{author}</b> {node.paper.year}</span>}
      </>
    );
  };
  const renderNode = (node: MapPoint) => {
    const isFocused = windowed ? pointKey(focusedKey) === node.key : focusedKey === node.key;
    const picked = windowed && focusedKey && litKey === node.key;
    const accent = windowed ? relationInk(pointRelation(node)) : areaAccentForPaper(node.paper);
    const label = labels?.get(node.key);
    const descending = isArriving && getRelatedPaperIdentity(node.paper) === previousIdentity;
    const travelling = isLeaving && travel;
    const classes = ['graph-node'];
    if (isFocused) classes.push('is-focused');
    if (picked) classes.push('is-picked');
    if (litKey === node.key || (!windowed && isFocused)) classes.push('is-hovered');
    if (matches && !matches.has(node.key)) classes.push('is-filtered');
    if (windowed ? !label : node.labelHidden) classes.push('is-label-hidden');
    if (travelling) classes.push(isFocused ? 'is-travelling' : 'is-fading');
    else if (descending) classes.push(node.relation === 'reference' ? 'is-arriving-up' : 'is-arriving-down');
    // Only a star the zoom or a filter brought in is revealed; one that was already
    // there keeps its class, or its entrance would play again at every crossing.
    else classes.push((leaving ? !leaving.were.has(node.key) : isZoomed && !fittedSlots.has(node.key)) ? 'is-revealed' : 'is-entering');

    const style: CSSProperties = {
      top: `${node.y - CITATION_MAP_GEOMETRY.minGap / 2}px`,
      height: `${CITATION_MAP_GEOMETRY.minGap}px`,
      '--node-delay': `${node.delay}ms`,
      '--node-accent': accent,
    };
    if (windowed && !isMapReturning) style['--branch-from'] = `${layout.centerX - node.x}px ${layout.centerY - node.y}px`;
    // The star's 24px cell is centred on the node's point.
    if (node.side === 'left') style.right = `${plotWidth - node.x - 12}px`;
    else style.left = `${node.x - 12}px`;

    if (windowed && node.neighbors.length) return (
      <button type="button" className={classes.join(' ')} key={node.key}
        style={style} data-node-key={node.key} aria-label={`Show ${node.neighbors.length + 1} papers at this point`}
        {...hoverProps(node.key)} {...mapMenu(node.key)} disabled={Boolean(selectedPaperKey) || isLeaving}
        onClick={() => showGroup(node.key)}>
        <span className="graph-point-count">{node.neighbors.length + 1}</span>
      </button>
    );

    const author = nodeAuthorLabel(node.paper, windowed);
    const citations = windowed ? citationLabel(node.paper, countFormatter) : node.paper.citationCountKnown
      ? `${formatCount(node.paper.citationCount, locale)} citations`
      : 'citations unknown';

    // Voice commands can use the words on the mark in the same order. For
    // shortened labels, the description and tooltip include the full title.
    const title = label && (!label.compact || !author) ? citationTitle(node.paper.title) : node.paper.title;
    const byline = [author, node.paper.year || 'year unknown'].filter(Boolean).join(' ');
    const trigger = (
      <TooltipTrigger key={node.key} payload={node.paper} disabled={isFocused}
        render={(
          <Toggle
            className={classes.join(' ')}
            {...hoverProps(node.key)}
            {...connectionMenu(node.paper, node.key)}
            data-side={node.side}
            data-relation={node.relation}
            data-node-key={node.key}
            style={style}
            onClick={event => showDetails(node.key, event.currentTarget, event.detail > 0)}
            disabled={Boolean(selectedPaperKey) || isLeaving}
            pressed={isFocused}
            aria-label={windowed ? `${title}, ${byline}, ${RELATION_LABEL[node.relation]}, ${citations}`
              : `${node.paper.title} · ${RELATION_LABEL[node.relation]} · ${byline} · ${citations}`}
            aria-description={title !== node.paper.title ? node.paper.title : undefined}
          />
        )}
      >
        {renderMark(node, label, swap ? !swap.labels.has(node.key) : undefined)}
      </TooltipTrigger>
    );
    if (windowed) return trigger;
    return (
      <Tooltip key={node.key} disabled={isFocused}>
        {trigger}
        <TooltipContent lang={node.paper.language}>{node.paper.title}</TooltipContent>
      </Tooltip>
    );
  };

  const renderPeek = () => {
    const peekPaper = focusedListPaper;
    if (!peekPaper) return null;
    const canCentre = Boolean(getCitationGraphDoi(peekPaper));
    const openKey = focusedNode ? focusedNode.key : focusedKey;

    const byline = [
      peekPaper.authors!.length > 0
        ? `${nodeAuthorLabel(peekPaper)}${peekPaper.authors!.length > 1 ? ' et al.' : ''}`
        : null,
      peekPaper.year,
      peekPaper.citationCountKnown
        ? `${formatCount(peekPaper.citationCount, locale)} ${'citations'}`
        : ('citations unknown'),
    ].filter(Boolean).join(' · ');

    // One slim strip over the foot of the plot, so the graph stays in view:
    // the title, who and when, and the two things to do with this paper.
    return (
      <div className={`graph-peek ${isLeaving ? 'is-leaving' : ''}`}>
        <div className="graph-peek-copy">
          <strong className="graph-peek-title" lang={peekPaper.language}><ScientificText>{peekPaper.title}</ScientificText></strong>
          <small className="graph-peek-byline">{byline}</small>
        </div>
        <Button
          variant="outline"
          size="icon-sm"
          onClick={event => requestCentre(peekPaper, event.detail ? focusedNode : null, { x: layout.centerX, y: layout.centerY })}
          disabled={!canCentre || Boolean(selectedPaperKey) || phase !== 'idle'}
          aria-label={canCentre ? 'Centre the graph here' : 'Centre the graph here (this work has no DOI to follow)'}
          title={canCentre ? 'Centre here' : ('This work has no DOI to follow')}
        >
          <Crosshair size={16} aria-hidden="true" />
        </Button>
        <Button
          size="icon-sm"
          onClick={() => requestPaper(peekPaper, openKey || getRelatedPaperIdentity(peekPaper))}
          disabled={Boolean(selectedPaperKey)}
          aria-label={'Open paper'}
          title={'Open'}
        >
          <ArrowRight size={16} aria-hidden="true" />
        </Button>
        <button
          type="button"
          className="graph-peek-close"
          onClick={() => setFocusedKey(null)}
          aria-label={'Close details'}
        >
          <X size={15} />
        </button>
      </div>
    );
  };

  // A press on the map picks the link nearest it; the stars' own buttons are
  // the way in for the keyboard and assistive tech.
  const linkAt = (event: ReactMouseEvent<HTMLDivElement>, reach: number) => {
    // The lines and rails ignore pointer events, so offsets are plot coordinates.
    const point = { x: event.nativeEvent.offsetX, y: event.nativeEvent.offsetY };
    return arcs ? arcs.nearest(point)
      : nearestCitationLink(layout.nodes, { x: layout.centerX, y: layout.centerY }, point, reach);
  };
  const pickLink = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (graphStatus !== 'ready' || selectedPaperKey || isLeaving) return;
    if (event.target instanceof Element && event.target.closest('.graph-node, .graph-mark, .graph-chip')) return;
    const key = linkAt(event, 20);
    const anchor = key && event.currentTarget.querySelector<HTMLButtonElement>(`[data-node-key="${CSS.escape(key)}"]`);
    if (anchor) anchor.click();
    else setFocusedKey(null);
  };
  const hoverLink = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse' || graphStatus !== 'ready') return;
    if (event.target instanceof Element && event.target.closest('.graph-node')) return;
    if (event.target instanceof Element && event.target.closest('.graph-mark, .graph-chip')) {
      setHoveredKey(null);
      return;
    }
    setHoveredKey(linkAt(event, 8));
  };
  const linkHovered = Boolean(drawerHover) && graphStatus === 'ready';
  const showOffMap = isMap && graphStatus === 'ready' && layout.ready && offMapCount > 0;
  const offMapLabel = offMapCount === 1 ? '1 more paper in the list' : `${offMapCount} more papers in the list`;

  const renderMap = () => (
    <div inert={retaining} className={`graph-map ${isMapReturning ? 'is-returning' : ''}`}>
      {windowed && <div className="graph-map-tools">
        <span className="graph-map-label">Citations</span>
        {hasGaps && <DropdownMenu>
          <DropdownMenuTrigger render={<Button className="graph-spacing" size="sm" variant="ghost">
            <CalendarDots size={15} aria-hidden="true" />
            {columns ? 'Year gaps compressed' : 'Proportional years'} <CaretDown size={12} aria-hidden="true" />
          </Button>} />
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={spacing} onValueChange={(value: typeof spacing) => {
              setIsMapReturning(true);
              setSpacing(value);
            }}>
              <DropdownMenuRadioItem value="compressed" closeOnClick>Compress gaps between years</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="proportional" closeOnClick>Use proportional spacing</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>}
      <div className="graph-viewport" ref={measurePlot}>
      <div
        className="graph-scroll"
        {...(canZoom && mapMenu())}
        ref={scrollRef}
        // A region that scrolls is reachable and scrollable from the keyboard.
        {...(canZoom && { tabIndex: 0, role: 'group', 'aria-label': 'Citation map' })}
        aria-description={canZoom
          ? `Citations on a logarithmic scale. ${columns ? 'Publication years are evenly spaced. Years with no papers are omitted.' : 'Years use proportional spacing.'}`
          : undefined}
        data-pannable={isZoomed ? '' : undefined}
        data-placing={placing ? '' : undefined}
      >
      <div
        className="graph-plot"
        key={windowed ? plotIndex : undefined}
        style={{ width: plotWidth || '100%', height: plotHeight || `calc(100% - ${CITATION_MAP_GEOMETRY.yearRailHeight}px)`, '--graph-from': swap?.from }}
        data-zoomed={isZoomed ? '' : undefined}
        data-link-hovered={linkHovered ? '' : undefined}
        // The drawer's swipe takes the pointer on any press that is not a
        // button, and the click would never reach the map. It still swipes
        // from the grabber and the header.
        onPointerDown={event => event.stopPropagation()}
        onClick={pickLink}
        onPointerMove={hoverLink}
        onPointerLeave={() => setHoveredKey(null)}
      >
        {windowed && (showPlaceholder || mapHandover) && <MapSkeleton leaving={!showPlaceholder} />}
        {!windowed && layout.ready && showPlaceholder && Array.from({ length: 12 }, (_, index) => {
          const before = index < 6;
          const columns = 6;
          const half = Math.max(0, box.width / 2 - 70);
          return (
            <span
              key={`skeleton-${index}`}
              className="graph-skeleton"
              aria-hidden="true"
              style={{
                left: `${(before ? 50 : box.width / 2 + 20) + ((index % columns) + 0.5) / columns * half}px`,
                top: `${box.height * (0.25 + ((index * 37) % 50) / 100)}px`,
                '--skeleton-delay': `${index * 70}ms`,
              }}
            />
          );
        })}

        {layout.ready && (!windowed || retaining || graphStatus === 'ready') && (
          <>
            <svg className="graph-lines" width={plotWidth} height={plotHeight} aria-hidden="true">
              <g className="graph-lines-plot">
              {layout.yearTicks.map(tick => (
                <line key={`year-${tick.year}`} className="graph-grid" x1={tick.x} y1={layout.plot.top} x2={tick.x} y2={layout.plot.bottom} />
              ))}
              {layout.ticks.map(tick => (
                <line key={`tick-${tick.value}`} className="graph-grid graph-grid--scale" x1={layout.plot.left} y1={tick.y} x2={layout.plot.right} y2={tick.y} />
              ))}
              {/* The centre paper's year, top to bottom. */}
              <line className="graph-now" x1={layout.centerX} y1={layout.plot.top} x2={layout.centerX} y2={layout.plot.bottom} />
              {swap && leaving && (
                <g key={swap.id} className="graph-leaving" data-dense={swap.layout.nodes.length > 24 || undefined} transform={leaving.transform}>
                  {leaving.nodes.map(node => (
                    <g key={node.key} className="graph-link" style={{ '--edge-accent': relationInk(pointRelation(node)) }}>
                      <path className="graph-edge" d={swap.arcs.paths.get(node.key)?.path} />
                    </g>
                  ))}
                </g>
              )}
              {arcs ? (
                <g className="graph-branches" data-dense={layout.nodes.length > 24 || undefined} style={isMapReturning ? undefined : { transformOrigin: `${layout.centerX}px ${layout.centerY}px` }}>
                  {layout.nodes.map(node => {
                    const arc = arcs.paths.get(node.key);
                    if (!arc) return null;
                    const relation = pointRelation(node);
                    const lit = litKey === node.key;
                    const dim = !lit && (litKey || (matches && !matches.has(node.key)));
                    return (
                      <g key={node.key} data-link-key={node.key} className={`graph-link ${leaving && !leaving.were.has(node.key) ? 'is-revealed' : ''} ${lit ? 'is-hovered' : dim ? 'is-dimmed' : ''} ${isLeaving ? 'is-gone' : ''}`}
                        style={{ '--edge-accent': relationInk(relation) }}>
                        <path className="graph-edge" d={arc.path} />
                        {relation && arc.arrow && <path className={`graph-arrow ${leaving ? 'is-late' : ''}`} d="M-3.5 -4 L1 0 L-3.5 4" transform={arc.arrow} />}
                      </g>
                    );
                  })}
                </g>
              ) : layout.nodes.map(node => {
                const curve = `M${layout.centerX},${layout.centerY} L${node.x},${node.y}`;
                return (
                  <path
                    key={`edge-${node.key}`}
                    className={`graph-edge ${focusedKey === node.key ? 'is-focused' : ''} ${litKey === node.key ? 'is-hovered' : ''} ${(litKey && litKey !== node.key) || (matches && !matches.has(node.key)) ? 'is-dimmed' : ''} ${isLeaving ? 'is-gone' : ''}`}
                    d={curve}
                    style={{ '--edge-delay': `${isZoomed ? 0 : node.edgeDelay}ms`, '--edge-accent': areaAccentForPaper(node.paper) }}
                  />
                );
              })}
              </g>
            </svg>

            {/* In the Mac window the scale rides the view's left edge and its
                name the corner, while the map scrolls under them
                (paper-card.css); anywhere else the rails are not boxes at all. */}
            {!windowed && <div className="graph-rail graph-rail--corner">
              <span className="graph-scale-name">{'Citations'}</span>
            </div>}
            {/* The plot's height on the rail itself, the one box that reads it:
                set on the plot, a value that changes every frame of a zoom
                would restyle every star. */}
            <div className="graph-rail" style={{ '--plot-height': `${plotHeight}px` }}>
              {layout.ticks.map(tick => (
                <span key={`scale-${tick.value}`} className={`graph-scale-tick ${leaving && !leaving.counts.has(tick.value) ? 'is-late' : ''}`} style={{ top: `${tick.y}px` }}>{tick.label}</span>
              ))}
            </div>
            {/* The column each of these stands in is handed over as
                `--mark-x` / `--chip-x`, which paper-card.css puts on the
                native `translate` property and transitions. That is what
                makes the centre MOVE when the neighbourhood arrives and
                builds the axis under it, instead of teleporting 533px
                across the plot in one frame. */}
            <div
              className={`graph-mark ${isLeaving ? 'is-gone' : ''} ${isArriving ? 'is-sliding' : ''}`}
              style={{
                '--mark-x': `${(isArriving && !hasSlid ? previousCenter.x : layout.centerX) - 8}px`,
                '--mark-y': `${(isArriving && !hasSlid ? previousCenter.y : layout.centerY) - 8}px`,
              }}
            />
            {overlap && renderOtherPapers()}
            {windowed ? centerLabel && <span className={`graph-chip ${isLeaving ? 'is-gone' : ''}`}
              style={{
                '--chip-x': `${centerLabel.x + chipAt.x - layout.centerX}px`,
                '--chip-y': `${centerLabel.y + chipAt.y - layout.centerY}px`,
                width: centerLabel.width,
                // A zoom keeps it as far from the centre as it stands now.
                transformOrigin: `${layout.centerX - centerLabel.x}px ${layout.centerY - centerLabel.y}px`,
              }}>
              <strong>{plotIndex ? 'Centre' : 'This paper'}</strong>
              {!centerLabel.compact && <span>{citationLabel(plotCenter, countFormatter)}</span>}
            </span> : layout.chipSide && <span
              className={`graph-chip ${isLeaving ? 'is-gone' : ''}`}
              data-side={chipOnLeft ? 'left' : 'right'}
              style={{
                // Both sides are measured from the same edge, so crossing over
                // is one value changing rather than two anchors swapping.
                '--chip-x': chipOnLeft
                  ? `calc(${chipAt.x - 16}px - 100%)`
                  : `${chipAt.x + 16}px`,
                '--chip-y': `${chipAt.y}px`,
              }}
            >
              {[isWalking ? 'Centre' : 'This paper', plotCenter.year].filter(Boolean).join(' · ')}
            </span>}

            {swap && leaving && (
              <div key={swap.id} className="graph-leaving" aria-hidden="true">
                {leaving.nodes.map(node => {
                  const at = leaving.place(node);
                  return (
                    <span key={node.key} className="graph-node" data-relation={node.relation}
                      style={{ left: at.x - 12, top: at.y - 12, height: 24, '--node-accent': relationInk(pointRelation(node)) }}>
                      {node.neighbors.length ? <span className="graph-point-count">{node.neighbors.length + 1}</span>
                        : renderMark(node, swap.labels.get(node.key))}
                    </span>
                  );
                })}
              </div>
            )}
            {(retaining || graphStatus === 'ready') && (windowed
              ? <MapTooltips>{layout.nodes.map(renderNode)}</MapTooltips>
              : layout.nodes.map(renderNode))}

            {travel && (
              <span
                className="graph-travel"
                aria-hidden="true"
                style={{
                  translate: `${hasTravelled ? layout.centerX : travel.x}px ${hasTravelled ? layout.centerY : travel.y}px`,
                  background: hasTravelled ? 'var(--accent-primary)' : travel.accent,
                  transform: `scale(${hasTravelled ? 1.45 : 1.28})`,
                }}
              />
            )}
          </>
        )}
      </div>

      {/* Years along the bottom; the citation scale is labelled up the left
          of the plot (`graph-scale-tick`). */}
      <div className="graph-axis" style={{ width: plotWidth || undefined }}>
        {(!windowed || retaining || graphStatus === 'ready') && layout.yearTicks.map(tick => (
          <span key={`year-${tick.year}`} className={`graph-axis-tick ${leaving && !leaving.years.has(tick.year) ? 'is-late' : ''}`} data-current={tick.year === plotCenter.year || undefined}
            style={{ left: `${tick.x}px` }}>{tick.year}</span>
        ))}
      </div>
      </div>
      {canZoom && (
        <div className="graph-zoom" role="group" aria-label="Zoom">
          {/* A press with a pointer eases; Enter or Space lands at once
              (`event.detail` counts the pointer's clicks). A button that
              disables itself under the focus keeps it. */}
          <Button variant="ghost" size="icon-sm" onClick={event => mapZoom.zoomBy(1 / DESKTOP_CITATION_MAP.step, event.detail > 0)} disabled={!isZoomed} focusableWhenDisabled aria-label="Zoom out" title={`Zoom out (${desktopShortcut('⌘−')})`}>
            <Minus size={14} aria-hidden="true" />
          </Button>
          <ZoomReadout percent={zoomPercent} />
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={event => mapZoom.zoomBy(DESKTOP_CITATION_MAP.step, event.detail > 0)}
            disabled={zoomLimit}
            focusableWhenDisabled
            aria-label="Zoom in"
            title={`Zoom in (${desktopShortcut('⌘+')})`}
          >
            <Plus size={14} aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="icon-sm" className="graph-zoom-fit" onClick={event => mapZoom.flyTo(CITATION_MAP_FITTED, event.detail > 0)} disabled={!isZoomed} focusableWhenDisabled aria-label="Fit the map" title={`Fit the map (${desktopShortcut('⌘0')})`}>
            <CornersOut size={14} aria-hidden="true" />
          </Button>
        </div>
      )}
      </div>
      {/* The strip stands from the first frame, as the dock does: arriving
          with the answer it would shorten the plot and move the centre. */}
      {windowed && (canZoom ? (
        <CitationTimeline
          ref={timelineRef}
          width={box.width}
          dots={timeline.dots}
          nowX={fitted.overview.some(spot => spot.relation === 'center') || plotCenter.year ? fitted.centerX : null}
          years={timeline.years}
          minWindow={box.width / DESKTOP_CITATION_MAP.maxZoomX}
          describe={timeline.describe}
          onSlide={mapZoom.slideYears}
          onStretch={mapZoom.showYears}
        />
      ) : <div className="graph-timeline" aria-hidden="true" />)}
    </div>
  );

  const renderList = () => (
    <div className={`related-list ${hasSwitched ? 'is-switched' : ''}`} key={`list-${trail.length}`}>
      {[
        { relation: 'reference', entries: listEntries.references },
        { relation: 'citation', entries: listEntries.citations },
      ].map(({ relation, entries }) => (entries.length ? (
        <div key={relation}>
          {entries.map(({ paper: related, key }) => {
            const listKey = `list:${key}`;
            return (
              <Toggle
                key={key}
                {...connectionMenu(related, listKey)}
                className={`related-item ${focusedKey === listKey ? 'is-selected' : ''}`}
                onClick={() => {
                  if (focusedKey !== listKey) track('select_node');
                  setFocusedKey(focusedKey === listKey ? null : listKey);
                }}
                disabled={Boolean(selectedPaperKey)}
                pressed={focusedKey === listKey}
              >
                <span
                  className={`graph-list-dot ${relation === 'reference' ? 'is-hollow' : 'is-filled'}`}
                  style={{ '--node-accent': areaAccentForPaper(related) }}
                  aria-hidden="true"
                />
                <span className="related-item-copy">
                  <strong lang={related.language}><ScientificText>{related.title}</ScientificText></strong>
                  <small>
                    {related.authors.slice(0, 2).map(author => (author as PaperAuthor).name || author).join(', ')}
                    {related.year ? ` · ${related.year}` : ''}
                    {related.citationCountKnown ? ` · ${related.citationCount} ${'citations'}` : ''}
                  </small>
                </span>
                <CaretRight size={18} />
              </Toggle>
            );
          })}
        </div>
      ) : null))}
    </div>
  );

  // The Mac window's list: a table. A row already says what the strip would,
  // so pressing it opens the paper; centring the graph on it is the row's
  // second button, shown when the pointer or the keyboard is on the row.
  const lastPage = pages?.at(-1);
  // The Worker names the sections its next page can add to. Before it did,
  // the totals were the only guess, and a total above the papers that can be
  // identified kept a placeholder waiting for rows that never came.
  const next = graph.nextPage;
  const moreReferences = typeof next?.references === 'boolean' ? next.references
    : Boolean(lastPage?.references.length && graph.references.length < graph.counts.references);
  const moreCitations = typeof next?.citations === 'boolean' ? next.citations
    : Boolean(next?.cursor || (lastPage?.citations.length && graph.citations.length < reportedCitations));
  const hasReferences = graph.references.length > 0 || graph.counts.references > 0;
  const hasCitations = graph.citations.length > 0 || reportedCitations > 0;
  // The shared cursor can outlast the totals, for example when two indexes overlap.
  const fallbackReference = hasReferences && (!hasCitations || (graph.references.length < graph.counts.references && graph.citations.length >= reportedCitations)
    || (lastPage?.references.length && !lastPage.citations.length));
  const unresolved = lastPage && !lastPage.references.length && !lastPage.citations.length;
  const emptyPage = unresolved && !lastPage.degraded && graph.nextPage ? pages?.length ?? 0 : 0;
  const restricted = Boolean(filter.group || filter.query.trim() || filter.scope === 'unmapped');
  const listEmpty = !awaitingFirstPage && !rows.length && (restricted || filter.scope !== 'all');
  const moreMatches = restricted && !filter.group && (graph.nextPage || canRetryPage) && status !== 'signin';
  // The index and a search in List keep one button in place through a failed page.
  const loadsInPlace = (isMap || moreMatches) && (graphStatus === 'ready' || graphStatus === 'loading');
  const table = windowed && isList && (
    <>
      <ConnectionControls variant="list" filter={filter} counts={awaitingFirstPage ? null : counts} count={entries.length} shown={rows.length}
        search={search} locale={locale} onChange={changeFilter}
        openFirst={() => scrollRef.current?.querySelector<HTMLButtonElement>('.graph-row-open')?.click()} />
      <CitationTable key={`${history.index}:${centerDoi}`} scrollRef={scrollRef} filter={filter} loading={fetchingPage} waiting={awaitingFirstPage}
        emptyPage={restricted ? 0 : emptyPage}
        canLoad={Boolean(!restricted && open && graph.nextPage && !fetchingPage && status === 'done' && !(unresolved && lastPage.degraded))}
        onNearEnd={() => loadPage(false)}>
        {(awaitingFirstPage || arrivingRows) && <TableSkeleton leaving={!awaitingFirstPage}
          sections={(['reference', 'citation'] as const).filter(relation => !scopeRelation(filter.scope) || scopeRelation(filter.scope) === relation)
            .map(relation => ({ relation, label: RELATION_LABEL[relation] }))} />}
        {([
          { relation: 'reference', entries: orderedSections.references, total: graph.counts.references, more: moreReferences },
          { relation: 'citation', entries: orderedSections.citations, total: reportedCitations, more: moreCitations },
        ] as const).map(({ relation, entries, total, more }) => {
          if (awaitingFirstPage || filter.scope === (relation === 'reference' ? 'citations' : 'references')) return null;
          const hasMore = Boolean(!restricted && graph.nextPage && (more || (!moreReferences && !moreCitations && relation === (fallbackReference ? 'reference' : 'citation'))));
          if (!entries.length && (restricted || (!total && !hasMore))) return null;
          const count = entries.length.toLocaleString(locale);
          const summary = restricted ? `${count} ${entries.length === 1 ? 'match' : 'matches'}`
            : total > entries.length ? `${count} of ${total.toLocaleString(locale)} reported papers loaded` : `${count} loaded`;
          return (
            <CitationTableSection key={relation} relation={relation} entries={entries} filter={filter}
              summary={summary}
              hasMore={hasMore} emptyPage={Boolean(emptyPage && hasMore)}
              placeholders={fetchingPage && hasMore ? Math.min(4, total > entries.length ? total - entries.length : 4) : 0}>
              {entries.map(({ paper: related, key, authors, mapped }) => {
                const canCentre = Boolean(getCitationGraphDoi(related));
                const citations = related.citationCountKnown ? related.citationCount : null;
                const actions = connectionMenu(related, key, mapped);
                const line = arrivingRows?.get(key);
                return (
                  <li key={key} className={`graph-row ${selectedPaperKey === key ? 'is-selected' : ''}`}
                    data-arriving={line === undefined ? undefined : ''} style={line === undefined ? undefined : { '--line': line }}>
                    <button type="button" className="graph-row-open" {...actions} data-open-key={key}
                      onClick={event => requestPaper(related, key, event.currentTarget)} disabled={Boolean(selectedPaperKey)}>
                      <span className="graph-row-description">
                        <span className="graph-row-title" lang={related.language}><ScientificText>{related.title}</ScientificText></span>{' '}
                        {authors && <span className="graph-row-authors" title={authors}>{authors}</span>}
                      </span>{' '}
                      <span className="graph-row-journal">{related.journal || <span aria-hidden="true">—</span>}</span>{' '}
                      <span className="graph-row-year">
                        {related.year || <><span aria-hidden="true">—</span><span className="visually-hidden">year unknown</span></>}
                      </span>{' '}
                      <span className="graph-row-count">
                        {citations != null ? <>
                          {formatCount(citations, locale)}{' '}
                          <span className="visually-hidden">{citations === 1 ? 'citation' : 'citations'}</span>
                          <span className="graph-row-track" aria-hidden="true">
                            <span style={{ width: `${largestCount ? 100 * citations / largestCount : 0}%` }} />
                          </span>
                        </> : <><span aria-hidden="true">—</span><span className="visually-hidden">citations unknown</span></>}
                      </span>{' '}
                      {!mapped && <span className="visually-hidden">off map</span>}
                    </button>
                    {mapped ? (
                      <Tooltip>
                        <TooltipTrigger render={<button type="button" className="graph-row-locate" {...actions}
                          aria-label={`Show ${related.title} on map`} onClick={() => setView('map', key)} />}>
                          <svg className="graph-card-star" data-relation={relation} viewBox="0 0 24 24" aria-hidden="true"><path d={STAR_PATH} /></svg>
                        </TooltipTrigger>
                        <TooltipContent>Show on map</TooltipContent>
                      </Tooltip>
                    ) : (
                      <span className="graph-row-unmapped" title="Off map. Missing a year or citation count.">
                        <FileText size={15} aria-hidden="true" />
                      </span>
                    )}
                    {canCentre && (
                      <Tooltip>
                        <TooltipTrigger render={<button type="button" className="graph-row-centre" {...actions}
                          data-centre={key} onClick={() => requestCentre(related, null, { x: layout.centerX, y: layout.centerY }, centreTrigger(key))}
                          disabled={Boolean(selectedPaperKey) || phase !== 'idle'} aria-label={`Centre the graph on ${related.title}`} />}>
                          <Crosshair size={16} aria-hidden="true" />
                        </TooltipTrigger>
                        <TooltipContent>Centre the graph here</TooltipContent>
                      </Tooltip>
                    )}
                  </li>
                );
              })}
            </CitationTableSection>
          );
        })}
        {listEmpty && (!fetchingPage || moreMatches) && <div className="graph-index-empty">
          <p>No matching papers in the loaded connections.</p>
          <Button variant="outline" size="sm" onClick={() => {
            changeFilter({ ...ALL_CONNECTIONS, order: filter.order });
            search.current?.focus();
          }}>Clear filters</Button>
        </div>}
        {moreMatches && <div className="graph-table-more">
          <p aria-live="polite">{fetchingPage ? '' : pageNotice}</p>
          <LoadConnections busy={fetchingPage} retry={canRetryPage} focusAfter={search} onLoad={() => loadPage(canRetryPage)} />
        </div>}
      </CitationTable>
    </>
  );

  // Escape undoes one step at a time before it leaves the graph.
  const stepBack = () => {
    if (focusedEntry) {
      dismissSelection();
      return true;
    }
    if (!filter.query && !filter.group && filter.scope !== 'unmapped') return false;
    changeFilter(filter.query ? { ...filter, query: '' } : unsearched);
    search.current?.focus();
    return true;
  };
  // The sidebar and the title bar keep their focus beside the graph, and the
  // command still means its search there. The window's own keys are handled below.
  const findFromShell = useEffectEvent((event: KeyboardEvent) => {
    if (!primaryModifier(event) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'f' || !search.current ||
        (event.target instanceof Node && popupRef.current?.contains(event.target)) ||
        document.querySelector('[aria-modal="true"], [role="menu"]')) return;
    event.preventDefault();
    event.stopPropagation();
    findConnections();
  });
  const reachable = Boolean(shell) && open && !covered && !detailOpen;
  useEffect(() => {
    if (!reachable) return;
    window.addEventListener('keydown', findFromShell, true);
    return () => window.removeEventListener('keydown', findFromShell, true);
  }, [reachable]);

  const headerActions = (
    <div className="related-header-actions">
      {/* The Mac app names both views, as a Mac window's segmented
          control does, and the export says what it saves. With no
          graph to show in either view the switch stays out. */}
      {windowed ? canShowGraph && (
        <div className="graph-views" role="group" aria-label={'Graph view'}>
          {(['map', 'list'] as const).map(option => (
            <button
              key={option}
              type="button"
              className="graph-views-option"
              aria-pressed={view === option}
              // The label goes at a narrow width (paper-card.css); the name stays.
              aria-label={option === 'map' ? 'Map' : 'List'}
              title={option === 'map' ? 'Map' : 'List'}
              ref={option === 'list' ? viewToggleRef : undefined}
              onClick={() => {
                if (view === option) return;
                track('switch_view', option);
                if (option === 'map') setIsMapReturning(true);
                setHasSwitched(true);
                setView(option);
              }}
            >
              {option === 'map' ? <Graph size={14} aria-hidden="true" /> : <ListBullets size={14} aria-hidden="true" />}
              <span className="graph-toolbar-label">{option === 'map' ? 'Map' : 'List'}</span>
            </button>
          ))}
        </div>
      ) : (
      /* One button: pressed, the graph reads as a list; released,
          as the map. The name stays and the pressed state carries
          the change (the theme toggle's reasoning). */
      <Toggle
        size="icon"
        className="graph-view-button"
        pressed={view === 'list'}
        onPressedChange={(next) => {
          if (canShowGraph) track('switch_view', next ? 'list' : 'map');
          if (!next) setIsMapReturning(true);
          setHasSwitched(true);
          setView(next ? 'list' : 'map');
        }}
        aria-label={'List view'}
        title={'List view'}
        ref={viewToggleRef}
      >
        <Stack size={17} />
      </Toggle>
      )}
      {/* Beside the title it holds its place while the graph loads: arriving
          later it could wrap the title and move the map as it draws. */}
      {(graphStatus === 'ready' || shell) && (
        <button
          type="button"
          className={windowed ? 'graph-export' : 'graph-view-button'}
          style={graphStatus === 'ready' ? undefined : { visibility: 'hidden' }}
          onClick={() => {
            track('export');
            downloadCitationFile(citationGraphExportPapers(graph), 'bibtex', 'papertok-citations');
          }}
          aria-label={'Download these papers as BibTeX'}
          title={'Download BibTeX'}
        >
          <DownloadSimple size={windowed ? 15 : 17} aria-hidden={windowed ? true : undefined} />
          {windowed && <span className="graph-toolbar-label">{'BibTeX'}</span>}
        </button>
      )}
      {!inline && !windowed && <span className="related-header-divider" aria-hidden="true" />}
      {!inline && !windowed && (
        <Close
          ref={closeButtonRef}
          aria-label={'Close'}
          title={'Close'}
        >
          <X size={20} />
        </Close>
      )}
    </div>
  );
  const windowControls = (
    <DesktopCitationControls
      firstRef={isWalking ? closeButtonRef : undefined}
      back={isWalking ? { label: `Back to ${previousCentre?.title}`, onClick: () => goToVisit(trail.length - 2) } : undefined}
      close={<Close ref={isWalking ? undefined : closeButtonRef} render={<DesktopBack aria-label="Back from Citation graph" title="Back" />}>
        Citation graph
      </Close>}
    />
  );

  return (
    <Root
      open={open && !covered}
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return;
        if (shell && details.reason === 'escape-key') {
          if (shellTakesEscape(details, popupRef)) return;
          setPointerMotion(false);
          // Focus can be in the title bar or the sidebar, whose keys the window below does not see.
          if (stepBack()) {
            details.cancel();
            return;
          }
        }
        requestClose();
      }}
      onOpenChangeComplete={handleOpenChangeComplete}
      {...(shell && { modal: false, disablePointerDismissal: true })}
    >
      {shell && open && !covered && <span ref={host} hidden />}
      <Content
        className={`related-sheet related-sheet--graph related-sheet--${sheetStatus} ${inline ? 'related-sheet--inline' : windowed ? 'related-sheet--window' : drawer ? '' : 'related-sheet--dialog'} ${isSelectingPaper ? 'is-selecting-paper' : ''}`}
        data-instant={windowed && (!pointerMotion || covered) || undefined}
        data-shell={shell ? '' : undefined}
        data-page-layer={!windowed || covered ? undefined : open ? (arriving ? 'enter' : undefined) : pointerMotion ? 'leave' : undefined}
        onPointerDownCapture={windowed && !pointerMotion ? () => setPointerMotion(true) : undefined}
        onKeyDownCapture={event => {
          if (windowed && pointerMotion) setPointerMotion(false);
          if (!windowed || !search.current || event.defaultPrevented || event.nativeEvent.isComposing ||
              !(event.target instanceof Element) || !event.currentTarget.contains(event.target) ||
              event.target.closest('[role="menu"], [role="dialog"]') !== event.currentTarget) return;
          if (primaryModifier(event) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
            findConnections();
          } else if (event.key !== 'Escape' || (shell && document.documentElement.dataset.sidebar === 'overlay') || !stepBack()) return;
          event.stopPropagation();
          event.preventDefault();
        }}
        aria-busy={visibleStatus === 'loading' && !(windowed && isList)}
        {...(inline ? { 'aria-label': 'Paper connections' } : {
          render: <section />,
          ...(drawer ? {} : { showClose: false }),
          // Edge to edge and opaque, the window leaves its scrim nothing to
          // show, as the related paper's card does.
          overlayClassName: windowed ? 'related-card-scrim' : 'related-overlay',
          'aria-modal': !covered && !shell,
          ...(windowed && {
            ref: popupRef, keepMounted: open, asleep: covered, inert: covered || (Boolean(shell) && detailOpen),
            'data-under-reader': covered ? (present && !paused ? '' : 'parked') : undefined,
          }),
          // The control that leaves the sheet, or the window itself, which
          // Escape leaves; not the first tabbable thing (the map/list
          // switch): a keyboard user who opened it by mistake leaves at once.
          initialFocus: windowed && detail ? false : homeRef,
          // A search started from the title bar closes the graph and keeps the caret.
          ...(returnFocus && { finalFocus: isSelectingPaper || covered ? false
            : () => (shell && document.activeElement?.closest('.dt-field') ? false : returnFocus.current ?? true) }),
        })}
      >
        {windowed && <span className="sr-only" role="status">
          {isList && fetchingPage && (graphStatus === 'loading' || hasRows) && 'Loading connections…'}
          {isList && graphStatus === 'empty' && 'No connections found.'}
          {isList && graphStatus === 'ready' && !fetchingPage && (restricted || filter.scope !== 'all'
            ? `Showing ${rows.length.toLocaleString(locale)} of ${connectionCount.toLocaleString(locale)} loaded ${connectionCount === 1 ? 'connection' : 'connections'}.`
            : connectionCount === 1 ? '1 connection loaded.' : `${connectionCount.toLocaleString(locale)} connections loaded.`)}
        </span>}
        {drawer && !inline && <div className="related-grabber" aria-hidden="true" />}
        {shell && <>
          <CloseOnNavigation active={!paused} onClose={requestClose} />
          <Title className="sr-only">Citation graph</Title>
          {open && !covered && createPortal(<span className="dt-subject">{windowControls}</span>, shell)}
        </>}
        {!shell && (!inline || sheetStatus === 'ready') && (
        <header className="related-header" data-window-drag={windowed ? '' : undefined}>
          {windowed ? (
            <div className="graph-window-title">
              {windowControls}
              <Title className="sr-only">Citation graph</Title>
            </div>
          ) : inline ? (
            <div>
              <GitBranch size={18} />
              <h3>{'Citation graph'}</h3>
            </div>
          ) : (
            <div>
              <Graph size={18} />
              <Title render={<h3 />}>{'Paper connections'}</Title>
            </div>
          )}
          {headerActions}
        </header>
        )}

        {windowed && (center.title || shell) && (
          <div className="graph-paper-header" data-view={view}>
            <div className="graph-paper-copy">
              <h3 className="graph-paper-title" lang={center.language}><ScientificText>{center.title}</ScientificText></h3>
              <span className="graph-paper-byline">{authorsLine(center)}</span>
            </div>
            <dl className="graph-paper-stats">
              <div><dt>Published</dt><dd>{center.year || '—'}</dd></div>
              <div><dt>Citations</dt><dd>{center.citationCountKnown && center.citationCount != null ? formatCount(center.citationCount, locale) : '—'}</dd></div>
            </dl>
            {shell && headerActions}
          </div>
        )}

        {/* The trail shows once there is a path to go back along; before
            that it would only repeat the paper the panel was opened from. */}
        {isWalking && (
          <div className="graph-trail" role="group" aria-label={'Path through the graph'}>
            {/* Tooltips name what the shortened path hides: where Back goes,
                and each step's whole title. */}
            {!windowed && isWalking && (
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <button
                      type="button"
                      className="graph-trail-back"
                      onClick={() => goToVisit(trail.length - 2)}
                      aria-label={'Back'}
                    />
                  )}
                >
                  <ArrowLeft size={15} />
                </TooltipTrigger>
                <TooltipContent>{`Back to ${previousCentre?.title || 'the previous paper'}`}</TooltipContent>
              </Tooltip>
            )}
            <div className="graph-trail-steps">
              {trail.map((step, index) => {
                const last = index === trail.length - 1;
                return (
                  <span className="graph-trail-step" key={`${index}:${getRelatedPaperIdentity(step)}`}>
                    {index > 0 && <CaretRight size={12} aria-hidden="true" />}
                    <PathCrumb
                      title={step.title}
                      max={last ? 40 : 22}
                      current={last}
                      onSelect={() => goToVisit(index)}
                    />
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {graph.degraded && (graphStatus === 'ready' || graphStatus === 'empty') && (
          <p className="graph-degraded" role="status">
            <Warning size={14} aria-hidden="true" />
            {windowed ? 'One source did not respond. Some connections may be missing.'
              : 'Incomplete neighbourhood — one source did not answer, and this is what the other could give.'}
          </p>
        )}

        {showOffMap && !windowed && (
          <button type="button" className="graph-off-map" onClick={showList}>
            {offMapLabel}
            <ArrowRight size={13} aria-hidden="true" />
          </button>
        )}
        {isMap && (graphStatus === 'ready' || graphStatus === 'loading') && (windowed ? (
          <div className={`graph-workspace ${hasSwitched ? 'is-switched' : ''}`} onPointerMoveCapture={() => {
            waitingForMove.current = false;
            if (!pointerMotion) setPointerMotion(true);
          }}>
            <div className="graph-stage" {...(noCoordinates && mapMenu())}>
              {noCoordinates ? (
                <EmptyState className="graph-empty" art={<Petri pose="star" className="graph-empty-petri" />} title="No papers to plot yet">
                  Each point needs a year and a citation count. You can still search the loaded papers and open their details.
                </EmptyState>
              ) : renderMap()}
              <footer className="graph-dock">
                {(['reference', 'citation'] as const).map(relation => (
                  <span className="graph-dock-key" key={relation} style={{ '--node-accent': relationInk(relation) }}>
                    <span className="graph-key-swatch" data-relation={relation} aria-hidden="true" />
                    {RELATION_LABEL[relation]}
                  </span>
                ))}
                {!overlap && renderOtherPapers()}
                <button className="graph-off-map" type="button" onClick={showList}>View full list</button>
              </footer>
            </div>
            <CitationIndexPanel filter={filter} rows={rows} counts={graphStatus === 'loading' ? null : counts} count={entries.length} offMap={unmapped}
              arriving={arrivingRows}
              search={search} locale={locale} busy={fetchingPage} onChange={changeFilter}
              canLoad={Boolean((graph.nextPage || canRetryPage) && status !== 'signin')} retry={canRetryPage} notice={fetchingPage ? '' : pageNotice}
              onLoad={() => loadPage(canRetryPage)}
              rowProps={entry => ({
                ...connectionMenu(entry.paper, entry.key), ...hoverProps(entry.key),
                'data-lit': litKey && pointFor.get(entry.key) === litKey ? '' : undefined,
              })}
              selection={focusedEntry}
              onSelect={(entry, event) => showDetails(entry.key, event.currentTarget, event.detail > 0)}
              onCentre={entry => requestCentre(entry.paper, null, { x: layout.centerX, y: layout.centerY },
                { row: entry.key, onPlot: pointFor.has(entry.key) })}
              centreDisabled={phase !== 'idle'}
              onOpen={(entry, origin) => requestPaper(entry.paper, entry.key, focusedKey === entry.key ? returnToSelection(entry.key) : origin)} />
          </div>
        ) : renderMap())}
        {isList && (windowed && (graphStatus === 'loading' || graphStatus === 'ready') ? table : graphStatus === 'ready' && renderList())}

        {windowed && centerEntry && !loadsInPlace && (canRetryPage || (hasRows && status === 'signin')) && (
          <div className="graph-page-actions">
            <span role="status">{pageNotice}</span>
            {canRetryPage && status !== 'signin' && <LoadConnections busy={fetchingPage} retry focusAfter={homeRef} onLoad={() => loadPage(true)} />}
          </div>
        )}
        {visibleStatus === 'unavailable' && (
          <EmptyState
            as="p"
            className="graph-empty"
            art={<Petri pose="blankPage" className="graph-empty-petri" />}
            title={'No citation graph'}
          >
            {'The graph needs a DOI, and this paper does not have one.'}
          </EmptyState>
        )}
        {visibleStatus === 'empty' && (
          <EmptyState
            as="p"
            className="graph-empty"
            art={<Petri pose="star" className="graph-empty-petri" />}
            title={'No connections found'}
            actions={windowed && graph.nextPage && !canRetryPage ? (
              <LoadConnections busy={fetchingPage} focusAfter={homeRef} onLoad={() => loadPage(false)} />
            ) : isWalking ? (
              <button type="button" className="graph-back-button" onClick={() => goToVisit(trail.length - 2)}>
                <ArrowLeft size={15} aria-hidden="true" />
                {'Back to'} {shortTitle(previousCentre?.title, 24)}
              </button>
            ) : null}
          >
            {windowed && (graph.degraded || reportedCitations > 0) ? 'No linked paper records were available on this page.' : graphEmptyLabel}
          </EmptyState>
        )}
        {visibleStatus === 'error' && (
          <EmptyState
            as="p"
            role="status"
            className="graph-empty"
            art={<Petri pose="upset" className="graph-empty-petri" />}
            title={'Connections did not load'}
          >
            {'The rest of PaperTok keeps working.'}
          </EmptyState>
        )}
        {visibleStatus === 'signin' && (
          <div className="related-state" role="status">
            {'A paper’s connections need an account. Sign in to see its citation graph.'}
          </div>
        )}

        {!windowed && renderPeek()}

        {detail?.(covered, !pointerMotion, open)}
      </Content>
    </Root>
  );
}
