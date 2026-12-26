import type { Block, Inline } from '../../utils/full-text.ts';

/**
 * How many blocks of a paper's body are skipped or laid out together while out of sight
 * (`.ft-group`, full-text-article.css). Chromium checks on every frame of a scroll whether each
 * element with `content-visibility: auto` is near the view, so one per block costs more on each frame
 * the longer the paper is. Measured on a synthetic paper of 2,500 blocks when this was written, groups
 * of eight took about a quarter of the time of single blocks, and larger groups gained nothing more.
 */
const GROUP = 8;

/** Blocks `start` to `end` of a body, drawn as one unit. A group has its estimated `height`, in em. */
export type BlockRun = { start: number; end: number; height?: number };

// Blocks with no margin above. A group's own layout keeps its margins from collapsing with those
// around it, so only these can stand first in a group or just after one.
const flush = (block: Block | undefined) => block?.t === 'p' || block?.t === 'list' || block?.t === 'equation';

/**
 * A body as groups and single blocks. Headings and tables stay single: the outline measures headings
 * as the text scrolls, and a group would clip a table wider than the text.
 */
export function blockRuns(body: Block[]): BlockRun[] {
  const runs: BlockRun[] = [];
  for (let start = 0; start < body.length; start = runs[runs.length - 1].end) {
    let end = start + 1;
    if (flush(body[start])) {
      while (flush(body[end]) ? end - start < GROUP : body[end]?.t === 'figure') end += 1;
      // Before a heading, a table or the end, the last block stays out, so its margin still collapses.
      while (end > start && !flush(body[end])) end -= 1;
    }
    if (end - start < 2) runs.push({ start, end: start + 1 });
    else runs.push({ start, end, height: Math.round(body.slice(start, end).reduce((sum, block) => sum + blockHeight(block), 0)) });
  }
  return runs;
}

// The desktop reader's measure, line height and paragraph margin (desktop-reader.css), in em. The
// browser keeps a group's real height once it has laid it out.
const MEASURE = 48;
const LINE = 1.7;
const GAP = 1;
const CHARACTERS = 98;

const length = (content: Inline[]): number => content.reduce((sum, item) => {
  if (item.t === 'text') return sum + item.text.length;
  if (item.t === 'math') return sum + (item.tex?.replace(/\\[a-z]+|[{}^_\s]/gi, '').length ?? 0) + 2;
  return 'children' in item ? sum + length(item.children) : sum;
}, 0);
const lines = (content: Inline[]) => Math.max(1, Math.ceil(length(content) / CHARACTERS)) * LINE;

/** About how tall a block of text, formula or figure is, in em of the reading size. */
function blockHeight(block: Block): number {
  switch (block.t) {
    case 'p': return lines(block.children) + GAP;
    case 'list': return block.items.reduce((sum, item) => sum + lines(item), GAP);
    case 'equation': return (block.tex?.split('\\\\').length ?? 1) * 2.4 + 2;
    case 'figure': return block.images.reduce((sum, { width, height }) => sum + (width && height ? Math.min(MEASURE, width / 16) * height / width : 20) + 2, lines(block.caption) + 3);
    default: return 10;
  }
}

/**
 * Where `block` stands, to compare with `top` and `bottom`: the box of its group while all of that is
 * outside them. Reading a box inside a skipped group lays the whole group out, so a loop over a long
 * paper's blocks that read each one's own box laid out the whole paper.
 */
export function boxNear(block: Element, top: number, bottom = top) {
  const group = block.closest('.ft-group')?.getBoundingClientRect();
  return group && (group.bottom <= top || group.top >= bottom) ? group : block.getBoundingClientRect();
}

/** How far below the top of the view the passage being read may start. */
export const ANCHOR_INSET = 8;

/** The innermost elements of `root` that match `selector`, in reading order: the passages, by default. */
export function blocksIn(root: Element, selector = '[data-passage]') {
  const all = [...root.querySelectorAll<HTMLElement>(selector)];
  // In document order a parent's first nested passage is its immediate successor.
  return all.filter((element, index) => !all[index + 1] || !element.contains(all[index + 1]));
}

/** The index of the first of `all` that ends below `top`. */
export function firstBelow(all: HTMLElement[], top: number) {
  let low = 0;
  let high = all.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (boxNear(all[middle], top).bottom <= top) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * Lays out what stands around `block` in a view `height` px tall, for a jump to measure where it lands.
 * Left to the next frame, the estimated heights above it turned real after the landing and moved the
 * text by up to a screen and a half: the browser holds what is on screen in place, but nothing it could
 * hold was laid out yet.
 */
export function layOutAround(block: Element, height: number) {
  const unit = block.closest('.ft-article > div > *, :is(.ft-notes, .ft-references) li') ?? block;
  const near = [unit];
  // As far as Chromium lays out what it skips, a view and a half each way, in short blocks.
  const limit = Math.ceil(height / 16);
  for (const side of ['nextElementSibling', 'previousElementSibling'] as const) {
    let node = unit[side];
    for (let count = 0; node && count < limit; node = node[side]) {
      count += node.matches('.ft-group') ? node.childElementCount : 1;
      near.push(node);
    }
  }
  for (const node of near) node.setAttribute('data-near', '');
  // The frame that paints them records their real heights, which stand once they are skipped again.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    for (const node of near) node.removeAttribute('data-near');
  }));
}

/** The block before or after `block` in the article, past the edge of its group. */
export function besideBlock(block: Element, side: 'previousElementSibling' | 'nextElementSibling') {
  const beside = block[side] ?? (block.parentElement?.matches('.ft-group') ? block.parentElement[side] : null);
  if (!beside?.matches('.ft-group')) return beside;
  return side === 'nextElementSibling' ? beside.firstElementChild : beside.lastElementChild;
}
