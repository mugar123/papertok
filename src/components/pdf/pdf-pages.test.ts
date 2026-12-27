import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadPdfPages } from '../../../tests/dom/component-modules.ts';
import { pdfLayout } from '../../../tests/dom/pdf-layout.ts';
import { createPdfZoom } from '../../hooks/use-pdf-zoom.ts';

function layout(t: TestContext) {
  const view = pdfLayout(t);
  const page = (number: number) => screen.getByRole('region', { hidden: true, name: new RegExp(`^Page ${number} of`) });
  return { ...view, page, near: (number: number) => view.near(page(number)) };
}

test('anticipating a PDF starts one local worker, without reading a paper, and releases it after use', async t => {
  const { PdfPages, preparePdfWorker, pdf, close } = await loadPdfPages();
  t.after(async () => { cleanup(); await close(); });
  desktop(t);
  const view = layout(t);
  preparePdfWorker();
  preparePdfWorker();
  assert.equal(pdf.workers.length, 1);
  assert.deepEqual(pdf.openedWith, []);
  const [worker] = pdf.workers;
  const { unmount } = render(createElement(PdfPages, { src: 'blob:paper', title: 'A paper' }));
  await waitFor(() => assert.ok(view.page(1)));
  assert.deepEqual(pdf.openedWith, [worker]);
  assert.equal(worker.destroyed, false);
  unmount();
  await waitFor(() => assert.equal(worker.destroyed, true));
});

test('leaving as a PDF resolves releases its worker even before the pages commit', async t => {
  const { PdfPages, preparePdfWorker, pdf, close } = await loadPdfPages();
  t.after(async () => { cleanup(); await close(); });
  desktop(t);
  layout(t);
  preparePdfWorker();
  const { unmount } = render(createElement(PdfPages, { src: 'blob:paper', title: 'A paper' }));
  await act(async () => {
    await new Promise(resolve => setImmediate(resolve));
    unmount();
  });
  assert.equal(pdf.openedWith.length, 1);
  assert.equal(pdf.workers[0].destroyed, true);
});

test('hovering without opening a PDF lets its worker expire and a later visit start again', async t => {
  const { preparePdfWorker, pdf, close } = await loadPdfPages();
  t.after(close);
  desktop(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  preparePdfWorker();
  const [worker] = pdf.workers;
  assert.ok(worker);
  t.mock.timers.tick(10_000);
  assert.equal(worker.destroyed, true);
  assert.deepEqual(pdf.openedWith, []);
  preparePdfWorker();
  assert.equal(pdf.workers.length, 2);
  assert.equal(pdf.workers[1].destroyed, false);
  t.mock.timers.tick(10_000);
  t.mock.timers.reset();
});

async function setup(t: TestContext) {
  const { PdfPages, pdf, close } = await loadPdfPages();
  pdf.reset();
  const view = layout(t);
  t.after(async () => { cleanup(); await close(); });
  render(createElement(PdfPages, { src: 'blob:paper', title: 'A paper' }));
  await waitFor(() => assert.ok(view.page(1)));
  view.resize(600);
  view.near(1);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  return { pdf, view };
}

function desktop(t: TestContext) {
  Object.assign(globalThis, { paperTokDesktop: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
}

const canvasOf = (page: HTMLElement) => page.querySelector('canvas')!;
const lineOf = (page: HTMLElement) => page.querySelector('.textLayer span');

test('the Mac app draws with isolated fonts and displays the finished canvas without copying its pixels', async t => {
  desktop(t);
  const { pdf, view } = await setup(t);
  const [{ canvas, fonts }] = pdf.drawings;
  // A font added to the page's document has the engine restyle and lay out everything in it.
  assert.ok(fonts && fonts !== document);
  // A canvas finds a font only in its own document.
  assert.equal(canvas?.ownerDocument, fonts);
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.ok(view.page(1).querySelector('.is-drawn')));
  assert.ok(canvasOf(view.page(1)) === canvas, 'the finished canvas is the one on screen');
  assert.equal(canvas.ownerDocument, document);
  assert.ok(canvas.closest('[aria-hidden="true"]'));
});

test('in a browser a PDF keeps its fonts and its drawings in the page\'s document', async t => {
  const { pdf } = await setup(t);
  const [{ canvas, fonts }] = pdf.drawings;
  assert.equal(fonts, document);
  assert.equal(canvas?.ownerDocument, document);
});

test('a page on screen redrawn at a new width keeps its old drawing and text until both new ones are ready', async t => {
  const { pdf, view } = await setup(t);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.equal(canvasOf(view.page(1)).width, 600));
  const oldLine = lineOf(view.page(1));

  view.resize(500);
  await waitFor(() => assert.equal(pdf.drawings.length, 2), { timeout: 1000 });
  act(() => pdf.drawings[1].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 2));
  assert.equal(canvasOf(view.page(1)).width, 600, 'the old drawing stays while the new text is laid out');
  assert.equal(lineOf(view.page(1)), oldLine);
  act(() => pdf.texts[1].finish());
  await waitFor(() => assert.equal(canvasOf(view.page(1)).width, 500));
  assert.notEqual(lineOf(view.page(1)), oldLine, 'the drawing and the text change together');
});

