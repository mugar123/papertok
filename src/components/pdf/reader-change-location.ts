import { afterFirstPaint } from '../../utils/start-on-first-frame.ts';
import { readerContent } from './reader-content.ts';
import { abstractPassage, blockInlines, bodyPassage, type Block, type FullText, type Inline } from '../../utils/full-text.ts';
import { changedRuns } from '../editor/changed-runs.ts';
import { boxNear, layOutAround } from './article-groups.ts';
import { landOn } from './article-places.ts';
import { passageRange } from './passage-range.ts';

export type ReaderChangeLocation = { title?: true; passage?: string; sourcePassage?: string; quote?: string; occurrence?: number };

/** An explicit jump may open this build's abstract even when papers normally start in the body. */
export function changeIsInAbstract(doc: FullText, location: ReaderChangeLocation) {
  // A deleted annotation keeps the abstract ID of the version in which it was made.
  // Mount the current abstract so the DOM can verify its quote across all passages.
  if (doc.abstract.length && location.quote?.trim() && /^(?:e:[^:]+:)?a\d+(?::\d+:\d+)*$/.test(location.passage ?? '')) return true;
  const token = location.sourcePassage;
  const marked = (item: Inline): boolean => (item.t === 'highlight' && item.token === token)
    || ('children' in item && item.children.some(marked));
  return doc.abstract.some((block, index) => location.passage === abstractPassage(doc, index)
    || (token !== undefined && blockInlines(block).some(line => line.some(marked))));
}

function inlineSignature(content: Inline[]): string {
  return content.map(item => {
    if (item.t === 'math') return `\0math:${item.tex || item.mathml}\0`;
    if (item.t === 'formula-image') return '\0formula-image\0';
    if (item.t === 'break') return '\n';
    return item.t === 'text' ? item.text : inlineSignature(item.children);
  }).join('');
}
const signature = (block: Block) => block.t === 'pdf-only' ? `pdf-only:${block.passages}` : block.t === 'equation'
  ? `${block.t}:${block.tex || block.mathml || ''}`
  : `${block.t}:${blockInlines(block).map(inlineSignature).join('\n')}`;

