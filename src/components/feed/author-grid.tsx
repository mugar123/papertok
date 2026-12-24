import { memo, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

type WindowRows = { from: number; to: number; focused: number };
type AuthorGridProps = { size: number; desktop: boolean; children: (index: number) => ReactNode };

const Cell = memo(function Cell({ index, windowed, size, children }: Pick<AuthorGridProps, 'children' | 'size'> & {
  index: number; windowed: boolean;
}) {
  return (
    <li style={{ '--i': index, gridRowStart: windowed ? index + 1 : undefined }}
      aria-posinset={windowed ? index + 1 : undefined} aria-setsize={windowed ? size : undefined}>
      {children(index)}
    </li>
  );
});

// A large collaboration can have hundreds of links. The first and last
// row establish the full extent in the native scroller. Keep neighbours
// of the focused cell mounted even if the pointer scrolls it out of view,
// so Tab and Shift+Tab can always reach the next author in document order.
export function AuthorGrid({ desktop, size, children }: AuthorGridProps) {
  const grid = useRef<HTMLUListElement>(null);
  const windowed = desktop && size > 48 && typeof ResizeObserver !== 'undefined';
  const [rows, setRows] = useState<WindowRows>({ from: 0, to: 24, focused: -1 });
  useLayoutEffect(() => {
    const list = grid.current;
    const scroller = list?.closest<HTMLElement>('.dpc-authors-scroll');
    if (!windowed || !list || !scroller) return;
    let previous: WindowRows | undefined;
    const measure = (beforePaint = false) => {
      if (!list.clientWidth) return;
      const row = parseFloat(getComputedStyle(list).gridAutoRows);
      if (!Number.isFinite(row) || row <= 0) return;
      const top = list.getBoundingClientRect().top;
      const box = scroller.getBoundingClientRect();
      const from = Math.max(0, Math.floor((box.top - top) / row) - 2);
      const to = Math.min(size, Math.max(4, Math.ceil((box.bottom - top) / row) + 2));
      const active = document.activeElement;
      const focused = active && list.contains(active)
        ? Number(active.closest('li[aria-posinset]')?.getAttribute('aria-posinset') ?? 0) - 1
        : -1;
      if (previous && from === previous.from && to === previous.to && focused === previous.focused) return;
      const next = { from, to, focused };
      previous = next;
      // Even partly overlapping jumps can reveal an unmounted row.
      // Commit the new window in the scroll/resize callback, before paint.
      if (beforePaint) flushSync(() => setRows(next));
      else setRows(next);
    };
    const resize = new ResizeObserver(() => measure(true));
    resize.observe(list);
    resize.observe(scroller);
    const onScroll = () => measure(true);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    measure();
    return () => {
      resize.disconnect();
      scroller.removeEventListener('scroll', onScroll);
    };
  }, [windowed, size]);

  const { from, to, focused } = rows;
  const visible = new Set<number>();
  const include = (start: number, end: number) => {
    for (let i = Math.max(start, 0); i < Math.min(size, end); i++) visible.add(i);
  };
  if (windowed) {
    include(0, 1);
    include(from, to);
    if (focused >= 0) include(focused - 1, focused + 2);
    include(size - 1, size);
  } else include(0, size);
  return (
    <ul ref={grid}>
      {[...visible].sort((a, b) => a - b).map(index =>
        <Cell key={index} index={index} size={size} windowed={windowed}>{children}</Cell>)}
    </ul>
  );
}
