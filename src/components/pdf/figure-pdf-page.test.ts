import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadFigurePdfPage } from '../../../tests/dom/component-modules.ts';
import { pdfLayout } from '../../../tests/dom/pdf-layout.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';

const sourceUrl = 'https://arxiv.org/html/2611.37168v1';
const caption = 'A Taxonomy of Representative Studies Across Seven Milestones.';
const label = 'Figure 2';
const localSourceUrl = 'blob:https://tauri.localhost/734570b9-b653-49fb-9a7f-d89219f2311f';

const response = () => new Response('%PDF-1.7\nbody', { headers: { 'content-type': 'application/pdf' } });

test('local figures wait until near the reader and keep a completed canvas when scrolled away', async () => {
  const originalFetch = globalThis.fetch;
  const originalObserver = globalThis.IntersectionObserver;
  const originalTimer = window.setTimeout;
  const requested: string[] = [];
  const observed = new Map<Element, { callback: IntersectionObserverCallback; observer: IntersectionObserver }>();
  const roots: (Element | Document | null | undefined)[] = [];
  let timeouts = 0;
  globalThis.fetch = async input => { requested.push(String(input)); return response(); };
  globalThis.IntersectionObserver = class extends originalObserver {
    private callback: IntersectionObserverCallback;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      super(callback, options);
      this.callback = callback;
      roots.push(options?.root);
    }
    observe(target: Element) { observed.set(target, { callback: this.callback, observer: this }); }
    disconnect() { for (const [target, watched] of observed) if (watched.observer === this) observed.delete(target); }
  };
  Object.defineProperty(window, 'setTimeout', { configurable: true, value: (handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
    if (timeout === 20_000) timeouts += 1;
    return originalTimer(handler, timeout, ...args);
  } });
  const { pdf, Page, close } = await loadFigurePdfPage();
  pdf.documentOptions.numPages = 1;
  try {
    const view = render(createElement('div', { className: 'ft-scroll' }, Array.from({ length: 10 }, (_, index) => createElement(Page, {
      key: index, sourceUrl: `${localSourceUrl}-${index}`, caption: `Measured curve ${index}`, label: `Figure ${index + 1}`,
      width: 800, height: 300, localAsset: true,
    }))));
    assert.deepEqual(requested, [], 'Offscreen figures must not compete with the document transition.');
    assert.equal(pdf.state.started, 0);
    assert.equal(timeouts, 0, 'Waiting below the viewport must not consume the load timeout.');
    assert.equal(observed.size, 10);
    assert.ok(roots.every(root => root === view.container.firstElementChild));
    const first = observed.entries().next().value;
    assert.ok(first);
    const [target, { callback, observer }] = first;
    const rect = target.getBoundingClientRect();
    const entry = { target, time: 0, boundingClientRect: rect, rootBounds: rect, intersectionRect: rect, intersectionRatio: 0, isIntersecting: false };
    await act(async () => callback([entry], observer));
    assert.equal(requested.length, 0);
    await act(async () => callback([{ ...entry, intersectionRatio: 1, isIntersecting: true }], observer));
    await waitFor(() => assert.equal(pdf.state.started, 1));
    assert.deepEqual(requested, [`${localSourceUrl}-0`]);
    assert.equal(timeouts, 1);
    await act(async () => pdf.openDocument());
    await waitFor(() => assert.equal(pdf.state.rendering, 1));
    await act(async () => pdf.finishDrawing());
    const canvas = screen.getByRole('img', { name: 'Figure 1: Measured curve 0' });
    assert.equal(canvas.hasAttribute('hidden'), false);
    assert.equal(observed.has(target), false);
    await act(async () => callback([entry], observer));
    assert.equal(screen.getByRole('img', { name: 'Figure 1: Measured curve 0' }), canvas);
    assert.equal(pdf.state.started, 1);
    view.unmount();
    assert.equal(observed.size, 0);
    assert.equal(requested.length, 1, 'Closing the document must not start its remaining figures.');
  } finally {
    cleanup(); globalThis.fetch = originalFetch; globalThis.IntersectionObserver = originalObserver;
    Object.defineProperty(window, 'setTimeout', { configurable: true, value: originalTimer });
    await close();
  }
});

