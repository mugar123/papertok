import { readerContent } from './reader-content.ts';
import { passageClipboardText, passageParts, type PassagePart } from './passage-clipboard.ts';

/** A selection in the paper's text: its first block, and the block it ends in and the words of it when it runs on. */
export interface PassageSelection { range: Range; sectionId: string; quote: string; occurrence: number; anchor: { left: number; top: number; right: number; bottom: number }; context: string; endSectionId?: string; endQuote?: string }

export type Anchored = { sectionId: string; quote: string; occurrence?: number; endSectionId?: string; endQuote?: string; sourcePassage?: string };

function collapse(text: string) {
  let collapsed = '';
  const origin: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const space = /\s/.test(text[index]);
    if (space && (collapsed.endsWith(' ') || !collapsed)) continue;
    collapsed += space ? ' ' : text[index];
    origin.push(index);
  }
  return { collapsed, origin };
}

export function quoteOffsets(text: string, quote: string, occurrence = 0): [number, number] | null {
  const wanted = quote.replace(/\s+/g, ' ').trim();
  if (!wanted) return null;
  const { collapsed, origin } = collapse(text);
  let at = collapsed.indexOf(wanted);
  for (let seen = 0; seen < occurrence && at >= 0; seen += 1) at = collapsed.indexOf(wanted, at + 1);
  if (at < 0) return null;
  return [origin[at], origin[at + wanted.length - 1] + 1];
}

export function occurrenceBefore(text: string, quote: string, before: number) {
  const wanted = quote.replace(/\s+/g, ' ').trim();
  const { collapsed } = collapse(text);
  const limit = collapse(text.slice(0, before)).collapsed.length;
  let count = 0;
  for (let at = collapsed.indexOf(wanted); at >= 0 && at < limit; at = collapsed.indexOf(wanted, at + 1)) count += 1;
  return count;
}

type PassageNode = Text | HTMLElement;
const equationIn = (block: Element) => block.matches('.ft-equation') ? block.querySelector<HTMLElement>('.ft-equation-body') : null;
const nodeText = (node: PassageNode) => node instanceof HTMLElement ? node.dataset.equation ?? node.textContent : node.data;

function textNodes(block: Element): PassageNode[] {
  const equation = equationIn(block);
  if (equation) {
    const label = block.querySelector('.ft-label');
    return label ? [equation, ...textNodes(label)] : [equation];
  }
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
    acceptNode: node => (node.parentElement?.closest('.katex-mathml') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  return nodes;
}

const textItem = (node: PassageNode) => node instanceof HTMLElement ? node : node.parentElement?.closest('li, td, th, .ft-table .ft-label');

function joinText(nodes: PassageNode[], piece = nodeText) {
  let text = '';
  const starts: number[] = [];
  nodes.forEach((node, index) => {
    if (index > 0 && textItem(nodes[index - 1]) !== textItem(node)) text += ' ';
    starts.push(text.length);
    text += piece(node);
  });
  return { text, starts };
}

/** The passages among `passages` that share at least one character of `text` with `passage`. */
export function overlapping<T extends { quote: string; occurrence?: number }>(text: string, passage: { quote: string; occurrence?: number }, passages: readonly T[]): T[] {
  const span = quoteOffsets(text, passage.quote, passage.occurrence);
  if (!span) return [];
  return passages.filter((item) => {
    const other = quoteOffsets(text, item.quote, item.occurrence);
    return other !== null && other[0] < span[1] && span[0] < other[1];
  });
}

export const blockText = (block: Element) => joinText(textNodes(block)).text;

export function passageRange(block: Element, quote: string, occurrence = 0) {
  const offsets = quoteOffsets(blockText(block), quote, occurrence);
  return offsets && offsetsRange(block, offsets);
}

/** The DOM range of [start, end) in `blockText(block)`. */
export function offsetsRange(block: Element, offsets: [number, number]) {
  const range = document.createRange();
  const nodes = textNodes(block);
  const { starts } = joinText(nodes);
  for (const [index, node] of nodes.entries()) {
    const seen = starts[index];
    const end = seen + nodeText(node).length;
    if (offsets[0] >= seen && offsets[0] < end) range.setStart(node, node instanceof HTMLElement ? 0 : offsets[0] - seen);
    if (offsets[1] > seen && offsets[1] <= end) {
      range.setEnd(node, node instanceof HTMLElement ? node.childNodes.length : offsets[1] - seen);
      return range;
    }
  }
  return null;
}

export function selectedPassage(root: Element): PassageSelection | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
  return passageFromRange(root, selection.getRangeAt(0));
}

/** A PDF supplies no Reader IDs. Search the current article once per text revision and keep
 * one offset per passage, so a long paper needs no per-character map while its menu is open. */