test('a page on screen with nothing drawn yet still shows its drawing when its text layer fails', async t => {
  const { pdf, view } = await setup(t);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].fail());
  await waitFor(() => assert.equal(canvasOf(view.page(1)).width, 600));
});

test('a page redrawn at a new width shows its new drawing without the old text when the new text layer fails', async t => {
  const { pdf, view } = await setup(t);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));

  view.resize(500);
  await waitFor(() => assert.equal(pdf.drawings.length, 2), { timeout: 1000 });
  act(() => pdf.drawings[1].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 2));
  act(() => pdf.texts[1].fail());
  await waitFor(() => assert.equal(canvasOf(view.page(1)).width, 500));
  assert.equal(lineOf(view.page(1)), null, 'the old text, laid out for the old width, is gone');
  await act(async () => {});
  assert.equal(pdf.texts.length, 2, 'the failed text layer is not tried again');
});

test('a text layer that cannot start gives its turn back to the next page\'s drawing', async t => {
  const { pdf, view } = await setup(t);
  pdf.settings.textThrows = true;
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(canvasOf(view.page(1)).width, 600));
  view.near(2);
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  assert.equal(pdf.drawings[1].page, 2);
});

test('a page on screen shows its first drawing at once, before its text layer is ready', async t => {
  const { pdf, view } = await setup(t);
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  assert.equal(canvasOf(view.page(1)).width, 600, 'the drawing does not wait for its text');
  assert.equal(canvasOf(view.page(1)).classList.contains('is-drawn'), true);
  assert.equal(lineOf(view.page(1)), null);
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));
});

test('loading lasts until a visible page is drawn, and its first draw does not wait for intersection delivery', async t => {
  const { PdfPages, pdf, close } = await loadPdfPages();
  pdf.reset();
  const view = layout(t);
  t.after(async () => { cleanup(); await close(); });
  render(createElement(PdfPages, { src: 'blob:paper', title: 'A paper' }));
  await waitFor(() => assert.ok(view.page(1)));
  assert.equal(screen.getByRole('document').getAttribute('aria-busy'), 'true');
  assert.ok(screen.getByText('Loading PDF...'));
  view.resize(600);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  assert.equal(pdf.drawings[0].page, 1);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(screen.getByRole('document').getAttribute('aria-busy'), 'false'));
  assert.equal(screen.queryByText('Loading PDF...'), null);
});

test('hiding the editor at zero width preserves its completed drawing and text on return', async t => {
  const { pdf, view } = await setup(t);
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));
  const text = lineOf(view.page(1));
  view.resize(0);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  assert.equal(canvasOf(view.page(1)).width, 600);
  view.resize(600);
  assert.equal(lineOf(view.page(1)), text);
  assert.equal(canvasOf(view.page(1)).classList.contains('is-drawn'), true);
  assert.equal(pdf.drawings.length, 1);
});

test('a short reverse scroll reuses the completed page instead of clearing it', async t => {
  const { pdf, view } = await setup(t);
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));
  view.state.scrollTop = 1700;
  view.away(view.page(1));
  assert.equal(canvasOf(view.page(1)).width, 600);
  view.state.scrollTop = 0;
  view.near(1);
  assert.equal(canvasOf(view.page(1)).classList.contains('is-drawn'), true);
  assert.equal(pdf.drawings.length, 1);
  view.state.scrollTop = 5000;
  fireEvent.scroll(screen.getByRole('document'));
  await waitFor(() => assert.equal(canvasOf(view.page(1)).width, 0));
  assert.equal(lineOf(view.page(1)), null, 'distant pages release canvas and text memory');
});