test('an explicitly requested original PDF recovery starts immediately inside the reader', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => response();
  const { pdf, Page, close } = await loadFigurePdfPage();
  try {
    render(createElement('div', { className: 'ft-scroll' }, createElement(Page, { sourceUrl, caption, label })));
    await waitFor(() => assert.equal(pdf.state.started, 1));
  } finally { cleanup(); globalThis.fetch = originalFetch; await close(); }
});

test('a distant Mac figure releases the canvas only after its lossless image loads, without another download', async t => {
  const { pdf, Page, close } = await loadFigurePdfPage();
  const layout = pdfLayout(t);
  Object.assign(globalThis, { paperTokDesktop: {} });
  t.after(async () => { cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
  const requests = t.mock.method(globalThis, 'fetch', async () => response());
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ drawImage() {} }));
  const png = new Blob(['rendered page'], { type: 'image/png' });
  const encode = t.mock.method(window.HTMLCanvasElement.prototype, 'toBlob', (done: BlobCallback, type = 'image/png') => {
    assert.equal(type, 'image/png');
    done(png);
  });
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  const view = render(createElement('div', { className: 'ft-scroll' }, createElement(Page, { sourceUrl, caption, label })));
  await waitFor(() => assert.equal(pdf.state.started, 1));
  await act(async () => pdf.openDocument());
  await waitFor(() => assert.equal(pdf.state.rendering, 1));
  await act(async () => pdf.finishDrawing());
  const name = `Original PDF page 2 containing ${label}: ${caption}`;
  const canvas = screen.getByRole<HTMLCanvasElement>('img', { name });
  assert.ok(canvas.width > 0);
  layout.near(canvas);
  assert.equal(encode.mock.callCount(), 0);
  layout.away(canvas);
  const image = view.container.querySelector<HTMLImageElement>('img[src]');
  assert.ok(image);
  const url = image.src;
  assert.equal(encode.mock.calls[0].this, canvas);
  assert.equal(screen.getByRole('img', { name }), canvas);
  assert.ok(canvas.width > 0);
  fireEvent.load(image);
  assert.equal(screen.getByRole('img', { name }), image);
  assert.deepEqual([canvas.width, canvas.height], [0, 0]);
  layout.near(canvas);
  assert.equal(screen.getByRole('img', { name }), image);
  assert.equal(requests.mock.callCount(), 1);
  assert.equal(pdf.state.started, 1);
  assert.equal(revoke.mock.callCount(), 0);
  view.unmount();
  assert.deepEqual(revoke.mock.calls.map(call => call.arguments[0]), [url]);
});

test('a failed image keeps the Mac drawing and closing the figure discards a pending export', async t => {
  const { pdf, Page, close } = await loadFigurePdfPage();
  const layout = pdfLayout(t);
  Object.assign(globalThis, { paperTokDesktop: {} });
  t.after(async () => { cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
  t.mock.method(globalThis, 'fetch', async () => response());
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ drawImage() {} }));
  const pending: BlobCallback[] = [];
  t.mock.method(window.HTMLCanvasElement.prototype, 'toBlob', (done: BlobCallback) => { pending.push(done); });
  const create = t.mock.method(URL, 'createObjectURL');
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  const png = new Blob(['rendered page'], { type: 'image/png' });
  for (const attempt of [0, 1]) {
    const view = render(createElement('div', { className: 'ft-scroll' }, createElement(Page, { sourceUrl, caption, label })));
    await waitFor(() => assert.equal(pdf.state.started, attempt + 1));
    await act(async () => pdf.openDocument());
    await waitFor(() => assert.equal(pdf.state.rendering, attempt + 1));
    await act(async () => pdf.finishDrawing());
    const canvas = screen.getByRole<HTMLCanvasElement>('img', { name: /Original PDF page 2/ });
    layout.away(canvas);
    const finish = pending[attempt];
    if (attempt === 0) {
      finish(png);
      const image = view.container.querySelector<HTMLImageElement>('img[src]');
      assert.ok(image);
      const url = image.src;
      fireEvent.error(image);
      assert.deepEqual(revoke.mock.calls.map(call => call.arguments[0]), [url]);
      assert.equal(screen.getByRole('img'), canvas);
      assert.ok(canvas.width > 0);
      view.unmount();
    } else {
      view.unmount();
      finish(png);
    }
  }
  assert.equal(create.mock.callCount(), 1);
  assert.equal(revoke.mock.callCount(), 1);
});

