import type { RefObject } from 'react';
import type { CitationMapView, CitationMapZoom } from '../utils/citation-map.ts';
import { cubicBezier } from 'framer-motion';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EASE_OUT_QUAD, MOTION_SHEET_S } from '../utils/motion-curves.ts';
import {
  CITATION_MAP_FITTED,
  CITATION_MAP_GEOMETRY,
  DESKTOP_CITATION_MAP,
  citationMapFractionAt,
  citationMapScrollFor,
  citationMapSpan,
  citationMapZoomToWindow,
  clampCitationMapView,
} from '../utils/citation-map.ts';

interface Box { width: number; height: number }
interface Point { x: number; y: number }
interface Plot { box: Box; reserve: Point }

function fractionAt(view: CitationMapView, { box, reserve }: Plot, at = { x: box.width / 2, y: box.height / 2 }) {
  return {
    x: citationMapFractionAt(view.left, at.x, Math.round(box.width * view.x), 'x', reserve.x),
    y: citationMapFractionAt(view.top, at.y, Math.round(box.height * view.y), 'y', reserve.y),
  };
}

function anchorAt(zoom: CitationMapZoom, fraction: Point, { box, reserve }: Plot, at = { x: box.width / 2, y: box.height / 2 }) {
  return clampCitationMapView({
    ...zoom,
    left: citationMapScrollFor(fraction.x, at.x, Math.round(box.width * zoom.x), 'x', reserve.x),
    top: citationMapScrollFor(fraction.y, at.y, Math.round(box.height * zoom.y), 'y', reserve.y),
  }, box);
}

// Keep the year and citation count at the centre when the window changes size.
function resizeView(view: CitationMapView, before: Plot, after: Plot) {
  if (before.box.width === after.box.width && before.box.height === after.box.height
    && before.reserve.x === after.reserve.x && before.reserve.y === after.reserve.y) return view;
  return anchorAt(view, fractionAt(view, before), after);
}

const easeZoom = cubicBezier(...EASE_OUT_QUAD);

/**
 * Zoom for the Mac window's citation map.
 *
 * The map zooms by growing: the plot is laid out `zoom` times the size of its
 * view, so the stars keep their size and move apart, and the view scrolls over
 * it. Scrolling is the system's own (two fingers and their momentum); this
 * hook owns what the system does not: the zoom, the mouse drag, and where the
 * view must be scrolled to after either.
 *
 * `view` is what the map should show. A gesture writes it at once and the
 * DOM follows on the next frame, the plot's new size first and the scroll
 * offset after it, so several events in one frame cost one render.
 *
 * A pinch and ⌘ with the wheel follow the fingers. A double-click, the zoom
 * control and a jump ease from the visible frame. A repeated zoom step
 * counts from the last requested scale. Key presses take effect at once.
 */
