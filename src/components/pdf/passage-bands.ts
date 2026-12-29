import { readerContent } from './reader-content.ts';
/**
 * The Mac app paints the reader's highlights itself, as bands the height of each line. The
 * selection is the engine's own in prose. In a block with a formula the engine paints one box
 * per piece of the formula, each as tall as its own font, which leaves steps and gaps: there
 * the selection is a band too (`BANDED`), as it is over a card's abstract
 * (desktop-text-selection.ts). Each painted line is measured once for drawing and for
 * pointer targeting.
 */

import { boxNear } from './article-groups.ts';
import { desktopPaintRange } from '../layout/desktop-text-selection.ts';

// Table cells scroll under sticky headers and have opaque backgrounds. Each paints its own text.
const paintedBlocks = '[data-passage]:not(.ft-table), .ft-table :is(figcaption, th, td), .ft-section, .ft-subsection';
const formulas = '.ft-math, .ft-formula-image, .ft-tex';
/** On a block with a formula: the stylesheet hides the engine's selection there (viewer-notes.css). */
const BANDED = 'data-band-selection';
/** How long the text must rest after a scroll before the highlight under a resting pointer is found again. */
const HOVER_AFTER_SCROLL_MS = 120;

type Box = { left: number; top: number; right: number; bottom: number };
type Line = { top: number; bottom: number };

export type Band = { id: string; range: Range; color: string };

type PaintedBand = { layer: HTMLElement; boxes: Box[]; order: number };

const visible = (rect: DOMRect) => rect.width >= 1 && rect.height >= 1;
/** How many out-of-sight blocks a frame measures after a reflow (`paintLater`). Where the article skips its blocks in groups (article-groups.ts), each one may lay out its whole group. */
const LATER_PER_FRAME = 8;
const GROUPED_PER_FRAME = 2;
/** A mark taken away goes by now even if its fade never ran (viewer-notes.css). */
const LEAVE_MS = 400;

/** What `range` covers of `block`, as boxes: its words, and the whole of each formula it reaches into. */
function pieces(block: HTMLElement, range: Range): Box[] {
  const boxes: Box[] = [];
  const part = document.createRange();
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!range.intersectsNode(node) || node.parentElement?.closest('.visually-hidden, .ft-math, .ft-tex')) continue;
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    boxes.push(...[...part.getClientRects()].filter(visible));
  }
  for (const formula of block.querySelectorAll(formulas)) {
    if (range.intersectsNode(formula)) boxes.push(...[...formula.getClientRects()].filter(visible));
  }
  return boxes;
}

/** The lines `boxes` sit on: boxes that overlap vertically share one. */
function lines(boxes: Box[]): Line[] {
  const found: Line[] = [];
  for (const box of [...boxes].sort((a, b) => a.top - b.top)) {
    const line = found[found.length - 1];
    if (line && box.top < line.bottom - 1) line.bottom = Math.max(line.bottom, box.bottom);
    else found.push({ top: box.top, bottom: box.bottom });
  }
  return found;
}

/** Preserve separate visual runs on a bidi line even when the DOM range is contiguous. */
function bandBoxes(block: HTMLElement, band: Band, rows: Line[], leading: number): Box[] {
  const covered = pieces(block, band.range).sort((a, b) => a.top - b.top);
  let cursor = 0;
  return rows.flatMap((row, index) => {
    const on: Box[] = [];
    while (cursor < covered.length && covered[cursor].top < row.bottom - 1) {
      on.push(covered[cursor++]);
    }
    const above = rows[index - 1];
    const below = rows[index + 1];
    const half = Math.max(0, (leading - (row.bottom - row.top)) / 2);
    const top = above ? (above.bottom + row.top) / 2 : row.top - half;
    // Overlap adjacent lines by one pixel to avoid fractional-pixel seams in the clip.
    const bottom = below ? (row.bottom + below.top) / 2 + 1 : row.bottom + half;
    const runs: Box[] = [];
    for (const box of on.sort((a, b) => a.left - b.left)) {
      const last = runs.at(-1);
      if (last && box.left <= last.right + 0.5) last.right = Math.max(last.right, box.right);
      else runs.push({ left: box.left, right: box.right, top, bottom });
    }
    return runs;
  });
}