test('the Mac app skips distant pages and releases both the canvas and PDF.js images after a jump', async t => {
  desktop(t);
  const { pdf, view } = await setup(t);
  view.near(2);
  view.near(3);
  await act(async () => { pdf.drawings[0].finish(); });
  assert.equal(pdf.drawings[1]?.page, 2, 'the next page is ready to draw');
  await act(async () => { pdf.drawings[1].finish(); });
  await act(async () => { pdf.texts[0].finish(); });
  await act(async () => { pdf.texts[1].finish(); });
  assert.deepEqual(pdf.drawings.map(step => step.page), [1, 2]);
  const first = canvasOf(view.page(1));
  assert.equal(pdf.cleaned.length, 0);
  view.state.scrollTop = 2350;
  view.away(view.page(1));
  assert.equal(first.width * first.height, 0);
  assert.equal(first.isConnected, false);
  assert.equal(lineOf(view.page(1)), null);
  assert.ok(pdf.cleaned.includes(1));
  fireEvent.scroll(screen.getByRole('document'));
  await waitFor(() => assert.equal(pdf.drawings[2]?.page, 3));
});


test('a hidden preview can finish drawing before its tab becomes visible at the same size', async t => {
  const { PdfPages, pdf, close } = await loadPdfPages();
  pdf.reset();
  const view = pdfLayout(t);
  t.after(async () => { cleanup(); await close(); });
  const mounted = render(createElement('div', { style: { visibility: 'hidden' } },
    createElement(PdfPages, { src: 'blob:paper', title: 'A paper' })));
  await waitFor(() => assert.ok(mounted.container.querySelector('.pdf-page')));
  view.resize(600);
  view.near(mounted.container.querySelector('.pdf-page')!);
  await act(async () => { await Promise.resolve(); });
  mounted.container.firstElementChild!.setAttribute('style', 'visibility: visible');
  // Visibility alone need not deliver either a resize or an intersection change.
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(screen.getByRole('document').getAttribute('aria-busy'), 'false'));
});

test('a first drawing completed at zero height clears loading when height returns without another draw', async t => {
  const { pdf, view } = await setup(t);
  const root = screen.getByRole('document');
  view.resize(600, 0);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(canvasOf(view.page(1)).classList.contains('is-drawn'), true));
  const canvas = canvasOf(view.page(1));
  assert.equal(root.getAttribute('aria-busy'), 'true');
  await act(async () => { await Promise.resolve(); });
  assert.equal(pdf.texts.length, 0, 'a scroller with no height lays out no text either');
  view.resize(600, 400);
  await waitFor(() => assert.equal(root.getAttribute('aria-busy'), 'false'));
  assert.equal(screen.queryByText('Loading PDF...'), null);
  assert.equal(canvasOf(view.page(1)), canvas);
  assert.equal(pdf.drawings.length, 1, 'a visible cached drawing needs no replacement raster');
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));
});

test('a PDF first measured at zero height starts drawing when height returns without a width or intersection change', async t => {
  const { PdfPages, pdf, close } = await loadPdfPages();
  pdf.reset();
  const view = layout(t);
  view.state.height = 0;
  t.after(async () => { cleanup(); await close(); });
  render(createElement(PdfPages, { src: 'blob:published', title: 'Published version' }));
  await waitFor(() => assert.ok(view.page(1)));
  view.resize(600, 0);
  view.near(1);
  await act(async () => { await Promise.resolve(); });
  assert.equal(pdf.drawings.length, 0, 'a zero-height scroller cannot start raster work');
  view.resize(600, 400);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  assert.equal(pdf.drawings[0].page, 1);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(screen.getByRole('document').getAttribute('aria-busy'), 'false'));
  assert.equal(canvasOf(view.page(1)).classList.contains('is-drawn'), true);
  assert.equal(screen.queryByText('Loading PDF...'), null);
});

