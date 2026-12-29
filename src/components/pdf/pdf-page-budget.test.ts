import assert from 'node:assert/strict';
import test from 'node:test';
import { canvasSize, lookAhead, pageDetail, pagesToRelease } from './pdf-page-budget.ts';

test('a page that fits the canvas budget is drawn at the screen’s pixel ratio, capped at 2', () => {
  assert.deepEqual(canvasSize(600, 800, 2), { width: 1200, height: 1600, ratio: 2 });
  assert.deepEqual(canvasSize(390, 551, 3), { width: 780, height: 1102, ratio: 2 }, 'a 3x phone draws at 2x');
  assert.deepEqual(canvasSize(600, 800, 1), { width: 600, height: 800, ratio: 1 });
});

test('a page in a wide window keeps its size on screen and is drawn at a lower ratio, within six million pixels', () => {
  // 1400 × 1980 CSS pixels at 2x would be 11.1 million pixels.
  const { width, height, ratio } = canvasSize(1400, 1980, 2);
  assert.ok(width * height <= 6_000_000);
  assert.ok(width * height > 5_990_000, 'the budget is used, not wasted');
  assert.ok(ratio > 1.47 && ratio < 1.48);
  assert.equal(width, Math.floor(1400 * ratio));
  assert.equal(height, Math.floor(1980 * ratio));
});

test('detail translates the zoomed PDF into a canvas clipped to the scroller and the page', () => {
  const view = { left: 80, top: 40, width: 600, height: 500 };
  const page = { left: -220, top: -810, width: 2400, height: 3200 };
  const viewport = { width: 2400, height: 3200 };
  assert.deepEqual(pageDetail(view, page, viewport, 2121, 2), {
    left: 300, top: 850, width: 600, height: 500, pixelsWide: 1200, pixelsHigh: 1000, transform: [2, 0, 0, 2, -600, -1700],
  });
  const corner = pageDetail(view, { ...page, left: -2020, top: -2960 }, viewport, 2121, 2);
  assert.equal(corner?.pixelsWide, 600);
  assert.equal(corner?.pixelsHigh, 400);
  assert.equal(pageDetail(view, { ...page, top: 600 }, viewport, 2121, 2), null);
  assert.equal(pageDetail(view, page, viewport, 4800, 2), null, 'the page already has enough pixels');
  const fractional = pageDetail(view, { ...page, width: 2400.75, height: 3201 }, viewport, 2121, 2);
  assert.equal(fractional?.transform[0], 2.000625);
  assert.equal(fractional?.transform[3], 2.000625);
});

test('two visible crops on a large Retina display share six million pixels', () => {
  const view = { left: 0, top: 0, width: 2400, height: 1600 };
  const viewport = { width: 6000, height: 8000 };
  const first = pageDetail(view, { left: 0, top: -7200, ...viewport }, viewport, 2121, 2);
  const second = pageDetail(view, { left: 0, top: 810, ...viewport }, viewport, 2121, 2);
  assert.ok(first && second);
  const pixels = first.pixelsWide * first.pixelsHigh + second.pixelsWide * second.pixelsHigh;
  assert.ok(pixels <= 6_000_000 && pixels > 5_900_000);
});

test('the look-ahead is a viewport and a half, and never less than two pages', () => {
  // The editor's preview: pages 570px tall in an 800px view.
  assert.equal(lookAhead(800, 570), 1200);
  // A wide Reader: a page taller than two views.
  assert.equal(lookAhead(740, 1636), 3272);
  // A scroller with no height still reaches two pages, for when it is shown.
  assert.equal(lookAhead(0, 800), 1600);
});

const page = (number: number, distance: number | null, pixels = 6_000_000) => ({ number, distance, pixels });

test('the Mac app skips a page several screens away at high zoom, with room for a short scroll back', () => {
  const reach = lookAhead(800, 3600, true);
  assert.ok(reach >= 400 && reach < 2800);
  const pages = [page(1, 1500), page(2, 900), page(3, 0), page(4, 500)];
  assert.deepEqual(pagesToRelease(pages, reach, true), [1]);
  assert.deepEqual(pagesToRelease(pages, reach), [], 'the browser keeps its existing cache');
});

test('drawn pages that fit the cache stay, so a short scroll back finds them drawn', () => {
  assert.deepEqual(pagesToRelease([page(1, 0, 5_000_000), page(2, 1500, 5_000_000), page(3, 2500, 5_000_000)], 1600), []);
});

test('past the cache the farthest drawn pages go first, and those within the look-ahead never do', () => {
  // Eight full-budget pages, 48 million pixels: two must go for the rest to fit 36 million.
  const pages = [page(1, 0), page(2, 400), page(3, 1200), page(4, 1700), page(5, 2000), page(6, 2400), page(7, 2800), page(8, 3100)];
  assert.deepEqual(pagesToRelease(pages, 1600), [8, 7]);
  // With nothing beyond the look-ahead, nothing goes, however large.
  assert.deepEqual(pagesToRelease(pages.slice(0, 3), 100_000), []);
});

test('a drawn page further than twice the look-ahead goes, even when the cache has room', () => {
  assert.deepEqual(pagesToRelease([page(1, 0, 1_000_000), page(2, 3300, 1_000_000)], 1600), [2]);
});

test('more than ten drawn pages beyond the look-ahead are too many, however small', () => {
  const pages = Array.from({ length: 12 }, (_, index) => page(index + 1, index * 100, 500_000));
  // Pages 8 to 12 lie beyond a 600px look-ahead, all within twice it.
  assert.deepEqual(pagesToRelease(pages, 600), [12, 11]);
});

test('out of sight (a reach of 0) only the pages on screen stay; a page that cannot be placed stays', () => {
  assert.deepEqual(pagesToRelease([page(1, 0), page(2, 10), page(3, 900), page(4, null)], 0), [3, 2]);
});

test('a fast reversal across tall pages keeps just the nearby desktop drawings within budget', () => {
  const pages = [page(1, 2521), page(2, 818), page(3, 0)];
  assert.deepEqual(pagesToRelease(pages, 828, true), []);
  assert.deepEqual(pagesToRelease(pages, 828), [1], 'web cache is unchanged');
  assert.deepEqual(pagesToRelease(pages, 0, true), [1, 2], 'covered pages still release');
  assert.deepEqual(pagesToRelease([...pages, page(4, 420)], 828, true), [1], 'budget is three large drawings');
  assert.deepEqual(pagesToRelease([page(1, 3800), page(2, 808), page(3, 0)], 828, true), [1]);
  assert.deepEqual(pagesToRelease([page(10, 2521), page(20, 0)], 828, true), [10], 'a distant jump frees old pages');
});
