import { figurePageQuery } from './figure-pdf-page.ts';

type Text = { str: string; width: number; height: number; transform: number[] };
type Viewport = { scale: number; rotation: number; convertToViewportPoint(x: number, y: number): number[] };

/**
 * The caller has already verified the full caption and page. Crop only an
 * isolated drawing at the top of its column. The first caption line sets
 * the column bounds. A second caption, prose, or ink across any edge leaves
 * the whole page visible.
 */
export function figureCrop(canvas: HTMLCanvasElement, items: (Text | { type: string })[], viewport: Viewport, label: string, caption: string, pageNumber: number) {
  const query = figurePageQuery(caption, label);
  if (!query || viewport.rotation !== 0 || query.runs[0].length < 12) return null;
  const text = items.filter((item): item is Text => 'str' in item && !!item.str.trim());
  const tag = new RegExp(`^fig(?:ure)?[.]?\\s*${query.figure}(?![a-z0-9])`, 'i');
  const matches = text.filter(item => tag.test(item.str.trim()));
  if (matches.length !== 1) return null;
  const start = matches[0];
  const point = (item: Text) => viewport.convertToViewportPoint(item.transform[4], item.transform[5]);
  const [left, baseline] = point(start);
  const em = start.height * viewport.scale;
  if (!(em >= 4 && start.transform[1] === 0 && start.transform[2] === 0)) return null;
  let right = left;
  let line = '';
  for (const item of text.slice(text.indexOf(start))) {
    const [x, y] = point(item);
    if (Math.abs(y - baseline) > em / 3 || x < left || x > right + 2 * em) break;
    right = Math.max(right, x + item.width * viewport.scale);
    line += item.str;
  }
  const first = line.trim().replace(tag, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  if (!first.startsWith(query.runs[0].slice(0, 12)) || right - left < canvas.width * 0.3) return null;
  const x = Math.floor(left - em * 0.6);
  const width = Math.ceil(right + em * 0.6) - x;
  const end = Math.floor(baseline - em);
  if (x < 0 || x + width > canvas.width || end <= 0 || end >= canvas.height) return null;
  // A short centered caption can sit below several separated panels. Require
  // a page-wide caption or an outer column next to a column of body text.
  const full = left < canvas.width * 0.22 && right > canvas.width * 0.78;
  const onLeft = left < canvas.width * 0.22 && right <= canvas.width * 0.51;
  const onRight = left >= canvas.width * 0.49 && right > canvas.width * 0.78;
  if (!full && !onLeft && !onRight) return null;
  let oppositeProse = false;
  let top = 0;
  for (const item of text) {
    const [a, b] = point(item);
    if (b >= end) continue;
    if (a + item.width * viewport.scale <= x || a >= x + width) {
      if (item.str.trim().split(/\s+/).length >= 5 && item.width * viewport.scale > canvas.width / 4
        && ((onLeft && a > x + width) || (onRight && a < x))) oppositeProse = true;
      continue;
    }
    if (b < canvas.height * 0.1 && item.str.trim() === String(pageNumber) && (a < left + em || a + item.width * viewport.scale > right - em)) {
      top = Math.max(top, Math.ceil(b + em / 2));
    } else if (item.str.trim().split(/\s+/).length >= 5 || /^(?:fig(?:ure)?|table)\.?\s*\d/i.test(item.str)) return null;
  }
  if ((!full && !oppositeProse) || end - top < 6 * em) return null;
  const scanFrom = onRight ? x : 0;
  const scanWidth = (onLeft ? x + width : canvas.width) - scanFrom;
  const pixels = canvas.getContext('2d')?.getImageData(scanFrom, top, scanWidth, end - top).data;
  if (!pixels) return null;
  let firstRow = end;
  let lastRow = top;
  let drawnRows = 0;
  const border = Math.ceil(em / 3);
  for (let row = top; row < end; row++) {
    for (let col = 0; col < scanWidth; col++) {
      const i = ((row - top) * scanWidth + col) * 4;
      if (pixels[i + 3] < 16 || Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) >= 248) continue;
      if (scanFrom + col < x + border || scanFrom + col >= x + width - border || row < top + border || row >= end - border) return null;
      if (row !== lastRow) drawnRows++;
      firstRow = Math.min(firstRow, row);
      lastRow = row;
    }
  }
  if (end - lastRow > 3 * em || drawnRows < 4 * em || drawnRows < (lastRow - firstRow) * 0.5) return null;
  const y = firstRow - border;
  return { x, y, width, height: lastRow + border + 1 - y };
}