test('marks a figure recovered only after its verified PDF page finishes drawing', async () => {
  const original = globalThis.fetch;
  let request: RequestInit | undefined;
  let requested = '';
  globalThis.fetch = async (input, options) => { requested = String(input); request = options; return response(); };
  const { pdf, Page, close } = await loadFigurePdfPage();
  let recovered = 0;
  try {
    const view = render(createElement(Page, { sourceUrl, caption, label, onRecovered: () => { recovered += 1; } }));
    await waitFor(() => assert.equal(pdf.state.started, 1));
    assert.equal(requested, 'https://arxiv.org/pdf/2611.37168v1');
    assert.equal(request?.redirect, 'error');
    assert.equal(request?.credentials, 'omit');
    assert.equal(request?.referrerPolicy, 'no-referrer');
    await act(async () => pdf.openDocument());
    await waitFor(() => assert.equal(pdf.state.rendering, 1));
    assert.equal(recovered, 0);
    assert.equal(view.container.querySelector('canvas')?.hidden, true);
    await act(async () => pdf.finishDrawing());
    await screen.findByText('Original PDF, page 2.');
    assert.equal(recovered, 1);
    const canvas = view.container.querySelector('canvas');
    assert.ok(canvas);
    assert.equal(canvas.hidden, false);
    assert.ok(canvas.width * canvas.height <= 4_000_000);
    view.unmount();
    assert.equal(canvas.width, 0);
    assert.equal(pdf.state.destroyed, 1);
  } finally { cleanup(); globalThis.fetch = original; await close(); }
});

test('a missing image can show its original page, close in place and cancel a second lookup', async t => {
  const { loadArticle, pdf, close: dispose } = await loadFigurePdfPage();
  const original = globalThis.fetch;
  t.after(async () => { cleanup(); globalThis.fetch = original; await dispose(); });
  const { Article, LanguageContext } = await loadArticle();
  globalThis.fetch = async () => response();
  render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, {
      paper: paperLegacyAdapter({ id: '2611.37168', title: 'Methods', abstract: '' }),
      doc: { source: 'arxiv', sourceUrl, abstract: [], references: [], notes: [], conversionErrors: 0,
        body: [{ t: 'figure', label, images: [], caption: [{ t: 'text', text: caption }] }] },
    })));
  const toggle = screen.getByRole('button', { name: 'Show PDF page' });
  const originalPdf = () => screen.getByRole('link', { name: /Open original PDF/ }).getAttribute('href');
  toggle.focus();
  fireEvent.click(toggle);
  assert.equal(originalPdf(), 'https://arxiv.org/pdf/2611.37168v1');
  await waitFor(() => assert.equal(pdf.state.started, 1));
  await act(async () => pdf.openDocument());
  await waitFor(() => assert.equal(pdf.state.rendering, 1));
  await act(async () => pdf.finishDrawing());
  assert.equal(originalPdf(), 'https://arxiv.org/pdf/2611.37168v1#page=2');
  const canvas = screen.getByRole('img', { name: /Original PDF page 2/ });
  const close = screen.getByRole('button', { name: 'Close PDF page' });
  assert.equal(document.activeElement, close);
  fireEvent.click(close);
  assert.equal(canvas.isConnected, false);
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Show PDF page' }));
  assert.equal(originalPdf(), 'https://arxiv.org/pdf/2611.37168v1');
  fireEvent.click(toggle);
  await waitFor(() => assert.equal(pdf.state.started, 2));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Close PDF page' }), { key: 'Escape' });
  assert.equal(pdf.state.destroyed, 2);
  assert.equal(document.activeElement, toggle);
  assert.ok(screen.getByText('Figure 2 isn’t in the text version.'));
});