/** A destination belongs to the displayed build, not a positional ID from another revision. */
export function changedReaderPassage(before: FullText | null, after: FullText): ReaderChangeLocation | null {
  const prior = [...(before?.abstract ?? []), ...(before?.body ?? [])].map(signature);
  const blocks = [...after.abstract, ...after.body];
  const next = blocks.map(signature);
  // A bounded ordered diff distinguishes repeated paragraphs on either side of an edit.
  // For a large rewrite, only new signatures identify an unambiguous destination.
  const runs = changedRuns(prior, next, 32);
  const changed = new Uint8Array(next.length);
  if (runs) {
    for (const { bFrom, bTo } of runs) changed.fill(1, bFrom, bTo);
  } else {
    let start = 0;
    let oldEnd = prior.length;
    let newEnd = next.length;
    while (start < oldEnd && start < newEnd && prior[start] === next[start]) start++;
    while (oldEnd > start && newEnd > start && prior[oldEnd - 1] === next[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    const known = new Set(prior.slice(start, oldEnd));
    for (let index = start; index < newEnd; index++) if (!known.has(next[index])) changed[index] = 1;
  }
  let i = blocks.findIndex((block, index) => changed[index] && block.t !== 'heading' && block.t !== 'pdf-only');
  if (i < 0) i = blocks.findIndex((block, index) => changed[index] && block.t === 'heading');
  if (i < 0) i = blocks.findIndex((block, index) => changed[index] && block.t === 'pdf-only');
  if (i < 0) {
    const title = after.passages?.title && after.title;
    return title && (!before?.passages?.title || !before.title || signature(before.title) !== signature(title)) ? { title: true } : null;
  }
  const passage = i < after.abstract.length ? abstractPassage(after, i) : bodyPassage(after, i - after.abstract.length);
  return { passage };
}

function passageBox(root: HTMLElement, block: HTMLElement, range: Range | null) {
  const box = range?.getBoundingClientRect?.();
  if (!range || !box?.height) return block.getBoundingClientRect();
  // Keep the entire quote together when it fits. For a selection larger
  // than the paper or its table viewport, start at the first line.
  const table = block.matches('.ft-table') && block.querySelector('.ft-table-scroll');
  if (box.height > root.clientHeight || (table && (box.height > table.clientHeight || box.width > table.clientWidth))) {
    return [...range.getClientRects?.() ?? []].find(rect => rect.width && rect.height) ?? box;
  }
  return box;
}

function revealInTable(range: Range, box: DOMRect) {
  const node = range.startContainer;
  const cell = (node instanceof Element ? node : node.parentElement)?.closest('th, td');
  const table = cell?.closest<HTMLElement>('.ft-table-scroll');
  if (!table || !cell) return false;
  const view = table.getBoundingClientRect();
  const left = view.left + table.clientLeft;
  const top = view.top + table.clientTop;
  // The label column and header row stay pinned over the other cells.
  const label = cell.parentElement?.firstElementChild?.getBoundingClientRect();
  const header = table.querySelector('tr > :first-child')?.getBoundingClientRect();
  const nearX = label && !cell.matches(':first-child') ? label.right : left;
  const nearY = header && !cell.matches('tr:first-child > *') ? header.bottom : top;
  function shift(start: number, end: number, near: number, far: number) {
    if (start < near || end - start > far - near) return start - near;
    return Math.max(0, end - far);
  }
  const dx = shift(box.left, box.right, nearX, left + table.clientWidth);
  const dy = shift(box.top, box.bottom, nearY, top + table.clientHeight);
  if (!dx && !dy) return false;
  table.scrollTo({ left: table.scrollLeft + dx, top: table.scrollTop + dy, behavior: 'instant' });
  return true;
}

/** Reveal the quote inside its table before measuring its position in the paper. */
export function scrollReaderPassage(root: HTMLElement, block: HTMLElement, range: Range | null, behavior: ScrollBehavior, keepVisible = false) {
  const viewport = root.getBoundingClientRect();
  const near = boxNear(block, viewport.top, viewport.bottom);
  if (near.bottom <= viewport.top || near.top >= viewport.bottom) layOutAround(block, root.clientHeight);
  let target = passageBox(root, block, range);
  if (range && revealInTable(range, target)) target = passageBox(root, block, range);
  if (keepVisible && target.top >= viewport.top + 12 && target.bottom <= viewport.bottom - 72) return root.scrollTop;
  const center = root.scrollTop + (target.top + target.bottom - viewport.top - viewport.bottom) / 2;
  const top = Math.max(0, Math.min(root.scrollHeight - root.clientHeight, center));
  root.scrollTo({ top, behavior });
  return top;
}

/** How many times a smooth jump may aim again after the text it crossed moved its destination. */
const MAX_CORRECTIONS = 3;

/** Reuse the figure-reference landing once native scrolling reaches the changed passage. */
export function goToReaderChange(root: HTMLElement, location: ReaderChangeLocation, withPointer: boolean, signal?: AbortSignal, afterVersionSwitch = false): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  const token = location.sourcePassage;
  const content = readerContent(root);
  const source = token ? [...content.querySelectorAll<HTMLElement>('[data-source-passage]')].filter(element => element.dataset.sourcePassage === token) : [];
  if (source.length > 1) return Promise.reject(new Error('This passage appears in more than one place. Open Notes to choose it.'));
  const passages = [...content.querySelectorAll<HTMLElement>('[data-passage]')];
  let destination = source.length === 1 ? source[0].closest<HTMLElement>('[data-passage]')
    : location.title ? content.querySelector('[data-reader-title]')?.closest('h2')
      : passages.find(element => element.dataset.passage === location.passage)
        ?? [...content.querySelectorAll<HTMLElement>('[data-reader-marker]')].find(marker => marker.dataset.readerMarker === location.passage)?.querySelector('button');
  let range: Range | null = null;
  if (source.length) {
    range = root.ownerDocument.createRange();
    range.selectNodeContents(source[0]);
  } else if (location.quote) {
    const quote = location.quote;
    if (destination) range = passageRange(destination, quote, location.occurrence);
    if (!range) {
      // Conversion may replace paragraph IDs. Only a unique quoted block is a safe fallback.
      destination = null;
      for (const candidate of passages) {
        if (candidate.querySelector('[data-passage]')) continue;
        const match = passageRange(candidate, quote, location.occurrence);
        if (!match) continue;
        if (destination) { destination = null; break; }
        destination = candidate;
        range = match;
      }
    }
  }
  if (!destination) return Promise.reject(new Error('That passage is no longer in the version on screen.'));
  const element = destination;
  // Paragraphs without annotation controls are not otherwise focusable.
  if (element.tabIndex < 0 && !element.hasAttribute('tabindex')) element.tabIndex = -1;
  const inView = () => {
    const target = passageBox(root, element, range);
    const viewport = root.getBoundingClientRect();
    return target.bottom > viewport.top && target.top < viewport.bottom;
  };
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!withPointer || reduced) {
    scrollReaderPassage(root, element, range, 'instant');
    element.focus({ preventScroll: true });
    if (withPointer) landOn(element, 'center', false);
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const ownerDocument = root.ownerDocument;
    let frame = 0;
    let cancelStart: (() => void) | undefined;
    let done = false;
    let goal: number;
    let lastTop = root.scrollTop;
    let corrections = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Older WebKit can finish without a scrollend event; reset while scrolling still moves so a long smooth travel is not cut short.
    function awaitArrival() {
      clearTimeout(timer);
      timer = setTimeout(() => finish(inView()), 1500);
    }
    function moved() {
      if (root.scrollTop === lastTop) return;
      lastTop = root.scrollTop;
      awaitArrival();
    }
    function arrived(event?: Event) {
      if (event && event.target !== root) return;
      // Overestimated groups shrink as they lay out, clamping the scroll at the new bottom before `goal`.
      const clampedEnd = goal > root.scrollTop && root.scrollTop >= Math.max(0, root.scrollHeight - root.clientHeight) - 2;
      if (Math.abs(root.scrollTop - goal) >= 2 && !clampedEnd) return;
      if (inView()) { finish(true); return; }
      // Groups laid out on the way take their real heights, which moves the passage from where it was measured.
      if (corrections >= MAX_CORRECTIONS || !element.isConnected || !readerContent(root).contains(element)) return;
      const next = scrollReaderPassage(root, element, range, 'smooth');
      if (Math.abs(next - root.scrollTop) >= 2) {
        corrections += 1;
        goal = next;
        lastTop = root.scrollTop;
        awaitArrival();
      } else if (inView()) finish(true);
    }
    function interrupted() { finish(false); }
    function finish(highlight: boolean) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cancelStart?.();
      cancelAnimationFrame(frame);
      root.removeEventListener('scroll', moved);
      root.removeEventListener('scrollend', arrived);
      root.removeEventListener('wheel', interrupted);
      ownerDocument.removeEventListener('pointerdown', interrupted, true);
      ownerDocument.removeEventListener('keydown', interrupted, true);
      signal?.removeEventListener('abort', interrupted);
      if (!highlight && timer !== undefined) root.scrollTo({ top: root.scrollTop, behavior: 'instant' });
      if (highlight && element.isConnected && readerContent(root).contains(element)) landOn(element, 'center', false);
      resolve();
    }
    signal?.addEventListener('abort', interrupted, { once: true });
    root.addEventListener('wheel', interrupted, { once: true, passive: true });
    ownerDocument.addEventListener('pointerdown', interrupted, { once: true, capture: true });
    ownerDocument.addEventListener('keydown', interrupted, { once: true, capture: true });
    const start = () => {
      root.addEventListener('scroll', moved, { passive: true });
      root.addEventListener('scrollend', arrived);
      lastTop = root.scrollTop;
      awaitArrival();
      const before = root.scrollTop;
      goal = scrollReaderPassage(root, element, range, 'smooth');
      if (Math.abs(before - goal) < 1) frame = requestAnimationFrame(() => arrived());
    };
    if (afterVersionSwitch) cancelStart = afterFirstPaint(start);
    else start();
  });
}
