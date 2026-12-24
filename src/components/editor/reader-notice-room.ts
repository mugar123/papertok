import { useLayoutEffect } from 'react';
import { readerContent } from '../pdf/reader-content.ts';

/** A box in the window's coordinates. */
export interface Box { left: number; right: number; top: number; bottom: number }

/** The space kept between a notice and the line that begins under it: the notices' own gap (edited-reader.css). */
const GAP = 8;

/**
 * How much room the text needs above its first line so that, at the top of the paper, no line lies
 * under a notice. Text under a notice there could never be scrolled out from under it. `lines` are
 * where the text's lines lie at the top of the paper with no room given. A covered line goes below
 * the notice with `gap` to spare; lines clear of every notice need nothing.
 */
export function roomFor(notices: readonly Box[], lines: readonly Box[], gap = GAP): number {
  let room = 0;
  // Room made for one notice can bring a line under the next one down: settle once none is covered.
  for (let pass = 0; pass <= notices.length; pass += 1) {
    let needed = room;
    for (const notice of notices) {
      for (const line of lines) {
        if (line.right <= notice.left || line.left >= notice.right) continue;
        if (line.bottom + room <= notice.top || line.top + room >= notice.bottom + gap) continue;
        needed = Math.max(needed, notice.bottom + gap - line.top);
      }
    }
    if (needed === room) break;
    room = needed;
  }
  return Math.ceil(room);
}

/** The room the text has above it (`--le-room` on its scroller, edited-reader.css). */
const given = (scroller: HTMLElement) => Number.parseFloat(scroller.style.getPropertyValue('--le-room')) || 0;

/**
 * Gives the text `room` above it. Once the reader has moved into the text, nothing on screen moves:
 * the room comes and goes out of sight above, as the text stays put when the agent's column changes
 * (agent/agent-column.ts). At the top of the paper the text moves to begin below the notices.
 */
export function giveRoom(scroller: HTMLElement, room: number) {
  if (Math.abs(room - given(scroller)) < 1) return;
  const content = readerContent(scroller);
  const reference = content === scroller ? scroller.firstElementChild : content;
  const reading = scroller.scrollTop > 0;
  const before = reference?.getBoundingClientRect().top ?? 0;
  if (room > 0) {
    scroller.style.setProperty('--le-room', `${room}px`);
    scroller.setAttribute('data-notice-room', '');
  } else {
    scroller.style.removeProperty('--le-room');
    scroller.removeAttribute('data-notice-room');
  }
  if (!reading) {
    scroller.scrollTop = 0;
    return;
  }
  // Measured rather than assumed, so an engine that already kept the text in place is not corrected twice.
  const moved = (reference?.getBoundingClientRect().top ?? 0) - before;
  if (moved) scroller.scrollTop += moved;
}

/**
 * Where the notices in `status` can be seen, from layout: a notice still dropping into place counts
 * where it lands. Only what shows counts: the stage clips the notices, and a stack taller than its
 * room scrolls within its own box (edited-reader.css), which it covers wherever it is scrolled to,
 * so scrolling it never moves the text. The agent's Follow bar heads the same stack when both show,
 * so the text begins below the two of them.
 */
function noticesIn(status: HTMLElement, stage: HTMLElement): Box[] {
  const frame = status.getBoundingClientRect();
  const view = stage.getBoundingClientRect();
  const shown = (box: Box): Box[] => {
    const top = Math.max(box.top, frame.top, view.top);
    const bottom = Math.min(box.bottom, frame.bottom, view.bottom);
    return bottom > top ? [{ left: box.left, right: box.right, top, bottom }] : [];
  };
  const laidOut = [...status.querySelectorAll<HTMLElement>('.le-reader-notice')].filter(notice => notice.offsetWidth && notice.offsetHeight);
  const notices = status.scrollHeight > status.clientHeight + 1
    ? (laidOut.length ? shown({ left: frame.left, right: frame.right, top: frame.top, bottom: frame.bottom }) : [])
    : laidOut.flatMap((notice) => {
      const left = frame.left + notice.offsetLeft;
      const top = frame.top + notice.offsetTop - status.scrollTop;
      return shown({ left, right: left + notice.offsetWidth, top, bottom: top + notice.offsetHeight });
    });
  const follow = notices.length ? stage.querySelector<HTMLElement>(':scope > .ag-follow') : null;
  if (follow?.offsetHeight) {
    // Centred by a translate, which only the screen box has; its height is from layout, as above.
    const { left, right } = follow.getBoundingClientRect();
    const top = stage.getBoundingClientRect().top + follow.offsetTop;
    notices.push({ left, right, top, bottom: top + follow.offsetHeight });
  }
  return notices;
}

/** The text's lines down to `below`, where they lie at the top of the paper with no room given. */
function linesAbove(scroller: HTMLElement, below: number): Box[] {
  const lift = scroller.scrollTop - given(scroller);
  const walker = document.createTreeWalker(readerContent(scroller), NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const lines: Box[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.nodeValue?.trim() || node.parentElement?.closest('.visually-hidden')) continue;
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter(rect => rect.width >= 1 && rect.height >= 1);
    // The text runs in reading order: once a line starts below the notices, so does all after it.
    if (rects.length && rects[0].top + lift >= below) break;
    for (const rect of rects) lines.push({ left: rect.left, right: rect.right, top: rect.top + lift, bottom: rect.bottom + lift });
  }
  return lines;
}

/**
 * Sonner's list is fixed in the window and its items are absolutely positioned. Use the
 * height and offsets they are moving to, so expanding the stack never covers a Reader
 * control. Keep the current bounds too until a collapsing stack has settled.
 */