for (const localAsset of [false, true]) {
  const source = { sourceUrl: localAsset ? localSourceUrl : sourceUrl, localAsset };

  test(`${localAsset ? 'local figure' : 'original PDF'} unmount aborts a pending fetch and ignores a late response`, async () => {
    const original = globalThis.fetch;
    let signal: AbortSignal | undefined | null;
    let resolve: (value: Response) => void = () => {};
    globalThis.fetch = (_input, options) => { signal = options?.signal; return new Promise<Response>(done => { resolve = done; }); };
    const { pdf, Page, close } = await loadFigurePdfPage();
    let recovered = 0;
    try {
      const view = render(createElement(Page, { ...source, caption, label, onRecovered: () => { recovered += 1; } }));
      assert.ok(signal);
      view.unmount();
      assert.equal(signal.aborted, true);
      await act(async () => resolve(response()));
      assert.equal(pdf.state.started, 0);
      assert.equal(recovered, 0);
    } finally { cleanup(); globalThis.fetch = original; await close(); }
  });

  test(`${localAsset ? 'local figure' : 'original PDF'} timeout destroys a stalled PDF task without recovery`, async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => response();
    const { pdf, Page, close } = await loadFigurePdfPage();
    const originalTimer = window.setTimeout;
    let expire: (() => void) | null = null;
    Object.defineProperty(window, 'setTimeout', { configurable: true, value: (handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 20_000 && typeof handler === 'function') { expire = () => handler(...args); return 123456; }
      return originalTimer(handler, timeout, ...args);
    } });
    let recovered = 0;
    try {
      const view = render(createElement(Page, { ...source, caption, label, onRecovered: () => { recovered += 1; } }));
      await waitFor(() => assert.equal(pdf.state.started, 1));
      assert.ok(expire);
      await act(async () => expire?.());
      await screen.findByText('The PDF preview took too long to load.');
      assert.equal(pdf.state.destroyed, 1);
      assert.equal(recovered, 0);
      view.unmount();
      assert.equal(pdf.state.destroyed, 1);
    } finally { cleanup(); Object.defineProperty(window, 'setTimeout', { configurable: true, value: originalTimer }); globalThis.fetch = originalFetch; await close(); }
  });

  test(`${localAsset ? 'local figure' : 'original PDF'} unmount cancels drawing and ignores its eventual completion`, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => response();
    const { pdf, Page, close } = await loadFigurePdfPage();
    if (localAsset) pdf.documentOptions.numPages = 1;
    let recovered = 0;
    try {
      const view = render(createElement(Page, { ...source, caption, label, onRecovered: () => { recovered += 1; } }));
      await waitFor(() => assert.equal(pdf.state.started, 1));
      await act(async () => pdf.openDocument());
      await waitFor(() => assert.equal(pdf.state.rendering, 1));
      view.unmount();
      await act(async () => pdf.finishDrawing());
      assert.equal(pdf.state.cancelled, 1);
      assert.equal(pdf.state.destroyed, 1);
      assert.equal(recovered, 0);
    } finally { cleanup(); globalThis.fetch = original; await close(); }
  });
}

test('a local single-page figure reserves its known aspect and renders without caption matching', async () => {
  const original = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async input => { requested.push(String(input)); return response(); };
  const { pdf, Page, close } = await loadFigurePdfPage();
  Object.assign(pdf.documentOptions, { numPages: 1, width: 800, height: 300 });
  let recovered = 0;
  try {
    const view = render(createElement(Page, { sourceUrl: localSourceUrl, caption: 'Measured curve', label: 'Overview', width: 800, height: 300, localAsset: true, onRecovered: () => { recovered += 1; } }));
    assert.ok(screen.getByText('Loading figure…'));
    const frame = view.container.querySelector<HTMLElement>('.ft-pdf-figure-preview');
    assert.equal(frame?.style.aspectRatio, '800 / 300');
    assert.equal(view.container.firstElementChild?.getAttribute('aria-busy'), 'true');
    await waitFor(() => assert.equal(pdf.state.started, 1));
    assert.deepEqual(requested, [localSourceUrl]);
    await act(async () => pdf.openDocument());
    await waitFor(() => assert.equal(pdf.state.rendering, 1));
    assert.deepEqual(pdf.state.pages, [1]);
    assert.equal(pdf.state.textReads, 0);
    assert.equal(screen.queryByRole('img'), null);
    assert.equal(recovered, 0);
    await act(async () => pdf.finishDrawing());
    const canvas = screen.getByRole('img', { name: 'Overview: Measured curve' });
    assert.equal(canvas.hasAttribute('hidden'), false);
    assert.equal(view.container.firstElementChild?.getAttribute('aria-busy'), 'false');
    assert.equal(frame?.style.aspectRatio, '800 / 300');
    assert.equal(screen.queryByRole('link'), null);
    assert.equal(screen.queryByText(/Original PDF/), null);
    assert.equal(recovered, 1);
    assert.equal(pdf.state.destroyed, 1);
  } finally { cleanup(); globalThis.fetch = original; await close(); }
});

