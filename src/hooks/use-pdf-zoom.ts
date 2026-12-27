import { useEffect, useState, useSyncExternalStore } from 'react';
import { PDF_ZOOM_MAX, PDF_ZOOM_MIN, readPdfZoom, savePdfZoom, type PdfZoomSurface } from '../utils/reader-preferences.ts';

/**
 * Zoom for a drawn PDF: the Reader's PDF view and the editor's preview (`pdf/pdf-pages.tsx`).
 *
 * The factor is relative to the width that fits the column, so 1 is fitted, and each surface keeps
 * its own (`reader-preferences.ts`). A pinch, ⌘ or Ctrl with the wheel, ⌘+ (or ⌘=), ⌘−, ⌘0 and the
 * zoom control change it. The pages follow every change at once by stretching what is drawn; once
 * the changes stop for `SETTLE_MS` the factor is settled: it is kept, the pages are drawn again at
 * their new size and the control says the new size.
 */

/** The control's and the keys' steps, a browser's own zoom levels between the limits. */
const STEPS = [PDF_ZOOM_MIN, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, PDF_ZOOM_MAX];
/** A pinch changes the factor at every frame: the pages are drawn again only after this pause. */
const SETTLE_MS = 200;

export function clampPdfZoom(factor: number) {
  return Number.isFinite(factor) ? Math.min(PDF_ZOOM_MAX, Math.max(PDF_ZOOM_MIN, factor)) : 1;
}

/** The next step in `direction` (1 in, -1 out) from any factor, one a pinch left between steps too. */
export function stepPdfZoom(factor: number, direction: 1 | -1) {
  const next = direction > 0 ? STEPS.find(step => step > factor + 0.001) : STEPS.findLast(step => step < factor - 0.001);
  return next ?? (direction > 0 ? PDF_ZOOM_MAX : PDF_ZOOM_MIN);
}

/** The point a zoom keeps in place, in client coordinates; null keeps the middle of the view. */
export type PdfZoomAnchor = { x: number; y: number } | null;

export function createPdfZoom(surface: PdfZoomSurface) {
  let factor = readPdfZoom(surface);
  let settled = factor;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const changes = new Set<(factor: number, anchor: PdfZoomAnchor) => void>();
  const settles = new Set<() => void>();
  const settle = () => {
    timer = undefined;
    if (settled === factor) return;
    settled = factor;
    savePdfZoom(surface, factor);
    for (const listener of [...settles]) listener();
  };
  const set = (next: number, anchor: PdfZoomAnchor = null) => {
    const clamped = clampPdfZoom(next);
    if (clamped === factor) return;
    factor = clamped;
    for (const listener of [...changes]) listener(factor, anchor);
    clearTimeout(timer);
    timer = setTimeout(settle, SETTLE_MS);
  };
  return {
    /** The factor the pages are shown at, at every frame of a gesture. */
    factor: () => factor,
    /** The factor once the changes have stopped: the one the pages are drawn for, kept and said. */
    settled: () => settled,
    set,
    zoomIn: (anchor: PdfZoomAnchor = null) => set(stepPdfZoom(factor, 1), anchor),
    zoomOut: (anchor: PdfZoomAnchor = null) => set(stepPdfZoom(factor, -1), anchor),
    /** Back to the width that fits the column, about the middle of the view. */
    fit: () => set(1),
    onChange(listener: (factor: number, anchor: PdfZoomAnchor) => void) {
      changes.add(listener);
      return () => { changes.delete(listener); };
    },
    onSettle(listener: () => void) {
      settles.add(listener);
      return () => { settles.delete(listener); };
    },
    /** A surface that goes settles at once, so a change made just before is kept. */
    flush() {
      if (timer === undefined) return;
      clearTimeout(timer);
      settle();
    },
  };
}
export type PdfZoom = ReturnType<typeof createPdfZoom>;

/** One surface's zoom, kept for as long as the component that owns the surface. */
export function usePdfZoom(surface: PdfZoomSurface) {
  const [zoom] = useState(() => createPdfZoom(surface));
  useEffect(() => () => zoom.flush(), [zoom]);
  return zoom;
}

