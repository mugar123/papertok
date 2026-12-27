import type { KeyboardEvent, PointerEvent, Ref } from 'react';
import { memo, useCallback, useId, useImperativeHandle, useLayoutEffect, useRef } from 'react';
import { citationTimelineZone } from '../../utils/citation-map.ts';

export interface CitationTimelineHandle {
  /** Draws the window over the years in view, in the strip's own pixels. */
  show: (start: number, end: number) => void;
}

interface TimelineDot { key: string; x: number; y: number; accent: string; centre: boolean; hidden: boolean }

const TRACK = 40;

/**
 * The whole range of the Mac window's citation map, flattened under it, with
 * a window over the years the map is showing. Dragging the window moves the
 * map through time; its two handles stretch time and leave the citation scale
 * alone; a press outside it jumps there.
 *
 * The window follows the map's scroll, which fires every frame, so it is
 * drawn through `show` and not through props: its position never renders.
 * It is one slider to assistive tech and the keyboard: the arrows move it,
 * with Shift they widen and narrow it, Home shows every year. The zoom
 * control and the toolbar's jumps change the years in view without a drag.
 */
export const CitationTimeline = memo(function CitationTimeline({ ref, width, dots, nowX, years, minWindow, describe, onSlide, onStretch }: {
  ref: Ref<CitationTimelineHandle>;
  width: number;
  dots: TimelineDot[];
  /** The centre paper's year, when it has one. */
  nowX: number | null;
  years: { year: number | string; x: number }[];
  /** The narrowest window, in pixels: the map's furthest zoom. */
  minWindow: number;
  /** The years a window covers, in words. */
  describe: (start: number, end: number) => { text: string; now: number; min: number; max: number };
  onSlide: (start: number, animate: boolean) => void;
  onStretch: (start: number, end: number) => void;
}) {
  const root = useRef<HTMLDivElement | null>(null);
  const frame = useRef<SVGRectElement | null>(null);
  const before = useRef<SVGRectElement | null>(null);
  const after = useRef<SVGRectElement | null>(null);
  const startGrip = useRef<SVGLineElement | null>(null);
  const endGrip = useRef<SVGLineElement | null>(null);
  const shown = useRef({ start: 0, end: width });
  const drawnWidth = useRef(0);
  const press = useRef<{ mode: 'start' | 'end' | 'slide'; grab: number } | null>(null);
  const keysId = useId();

  const show = useCallback((start: number, end: number) => {
    shown.current = { start, end };
    const span = Math.max(0, end - start);
    frame.current?.setAttribute('x', String(start + 0.5));
    frame.current?.setAttribute('width', String(Math.max(0, span - 1)));
    before.current?.setAttribute('width', String(Math.max(0, start)));
    after.current?.setAttribute('x', String(end));
    after.current?.setAttribute('width', String(Math.max(0, width - end)));
    for (const [grip, x] of [[startGrip.current, start + 0.5], [endGrip.current, end - 0.5]] as const) {
      grip?.setAttribute('x1', String(x));
      grip?.setAttribute('x2', String(x));
    }
    const words = describe(start, end);
    root.current?.setAttribute('aria-valuetext', words.text);
    root.current?.setAttribute('aria-valuenow', String(words.now));
    root.current?.setAttribute('aria-valuemin', String(words.min));
    root.current?.setAttribute('aria-valuemax', String(words.max));
  }, [describe, width]);
  useImperativeHandle(ref, () => ({ show }), [show]);
  // A strip of a new width starts whole; the map reports its view right
  // after. New papers on the same strip leave the window where it is.
  useLayoutEffect(() => {
    if (drawnWidth.current === width) {
      show(shown.current.start, shown.current.end);
      return;
    }
    drawnWidth.current = width;
    show(0, width);
  }, [show, width]);

  const at = (event: PointerEvent<HTMLDivElement>) => event.nativeEvent.offsetX;
  const zoneAt = (x: number) => citationTimelineZone(x, shown.current, width);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const x = at(event);
    const zone = zoneAt(x);
    const { start, end } = shown.current;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (zone === 'jump') {
      const half = (end - start) / 2;
      onSlide(x - half, true);
      press.current = { mode: 'slide', grab: half };
    } else {
      press.current = { mode: zone, grab: x - start };
    }
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const x = at(event);
    const held = press.current;
    if (!held) {
      const zone = zoneAt(x);
      event.currentTarget.style.cursor = zone === 'slide' ? 'grab' : zone === 'jump' ? 'pointer' : 'ew-resize';
      return;
    }
    const { start, end } = shown.current;
    if (held.mode === 'slide') onSlide(x - held.grab, false);
    else if (held.mode === 'start') onStretch(Math.min(Math.max(0, x), end - minWindow), end);
    else onStretch(start, Math.max(Math.min(width, x), start + minWindow));
  };
  const release = () => { press.current = null; };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const { start, end } = shown.current;
    const step = Math.max(8, (end - start) / 10);
    const towards = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? -1 : 0;
    if (event.key === 'Home') onStretch(0, width);
    else if (!towards) return;
    else if (!event.shiftKey) onSlide(start + towards * step, false);
    else if (towards > 0) onStretch(Math.max(0, start - step / 2), Math.min(width, end + step / 2));
    else if (end - start - step >= minWindow) onStretch(start + step / 2, end - step / 2);
    event.preventDefault();
  };

  return (
    <div
      ref={root}
      className="graph-timeline"
      role="slider"
      tabIndex={0}
      aria-label="Years in view"
      aria-orientation="horizontal"
      aria-valuenow={0}
      aria-describedby={keysId}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={release}
      onPointerCancel={release}
      onKeyDown={onKeyDown}
    >
      <span id={keysId} className="sr-only">
        Arrow keys move through the years. Shift with an arrow widens or narrows them. Home shows every year.
      </span>
      <svg width={width} height={TRACK + 16} aria-hidden="true">
        {nowX !== null && <line className="graph-timeline-now" x1={nowX} x2={nowX} y1={0} y2={TRACK} />}
        {dots.map(dot => (
          <circle key={dot.key} className="graph-timeline-dot" data-hidden={dot.hidden || undefined} cx={dot.x} cy={5 + dot.y * (TRACK - 10)} r={dot.centre ? 3.5 : 2.2} fill={dot.accent} />
        ))}
        <rect ref={before} className="graph-timeline-shade" x={0} y={0} height={TRACK} />
        <rect ref={after} className="graph-timeline-shade" y={0} height={TRACK} />
        <rect ref={frame} className="graph-timeline-window" y={0.5} height={TRACK - 1} rx={3} />
        <line ref={startGrip} className="graph-timeline-grip" y1={13} y2={TRACK - 13} />
        <line ref={endGrip} className="graph-timeline-grip" y1={13} y2={TRACK - 13} />
        {years.map(tick => (
          <text key={tick.year} className="graph-timeline-year" x={tick.x} y={TRACK + 12}>{tick.year}</text>
        ))}
      </svg>
    </div>
  );
});