export function pdfPassageLookup(viewport: HTMLElement) {
  const root = readerContent(viewport);
  const blocks: { id: string; start: number; end: number }[] = [];
  const words: string[] = [];
  let start = 0;
  for (const block of root.querySelectorAll<HTMLElement>('[data-passage]')) {
    const text = blockText(block).replace(/\s+/g, ' ').trim();
    blocks.push({ id: block.dataset.passage!, start, end: start + text.length });
    words.push(text);
    start += text.length + 1;
  }
  const article = words.join(' ');
  return (quote: string) => {
    const at = article.indexOf(quote);
    if (!quote || at < 0 || article.indexOf(quote, at + 1) >= 0) return null;
    const end = at + quote.length;
    // “8.5 percentage points” must not identify a result of −18.5 percentage points.
    if (/^\p{Nd}/u.test(quote) && /[\p{Nd}.,+\u2212-]/u.test(article.charAt(at - 1))) return null;
    if (/\p{Nd}$/u.test(quote) && /^[.,]?\p{Nd}/u.test(article.slice(end, end + 3))) return null;
    const first = blocks.findLast(block => block.start <= at);
    const last = blocks.findLast(block => block.start < end);
    if (!first || !last) return null;
    const range = annotationRange(root, {
      sectionId: first.id, quote: article.slice(at, Math.min(first.end, end)),
      ...(first !== last && { endSectionId: last.id, endQuote: article.slice(last.start, end) }),
    });
    // A cross-paragraph anchor or a formula can restore different text from the PDF's glyphs.
    if (!range || passageClipboardText(range).replace(/\s+/g, ' ').trim() !== quote) return null;
    return passageFromRange(viewport, range);
  };
}

export const passageBlock = (node: Node) => (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-passage]') ?? null;

/** What a third click at `node` takes: its paragraph, or the cell, list item or caption it is in. */
export function clickedUnit(node: Node) {
  const block = passageBlock(node);
  const part = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('td, th, li, figcaption');
  return part && block?.contains(part) ? part : block?.matches('.ft-table, ul, ol') ? null : block;
}

/** The words of `block` that `range` covers, as the block's text shows them. */
function coveredText(block: HTMLElement, range: Range) {
  const picked = textNodes(block).filter(node => range.intersectsNode(node));
  return joinText(picked, node => node instanceof HTMLElement ? nodeText(node) : node.data.slice(
    node === range.startContainer ? range.startOffset : 0,
    node === range.endContainer ? range.endOffset : undefined,
  )).text.replace(/\s+/g, ' ').trim();
}

/**
 * The box around the words `range` covers, in every block it reaches, which the editor opens
 * beside. A range that ends at the start of the next block reaches it with an empty box.
 */
function coveredBox(range: Range) {
  const rects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0);
  if (!rects.length) return range.getBoundingClientRect();
  return {
    left: Math.min(...rects.map(rect => rect.left)),
    top: Math.min(...rects.map(rect => rect.top)),
    right: Math.max(...rects.map(rect => rect.right)),
    bottom: Math.max(...rects.map(rect => rect.bottom)),
  };
}

/**
 * The passage a range covers: the words of the block it starts in and, when it runs into a later
 * block, that block's id and the words of it up to where the range ends (the blocks between are
 * covered whole).
 */
export function passageFromRange(viewport: Element, range: Range): PassageSelection | null {
  const root = readerContent(viewport);
  if (range.collapsed || (!viewport.contains(range.startContainer) && !viewport.contains(range.endContainer))
    || !range.intersectsNode(root)) return null;
  let block = passageBlock(range.startContainer);
  let last = passageBlock(range.endContainer);
  let quote = block && root.contains(block) ? coveredText(block, range) : '';
  let endQuote = last === block ? quote : last && root.contains(last) ? coveredText(last, range) : '';

  // WebKit can put a caret on a container or the empty side of a paragraph break.
  // Keep the native copy and the stored anchors on the same article text.
  if (!quote || !endQuote) {
    const blocks = [...root.querySelectorAll<HTMLElement>('[data-passage]')];
    const covered = (candidate: HTMLElement) => range.intersectsNode(candidate) && Boolean(coveredText(candidate, range));
    range = range.cloneRange();
    if (!quote) {
      block = blocks.find(covered) ?? null;
      if (!block) return null;
      range.setStart(block, 0);
      quote = coveredText(block, range);
    }
    if (!endQuote) {
      last = blocks.findLast(covered) ?? null;
      if (!last) return null;
      range.setEnd(last, last.childNodes.length);
      endQuote = coveredText(last, range);
    }
  }
  if (!block || !last) return null;
  const nodes = textNodes(block);
  const first = nodes.findIndex(node => range.intersectsNode(node));
  const whole = joinText(nodes);
  const before = whole.starts[first] + (nodes[first].nodeType === Node.TEXT_NODE && nodes[first] === range.startContainer ? range.startOffset : 0);
  const occurrence = occurrenceBefore(whole.text, quote, before);
  const context = whole.text.replace(/\s+/g, ' ').trim();
  const passage = { range, sectionId: block.dataset.passage!, quote, occurrence, anchor: coveredBox(range), context };
  return last === block ? passage : { ...passage, endSectionId: last.dataset.passage!, endQuote };
}