test('returning to a cached drawing clears loading even when both pages finished offscreen', async t => {
  const { pdf, view } = await setup(t);
  const root = screen.getByRole('document');
  view.near(2);
  view.state.scrollTop = 810;
  fireEvent.scroll(root);
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  view.state.scrollTop = 0;
  fireEvent.scroll(root);
  await act(async () => { pdf.drawings[1].finish(); });
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 2));
  act(() => pdf.texts[1].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1)) && lineOf(view.page(2))));
  assert.equal(canvasOf(view.page(1)).classList.contains('is-drawn'), true);
  await waitFor(() => assert.equal(root.getAttribute('aria-busy'), 'false'));
  assert.equal(screen.queryByText('Loading PDF...'), null);
});

test('scrolling to a new page puts it ahead of an earlier prefetch waiting to draw', async t => {
  const { pdf, view } = await setup(t);
  view.near(2);
  view.near(3);
  assert.equal(pdf.drawings.length, 1, 'nearby pages share one raster permit');
  view.state.scrollTop = 1620;
  fireEvent.scroll(screen.getByRole('document'));
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  assert.equal(pdf.drawings[1].page, 3, 'the page now visible draws before page 2');
});

test('a drawn page lays out its text only after the next page coming on screen is drawn', async t => {
  const { pdf, view } = await setup(t);
  view.near(2);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  assert.equal(pdf.drawings[1].page, 2);
  assert.equal(pdf.texts.length, 0, 'page 1 is on screen, but its text waits for page 2’s drawing');
  act(() => pdf.drawings[1].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  assert.equal(pdf.texts[0].page, 1);
});

test('paused pages start no drawing and keep only the drawing on screen, and draw again when shown', async t => {
  const { PdfPages, pdf, close } = await loadPdfPages();
  pdf.reset();
  const view = layout(t);
  t.after(async () => { cleanup(); await close(); });
  const pages = (paused: boolean) => createElement(PdfPages, { src: 'blob:paper', title: 'A paper', paused });
  const { rerender } = render(pages(false));
  await waitFor(() => assert.ok(view.page(1)));
  view.resize(600);
  view.near(1);
  view.near(2);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  act(() => pdf.drawings[1].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  assert.equal(pdf.texts[0].page, 1);
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));
  const laid = pdf.texts.length;

  rerender(pages(true));
  await waitFor(() => assert.equal(canvasOf(view.page(2)).width, 0));
  assert.equal(canvasOf(view.page(1)).classList.contains('is-drawn'), true, 'the page on screen is there on the way back');
  assert.ok(lineOf(view.page(1)));
  view.near(3);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(pdf.drawings.length, 2, 'nothing is drawn out of sight');
  assert.equal(pdf.texts.length, laid, 'nor laid out');

  rerender(pages(false));
  await waitFor(() => assert.equal(pdf.drawings.length, 3));
  assert.equal(pdf.drawings[2].page, 2, 'shown again, the page nearest the screen is drawn first');
});

test('a new document is drawn over the pages on view, which keep their place and their drawing until it is ready', async t => {
  const { PdfPages, pdf, close } = await loadPdfPages();
  pdf.reset();
  const view = layout(t);
  t.after(async () => { cleanup(); await close(); });
  const { rerender } = render(createElement(PdfPages, { src: 'blob:first', title: 'Built PDF' }));
  await waitFor(() => assert.ok(view.page(1)));
  view.resize(600);
  view.near(1);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));
  const scroller = screen.getByRole('document');
  const page = view.page(1);
  const oldLine = lineOf(page);
  scroller.scrollTop = 137;

  rerender(createElement(PdfPages, { src: 'blob:second', title: 'Built PDF' }));
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  assert.equal(screen.getByRole('document'), scroller);
  assert.equal(view.page(1), page, 'the same page, not a new one at the top');
  assert.equal(scroller.scrollTop, 137);
  assert.equal(scroller.getAttribute('aria-busy'), 'false', 'no loading over the pages on view');
  act(() => pdf.drawings[1].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 2));
  assert.equal(lineOf(page), oldLine, 'the old drawing and text stay until both new ones are ready');
  assert.equal(canvasOf(page).classList.contains('is-drawn'), true);
  act(() => pdf.texts[1].finish());
  await waitFor(() => assert.notEqual(lineOf(page), oldLine));
});