export function usePdfZoomFactor(zoom: PdfZoom) {
  return useSyncExternalStore(zoom.onChange, zoom.factor);
}

export function usePdfZoomSettled(zoom: PdfZoom) {
  return useSyncExternalStore(zoom.onSettle, zoom.settled);
}

type Box = { left: number; top: number; width: number; height: number };

/**
 * The scroll offsets that keep `point` over the same place of a page after a zoom: the page's box
 * was `before`, and is `after` at the new size with the scroll offsets still at `scroll`. Pages lie
 * apart by fixed gaps and are centred while narrower than the view, so the place is found on the
 * page itself rather than by scaling the offsets.
 */
export function pdfZoomScroll(point: { x: number; y: number }, before: Box, after: Box, scroll: { left: number; top: number }) {
  if (!(before.width > 0 && before.height > 0)) return scroll;
  return {
    left: scroll.left + after.left + ((point.x - before.left) / before.width) * after.width - point.x,
    top: scroll.top + after.top + ((point.y - before.top) / before.height) * after.height - point.y,
  };
}

/** WebKit reports a trackpad pinch as gesture events; no other engine has them. */
type GestureEvent = Event & { scale: number; clientX: number; clientY: number };

/**
 * A pinch and ⌘ or Ctrl with the wheel over `scroller`, about the pointer; a plain wheel scrolls.
 * Without a `zoom` (a PDF out of sight) nothing is listened to.
 */
export function usePdfZoomGestures(scroller: HTMLElement | null, zoom: PdfZoom | null) {
  useEffect(() => {
    if (!scroller || !zoom) return undefined;
    // WebKit reports a pinch as gesture events, other engines as the wheel with Ctrl. While a gesture
    // runs, a wheel with Ctrl is the same pinch told twice, and only the gesture counts.
    let pinching = false;
    let pinched = 1;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (pinching) return;
      const unit = event.deltaMode === 1 ? 16 : 1;
      zoom.set(zoom.factor() * Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.012 : 0.004)), { x: event.clientX, y: event.clientY });
    };
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      pinching = true;
      pinched = 1;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const gesture = event as GestureEvent;
      if (!(gesture.scale > 0)) return;
      zoom.set(zoom.factor() * (gesture.scale / pinched), { x: gesture.clientX, y: gesture.clientY });
      pinched = gesture.scale;
    };
    const onGestureEnd = (event: Event) => {
      event.preventDefault();
      pinching = false;
    };
    scroller.addEventListener('wheel', onWheel, { passive: false });
    scroller.addEventListener('gesturestart', onGestureStart);
    scroller.addEventListener('gesturechange', onGestureChange);
    scroller.addEventListener('gestureend', onGestureEnd);
    return () => {
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('gesturestart', onGestureStart);
      scroller.removeEventListener('gesturechange', onGestureChange);
      scroller.removeEventListener('gestureend', onGestureEnd);
    };
  }, [scroller, zoom]);
}

type ZoomKey = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'defaultPrevented' | 'preventDefault' | 'target'>;

/** Where ⌘+ and ⌘− belong to what is typed: a field, the source, the agent's composer. */
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';

/**
 * ⌘+ (or ⌘=), ⌘− and ⌘0, with Ctrl on other systems, pressed with the focus in the surface showing
 * a drawn PDF: the Reader's viewer while its PDF view shows, the editor's preview while its PDF tab
 * shows pages. Each surface calls this from its own key handler only while its PDF is on view, so a
 * press in the text view never reaches it; a press in a field, or one another handler took (the
 * citation map's), is left alone. True when the press was a zoom.
 */
export function pdfZoomShortcut(event: ZoomKey, zoom: PdfZoom) {
  if (event.defaultPrevented || event.altKey || !(event.metaKey || event.ctrlKey)) return false;
  const target = event.target as Partial<Pick<Element, 'closest'>> | null;
  if (typeof target?.closest === 'function' && target.closest(EDITABLE)) return false;
  if (event.key === '+' || event.key === '=') zoom.zoomIn();
  else if (event.key === '-' || event.key === '_') zoom.zoomOut();
  else if (event.key === '0') zoom.fit();
  else return false;
  event.preventDefault();
  return true;
}
