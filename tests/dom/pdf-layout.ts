import type { TestContext } from 'node:test';
import { act } from '@testing-library/react';

/**
 * A browser's layout for PDF pages (pdf-pages.tsx), which jsdom does not lay out: every page
 * scroller is a 600px-tall view at the top, it and its pages (one under another, 800px tall, 10px
 * apart) at the width the test sets, and the observers fire, for the page as their entry's target,
 * when the test says. Page 1 alone crosses the view. As in a browser, an observer that starts on a
 * page already near the screen is told so: React can put pages in the document before it runs the
 * effects that observe them.
 */
export function pdfLayout(t: TestContext) {
  const state = { width: 600, height: 600, scrollTop: 0 };
  const intersections: { node: Element; callback: IntersectionObserverCallback; observer: object; notified: boolean }[] = [];
  const nearby = new Set<Element>();
  const resizes: ResizeObserverCallback[] = [];
  const saved = { io: globalThis.IntersectionObserver, ro: globalThis.ResizeObserver };
  const deliver = (node: Element, isIntersecting: boolean, to = intersections.filter(item => item.node === node)) => {
    for (const entry of to) {
      entry.notified = true;
      entry.callback([{ isIntersecting, target: node } as IntersectionObserverEntry], {} as IntersectionObserver);
    }
  };
  const stopObserving = (observer: object, node?: Element) => {
    for (let index = intersections.length - 1; index >= 0; index -= 1) {
      if (intersections[index].observer === observer && (!node || intersections[index].node === node)) intersections.splice(index, 1);
    }
  };
  Object.assign(globalThis, {
    IntersectionObserver: class {
      readonly callback: IntersectionObserverCallback;
      constructor(callback: IntersectionObserverCallback) { this.callback = callback; }
      observe(node: Element) {
        const entry = { node, callback: this.callback, observer: this, notified: false };
        intersections.push(entry);
        if (nearby.has(node)) {
          queueMicrotask(() => { if (!entry.notified && nearby.has(node) && intersections.includes(entry)) deliver(node, true, [entry]); });
        }
      }
      disconnect() { stopObserving(this); }
      unobserve(node: Element) { stopObserving(this, node); }
      takeRecords() { return []; }
    },
    ResizeObserver: class {
      constructor(callback: ResizeObserverCallback) { resizes.push(callback); }
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  });
  const proto = window.HTMLElement.prototype;
  const clientWidth = Object.getOwnPropertyDescriptor(proto, 'clientWidth');
  const offsetWidth = Object.getOwnPropertyDescriptor(proto, 'offsetWidth');
  const rect = proto.getBoundingClientRect;
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get() { return (this as HTMLElement).matches('.pdf-pages, .pdf-page') ? state.width : 0; } });
  // The pages' column is as wide as its zoom makes it (pdf-pages.tsx), and so is each page.
  const columnWidth = (sheet: Element | null) => state.width * (parseFloat((sheet as HTMLElement | null)?.style.width ?? '') || 100) / 100;
  Object.defineProperty(proto, 'offsetWidth', { configurable: true, get() {
    const node = this as HTMLElement;
    if (node.matches('.pdf-pages-sheet')) return columnWidth(node);
    return node.matches('.pdf-page') ? columnWidth(node.parentElement) : 0;
  } });
  proto.getBoundingClientRect = function (this: HTMLElement) {
    if (this.classList.contains('pdf-pages')) return { top: 0, bottom: state.height } as DOMRect;
    if (this.classList.contains('pdf-pages-sheet')) return { top: 0, bottom: 0, left: 0, width: columnWidth(this) } as DOMRect;
    if (this.classList.contains('pdf-page')) {
      const index = [...(this.parentElement?.querySelectorAll('.pdf-page') ?? [])].indexOf(this);
      return { top: index * 810 - state.scrollTop, bottom: index * 810 + 800 - state.scrollTop, left: 0, width: columnWidth(this.parentElement) } as DOMRect;
    }
    return { top: 0, bottom: 0 } as DOMRect;
  };
  t.after(() => {
    intersections.length = 0;
    nearby.clear();
    Object.assign(globalThis, { IntersectionObserver: saved.io, ResizeObserver: saved.ro });
    if (clientWidth) Object.defineProperty(proto, 'clientWidth', clientWidth);
    if (offsetWidth) Object.defineProperty(proto, 'offsetWidth', offsetWidth);
    proto.getBoundingClientRect = rect;
  });
  return {
    state,
    /** The page comes near the screen: its observers see it. */
    near: (node: Element) => act(() => {
      nearby.add(node);
      deliver(node, true);
    }),
    away: (node: Element) => act(() => {
      nearby.delete(node);
      deliver(node, false);
    }),
    /** Every page scroller is laid out at `width`: their observers see it. */
    resize: (width: number, height = state.height) => act(() => {
      state.width = width;
      state.height = height;
      for (const callback of [...resizes]) callback([], {} as ResizeObserver);
    }),
  };
}