for (const app of [true, false]) {
  test(app
    ? 'in the Mac app a PDF figure loads its fonts, and is drawn with them, in a document that is not the page\'s'
    : 'in a browser a PDF figure keeps its fonts and its drawing in the page\'s document', async t => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => response();
    if (app) Object.assign(globalThis, { paperTokDesktop: {} });
    const { pdf, Page, close } = await loadFigurePdfPage();
    t.after(async () => { cleanup(); globalThis.fetch = original; Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
    pdf.documentOptions.numPages = 1;
    // Each copy between canvases: where it was drawn, from what, and the width that still had.
    const copies: { onto: HTMLCanvasElement; from: unknown; width: number }[] = [];
    t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', function (this: HTMLCanvasElement) {
      return { drawImage: (from: HTMLCanvasElement) => { copies.push({ onto: this, from, width: from.width }); } };
    });
    render(createElement(Page, { sourceUrl: localSourceUrl, caption: 'Measured curve', label: 'Overview', localAsset: true }));
    await waitFor(() => assert.equal(pdf.state.started, 1));
    await act(async () => pdf.openDocument());
    await waitFor(() => assert.equal(pdf.state.rendering, 1));
    const [{ canvas, fonts }] = pdf.state.drawings;
    const { width, height } = canvas;
    assert.ok(width > 0 && height > 0);
    // A font added to the page's document has the engine restyle and lay out everything in it.
    assert.ok(fonts);
    assert.equal(fonts !== document, app);
    // A canvas finds a font only in its own document.
    assert.equal(canvas.ownerDocument, fonts);
    await act(async () => pdf.finishDrawing());
    const shown = screen.getByRole<HTMLCanvasElement>('img', { name: 'Overview: Measured curve' });
    assert.equal(shown.ownerDocument, document);
    assert.deepEqual([shown.width, shown.height], [width, height]);
    assert.equal(canvas === shown, !app);
    // The drawing made aside is copied whole onto the canvas shown, then let go of.
    assert.deepEqual(copies, app ? [{ onto: shown, from: canvas, width }] : []);
    if (app) assert.equal(canvas.width, 0);
  });
}

test('in the Mac app a figure whose drawing cannot be copied onto its canvas reports an error, not a recovery', async t => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response();
  Object.assign(globalThis, { paperTokDesktop: {} });
  const { pdf, Page, close } = await loadFigurePdfPage();
  t.after(async () => { cleanup(); globalThis.fetch = original; Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
  pdf.documentOptions.numPages = 1;
  // The engine gives no context to a canvas past its memory limit.
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => null);
  let recovered = 0;
  render(createElement(Page, { sourceUrl: localSourceUrl, caption, label, localAsset: true, onRecovered: () => { recovered += 1; } }));
  await waitFor(() => assert.equal(pdf.state.started, 1));
  await act(async () => pdf.openDocument());
  await waitFor(() => assert.equal(pdf.state.rendering, 1));
  await act(async () => pdf.finishDrawing());
  assert.ok(await screen.findByText('The PDF page could not be displayed.'));
  assert.equal(screen.queryByRole('img'), null);
  assert.equal(recovered, 0);
});

test('local figures with incomplete or invalid dimensions do not invent an aspect ratio', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response();
  const { Page, close } = await loadFigurePdfPage();
  try {
    for (const dimensions of [{}, { width: 800 }, { height: 300 }, { width: 800, height: 0 }, { width: -800, height: 300 }]) {
      const view = render(createElement(Page, { sourceUrl: localSourceUrl, caption, label, localAsset: true, ...dimensions }));
      assert.equal(view.container.querySelector<HTMLElement>('.ft-pdf-figure-preview')?.style.aspectRatio, '');
      view.unmount();
    }
  } finally { cleanup(); globalThis.fetch = original; await close(); }
});

test('local figures reject remote and embedded URLs before fetching', async () => {
  const original = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = async () => { requests += 1; return response(); };
  const { pdf, Page, close } = await loadFigurePdfPage();
  try {
    for (const url of ['https://example.test/figure.pdf', 'data:application/pdf;base64,JVBERi0=', 'file:///tmp/figure.pdf']) {
      const view = render(createElement(Page, { sourceUrl: url, caption, label, localAsset: true }));
      assert.ok(await screen.findByText('The local figure file is unavailable.'));
      assert.equal(screen.queryByRole('img'), null);
      assert.equal(screen.queryByRole('link'), null);
      view.unmount();
    }
    assert.equal(requests, 0);
    assert.equal(pdf.state.started, 0);
  } finally { cleanup(); globalThis.fetch = original; await close(); }
});

