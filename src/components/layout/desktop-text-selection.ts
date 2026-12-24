import { selectedMathText } from '../pdf/passage-clipboard.ts';

const abstractTextSelector = '.pc-abstract > p > .scientific-text, .abstract-sheet-text > .scientific-text';

// WebKit paints each KaTeX glyph's selection box separately. Use the native
// range for hit testing and copying, and the paragraph's line boxes for its ink.
function selectionBands(range: Range, text: HTMLElement) {
  const clipped = range.cloneRange();
  if (!text.contains(clipped.startContainer)) clipped.setStart(text, 0);
  if (!text.contains(clipped.endContainer)) clipped.setEnd(text, text.childNodes.length);

  const fragments = [...clipped.getClientRects()].filter(rect => rect.width && rect.height);
  // Chromium splits the inline box before and after each formula. Using
  // adjacent fragments as line neighbours would give them zero height.
  const lines: DOMRect[] = [];
  for (const rect of text.getClientRects()) {
    if (!rect.width || !rect.height) continue;
    const previous = lines.at(-1);
    if (previous && previous.top === rect.top && previous.bottom === rect.bottom) {
      const left = Math.min(previous.left, rect.left);
      lines[lines.length - 1] = new DOMRect(left, rect.top, Math.max(previous.right, rect.right) - left, rect.height);
    } else {
      lines.push(rect);
    }
  }
  const bands: DOMRect[] = [];
  const leading = parseFloat(getComputedStyle(text).lineHeight);
  for (const [index, line] of lines.entries()) {
    const previous = lines[index - 1];
    const next = lines[index + 1];
    // Share the edge of ordinary lines despite subpixel layout rounding. A
    // taller neighbour owns the space its matrix or fraction occupies.
    const top = previous && line.top - previous.top <= Math.ceil(leading)
      ? (previous.bottom + line.top) / 2 : (line.top + line.bottom - leading) / 2;
    const bottom = next && next.top - line.top <= Math.ceil(leading)
      ? (line.bottom + next.top) / 2 : (line.top + line.bottom + leading) / 2;
    const middle = (line.top + line.bottom) / 2;
    const spans = fragments.filter(rect => rect.top <= middle && middle < rect.bottom)
      .sort((a, b) => a.left - b.left);
    // Bidi text can have more than one selected interval on the same line.
    for (let i = 0; i < spans.length; i++) {
      const left = Math.max(line.left, spans[i].left);
      let right = spans[i].right;
      while (i + 1 < spans.length && spans[i + 1].left <= right + 0.5) right = Math.max(right, spans[++i].right);
      const width = Math.min(line.right, right) - left;
      if (width > 0) bands.push(new DOMRect(left, top, width, bottom - top));
    }
  }
  // Each KaTeX base is an unbreakable piece of a formula. A matrix or radical
  // can rise above the prose or descend below it, even on a single line.
  for (const base of text.querySelectorAll('.katex-html > .base')) {
    if (!clipped.intersectsNode(base)) continue;
    const bounds = base.getBoundingClientRect();
    if (bands.some(b => b.top <= bounds.top && b.bottom >= bounds.bottom && b.left <= bounds.left && b.right >= bounds.right)) continue;
    if (!base.contains(clipped.startContainer) && !base.contains(clipped.endContainer)) {
      bands.push(bounds);
    } else {
      const part = clipped.cloneRange();
      if (!base.contains(part.startContainer)) part.setStart(base, 0);
      if (!base.contains(part.endContainer)) part.setEnd(base, base.childNodes.length);
      bands.push(...[...part.getClientRects()].filter(rect => rect.width && rect.height));
    }
  }
  return bands;
}

export function isInsideRange(event: MouseEvent, range: Range) {
  const containsPointer = (rect: DOMRect) => event.clientX >= rect.left && event.clientX < rect.right
    && event.clientY >= rect.top && event.clientY < rect.bottom;
  const target = event.target;
  if (!(target instanceof Element) || !range.intersectsNode(target)) return false;
  const text = target.closest('.pc-abstract, .abstract-sheet-text')?.querySelector<HTMLElement>(abstractTextSelector);
  if (text?.querySelector('.katex') && (text.contains(target) || target.contains(text)) && range.intersectsNode(text)) {
    return selectionBands(range, text).some(containsPointer);
  }
  if (range.commonAncestorContainer.nodeType === Node.TEXT_NODE) {
    return [...range.getClientRects()].some(containsPointer);
  }

  // A range spanning paragraphs includes the full boxes of intervening elements.
  const nodes = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  const part = document.createRange();
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    if (!range.intersectsNode(node)) continue;
    part.selectNodeContents(node);
    if (node === range.startContainer) part.setStart(node, range.startOffset);
    if (node === range.endContainer) part.setEnd(node, range.endOffset);
    if ([...part.getClientRects()].some(containsPointer)) return true;
  }
  return false;
}