function toastRoom(status: HTMLElement, stage: HTMLElement, region: Element | null): number {
  const stack = region?.querySelector<HTMLElement>('[data-sonner-toaster][data-y-position="top"]');
  if (!stack || !status.querySelector('.le-reader-notice')) return 0;
  const list = stack.getBoundingClientRect();
  const controls = status.getBoundingClientRect();
  if (list.right <= controls.left || list.left >= controls.right) return 0;

  const pixels = (node: HTMLElement, name: string) => Number.parseFloat(node.style.getPropertyValue(name)) || 0;
  const front = pixels(stack, '--front-toast-height');
  const gap = pixels(stack, '--gap');
  let bottom = 0;
  for (const item of stack.querySelectorAll<HTMLElement>('[data-sonner-toast][data-visible="true"]')) {
    const height = item.dataset.expanded === 'true'
      ? pixels(item, '--offset') + pixels(item, '--initial-height')
      : front + Number(item.dataset.index) * gap;
    bottom = Math.max(bottom, list.top + height, item.getBoundingClientRect().bottom);
  }
  return Math.max(0, Math.ceil(bottom + GAP - stage.getBoundingClientRect().top));
}

/** Opening or closing Notes shifts the text or changes its column. */
const settles = (event: Event, stage: Element) => event.target === stage
  || (event.target instanceof Element && event.target.matches('.pdf-stage > .ft-scroll, .ft-article, .rd-doc'));

/**
 * Keeps room above the text of the stage `status` hangs in for the notices in it (edited-reader.tsx),
 * only while they would cover lines at the top of the paper. Text under the PDF, or covered by
 * Editor or Listen, is neither measured nor moved; it is fitted as soon as it shows again.
 */
export function useNoticeRoom(status: HTMLElement | null) {
  useLayoutEffect(() => {
    const stage = status?.parentElement;
    if (!status || !stage?.classList.contains('pdf-stage')) return undefined;
    let scroller: HTMLElement | null = null;
    let content: Element | null = null;
    // Each watches for what moves the text or the notices, and fits the room again.
    let sizes: ResizeObserver | null = null;
    let shown: MutationObserver | null = null;
    // The live region stays mounted even when Sonner removes its empty list.
    const region = stage.ownerDocument.querySelector('section[data-react-aria-top-layer][aria-live="polite"]');
    let pointing = false;
    const positionControls = () => {
      const room = toastRoom(status, stage, region);
      const above = Number.parseFloat(status.style.getPropertyValue('--le-toast-room')) || 0;
      // A toast can expire between pointing at a control and pressing it.
      if (room === above || (room < above && (pointing || status.contains(status.ownerDocument.activeElement)))) return false;
      if (room) status.style.setProperty('--le-toast-room', `${room}px`);
      else status.style.removeProperty('--le-toast-room');
      return true;
    };
    const fitText = () => {
      const current = stage.querySelector<HTMLElement>(':scope > .ft-scroll');
      if (current !== scroller) {
        if (scroller?.isConnected) giveRoom(scroller, 0);
        scroller = current;
        if (scroller) shown?.observe(scroller, { attributes: true, attributeFilter: ['data-under-pdf'] });
      }
      if (!scroller || scroller.hasAttribute('data-under-pdf') || status.hidden || stage.hasAttribute('data-covered')) return;
      const text = readerContent(scroller);
      if (text !== content) {
        if (content) sizes?.unobserve(content);
        content = text;
        sizes?.observe(content);
      }
      const notices = noticesIn(status, stage);
      const below = Math.max(...notices.map(notice => notice.bottom)) + GAP;
      giveRoom(scroller, notices.length ? roomFor(notices, linesAbove(scroller, below)) : 0);
    };
    const fit = () => { positionControls(); fitText(); };
    // A swipe or a transition inside Sonner need not measure the article again.
    const fitToasts = () => { if (positionControls()) fitText(); };
    const enter = () => { pointing = true; };
    const leave = () => { pointing = false; fitToasts(); };
    const blur = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node && status.contains(event.relatedTarget))) fitToasts();
    };
    sizes = new ResizeObserver(fit);
    shown = new MutationObserver(fit);
    const panels = new MutationObserver(fit);
    const toasts = new MutationObserver(fitToasts);
    if (region) {
      toasts.observe(region, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-expanded', 'data-visible', 'style'] });
      region.addEventListener('transitionend', fitToasts);
    }
    const settled = (event: Event) => { if (settles(event, stage)) fit(); };
    sizes.observe(stage);
    sizes.observe(status);
    // The Follow bar comes and goes as a child of the stage; the panels and covering views are its attributes.
    panels.observe(stage, { childList: true, attributes: true, attributeFilter: ['data-notes-open', 'data-agent-open', 'data-covered', 'style'] });
    stage.addEventListener('transitionend', settled);
    stage.addEventListener('transitioncancel', settled);
    // What of a scrolling stack shows changes as it scrolls.
    status.addEventListener('scroll', fitText, { passive: true });
    status.addEventListener('pointerenter', enter);
    status.addEventListener('pointerleave', leave);
    status.addEventListener('focusout', blur);
    fit();
    return () => {
      sizes?.disconnect();
      shown?.disconnect();
      panels.disconnect();
      stage.removeEventListener('transitionend', settled);
      stage.removeEventListener('transitioncancel', settled);
      status.removeEventListener('scroll', fitText);
      status.removeEventListener('pointerenter', enter);
      status.removeEventListener('pointerleave', leave);
      status.removeEventListener('focusout', blur);
      toasts.disconnect();
      region?.removeEventListener('transitionend', fitToasts);
      status.style.removeProperty('--le-toast-room');
      if (scroller?.isConnected) giveRoom(scroller, 0);
    };
  }, [status]);
}
