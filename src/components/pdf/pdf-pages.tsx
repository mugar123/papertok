import type { PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from 'pdfjs-dist';
import { memo, useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
// The legacy build, on purpose: the modern one calls `Map.getOrInsertComputed`
// and `Math.sumPrecise`, which the iPhones this viewer exists for do not have.
// The legacy build carries its own polyfills for about 60 KB more.
import { getDocument, TextLayer } from 'pdfjs-dist/legacy/build/pdf.min.mjs';
import { fitText, pageAt, preservePdfPage, zoomOrigin } from './pdf-page-geometry.ts';
import { replacePdfText } from './pdf-text-selection.ts';
import { takePdfWorker } from './pdf-worker.ts';
import { createPageDraws, type DrawOutcome } from './page-draws.ts';
import { canvasSize, lookAhead, pagesToRelease } from './pdf-page-budget.ts';
import { createPdfRenderQueue, renderPriority, type PagePlace, type PdfRenderTicket } from './pdf-render-queue.ts';
import { freeCanvas, watchPdfDetail, type DetailSource } from './pdf-zoom-detail.ts';
import { openPdf } from './open-pdf.ts';
import { drawingDocument } from './pdf-drawing-document.ts';
import { isDesktop } from '../../services/desktop.ts';
import { MOTION_SHEET_S } from '../../utils/motion-curves.ts';
import { usePdfZoomGestures, type PdfZoom, type PdfZoomAnchor } from '../../hooks/use-pdf-zoom.ts';
import { useDesktopMenu } from '../../context/desktop-menu-context.ts';
import { PdfZoomItems } from './pdf-zoom-controls.tsx';
import ViewerLoading from './viewer-loading.tsx';
import type { PdfPagesView } from './use-pdf-marks.ts';
import './pdf-pages.css';

/** A width change waits this long for the next one, so dragging a panel redraws once, at the end. */
const RESIZE_SETTLE_MS = 120;
/** Pages given no zoom fit the container. */
const fitted = () => 1;
const unzoomed = () => () => {};

/** The width pages are drawn at: the scroller's content box, known before any page is laid out. */
function fitWidth(scroller: HTMLElement) {
  const style = getComputedStyle(scroller);
  return scroller.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
}

/**
 * Where a page lies from the visible part of its scroller, `direction` being the way the reader
 * last scrolled (1 down, -1 up). Null while the scroller has no height: a hidden tab with retained
 * geometry can still prefetch, one with none cannot place anything.
 */
function pagePlace(root: HTMLElement, node: Element, direction: number): PagePlace | null {
  const viewport = root.getBoundingClientRect();
  if (viewport.bottom - viewport.top <= 0) return null;
  const page = node.getBoundingClientRect();
  return {
    distance: Math.max(page.top - viewport.bottom, viewport.top - page.bottom, 0),
    ahead: direction >= 0 ? page.bottom >= viewport.top : page.top <= viewport.bottom,
  };
}
const onScreen = (root: HTMLElement, node: Element) => pagePlace(root, node, 1)?.distance === 0;

/** The document each open PDF loads its fonts into: a canvas finds a font only in its own document. */
const fontDocuments = new WeakMap<PDFDocumentProxy, Document>();
/** Each open PDF's draws (page-draws.ts): whether it can be drawn here is decided for it alone. */
const pageDraws = new WeakMap<PDFDocumentProxy, ReturnType<typeof createPageDraws>>();

/** What a page is drawn for. */
type Target = { doc: PDFDocumentProxy; width: number };
const same = (shown: Target | null, wanted: Target) => shown?.doc === wanted.doc && shown.width === wanted.width;

type CachedPage = { pixels: number; detail: (DetailSource & Target) | null; distance: () => number | null; release: () => void };
/** Nearby pages survive reverse scrolling; offscreen canvases never grow with the document. */
function createPageCache(desktop: boolean) {
  const pages = new Map<number, CachedPage>();
  const trim = (reach: number) => {
    const entries = [...pages].map(([number, page]) => ({ number, pixels: page.pixels, distance: page.distance() }));
    for (const number of pagesToRelease(entries, reach, desktop)) {
      const page = pages.get(number);
      pages.delete(number);
      page?.release();
    }
  };
  return {
    keep(number: number, page: CachedPage, reach: number) { pages.set(number, page); trim(reach); },
    forget(number: number) { pages.delete(number); },
    *details(target: Target) {
      for (const { detail } of pages.values()) if (detail && same(detail, target)) yield detail;
    },
    hasVisible() {
      for (const page of pages.values()) if (page.distance() === 0) return true;
      return false;
    },
    trim,
  };
}

/**
 * One observer tells every page whether it is within the look-ahead. A new look-ahead (the
 * scroller's height changed, or it was first measured at none) replaces the observer, which
 * reports each page again.
 */
function createPageWatcher() {
  const pages = new Map<Element, (near: boolean) => void>();
  const nearby = new Set<(near: boolean) => void>();
  let paused = false;
  let observer: IntersectionObserver | null = null;
  let connected: { root: HTMLElement; margin: number } | null = null;
  const update = (node: Element, near: boolean) => {
    const change = pages.get(node);
    if (!change) return;
    if (near) nearby.add(change);
    else nearby.delete(change);
    if (!paused) change(near);
  };
  return {
    connect(root: HTMLElement, margin: number) {
      const rounded = Math.round(margin);
      // A panel dragged across the PDF changes the page height at every frame: the observer is
      // replaced only once the look-ahead has moved by a quarter, not at each of those frames.
      if (connected?.root === root && Math.abs(connected.margin - rounded) <= connected.margin / 4) return;
      observer?.disconnect();
      connected = { root, margin: rounded };
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) update(entry.target, entry.isIntersecting);
      }, { root, rootMargin: `${rounded}px 0px` });
      for (const node of pages.keys()) observer.observe(node);
    },
    // Visible pages can start before the first intersection delivery.
    drawVisible(root: HTMLElement, sheet: HTMLElement) {
      const { top, bottom } = root.getBoundingClientRect();
      if (bottom <= top) return;
      let node = pageAt(sheet, top)?.node;
      while (node) {
        const rect = node.getBoundingClientRect();
        if (rect.top > bottom) break;
        if (rect.bottom >= top) update(node, true);
        node = node.nextElementSibling ?? undefined;
      }
    },
    hold(hold: boolean) {
      if (paused === hold) return;
      paused = hold;
      for (const change of nearby) change(!paused);
    },
    disconnect() {
      observer?.disconnect();
      observer = null;
      connected = null;
    },
    watch(node: Element, onChange: (near: boolean) => void) {
      pages.set(node, onChange);
      observer?.observe(node);
      return () => {
        pages.delete(node);
        nearby.delete(onChange);
        observer?.unobserve(node);
      };
    },
  };
}