const abstractSelector = '.pc-abstract, .abstract-sheet-text, .lists-paper-abstract-text, .public-list-paper-abstract, .ft-abstract, .ft-peek-abstract';

export function isAbstractSelection(range: Range) {
  const node = range.commonAncestorContainer;
  const element = node instanceof Element ? node : node.parentElement;
  if (element?.closest(abstractSelector)) return true;
  if (!(node instanceof Element)) return false;

  // WebKit can end a paragraph selection at offset zero of the following control.
  for (const abstract of node.querySelectorAll(abstractSelector)) {
    if (!range.intersectsNode(abstract)) continue;
    const before = range.cloneRange();
    before.setEndBefore(abstract);
    if (before.toString().trim()) return false;
    const after = range.cloneRange();
    after.setStartAfter(abstract);
    if (!after.toString().trim()) return true;
  }
  return false;
}

/** The selection the Mac app paints itself, in the reader and over a card's formulas. */
export function desktopPaintRange() {
  const selection = window.getSelection();
  return selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
}

/**
 * Called at the press that begins a drag in `scroller`: until the button is let go, keeps the
 * selection on the text when the pointer leaves it. Out there the engine goes on scrolling the
 * text, but it moves the end of the selection to whatever lies under the pointer (the window's
 * frame, the page behind the reader), and the selected words leave the screen. Each frame the
 * pointer spends outside, the selection is taken back to the point of the text nearest to it.
 */
export function extendSelectionPastEdges(scroller: HTMLElement) {
  const held = new window.AbortController();
  let pointer: { x: number; y: number } | null = null;
  let frame = 0;
  const follow = () => {
    frame = 0;
    const selection = window.getSelection();
    if (!pointer || !selection?.anchorNode || !scroller.contains(selection.anchorNode)) return;
    const view = scroller.getBoundingClientRect();
    const right = view.left + scroller.clientLeft + scroller.clientWidth;
    if (pointer.x >= view.left && pointer.x < right && pointer.y >= view.top && pointer.y < view.bottom) return;
    frame = requestAnimationFrame(follow);
    const x = Math.min(Math.max(pointer.x, view.left + 1), right - 1);
    const y = Math.min(Math.max(pointer.y, view.top + 1), view.bottom - 1);
    const caret = document.caretPositionFromPoint(x, y);
    if (!caret || !scroller.contains(caret.offsetNode)) return;
    if (selection.focusNode !== caret.offsetNode || selection.focusOffset !== caret.offset) selection.extend(caret.offsetNode, caret.offset);
  };
  const letGo = () => {
    held.abort();
    cancelAnimationFrame(frame);
  };
  window.addEventListener('mousemove', (event) => {
    pointer = { x: event.clientX, y: event.clientY };
    if (!frame) follow();
  }, { signal: held.signal });
  // A link or a figure dragged out of the text, or another window coming forward, ends with no mouseup.
  for (const end of ['mouseup', 'dragstart'] as const) window.addEventListener(end, letGo, { capture: true, signal: held.signal });
  window.addEventListener('blur', letGo, { signal: held.signal });
}

export type MenuSelection = { range: Range; text: string; backward: boolean };

/**
 * Whether a press is on the selected words. The engine paints the selection over the space between
 * lines too, and beside a formula taller than its line, where no letter has a box: there the press
 * is on it if the text nearest to the pointer is, which is the engine's own rule.
 */
function isOnSelection(event: MouseEvent, range: Range) {
  if (isInsideRange(event, range)) return true;
  const nearest = document.caretPositionFromPoint?.(event.clientX, event.clientY);
  return nearest?.offsetNode.nodeType === Node.TEXT_NODE && range.isPointInRange(nearest.offsetNode, nearest.offset);
}

function selectionAt(target: Element, event?: MouseEvent): MenuSelection | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (event ? !isOnSelection(event, range) : !range.intersectsNode(target)) return null;
  const text = selectedMathText(range) ?? selection.toString();
  if (!text) return null;
  return {
    range: range.cloneRange(),
    text,
    backward: selection.anchorNode === range.endContainer && selection.anchorOffset === range.endOffset,
  };
}