/** The DOM range a saved passage covers: within its block, or from its block into the one it ends in. */
export function annotationRange(viewport: ParentNode, passage: Anchored) {
  const root = readerContent(viewport);
  if (passage.sourcePassage) {
    const spans = root.querySelectorAll(`[data-source-passage="${CSS.escape(passage.sourcePassage)}"]`);
    if (spans.length > 1) return null;
    if (spans.length === 1) {
      return offsetsRange(spans[0], [0, blockText(spans[0]).length]);
    }
  }
  const block = root.querySelector(`[data-passage="${CSS.escape(passage.sectionId)}"]`);
  const start = block && passageRange(block, passage.quote, passage.occurrence);
  if (!start || !passage.endSectionId || !passage.endQuote) return start;
  const last = root.querySelector(`[data-passage="${CSS.escape(passage.endSectionId)}"]`);
  const end = last && passageRange(last, passage.endQuote);
  if (!end) return start;
  const range = document.createRange();
  range.setStart(start.startContainer, start.startOffset);
  range.setEnd(end.endContainer, end.endOffset);
  return range;
}

/** An annotation-only rebuild keeps the text edition, but its generated
 * block names carry a new build prefix. Named source anchors stay intact.
 * The caller keeps the original selection as the composer draft's identity. */
export function draftLocation<T extends Anchored>(selection: T, previous: string, current: string): T {
  if (!previous || !current || previous === current) return selection;
  const rename = (id: string) => id.startsWith(previous) ? current + id.slice(previous.length) : id;
  return { ...selection, sectionId: rename(selection.sectionId),
    ...(selection.endSectionId && { endSectionId: rename(selection.endSectionId) }) };
}

/** A draft cannot fall back to the first block of a broken selection.
 * Resolve the exact occurrence and compare the entire copied text, including
 * any intervening paragraphs and formula sources, before sending or marking. */
export function draftRange(root: ParentNode, selection: Anchored & { text?: string }) {
  const range = annotationRange(root, selection);
  if (!range || range.collapsed
    || passageBlock(range.startContainer)?.dataset.passage !== selection.sectionId
    || passageBlock(range.endContainer)?.dataset.passage !== (selection.endSectionId ?? selection.sectionId)
    || passageClipboardText(range) !== (selection.text ?? selection.quote)) return null;
  return range;
}

/** Saved cross-block anchors contain only the ends. Copy the intervening lines from the article. */
export function highlightedText(root: ParentNode, passage: Anchored) {
  const range = annotationRange(root, passage);
  if (!range) return passage.endSectionId ? null : passage.quote;
  if (!passage.sourcePassage && passage.endSectionId && passageBlock(range.endContainer)?.dataset.passage !== passage.endSectionId) return null;
  return passageClipboardText(range);
}

/**
 * A saved passage as its card in Notes shows it: where it starts and, over several blocks, where it
 * ends. Null when the text on screen says it in other words, as a translation does.
 */
export function highlightedParts(root: ParentNode, passage: Anchored): PassagePart[] | null {
  const { endSectionId, endQuote, ...start } = passage;
  const [first, last] = endSectionId && endQuote && !passage.sourcePassage
    ? [annotationRange(root, start), annotationRange(root, { sectionId: endSectionId, quote: endQuote })]
    : [annotationRange(root, passage)];
  if (!first || last === null) return null;
  const block = passage.sourcePassage && passageBlock(first.startContainer);
  if (block && coveredText(block, first) !== passage.quote) return null;
  return last ? [...passageParts(first), ' … ', ...passageParts(last)] : passageParts(first);
}

export function blockPassage(block: HTMLElement): PassageSelection | null {
  const equation = equationIn(block);
  const quote = (equation ? nodeText(equation) : blockText(block)).replace(/\s+/g, ' ').trim();
  if (!quote || !block.dataset.passage) return null;
  const range = document.createRange();
  range.selectNodeContents(equation ?? block);
  return { range, sectionId: block.dataset.passage, quote, occurrence: 0, anchor: block.getBoundingClientRect(), context: quote };
}

/**
 * The passage painted under a viewport point, for a click on a highlight. The
 * highlights are painted with the CSS Custom Highlight API, so there is no
 * element to click: the point must fall inside one of the passage range's
 * line boxes, in the block the click landed in.
 */
export function passageAt<T extends Anchored>(target: EventTarget | null, passages: readonly T[], x: number, y: number): T | null {
  // A link or button inside a highlight keeps its own job: a citation, a figure, a new tab.
  if (!(target instanceof Element) || target.closest('a, button')) return null;
  const block = target.closest<HTMLElement>('[data-passage]');
  if (!block) return null;
  const root = block.closest('.ft-scroll') ?? block.closest('.ft-article') ?? block.ownerDocument;
  // Only the passages that start in this block, or run across blocks, can be under the point.
  return passages.find(passage => (passage.sourcePassage || passage.sectionId === block.dataset.passage || passage.endSectionId)
    && [...annotationRange(root, passage)?.getClientRects() ?? []]
      .some(box => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom)) ?? null;
}
