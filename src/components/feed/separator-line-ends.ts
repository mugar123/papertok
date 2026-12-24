/**
 * Each `·` separator in `row` that a wrap leaves at the end of its line, as "2020 ·", for the
 * stylesheet to hide: one whose next item starts on a lower line, or that has none after it.
 */
function lineEnds(row: Element) {
  return [...row.querySelectorAll<HTMLElement>('.pc-meta-dot')].map((dot) => {
    const next = dot.nextElementSibling as HTMLElement | null;
    return [dot, !next || next.offsetTop > dot.offsetTop + dot.offsetHeight / 2] as const;
  });
}

/**
 * Marks those separators for every row asked for in a frame, at once: every row read, then every row
 * written. Marked one by one in each card's commit, each read forced a layout the previous card's
 * write had invalidated, a feed's worth of them when the feed came back under the Mac app's reader.
 */
const waitingRows = new Set<Element>();
let rowsFrame = 0;

export function scheduleSeparatorLineEnds(row: Element | null) {
  if (!row) return;
  waitingRows.add(row);
  rowsFrame ||= requestAnimationFrame(() => {
    rowsFrame = 0;
    const rows = [...waitingRows].filter(waiting => waiting.isConnected);
    waitingRows.clear();
    const ends = rows.flatMap(lineEnds);
    for (const [dot, end] of ends) dot.toggleAttribute('data-line-end', end);
  });
}
