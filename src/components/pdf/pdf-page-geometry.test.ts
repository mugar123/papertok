import '../../../tests/dom/dom-environment.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { measurePdf, preservePdfPage, zoomOrigin } from './pdf-page-geometry.ts';

function documentView() {
  const view = document.createElement('div');
  const sheet = view.appendChild(document.createElement('div'));
  sheet.className = 'pdf-pages-sheet';
  const size = { width: 900, left: 224, height: 728 };
  Object.defineProperties(view, {
    clientWidth: { get: () => size.width },
    clientHeight: { get: () => size.height },
  });
  view.getBoundingClientRect = () => new window.DOMRect(size.left, 52, size.width, size.height);
  const height = () => size.width * 1.4;
  const pageTop = (index: number) => 52 - view.scrollTop + 8 + index * (height() + 8);
  sheet.getBoundingClientRect = () => new window.DOMRect(size.left, pageTop(0), size.width, 8 * (height() + 8));
  Object.defineProperty(sheet, 'offsetWidth', { get: () => size.width });
  for (let i = 0; i < 8; i++) {
    const page = sheet.appendChild(document.createElement('div'));
    page.getBoundingClientRect = () => new window.DOMRect(size.left, pageTop(i), size.width, height());
  }
  const text = sheet.children[2].appendChild(document.createElement('div'));
  text.className = 'textLayer';
  text.dataset.laidWidth = '900';
  return { view, sheet, text, size, readingPoint: () => (52 + size.height / 2 - pageTop(2)) / height() };
}

test('an agent panel keeps the same point on the third PDF page and scales its selection layer', () => {
  const { view, text, size, readingPoint } = documentView();
  view.scrollTop = 2910;
  const before = readingPoint();
  const open = measurePdf(view);
  Object.assign(size, { width: 500, left: 624 });
  const fit = open?.restore();
  assert.ok(fit);
  assert.ok(Math.abs(readingPoint() - before) < 0.001);
  assert.equal(view.scrollLeft, 0);
  const scale = Number(text.style.transform.match(/^scale\(([\d.]+)\)$/)?.[1]);
  assert.ok(Math.abs(900 * scale - 500) < 0.001, 'the 900px selection layer covers the 500px page');
  assert.ok(Math.abs(fit.scaleY - 1.8) < 0.001);
  const close = measurePdf(view);
  Object.assign(size, { width: 900, left: 224 });
  close?.restore();
  assert.equal(text.style.transform, '');
  assert.ok(Math.abs(view.scrollTop - 2910) < 0.5);
});

test('the first page stays at the top and a new document ignores a pending panel change', () => {
  const { view, sheet, size } = documentView();
  const move = measurePdf(view);
  size.width = 1200;
  move?.restore();
  assert.equal(view.scrollTop, 0);
  const former = measurePdf(view);
  sheet.replaceChildren();
  view.scrollTop = 114;
  assert.equal(former?.restore(), undefined);
  assert.equal(view.scrollTop, 114);
});

test('a preview keeps the chosen line when it moves below the source and comes back alongside it', () => {
  const { view, size, readingPoint } = documentView();
  const preview = preservePdfPage(view);
  view.scrollTop = 2910;
  view.dispatchEvent(new window.Event('scroll'));
  const line = readingPoint();
  Object.assign(size, { width: 500, height: 184, left: 624 });
  // Scroll anchoring in the browser can run before ResizeObserver sees the new column.
  view.scrollTop = 1779;
  view.dispatchEvent(new window.Event('scroll'));
  preview.resize();
  assert.ok(Math.abs(readingPoint() - line) < 0.001);
  Object.assign(size, { width: 900, height: 728, left: 224 });
  preview.resize();
  assert.ok(Math.abs(view.scrollTop - 2910) < 0.5);
  preview.stop();
});

test('dragging Chat one pixel at a time keeps the reading line across rounded scroll events and a manual scroll', () => {
  const { view, size, readingPoint } = documentView();
  let top = 2910;
  Object.defineProperty(view, 'scrollTop', { get: () => top, set: (y: number) => { top = Math.round(y); } });
  const preview = preservePdfPage(view);
  const drag = (steps: number) => {
    const line = readingPoint();
    for (let i = 0; i < Math.abs(steps); i++) {
      size.width += Math.sign(steps);
      preview.resize();
      view.dispatchEvent(new window.Event('scroll'));
      assert.ok(Math.abs(readingPoint() - line) * size.width * 1.4 <= 0.501);
    }
  };
  drag(-142);
  view.scrollTop += 128;
  view.dispatchEvent(new window.Event('scroll'));
  drag(85);
  preview.stop();
});

test('a pinch holds its page point across rounded scroll offsets, until the reader pans', () => {
  const page = document.createElement('div');
  const origin = zoomOrigin();
  const point = { x: 246, y: 460 };
  const scroll = { left: 0, top: 260 };
  let width = 404;
  page.getBoundingClientRect = () => new window.DOMRect(-scroll.left, -scroll.top, width, width * 1.3);
  const position = () => [(point.x + scroll.left) / width, (point.y + scroll.top) / (width * 1.3)];
  const pinch = (nextWidth: number, anchor: number[]) => {
    const rect = page.getBoundingClientRect();
    width = nextWidth;
    const next = origin(point, { node: page, rect }, scroll);
    scroll.left = Math.round(next.left);
    scroll.top = Math.round(next.top);
    const [x, y] = position();
    assert.ok(Math.abs(x - anchor[0]) * width <= 0.501);
    assert.ok(Math.abs(y - anchor[1]) * width * 1.3 <= 0.501);
  };
  const before = position();
  for (let step = 1; step <= 14; step++) pinch(404 * Math.exp(step * 0.072), before);
  scroll.top += 75;
  scroll.left += 38;
  const panned = position();
  for (let step = 13; step >= 2; step--) pinch(404 * Math.exp(step * 0.072), panned);
});

test('exposing the horizontal scrollbar during zoom does not reset a pointer anchor', () => {
  const { view, size } = documentView();
  Object.defineProperty(view, 'offsetHeight', { value: size.height });
  view.scrollTop = 2410;
  const preview = preservePdfPage(view);
  size.height -= 10;
  view.scrollTop = 2750;
  preview.resize();
  assert.equal(view.scrollTop, 2750);
  preview.stop();
});