/** What the pages of one PdfPages share: the raster permit, the drawn pages, the look-ahead and the direction read in. */
function createPageShared() {
  const desktop = isDesktop();
  let reach = 0;
  let direction = 1;
  return {
    desktop,
    autoFitText: desktop && globalThis.CSS?.supports?.('transform', 'scale(calc(100cqw / 1px))'),
    queue: createPdfRenderQueue(),
    cache: createPageCache(desktop),
    watcher: createPageWatcher(),
    reach: () => reach,
    setReach(next: number) { reach = next; },
    direction: () => direction,
    setDirection(next: number) { direction = next; },
  };
}
type PageShared = ReturnType<typeof createPageShared>;

type Opened = { src: string; doc: PDFDocumentProxy; claim: () => void; release: () => void; ratio: number };

// A page renders again only for its own props: not for a first drawing elsewhere, the arrival, or a
// forced page. The memo is a shell around the page: React 19.2 never updates the Effect Events of
// a component given to `memo` as it is, which would leave them on their first render's props.
const MemoPdfPage = memo(function MemoPdfPage(props: Parameters<typeof PdfPage>[0]) { return <PdfPage {...props} />; });

/**
 * The paper's pages, drawn by pdf.js, one under another at the container's
 * width. This is the touch-screen route of PDFViewer: a framed PDF there shows
 * one page (iOS) or none (Android), so the pages are drawn here instead.
 *
 * `onUnavailable` is called when the document cannot be read at all — the
 * relay refused it, it is not a PDF, it is too large (then with the reason
 * `too_large`, from the relay's 413) — and `onUndrawable` when
 * it was read but no page of it could be drawn, so the viewer can offer the
 * browser's own viewer instead of a blank sheet and tell the two apart.
 * `onDrawn` is called when a page has been drawn, not just measured. With
 * `arrive`, the first pages drawn ease in from faint ink (pdf-pages.css).
 * A new `src` (the editor's next build) replaces each page's drawing in place once the new one is
 * ready, so the reader stays on the page and at the line they were reading. `paused` pages, out
 * of sight, start no drawing and keep only the drawings on screen for the way back.
 * With a `zoom` (use-pdf-zoom.ts), the pages are that factor of the container's width, and a pinch
 * or ⌘ with the wheel over them changes it (the keys are the surface's); `paused` pages leave it
 * alone until shown.
 */