/** Pages under the Reader's zoom, which opens at `factor`, laid out 600px wide with the first page near. */
async function zoomed(t: TestContext, factor = 1, count?: number) {
  const { PdfPages, pdf, close } = await loadPdfPages();
  pdf.reset();
  if (count) pdf.settings.pages = count;
  const view = layout(t);
  if (factor !== 1) window.localStorage.setItem('papertok_reader_pdf_zoom', String(factor));
  const zoom = createPdfZoom('reader');
  t.after(async () => { cleanup(); window.localStorage.clear(); await close(); });
  const pages = (paused: boolean, src = 'blob:paper') => createElement(PdfPages, { src, title: 'A paper', zoom, paused });
  const { rerender } = render(pages(false));
  await waitFor(() => assert.ok(view.page(1)));
  view.resize(600);
  view.near(1);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  const scroller = screen.getByRole('document');
  return { pdf, view, zoom, scroller, pause: (paused: boolean) => rerender(pages(paused)), replace: (src: string) => rerender(pages(false, src)) };
}

const widthOf = (page: HTMLElement) => page.getBoundingClientRect().width;

test('resizing Chat keeps the same point on the visible PDF and the one under Text or another page', async t => {
  desktop(t);
  const { scroller, view, pause } = await zoomed(t, 1, 8);
  Object.defineProperty(scroller, 'clientHeight', { get: () => 600 });
  scroller.getBoundingClientRect = () => new window.DOMRect(0, 0, view.state.width, 600);
  for (let i = 0; i < 8; i++) {
    const page = view.page(i + 1);
    page.getBoundingClientRect = () => {
      const height = page.offsetWidth * 4 / 3;
      return new window.DOMRect(0, i * (height + 10) - scroller.scrollTop, page.offsetWidth, height);
    };
  }
  view.resize(600);
  scroller.scrollTop = 2530; // Halfway down page 4, with three fixed 10px gaps above it.
  fireEvent.scroll(scroller);
  view.resize(450);
  assert.equal(scroller.scrollTop, 1830);
  pause(true);
  view.resize(300);
  assert.equal(scroller.scrollTop, 1130);
  pause(false);
  view.resize(600);
  assert.equal(scroller.scrollTop, 2530);
});

async function pannedPdf(t: TestContext) {
  desktop(t);
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
  t.after(() => { Reflect.deleteProperty(window, 'devicePixelRatio'); });
  const reader = await zoomed(t, 4);
  const { pdf, view, scroller } = reader;
  const page = view.page(1);
  scroller.getBoundingClientRect = () => new window.DOMRect(80, 40, view.state.width, 500);
  page.getBoundingClientRect = () => new window.DOMRect(80 - scroller.scrollLeft, 40 - scroller.scrollTop, page.offsetWidth, page.offsetWidth * 4 / 3);
  scroller.scrollLeft = 300;
  scroller.scrollTop = 850;
  fireEvent.scroll(scroller);
  await act(async () => { pdf.drawings[0].finish(); });
  await act(async () => { pdf.texts[0].finish(); });
  return { ...reader, page };
}

test('a settled Mac zoom sharpens just the visible area without replacing the page or its selectable text', async t => {
  const { pdf, page, scroller, zoom } = await pannedPdf(t);
  const base = canvasOf(page);
  const line = lineOf(page);
  assert.ok(line);
  const selection = window.getSelection()!;
  selection.selectAllChildren(line);
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  const detail = pdf.drawings[1].canvas!;
  assert.equal(detail.ownerDocument, pdf.drawings[0].fonts);
  assert.equal(detail.width, 1200);
  assert.equal(detail.height, 1000);
  assert.equal(detail.isConnected, false, 'the previous bitmap stays on screen during rendering');
  await act(async () => { pdf.drawings[1].finish(); });
  assert.ok(detail.closest('[aria-hidden="true"]'));
  assert.equal(detail.style.left, '300px');
  assert.equal(detail.style.top, '850px');
  assert.equal(detail.style.width, '600px');
  assert.equal(detail.style.height, '500px');
  assert.equal(canvasOf(page), base);
  assert.equal(lineOf(page), line);
  assert.equal(selection.toString(), line.textContent);
  assert.equal(pdf.texts.length, 1);
  scroller.scrollLeft += 50;
  fireEvent.scroll(scroller);
  assert.equal(detail.width * detail.height, 0);
  assert.equal(detail.isConnected, false);
  assert.equal(canvasOf(page), base);
  assert.equal(lineOf(page), line);
  assert.equal(selection.toString(), line.textContent);
  for (let i = 0; i < 10; i++) fireEvent.scroll(scroller);
  assert.equal(pdf.drawings.length, 2);
  await waitFor(() => assert.equal(pdf.drawings.length, 3));
  const pending = pdf.drawings[2].canvas!;
  act(() => { zoom.fit(); });
  assert.equal(pending.width * pending.height, 0, 'a gesture releases unfinished detail before it settles');
  act(() => { zoom.flush(); });
  await waitFor(() => assert.equal(pdf.drawings[3]?.canvas?.width, 1200));
  await act(async () => { pdf.drawings[3].finish(); });
  await act(async () => { pdf.texts[1].finish(); });
  assert.equal(page.querySelectorAll('canvas').length, 1);
  assert.equal(canvasOf(page), pdf.drawings[3].canvas);
});

