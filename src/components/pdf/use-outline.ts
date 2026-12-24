import { isDesktop } from '../../services/desktop.ts';
import { readerContent } from './reader-content.ts';
import type { FullText } from '../../utils/full-text.ts';
import { useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useScrollFrame } from './use-scroll-frame.ts';
import { plainText } from '../../utils/full-text.ts';
import { anchor, landOn } from './article-places.ts';

export type OutlineItem = { target: string; depth: number; title: string; label?: string };
/** The section being read, for the outline's own readers to follow (`useOutlineIndex`). */
export type OutlineActive = { get: () => number; subscribe: (listener: () => void) => () => void };
export type Outline = { items: OutlineItem[]; active: OutlineActive; goTo: (id: string) => void };

function outlineActive() {
  let index = -1;
  const listeners = new Set<() => void>();
  return {
    get: () => index,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next: number) {
      if (next === index) return;
      index = next;
      for (const listener of listeners) listener();
    },
  };
}

/** The index of the section being read, for the rail and the dock's Contents. */
export function useOutlineIndex(outline: Outline) {
  return useSyncExternalStore(outline.active.subscribe, outline.active.get);
}

// Sections, subsections and subsubsections; a paragraph's own title
// ("Encoder:") is part of the text, not of its outline.
function outlineOf(doc: FullText, withAbstract: boolean): OutlineItem[] {
  const sections = doc.body.flatMap(block => (block.t === 'heading' && block.id && block.level <= 4
    ? [{ target: anchor(block.id, doc), depth: Math.max(block.level, 2) - 2, title: plainText(block.children).trim(), label: block.label }]
    : []));
  return [
    ...(withAbstract && doc.abstract.length > 0 ? [{ target: anchor('abstract-title', doc), depth: 0, title: 'Abstract' }] : []),
    ...sections,
    ...(doc.notes.length > 0 ? [{ target: anchor('notes-title', doc), depth: 0, title: 'Notes' }] : []),
    ...(doc.references.length > 0 ? [{ target: anchor('references-title', doc), depth: 0, title: 'References' }] : []),
  ];
}

// The section being read is the last whose heading has passed a quarter of the way down.
// A text still mounting in parts (reader-document.tsx) is `filled` later: its headings are found
// again then, and going to one first mounts the rest (`fill`).
export function useOutline(doc: FullText | null | undefined, scroll: HTMLElement | null, withAbstract: boolean, filled = true, fill?: () => void): Outline {
  const items = useMemo(() => (doc ? outlineOf(doc, withAbstract) : []), [doc, withAbstract]);
  return useOutlineActive(items, scroll, filled, fill);
}

/** Paragraphs outside the viewport have an estimated height until the
 * browser lays them out. Travel a fraction of the remaining distance to
 * the live heading each frame, so a long jump never aims past the paper. */
function moveToSection(scroll: HTMLElement, heading: HTMLElement) {
  const margin = parseFloat(getComputedStyle(heading).scrollMarginTop) || 0;
  const destination = () => {
    const y = heading.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    return Math.max(0, Math.min(y - margin, scroll.scrollHeight - scroll.clientHeight));
  };
  const instant = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (instant) {
    // At an instant landing there are no intervening frames for Chromium
    // to lay out the blocks near the target. Resolve that small window
    // before measuring the destination, especially for short end sections.
    const nearby: Element[] = [];
    const limit = Math.ceil(scroll.clientHeight / 32);
    for (const edge of ['nextElementSibling', 'previousElementSibling'] as const) {
      let node = heading[edge];
      for (let i = 0; node && i < limit; i++, node = node[edge]) {
        if (node.matches('.ft-p, .ft-list, .ft-equation, .ft-figure')) nearby.push(node);
      }
    }
    for (const node of nearby) node.setAttribute('data-outline-near', '');
    requestAnimationFrame(() => {
      for (const node of nearby) node.removeAttribute('data-outline-near');
    });
  }
  const landing = { heading, destination, frame: 0 };
  const target = destination();
  const distance = Math.abs(scroll.scrollTop - target);
  if (distance <= 1 || instant) {
    scroll.scrollTo({ top: target, behavior: 'instant' });
    landOn(heading, 'start', false);
    return landing;
  }

  // Contents closes now. Keep focus in the visible viewport until the
  // heading arrives, so an interruption never strands it offscreen.
  if (!scroll.hasAttribute('tabindex')) scroll.tabIndex = -1;
  scroll.focus({ preventScroll: true });
  const screens = distance / Math.max(1, scroll.clientHeight);
  const duration = Math.min(1300, 240 + 135 * Math.sqrt(screens));
  let elapsed = 0;
  let previous = performance.now();
  let progress = 0;
  const step = (now: number) => {
    landing.frame = 0;
    if (scroll.ownerDocument.activeElement !== scroll || !scroll.contains(heading) ||
      !scroll.clientHeight || scroll.closest('[inert], [hidden]')) return;
    elapsed += Math.max(0, Math.min(34, now - previous));
    previous = now;
    const next = (1 - Math.cos(Math.PI * Math.min(1, elapsed / duration))) / 2;
    const share = (next - progress) / (1 - progress);
    progress = next;
    const top = scroll.scrollTop + (destination() - scroll.scrollTop) * share;
    scroll.scrollTo({ top, behavior: 'instant' });
    if (progress < 1) landing.frame = requestAnimationFrame(step);
    else landOn(heading, 'start', false);
  };
  landing.frame = requestAnimationFrame(step);
  return landing;
}