test('a figure file served by the desktop app is read from its own address and drawn', async () => {
  const original = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = async input => { requested.push(String(input)); return response(); };
  const { pdf, Page, close } = await loadFigurePdfPage();
  pdf.documentOptions.numPages = 1;
  const url = `tauri://localhost/reader-assets/${'0'.repeat(32)}/${'a'.repeat(64)}/${'b'.repeat(64)}.pdf`;
  try {
    render(createElement(Page, { sourceUrl: url, caption, label, localAsset: true }));
    await waitFor(() => assert.equal(pdf.state.started, 1));
    await act(async () => pdf.openDocument());
    await waitFor(() => assert.equal(pdf.state.rendering, 1));
    await act(async () => pdf.finishDrawing());
    assert.ok(screen.getByRole('img', { name: `${label}: ${caption}` }));
    assert.deepEqual(requested, [url]);
  } finally { cleanup(); globalThis.fetch = original; await close(); }
});

test('a local PDF with multiple pages reports the unsupported file without choosing a page', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response();
  const { pdf, Page, close } = await loadFigurePdfPage();
  let recovered = 0;
  try {
    render(createElement(Page, { sourceUrl: localSourceUrl, caption, label, localAsset: true, onRecovered: () => { recovered += 1; } }));
    await waitFor(() => assert.equal(pdf.state.started, 1));
    await act(async () => pdf.openDocument());
    assert.ok(await screen.findByText('This figure file has more than one page.'));
    assert.deepEqual(pdf.state.pages, []);
    assert.equal(pdf.state.rendering, 0);
    assert.equal(pdf.state.destroyed, 1);
    assert.equal(recovered, 0);
    assert.equal(screen.queryByRole('img'), null);
    assert.equal(screen.queryByRole('link'), null);
  } finally { cleanup(); globalThis.fetch = original; await close(); }
});

for (const [kind, body, contentType] of [['wrong media type', '%PDF-1.7\nbody', 'image/png'], ['malformed content', 'not a PDF', 'application/pdf']]) {
  test(`local figures reject ${kind} before opening PDF.js`, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => new Response(body, { headers: { 'content-type': contentType } });
    const { pdf, Page, close } = await loadFigurePdfPage();
    try {
      render(createElement(Page, { sourceUrl: localSourceUrl, caption, label, localAsset: true }));
      assert.ok(await screen.findByText('The source did not return a PDF.'));
      assert.equal(pdf.state.started, 0);
      assert.equal(screen.queryByRole('img'), null);
    } finally { cleanup(); globalThis.fetch = original; await close(); }
  });
}

for (const stage of ['fetch', 'document', 'drawing']) {
  test(`a local figure ${stage} failure reports an error without recovery`, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => { if (stage === 'fetch') throw new TypeError('Blob has been revoked'); return response(); };
    const { pdf, Page, close } = await loadFigurePdfPage();
    pdf.documentOptions.numPages = 1;
    let recovered = 0;
    try {
      const view = render(createElement(Page, { sourceUrl: localSourceUrl, caption, label, localAsset: true, onRecovered: () => { recovered += 1; } }));
      if (stage !== 'fetch') {
        await waitFor(() => assert.equal(pdf.state.started, 1));
        if (stage === 'document') await act(async () => pdf.failLoading());
        else {
          await act(async () => pdf.openDocument());
          await waitFor(() => assert.equal(pdf.state.rendering, 1));
          await act(async () => pdf.failDrawing());
        }
      }
      assert.ok(await screen.findByText('The PDF page could not be displayed.'));
      assert.equal(screen.queryByRole('img'), null);
      assert.equal(recovered, 0);
      assert.equal(pdf.state.destroyed, stage === 'fetch' ? 0 : 1);
      assert.equal(view.container.firstElementChild?.getAttribute('aria-busy'), 'false');
    } finally { cleanup(); globalThis.fetch = original; await close(); }
  });
}

