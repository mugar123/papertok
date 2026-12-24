import { useLayoutEffect, useRef, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { dropAtSlot, dropItems, type DropPosition } from './mac-library-model.ts';

type Slot = { node: HTMLElement; id: string; rect: DOMRect; animation?: Animation };
const DRAG_DISTANCE = 5;
const HOLD_MS = 450;

// Chromium still sends a click when a press ends just short of the drag threshold.
// Match that press by pointer so keyboard activation and the next click remain immediate.
export function useLibraryDrag(scope: string | null, drop: (ids: Set<string>, position: DropPosition) => void, selected?: Set<string>) {
  const cancel = useRef<(() => void) | null>(null);
  const press = useRef<{ pointerId: number; timeStamp: number; x: number; y: number; cancelClick: boolean } | null>(null);
  useLayoutEffect(() => () => cancel.current?.(), [scope]);

  function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    const start = press.current;
    if (!start || !event.detail || event.button !== 0 ||
      ('pointerId' in event.nativeEvent && event.nativeEvent.pointerId !== start.pointerId)) return;
    press.current = null;
    if (start.cancelClick || event.timeStamp - start.timeStamp >= HOLD_MS ||
      Math.hypot(event.clientX - start.x, event.clientY - start.y) >= DRAG_DISTANCE) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>, beforeMeasure?: (() => void) | null) {
    const { pointerId, target, currentTarget: container, clientX: startX, clientY: startY } = event;
    if (!event.isPrimary || event.button !== 0) return;
    press.current = null;
    cancel.current?.();
    if (event.ctrlKey || event.metaKey || event.shiftKey ||
      !(target instanceof Element) || target.closest('a, input, button:not([data-list-id], .list-row-title-btn, .list-row-byline-btn), .list-row-actions, .ml-note, [role=menu], [data-placeholder]')) return;
    const item = target.closest<HTMLElement>('.ml-tile, [data-paper-id], [data-reorder-id]');
    if (!item || item.parentElement !== container) return;
    const start = { pointerId, timeStamp: event.timeStamp, x: startX, y: startY, cancelClick: false };
    press.current = start;
    const id = item.dataset.reorderId ?? '';
    if (!scope || !id) return;
    const source = item;
    const group = selected?.has(id) ? selected : new Set([id]);
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const startScroll = window.scrollY;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    let grid = false;
    let x = startX;
    let y = startY;
    let frame = 0;
    let rows: Slot[] = [];
    let order: string[] = [];
    let lifted: Slot[] = [];
    let slot = -1;
    let destination: DropPosition | null = null;
    let maxScroll = 0;
    let top = 0;
    let origin: DOMRect;
    let measuredScroll = startScroll;

    // CSS order reserves the actual space of every row, including wrapped titles.
    // Read all positions together, only when crossing a slot, never on every pixel.
    function arrange(next: string[] | null, commit?: DropPosition) {
      const before = !reduce && rows.map(row => row.node.getBoundingClientRect());
      if (commit) flushSync(() => drop(group, commit));
      const ranks = new Map(next?.map((key, index) => [key, index]));
      for (const row of rows) {
        row.animation?.cancel();
        row.node.style.translate = '';
        row.node.style.order = next ? String(ranks.get(row.id)) : '';
      }
      const after = rows.map(row => row.node.getBoundingClientRect());
      if (next) {
        // Keep the dragged stack independent of its changing grid cells.
        lifted = rows.flatMap((row, i) => group.has(row.id) ? [{ ...row, rect: after[i] }] : []);
        measuredScroll = scrollY;
      }
      if (!before) return;
      rows.forEach((row, i) => {
        if (next && group.has(row.id)) return;
        const dx = before[i].left - after[i].left;
        const dy = before[i].top - after[i].top;
        if (Math.abs(dx) + Math.abs(dy) < .5) return;
        row.animation = row.node.animate([{ translate: dx + 'px ' + dy + 'px' }, { translate: '0px 0px' }],
          { duration: next ? 175 : 195, easing: 'cubic-bezier(.23,1,.32,1)' });
      });
    }

    function paint() {
      frame = 0;
      const speed = Math.min(20, Math.max(0, (y - innerHeight + 52) / 2))
        - Math.min(20, Math.max(0, (top + 52 - y) / 2));
      const next = Math.max(0, Math.min(maxScroll, scrollY + speed));
      if (Math.abs(next - scrollY) >= 1) {
        window.scrollTo({ top: next, behavior: 'instant' });
        frame = requestAnimationFrame(paint);
      }
      const localY = y + scrollY - startScroll;
      let closest = Infinity;
      let hit = 0;
      rows.forEach(({ rect }, index) => {
        const dx = x - rect.left - rect.width / 2;
        // A tall note can put its title nearer the preceding row's centre.
        const dy = Math.max(0, rect.top - localY, localY - rect.bottom);
        const distance = (grid ? dx * dx : 0) + dy * dy;
        if (distance < closest) { closest = distance; hit = index; }
      });
      if (slot !== hit) {
        slot = hit;
        destination = dropAtSlot(order, group, id, slot);
        arrange(destination ? dropItems(order, group, destination) : order);
      }
      let depth = 0;
      for (const row of lifted) {
        const offset = row.id === id ? 0 : Math.min(++depth, 3) * 4;
        const left = origin.left + (grid ? x - startX : 0) + offset;
        const upper = origin.top + y - startY + scrollY - measuredScroll + offset;
        row.node.style.translate = (left - row.rect.left) + 'px ' + (upper - row.rect.top) + 'px';
      }
    }

    function move(e: PointerEvent) {
      if (e.pointerId !== pointerId) return;
      if (!(e.buttons & 1)) return end();
      x = e.clientX;
      y = e.clientY;
      if (!rows.length) {
        if (Math.hypot(x - startX, y - startY) < DRAG_DISTANCE) return;
        start.cancelClick = true;
        // Every slot must exist before its position is frozen for this drag.
        if (beforeMeasure) flushSync(beforeMeasure);
        const nodes = container.querySelectorAll<HTMLElement>(':scope > [data-reorder-id]');
        if (nodes.length <= group.size) return;
        rows = Array.from(nodes, node => ({ node, id: node.dataset.reorderId!, rect: node.getBoundingClientRect() }));
        order = rows.map(row => row.id);
        origin = source.getBoundingClientRect();
        grid = rows[0].node.offsetTop === rows[1].node.offsetTop;
        maxScroll = document.documentElement.scrollHeight - innerHeight;
        const bar = container.parentElement?.querySelector<HTMLElement>('.ml-head, .ml-tools');
        top = bar ? (parseFloat(getComputedStyle(bar).top) || 0) + bar.offsetHeight : 0;
        container.setPointerCapture(pointerId);
        container.dataset.dragging = grid ? 'grid' : 'rows';
        source.dataset.lifted = String(group.size);
        for (const row of rows) {
          if (row.id !== id && group.has(row.id)) row.node.dataset.moving = '';
        }
      }
      if (!frame) frame = requestAnimationFrame(paint);
    }

    function end() {
      start.cancelClick = true;
      settle();
    }
    function settle(commit?: DropPosition) {
      cancelAnimationFrame(frame);
      listeners.abort();
      cancel.current = null;
      if (!rows.length) return;
      delete container.dataset.dragging;
      delete source.dataset.lifted;
      for (const row of rows) delete row.node.dataset.moving;
      arrange(null, commit);
    }
    function finish(e: PointerEvent) {
      if (e.pointerId !== pointerId) return;
      if (!rows.length) return settle();
      x = e.clientX;
      y = e.clientY;
      cancelAnimationFrame(frame);
      paint();
      const bounds = container.getBoundingClientRect();
      if (destination && x >= bounds.left && x <= bounds.right && y >= Math.max(top, bounds.top) && y <= bounds.bottom) {
        return settle(destination);
      }
      end();
    }
    cancel.current = end;
    window.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', finish, options);
    window.addEventListener('pointercancel', end, options);
    window.addEventListener('blur', end, options);
    window.addEventListener('resize', end, options);
    container.addEventListener('lostpointercapture', end, options);
    window.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      if (rows.length) { e.preventDefault(); e.stopPropagation(); }
      end();
    }, { ...options, capture: true });
  }
  return { onPointerDown, onClickCapture };
}
