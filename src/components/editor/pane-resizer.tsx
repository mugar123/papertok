import { doubleClickInterval } from '../../utils/double-click.ts';
import { useEffect, useRef, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';

const STEP = 16;
/** A click on the edge steps the column by this much, wrapping back to its narrowest past its widest. */
const CLICK_STEP = 64;
/** A press that travels no farther than this is a click on the edge, not a drag. */
const CLICK_SLOP = 3;

/**
 * The edge between two of the editor's columns, a 24px track of its own (column-layout.ts), after
 * the agent panel's edge (agent-panel.tsx, AgentResizer). It is dragged by one pointer at a time:
 * other pointers are ignored until that one lets go. Like that edge, the columns follow it at every
 * frame of a drag (`onDrag` draws a width, and `null` gives back the one the editor holds); the
 * width is kept when the edge is let go. Nothing needs the drag: a click steps the width, the
 * arrow keys move the edge, Home and End go to the narrowest and the widest, and a double click
 * goes back to the default. `width` and `max` are the drawn width and the most the editor's room
 * allows now, so what it announces is what is on screen.
 */
export function PaneResizer({ label, controls, side, width, min, max, defaultWidth, onDrag, onCommit }: {
  label: string;
  controls: string;
  side: 'start' | 'end';
  width: number;
  min: number;
  max: number;
  defaultWidth: number;
  onDrag: (width: number | null) => void;
  onCommit: (width: number) => void;
}) {
  const drag = useRef<{ pointer: number; x: number; from: number; to: number; moved: boolean; frame: number; shown: boolean } | null>(null);
  // A click's step waits out a double click's second press, which resets the width instead.
  const step = useRef(0);
  useEffect(() => () => {
    window.clearTimeout(step.current);
    // An edge leaves mid-drag only when the columns themselves change (the files fold, the preview
    // stacks), and the editor has drawn those by then: nothing is given back here.
    if (drag.current) cancelAnimationFrame(drag.current.frame);
  }, []);
  const direction = side === 'start' ? 1 : -1;
  const widest = Math.max(min, max);
  const within = (value: number) => Math.round(Math.min(widest, Math.max(min, value)));

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current || !event.isPrimary || event.button !== 0) return;
    window.clearTimeout(step.current);
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.setAttribute('data-dragging', '');
    drag.current = { pointer: event.pointerId, x: event.clientX, from: width, to: width, moved: false, frame: 0, shown: false };
  };
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointer) return;
    state.moved ||= Math.abs(event.clientX - state.x) > CLICK_SLOP;
    state.to = within(state.from + direction * (event.clientX - state.x));
    // A press that has not travelled is still a click: nothing is drawn for it.
    if (state.frame || !state.moved) return;
    state.frame = requestAnimationFrame(() => {
      state.frame = 0;
      if (drag.current !== state) return;
      state.shown = true;
      onDrag(state.to);
    });
  };
  const end = (event: ReactPointerEvent<HTMLDivElement>, keep: boolean) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointer) return;
    drag.current = null;
    cancelAnimationFrame(state.frame);
    event.currentTarget.removeAttribute('data-dragging');
    if (keep && state.moved && state.to !== width) {
      // The last pointer position may be newer than the last frame drawn.
      onDrag(state.to);
      onCommit(state.to);
      return;
    }
    if (state.shown) onDrag(null);
    if (!keep || state.moved) return;
    const next = width >= widest ? min : within(width + CLICK_STEP);
    step.current = window.setTimeout(() => onCommit(next), doubleClickInterval());
  };
  const key = (event: KeyboardEvent<HTMLDivElement>) => {
    // The arrows move the edge itself: toward the column's side narrows it.
    const toward = side === 'start' ? 'ArrowLeft' : 'ArrowRight';
    const away = side === 'start' ? 'ArrowRight' : 'ArrowLeft';
    const to = event.key === toward ? within(width - STEP)
      : event.key === away ? within(width + STEP)
        : event.key === 'Home' ? min
          : event.key === 'End' ? widest : undefined;
    if (to === undefined) return;
    event.preventDefault();
    // A click's step still waiting would land after the key and undo it: the key is the newer intent.
    window.clearTimeout(step.current);
    if (to !== width) onCommit(to);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={widest}
      aria-valuetext={`${width} pixels`}
      tabIndex={0}
      className="le-resizer"
      data-side={side}
      title="Drag or click to resize. Double-click to reset."
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={event => end(event, true)}
      onPointerCancel={event => end(event, false)}
      onLostPointerCapture={event => end(event, false)}
      onDoubleClick={() => {
        window.clearTimeout(step.current);
        onCommit(within(defaultWidth));
      }}
      onKeyDown={key}
    />
  );
}
