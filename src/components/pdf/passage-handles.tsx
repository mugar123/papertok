import { readerContent, textPointAt } from './reader-content.ts';
import type { KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import { useEffect, useReducer, useRef } from 'react';
import { createPortal } from 'react-dom';
import { clickedUnit, passageBlock } from './passage-range.ts';
import { HIGHLIGHT_MIN_QUOTE_LENGTH } from '../../utils/text-highlights.ts';

type Edge = 'start' | 'end';
const edgeOf = (handle: HTMLElement): Edge => handle.dataset.edge === 'start' ? 'start' : 'end';
const words = (range: Range) => range.toString().replace(/\s+/g, ' ').trim();

interface KeyboardCaret {
  edge: Edge;
  block: HTMLElement;
  prefix: Range;
  length: number;
}

function restoreCaret({ block, prefix, length }: KeyboardCaret) {
  if (prefix.startContainer === block && prefix.toString().length === length) {
    return [prefix.endContainer, prefix.endOffset] as const;
  }
  return textPointAt(block, length);
}

interface Drag {
  listeners: AbortController;
  fixed: readonly [Node, number];
  dx: number;
  dy: number;
  x: number;
  y: number;
  moved: boolean;
  last: Range | null;
}

function caretAt(root: HTMLElement, x: number, y: number) {
  // WebKit must hit the text beneath the handles and the editor while the drag passes through
  // them. Each is marked itself: a rule hung on the document's root restyled the whole paper at
  // every step of the drag, and in Chrome whenever a mark, a handle or the editor came or went.
  const over = document.querySelectorAll<HTMLElement>('.vn-handle, .vn-pop-positioner');
  for (const element of over) element.dataset.measuringCaret = '';
  try {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !readerContent(root).contains(hit)) return null;
    const position = document.caretPositionFromPoint?.(x, y);
    if (position) return { node: position.offsetNode, offset: position.offset };
    const range = document.caretRangeFromPoint?.(x, y);
    return range ? { node: range.startContainer, offset: range.startOffset } : null;
  } finally {
    for (const element of over) delete element.dataset.measuringCaret;
  }
}