// A secondary click can select a word before contextmenu. Share the selection that
// existed at the press with the target's menu and the document-level fallback.
const menuSelections = new WeakMap<MouseEvent, MenuSelection>();

export function menuSelection(event: MouseEvent | KeyboardEvent) {
  if (event instanceof MouseEvent) return menuSelections.get(event) ?? null;
  return event.target instanceof Element ? selectionAt(event.target) : null;
}

export function hasMenuSelection(event: MouseEvent | KeyboardEvent) {
  return menuSelection(event) !== null;
}

export function observeDesktopTextSelection() {
  let pressed: MenuSelection | null = null;
  let secondary: MouseEvent | null = null;
  function rememberSelection(event: MouseEvent) {
    secondary = null;
    if (event.button === 0 && event.detail === 2 && !event.ctrlKey) return;
    const target = event.target;
    pressed = target instanceof Element && !target.closest('input, textarea, select, [contenteditable="true"]')
      ? selectionAt(target, event) : null;
  }
  function captureMenu(event: MouseEvent) {
    if (pressed && isOnSelection(event, pressed.range)) {
      menuSelections.set(event, pressed);
      if (event.type === 'contextmenu' && event.ctrlKey) secondary = event;
    }
    pressed = null;
  }
  function controlClick(event: MouseEvent) {
    if (event.button !== 0 || !event.detail) return;
    // A Control-click can arrive alone or follow a contextmenu that already handled the selection.
    if (secondary?.defaultPrevented && secondary.target === event.target) {
      secondary = null;
      event.preventDefault();
      event.stopPropagation();
    } else if (event.ctrlKey) captureMenu(event);
  }
  const painted = new Set<HTMLElement>();
  const resize = new ResizeObserver(paint);

  function clear(paragraph: HTMLElement) {
    paragraph.style.removeProperty('--abstract-selection');
    paragraph.classList.remove('pc-selection-painted');
    resize.unobserve(paragraph);
    painted.delete(paragraph);
  }

  function paint() {
    const range = desktopPaintRange();
    for (const paragraph of painted) {
      if (!paragraph.isConnected || !range?.intersectsNode(paragraph)) clear(paragraph);
    }
    if (!range) return;
    for (const text of document.querySelectorAll<HTMLElement>(abstractTextSelector)) {
      const paragraph = text.parentElement!;
      if (!range.intersectsNode(text) || !text.querySelector('.katex')) {
        if (painted.has(paragraph)) clear(paragraph);
        continue;
      }
      const bands = selectionBands(range, text);
      if (!bands.length) {
        clear(paragraph);
        continue;
      }
      const box = paragraph.getBoundingClientRect();
      // One clip path rasterizes shared edges once, including at fractional zoom.
      const outlines = bands.map(band =>
        `M ${band.left - box.left} ${band.top - box.top} H ${band.right - box.left} V ${band.bottom - box.top} H ${band.left - box.left} Z`
      );
      paragraph.style.setProperty('--abstract-selection', `path("${outlines.join(' ')}")`);
      paragraph.classList.add('pc-selection-painted');
      if (!painted.has(paragraph)) {
        painted.add(paragraph);
        resize.observe(paragraph);
      }
    }
  }

  // Copying a selection that reaches a formula puts its source on the clipboard,
  // as "Copy selected text" does (passage-clipboard.ts). The reader's article
  // writes its own first (full-text-article.tsx).
  function copyFormulaSources(event: ClipboardEvent) {
    if (event.defaultPrevented || !event.clipboardData) return;
    const selection = window.getSelection();
    const text = selection?.rangeCount ? selectedMathText(selection.getRangeAt(0)) : null;
    if (text === null) return;
    event.clipboardData.setData('text/plain', text);
    event.preventDefault();
  }

  document.addEventListener('mousedown', rememberSelection, true);
  document.addEventListener('contextmenu', captureMenu, true);
  document.addEventListener('click', controlClick, true);
  document.addEventListener('dblclick', captureMenu, true);
  document.addEventListener('selectionchange', paint);
  document.addEventListener('copy', copyFormulaSources);
  document.fonts.addEventListener('loadingdone', paint);
  return () => {
    document.removeEventListener('mousedown', rememberSelection, true);
    document.removeEventListener('contextmenu', captureMenu, true);
    document.removeEventListener('click', controlClick, true);
    document.removeEventListener('dblclick', captureMenu, true);
    document.removeEventListener('selectionchange', paint);
    document.removeEventListener('copy', copyFormulaSources);
    document.fonts.removeEventListener('loadingdone', paint);
    for (const paragraph of painted) clear(paragraph);
    resize.disconnect();
  };
}