test('a zoomed PDF releases detail while covered, backgrounded or replaced, and keeps the base on failure', async t => {
  const { pdf, page, scroller, pause, replace } = await pannedPdf(t);
  const base = canvasOf(page);
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  pause(true);
  assert.equal(pdf.drawings[1].canvas!.width, 0);
  assert.equal(canvasOf(page), base);
  pause(false);
  await waitFor(() => assert.equal(pdf.drawings.length, 3));
  await act(async () => { pdf.drawings[2].finish(); });
  const tab = scroller.parentElement!;
  await act(async () => { tab.setAttribute('inert', ''); });
  assert.equal(pdf.drawings[2].canvas!.width, 0, 'a retained Editor tab can hide without a resize');
  await act(async () => { tab.removeAttribute('inert'); });
  await waitFor(() => assert.equal(pdf.drawings.length, 4));
  const visibility = (hidden: boolean) => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
    document.dispatchEvent(new window.Event('visibilitychange'));
  };
  t.after(() => { Reflect.deleteProperty(document, 'hidden'); });
  visibility(true);
  assert.equal(pdf.drawings[3].canvas!.width, 0);
  visibility(false);
  await waitFor(() => assert.equal(pdf.drawings.length, 5));
  await act(async () => { pdf.drawings[4].fail(); });
  assert.equal(pdf.drawings[4].canvas!.width, 0);
  assert.equal(canvasOf(page), base);
  assert.ok(lineOf(page));
  fireEvent.scroll(scroller);
  await waitFor(() => assert.equal(pdf.drawings.length, 6));
  replace('blob:next');
  assert.equal(pdf.drawings[5].canvas!.width, 0);
  await waitFor(() => assert.equal(pdf.drawings.length, 7));
  assert.equal(canvasOf(page), base, 'the previous build stays in place');
  await act(async () => { pdf.drawings[6].finish(); });
  await act(async () => { pdf.texts[1].finish(); });
  assert.equal(canvasOf(page), pdf.drawings[6].canvas);
  await waitFor(() => assert.equal(pdf.drawings.length, 8));
  await act(async () => { pdf.drawings[7].finish(); });
  assert.ok(page.contains(pdf.drawings[7].canvas!));
  assert.equal(base.width, 0);
});

test('fitting a wide Mac window keeps the capped bitmap and drops zoom detail', async t => {
  const { pdf, view, page, zoom, scroller } = await pannedPdf(t);
  const base = canvasOf(page);
  view.resize(1400, 500);
  await waitFor(() => assert.equal(pdf.texts.length, 2));
  await act(async () => { pdf.texts[1].finish(); });
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  await act(async () => { pdf.drawings[1].finish(); });
  assert.ok(page.contains(pdf.drawings[1].canvas!));
  act(() => { zoom.fit(); zoom.flush(); });
  assert.equal(pdf.drawings[1].canvas!.width, 0);
  await waitFor(() => assert.equal(pdf.texts.length, 3));
  await act(async () => { pdf.texts[2].finish(); });
  scroller.scrollLeft = 0;
  fireEvent.scroll(scroller);
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  assert.equal(widthOf(page), 1400);
  assert.equal(canvasOf(page), base);
  assert.equal(pdf.drawings.length, 2, '100% on a Retina display needs no extra canvas');
});