// A multi-paragraph range also has boxes for whole intervening elements.
// Measure only the first and last selected characters for the two stems.
function endpoint(current: Range, edge: Edge) {
  const part = current.cloneRange();
  if (edge === 'start' && part.startContainer instanceof Text && part.startOffset < part.startContainer.length) {
    part.setEnd(part.startContainer, part.startOffset + 1);
  } else if (edge === 'end' && part.endContainer instanceof Text && part.endOffset > 0) {
    part.setStart(part.endContainer, part.endOffset - 1);
  }
  if (edge === 'start' && part.startContainer instanceof Element) {
    const child = part.startContainer.childNodes[part.startOffset];
    if (child) part.selectNode(child);
  } else if (edge === 'end' && part.endContainer instanceof Element) {
    const child = part.endContainer.childNodes[part.endOffset - 1];
    if (child) part.selectNode(child);
  }
  const boxes = [...part.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
  const box = edge === 'start' ? boxes[0] : boxes.at(-1);
  return box && { x: edge === 'start' ? box.left : box.right, top: box.top, bottom: box.bottom };
}

export function PassageHandles({ root, range, acrossPassages = false, clipboardText, onMove, onEnd, onCancel, onMenu }: {
  acrossPassages?: boolean;
  clipboardText?: string;
  root: HTMLElement;
  /** Read at each render, so the handles follow the text as it scrolls or reflows. */
  range: () => Range | null;
  onMove: (range: Range) => void;
  onEnd: (range: Range | null) => void;
  onCancel: () => void;
  onMenu?: (event: ReactMouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void;
}) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const keyboardCaret = useRef<KeyboardCaret | null>(null);
  const drag = useRef<Drag | null>(null);
  const mouseDragClick = useRef(false);
  // The summary replaces its marked text nodes when it commits a new selection.
  useEffect(() => {
    if (drag.current) return;
    const frame = requestAnimationFrame(redraw);
    return () => cancelAnimationFrame(frame);
  }, [range]);
  useEffect(() => {
    const resetClick = () => { mouseDragClick.current = false; };
    const click = (event: MouseEvent) => {
      if (mouseDragClick.current && event.detail && event.button === 0) {
        event.preventDefault();
        event.stopPropagation();
      }
      resetClick();
    };
    window.addEventListener('mousedown', resetClick, true);
    window.addEventListener('click', click, true);
    const scroll = (event: Event) => {
      if (event.target !== root) redraw();
    };
    root.addEventListener('scroll', scroll, { passive: true, capture: true });
    window.addEventListener('resize', redraw);
    return () => {
      drag.current?.listeners.abort();
      drag.current = null;
      window.removeEventListener('mousedown', resetClick, true);
      window.removeEventListener('click', click, true);
      root.removeEventListener('scroll', scroll, true);
      window.removeEventListener('resize', redraw);
    };
  }, [root]);

  const current = range();
  if (!current) return null;
  const block = passageBlock(current.startContainer);
  const endBlock = passageBlock(current.endContainer);
  const content = readerContent(root);
  if (!block || !endBlock || !content.contains(block) || !content.contains(endBlock) || (!acrossPassages && block !== endBlock)) return null;
  const view = root.getBoundingClientRect();
  const scrollTop = root.scrollTop;
  const scrollLeft = root.scrollLeft;
  const points = { start: endpoint(current, 'start'), end: endpoint(current, 'end') };

  const eligible = (node: Node, fixed: Node) => {
    const target = passageBlock(node);
    const anchor = passageBlock(fixed);
    return target && anchor && content.contains(target) && content.contains(anchor)
      && (acrossPassages ? target.dataset.section === anchor.dataset.section : target === anchor);
  };
  const move = (event: MouseEvent) => {
    const state = drag.current;
    if (!state) return;
    if (state.x === event.clientX && state.y === event.clientY) return;
    keyboardCaret.current = null;
    state.moved = true;
    state.x = event.clientX;
    state.y = event.clientY;
    const x = event.clientX + state.dx;
    const y = event.clientY + state.dy;
    const caret = caretAt(root, x, y);
    if (!caret || !eligible(caret.node, state.fixed[0])) return;
    const { fixed } = state;
    const next = document.createRange();
    next.setStart(caret.node, caret.offset);
    next.collapse(true);
    if (next.comparePoint(fixed[0], fixed[1]) >= 0) next.setEnd(fixed[0], fixed[1]);
    else next.setStart(fixed[0], fixed[1]);
    if (next.collapsed || (!acrossPassages && words(next).length < HIGHLIGHT_MIN_QUOTE_LENGTH)) return;
    state.last = next;
    onMove(next);
  };
  const step = (edge: Edge, direction: 'left' | 'right' | 'forward' | 'backward', unit: 'character' | 'word' | 'line') => {
    const selection = window.getSelection();
    if (!selection) return;
    const from = range()?.cloneRange();
    if (!from) return;
    const saved = keyboardCaret.current;
    if (saved?.edge === edge && content.contains(saved.block)) {
      const point = restoreCaret(saved);
      if (point && edge === 'end') from.setEnd(...point);
      if (point && edge === 'start') from.setStart(...point);
    }
    if (edge === 'end') selection.setBaseAndExtent(from.startContainer, from.startOffset, from.endContainer, from.endOffset);
    else selection.setBaseAndExtent(from.endContainer, from.endOffset, from.startContainer, from.startOffset);
    selection.modify('extend', direction, unit);
    const next = selection.getRangeAt(0).cloneRange();
    selection.removeAllRanges();
    if (next.collapsed || !eligible(next.startContainer, next.endContainer)) return;
    const caret = next.cloneRange();
    caret.collapse(edge === 'start');
    // The rendered quote trims whitespace. Keep the moving caret's raw offset within its passage.
    const block = passageBlock(caret.startContainer)!;
    const prefix = caret.cloneRange();
    prefix.setStart(block, 0);
    keyboardCaret.current = { edge, block, prefix, length: prefix.toString().length };
    const box = caret.getBoundingClientRect();
    if (box.height && (box.top < view.top || box.bottom > view.bottom)) {
      root.scrollBy({ top: box.top < view.top ? box.top - view.top : box.bottom - view.bottom, behavior: 'instant' });
    }
    onEnd(next);
  };
  const keyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      onMenu?.(event);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    const edge = edgeOf(event.currentTarget);
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      step(edge, event.key === 'ArrowUp' ? 'backward' : 'forward', 'line');
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      step(edge, event.key === 'ArrowLeft' ? 'left' : 'right', event.altKey ? 'word' : 'character');
    }
  };

  const down = (event: ReactMouseEvent<HTMLElement>, pointerId: number | null) => {
    const handle = event.currentTarget;
    const edge = edgeOf(handle);
    if (event.button !== 0 || event.ctrlKey || drag.current) return;
    // A Range measured during React's render can point at removed marks by the next press.
    const selected = range();
    if (!selected) return;
    const point = endpoint(selected, edge);
    if (!point) return;
    if (pointerId !== null) {
      try {
        handle.setPointerCapture(pointerId);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return;
        throw error;
      }
    }
    event.preventDefault();
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const fixed = edge === 'start' ? [selected.endContainer, selected.endOffset] as const : [selected.startContainer, selected.startOffset] as const;
    drag.current = {
      listeners, fixed, x: event.clientX, y: event.clientY,
      dx: point.x - event.clientX, dy: (Math.max(point.top, view.top) + Math.min(point.bottom, view.bottom)) / 2 - event.clientY,
      moved: false, last: null,
    };
    if (acrossPassages) window.getSelection()?.removeAllRanges();
    const finish = (up?: MouseEvent) => {
      const state = drag.current;
      if (!state) return;
      if (up) {
        // Without pointer capture WebKit sends the click to the paper or the editor under the release.
        mouseDragClick.current = up.target !== handle;
        up.stopPropagation();
        move(up);
      }
      listeners.abort();
      drag.current = null;
      if (up && !state.moved && acrossPassages) step(edge, edge === 'start' ? 'backward' : 'forward', 'character');
      else onEnd(up ? state.last : null);
    };
    window.addEventListener('blur', () => finish(), options);
    if (pointerId === null) {
      // WebKit can resume a native text drag with mousedown on a handle and no pointerdown.
      window.addEventListener('mousemove', move, options);
      window.addEventListener('mouseup', e => { if (e.button === 0) finish(e); }, options);
    } else {
      window.addEventListener('pointermove', e => { if (e.pointerId === pointerId) move(e); }, options);
      window.addEventListener('pointerup', e => { if (e.pointerId === pointerId) finish(e); }, options);
      window.addEventListener('pointercancel', e => { if (e.pointerId === pointerId) finish(); }, options);
    }
  };

  const activate = (event: ReactMouseEvent<HTMLElement>) => {
    // The handles lie over the ends of the word a double click took, so a third click can land
    // on one. It is for the text under it.
    const under = event.detail >= 3 ? caretAt(root, event.clientX, event.clientY)?.node : null;
    const unit = under && clickedUnit(under);
    if (unit) {
      keyboardCaret.current = null;
      const whole = document.createRange();
      whole.selectNodeContents(unit);
      onEnd(whole);
    }
    if (event.detail !== 0) return;
    const edge = edgeOf(event.currentTarget);
    step(edge, edge === 'start' ? 'backward' : 'forward', 'character');
  };

  return createPortal((['start', 'end'] as const).map((edge) => {
    const point = points[edge];
    if (!point) return null;
    const node = edge === 'start' ? current.startContainer : current.endContainer;
    const cell = (node instanceof Element ? node : node.parentElement)?.closest('td, th');
    const table = cell?.closest('.ft-table-scroll');
    const middle = (point.top + point.bottom) / 2;
    const visibleCell = table && document.elementsFromPoint(point.x, middle).find(element =>
      element.matches('td, th') && table.contains(element));
    const outside = table && middle >= view.top && middle < view.bottom && visibleCell !== cell;
    const operable = acrossPassages;
    const Handle = operable ? 'button' : 'div';
    return (
      <Handle
        key={edge}
        type={operable ? 'button' : undefined}
        aria-hidden={operable ? undefined : true}
        aria-label={operable ? `Extend selection ${edge}` : undefined}
        aria-keyshortcuts={operable ? `ArrowLeft ArrowRight ArrowUp ArrowDown${onMenu ? ' Shift+F10' : ''}` : undefined}
        title={operable ? 'Use arrow keys to adjust the selection' : undefined}
        onCopy={clipboardText ? event => {
          event.clipboardData.setData('text/plain', clipboardText);
          event.preventDefault();
        } : undefined}
        onKeyDown={operable ? keyDown : undefined}
        onContextMenu={operable ? onMenu : undefined}
        onBlur={() => { keyboardCaret.current = null; }}
        onClick={operable ? activate : undefined}
        className="vn-handle"
        data-edge={edge}
        style={{
          left: point.x - view.left - root.clientLeft + scrollLeft,
          top: point.top - view.top - root.clientTop + scrollTop,
          height: point.bottom - point.top,
          visibility: outside ? 'hidden' : undefined,
        }}
        onMouseDown={event => down(event, null)}
        onPointerDown={event => down(event, event.pointerId)}
      />
    );
  }), root);
}