function PdfPages({ src, title, onUnavailable, onUndrawable, onDrawn, onPages, arrive = false, paused = false, zoom = null, readerActions, loading = <ViewerLoading label="Loading PDF..." /> }: {
  src: string;
  title: string;
  onUnavailable?: (reason?: 'too_large') => void;
  onUndrawable?: () => void;
  onDrawn?: () => void;
  /** The document read and the elements its pages are in, for marks over them (use-pdf-marks.ts); null once it is let go. */
  onPages?: (pages: PdfPagesView | null) => void;
  /** The PDF takes the place of what the reader was reading, by their own press. */
  arrive?: boolean;
  /** Out of sight: no page is drawn until it is shown again. */
  paused?: boolean;
  /** The surface's zoom; without one the pages fit the container's width. */
  zoom?: PdfZoom | null;
  readerActions?: () => ReactNode;
  /** A caller that owns its loading status can suppress the default illustration. */
  loading?: ReactNode;
}) {
  const menu = useDesktopMenu();
  const [opened, setOpened] = useState<Opened | null>(null);
  const doc = opened?.doc ?? null;
  const pageCount = doc?.numPages ?? 0;
  const firstPageRatio = opened?.ratio ?? Math.SQRT2;
  // The observers' root. Left to the viewport, the margin below would reach
  // nothing: the pages live inside this scroller, which clips them, so only
  // the ones on screen ever counted as near (measured 2026-10-09: 2 of 15).
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  // Pages that fail to draw while none has been drawn and none is still
  // drawing are a PDF this phone may not be able to show: a page further down
  // is drawn even off screen, and the PDF is handed off rather than left as
  // blank sheets once enough distinct pages have failed (see page-draws.ts).
  const [forced, setForced] = useState<{ doc: PDFDocumentProxy; page: number } | null>(null);
  const forcedPage = forced && forced.doc === doc ? forced.page : 0;
  const [firstDrawn, setFirstDrawn] = useState(false);
  // Whether these pages ease in is decided once, as the first of them is drawn, and it is over
  // when the fade ends or the viewer is covered. Coming back to the viewer never plays it again.
  const [arrival, setArrival] = useState<'waiting' | 'easing' | 'over'>('waiting');
  if (arrival === 'waiting' && firstDrawn) setArrival(arrive ? 'easing' : 'over');
  if (arrival === 'easing' && !arrive) setArrival('over');
  const [shared] = useState(createPageShared);
  // The width the pages are drawn at, settled after a resize (the agent's panel, the window).
  const [width, setWidth] = useState(0);
  const widthRef = useRef(width);
  useEffect(() => { widthRef.current = width; }, [width]);
  // The pages' parent, whose width is the zoom's: the scroller's own is the width that fits. A zoom
  // writes to both at every frame, so they are held as refs too.
  const sheetRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    scrollerRef.current = node;
    setScroller(node);
  }, []);
  // The settled zoom, which the pages are drawn for; the zoom of every frame only stretches them.
  const drawnZoom = useSyncExternalStore(zoom ? zoom.onSettle : unzoomed, zoom ? zoom.settled : fitted);
  const detail = useRef<ReturnType<typeof watchPdfDetail> | null>(null);
  useLayoutEffect(() => {
    if (!shared.desktop || !zoom || drawnZoom <= 1 || paused || !scroller || !width || opened?.src !== src) return;
    const target = { doc: opened.doc, width: width * drawnZoom };
    const fonts = fontDocuments.get(opened.doc) ?? document;
    const drawing = watchPdfDetail(scroller, zoom, fonts, shared.queue, () => shared.cache.details(target));
    detail.current = drawing;
    return () => { detail.current = null; drawing.dispose(); };
  }, [drawnZoom, opened, paused, scroller, shared, src, width, zoom]);
  const acknowledgeVisibleDrawing = useEffectEvent(() => {
    // A retained page can finish offscreen without another draw settling when it returns.
    if (!firstDrawn && shared.cache.hasVisible()) setFirstDrawn(true);
  });
  useEffect(() => {
    if (!scroller) return undefined;
    let timer = 0;
    const position = shared.desktop ? preservePdfPage(scroller) : null;
    const measure = () => {
      window.clearTimeout(timer);
      if (shared.desktop && scroller.clientWidth) {
        const gutter = Math.max(0, scroller.offsetWidth - scroller.clientWidth) + 'px';
        if (scroller.style.getPropertyValue('--pdf-gutter') !== gutter) scroller.style.setProperty('--pdf-gutter', gutter);
      }
      position?.resize();
      const actual = fitWidth(scroller);
      if (actual === widthRef.current) detail.current?.refresh();
      else detail.current?.clear();
      const box = scroller.getBoundingClientRect();
      // The look-ahead follows the scroller's height and the pages' own, laid out at once at the
      // new width even before they are drawn at it.
      shared.setReach(lookAhead(box.bottom - box.top, actual * drawnZoom * firstPageRatio, shared.desktop));
      shared.watcher.connect(scroller, shared.reach());
      if (actual <= 0) return;
      if (actual === widthRef.current) {
        // Revealing a retained preview can restore its height without changing its width.
        // Its raster work was parked while the scroller had no visible area.
        shared.queue.refresh();
        acknowledgeVisibleDrawing();
        return;
      }
      // The first measure is taken at once; a change waits for the resize to settle.
      if (widthRef.current === 0) {
        widthRef.current = actual;
        setWidth(actual);
      } else {
        // Keep the raster and its selectable text together while the
        // inspector moves. Drawing the new size mid-slide stalls the frame.
        const layer = shared.desktop ? scroller.closest('.pdf-view-layer, .le-preview-col') : null;
        const sliding = layer?.getAnimations?.().some(animation => animation.playState === 'running' || animation.playState === 'paused');
        timer = window.setTimeout(() => {
          const next = fitWidth(scroller);
          if (next > 0) setWidth(next);
        }, RESIZE_SETTLE_MS + (sliding ? MOTION_SHEET_S * 1000 : 0));
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => { observer.disconnect(); position?.stop(); window.clearTimeout(timer); };
  }, [scroller, firstPageRatio, drawnZoom, shared]);
  useEffect(() => () => shared.watcher.disconnect(), [shared]);

  // A zoom stretches the pages at once and keeps the point under the pointer (or the middle of the
  // view) where it was; once it settles, the pages near the screen are drawn again at the new size
  // (`drawnZoom`). A paused PDF follows no zoom: shown again, it takes the surface's about the
  // middle of its view. The first zoom is laid from the top left, as the pages open.
  const laidZoom = useRef<number | null>(null);
  useLayoutEffect(() => {
    const view = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!scroller || !view || !sheet || paused) return undefined;
    const origin = zoomOrigin();
    const lay = (factor: number, anchor: PdfZoomAnchor, keep: boolean) => {
      if (factor === laidZoom.current) return;
      detail.current?.refresh();
      laidZoom.current = factor;
      const box = view.getBoundingClientRect();
      const point = anchor ?? { x: box.left + (box.width || view.clientWidth) / 2, y: box.top + (box.height || view.clientHeight) / 2 };
      const page = keep ? pageAt(sheet, point.y) : null;
      sheet.style.width = factor === 1 ? '' : `${factor * 100}%`;
      const shown = sheet.offsetWidth;
      for (const text of sheet.querySelectorAll<HTMLElement>('.textLayer[data-laid-width]')) fitText(text, shown);
      if (!page) return;
      const next = origin(point, page, { left: view.scrollLeft, top: view.scrollTop });
      view.scrollLeft = next.left;
      view.scrollTop = next.top;
    };
    lay(zoom?.factor() ?? 1, null, laidZoom.current !== null);
    return zoom?.onChange((factor, anchor) => lay(factor, anchor, true));
  }, [scroller, zoom, paused]);
  usePdfZoomGestures(scroller, paused ? null : zoom);

  useEffect(() => {
    if (!scroller) return;
    let frame = 0;
    let top = scroller.scrollTop;
    const scroll = () => {
      detail.current?.refresh();
      const now = scroller.scrollTop;
      if (now !== top) shared.setDirection(Math.sign(now - top));
      top = now;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        shared.cache.trim(shared.reach());
        shared.queue.refresh();
        acknowledgeVisibleDrawing();
      });
    };
    scroller.addEventListener('scroll', scroll, { passive: true });
    return () => { scroller.removeEventListener('scroll', scroll); cancelAnimationFrame(frame); };
  }, [scroller, shared]);

  useEffect(() => {
    shared.queue.hold(paused);
    shared.watcher.hold(paused);
    // Out of sight, only the pages on screen keep their drawing: enough to come back to at once,
    // while the canvases of a hidden PDF stay a page or two (see pdf-page-budget.ts).
    if (paused) shared.cache.trim(0);
  }, [paused, shared]);

  useEffect(() => {
    if (scroller && sheetRef.current && doc && width && !paused) shared.watcher.drawVisible(scroller, sheetRef.current);
  }, [scroller, doc, width, paused, shared]);

  const handleDrawStart = useCallback((from: PDFDocumentProxy) => { pageDraws.get(from)?.start(); }, []);
  const handleDrawSettled = useCallback((from: PDFDocumentProxy, number: number, outcome: DrawOutcome) => {
    const verdict = pageDraws.get(from)?.settle(number, from.numPages, outcome) ?? null;
    // A document already replaced by the next one decides nothing.
    if (from !== doc) return;
    if (verdict === 'hand-off') onUndrawable?.();
    else if (verdict !== null) setForced({ doc: from, page: verdict });
    if (outcome === 'drawn') {
      const node = sheetRef.current?.children[number - 1];
      if (node && scroller && (onScreen(scroller, node) || number === forcedPage)) {
        setFirstDrawn(true);
        detail.current?.refresh();
      }
      onDrawn?.();
    }
  }, [doc, onDrawn, onUndrawable, scroller, forcedPage]);

  useEffect(() => {
    let cancelled = false;
    // Handed to the pages, the document is theirs to let go of (below) once the next one replaces it.
    let handed = false;
    const fonts = drawingDocument();
    const worker = takePdfWorker();
    const task = getDocument({
      url: src,
      worker,
      // Nothing in a paper needs script evaluation, and the app's CSP should
      // not have to allow it.
      isEvalSupported: false,
      enableXfa: false,
      ownerDocument: fonts,
    } as Parameters<typeof getDocument>[0] & { isEvalSupported: boolean });
    // PDF.js owns workers it starts itself. A supplied worker can be
    // stopped once its document has finished disconnecting.
    const release = () => {
      void task.destroy().finally(() => worker?.destroy()).catch(error => {
        console.warn('Could not close the PDF', error);
      });
    };
    void openPdf(task.promise).then((result) => {
      if (cancelled) return;
      if (!result || 'reason' in result) {
        onUnavailable?.(result?.reason);
        return;
      }
      fontDocuments.set(result.doc, fonts);
      pageDraws.set(result.doc, createPageDraws());
      const claim = () => { handed = true; };
      setOpened({ src, doc: result.doc, claim, release, ratio: result.ratio ?? Math.SQRT2 });
    });
    return () => {
      cancelled = true;
      if (!handed) release();
    };
    // The callback is stable in PDFViewer; were it not, a new one would
    // reload the document, never miss a failure.
  }, [src, onUnavailable]);
  // An unmount can discard a resolved load before React commits it. The
  // loader owns that task until the pages have actually taken its place.
  useLayoutEffect(() => { opened?.claim(); }, [opened]);
  useEffect(() => opened?.release, [opened]);
  useEffect(() => {
    const sheet = sheetRef.current;
    if (!doc || !scroller || !sheet || !onPages) return undefined;
    onPages({ doc, scroller, sheet });
    return () => onPages(null);
  }, [doc, scroller, onPages]);

  const pages = [];
  for (let number = 1; doc && number <= pageCount; number += 1) {
    pages.push(
      <MemoPdfPage
        key={number}
        doc={doc}
        root={scroller}
        number={number}
        count={pageCount}
        placeholderRatio={firstPageRatio}
        forced={number === forcedPage}
        width={width * drawnZoom}
        shared={shared}
        onDrawStart={handleDrawStart}
        onDrawSettled={handleDrawSettled}
      />,
    );
  }

  return (
    <div ref={attachScroller} {...(zoom && !paused ? menu('PDF actions', () => (
      <>
        <PdfZoomItems zoom={zoom} />
        {readerActions && <><hr role="separator" />{readerActions()}</>}
      </>
    )) : undefined)} className="pdf-pages" tabIndex={0} role="document" aria-label={`PDF: ${title}`} aria-busy={!firstDrawn} data-arrive={arrival === 'easing' ? '' : undefined}
      onAnimationEnd={(event) => { if (event.animationName === 'pdfPagesArrive') setArrival('over'); }}>
      {!firstDrawn && (
        <div className="pdf-pages-loading">{loading}</div>
      )}
      <div ref={sheetRef} className="pdf-pages-sheet">{pages}</div>
      <p className="visually-hidden" role="status">
          {firstDrawn ? `PDF loaded, ${pageCount} ${pageCount === 1 ? 'page' : 'pages'}.` : ''}
      </p>
    </div>
  );
}