/**
 * Paints the blocks in `root` with the bands `show` lists, the first on top, and the blocks
 * with a formula with the selection over them, and keeps them painted as the text reflows,
 * loads its fonts or changes.
 */
export function bandPainter(root: HTMLElement) {
  const content = readerContent(root);
  let list: () => Band[] = () => [];
  let shown: Band[] | null = null;
  /** `show` gave a new list; until something else moves, only the blocks it changes are measured again. */
  let listChanged = false;
  /** The text reflowed, changed or loaded its fonts: every block is measured again. */
  let full = true;
  /** The selection as it was last painted, and whether it may have moved since. */
  let selection: Range | null = null;
  let selectionMoved = false;
  /** The text version whose blocks with a formula are marked. */
  let marked = -1;
  /** The bands the next list adds are the highlighter's (`inkNext`), and which they were in this paint. */
  let inking = false;
  let fresh: Set<string> | null = null;
  let frame = 0;
  const painted = new Map<HTMLElement, Map<string, PaintedBand>>();
  const layersById = new Map<string, HTMLElement[]>();
  /** Marks fading out, each with the timer that takes it away if its fade does not. */
  const leaving = new Map<HTMLElement, number>();
  /** Bands painted but kept out of sight while something else draws them in (`hold`). */
  const held = new Set<string>();
  /** Blocks a reflow left to measure on later frames, being out of sight (`paint`). */
  const deferred = new Set<HTMLElement>();
  let laterFrame = 0;
  let refreshHover: (() => void) | undefined;
  let active: string | null = null;
  let hovered: string | null = null;
  // The block the hand is shown over: the one holding the highlight under the pointer.
  let pointing: HTMLElement | null = null;
  let selectedFormulas = new Set<Element>();
  // Observing an element reports its size once at once; only a size that then changes is a reflow.
  const sizes = new WeakMap<Element, { width: number; height: number }>();
  const resize = new ResizeObserver((entries) => {
    let rewrapped = false;
    const resized: Element[] = [];
    for (const { target, contentRect: { width, height } } of entries) {
      const was = sizes.get(target);
      sizes.set(target, { width, height });
      if (!was) continue;
      // The height of the view moves no line of the text.
      if (target === root) rewrapped ||= was.width !== width;
      else if (was.width !== width || was.height !== height) resized.push(target);
    }
    if (!rewrapped && !resized.length) return;
    if (!painted.size) {
      schedule();
      return;
    }
    // A rewrap changes the line boxes in this layout. A frame later
    // would leave the old clip behind the new words for one paint.
    if (rewrapped || !shown) {
      cancelAnimationFrame(frame);
      full = true;
      paint();
      return;
    }
    // Bands are placed from their own block, so a block that changed size leaves the others' right.
    // A frame already asked for still comes, with the list or the selection it was asked for.
    const all = bandsOver(shown);
    const blocks = [...painted.keys()].filter(block => resized.some(element => element.contains(block)));
    draw(near(blocks, reach(all)), all);
    scheduleLater();
  });
  /** Raised whenever the text itself changes, which outdates every range found in it. */
  let textVersion = 0;
  /** The blocks of one version of the text, in reading order (`listBlocks`). */
  let listed: { version: number; blocks: HTMLElement[]; order: Map<Element, number> } | null = null;
  // The ink an arriving band is drawn with (agent-arrivals.ts) comes and goes outside `paint`.
  const decorative = (node: Node) => node instanceof Element && node.matches('.vn-band, .vn-ink');
  const mutation = new MutationObserver((records) => {
    if (records.every(record => record.type === 'childList'
      && [...record.addedNodes, ...record.removedNodes].every(decorative))) return;
    textVersion += 1;
    shown = null;
    // A text mounted in parts (reader-document.tsx) is measured again once, with its last part, not
    // at every part: each part measured every painted block of the text mounted before it.
    if (readerContent(root).hasAttribute('data-reader-filling')) return;
    schedule();
  });

  function schedule() {
    full = true;
    if (!frame) frame = requestAnimationFrame(paint);
  }

  function scheduleSelection() {
    selectionMoved = true;
    if (!frame) frame = requestAnimationFrame(paint);
  }
  // A drag changes the selection after its `mousemove` and before that frame is painted, and
  // `selectionchange` only comes after it: asked for here, the band is in the frame the
  // engine paints the rest of the selection in, not one behind it.
  const dragged = (event: MouseEvent) => { if (event.buttons & 1) scheduleSelection(); };

  const sameBand = (a: Band, b: Band) => a.color === b.color
    && a.range.compareBoundaryPoints(Range.START_TO_START, b.range) === 0
    && a.range.compareBoundaryPoints(Range.END_TO_END, b.range) === 0;

  /** Every block of the text and its place in it, found once for each version of the text. */
  function listBlocks() {
    if (listed?.version !== textVersion) {
      const blocks = [...content.querySelectorAll<HTMLElement>(paintedBlocks)];
      listed = { version: textVersion, blocks, order: new Map(blocks.map((block, index) => [block, index])) };
    }
    return listed;
  }

  /**
   * The bands each block is reached by. A band reaches the blocks from the one its range starts
   * in to the one it ends in, in document order, so its ends are enough: testing every block of
   * a long paper against every band cost tens of milliseconds a reflow. One that stays in a block,
   * as most do, needs no list of blocks at all.
   */
  function reach(bands: Band[]) {
    const at = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(paintedBlocks);
    const reached = new Map<HTMLElement, Band[]>();
    const add = (block: HTMLElement, band: Band) => {
      if (band.id === 'selection' && !block.hasAttribute(BANDED)) return;
      if (!band.range.intersectsNode(block)) return;
      const list = reached.get(block);
      if (list) list.push(band);
      else reached.set(block, [band]);
    };
    for (const band of bands) {
      const start = at(band.range.startContainer);
      const end = at(band.range.endContainer);
      if (start && start === end && content.contains(start)) {
        add(start, band);
        continue;
      }
      const { blocks, order } = listBlocks();
      const first = start ? order.get(start) : undefined;
      const last = end ? order.get(end) : undefined;
      // A range whose ends lie outside any block (around a whole section, say) is tested block by block.
      const [from, to] = first === undefined || last === undefined ? [0, blocks.length - 1] : [first, last];
      for (let index = from; index <= to; index += 1) add(blocks[index], band);
    }
    return reached;
  }

  /** The blocks whose bands differ between two lists: one added, removed, moved or recoloured. */
  function changedBlocks(before: Band[], after: Band[]) {
    const old = new Map(before.map(band => [band.id, band]));
    const changed: Band[] = [];
    for (const band of after) {
      const was = old.get(band.id);
      old.delete(band.id);
      if (!was || !sameBand(was, band)) changed.push(band, ...(was ? [was] : []));
    }
    changed.push(...old.values());
    return new Set(reach(changed).keys());
  }

  /**
   * Of `blocks`, those to measure now: the ones within a screen of the view, and the ones a
   * held band reaches, which a stroke is about to draw. The rest wait in `deferred`.
   */
  function near(blocks: Iterable<HTMLElement>, reached = new Map<HTMLElement, Band[]>()) {
    const now = new Set<HTMLElement>();
    const view = root.getBoundingClientRect();
    const margin = root.clientHeight;
    for (const block of blocks) {
      const box = boxNear(block, view.top - margin, view.bottom + margin);
      const inSight = box.bottom >= view.top - margin && box.top <= view.bottom + margin;
      if (inSight || reached.get(block)?.some(band => held.has(band.id))) now.add(block);
      else deferred.add(block);
    }
    return now;
  }

  /** The blocks to measure after the text reflowed: every painted or reached one near the view. */
  function nearBlocks(all: Band[]) {
    const reached = reach(all);
    return near(new Set([...painted.keys(), ...reached.keys()]), reached);
  }

  /**
   * Marks the blocks with a formula, where the selection is painted as a band. The mark stays
   * with the text when the painter goes, as `data-bands` does: the next painter finds it right.
   */
  function markFormulaBlocks() {
    marked = textVersion;
    // A list holds its items' formulas, and each item is a block of its own: the band is the item's.
    const owners = new Set<Element | null>();
    for (const formula of content.querySelectorAll(formulas)) owners.add(formula.closest(paintedBlocks));
    for (const block of listBlocks().blocks) block.toggleAttribute(BANDED, owners.has(block));
  }

  /** The selection, when it reaches the text: a copy, which stays where it was once the selection moves on. */
  function selectedText() {
    const range = desktopPaintRange();
    return range?.intersectsNode(content) ? range.cloneRange() : null;
  }

  const selectionBand = (range: Range): Band => ({ id: 'selection', range, color: 'selection' });
  /** The bands to paint, the selection as it was last painted on top. */
  function bandsOver(highlights: Band[]) {
    return selection ? [selectionBand(selection), ...highlights] : highlights;
  }

  /**
   * The blocks whose selection band differs between two selections: those between their two
   * starts and between their two ends. A block both cover whole keeps the band it has, so a
   * drag measures the block under the pointer and not every one above it.
   */
  function movedOver(was: Range | null, now: Range | null) {
    if (!was || !now || !content.contains(was.startContainer) || !content.contains(was.endContainer)) {
      return reach([was, now].filter(range => range !== null).map(selectionBand)).keys();
    }
    const between: Range[] = [];
    for (const edge of ['start', 'end'] as const) {
      const order = was.compareBoundaryPoints(edge === 'start' ? Range.START_TO_START : Range.END_TO_END, now);
      if (order === 0) continue;
      const [first, last] = order < 0 ? [was, now] : [now, was];
      const part = document.createRange();
      part.setStart(first[`${edge}Container`], first[`${edge}Offset`]);
      part.setEnd(last[`${edge}Container`], last[`${edge}Offset`]);
      between.push(part);
    }
    return reach(between.map(selectionBand)).keys();
  }

  function paint() {
    frame = 0;
    const before = shown;
    if (!shown || listChanged) shown = list();
    if (marked !== textVersion) markFormulaBlocks();
    const was = selection;
    selection = selectedText();
    const all = bandsOver(shown);
    // A new list measures again only the blocks it changes, and a selection that moved the
    // blocks with a formula it moved over. Anything else (a reflow, new fonts, changed text)
    // measures the blocks in sight now and the others on later frames: in a long paper with
    // many highlights, measuring them all at once cost a frame or more.
    let only: Set<HTMLElement>;
    if (full || !before) only = nearBlocks(all);
    else {
      only = listChanged ? changedBlocks(before, shown) : new Set<HTMLElement>();
      if (selectionMoved) for (const block of near(movedOver(was, selection))) only.add(block);
    }
    if (inking && listChanged) {
      inking = false;
      if (before) fresh = new Set(shown.filter(band => !before.some(old => old.id === band.id)).map(band => band.id));
    }
    full = false;
    listChanged = false;
    selectionMoved = false;
    draw(only, all);
    markSelectedFormulas();
    fresh = null;
    scheduleLater();
  }

  function scheduleLater() {
    if (deferred.size && !laterFrame) laterFrame = requestAnimationFrame(paintLater);
  }

  /** Measures a few of the blocks a reflow left for later, a frame at a time. */
  function paintLater() {
    laterFrame = 0;
    if (!shown) return;
    const chunk = new Set([...deferred].slice(0, root.querySelector('.ft-group') ? GROUPED_PER_FRAME : LATER_PER_FRAME));
    draw(chunk, bandsOver(shown));
    scheduleLater();
  }

  /** A highlight the reader took away fades out in place, as its entry leaves Notes. */
  function leave(layer: HTMLElement) {
    const gone = (event?: TransitionEvent) => {
      // Only its own fade ends it: a colour still drying on it, or its ink, ends sooner.
      if (event && (event.target !== layer || event.propertyName !== 'opacity')) return;
      clearTimeout(leaving.get(layer));
      leaving.delete(layer);
      layer.remove();
    };
    layer.dataset.leaving = '';
    layer.addEventListener('transitionend', gone);
    leaving.set(layer, window.setTimeout(gone, LEAVE_MS));
  }

  /** The formulas the selection reaches: looked for only in the element that holds all of it. */
  function formulasIn(range: Range) {
    const common = range.commonAncestorContainer;
    const element = common instanceof Element ? common : common.parentElement;
    const found = new Set<Element>();
    const around = element?.closest('.ft-math');
    if (around && content.contains(around)) found.add(around);
    // Within one run of words there is no formula to look for.
    if (!common.hasChildNodes()) return found;
    const scope = element && content.contains(element) ? element : content;
    for (const formula of scope.querySelectorAll('.ft-math')) if (range.intersectsNode(formula)) found.add(formula);
    return found;
  }

  /**
   * A formula's radicals and fraction bars are drawn rather than set as text, so the selection's
   * text colour does not reach them; a selected formula is marked for the stylesheet to give them
   * that colour.
   */
  function markSelectedFormulas() {
    const covered = selection ? formulasIn(selection) : new Set<Element>();
    for (const formula of selectedFormulas) if (!covered.has(formula)) formula.removeAttribute('data-selected');
    for (const formula of covered) formula.setAttribute('data-selected', '');
    selectedFormulas = covered;
  }

  function draw(only: Set<HTMLElement>, all: Band[]) {
    for (const block of only) deferred.delete(block);
    // Every box is measured before any block is painted, so the layout is read once.
    const next = new Map<HTMLElement, { band: Band; boxes: Box[] }[]>();
    const reached = only.size ? reach(all) : new Map<HTMLElement, Band[]>();
    for (const block of only) {
      const reaching = reached.get(block) ?? [];
      if (!reaching.length) continue;
      const whole = document.createRange();
      whole.selectNodeContents(block);
      const rows = lines(pieces(block, whole));
      const leading = parseFloat(getComputedStyle(block).lineHeight) || 0;
      const origin = block.getBoundingClientRect();
      next.set(block, reaching.map(band => ({
        band,
        boxes: bandBoxes(block, band, rows, leading).map(box => ({
          left: box.left - origin.left, right: box.right - origin.left,
          top: box.top - origin.top, bottom: box.bottom - origin.top,
        })),
      })));
    }
    for (const [block, bands] of painted) {
      if (!only.has(block)) continue;
      for (const [id, { layer }] of bands) {
        if (next.get(block)?.some(({ band }) => band.id === id)) continue;
        bands.delete(id);
        // Only a highlight gone from the list fades: the selection and a passage still being
        // noted go at once, as they came.
        if (id !== 'selection' && id !== 'pending' && !all.some(band => band.id === id)) leave(layer);
        else layer.remove();
      }
      if (!next.has(block)) {
        painted.delete(block);
        resize.unobserve(block);
      }
    }
    for (const [block, entries] of next) {
      const bands = painted.get(block) ?? new Map<string, PaintedBand>();
      if (!painted.has(block)) resize.observe(block);
      painted.set(block, bands);
      entries.forEach(({ band, boxes }, index) => {
        let layer = bands.get(band.id)?.layer;
        if (!layer || layer.parentElement !== block) {
          layer = document.createElement(block.matches('ul, ol') ? 'li' : 'span');
          layer.className = 'vn-band';
          layer.setAttribute('aria-hidden', 'true');
          // Wet as it goes in, for the stylesheet to dry (viewer-notes.css); dried, it is a mark like the others.
          if (fresh?.has(band.id)) {
            layer.dataset.fresh = '';
            const dried = layer;
            dried.addEventListener('transitionend', () => dried.removeAttribute('data-fresh'), { once: true });
          }
          block.append(layer);
        }
        const outline = boxes.map(box =>
          `M ${box.left} ${box.top} H ${box.right} V ${box.bottom} H ${box.left} Z`).join(' ');
        layer.style.clipPath = outline ? `path("${outline}")` : 'inset(50%)';
        layer.dataset.color = band.color;
        const order = -4 - index;
        layer.style.setProperty('--vn-order', String(order));
        layer.toggleAttribute('data-active', band.id === active);
        layer.toggleAttribute('data-hover', band.id === hovered);
        layer.toggleAttribute('data-arriving', held.has(band.id));
        bands.set(band.id, { layer, boxes, order });
      });
    }
    if (only.size) {
      layersById.clear();
      for (const bands of painted.values()) {
        for (const [id, { layer }] of bands) {
          const layers = layersById.get(id);
          if (layers) layers.push(layer);
          else layersById.set(id, [layer]);
        }
      }
      // The decorative layers contain no text and do not change the measured lines.
      mutation.takeRecords();
    }
    refreshHover?.();
  }

  function mark(id: string | null, attribute: string, enabled: boolean) {
    if (id === null) return;
    for (const layer of layersById.get(id) ?? []) layer.toggleAttribute(attribute, enabled);
  }

  /** The highlight under the pointer, a shade darker, and the hand over its block (viewer-notes.css). */
  function point(id: string | null, block: HTMLElement | null) {
    if (id !== hovered) {
      mark(hovered, 'data-hover', false);
      mark(id, 'data-hover', true);
      hovered = id;
    }
    if (block !== pointing) {
      pointing?.removeAttribute('data-pointing');
      block?.setAttribute('data-pointing', '');
      pointing = block;
    }
  }

  function at(target: EventTarget | null, x: number, y: number, mode: 'pointer' | 'context' | 'pending' = 'pointer') {
    if (!(target instanceof Element) || (mode === 'pointer' && target.closest('a, button'))) return null;
    const block = target.closest<HTMLElement>(paintedBlocks);
    const bands = block && painted.get(block);
    if (!block || !bands) return null;
    const origin = block.getBoundingClientRect();
    const localX = x - origin.left;
    const localY = y - origin.top;
    let hit: string | null = null;
    let order = -Infinity;
    for (const [id, band] of bands) {
      if (id === 'selection' || (id === 'pending') !== (mode === 'pending')) continue;
      if (!band.boxes.some(box => localX >= box.left && localX <= box.right
        && localY >= box.top && localY <= box.bottom)) continue;
      if (id === active) return id;
      if (band.order > order) {
        hit = id;
        order = band.order;
      }
    }
    return hit;
  }

  resize.observe(root);
  mutation.observe(content, { childList: true, subtree: true, characterData: true });
  document.addEventListener('selectionchange', scheduleSelection);
  root.addEventListener('mousemove', dragged);
  document.fonts.addEventListener('loadingdone', schedule);
  return {
    at,
    /**
     * Follows the highlight under the pointer here, not in the viewer's state: each one that came under
     * the pointer or left it rendered the whole viewer and set `cursor` on the scroller, which every
     * element of the paper inherits (a restyle of the whole paper, twice per highlight crossed). While
     * the text scrolls under a resting pointer the highlight goes once and is found again when the text
     * has stopped, as the engine's own `:hover` is: a hit test on every frame of a scroll cost more than
     * it showed.
     */
    trackHover() {
      let pointer: { x: number; y: number } | null = null;
      let hoverFrame = 0;
      let rest = 0;
      const update = () => {
        hoverFrame = 0;
        if (!pointer) return;
        const { x, y } = pointer;
        const target = document.elementFromPoint(x, y);
        const id = at(target, x, y);
        point(id, id ? target?.closest<HTMLElement>(paintedBlocks) ?? null : null);
      };
      const scheduleHover = () => {
        if (pointer && !hoverFrame) hoverFrame = requestAnimationFrame(update);
      };
      const move = (event: MouseEvent) => {
        pointer = { x: event.clientX, y: event.clientY };
        scheduleHover();
      };
      const scrolled = () => {
        if (!pointer) return;
        point(null, null);
        clearTimeout(rest);
        rest = window.setTimeout(scheduleHover, HOVER_AFTER_SCROLL_MS);
      };
      const leave = () => {
        pointer = null;
        cancelAnimationFrame(hoverFrame);
        hoverFrame = 0;
        clearTimeout(rest);
        point(null, null);
      };
      refreshHover = scheduleHover;
      root.addEventListener('mousemove', move);
      root.addEventListener('mouseleave', leave);
      root.addEventListener('scroll', scrolled, true);
      return () => {
        refreshHover = undefined;
        root.removeEventListener('mousemove', move);
        root.removeEventListener('mouseleave', leave);
        root.removeEventListener('scroll', scrolled, true);
        leave();
      };
    },
    emphasize(picked: string | null) {
      if (picked === active) return;
      mark(active, 'data-active', false);
      mark(picked, 'data-active', true);
      active = picked;
      refreshHover?.();
    },
    show(next: () => Band[]) {
      list = next;
      listChanged = true;
      if (!frame) frame = requestAnimationFrame(paint);
    },
    /** Changes whenever the painted text changes: a range found before is no longer to be trusted. */
    textVersion: () => textVersion,
    /** The bands the next list adds were just drawn by the reader's highlighter: they go in wet (`data-fresh`). */
    inkNext() {
      inking = true;
    },
    /** Paints `id` out of sight until `release`, for a stroke to draw it in (agent-arrivals.ts). */
    hold(id: string) {
      held.add(id);
      for (const layer of layersById.get(id) ?? []) layer.setAttribute('data-arriving', '');
    },
    release(id: string) {
      held.delete(id);
      for (const layer of layersById.get(id) ?? []) layer.removeAttribute('data-arriving');
    },
    /**
     * The boxes `id` is painted in, each with its block and stacking order, in reading order;
     * empty until it is painted, or while its blocks are not laid out.
     */
    boxesOf(id: string) {
      const found: Array<{ block: HTMLElement; box: Box; order: number; color: string }> = [];
      for (const [block, bands] of painted) {
        const band = bands.get(id);
        if (band) for (const box of band.boxes) found.push({ block, box, order: band.order, color: band.layer.dataset.color ?? 'yellow' });
      }
      return found.sort((a, b) => {
        const placed = a.block.compareDocumentPosition(b.block);
        if (a.block !== b.block) return placed & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
        return a.box.top - b.box.top || a.box.left - b.box.left;
      });
    },
    dispose() {
      pointing?.removeAttribute('data-pointing');
      pointing = null;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(laterFrame);
      deferred.clear();
      listed = null;
      resize.disconnect();
      mutation.disconnect();
      document.removeEventListener('selectionchange', scheduleSelection);
      root.removeEventListener('mousemove', dragged);
      document.fonts.removeEventListener('loadingdone', schedule);
      for (const bands of painted.values()) for (const { layer } of bands.values()) layer.remove();
      for (const [layer, timer] of leaving) {
        clearTimeout(timer);
        layer.remove();
      }
      leaving.clear();
      painted.clear();
      layersById.clear();
      for (const formula of selectedFormulas) formula.removeAttribute('data-selected');
      selectedFormulas.clear();
    },
  };
}