test('at a page break the Mac PDF sharpens both visible strips one at a time', async t => {
  const { pdf, view, page, scroller } = await pannedPdf(t);
  const second = view.page(2);
  second.getBoundingClientRect = () => new window.DOMRect(-220, 290, 2400, 3200);
  scroller.scrollTop = 2960;
  fireEvent.scroll(scroller);
  view.near(2);
  await waitFor(() => assert.equal(pdf.drawings[1]?.page, 2));
  await act(async () => { pdf.drawings[1].finish(); });
  await act(async () => { pdf.texts[1].finish(); });
  await waitFor(() => assert.equal(pdf.drawings.length, 3));
  assert.equal(pdf.drawings[2].canvas!.height, 480);
  await act(async () => { pdf.drawings[2].finish(); });
  assert.ok(page.contains(pdf.drawings[2].canvas!));
  assert.equal(pdf.drawings[3].canvas!.height, 500);
  await act(async () => { pdf.drawings[3].finish(); });
  assert.ok(second.contains(pdf.drawings[3].canvas!));
  fireEvent.scroll(scroller);
  assert.equal(pdf.drawings[2].canvas!.width + pdf.drawings[3].canvas!.width, 0);
});

test('hiding a Mac PDF frees the unfinished raster and resumes on the visible page', async t => {
  desktop(t);
  const { pdf, view, pause } = await zoomed(t);
  const pending = pdf.drawings[0].canvas!;
  pause(true);
  assert.equal(pending.width * pending.height, 0);
  assert.deepEqual(pdf.cleaned, [1]);
  view.near(2);
  await act(async () => {});
  assert.equal(pdf.drawings.length, 1);
  pause(false);
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  assert.equal(pdf.drawings[1].page, 1);
  await act(async () => { pdf.drawings[1].finish(); });
  assert.ok(canvasOf(view.page(1)) === pdf.drawings[1].canvas);
});

test('zoom near the end of a long PDF keeps the pointer on its page without measuring every earlier page', async t => {
  desktop(t);
  const { zoom, scroller } = await zoomed(t, 1, 120);
  const sheet = scroller.querySelector<HTMLElement>('.pdf-pages-sheet')!;
  let measurements = 0;
  for (const [index, node] of [...sheet.children].entries()) {
    node.getBoundingClientRect = () => {
      measurements += 1;
      const height = sheet.offsetWidth * 4 / 3;
      return new window.DOMRect(0, index * (height + 10) - scroller.scrollTop, sheet.offsetWidth, height);
    };
  }
  scroller.scrollTop = 118 * 810;
  act(() => { zoom.set(2, { x: 100, y: 200 }); });
  assert.equal(scroller.scrollTop, 118 * 1610 + 200);
  assert.equal(scroller.scrollLeft, 100);
  assert.ok(measurements < 20, `measured ${measurements} pages to find the zoom anchor`);
  act(() => { zoom.flush(); });
});

test('after a Mac zoom, the old canvas is freed when the replacement and its text are ready', async t => {
  desktop(t);
  const { pdf, view, zoom } = await zoomed(t);
  await act(async () => { pdf.drawings[0].finish(); });
  await act(async () => { pdf.texts[0].finish(); });
  const first = canvasOf(view.page(1));
  const line = lineOf(view.page(1));
  await act(async () => { zoom.set(2); zoom.flush(); });
  await waitFor(() => assert.equal(pdf.drawings.length, 2));
  await act(async () => { pdf.drawings[1].finish(); });
  assert.equal(first.width, 600);
  assert.ok(first.isConnected);
  assert.equal(lineOf(view.page(1)), line);
  await act(async () => { pdf.texts[1].finish(); });
  assert.ok(canvasOf(view.page(1)) === pdf.drawings[1].canvas);
  assert.equal(canvasOf(view.page(1)).width, 1200);
  assert.equal(first.width * first.height, 0);
  assert.equal(first.isConnected, false);
  assert.notEqual(lineOf(view.page(1)), line);
});