export function useCitationMapZoom({ enabled, box, reserve, scrollRef, resetKey, reducedMotion, onView }: {
  enabled: boolean;
  box: Box;
  /** The room the layout keeps for a centre with no year or count (its `reserve`). */
  reserve: Point;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** A new map: the zoom goes back to the fitted view. */
  resetKey: string;
  reducedMotion: boolean;
  /** Told of every change to the view, without a render: the timeline follows it. */
  onView: (view: CitationMapView) => void;
}) {
  const [held, setHeld] = useState<{ key: string; zoom: CitationMapZoom }>({ key: resetKey, zoom: CITATION_MAP_FITTED });
  // A map that goes away (the list takes its place, the graph reloads) or
  // gives way to another centre comes back fitted: the view is scrolled to
  // the start again, and a zoom kept from before would not match it.
  if ((!enabled || held.key !== resetKey) && held.zoom !== CITATION_MAP_FITTED) setHeld({ key: resetKey, zoom: CITATION_MAP_FITTED });
  const zoom = enabled && held.key === resetKey ? held.zoom : CITATION_MAP_FITTED;

  const view = useRef<CitationMapView>(CITATION_MAP_FITTED);
  const drawn = useRef<CitationMapZoom>(CITATION_MAP_FITTED);
  const focusedInMap = useRef<HTMLElement | null>(null);
  const awaitsScroll = useRef(false);
  const flushFrame = useRef(0);
  const motionFrame = useRef(0);
  const glideFrame = useRef(0);
  const stepTarget = useRef<CitationMapView | null>(null);
  const zoomingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef({ box, reserve, resetKey, reducedMotion, onView });

  const clearTween = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller?.hasAttribute('data-tween')) return;
    scroller.removeAttribute('data-tween');
    for (const name of ['x', 'y', 'dx', 'dy', 'rail']) scroller.style.removeProperty('--map-' + name);
  }, [scrollRef]);

  // An interrupted zoom keeps its preview on screen. The plot is still laid
  // out at the scale it had before the zoom began, and removing the preview
  // here would paint that scale until the next layout lands.
  const stop = useCallback(() => {
    cancelAnimationFrame(motionFrame.current);
    cancelAnimationFrame(glideFrame.current);
    motionFrame.current = 0;
    glideFrame.current = 0;
    stepTarget.current = null;
  }, []);

  useLayoutEffect(() => {
    view.current = CITATION_MAP_FITTED;
    return () => {
      stop();
      clearTween();
      cancelAnimationFrame(flushFrame.current);
      flushFrame.current = 0;
      awaitsScroll.current = false;
    };
  }, [resetKey, enabled, stop, clearTween]);

  useLayoutEffect(() => {
    const previous = latest.current;
    latest.current = { box, reserve, resetKey, reducedMotion, onView };
    if (view.current.x === 1 && view.current.y === 1) return;
    const resized = resizeView(view.current, previous, latest.current);
    if (resized !== view.current) {
      view.current = resized;
      if (stepTarget.current) stepTarget.current = resizeView(stepTarget.current, previous, latest.current);
      awaitsScroll.current = true;
    }
  });

  // Loading another page can replace a focused star with a group even
  // when the zoom and the viewport stay the same.
  useLayoutEffect(() => {
    if (!enabled || !focusedInMap.current || focusedInMap.current.isConnected) return;
    focusedInMap.current = null;
    const active = document.activeElement;
    if (!active || active === document.body) scrollRef.current?.focus({ preventScroll: true });
  });

  // The plot has its new size. Its scroll offset can now land.
  useLayoutEffect(() => {
    // The plot was laid out again. A resize in the middle of a zoom keeps the
    // preview, which the next frame redraws for the new size.
    if (drawn.current !== zoom || !motionFrame.current) clearTween();
    drawn.current = zoom;
    const scroller = scrollRef.current;
    if (!enabled || !scroller) return;
    if (awaitsScroll.current) {
      awaitsScroll.current = false;
      scroller.scrollLeft = view.current.left;
      scroller.scrollTop = view.current.top;
    }
    latest.current.onView(view.current);
  }, [zoom, box.width, box.height, reserve.x, reserve.y, enabled, scrollRef, clearTween]);

  const flush = useCallback(() => {
    flushFrame.current = 0;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const { x, y, left, top } = view.current;
    if (drawn.current.x === x && drawn.current.y === y) {
      clearTween();
      scroller.scrollLeft = left;
      scroller.scrollTop = top;
      latest.current.onView(view.current);
      return;
    }
    awaitsScroll.current = true;
    const key = latest.current.resetKey;
    setHeld(previous => (previous.key === key && previous.zoom.x === x && previous.zoom.y === y
      ? previous : { key, zoom: { x, y } }));
  }, [scrollRef, clearTween]);

  // The centre mark and its chip slide when a neighbourhood arrives
  // (paper-card.css). A zoom moves them every frame, and a mark that eased
  // after each one would trail the map, so the scroller says when it is
  // being zoomed and for a moment after.
  const write = useCallback((next: CitationMapView) => {
    const scroller = scrollRef.current;
    if (scroller && (next.x !== view.current.x || next.y !== view.current.y)) {
      scroller.setAttribute('data-zooming', '');
      clearTimeout(zoomingTimer.current);
      zoomingTimer.current = setTimeout(() => scroller.removeAttribute('data-zooming'), 320);
    }
    view.current = next;
  }, [scrollRef]);

  const show = useCallback((next: CitationMapView) => {
    write(clampCitationMapView(next, latest.current.box));
    if (!flushFrame.current) flushFrame.current = requestAnimationFrame(flush);
  }, [flush, write]);

  const moveTo = useCallback((next: CitationMapView, animate: boolean, point?: Point) => {
    stop();
    const plot = latest.current;
    const target = clampCitationMapView(next, plot.box);
    if (!animate || plot.reducedMotion) {
      show(target);
      return;
    }
    // Keep the data under a double click pinned there at every scale. A
    // jump between different regions moves their centres instead.
    const from = view.current;
    const start = fractionAt(from, plot, point);
    const end = fractionAt(target, plot, point);
    const scroller = scrollRef.current;
    if (!scroller) return;
    cancelAnimationFrame(flushFrame.current);
    flushFrame.current = 0;
    const then = performance.now();
    const step = (now: number) => {
      const elapsed = Math.max(0, now - then) / (MOTION_SHEET_S * 1000);
      if (elapsed >= 1 || latest.current.reducedMotion) {
        motionFrame.current = 0;
        stepTarget.current = null;
        write(resizeView(target, plot, latest.current));
        flush();
      } else {
        const progress = easeZoom(elapsed);
        const frame = anchorAt({
          x: from.x * (target.x / from.x) ** progress,
          y: from.y * (target.y / from.y) ** progress,
        }, {
          x: start.x + (end.x - start.x) * progress,
          y: start.y + (end.y - start.y) * progress,
        }, plot, point);
        write(resizeView(frame, plot, latest.current));
        // Preview the current layout about the fixed axis margins. Only the
        // final frame needs collision detection, grouping and label placement.
        const { box, reserve } = latest.current;
        const transform = (axis: 'x' | 'y', size: number, scroll: number, offset: number) => {
          const span = citationMapSpan(Math.round(size * drawn.current[axis]), axis, reserve[axis]);
          const scale = citationMapSpan(Math.round(size * view.current[axis]), axis, reserve[axis]).length / span.length;
          const shift = scroll - offset + span.start * (1 - scale);
          scroller.style.setProperty('--map-' + axis, String(scale));
          scroller.style.setProperty('--map-d' + axis, shift + 'px');
          // The citation scale stays at the viewport's left edge.
          if (axis === 'x') scroller.style.setProperty('--map-rail', ((scroll - shift) / scale - scroll) + 'px');
        };
        const { scrollLeft, scrollTop } = scroller;
        scroller.setAttribute('data-tween', '');
        transform('x', box.width, scrollLeft, view.current.left);
        transform('y', box.height, scrollTop, view.current.top);
        latest.current.onView(view.current);
        motionFrame.current = requestAnimationFrame(step);
      }
    };
    motionFrame.current = requestAnimationFrame(step);
  }, [flush, show, stop, write, scrollRef]);

  /** Zooms both axes about a point of the view, its middle unless told otherwise. */
  const zoomAt = useCallback((factor: number, pointer: Point | null, animate: boolean) => {
    const plot = latest.current;
    const from = pointer ? view.current : stepTarget.current ?? view.current;
    const at = pointer ?? undefined;
    const next = clampCitationMapView({ ...from, x: from.x * factor, y: from.y * factor }, plot.box);
    const target = anchorAt(next, fractionAt(from, plot, at), plot, at);
    moveTo(target, animate, at);
    if (!pointer && motionFrame.current) stepTarget.current = target;
  }, [moveTo]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!enabled || !scroller) return undefined;
    const within = (event: { clientX: number; clientY: number }) => {
      const rect = scroller.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const onControl = (target: EventTarget | null) => target instanceof Element
      && Boolean(target.closest('button, a, input, [role="slider"]'));
    const onFocusIn = (event: FocusEvent) => {
      focusedInMap.current = event.target instanceof HTMLElement && event.target !== scroller ? event.target : null;
    };
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && !scroller.contains(event.relatedTarget)) focusedInMap.current = null;
    };

    const onScroll = () => {
      // While this hook is the one moving the view, the view is what it wrote.
      if (!motionFrame.current && !flushFrame.current && !awaitsScroll.current) {
        // Chromium can clamp the old plot's scroll position before the
        // resize observer delivers the new viewport. It is not a pan.
        const viewport = latest.current.box;
        if (Math.abs(scroller.clientWidth - viewport.width) > 1
          || Math.abs(scroller.clientHeight - viewport.height - CITATION_MAP_GEOMETRY.yearRailHeight) > 1) return;
        view.current = { ...view.current, left: scroller.scrollLeft, top: scroller.scrollTop };
      }
      latest.current.onView(view.current);
    };

    const resumePan = () => {
      if (motionFrame.current) flush();
      stop();
      clearTimeout(zoomingTimer.current);
      scroller.removeAttribute('data-zooming');
    };

    // Chromium reports a trackpad pinch as Ctrl+wheel with deltaY equal
    // to -100 times the logarithm of the scale change. Plain wheel pans.
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return resumePan();
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : 1;
      zoomAt(Math.exp(-event.deltaY * unit * (event.ctrlKey ? 0.01 : 0.004)), within(event), false);
    };

    // A mouse has no two-finger scroll: it drags the map, and a flick keeps
    // going for a moment after the button is let go.
    let drag: { id: number; x: number; y: number; moved: boolean; trail: { at: number; x: number; y: number }[] } | null = null;
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.button !== 0 || onControl(event.target)) return;
      // A fitted map cannot move: a press that slips is still a click on it.
      if (scroller.scrollWidth <= scroller.clientWidth && scroller.scrollHeight <= scroller.clientHeight) return;
      resumePan();
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false, trail: [{ at: event.timeStamp, x: event.clientX, y: event.clientY }] };
    };
    const endDrag = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      const ended = drag;
      drag = null;
      if (!ended.moved) return;
      scroller.removeAttribute('data-dragging');
      if (event.type !== 'pointerup') return;
      // The click that ends a drag is not a pick.
      const swallow = (click: MouseEvent) => {
        click.stopPropagation();
        click.preventDefault();
      };
      scroller.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => scroller.removeEventListener('click', swallow, { capture: true }), 0);
      if (latest.current.reducedMotion) return;
      const last = ended.trail[ended.trail.length - 1];
      const first = ended.trail.find(sample => last.at - sample.at <= 100) ?? ended.trail[0];
      const span = Math.max(1, last.at - first.at);
      let vx = (last.x - first.x) / span;
      let vy = (last.y - first.y) / span;
      if (event.timeStamp - last.at > 80 || Math.hypot(vx, vy) < 0.05) return;
      let then = performance.now();
      const glide = (now: number) => {
        if (latest.current.reducedMotion) {
          glideFrame.current = 0;
          return;
        }
        const elapsed = Math.max(0, Math.min(32, now - then));
        then = now;
        scroller.scrollLeft -= vx * elapsed;
        scroller.scrollTop -= vy * elapsed;
        const decay = Math.exp(-elapsed / 200);
        vx *= decay;
        vy *= decay;
        glideFrame.current = Math.hypot(vx, vy) < 0.02 ? 0 : requestAnimationFrame(glide);
      };
      glideFrame.current = requestAnimationFrame(glide);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      if (!(event.buttons & 1)) return endDrag(event);
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved) {
        if (Math.hypot(dx, dy) < 4) return;
        drag.moved = true;
        scroller.setPointerCapture(event.pointerId);
        scroller.setAttribute('data-dragging', '');
      }
      drag.x = event.clientX;
      drag.y = event.clientY;
      drag.trail.push({ at: event.timeStamp, x: event.clientX, y: event.clientY });
      if (drag.trail.length > 6) drag.trail.shift();
      scroller.scrollLeft -= dx;
      scroller.scrollTop -= dy;
    };

    const onDoubleClick = (event: MouseEvent) => {
      if (!onControl(event.target)) zoomAt(event.altKey ? 0.5 : 2, within(event), true);
    };

    // ⌘+, ⌘− and ⌘0 work anywhere in the sheet. The keys alone are
    // shortcuts only while the map has the focus (WCAG 2.2 SC 2.1.4), so a
    // word spoken to a speech-input program does not zoom it.
    const map = scroller.closest<HTMLElement>('.graph-map') ?? scroller;
    const onKeyDown = (event: KeyboardEvent) => {
      if (map.inert || event.altKey || (event.metaKey && event.ctrlKey) || event.defaultPrevented) return;
      const command = event.metaKey || event.ctrlKey;
      if (!command && !(event.target instanceof Node && map.contains(event.target))) return;
      if (event.target instanceof Node && scroller.contains(event.target)
        && /^(Arrow(Left|Right|Up|Down)|Page(Up|Down)|Home|End| )$/.test(event.key)) return resumePan();
      const { step } = DESKTOP_CITATION_MAP;
      const factor = event.key === '+' || event.key === '=' ? step : event.key === '-' || event.key === '_' ? 1 / step : 0;
      if (factor) zoomAt(factor, null, false);
      else if (event.key === '0') moveTo(CITATION_MAP_FITTED, false);
      else return;
      event.preventDefault();
    };

    scroller.addEventListener('focusin', onFocusIn);
    scroller.addEventListener('focusout', onFocusOut);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    scroller.addEventListener('wheel', onWheel, { passive: false });
    scroller.addEventListener('pointerdown', onPointerDown);
    scroller.addEventListener('pointermove', onPointerMove);
    scroller.addEventListener('pointerup', endDrag);
    scroller.addEventListener('pointercancel', endDrag);
    scroller.addEventListener('lostpointercapture', endDrag);
    scroller.addEventListener('dblclick', onDoubleClick);
    // On the sheet, not the window: a paper opened over the map is another
    // dialog in another branch of the page, and its key presses are its own.
    const sheet = scroller.closest<HTMLElement>('.related-sheet') ?? map;
    sheet.addEventListener('keydown', onKeyDown);
    return () => {
      scroller.removeEventListener('focusin', onFocusIn);
      scroller.removeEventListener('focusout', onFocusOut);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('wheel', onWheel);
      scroller.removeEventListener('pointerdown', onPointerDown);
      scroller.removeEventListener('pointermove', onPointerMove);
      scroller.removeEventListener('pointerup', endDrag);
      scroller.removeEventListener('pointercancel', endDrag);
      scroller.removeEventListener('lostpointercapture', endDrag);
      scroller.removeEventListener('dblclick', onDoubleClick);
      sheet.removeEventListener('keydown', onKeyDown);
      clearTimeout(zoomingTimer.current);
      scroller.removeAttribute('data-dragging');
      scroller.removeAttribute('data-zooming');
    };
  }, [enabled, scrollRef, moveTo, stop, zoomAt, flush]);

  return {
    zoom,
    /** The plot's size at this zoom. */
    size: { width: Math.round(box.width * zoom.x), height: Math.round(box.height * zoom.y) },
    /** The zoom control's steps, about the middle of the view. Eased for a pointer, at once for a key. */
    zoomBy: useCallback((factor: number, animate: boolean) => zoomAt(factor, null, animate), [zoomAt]),
    /** A jump to a framed view: the fitted map, the references, the citations. */
    flyTo: moveTo,
    /** The timeline's handles: stretches time to show a window of the whole range, and leaves the citations as they are. */
    showYears: useCallback((start: number, end: number) => {
      const { zoom: x, scrollLeft: left } = citationMapZoomToWindow(start, end, latest.current.box.width, latest.current.reserve.x);
      moveTo({ ...view.current, x, left }, false);
    }, [moveTo]),
    /** The timeline's window, dragged or jumped to: scrolls so the view starts `start` pixels into the whole range. */
    slideYears: useCallback((start: number, animate: boolean) => {
      const { box: viewport, reserve: kept } = latest.current;
      const fit = citationMapSpan(viewport.width, 'x', kept.x);
      const left = citationMapScrollFor((start - fit.start) / fit.length, 0, Math.round(viewport.width * view.current.x), 'x', kept.x);
      moveTo({ ...view.current, left }, animate);
    }, [moveTo]),
  };
}