test('the Mac reader automatically recovers a missing figure from the verified PDF, keeping the caption and full page access', async t => {
  const { loadArticle, pdf, close } = await loadFigurePdfPage();
  const original = globalThis.fetch;
  Object.assign(globalThis, { paperTokDesktop: {} });
  const requested: string[] = [];
  globalThis.fetch = async input => { requested.push(String(input)); return response(); };
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ drawImage() {} }));
  t.after(async () => { cleanup(); globalThis.fetch = original; Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
  const { Article, LanguageContext } = await loadArticle();
  render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, {
      paper: paperLegacyAdapter({ id: '2611.37168', title: 'Methods', abstract: '' }),
      doc: { source: 'arxiv', sourceUrl, abstract: [], references: [], notes: [], conversionErrors: 0,
        body: [{ t: 'figure', label, images: [], caption: [{ t: 'text', text: caption }] }] },
    })));
  await waitFor(() => assert.equal(pdf.state.started, 1));
  assert.deepEqual(requested, ['https://arxiv.org/pdf/2611.37168v1']);
  await act(async () => pdf.openDocument());
  await waitFor(() => assert.equal(pdf.state.rendering, 1));
  await act(async () => pdf.finishDrawing());
  assert.ok(await screen.findByRole('img', { name: /Original PDF page 2/ }));
  assert.ok(screen.getByText(caption));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Close PDF page' }), { key: 'Escape' });
  const show = screen.getByRole('button', { name: 'Show PDF page' });
  assert.equal(document.activeElement, show);
  fireEvent.click(show);
  await waitFor(() => assert.equal(pdf.state.started, 2));
  assert.equal(requested.length, 1);
  await act(async () => pdf.openDocument());
  await waitFor(() => assert.equal(pdf.state.rendering, 2));
  assert.equal(pdf.state.textReads, 3, 'two pages searched once and the matching page checked for a crop');
});

test('figures in one open article share their download and page search but have separate render deadlines', async t => {
  const { loadArticle, pdf, close } = await loadFigurePdfPage();
  const original = globalThis.fetch;
  Object.assign(globalThis, { paperTokDesktop: {} });
  let requests = 0;
  globalThis.fetch = async () => { requests++; return response(); };
  t.mock.method(window.HTMLCanvasElement.prototype, 'getContext', () => ({ drawImage() {} }));
  t.after(async () => { cleanup(); globalThis.fetch = original; Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
  const { Article, LanguageContext } = await loadArticle();
  const article = createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, {
      paper: paperLegacyAdapter({ id: '2611.37168', title: 'Methods', abstract: '' }),
      doc: { source: 'arxiv', sourceUrl, abstract: [], references: [], notes: [], conversionErrors: 0,
        body: [label, 'Figure 3'].map(name => ({ t: 'figure' as const, label: name, images: [], caption: [{ t: 'text' as const, text: caption }] })) },
    }));
  const view = render(article);
  await waitFor(() => assert.equal(pdf.state.started, 1));
  await act(async () => pdf.openDocument());
  await waitFor(() => assert.equal(pdf.state.rendering, 1));
  assert.equal(pdf.state.started, 1);
  await act(async () => pdf.finishDrawing());
  await waitFor(() => assert.equal(pdf.state.started, 2));
  await act(async () => pdf.openDocument());
  assert.ok(await screen.findByText('We couldn’t identify the PDF page.'));
  assert.equal(pdf.state.textReads, 3);
  assert.equal(requests, 1);
  view.unmount();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  render(article);
  await t.waitFor(() => assert.equal(pdf.state.started, 3));
  assert.equal(requests, 2, 'The same cached article must not keep the previous reader’s PDF.');
  await act(async () => pdf.openDocument());
  await t.waitFor(() => assert.equal(pdf.state.rendering, 2));
  assert.equal(pdf.state.textReads, 5);
  await act(async () => t.mock.timers.runAll());
  const timedOut = () => screen.getAllByText('The PDF preview took too long to load.').length;
  assert.equal(timedOut(), 1);
  assert.equal(pdf.state.started, 4, 'the waiting figure gets its turn even if the first one times out');
  await act(async () => t.mock.timers.runAll());
  assert.equal(timedOut(), 2, 'the second figure can also time out once it starts');
  assert.equal(requests, 2);
});

