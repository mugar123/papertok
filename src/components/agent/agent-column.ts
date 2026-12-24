import { readerContent, textPointAt } from '../pdf/reader-content.ts';
import { afterFirstPaint } from '../../utils/start-on-first-frame.ts';

/**
 * The paper beside the agent's panel while the panel's column changes width: its edge is dragged,
 * stepped or reset. Laying out a long paper on every frame stalled the drag in WebKit.
 * Opening a panel uses keepReaderLine below and only needs the final layout.
 *
 * The paper's scroller keeps its box whatever the column does: the column is a transparent border,
 * under the panel (agent-panel.css), since WebKit restyles the whole of a size container, both
 * versions of a paper with all their MathML, whenever the container's box changes. While the column
 * is held, that border keeps its width and the paper the layout it had. Only the blocks in view take
 * the width and place the stage now gives the text, and the line at the top of the view keeps its
 * place. When the text grows past the held edge, the border turns into padding once, so that
 * text is not cut off at the column's old edge. When the last hold lets go, the whole paper is set
 * once, around the same line.
 */

/** A hold on the stage's column. */
export type AgentColumnHold = {
  /** The blocks in view take the width and place the stage gives the text now. */
  follow: () => void;
  /** Lets go; the last hold to let go sets the whole paper once. */
  release: () => void;
};

type Box = { left: number; width: number };
type Leaf = { width: number; margin: number; fill: boolean; centred: boolean; inline: { width: string; marginLeft: string } };
type Anchor = { range: Range | null; element: Element; top: number; summaryOffset?: number };
type Session = {
  stage: HTMLElement;
  /** The paper's scroller, drawn or not: its sized elements are restyled as it settles. */
  scroller: HTMLElement | null;
  /** The drawn scroller's border and padding before the hold, put back as it settles. */
  scrollerInline: Partial<CSSStyleDeclaration> | null;
  /** Measure the column once, independently of the edge carrying it. */
  frame: { column: number; right: boolean; otherBorder: number; paddingLeft: number; paddingRight: number; scrollbar: number; leftGutter: number };
  /** Where the scroller's content box starts while held. */
  contentEdge: number;
  /** The column's border has turned into padding (`reach`). */
  reached: boolean;
  article: HTMLElement | null;
  articleInline: { width: string; marginLeft: string };
  /** The paper's content box as it stays while held, without its `translate`. */
  pinned: Box | null;
  /** Where the stage gave the text last (`follow`), as `pinned`. */
  natural: Box | null;
  leaves: Map<HTMLElement, Leaf>;
  /** Where each container's blocks near the view began, the last time they were looked for. */
  starts: WeakMap<Element, number>;
  /** Containers set by their own blocks: so they stay while held, though setting those blocks made them short. */
  entered: WeakSet<Element>;
  anchor: Anchor | null;
  /** The scroll position this hold set last: any other came from the reader. */
  scrolled: number;
  holds: number;
  /** The reader's own scrolling while held (`begin`), taken off when it settles. */
  onScroll: (() => void) | null;
};

/** Blocks this far above and below the view are set with it, so a reflow never shows one unset. */
const BAND_ABOVE = 0.5;
const BAND_BELOW = 1;
/** A block taller than this share of the view is set by its own blocks, not as a whole. */
const TALL = 0.75;
/** Rounds of setting the blocks that a reflow or the kept line brought into view. */
const PASSES = 4;
/** The paper's elements sized by its scroller's width (`cqi` in full-text-article.css). */
const SIZED_BY_SCROLLER = '.ft-table-scroll';

const sessions = new WeakMap<HTMLElement, Session>();
const px = (value: string) => Number.parseFloat(value) || 0;
const shiftX = (translate: string) => (translate === 'none' ? 0 : px(translate));
// Flow and list blocks are set by their own children; a grid, a flexbox or a table keeps its own.
const CONTAINERS = new Set(['block', 'flow-root', 'list-item']);

const inFlowBlock = (style: CSSStyleDeclaration) => style.display !== 'none' && !style.display.startsWith('inline')
  && style.position !== 'absolute' && style.position !== 'fixed' && style.float === 'none';

/**
 * The blocks of the paper near the view: a tall flow block is entered, any other block is one.
 * Only positions are read until a block is near the view, and each container is looked at from
 * where the last look found the view, up to the first block past it: a frame costs the blocks near
 * the view, not the whole paper.
 */