test('zooming between two sizes at the Mac pixel limit reuses the drawing and lays out selectable text again', async t => {
  desktop(t);
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
  t.after(() => { Reflect.deleteProperty(window, 'devicePixelRatio'); });
  const { pdf, view, zoom } = await zoomed(t, 4);
  await act(async () => { pdf.drawings[0].finish(); });
  await act(async () => { pdf.texts[0].finish(); });
  const page = view.page(1);
  const canvas = canvasOf(page);
  const line = lineOf(page);
  await act(async () => { zoom.set(3); zoom.flush(); });
  assert.equal(pdf.drawings.length, 1);
  assert.equal(pdf.texts.length, 2);
  await act(async () => { pdf.texts[1].finish(); });
  assert.ok(canvasOf(page) === canvas && canvas.width > 0);
  assert.equal(widthOf(page), 1800);
  assert.notEqual(lineOf(page), line);
  assert.equal(page.style.getPropertyValue('--total-scale-factor'), '3');
});

test('at 400% a page is four times the fitted width on screen, and its drawing stays within the canvas budget', async t => {
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
  t.after(() => { Reflect.deleteProperty(window, 'devicePixelRatio'); });
  const { pdf, view } = await zoomed(t, 4);
  const { canvas } = pdf.drawings[0];
  assert.ok(canvas, 'the drawing is made on a canvas');
  // 2400 × 3200 CSS pixels at 2x would be 30.7 million pixels.
  assert.ok(canvas.width * canvas.height <= 6_000_000, 'within six million pixels');
  assert.ok(Math.abs(canvas.height / canvas.width - 800 / 600) < 0.01, 'the whole page, at a lower pixel ratio');
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.ok(canvasOf(view.page(1)).classList.contains('is-drawn')));
  assert.equal(widthOf(view.page(1)), 2400, 'on screen the page is four times the 600px that fit');
  assert.equal(view.page(1).style.getPropertyValue('--total-scale-factor'), '4', 'and its text is laid out for that size');
});

test('a pinch stretches the pages and their text at once, and draws them again once it stops', async t => {
  const { pdf, view, zoom, scroller } = await zoomed(t);
  act(() => pdf.drawings[0].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  act(() => pdf.texts[0].finish());
  await waitFor(() => assert.ok(lineOf(view.page(1))));
  const text = view.page(1).querySelector<HTMLElement>('.textLayer')!;
  const pinch = (type: string, scale: number) => act(() => {
    scroller.dispatchEvent(Object.assign(new window.Event(type, { cancelable: true }), { scale, clientX: 300, clientY: 300 }));
  });

  pinch('gesturestart', 1);
  pinch('gesturechange', 1.5);
  pinch('gesturechange', 2);
  assert.equal(widthOf(view.page(1)), 1200, 'the page follows the fingers');
  assert.equal(text.style.transform, 'scale(2)', 'and its selectable text stays over the stretched drawing');
  assert.equal(pdf.drawings.length, 1, 'nothing is drawn while the fingers move');
  pinch('gestureend', 2);

  await waitFor(() => assert.equal(pdf.drawings.length, 2), { timeout: 1000 });
  assert.equal(zoom.settled(), 2);
  act(() => pdf.drawings[1].finish());
  await waitFor(() => assert.equal(pdf.texts.length, 2));
  assert.equal(canvasOf(view.page(1)).width, 600, 'the stretched drawing stays until the new one has its text');
  act(() => pdf.texts[1].finish());
  await waitFor(() => assert.equal(canvasOf(view.page(1)).width, 1200));
  assert.equal(text.style.transform, '', 'the new text is laid out at the new size');
});

test('⌘ with the wheel zooms the pages on view; a plain wheel and a paused PDF do not', async t => {
  const { view, zoom, scroller, pause } = await zoomed(t);
  const wheel = (init: WheelEventInit) => act(() => { scroller.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -100, cancelable: true, ...init })); });

  wheel({});
  assert.equal(zoom.factor(), 1, 'a plain wheel scrolls');
  wheel({ metaKey: true });
  assert.ok(zoom.factor() > 1);
  act(() => { zoom.fit(); });

  pause(true);
  wheel({ metaKey: true });
  assert.equal(zoom.factor(), 1, 'out of sight the PDF takes no zoom of its own');
  act(() => { zoom.set(2); });
  assert.equal(widthOf(view.page(1)), 600, 'nor follows one made elsewhere');
  pause(false);
  assert.equal(widthOf(view.page(1)), 1200, 'until it is shown again');
});