/** Local PDF figures `0` to `count` in one reader, none of them near the view yet, with timers the test moves. */
async function localFigures(t: TestContext, count: number) {
  const { pdf, Page, close } = await loadFigurePdfPage();
  const layout = pdfLayout(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(async () => { cleanup(); await close(); });
  pdf.documentOptions.numPages = 1;
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => { requested.push(input.slice(localSourceUrl.length + 1)); return response(); });
  const reader = (figures: number[]) => createElement('div', { className: 'ft-scroll' }, figures.map(index =>
    createElement(Page, { key: index, sourceUrl: `${localSourceUrl}-${index}`, caption: 'Measured curve', label: `Figure ${index}`, localAsset: true })));
  const all = Array.from({ length: count }, (_, index) => index);
  const view = render(reader(all));
  const frames = [...view.container.querySelectorAll('.ft-pdf-figure')];
  return {
    pdf, requested, view,
    keep: (figures: number[]) => view.rerender(reader(figures)),
    near: (figures: number[]) => act(async () => figures.forEach(index => layout.near(frames[index]))),
    started: (total: number) => t.waitFor(() => assert.equal(pdf.state.started, total)),
    tick: (ms: number) => act(async () => t.mock.timers.tick(ms)),
    async draw() {
      const drawn = pdf.state.rendering;
      await act(async () => pdf.openDocument());
      await t.waitFor(() => assert.equal(pdf.state.rendering, drawn + 1));
      await act(async () => pdf.finishDrawing());
    },
    shown: (index: number) => screen.queryByRole('img', { name: `Figure ${index}: Measured curve` }) !== null,
  };
}

test('local figures that come near together render one at a time on one worker, which ends once idle', async t => {
  const { pdf, requested, near, started, tick, draw, shown } = await localFigures(t, 4);
  await near([0, 1, 2]);
  for (const index of [0, 1, 2]) {
    await started(index + 1);
    assert.equal(pdf.state.destroyed, index, 'the figure before it closed its document first');
    assert.deepEqual(requested, ['0', '1', '2'].slice(0, index + 1), 'a waiting figure holds no file');
    await draw();
    assert.ok(shown(index));
  }
  await tick(2_000);
  await near([3]);
  await started(4);
  await tick(3_000);
  await draw();
  assert.equal(pdf.state.workers.length, 1);
  const [worker] = pdf.state.workers;
  assert.ok(pdf.state.openedWith.every(used => used === worker));
  await tick(2_999);
  assert.equal(worker.destroyed, false);
  await tick(1);
  assert.equal(worker.destroyed, true);
});

test('a figure closed while it waits leaves the queue without a download, and the others keep their turns', async t => {
  const { pdf, requested, keep, near, started, draw, shown } = await localFigures(t, 4);
  await near([0, 1, 2, 3]);
  await started(1);
  await act(async () => keep([0, 2, 3]));
  assert.equal(pdf.state.started, 1, 'the figure being drawn keeps its turn');
  await draw();
  await started(2);
  assert.deepEqual(requested, ['0', '2']);
  // Closing the one being drawn passes its turn on.
  await act(async () => keep([0, 3]));
  await started(3);
  assert.deepEqual(requested, ['0', '2', '3']);
  assert.equal(pdf.state.destroyed, 2);
  await draw();
  assert.ok(shown(3));
  assert.equal(pdf.state.workers.length, 1);
});

for (const failure of ['timeout', 'stuck worker', 'invalid document', 'failed drawing'] as const) {
  test(`after a ${failure} the next figure gets a new worker and the old one ends`, async t => {
    const { pdf, near, started, tick, draw, shown } = await localFigures(t, 2);
    await near([0, 1]);
    await started(1);
    if (failure === 'invalid document') await act(async () => pdf.failLoading());
    else if (failure === 'failed drawing') {
      await act(async () => pdf.openDocument());
      await t.waitFor(() => assert.equal(pdf.state.rendering, 1));
      await act(async () => pdf.failDrawing());
    } else {
      pdf.documentOptions.stuck = failure === 'stuck worker';
      await tick(20_000);
      pdf.documentOptions.stuck = false;
    }
    await started(2);
    const [first, second] = pdf.state.workers;
    assert.equal(pdf.state.workers.length, 2);
    assert.deepEqual(pdf.state.openedWith, [first, second]);
    // A stuck worker never confirms it closed the document, so it ends after a limit.
    if (failure === 'stuck worker') {
      assert.ok(screen.getByText('The PDF preview took too long to load.'), 'the timed-out figure reports its error even while the worker hangs');
      assert.equal(first.destroyed, false);
      await tick(3_000);
    }
    assert.equal(first.destroyed, true);
    assert.equal(second.destroyed, false);
    await draw();
    assert.ok(shown(1));
  });
}