function blocksInView(session: Session, scroller: HTMLElement, article: HTMLElement) {
  const view = scroller.getBoundingClientRect();
  const top = view.top - view.height * BAND_ABOVE;
  const bottom = view.bottom + view.height * BAND_BELOW;
  const found: HTMLElement[] = [];
  const visit = (parent: Element) => {
    const children = parent.children;
    let index = Math.min(session.starts.get(parent) ?? 0, Math.max(0, children.length - 1));
    while (index > 0 && children[index - 1].getBoundingClientRect().bottom >= top) index -= 1;
    while (index < children.length - 1 && children[index].getBoundingClientRect().bottom < top) index += 1;
    session.starts.set(parent, index);
    for (; index < children.length; index += 1) {
      const child = children[index];
      if (!(child instanceof HTMLElement)) continue;
      const box = child.getBoundingClientRect();
      const drawn = box.width > 0 || box.height > 0;
      // Blocks follow one another down the page: the first past the view ends the look.
      if (drawn && box.top > bottom) break;
      if (drawn && box.bottom < top) continue;
      // Set already, as a whole.
      if (session.leaves.has(child)) {
        found.push(child);
        continue;
      }
      const style = getComputedStyle(child);
      if (style.display === 'contents') {
        visit(child);
        continue;
      }
      if (!drawn || !inFlowBlock(style)) continue;
      if (session.entered.has(child) || (box.height > view.height * TALL && CONTAINERS.has(style.display)
        && [...child.children].some(grandchild => inFlowBlock(getComputedStyle(grandchild))))) {
        session.entered.add(child);
        visit(child);
      } else found.push(child);
    }
  };
  visit(article);
  return found;
}

function measureLeaf(leaf: HTMLElement): Leaf {
  const style = getComputedStyle(leaf);
  const parent = leaf.parentElement;
  const parentStyle = parent ? getComputedStyle(parent) : null;
  const room = parent && parentStyle ? parent.clientWidth - px(parentStyle.paddingLeft) - px(parentStyle.paddingRight) : 0;
  const margin = px(style.marginLeft);
  const marginRight = px(style.marginRight);
  const fill = Math.abs(leaf.getBoundingClientRect().width + margin + marginRight - room) < 1;
  return {
    width: px(style.width),
    margin,
    fill,
    centred: !fill && Math.abs(margin - marginRight) < 1,
    inline: { width: leaf.style.width, marginLeft: leaf.style.marginLeft },
  };
}

/** A block keeps its place in the text it is set in: the text's own width changes, its margins do not. */
function place(leaf: HTMLElement, base: Leaf, left: number, width: number) {
  if (base.fill) {
    leaf.style.width = `${base.width + width}px`;
    leaf.style.marginLeft = `${base.margin + left}px`;
  } else {
    leaf.style.marginLeft = `${base.margin + left + (base.centred ? width / 2 : 0)}px`;
  }
}

/**
 * The paper's content box as the stage now sets it: centred, no wider than its measure. The
 * scroller's padding box starts at the stage's padding edge, the column being its border.
 */
function naturalContent(session: Session, article: HTMLElement): Box {
  const { stage, frame } = session;
  const box = stage.getBoundingClientRect();
  const style = getComputedStyle(stage);
  const innerLeft = box.left + px(style.borderLeftWidth) + px(style.paddingLeft);
  const innerWidth = box.width - px(style.borderLeftWidth) - px(style.borderRightWidth) - px(style.paddingLeft) - px(style.paddingRight);
  const contentLeft = innerLeft + frame.paddingLeft + frame.leftGutter;
  const contentWidth = innerWidth - frame.otherBorder - frame.paddingLeft - frame.paddingRight - frame.scrollbar;
  const own = getComputedStyle(article);
  const insetLeft = px(own.borderLeftWidth) + px(own.paddingLeft);
  const insetRight = px(own.borderRightWidth) + px(own.paddingRight);
  const max = own.maxWidth === 'none' ? Number.POSITIVE_INFINITY
    : px(own.maxWidth) + (own.boxSizing === 'border-box' ? 0 : insetLeft + insetRight);
  const outer = Math.min(max, contentWidth);
  return { left: contentLeft + Math.max(0, contentWidth - outer) / 2 + insetLeft, width: outer - insetLeft - insetRight };
}

/**
 * The column's border turns into padding: the scroller's box and content box stay, and text set
 * beyond the old column is visible instead of being cut off at the column's edge.
 */