// A viewer that renders for its own reasons (a change of view, the text's title scrolling under the
// bar) leaves its pages alone (see MemoPdfPage for the shell).
export default memo(function MemoPdfPages(props: Parameters<typeof PdfPages>[0]) { return <PdfPages {...props} />; });

/**
 * A `forced` page draws at once, wherever it is, and keeps its drawing: it is
 * a probe for whether the PDF can be drawn at all, not a page near the screen.
 * A new `width` or `doc` draws a page near the screen again, over its old drawing.
 */
function PdfPage({ doc, root, number, count, placeholderRatio, forced, width, shared, onDrawStart, onDrawSettled }: {
  doc: PDFDocumentProxy; root: HTMLDivElement | null; number: number; count: number; placeholderRatio: number; forced: boolean; width: number;
  shared: PageShared; onDrawStart: (from: PDFDocumentProxy) => void; onDrawSettled: (from: PDFDocumentProxy, number: number, outcome: DrawOutcome) => void;
}) {
  // Read at draw time, so a new callback never redraws the page.
  const reportDrawStart = useEffectEvent((from: PDFDocumentProxy) => onDrawStart(from));
  const reportDrawSettled = useEffectEvent((from: PDFDocumentProxy, outcome: DrawOutcome) => onDrawSettled(from, number, outcome));
  const pageRef = useRef<HTMLElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const [ratio, setRatio] = useState(placeholderRatio);
  const [drawn, setDrawn] = useState(false);
  // What the page is to be drawn for, read at draw time.
  const wanted = useRef<Target>({ doc, width });
  // Draws the page again for `wanted` while it is near the screen; set by the second effect below.
  const redraw = useRef<(() => void) | null>(null);
  const measured = width > 0;

  // Before the effect below, so a page set up in the same commit draws for the new document or width.
  useEffect(() => {
    if (same(wanted.current, { doc, width })) return;
    wanted.current = { doc, width };
    redraw.current?.();
  }, [doc, width]);

  useEffect(() => {
    const node = pageRef.current;
    // Not before the pages are measured: a drawing at a guessed width would be drawn again.
    if (!root || !node || !measured) return undefined;
    const surface = surfaceRef.current;
    let canvas = canvasRef.current;
    let decoded: PDFPageProxy | null = null;
    let renderTask: RenderTask | null = null;
    let textLayer: TextLayer | null = null;
    let ticket: PdfRenderTicket | null = null;
    let generation = 0;
    let near = false;
    // What the canvas and the text layer hold (a fresh canvas is 300 × 150 and blank).
    let pictured: Target | null = null;
    let texted: Target | null = null;
    // A new drawing made aside, put in place together with its text layer.
    let aside: HTMLCanvasElement | null = null;
    // The started draw that has not said yet how it ended.
    let settleDraw: ((outcome: DrawOutcome) => void) | null = null;

    const dropAside = () => {
      freeCanvas(aside);
      aside = null;
    };
    const freePage = () => {
      // PDF.js otherwise keeps page images and drawing instructions until the PDF closes.
      decoded?.cleanup();
      decoded = null;
    };
    const cancel = () => {
      generation += 1;
      renderTask?.cancel();
      textLayer?.cancel();
      ticket?.cancel();
      renderTask = null;
      textLayer = null;
      ticket = null;
      dropAside();
      if (!pictured) freePage();
      // A cancelled draw (the page scrolled away, so `generation` moved on) is not a failure.
      const settle = settleDraw;
      settleDraw = null;
      settle?.('cancelled');
    };
    const release = () => {
      cancel();
      shared.cache.forget(number);
      pictured = null;
      texted = null;
      freeCanvas(canvas);
      if (surface) {
        surface.replaceChildren();
        canvas = null;
      }
      freePage();
      const text = textRef.current;
      if (text) {
        text.replaceChildren();
        delete text.dataset.laidWidth;
      }
      setDrawn(false);
    };
    const priority = (stage: 'raster' | 'text') => () => {
      if (forced && stage === 'raster') return -1;
      if (!near) return Infinity;
      const rank = renderPriority(pagePlace(root, node, shared.direction()), shared.reach(), stage);
      // PDF.js yields between drawing steps. At the top, two visible pages tie and a
      // simpler second page can dismiss the loading sheet over a blank first one.
      // Keep the first drawing ahead only until it appears or the reader scrolls.
      if (shared.desktop && stage === 'raster' && rank === 0 && number === 1 && !pictured && root.scrollTop === 0) return -1;
      return rank;
    };

    const showDrawing = (from: Target, raster: HTMLCanvasElement, viewport: PageViewport) => {
      if (surface && canvas !== raster) {
        // Once PDF.js finishes, moving the canvas out of the font document costs no pixel copy.
        raster.className = 'pdf-page-canvas is-drawn';
        surface.replaceChildren(raster);
        freeCanvas(canvas);
        canvas = raster;
        aside = null;
      } else if (!surface && canvas) {
        canvas.width = raster.width;
        canvas.height = raster.height;
        canvas.getContext('2d')?.drawImage(raster, 0, 0);
      }
      node.style.setProperty('--total-scale-factor', String(viewport.scale));
      pictured = from;
      setDrawn(true);
      // A forced page keeps its drawing wherever it is; any other can be let go far from the screen,
      // even at once, which cancels the draw under way.
      if (!forced) shared.cache.keep(number, {
        pixels: raster.width * raster.height,
        detail: surface && decoded ? { ...from, page: decoded, viewport, node, bitmap: raster } : null,
        distance: () => pagePlace(root, node, 1)?.distance ?? null,
        release: () => {
          release();
          // Scroll delivery can precede the matching intersection delivery.
          redraw.current?.();
        },
      }, shared.reach());
    };
    // The text layer waits its turn behind the drawings of the pages coming on screen. A redraw's
    // drawing (`aside`) is put in place with its text: both change together, or neither.
    const layText = (page: PDFPageProxy, from: Target, viewport: PageViewport, mine: number, redrawn = aside) => {
      if (mine !== generation) return;
      ticket = shared.queue.request(priority('text'), (permit) => {
        const layer = document.createElement('div');
        let laying: Promise<unknown>;
        try {
          textLayer = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport });
          laying = textLayer.render();
        } catch (error) {
          // A text layer that cannot start fails like one that stops, and gives its turn back.
          laying = Promise.reject(error);
        }
        void laying.then(() => true, () => false).then((laid) => {
          permit.finish();
          if (mine !== generation) return;
          textLayer = null;
          ticket = null;
          const text = textRef.current!;
          if (laid) {
            text.setAttribute('style', layer.getAttribute('style') ?? '');
            replacePdfText(text, layer, shared.desktop && texted?.doc === from.doc);
            // A zoom under way since the draw began has stretched the page beyond it.
            if (shared.autoFitText) {
              // Size the selection in the very layout that moves the panel.
              text.style.setProperty('--pdf-layer-width', from.width + 'px');
            } else {
              text.dataset.laidWidth = String(from.width);
              fitText(text, node.offsetWidth);
            }
          } else if (redrawn) {
            // The new drawing still goes in, without the text laid out for the old one.
            text.removeAttribute('style');
            delete text.dataset.laidWidth;
            text.replaceChildren();
          }
          if (redrawn) {
            // Kept, the page can be let go at once, which clears both.
            showDrawing(from, redrawn, viewport);
            if (mine !== generation) return;
          }
          dropAside();
          // A page whose text layer fails keeps its drawing without text, and is not tried again.
          texted = from;
          const settle = settleDraw;
          settleDraw = null;
          settle?.('drawn');
        });
      });
    };
    const draw = async (page: PDFPageProxy, from: Target, permit: PdfRenderTicket, mine: number) => {
      reportDrawStart(from.doc);
      // Every started draw reports one outcome; the first one counts.
      let settled = false;
      const settle = (outcome: DrawOutcome) => {
        if (settled) return;
        settled = true;
        reportDrawSettled(from.doc, outcome);
      };
      settleDraw = settle;
      let viewport: PageViewport;
      try {
        if (shared.desktop) decoded = page;
        const base = page.getViewport({ scale: 1 });
        setRatio(base.height / base.width);
        viewport = page.getViewport({ scale: from.width / base.width });
        // Under the canvas budget a wide page is drawn at a lower pixel ratio, at the same size.
        const size = canvasSize(viewport.width, viewport.height, window.devicePixelRatio);
        // Above the pixel limit, zoom can change the text layout without changing the bitmap.
        if (surface && canvas && pictured?.doc === from.doc && canvas.width === size.width && canvas.height === size.height) {
          permit.finish();
          ticket = null;
          layText(page, from, viewport, mine, canvas);
          return;
        }
        // The drawing and its text layer are both made aside and put in place together, so a
        // redraw at a new width never shows an empty page, or a drawing under the old text.
        aside = (fontDocuments.get(from.doc) ?? document).createElement('canvas');
        aside.width = size.width;
        aside.height = size.height;
        renderTask = page.render({
          canvas: aside,
          viewport,
          transform: (size.ratio === 1 ? null : [size.ratio, 0, 0, size.ratio, 0, 0]) as number[] | undefined,
        });
        renderTask.onContinue = (resume: () => void) => permit.yield(resume);
        await renderTask.promise;
      } catch {
        permit.finish();
        if (mine !== generation) return;
        // A page that cannot be drawn leaves the empty box.
        renderTask = null;
        ticket = null;
        dropAside();
        if (!pictured) freePage();
        settleDraw = null;
        settle('failed');
        return;
      }
      permit.finish();
      if (mine !== generation) return;
      renderTask = null;
      ticket = null;
      // A page with nothing drawn shows its drawing at once, as it always has; its text follows.
      if (!pictured && aside) {
        showDrawing(from, aside, viewport);
        // Let go of at once (above), the page has said its draw was cancelled.
        if (mine !== generation) return;
        dropAside();
        settleDraw = null;
        settle('drawn');
      }
      layText(page, from, viewport, mine);
    };
    const request = () => {
      const target = wanted.current;
      if (same(pictured, target) && same(texted, target)) return;
      cancel();
      const mine = generation;
      // The page is read before it waits for the raster permit, which only drawing holds.
      void target.doc.getPage(number).then((page) => {
        if (mine !== generation) return;
        if (same(pictured, target)) {
          // Drawn already; only its text layer is missing.
          const base = page.getViewport({ scale: 1 });
          layText(page, target, page.getViewport({ scale: target.width / base.width }), mine);
          return;
        }
        ticket = shared.queue.request(priority('raster'), (permit) => { void draw(page, target, permit, mine); });
      }, () => {
        if (mine !== generation) return;
        reportDrawStart(target.doc);
        reportDrawSettled(target.doc, 'failed');
      });
    };
    redraw.current = () => { if (near) request(); };

    if (forced) {
      near = true;
      request();
      return () => { redraw.current = null; release(); };
    }
    const unwatch = shared.watcher.watch(node, (isNear) => {
      if (isNear) {
        if (!near) { near = true; request(); }
        shared.queue.refresh();
      } else if (near) {
        near = false;
        cancel();
        shared.cache.trim(shared.reach());
      }
    });
    return () => {
      redraw.current = null;
      unwatch();
      release();
    };
  }, [root, number, forced, measured, shared]);

  return (
    <section
      ref={pageRef}
      className="pdf-page"
      aria-label={`Page ${number} of ${count}`}
      data-drawn={drawn ? '' : undefined}
      style={{ aspectRatio: `1 / ${ratio}` }}
    >
      {shared.desktop
        ? <div ref={surfaceRef} className="pdf-page-surface" aria-hidden="true" />
        : <canvas ref={canvasRef} className={`pdf-page-canvas${drawn ? ' is-drawn' : ''}`} aria-hidden="true" />}
      <div ref={textRef} className="textLayer" />
    </section>
  );
}
