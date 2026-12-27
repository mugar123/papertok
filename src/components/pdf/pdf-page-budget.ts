/**
 * How much of a PDF's drawing pdf-pages.tsx keeps: the pixels of one page's canvas, how far ahead
 * pages are drawn, and which drawn pages are let go. Canvases cost memory in proportion to their
 * pixels: WebKit stops drawing canvases once their total passes its limit, and iOS Safari closes a
 * page that holds a few hundred MB of them.
 */

/**
 * The device pixels of one page's canvas, whatever its width on screen (24 MB as RGBA). A page in
 * a wide Mac window at 2x would take 8 to 18 million; above this budget the page is drawn at a
 * lower pixel ratio, never smaller on screen.
 */
export const CANVAS_PIXEL_BUDGET = 6_000_000;
/** A 3x phone gains little legibility over 2x for half again the memory. */
const MAX_PIXEL_RATIO = 2;

/** The canvas for a page of `cssWidth` × `cssHeight` CSS pixels, and the ratio it is drawn at. */
export function canvasSize(cssWidth: number, cssHeight: number, devicePixelRatio: number) {
  const area = cssWidth * cssHeight;
  const ratio = Math.min(devicePixelRatio || 1, MAX_PIXEL_RATIO, area > 0 ? Math.sqrt(CANVAS_PIXEL_BUDGET / area) : MAX_PIXEL_RATIO);
  return { width: Math.floor(cssWidth * ratio), height: Math.floor(cssHeight * ratio), ratio };
}

type Box = Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>;

/** Visible pages share one extra canvas budget. Their crops never overlap in the scroller. */
export function pageDetail(view: Box, page: Box, viewport: Pick<Box, 'width' | 'height'>, bitmapWidth: number, devicePixelRatio: number) {
  const { ratio } = canvasSize(view.width, view.height, devicePixelRatio);
  if (Math.floor(page.width * ratio) <= bitmapWidth) return null;
  const left = Math.max(0, view.left - page.left);
  const top = Math.max(0, view.top - page.top);
  const width = Math.min(page.width, view.left + view.width - page.left) - left;
  const height = Math.min(page.height, view.top + view.height - page.top) - top;
  const pixelsWide = Math.floor(width * ratio);
  const pixelsHigh = Math.floor(height * ratio);
  if (!(pixelsWide > 0 && pixelsHigh > 0)) return null;
  // CSS can give the page a fractional width. Map the PDF viewport onto that exact box.
  const x = pixelsWide / width;
  const y = pixelsHigh / height;
  const transform = [x * page.width / viewport.width, 0, 0, y * page.height / viewport.height, -left * x, -top * y];
  return { left, top, width, height, pixelsWide, pixelsHigh, transform };
}

/**
 * The Mac app draws at most one page or one viewport ahead. At 400% the next page can be
 * several screens away. Touch browsers keep their longer lead for momentum scrolling.
 */
export function lookAhead(viewportHeight: number, pageHeight: number, desktop = false) {
  if (desktop) return Math.max(0, Math.min(viewportHeight, pageHeight));
  return Math.max(0, viewportHeight * 1.5, pageHeight * 2);
}

const CACHE_PAGE_LIMIT = 10;

/**
 * The drawn pages to let go. Pages within `reach` of the visible part stay: they are the ones about
 * to be read, and letting them go would draw them again at once. Beyond it, the farthest go first,
 * and nearby ones stay while the drawings fit the cache. When a zoomed page is several screens
 * tall, the desktop can keep up to two already drawn neighbours for a quick scroll back. This
 * neither starts extra draws nor increases the pixel budget. A page of unknown distance (`null`, a scroller with no height) is
 * kept. A reach of 0 keeps only the pages on screen.
 */
export function pagesToRelease(pages: readonly { number: number; pixels: number; distance: number | null }[], reach: number, desktop = false) {
  const budget = CANVAS_PIXEL_BUDGET * (desktop ? 3 : 6);
  let pixels = pages.reduce((sum, page) => sum + page.pixels, 0);
  let count = pages.length;
  const released: number[] = [];
  const beyond = pages
    .filter((page): page is typeof page & { distance: number } => page.distance !== null && page.distance > reach)
    .sort((a, b) => b.distance - a.distance);
  for (const page of beyond) {
    const neighbour = desktop && count <= 3 && page.distance <= reach * 4
      && pages.some(other => other.distance === 0 && Math.abs(other.number - page.number) <= 2);
    if ((page.distance <= reach * 2 || neighbour) && pixels <= budget && count <= CACHE_PAGE_LIMIT) continue;
    released.push(page.number);
    pixels -= page.pixels;
    count -= 1;
  }
  return released;
}