export function useOutlineActive(items: OutlineItem[], scroll: HTMLElement | null, filled = true, fill?: () => void): Outline {
  // Kept outside the viewer's state, for the outline's readers alone: as state, each section a scroll
  // crossed rendered the whole viewer again, panels included, on a frame of that scroll.
  const [active] = useState(outlineActive);
  const headings = useRef<{ element: HTMLElement; index: number }[]>([]);
  // Several headings can share the last scroll position. Keep the one
  // chosen in Contents until the reader moves on, including during travel.
  const landing = useRef<ReturnType<typeof moveToSection> | null>(null);
  const update = () => {
    if (!scroll) return;
    const jump = landing.current;
    if (jump && scroll.contains(jump.heading)) {
      if (jump.frame || Math.abs(scroll.scrollTop - jump.destination()) <= 1) return;
      landing.current = null;
    }
    const line = scroll.getBoundingClientRect().top + scroll.clientHeight / 4;
    // Headings follow reading order; only the boundary around the current section needs measuring.
    let low = 0;
    let high = headings.current.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (headings.current[middle].element.getBoundingClientRect().top <= line) low = middle + 1;
      else high = middle;
    }
    // The title and byline belong to the first section in the desktop rail.
    // Short final sections may never reach the reading line before the scroll stops.
    const desk = isDesktop();
    const end = desk && filled && scroll.scrollTop > 0 && scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop <= 1;
    const index = end ? headings.current.length - 1 : desk ? Math.max(0, low - 1) : low - 1;
    active.set(headings.current[index]?.index ?? -1);
  };
  useScrollFrame(items.length > 0 ? scroll : null, update);
  const settle = useEffectEvent(update);
  useEffect(() => {
    if (!scroll || !isDesktop()) return;
    const interrupt = (event: Event) => {
      if (!landing.current?.frame) return;
      if (event instanceof KeyboardEvent && !['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' ', 'Enter', 'Tab', 'Escape'].includes(event.key)) return;
      cancelAnimationFrame(landing.current.frame);
      landing.current = null;
      settle();
    };
    // Notes, the chat and the tab switcher are siblings of the article.
    // Yield to a new destination before the control starts its own scroll.
    const gestures = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    const doc = scroll.ownerDocument;
    for (const gesture of gestures) doc.addEventListener(gesture, interrupt, { capture: true, passive: true });
    return () => {
      for (const gesture of gestures) doc.removeEventListener(gesture, interrupt, true);
      if (landing.current) cancelAnimationFrame(landing.current.frame);
      landing.current = null;
    };
  }, [scroll, items]);
  useEffect(() => {
    const elements = new Map(Array.from(scroll ? readerContent(scroll).querySelectorAll<HTMLElement>('[id]') : [], element => [element.id, element]));
    headings.current = items.flatMap((item, index) => {
      const element = elements.get(item.target);
      return element ? [{ element, index }] : [];
    });
    if (!scroll || items.length === 0) {
      active.set(-1);
      return;
    }
    const frame = requestAnimationFrame(settle);
    // Images, font loading and resizing the panels can move the reading line
    // without firing a scroll event.
    const observer = isDesktop() && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(settle) : null;
    observer?.observe(scroll);
    const article = readerContent(scroll).querySelector('.ft-article, .rd-doc');
    if (article) observer?.observe(article);
    return () => { observer?.disconnect(); cancelAnimationFrame(frame); headings.current = []; };
  }, [scroll, items, active, filled]);
  return useMemo(() => ({
    items, active,
    goTo(id: string) {
      fill?.();
      const heading = scroll && readerContent(scroll).querySelector<HTMLElement>(`#${CSS.escape(id)}`);
      if (!heading || !scroll) return;
      const index = items.findIndex(item => item.target === id);
      if (!isDesktop() || index < 0 || !scroll.scrollTo) { landOn(heading, 'start'); return; }
      if (landing.current) cancelAnimationFrame(landing.current.frame);
      active.set(index);
      landing.current = moveToSection(scroll, heading);
    },
  }), [items, active, scroll, fill]);
}