function reach(session: Session, scroller: HTMLElement) {
  session.reached = true;
  if (session.frame.right) {
    scroller.style.borderRightWidth = '0px';
    scroller.style.paddingRight = `${session.frame.column + session.frame.paddingRight}px`;
    return;
  }
  scroller.style.borderLeftWidth = '0px';
  scroller.style.paddingLeft = `${session.frame.column + session.frame.paddingLeft}px`;
}

function caretAt(x: number, y: number) {
  const position = document.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = document.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/** The line at the top of the view: a character of it, or the first block there when no text is. */
function captureAnchor(session: Session, scroller: HTMLElement, article: HTMLElement, textLeft: number): Anchor | null {
  const view = scroller.getBoundingClientRect();
  const x = textLeft + 8;
  for (let y = view.top + 4; y < view.top + Math.min(view.height / 3, 240); y += 12) {
    const caret = caretAt(x, y);
    if (!caret || !(caret.node instanceof Text) || !article.contains(caret.node) || caret.node.length === 0) continue;
    const range = document.createRange();
    const at = Math.min(caret.offset, caret.node.length - 1);
    range.setStart(caret.node, at);
    range.setEnd(caret.node, at + 1);
    const box = range.getBoundingClientRect();
    if (box.height > 0 && box.bottom > view.top) return { range, element: caret.node.parentElement ?? article, top: box.top };
  }
  const first = blocksInView(session, scroller, article).find(block => block.getBoundingClientRect().bottom > view.top + 8);
  return first ? { range: null, element: first, top: first.getBoundingClientRect().top } : null;
}

function keepAnchor(session: Session, scroller: HTMLElement) {
  const anchor = session.anchor;
  if (!anchor?.element.isConnected || !readerContent(scroller).contains(anchor.element)) return;
  if (anchor.summaryOffset !== undefined) {
    // When the selection closes, its temporary mark disappears. Find its first
    // character in the new text runs before measuring the narrower column.
    const point = textPointAt(anchor.element, anchor.summaryOffset + 1);
    delete anchor.summaryOffset;
    if (point) {
      anchor.range = document.createRange();
      anchor.range.setStart(point[0], point[1] - 1);
      anchor.range.setEnd(...point);
    }
  }
  const moved = (anchor.range ?? anchor.element).getBoundingClientRect().top - anchor.top;
  if (Math.abs(moved) < 0.5) return;
  scroller.scrollTop += moved;
  session.scrolled = scroller.scrollTop;
}

/**
 * A scroll the reader made since this hold last set the scroll: the line now at the top is the one
 * kept from here, taken before anything is set again. Its own event can come only after a key or
 * the end of a drag has set the paper, so each of those looks first.
 */
function readerScrolled(session: Session, scroller: HTMLElement, paper: HTMLElement) {
  if (Math.abs(scroller.scrollTop - session.scrolled) <= 1) return;
  session.scrolled = scroller.scrollTop;
  const textLeft = (session.natural ?? session.pinned)?.left;
  if (textLeft !== undefined) session.anchor = captureAnchor(session, scroller, paper, textLeft + shiftX(getComputedStyle(paper).translate));
}

function follow(session: Session) {
  const { scroller, article, pinned } = session;
  if (!scroller?.isConnected || !article || !readerContent(scroller).contains(article) || !pinned) return;
  readerScrolled(session, scroller, article);
  const natural = naturalContent(session, article);
  session.natural = natural;
  const pastEdge = session.frame.right
    ? natural.left + natural.width > session.contentEdge
    : natural.left < session.contentEdge;
  if (!session.reached && pastEdge) reach(session, scroller);
  const left = natural.left - pinned.left;
  const width = natural.width - pinned.width;
  // Only the blocks near the view are set; one the view has left keeps its last width out of sight
  // until the view comes back to it, or until the whole paper is set.
  for (let pass = 0; pass < PASSES; pass += 1) {
    const near = blocksInView(session, scroller, article);
    // Measured before any is set: each is read where the paper left it.
    const fresh = near.filter(block => !session.leaves.has(block)).map(block => [block, measureLeaf(block)] as const);
    for (const [block, base] of fresh) session.leaves.set(block, base);
    for (const block of near) {
      const base = session.leaves.get(block);
      if (base) place(block, base, left, width);
    }
    keepAnchor(session, scroller);
    if (fresh.length === 0) break;
  }
}

function settle(session: Session) {
  sessions.delete(session.stage);
  const { scroller, article } = session;
  if (scroller && session.onScroll) scroller.removeEventListener('scroll', session.onScroll);
  if (scroller?.isConnected && article && readerContent(scroller).contains(article)) readerScrolled(session, scroller, article);
  for (const [leaf, base] of session.leaves) {
    leaf.style.width = base.inline.width;
    leaf.style.marginLeft = base.inline.marginLeft;
  }
  if (article) {
    article.style.width = session.articleInline.width;
    article.style.marginLeft = session.articleInline.marginLeft;
  }
  if (!scroller) return;
  if (session.scrollerInline) Object.assign(scroller.style, session.scrollerInline);
  if (!scroller.isConnected) return;
  // WebKit reads container units again only when the container's own box changes, which the column
  // no longer does: once the paper is set at its new width, what it sizes by the scroller's width is
  // restyled, and set before the line read is put back.
  void scroller.clientWidth;
  for (const sized of scroller.querySelectorAll<HTMLElement>(SIZED_BY_SCROLLER)) {
    const style = sized.getAttribute('style');
    sized.style.setProperty('--column-settled', '1');
    if (style === null) sized.removeAttribute('style');
    else sized.setAttribute('style', style);
  }
  keepAnchor(session, scroller);
}

function measureColumn(stage: HTMLElement, passage?: Range | null): Session {
  const scroller = stage.querySelector<HTMLElement>(':scope > :is(.ft-scroll, .rd-scroll)');
  // Behind the PDF or under another of the viewer's views the text is not drawn: only its sized
  // elements are restyled as the hold settles.
  const shown = scroller && !scroller.hasAttribute('data-under-pdf') && !stage.hasAttribute('data-covered') ? scroller : null;
  const article = shown && readerContent(shown).querySelector<HTMLElement>('.ft-article, .rd-doc');
  const session: Session = {
    stage, scroller, scrollerInline: null, article: null, articleInline: { width: '', marginLeft: '' },
    frame: { column: 0, right: false, otherBorder: 0, paddingLeft: 0, paddingRight: 0, scrollbar: 0, leftGutter: 0 }, contentEdge: 0, reached: false,
    pinned: null, natural: null, leaves: new Map(), starts: new WeakMap(), entered: new WeakSet(), anchor: null, scrolled: 0, holds: 0, onScroll: null,
  };
  if (!shown) return session;

  // Everything is read before anything is written, so nothing is laid out twice.
  const own = getComputedStyle(shown);
  const borderLeft = px(own.borderLeftWidth);
  const borderRight = px(own.borderRightWidth);
  const right = borderRight > borderLeft;
  session.frame = {
    column: right ? borderRight : borderLeft, right, otherBorder: right ? borderLeft : borderRight,
    paddingLeft: px(own.paddingLeft),
    paddingRight: px(own.paddingRight),
    // Stable gutters share the available space on both sides when scrollbars
    // are always visible. Include the same leading inset during the drag.
    scrollbar: shown.offsetWidth - shown.clientWidth - borderLeft - borderRight,
    leftGutter: Math.max(0, shown.clientLeft - borderLeft),
  };
  const view = shown.getBoundingClientRect();
  session.contentEdge = right
    ? view.right - borderRight - session.frame.paddingRight - (session.frame.scrollbar - session.frame.leftGutter)
    : view.left + borderLeft + session.frame.paddingLeft + session.frame.leftGutter;
  if (article) {
    const box = article.getBoundingClientRect();
    const style = getComputedStyle(article);
    const insetLeft = px(style.borderLeftWidth) + px(style.paddingLeft);
    const insetRight = px(style.borderRightWidth) + px(style.paddingRight);
    session.pinned = { left: box.left - shiftX(style.translate) + insetLeft, width: box.width - insetLeft - insetRight };
    if (passage && shown.scrollTop >= 1 && article.contains(passage.startContainer)) {
      const { top } = passage.getBoundingClientRect();
      const bounds = shown.getBoundingClientRect();
      if (top >= bounds.top && top < bounds.bottom) {
        const start = passage.startContainer;
        const paragraph = (start instanceof Element ? start : start.parentElement)?.closest('.rd-p');
        if (paragraph) {
          const prefix = passage.cloneRange();
          prefix.collapse(true);
          prefix.setStart(paragraph, 0);
          session.anchor = { range: null, element: paragraph, summaryOffset: prefix.toString().length, top };
        } else session.anchor = { range: passage, element: start.parentElement ?? article, top };
      }
    }
    session.anchor ??= captureAnchor(session, shown, article, box.left + insetLeft);
    session.article = article;
    session.articleInline = { width: article.style.width, marginLeft: article.style.marginLeft };
  }
  session.scrolled = shown.scrollTop;
  return session;
}

// Repeated toggles must follow the same character. Choosing the first character
// of each newly wrapped line walks backwards through the paragraph.
const lastLine = new WeakMap<HTMLElement, Anchor>();

/** Capture the line before a single reflow. A drag needs the longer hold below. */
export function keepReaderLine(stage: HTMLElement, passage?: Range | null) {
  const session = measureColumn(stage, passage);
  const { article, scroller } = session;
  if (!article || !scroller || scroller.scrollTop < 1) return;
  const previous = lastLine.get(article);
  if (!passage && previous?.range && !previous.range.collapsed && article.contains(previous.range.startContainer)
    && Math.abs(previous.range.getBoundingClientRect().top - previous.top) < 1) session.anchor = previous;
  return () => {
    if (!scroller.isConnected || !readerContent(scroller).contains(article)) return;
    keepAnchor(session, scroller);
    if (!session.anchor) return;
    const saved = { ...session.anchor };
    lastLine.set(article, saved);

    // Chromium can replace a skipped paragraph’s estimated height after layout.
    // Follow that correction through the first paint, unless the reader moved on.
    let top = scroller.scrollTop;
    // A note jump scrolls its table immediately, before the article starts
    // moving. That distance belongs to the table, not a change of line height.
    const table = saved.element.closest('.ft-table-scroll');
    const tableTop = table?.scrollTop;
    const measured = new ResizeObserver(() => {
      if (!scroller.isConnected || lastLine.get(article) !== saved || scroller.scrollTop !== top) return;
      if (table?.scrollTop !== tableTop) return;
      keepAnchor(session, scroller);
      top = scroller.scrollTop;
    });
    measured.observe(article);
    afterFirstPaint(() => measured.disconnect());
  };
}

function begin(stage: HTMLElement, passage?: Range | null) {
  const session = measureColumn(stage, passage);
  sessions.set(stage, session);
  const { scroller: shown, article, frame: { column } } = session;
  if (!shown || !article) return session;
  const { width, marginLeft } = getComputedStyle(article);

  // The column's border keeps its width while the stage changes the column: so does the content box.
  const inline = shown.style;
  if (session.frame.right) {
    const { borderRightWidth, borderRightStyle, borderRightColor, paddingRight } = inline;
    session.scrollerInline = { borderRightWidth, borderRightStyle, borderRightColor, paddingRight };
    inline.borderRightWidth = `${column}px`;
    inline.borderRightStyle = 'solid';
    inline.borderRightColor = 'transparent';
  } else {
    const { borderLeftWidth, borderLeftStyle, borderLeftColor, paddingLeft } = inline;
    session.scrollerInline = { borderLeftWidth, borderLeftStyle, borderLeftColor, paddingLeft };
    inline.borderLeftWidth = `${column}px`;
    inline.borderLeftStyle = 'solid';
    inline.borderLeftColor = 'transparent';
  }
  article.style.width = width;
  article.style.marginLeft = marginLeft;
  // Scrolled by the reader while held: `follow` takes the line now at the top as the one read before
  // it sets the blocks the scroll brought into view, so setting them keeps the reader where they went.
  session.onScroll = () => {
    const paper = session.article;
    if (!paper || Math.abs(shown.scrollTop - session.scrolled) <= 1 || !readerContent(shown).contains(paper)) return;
    follow(session);
  };
  shown.addEventListener('scroll', session.onScroll, { passive: true });
  return session;
}

/**
 * Holds the stage's column until the hold is let go. The first hold keeps the paper where it is;
 * holds taken meanwhile (a drag while the panel slides, a key while it is dragged) share it.
 */
export function holdAgentColumn(stage: HTMLElement, passage?: Range | null): AgentColumnHold {
  const session = sessions.get(stage) ?? begin(stage, passage);
  session.holds += 1;
  let released = false;
  return {
    follow: () => {
      if (!released && sessions.get(stage) === session) follow(session);
    },
    release: () => {
      if (released) return;
      released = true;
      session.holds -= 1;
      if (session.holds === 0 && sessions.get(stage) === session) settle(session);
    },
  };
}
