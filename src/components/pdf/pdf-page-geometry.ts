import { pdfZoomScroll, type PdfZoomAnchor } from '../../hooks/use-pdf-zoom.ts';

/**
 * A text layer laid out for a page `data-laid-width` CSS pixels wide, scaled to the page's layout
 * width now (`shown`, never a measure taken through an ancestor's transform): while a zoom
 * stretches the drawing under it, the selectable text stays over its letters until both are drawn
 * again at the new size. Layout widths are whole pixels, so a pixel's difference is no zoom.
 */
export function fitText(text: HTMLElement, shown: number) {
  const laid = Number(text.dataset.laidWidth);
  if (!(laid > 0) || !(shown > 0)) return;
  text.style.transform = Math.abs(shown - laid) < 1 ? '' : `scale(${shown / laid})`;
}

/** The page at `y` (client coordinates), or the one nearest it: the page a zoom keeps in place. */
export function pageAt(sheet: HTMLElement, y: number) {
  let nearest: { node: Element; rect: DOMRect; distance: number } | null = null;
  const pages = sheet.children;
  let low = 0;
  let high = pages.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const node = pages[middle];
    const rect = node.getBoundingClientRect();
    const distance = Math.max(rect.top - y, y - rect.bottom, 0);
    if (!nearest || distance < nearest.distance || (distance === nearest.distance && rect.top < nearest.rect.top)) {
      nearest = { node, rect, distance };
    }
    if (distance === 0) break;
    if (rect.top > y) high = middle - 1;
    else low = middle + 1;
  }
  return nearest;
}

/** Scroll offsets round to a device pixel. Keep the original page coordinate
 * across a pinch so those fractions do not add up, including on a reversal.
 * A pan, resize, different pointer or page starts a fresh measurement. */
export function zoomOrigin() {
  let last: {
    node: Element; point: NonNullable<PdfZoomAnchor>; rect: DOMRect;
    width: number; height: number; left: number; top: number;
  } | undefined;
  return (point: NonNullable<PdfZoomAnchor>, page: { node: Element; rect: DOMRect }, scroll: { left: number; top: number }) => {
    const { node, rect } = page;
    const start = last?.node === node && last.point.x === point.x && last.point.y === point.y
      && rect.width === last.width && rect.height === last.height
      && Math.abs(rect.left - last.left) < 0.6 && Math.abs(rect.top - last.top) < 0.6
      ? last.rect : rect;
    const after = node.getBoundingClientRect();
    const next = pdfZoomScroll(point, start, after, scroll);
    last = {
      node, point, rect: start, width: after.width, height: after.height,
      left: after.left + scroll.left - next.left, top: after.top + scroll.top - next.top,
    };
    return next;
  };
}

/** Keep a page-relative point when the view changes size. The distance between pages
 * is fixed, so scaling scrollTop would drift further with every page. */
export function measurePdf(view: HTMLElement) {
  const sheet = view.querySelector<HTMLElement>('.pdf-pages-sheet');
  if (!sheet) return;
  const before = view.getBoundingClientRect();
  const centre = { x: before.left + before.width / 2, y: before.top + before.height / 2 };
  const page = pageAt(sheet, centre.y);
  if (!page?.rect.width || !page.rect.height) return;
  const atTop = view.scrollTop < 1;
  const restore = () => {
    if (!view.contains(page.node)) return;
    const after = view.getBoundingClientRect();
    if (!after.width || !after.height) return;
    const box = page.node.getBoundingClientRect();
    const x = centre.x - after.left - after.width / 2;
    const y = centre.y - after.top - after.height / 2;
    const scroll = pdfZoomScroll(centre, page.rect, box, { left: view.scrollLeft, top: view.scrollTop });
    view.scrollLeft = scroll.left + x;
    view.scrollTop = atTop ? 0 : scroll.top + y;
    const drawn = page.node.getBoundingClientRect();
    if (!drawn.width || !drawn.height) return;
    const origin = drawn.top - sheet.getBoundingClientRect().top;
    const width = sheet.offsetWidth;
    for (const text of sheet.querySelectorAll<HTMLElement>('.textLayer[data-laid-width]')) fitText(text, width);
    return {
      scaleX: page.rect.width / drawn.width, scaleY: page.rect.height / drawn.height,
      top: page.rect.top - drawn.top, origin,
    };
  };
  return { sheet, restore };
}

/** Resizing a panel also resizes retained PDFs and the editor preview. A scroll
 * at the new size can be browser anchoring before ResizeObserver has run. */
export function preservePdfPage(view: HTMLElement) {
  let width = view.clientWidth;
  // Zoom can expose the horizontal scrollbar. Only resize around the
  // centre when the panel itself resized, or it overrides the pinch.
  const panelHeight = () => view.offsetHeight || view.clientHeight;
  let height = panelHeight();
  let anchor = measurePdf(view);
  // A slow drag can deliver a scroll event for every pixel of panel width.
  // Keep the original page coordinate until the reader actually scrolls.
  let restored: { top: number; left: number } | undefined;
  const remember = () => {
    if (width === view.clientWidth && height === panelHeight() && width && height) {
      if (restored && view.scrollTop === restored.top && view.scrollLeft === restored.left) return;
      restored = undefined;
      anchor = measurePdf(view);
    }
  };
  view.addEventListener('scroll', remember, { passive: true });
  return {
    resize() {
      if (!view.clientWidth || !view.clientHeight) return;
      if (width !== view.clientWidth || height !== panelHeight()) {
        width = view.clientWidth;
        height = panelHeight();
        restored = anchor?.restore() ? { top: view.scrollTop, left: view.scrollLeft } : undefined;
      }
      remember();
    },
    stop() { view.removeEventListener('scroll', remember); },
  };
}
