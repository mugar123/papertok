import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import katex from 'katex';
import temml from 'temml';
import { createElement } from 'react';
import { toast } from 'sonner';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { loadFullTextArticle } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { parseReaderBuild } from '../editor/editor-reader-document.ts';
import { enrichEditorDocumentLanguages } from '../../utils/editor-document-language.ts';
import { fullTextListen } from './read-aloud.ts';
import type { PassageChange } from '../../utils/reader-passages.ts';
import type { FullText } from '../../utils/full-text.ts';
import { parseArxivHtml, parseEditorHtml } from '../../utils/full-text.ts';
import { blockPassage, passageRange } from './passage-range.ts';
import { passageClipboardText, selectedMathText } from './passage-clipboard.ts';
import { splitLatexText } from '../../utils/latex.ts';
import { temmlMarkup } from '../../utils/temml-loader.ts';
import { readerPlace } from './reader-place.ts';

test('formula and image copy use Notifications and a parked reader discards a late result', async t => {
  const { Article, LanguageContext, ReaderActiveContext, close } = await loadFullTextArticle();
  t.after(async () => {
    cleanup();
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
    await close();
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));
  const paper = paperLegacyAdapter({ id: 'copy-math', title: 'Math and figures', authors: [] });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21620', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [
      { t: 'equation', id: 'formula', tex: 'x^2', mathml: '<math><msup><mi>x</mi><mn>2</mn></msup></math>' },
      { t: 'figure', id: 'S1.F1', label: 'Figure 1', images: [{ src: 'https://arxiv.org/html/2610.21620/plot.png' }], caption: [] },
    ],
  };
  const article = (active: boolean) => createElement(ReaderActiveContext.Provider, { value: active },
    createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  const { rerender } = render(article(true));
  const formula = screen.getByRole('button', { name: 'Copy formula as LaTeX' });
  const notices = () => toast.getToasts().map(item => 'title' in item && item.title);
  await act(async () => { fireEvent.click(formula); });
  assert.deepEqual(notices(), ['Could not copy the formula']);
  const writes: string[] = [];
  let finish!: () => void;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (text: string) => {
      writes.push(text);
      if (writes.length === 2) await new Promise<void>(resolve => { finish = resolve; });
    },
  } });
  await act(async () => { fireEvent.click(formula); });
  assert.deepEqual(writes, ['x^2']);
  assert.deepEqual(notices(), ['Formula copied']);
  assert.equal(screen.queryByText('Formula copied'), null, 'the article does not repeat the announcement');
  toast.dismiss();
  fireEvent.click(formula);
  rerender(article(false));
  rerender(article(true));
  await act(async () => finish());
  assert.deepEqual(notices(), []);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy image' })); });
  assert.deepEqual(notices(), ['Could not copy the image']);
});

test('changing prose keeps unchanged native formulas mounted and updates a changed formula', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'editor-math', title: 'Math in revisions', authors: [] });
  const article = (words: string, variable: string) => {
    const doc = parseEditorHtml(
      `<html><body><p>${words} <math><mi>${variable}</mi></math></p><math display="block"><mi>y</mi></math></body></html>`,
      'papertok-editor://revision', new Map(), source => new window.DOMParser().parseFromString(source, 'application/xml'),
    );
    assert.ok(doc);
    return createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement(Article, { doc, paper }));
  };
  const view = render(article('Consider', 'x'));
  const [inline, displayed] = view.container.querySelectorAll('math');
  assert.equal(inline.textContent, 'x');
  assert.equal(displayed.textContent, 'y');
  view.rerender(article('Sea', 'x'));
  assert.equal(view.container.querySelector('math') === inline, true, 'the inline formula survives the translation');
  assert.equal(displayed.isConnected, true, 'the display formula survives the translation');
  view.rerender(article('Sea', 'z'));
  assert.equal(view.container.querySelector('math')?.textContent, 'z');
  assert.equal(displayed.isConnected, true);
});

test('edited table alternatives render on separate lines, while genuinely unsupported grids keep the PDF warning', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const parse = (nested: string) => parseEditorHtml(`<html><body><table><tr><td>Model</td><td><table>${nested}</table></td></tr></table></body></html>`,
    'papertok-editor://paper/build', new Map(), source => new window.DOMParser().parseFromString(source, 'application/xml'));
  const doc = parse('<tr><td>Prior ST</td></tr><tr><td>Prior ST-U</td></tr>');
  assert.ok(doc);
  const paper = paperLegacyAdapter({ id: 'editor-table', title: 'Prior alternatives', authors: [] });
  let opened = 0;
  const content = (document: FullText) => createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, { doc: document, paper, onViewPdf: () => { opened++; } }));
  const view = render(content(doc));
  const cell = screen.getByRole('cell', { name: /^Prior ST/ });
  assert.ok(cell.querySelector('br'));
  const selection = document.createRange();
  selection.selectNodeContents(cell);
  assert.equal(passageClipboardText(selection), 'Prior ST Prior ST-U');
  assert.equal(view.container.querySelector('.ft-warning'), null);
  const unsupported = parse('<tr><td>Prior</td><td>Bound</td></tr>');
  assert.ok(unsupported);
  view.rerender(content(unsupported));
  assert.ok(screen.getByText('Some source content could not be converted to Reader text. Check the compiled PDF.'));
  fireEvent.click(screen.getByRole('button', { name: 'View PDF' }));
  assert.equal(opened, 1);
});

test('the full-text reader displays unresolved source affiliations missing from the incoming paper metadata', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc = parseArxivHtml(`<html lang="fr"><body><article class="ltx_document">
      <div class="ltx_authors"><span class="ltx_personname">Alice Example</span>
      <span class="ltx_contact ltx_role_affiliation">Université de Montréal</span></div>
      <section><h2 class="ltx_title">Introduction</h2><p class="ltx_p">A passage to read.</p></section>
      </article></body></html>`, 'https://arxiv.org/html/2611.00001',
    source => new window.DOMParser().parseFromString(source, 'text/html'));
    assert.ok(doc);
    const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Source affiliations', authors: [{ name: 'Alice Example' }] });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    const place = view.getByText('Université de Montréal');
    assert.ok(place.closest('header'));
    assert.equal(place.closest('[lang]')?.getAttribute('lang'), 'fr');
    assert.equal(view.queryByRole('link', { name: /Université/ }), null);
    assert.ok(view.getByText('A passage to read.'));
  } finally { cleanup(); await close(); }
});

test('offscreen display equations keep their source and convert only when visible, releasing observation on unmount', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  const visible = new Map<Element, () => void>();
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: class {
    notify: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    constructor(notify: (entries: { target: Element; isIntersecting: boolean }[]) => void) { this.notify = notify; }
    observe(target: Element) { visible.set(target, () => this.notify([{ target, isIntersecting: true }])); }
    unobserve(target: Element) { visible.delete(target); }
    disconnect() { visible.clear(); }
  } });
  const { Article, LanguageContext, loadKatex, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21620', abstract: [], notes: [], references: [], conversionErrors: 0,
      body: [
        { t: 'equation', id: 'native', tex: 'x^2', mathml: '<math><msup><mi>x</mi><mn>2</mn></msup></math>' },
        { t: 'equation', id: 'source', tex: '\\begin{equation}y^2\\end{equation}' },
        { t: 'equation', id: 'image', tex: 'z^2', image: 'https://arxiv.org/formula.png' },
        { t: 'equation', id: 'unread', tex: 'w^2', mathml: '<math><msup><mi>w</mi><mn>2</mn></msup></math>' },
        { t: 'p', children: [{ t: 'math', tex: 'a^2', mathml: '<math><msup><mi>a</mi><mn>2</mn></msup></math>' }] },
      ],
    };
    await loadKatex();
    const paper = paperLegacyAdapter({ id: '2610.21620', title: 'Formula test', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    assert.equal(view.container.querySelector('#ft-native .katex'), null);
    assert.ok(view.container.querySelector('#ft-source .katex'), 'TeX-only equations are typeset eagerly when there is no visual source');
    assert.ok(view.container.querySelector('p[data-passage] .katex'), 'annotatable prose uses stable typeset text even offscreen');
    const equation = view.container.querySelector<HTMLElement>('#ft-source[data-passage]');
    assert.ok(equation);
    assert.equal(blockPassage(equation)?.quote, '\\begin{equation}y^2\\end{equation}');
    const inline = view.container.querySelector('p .ft-math');
    assert.ok(inline);
    const selection = document.createRange();
    selection.selectNodeContents(inline);
    assert.equal(selectedMathText(selection), 'a^2');
    assert.equal(view.container.querySelector('#ft-native math')?.textContent, 'x2');
    assert.equal(view.container.querySelector('#ft-image img')?.getAttribute('alt'), 'z^2');
    for (const id of ['native', 'image']) {
      const root = view.container.querySelector(`#ft-${id}`);
      assert.ok(root);
      assert.ok(root instanceof HTMLElement && root.dataset.passage);
      const saved = blockPassage(root);
      assert.ok(saved);
      assert.equal(splitLatexText(saved.quote)[0]?.type, 'math', 'the note preview can typeset the equation');
      const entry = [...visible].find(([element]) => root.contains(element));
      assert.ok(entry, `${id} can enter the viewport`);
      act(() => entry[1]());
      assert.ok(root.querySelector('.katex'), `${id} is typeset on entry`);
      const restored = passageRange(root, saved.quote);
      assert.ok(restored);
      assert.equal(selectedMathText(restored), id === 'native' ? 'x^2' : 'z^2');
    }
    assert.equal(visible.size, 1, 'the unread formula still waits for visibility');
    view.unmount();
    assert.equal(visible.size, 0);
  } finally {
    cleanup();
    if (original) Object.defineProperty(globalThis, 'IntersectionObserver', original);
    await close();
  }
});

test('an inline formula that cannot be drawn shows its TeX source instead of an empty node', async t => {
  const { Article, LanguageContext, loadKatex, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  await loadKatex();
  const doc: FullText = {
    source: 'editor', sourceUrl: 'papertok-editor://0123456789abcdef', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [{ t: 'p', children: [{ t: 'text', text: 'Broken ' }, { t: 'math', mathml: '', tex: '\\notacommand{' }] }],
  };
  const paper = paperLegacyAdapter({ id: 'composed-math', title: 'Undrawable formula', authors: [] });
  const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  const source = view.container.querySelector('p[data-passage] code');
  assert.equal(source?.textContent, '\\notacommand{');
  assert.equal(view.container.querySelector('p[data-passage] .ft-math'), null);
});

test('display equations in the reader are watched against its scroller, so they are typeset before they show', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'IntersectionObserver');
  const watched: { root: Element | Document | null | undefined; margin: string | undefined; targets: Element[] }[] = [];
  Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, value: class {
    record: (typeof watched)[number];
    constructor(_notify: unknown, options?: IntersectionObserverInit) {
      this.record = { root: options?.root, margin: options?.rootMargin, targets: [] };
      watched.push(this.record);
    }
    observe(target: Element) { this.record.targets.push(target); }
    unobserve() {}
    disconnect() {}
  } });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21622', abstract: [], notes: [], references: [], conversionErrors: 0,
      body: [{ t: 'equation', id: 'later', tex: 'x^2', mathml: '<math><msup><mi>x</mi><mn>2</mn></msup></math>' }],
    };
    const paper = paperLegacyAdapter({ id: '2610.21622', title: 'Scrolled formula', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper }))));
    const scroller = view.container.querySelector('.ft-scroll');
    const watch = watched.find(entry => entry.targets.some(target => view.container.querySelector('#ft-later')?.contains(target)));
    assert.ok(watch, 'the equation waits to be seen');
    assert.ok(watch.root === scroller, 'against the reader\'s scroller, where its margin applies');
    assert.equal(watch.margin, '600px 0px');
  } finally {
    cleanup();
    if (original) Object.defineProperty(globalThis, 'IntersectionObserver', original);
    await close();
  }
});

test('the citation tray keeps one close control and opens papers and authors inside PaperTok', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const lookup = worker.hold('/openalex/works/doi:10.1000/tray');
  // The first reference has a title and no identifier: its title is looked up, and names no paper.
  worker.hold('/openalex/works').answer({ results: [], meta: { count: 0 } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21620', abstract: [], notes: [], conversionErrors: 0,
      body: [{ t: 'p', children: [
        { t: 'ref', cites: true, target: 'r1', children: [{ t: 'text', text: '[1]' }] },
        { t: 'ref', cites: true, target: 'r2', children: [{ t: 'text', text: '[2]' }] },
        { t: 'ref', cites: true, target: 'r3', children: [{ t: 'text', text: '[3]' }] },
      ] }],
      references: [
        { id: 'r1', label: '1', title: 'Fault localization', authors: ['A', 'B', 'C', 'D', 'E'], venue: 'Proceedings', text: '' },
        { id: 'r2', label: '2', authors: [], text: '' },
        { id: 'r3', label: '3', title: 'A cited study', doi: '10.1000/tray', authors: [], text: '' },
      ],
    };
    const paper = paperLegacyAdapter({ id: '2610.21620', title: 'Repair', abstract: '' });
    function Location() { return createElement('output', null, useLocation().pathname); }
    const view = render(createElement(MemoryRouter, null, createElement(Location), createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper }))));
    const citation = view.getByRole('link', { name: '[1]' });
    fireEvent.click(citation);
    const tray = within(await view.findByRole('dialog', { name: 'Fault localization' }));
    const more = tray.getByRole('button', { name: 'More info' });
    more.focus();
    fireEvent.click(more);
    const author = tray.getByRole('link', { name: 'E' });
    assert.equal(document.activeElement, more);
    assert.equal(tray.queryByRole('button', { name: /Back|Forward/ }), null);
    assert.equal(author.getAttribute('target'), null);
    fireEvent.click(author);
    assert.ok(view.getByText('/explorer/author/E'));
    fireEvent.click(tray.getByRole('button', { name: 'Less info' }));
    assert.equal(tray.queryByRole('link', { name: 'E' }), null);
    fireEvent.click(tray.getByRole('button', { name: 'Close reference' }));
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    fireEvent.click(citation);
    const reopened = within(await view.findByRole('dialog', { name: 'Fault localization' }));
    assert.ok(reopened.getByRole('button', { name: 'More info' }));
    assert.equal(reopened.queryByRole('button', { name: 'Back' }), null);
    fireEvent.click(reopened.getByRole('button', { name: 'Close reference' }));
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    fireEvent.click(view.getByRole('link', { name: '[2]' }));
    const second = within(await view.findByRole('dialog', { name: 'Reference 2' }));
    fireEvent.click(second.getByRole('button', { name: 'Close reference' }));
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    fireEvent.click(view.getByRole('link', { name: '[2]' }));
    const revisited = within(await view.findByRole('dialog', { name: 'Reference 2' }));
    assert.equal(revisited.queryByRole('button', { name: /Back|Forward|More info/ }), null);
    fireEvent.click(revisited.getByRole('button', { name: 'Close reference' }));
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    const third = view.getByRole('link', { name: '[3]' });
    fireEvent.pointerDown(third);
    await lookup.requested(1000);
    assert.equal(view.queryByRole('dialog'), null);
    fireEvent.click(third);
    const referenceTray = await view.findByRole('dialog', { name: 'A cited study' });
    const identified = within(referenceTray);
    assert.ok(referenceTray.querySelector('.ft-tray-count .sk-block'), 'the citation count shows the shared skeleton');
    assert.equal(identified.getByRole('status').textContent?.trim(), 'Loading reference details…');
    fireEvent.click(identified.getByRole('button', { name: 'More info' }));
    const pendingAbstract = identified.getByRole('region', { name: 'Abstract', busy: true });
    assert.ok(pendingAbstract.querySelector('.sk-block'), 'More info shows the shared skeleton');
    const abstract = 'We measured how reliably each method identified the source of a fault.';
    lookup.answer({ id: 'https://openalex.org/W100', display_name: 'A cited study', cited_by_count: 0,
      abstract_inverted_index: Object.fromEntries(abstract.split(' ').map((word, index) => [word, [index]])) });
    assert.ok(await identified.findByText('0 citations'));
    assert.ok(within(identified.getByRole('region', { name: 'Abstract', busy: false })).getByText(abstract));
    assert.equal(identified.getByRole('status').textContent?.trim(), 'Reference details loaded.');
    // With Reduce Motion (this screen's), Less info closes the card at once: no closing state waits for a movement.
    fireEvent.click(identified.getByRole('button', { name: 'Less info' }));
    assert.equal(referenceTray.querySelector('.ft-tray-body')?.hasAttribute('data-closing'), false);
    assert.equal(identified.queryByRole('region', { name: 'Abstract' }), null);
    assert.ok(identified.getByText(abstract));
    const open = identified.getByRole<HTMLAnchorElement>('link', { name: 'Open in PaperTok' });
    assert.equal(open.target, '');
    assert.match(open.pathname, /^\/paper\//);
    assert.equal(identified.getByRole('link', { name: /doi:10.1000/ }).getAttribute('target'), '_blank');
    fireEvent.click(open);
    assert.ok(view.getByText(open.pathname));
  } finally {
    cleanup();
    await close();
  }
});

test('an unsplit bibliography entry uses a resolved title, byline and count in the desktop reference tray', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const lookup = worker.hold('/openalex/works/doi:10.1000/unsplit');
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const raw = 'J. Aasi et al. Advanced LIGO. Classical and Quantum Gravity, 32(7), 074001, 2015.';
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/1602.03837', abstract: [], notes: [], conversionErrors: 0,
      body: [{ t: 'p', children: [{ t: 'ref', cites: true, target: 'r1', children: [{ t: 'text', text: '[1]' }] }] }],
      references: [{ id: 'r1', label: '1', authors: [], doi: '10.1000/unsplit', text: raw }],
    };
    const paper = paperLegacyAdapter({ id: '1602.03837', title: 'Observation of gravitational waves', abstract: '' });
    const view = render(createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper }))));
    fireEvent.click(view.getByRole('link', { name: '[1]' }));
    await lookup.requested(1000);
    const dialog = await view.findByRole('dialog', { name: 'Reference 1' });
    const tray = within(dialog);
    assert.equal(tray.queryByRole('heading', { name: raw }), null);
    const abstract = 'Interferometer calibration improved the sensitivity of both detectors.';
    lookup.answer({
      id: 'https://openalex.org/W102', title: 'Advanced LIGO', publication_date: '2015-04-01', cited_by_count: 1,
      authorships: [{ author: { id: 'https://openalex.org/A50000123', display_name: 'J. Aasi' }, institutions: [] }],
      abstract_inverted_index: Object.fromEntries(abstract.split(' ').map((word, index) => [word, [index]])),
    });
    assert.ok(await tray.findByRole('heading', { name: 'Advanced LIGO' }));
    assert.ok(tray.getByText('2015'));
    assert.ok(tray.getByText('1 citation'));
    assert.equal(tray.queryByText(raw), null);
    assert.match(tray.getByRole('link', { name: 'J. Aasi' }).getAttribute('href') ?? '', /A50000123/);
    const more = tray.getByRole('button', { name: 'More info', expanded: false });
    assert.ok(dialog.contains(document.getElementById(more.getAttribute('aria-controls') ?? '')));
    fireEvent.click(more);
    assert.equal(tray.getByRole('button', { name: 'Less info', expanded: true }), more);
    assert.equal(tray.getByRole('region', { name: 'Abstract' }).textContent, abstract);
    assert.equal(tray.queryByText(raw), null, 'the resolved byline replaces the unstructured citation');
  } finally {
    cleanup();
    await close();
  }
});

test('More info keeps the original byline and journal when a quoted title finds no record', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/openalex/works').answer({ results: [], meta: { count: 0 } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const title = 'Semiparametric Difference-in-Differences Estimators';
    const text = `Abadie, A. (2005): “${title},” Review of Economic Studies, 72(1), 1–19.`;
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/1602.03837', abstract: [], notes: [], conversionErrors: 0,
      body: [{ t: 'p', children: [{ t: 'ref', cites: true, target: 'r1', children: [{ t: 'text', text: '[1]' }] }] }],
      references: [{ id: 'r1', label: '1', authors: [], year: '2005', text }],
    };
    const paper = paperLegacyAdapter({ id: '1602.03837', title: 'Reference test', abstract: '' });
    const view = render(createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper }))));
    fireEvent.click(view.getByRole('link', { name: '[1]' }));
    const tray = within(await view.findByRole('dialog', { name: title }));
    await waitFor(() => assert.equal(tray.getByRole('status').textContent?.trim(), 'No additional details available.'));
    assert.equal(tray.queryByText(text), null);
    fireEvent.click(tray.getByRole('button', { name: 'More info' }));
    assert.ok(tray.getByText(text));
    fireEvent.click(tray.getByRole('button', { name: 'Less info' }));
    assert.equal(tray.queryByText(text), null);
  } finally {
    cleanup();
    await close();
  }
});

test('a paper whose title page was left out keeps the passage names its highlights were saved under', async () => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2611.23053', abstract: [], notes: [], references: [], conversionErrors: 0,
      leftOut: [0, 1, 2, 3, 4, 5],
      body: [
        { t: 'heading', level: 2, id: 'S1', label: '1', children: [{ t: 'text', text: 'Introduction' }] },
        { t: 'p', children: [{ t: 'text', text: 'Training relies on many replicas.' }] },
      ],
    };
    const paper = paperLegacyAdapter({ id: '2611.23053', title: 'SPICE', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    assert.equal(view.getByText('Training relies on many replicas.').closest('[data-passage]')?.getAttribute('data-passage'), 'b7');
  } finally {
    cleanup();
    await close();
  }
});

// The shape the parser gives a conference paper cited with no DOI, arXiv id or link (2611.32590).
const UNIDENTIFIED_TITLE = 'GradCraft: elevating multi-task recommendations through holistic gradient crafting';
const unidentified: FullText = {
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2611.32590', abstract: [], notes: [], conversionErrors: 0,
  body: [{ t: 'p', children: [
    { t: 'text', text: 'Gradient conflicts between tasks ' },
    { t: 'ref', target: 'bib.bib35', cites: true, children: [{ t: 'text', text: 'Bai et al. (2024)' }] },
  ] }],
  references: [{
    id: 'bib.bib35', label: 'Bai et al. (2024)', authors: ['Y. Bai', 'Y. Zhang', 'F. Feng'], title: UNIDENTIFIED_TITLE,
    venue: 'In Proceedings of the 30th ACM SIGKDD Conference on Knowledge Discovery and Data Mining, pp. 4774–4783', text: '',
  }],
};

test('the card of a reference that names no paper PaperTok can open searches PaperTok for its title', async () => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const paper = paperLegacyAdapter({ id: '2611.32590', title: 'Reference test', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc: unidentified, paper })));
    const citation = view.container.querySelector('a[data-cites]');
    assert.ok(citation);
    fireEvent.click(citation);
    const search = await screen.findByRole('link', { name: /^Search PaperTok/ });
    const target = new URL(search.getAttribute('href') ?? '', 'http://localhost');
    assert.equal(target.pathname, '/search');
    assert.equal(target.searchParams.get('q'), UNIDENTIFIED_TITLE);
    assert.equal(screen.queryByRole('link', { name: /^Open in PaperTok/ }), null);
  } finally {
    cleanup();
    await close();
  }
});

// What OpenAlex's title search answers for it, cut to the fields the match and the card read.
const citedWork = {
  id: 'https://openalex.org/W4401863456', doi: 'https://doi.org/10.1145/3637528.3671585', title: 'GradCraft: Elevating Multi-task Recommendations through Holistic Gradient Crafting',
  publication_year: 2024, cited_by_count: 12, authorships: [{ author: { id: 'https://openalex.org/A1', display_name: 'Yimeng Bai' } }],
};

async function openUnidentifiedTray() {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  const paper = paperLegacyAdapter({ id: '2611.32590', title: 'Reference test', abstract: '' });
  function Location() { const { pathname, search } = useLocation(); return createElement('output', null, pathname + search); }
  const view = render(createElement(MemoryRouter, null, createElement(Location), createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc: unidentified, paper }))));
  fireEvent.click(view.getByRole('link', { name: 'Bai et al. (2024)' }));
  return { view, close, tray: within(await view.findByRole('dialog', { name: UNIDENTIFIED_TITLE })) };
}

test('in the Mac app the tray of such a reference finds the paper by its title and opens it', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  const search = worker.hold('/openalex/works');
  worker.hold('/openalex/works/doi:10.1145/3637528.3671585');
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { view, tray, close } = await openUnidentifiedTray();
  try {
    await search.requested();
    assert.equal(tray.getByRole<HTMLButtonElement>('button', { name: 'Open in PaperTok' }).disabled, true, 'the link has its place while the title is looked up');
    assert.equal(tray.getByRole('status').textContent?.trim(), 'Loading reference details…');
    assert.equal(tray.queryByRole('link', { name: /Search PaperTok/ }), null);
    search.answer({ results: [citedWork], meta: { count: 1 } });
    const open = await tray.findByRole<HTMLAnchorElement>('link', { name: 'Open in PaperTok' });
    assert.ok(await tray.findByText('12 citations'));
    assert.equal(open.getAttribute('target'), null, 'the paper opens inside PaperTok, not in a browser');
    fireEvent.click(open);
    assert.match(view.container.querySelector('output')?.textContent ?? '', /^\/paper\//);
  } finally {
    cleanup();
    await close();
  }
});

test('a title PaperTok cannot find leaves the tray without a way into PaperTok, and never a search', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  // The same title by other people is another paper.
  worker.hold('/openalex/works').answer({ results: [{ ...citedWork, authorships: [{ author: { id: 'https://openalex.org/A9', display_name: 'Someone Else' } }] }], meta: { count: 1 } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  // A year of its own, so this entry is asked for afresh rather than answered from the test before.
  const doc = { ...unidentified, references: [{ ...unidentified.references[0], year: '2024' }] };
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const paper = paperLegacyAdapter({ id: '2611.32590', title: 'Reference test', abstract: '' });
    const view = render(createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper }))));
    fireEvent.click(view.getByRole('link', { name: 'Bai et al. (2024)' }));
    const tray = within(await view.findByRole('dialog', { name: UNIDENTIFIED_TITLE }));
    await waitFor(() => assert.equal(tray.getByRole('status').textContent?.trim(), 'No additional details available.'));
    assert.equal(tray.queryByRole('button', { name: 'Open in PaperTok' }), null);
    assert.equal(tray.queryByRole('link', { name: /PaperTok/ }), null);
    assert.ok(tray.getByRole('button', { name: 'More info' }));
  } finally {
    cleanup();
    await close();
  }
});

test('a reader parked under the page opened from its tray keeps the tray, and Back shows it again with focus on what was pressed', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/openalex/works/doi:10.1000/parked').answer({ id: 'https://openalex.org/W200', display_name: 'A cited study', cited_by_count: 3 });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21621', abstract: [], notes: [], conversionErrors: 0,
      body: [{ t: 'p', children: [
        { t: 'text', text: 'As shown before ' },
        { t: 'ref', cites: true, target: 'r1', children: [{ t: 'text', text: '[1]' }] },
      ] }],
      references: [{ id: 'r1', label: '1', title: 'A cited study', doi: '10.1000/parked', authors: [], text: '' }],
    };
    const paper = paperLegacyAdapter({ id: '2610.21621', title: 'Parked', abstract: '' });
    // In the reader's scroller, as in the viewer: the place is noted on it (reader-place.ts).
    // The viewer's steps (pdf-viewer.tsx): held under the page while it travels in, then parked; Back
    // uncovers it (no longer held), then wakes it, which `uncovered` counts.
    const article = (held: boolean, parked: boolean, uncovered: number, record = paper) => createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper: record, held, parked, uncovered }))));
    const view = render(article(false, false, 0));
    const citation = view.getByRole('link', { name: '[1]' });
    fireEvent.click(citation);
    const tray = within(await view.findByRole('dialog', { name: 'A cited study' }));
    const pressed = await tray.findByRole('link', { name: 'Open in PaperTok' });
    fireEvent.click(pressed);
    // The cited paper's page covers the reader, which waits under it with its tray (pdf-viewer.tsx):
    // closed for the primitive, so no dialog is announced over that page, but kept as it was.
    view.rerender(article(true, false, 0));
    view.rerender(article(true, true, 0));
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    assert.ok(pressed.isConnected, 'the tray is kept');
    // Back uncovers it, and once awake the tray is open again where it was, focus on what was pressed.
    // Focus went into the page opened over the reader, and comes off it as it leaves (pdf-viewer.tsx,
    // `unpark`): left where the tray first put it, the tray would find it inside and leave it there.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    view.rerender(article(false, true, 0));
    view.rerender(article(false, false, 1));
    await Promise.resolve();
    assert.ok(document.activeElement === pressed, 'the restored tray has focus before the next paint');
    await view.findByRole('dialog', { name: 'A cited study' });
    await waitFor(() => assert.ok(document.activeElement === pressed, 'focus stays on Open in PaperTok'));
    // Closed, it hands focus to the citation that opened it.
    fireEvent.click(within(view.getByRole('dialog')).getByRole('button', { name: 'Close reference' }));
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    // Left with no tray open, Back brings none back, and focus returns to the link the place names.
    citation.blur();
    view.rerender(article(true, false, 1));
    // An institution can gain a link ahead of the citation while the reader is parked.
    const updated = { ...paper, institutions: [{ id: 'https://ror.org/045678901', displayName: 'Lateford University' }] };
    view.rerender(article(true, true, 1, updated));
    view.rerender(article(false, true, 1, updated));
    view.rerender(article(false, false, 2, updated));
    assert.ok(view.getByRole('link', { name: /Lateford University/ }));
    assert.equal(view.queryByRole('dialog'), null, 'no tray comes back that was not left open');
    assert.ok(document.activeElement === citation, 'focus is back on the citation');
    view.unmount();
    const reopened = render(article(false, false, 0, updated));
    assert.ok(document.activeElement === reopened.getByRole('link', { name: '[1]' }), 'a remounted reader restores the citation too');

    worker.hold('/openalex/institutions/I299').answer({ id: 'https://openalex.org/I299', display_name: 'Lateford University', ror: 'https://ror.org/045678901' });
    const university = reopened.getByRole('link', { name: /Lateford University/ });
    fireEvent.click(university);
    const saved = window.history.state;
    window.history.replaceState({ idx: 2, key: 'university', usr: { fromReader: true } }, '', '/explorer/institution/045678901');
    reopened.rerender(article(true, true, 0, updated));
    const verified = { ...paper, institutions: [
      { id: 'https://ror.org/012345678', displayName: 'First Institute' },
      { id: 'https://ror.org/023456789', displayName: 'Second Institute' },
      { id: 'I299', ror: 'https://ror.org/045678901', displayName: 'Lateford University' },
    ] };
    reopened.rerender(article(true, true, 0, verified));
    window.history.replaceState(saved, '', '/feed');
    reopened.rerender(article(false, false, 1, verified));
    assert.ok(document.activeElement === reopened.getByRole('link', { name: /Lateford University/ }),
      'Back reveals the selected institution even if it is now beyond the first two links');
    reopened.unmount();
    const returned = render(article(false, false, 0, verified));
    assert.ok(document.activeElement === returned.getByRole('link', { name: /Lateford University/ }));
  } finally {
    cleanup();
    window.history.replaceState(null, '');
    await close();
  }
});

test('a reader left through its text with the tray open keeps the tray, and Back puts focus in the tray rather than behind it', async t => {
  const worker = stubWorker();
  t.after(worker.stop);
  worker.hold('/openalex/works/doi:10.1000/behind').answer({ id: 'https://openalex.org/W201', display_name: 'A study behind', cited_by_count: 2 });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21622', abstract: [], notes: [], conversionErrors: 0,
      body: [{ t: 'p', children: [
        { t: 'text', text: 'As shown before ' },
        { t: 'ref', cites: true, target: 'r1', children: [{ t: 'text', text: '[1]' }] },
      ] }],
      references: [{ id: 'r1', label: '1', title: 'A study behind', doi: '10.1000/behind', authors: [], text: '' }],
    };
    const paper = paperLegacyAdapter({ id: '2610.21622', title: 'Left through the text', abstract: '', authors: ['Ada Lovelace'] });
    const article = (held: boolean, parked: boolean, uncovered: number) => createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper, held, parked, uncovered }))));
    const view = render(article(false, false, 0));
    fireEvent.click(view.getByRole('link', { name: '[1]' }));
    await view.findByRole('dialog', { name: 'A study behind' });
    // The author in the byline, behind the open tray: the pointer reaches it, the tray not being a
    // barrier to it (`modal="trap-focus"`).
    const author = view.getByText('Ada Lovelace').closest('a');
    assert.ok(author);
    fireEvent.click(author);
    // The place names the link pressed, for a reader opened afresh (no tray then).
    const place = readerPlace(window.history.state, paper.id);
    assert.ok(place);
    assert.ok(view.container.querySelector('article')?.querySelectorAll('a')[place.link] === author, 'the place names the author');
    view.rerender(article(true, false, 0));
    view.rerender(article(true, true, 0));
    await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    let behind = 0;
    author.addEventListener('focus', () => { behind++; });
    view.rerender(article(false, true, 0));
    view.rerender(article(false, false, 1));
    // Open again, the tray hides the text behind it from assistive technology: focus goes into it,
    // and never to the link behind it on the way.
    const tray = await view.findByRole('dialog', { name: 'A study behind' });
    await waitFor(() => assert.ok(tray.contains(document.activeElement), 'focus is in the tray'));
    assert.equal(behind, 0, 'focus never went behind the tray');
  } finally {
    cleanup();
    window.history.replaceState(null, '');
    await close();
  }
});

test('retains a missing figure and its caption without turning excluded front matter into a text warning', async () => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2611.37168v1', abstract: [], references: [], notes: [],
      conversionErrors: 4, readingIssues: [{ kind: 'figure', target: 'S1.F2', label: 'Figure 2' }],
      body: [{ t: 'figure', id: 'S1.F2', label: 'Figure 2', images: [], caption: [{ t: 'text', text: 'A Taxonomy of Representative Studies Across Seven Milestones.' }] }],
    };
    let pdfOpened = false;
    const paper = paperLegacyAdapter({ id: '2611.37168', title: 'RSI', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper, onViewPdf: () => { pdfOpened = true; } })));
    assert.equal(view.container.querySelector('.ft-warning'), null);
    const figure = view.container.querySelector('#ft-S1\\.F2');
    assert.ok(figure);
    assert.equal(figure.querySelector('figcaption')?.textContent, 'Figure 2 A Taxonomy of Representative Studies Across Seven Milestones.');
    assert.ok(screen.getByText('Figure 2 isn’t in the text version.'));
    assert.ok(screen.getByRole('button', { name: 'Show PDF page' }));
    assert.equal(figure.querySelector('figcaption')?.textContent?.includes('View PDF'), false);
    fireEvent.click(screen.getByRole('button', { name: 'View PDF' }));
    assert.equal(pdfOpened, true);
  } finally { cleanup(); await close(); }
});

test('unsearchable labels and short captions offer direct PDF access without a page lookup', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2611.37168v1', abstract: [], references: [], notes: [], conversionErrors: 0,
    body: [
      { t: 'figure', label: 'Algorithm 1', images: [], caption: [{ t: 'text', text: 'Choosing the best candidate for each round.' }] },
      { t: 'figure', label: 'Figure 2', images: [], caption: [{ t: 'text', text: 'Recalibration on a new day.' }] },
    ],
  };
  const paper = paperLegacyAdapter({ id: '2611.37168', title: 'Methods', abstract: '' });
  let opened = false;
  render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, { doc, paper, onViewPdf: () => { opened = true; } })));
  assert.ok(screen.getByText('Algorithm 1 isn’t in the text version.'));
  assert.equal(screen.queryByRole('button', { name: 'Show PDF page' }), null);
  const originals = screen.getAllByRole('link', { name: /Open original PDF/ });
  assert.equal(originals.length, 2);
  for (const original of originals) assert.equal(original.getAttribute('href'), 'https://arxiv.org/pdf/2611.37168v1');
  fireEvent.click(screen.getAllByRole('button', { name: 'View PDF' })[0]);
  assert.ok(opened);
});

test('a figure that shows some of its pictures says a part is missing, and a rebuilt picture offers no copy', async () => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const drawn = 'data:image/svg+xml;charset=utf-8,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%2290%22%20height%3D%2240%22%3E%3C%2Fsvg%3E';
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2612.03573v1', abstract: [], references: [], notes: [],
      conversionErrors: 0, readingIssues: [{ kind: 'figure', target: 'S3.F3', label: 'Fig. 3' }],
      body: [
        { t: 'figure', id: 'S3.F3', label: 'Fig. 3', images: [{ src: 'https://arxiv.org/html/2612.03573v1/x1.png', width: 90, height: 40 }], caption: [{ t: 'text', text: 'Recalibration on a new recording day.' }] },
        { t: 'figure', id: 'S3.F4', label: 'Fig. 4', passage: 'f4', images: [{ src: drawn, width: 90, height: 40, label: '(a)', caption: [{ t: 'text', text: 'Left panel.' }], passage: 'f5' }], caption: [{ t: 'text', text: 'The decoding pipeline.' }] },
      ],
    };
    const paper = paperLegacyAdapter({ id: '2612.03573', title: 'Decoding', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper, passageHint: 'notes-hint' })));
    assert.ok(screen.getByText('Part of Fig. 3 is missing from the text version.'));
    assert.ok(screen.getByRole('button', { name: 'Show PDF page' }));
    const [photo, picture] = [...view.container.querySelectorAll('.ft-figure-frame')];
    assert.ok(within(photo as HTMLElement).getByRole('button', { name: 'Copy image' }));
    assert.equal(picture.querySelector('img')?.getAttribute('src'), drawn);
    assert.equal(within(picture as HTMLElement).queryByRole('button', { name: 'Copy image' }), null);
    assert.equal(screen.queryByText(/Fig\. 4 (is|could)/), null);
    const panel = screen.getByText('Left panel.').closest('figcaption');
    assert.equal(panel?.dataset.passage, 'f5', 'a panel that was a figure of its own keeps that address');
    assert.deepEqual([panel?.tabIndex, panel?.getAttribute('aria-describedby')], [0, 'notes-hint'], 'and can be reached by keyboard to annotate it');
    assert.equal(screen.getByText('The decoding pipeline.').closest('figcaption')?.dataset.passage, 'f4');
  } finally { cleanup(); await close(); }
});

test('image failure preserves the caption and anchor, allows retry, and clears after loading', async () => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2604.00965v1', abstract: [], references: [], notes: [], conversionErrors: 0, readingIssues: [],
      body: [{ t: 'figure', id: 'S1.F1', label: 'Figure 1', images: [{ src: 'https://arxiv.org/html/2604.00965v1/tokenize.svg', width: 476, height: 174 }], caption: [{ t: 'text', text: 'Example of character tokenization.' }] }],
    };
    const paper = paperLegacyAdapter({ id: '2604.00965', title: 'Transformers', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    const image = screen.getByRole('img');
    fireEvent.error(image);
    assert.ok(screen.getByText('Figure 1 could not be loaded.'));
    assert.equal(screen.queryByRole('button', { name: 'Copy image' }), null);
    assert.equal(view.container.querySelector('figcaption')?.textContent, 'Figure 1 Example of character tokenization.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry image' }));
    const retried = screen.getByRole('img');
    assert.notEqual(retried, image);
    assert.equal(retried.getAttribute('src'), 'https://arxiv.org/html/2604.00965v1/tokenize.svg');
    fireEvent.load(retried);
    assert.equal(screen.queryByText('Figure 1 could not be loaded.'), null);
    assert.ok(screen.getByRole('button', { name: 'Copy image' }));
    assert.ok(view.container.querySelector('#ft-S1\\.F1'));
  } finally { cleanup(); await close(); }
});

test('a retained conversion error still warns and opens the PDF', async () => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const doc: FullText = {
      source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2604.00965v1', abstract: [], references: [], notes: [], conversionErrors: 4,
      readingIssues: [{ kind: 'conversion', target: 'S1.p1' }], body: [{ t: 'p', children: [{ t: 'text', text: 'An incomplete paragraph.' }] }],
    };
    const paper = paperLegacyAdapter({ id: '2604.00965', title: 'Paper', abstract: '' });
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    assert.equal(view.container.querySelector('.ft-warning')?.textContent, 'Some text is incomplete. Check the PDF for the original content.');
  } finally { cleanup(); await close(); }
});

test('a composed version sizes the published paper’s figures as the Original does, and a converted build sizes its own', async () => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  try {
    const paper = paperLegacyAdapter({ id: '2604.00966', title: 'Panels', abstract: '' });
    const figure = (src: (name: string) => string): FullText['body'] => [{ t: 'figure', id: 'S1.F1', label: 'Figure 1', caption: [{ t: 'text', text: 'Two panels.' }],
      images: [{ src: src('left.png'), width: 400, height: 200 }, { src: src('right.png'), width: 200, height: 200 }] }];
    const published = (name: string) => `https://arxiv.org/html/2604.00966v1/${name}`;
    const sizes = (doc: FullText) => {
      const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
      const frames = [...view.container.querySelectorAll<HTMLElement>('.ft-figure-frame')].map(frame => ({ share: frame.style.getPropertyValue('--ft-share'), maxWidth: frame.style.maxWidth }));
      cleanup();
      return frames;
    };
    const base = { abstract: [], references: [], notes: [], conversionErrors: 0, readingIssues: [] };
    const original = sizes({ ...base, source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2604.00966v1', body: figure(published) });
    assert.deepEqual(original, [{ share: '1', maxWidth: '' }, { share: '0.5', maxWidth: '' }]);
    assert.deepEqual(sizes({ ...base, source: 'editor', sourceUrl: 'papertok-editor://build', body: figure(published), passages: { abstract: [], body: ['b0'] } }), original);
    for (const src of [(name: string) => `blob:figure-${name}`, (name: string) => `tauri://localhost/reader-assets/token/build/${name}`]) {
      const converted = sizes({ ...base, source: 'editor', sourceUrl: 'papertok-editor://build', body: figure(src) });
      assert.deepEqual(converted.map(frame => frame.share), ['1', '1']);
      assert.ok(converted.every(frame => frame.maxWidth.includes('px')), 'a build’s own figure keeps its size in pixels');
    }
  } finally { cleanup(); await close(); }
});

test('in the Mac app every display equation is typeset as it mounts, without waiting to be seen; on the web it waits', async t => {
  const waiting: Element[] = [];
  t.mock.method(IntersectionObserver.prototype, 'observe', (target: Element) => { waiting.push(target); });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21623', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [
      { t: 'equation', id: 'near', tex: 'x^2', mathml: '<math><msup><mi>x</mi><mn>2</mn></msup></math>' },
      { t: 'p', children: [{ t: 'text', text: 'Words between the two.' }] },
      { t: 'equation', id: 'far', tex: 'y^2', mathml: '<math><msup><mi>y</mi><mn>2</mn></msup></math>' },
    ],
  };
  const paper = paperLegacyAdapter({ id: '2610.21623', title: 'Display formulas', abstract: '' });
  const show = ({ Article, LanguageContext }: Awaited<ReturnType<typeof loadFullTextArticle>>) =>
    render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper }))));
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  window.temml = temml;
  const append = document.head.append.bind(document.head);
  t.mock.method(document.head, 'append', (...nodes: (Node | string)[]) => {
    append(...nodes);
    for (const node of nodes) {
      if (node instanceof window.HTMLScriptElement && node.src.includes('temml')) node.dispatchEvent(new window.Event('load'));
    }
  });
  const desktop = await loadFullTextArticle();
  try {
    const mac = show(desktop);
    await waitFor(() => {
      for (const id of ['near', 'far']) {
        assert.ok(mac.container.querySelector('#ft-' + id + ' math[display="block"] msup'), id + ' has Temml display markup');
      }
    });
    assert.equal(waiting.some(target => target.closest('.ft-equation')), false, 'no equation waits to come into view');
  } finally {
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    delete window.temml;
    cleanup();
    await desktop.close();
  }
  const browser = await loadFullTextArticle();
  t.after(async () => { cleanup(); await browser.close(); });
  await browser.loadKatex();
  const web = show(browser);
  for (const id of ['near', 'far']) {
    assert.equal(web.container.querySelector(`#ft-${id} .katex`), null);
    assert.ok(web.container.querySelector(`#ft-${id} math`), `${id} keeps its source until it is seen`);
  }
  assert.equal(waiting.filter(target => target.closest('.ft-equation')).length, 2);
});

test('figures and formula pictures are decoded off the main thread, and a figure of known size has it before it loads', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2604.00967v1', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [
      { t: 'figure', id: 'S1.F1', label: 'Figure 1', caption: [{ t: 'text', text: 'A sized figure.' }], images: [{ src: 'https://arxiv.org/html/2604.00967v1/sized.png', width: 640, height: 320 }] },
      { t: 'figure', id: 'S1.F2', label: 'Figure 2', caption: [{ t: 'text', text: 'A figure of unknown size.' }], images: [{ src: 'https://europepmc.org/articles/PMC1/bin/unsized.jpg' }] },
      { t: 'p', children: [{ t: 'formula-image', src: 'https://arxiv.org/html/2604.00967v1/formula.png' }] },
    ],
  };
  const paper = paperLegacyAdapter({ id: '2604.00967', title: 'Pictures', abstract: '' });
  const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  const images = [...view.container.querySelectorAll('img')];
  assert.equal(images.length, 3);
  assert.ok(images.every(image => image.getAttribute('decoding') === 'async'));
  const [sized, unsized] = images;
  assert.deepEqual([sized.getAttribute('width'), sized.getAttribute('height')], ['640', '320']);
  assert.deepEqual([unsized.getAttribute('width'), unsized.getAttribute('height')], [null, null]);
});

test('in the Mac app only an inline formula wider than its line scrolls on its own, measured again when the line narrows', async t => {
  type Resized = (entries: { contentRect: { width: number } }[]) => void;
  const watching = new Map<Element, Resized>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: class {
    notify: Resized;
    constructor(notify: Resized) { this.notify = notify; }
    observe(target: Element) { watching.set(target, this.notify); }
    unobserve() {}
    disconnect() {}
  } });
  // jsdom lays nothing out: a formula is as wide as its letters say, and its box as wide as the line allows.
  let line = 400;
  const width = (element: HTMLElement) => (element.textContent === 'long' ? 900 : 40);
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get(this: HTMLElement) { return width(this); } });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return Math.min(line, width(this)); } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'ResizeObserver', original);
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
    Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
  });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21624', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [{ t: 'p', children: [
      { t: 'math', mathml: '<math><mi>x</mi></math>' }, { t: 'text', text: ' and ' }, { t: 'math', mathml: '<math><mi>long</mi></math>' },
    ] }],
  };
  const paper = paperLegacyAdapter({ id: '2610.21624', title: 'Inline formulas', abstract: '' });
  const show = () => render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  const web = show();
  await act(async () => { await Promise.resolve(); });
  assert.equal(web.container.querySelector('[data-wide]'), null, 'the web measures no formula');
  assert.equal(watching.has(web.container.querySelector('.ft-article')!), false);
  cleanup();
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const view = show();
  await act(async () => { await Promise.resolve(); });
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const [short, long] = view.container.querySelectorAll<HTMLElement>('p .ft-math');
  assert.equal(long.hasAttribute('data-wide'), true);
  assert.equal(short.hasAttribute('data-wide'), false);
  const article = view.container.querySelector('.ft-article')!;
  const resized = watching.get(article);
  assert.ok(resized, 'the text is watched for a change of width');
  resized([{ contentRect: { width: 400 } }]);
  line = 30;
  resized([{ contentRect: { width: 30 } }]);
  await frame();
  assert.equal(short.hasAttribute('data-wide'), true, 'a narrower line makes the short formula overflow too');
  let skipped = true;
  Object.defineProperty(short, 'checkVisibility', { value: (options: CheckVisibilityOptions) => !options.contentVisibilityAuto || !skipped });
  Object.defineProperty(short, 'scrollWidth', { get() {
    assert.ok(!skipped, 'a skipped paragraph must not be forced into layout');
    return width(short);
  } });
  line = 400;
  resized([{ contentRect: { width: 400 } }]);
  await frame();
  assert.equal(short.hasAttribute('data-wide'), true, 'the offscreen paragraph is left alone');
  skipped = false;
  short.closest('p')!.dispatchEvent(Object.assign(new window.Event('contentvisibilityautostatechange'), { skipped }));
  await frame();
  assert.equal(short.hasAttribute('data-wide'), false);
  assert.equal(long.hasAttribute('data-wide'), true);
});

test('two documents with different mathMacros do not share cached formulas and rendering never mutates macros', async t => {
  const { Article, LanguageContext, loadKatex, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  await loadKatex();
  const paper = paperLegacyAdapter({ id: 'macro-cache', title: 'Document macros', authors: [] });
  const bbMacros = { '\\F': '\\mathbb{F}' };
  const calMacros = { '\\F': '\\mathcal{F}' };
  const renderFormula = (id: string, mathMacros?: Record<string, string>) => {
    const doc: FullText = {
      source: 'editor', sourceUrl: `papertok-editor://${id}`, abstract: [], notes: [], references: [], conversionErrors: 0,
      ...(mathMacros ? { mathMacros } : {}),
      body: [{ t: 'p', children: [{ t: 'math', mathml: '', tex: '\\F_p' }] }],
    };
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    const result = {
      mathHtml: view.container.querySelector('p[data-passage] .ft-math')?.innerHTML ?? null,
      codeText: view.container.querySelector('p[data-passage] code')?.textContent ?? null,
    };
    cleanup();
    return result;
  };
  const first = renderFormula('bb', bbMacros);
  const second = renderFormula('cal', calMacros);
  const third = renderFormula('none');
  assert.ok(first.mathHtml, 'first document renders its macro');
  assert.ok(second.mathHtml, 'second document renders its macro');
  assert.notEqual(first.mathHtml, second.mathHtml);
  assert.match(first.mathHtml, /double-struck|𝔽/);
  assert.match(second.mathHtml, /script|ℱ/);
  assert.equal(third.mathHtml, null);
  assert.equal(third.codeText, '\\F_p');
  assert.equal(Object.getPrototypeOf(bbMacros), Object.prototype);
  assert.equal(Object.getPrototypeOf(calMacros), Object.prototype);
  assert.deepEqual(bbMacros, { '\\F': '\\mathbb{F}' });
  assert.deepEqual(calMacros, { '\\F': '\\mathcal{F}' });
});

test('a macro body holding control characters cannot borrow another document’s cached formula', async t => {
  const { Article, LanguageContext, loadKatex, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  await loadKatex();
  const paper = paperLegacyAdapter({ id: 'macro-collision', title: 'Document macros', authors: [] });
  const renderFormula = (id: string, tex: string, mathMacros: Record<string, string>) => {
    const doc: FullText = {
      source: 'editor', sourceUrl: `papertok-editor://${id}`, abstract: [], notes: [], references: [], conversionErrors: 0, mathMacros,
      body: [{ t: 'p', children: [{ t: 'math', mathml: '', tex }] }],
    };
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    const result = {
      mathHtml: view.container.querySelector('p[data-passage] .ft-math')?.innerHTML ?? null,
      codeText: view.container.querySelector('p[data-passage] code')?.textContent ?? null,
    };
    cleanup();
    return result;
  };
  assert.ok(renderFormula('defines-b', '\\B', { '\\A': 'x', '\\B': 'y' }).mathHtml, 'the document that defines the macro draws it');
  const borrowed = renderFormula('lacks-b', '\\B', { '\\A': 'x\u0001\\B\u0002y' });
  assert.equal(borrowed.mathHtml, null);
  assert.equal(borrowed.codeText, '\\B');
  assert.ok(renderFormula('formula-y', 'y', { '\\A': 'x\u0000\\B' }).mathHtml);
  const split = renderFormula('formula-b-y', '\\B\u0000y', { '\\A': 'x' });
  assert.equal(split.mathHtml, null);
});

test('a paper with a large macro dictionary typesets its formulas once, and equal dictionaries share them', async t => {
  const { Article, LanguageContext, loadKatex, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  await loadKatex();
  const typeset = t.mock.method(katex, 'renderToString');
  const paper = paperLegacyAdapter({ id: 'large-dictionary', title: 'Many macros', authors: [] });
  // Real preambles define macros of about this length.
  const dictionary = (last: string) => Object.fromEntries(Array.from({ length: 150 }, (_, index) => {
    const name = `\\m${String.fromCharCode(97 + Math.floor(index / 26), 97 + index % 26)}`;
    return [name, index === 149 ? last : `\\operatorname{operator}_{${index}}\\left(\\mathbf{x}\\right)`];
  }));
  const lastMacro = '\\mft';
  const formulas = Array.from({ length: 300 }, (_, index) => `x_{${index}}`);
  const show = (id: string, mathMacros: Record<string, string>) => {
    const doc: FullText = {
      source: 'editor', sourceUrl: `papertok-editor://${id}`, abstract: [], notes: [], references: [], conversionErrors: 0, mathMacros,
      body: [{ t: 'p', children: [lastMacro, ...formulas].map(tex => ({ t: 'math', mathml: '', tex })) }],
    };
    const before = typeset.mock.callCount();
    const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
    const drawn = view.container.querySelectorAll('p[data-passage] .ft-math');
    assert.equal(drawn.length, 301);
    const result = { typeset: typeset.mock.callCount() - before, last: drawn[0].innerHTML };
    cleanup();
    return result;
  };
  const first = show('first', dictionary('\\mathbb{F}'));
  assert.equal(first.typeset, 301);
  const again = show('again', dictionary('\\mathbb{F}'));
  assert.equal(again.typeset, 0, 'none was dropped to make room for the others');
  assert.equal(again.last, first.last);
  const other = show('other', dictionary('\\mathcal{G}'));
  assert.equal(other.typeset, 301, 'a dictionary that differs in one macro shares nothing');
  assert.notEqual(other.last, first.last);
  assert.equal(show('first-again', dictionary('\\mathbb{F}')).last, first.last);
});

test('in the Mac app formulas revealed together are all read before any is marked, and a skipped group is not searched', async t => {
  type Resized = (entries: { contentRect: { width: number } }[]) => void;
  const watching = new Map<Element, Resized>();
  const observer = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver')!;
  Object.defineProperty(globalThis, 'ResizeObserver', { configurable: true, value: class {
    notify: Resized;
    constructor(notify: Resized) { this.notify = notify; }
    observe(target: Element) { watching.set(target, this.notify); }
    unobserve() {}
    disconnect() {}
  } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const steps: { kind: 'read' | 'write'; formula: Element }[] = [];
  let wide = false;
  const skipped = new Set<Element>();
  const prototype = HTMLElement.prototype;
  Object.defineProperty(prototype, 'scrollWidth', { configurable: true, get(this: HTMLElement) { steps.push({ kind: 'read', formula: this }); return wide ? 900 : 40; } });
  Object.defineProperty(prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { steps.push({ kind: 'read', formula: this }); return 40; } });
  // As in Chromium, a group whose contents are skipped is itself visible, and what it holds is not.
  Object.defineProperty(prototype, 'checkVisibility', { configurable: true, value(this: HTMLElement, options?: CheckVisibilityOptions) {
    const group = this.parentElement?.closest('.ft-group');
    return !(options?.contentVisibilityAuto && group && skipped.has(group));
  } });
  t.after(() => {
    Object.defineProperty(globalThis, 'ResizeObserver', observer);
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    for (const name of ['scrollWidth', 'clientWidth', 'checkVisibility']) Reflect.deleteProperty(prototype, name);
  });
  const toggle = prototype.toggleAttribute;
  t.mock.method(prototype, 'toggleAttribute', function (this: HTMLElement, name: string, force?: boolean) {
    if (name === 'data-wide') steps.push({ kind: 'write', formula: this });
    return toggle.call(this, name, force);
  });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21625', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: Array.from({ length: 25 }, (_, index) => ({ t: 'p', children: [
      { t: 'text', text: `Paragraph ${index} has ` }, { t: 'math', mathml: '<math><mi>x</mi></math>' },
    ] })),
  };
  const paper = paperLegacyAdapter({ id: '2610.21625', title: 'Groups of formulas', abstract: '' });
  const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  await act(async () => { await Promise.resolve(); });
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const groups = [...view.container.querySelectorAll('.ft-group')];
  assert.equal(groups.length, 3);
  const single = [...view.container.querySelectorAll('.ft-math')].find(formula => !formula.closest('.ft-group'))!;
  assert.ok(single, 'the last paragraph stands alone');
  const writesBeforeReads = () => steps.filter((step, index) => step.kind === 'read' && steps[index - 1]?.kind === 'write').length;
  const written = () => new Set(steps.filter(step => step.kind === 'write').map(step => step.formula));

  steps.length = 0;
  wide = true;
  for (const group of groups) {
    group.dispatchEvent(Object.assign(new window.Event('contentvisibilityautostatechange'), { skipped: false }));
    // The browser runs the microtasks of one event before it sends the next.
    await Promise.resolve();
  }
  await frame();
  assert.deepEqual(written(), new Set(groups.flatMap(group => [...group.querySelectorAll('.ft-math')])));
  assert.equal(writesBeforeReads(), 0);

  const [far] = groups;
  skipped.add(far);
  const farFormulas = new Set<Element>(far.querySelectorAll('.ft-math'));
  let searched = 0;
  const query = window.Element.prototype.querySelectorAll;
  t.mock.method(window.Element.prototype, 'querySelectorAll', function (this: Element, selector: string) {
    const found = query.call(this, selector);
    searched += [...found].filter(element => farFormulas.has(element)).length;
    return found;
  });
  steps.length = 0;
  wide = false;
  const resized = watching.get(view.container.querySelector('.ft-article')!)!;
  resized([{ contentRect: { width: 400 } }]);
  resized([{ contentRect: { width: 300 } }]);
  await frame();
  assert.equal(searched, 0, 'the formulas of a skipped group are not looked for');
  assert.equal(steps.some(step => farFormulas.has(step.formula)), false);
  assert.ok(written().has(single), 'a paragraph outside the groups is measured');
  assert.ok([...groups[1].querySelectorAll('.ft-math')].every(formula => written().has(formula)));
  assert.equal(writesBeforeReads(), 0);
});

test('a link within the article lays out what stands around its target before measuring where to land', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  // jsdom has no CSS object; the ids here need no escaping.
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: (id: string) => id } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'CSS'); });
  const words = (text: string) => ({ t: 'p' as const, children: [{ t: 'text' as const, text }] });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2610.21626', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [
      { t: 'p', children: [{ t: 'ref', target: 'E1', children: [{ t: 'text', text: 'Equation 1' }] }] },
      ...Array.from({ length: 8 }, (_, index) => words(`Before ${index}.`)),
      { t: 'equation', id: 'E1', tex: 'x^2', mathml: '<math><mi>x</mi></math>' },
      ...Array.from({ length: 8 }, (_, index) => words(`After ${index}.`)),
    ],
  };
  const paper = paperLegacyAdapter({ id: '2610.21626', title: 'Jumps', abstract: '' });
  const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper }))));
  const target = view.container.querySelector('#ft-E1')!;
  const group = target.closest('.ft-group')!;
  assert.ok(group.previousElementSibling, 'the target is not in the first group');
  const steps: string[] = [];
  const near = () => [group.previousElementSibling, group].every(block => block?.hasAttribute('data-near'));
  Object.defineProperty(target, 'offsetHeight', { configurable: true, get: () => { steps.push(`measured, near ${near()}`); return 40; } });
  t.mock.method(HTMLElement.prototype, 'scrollIntoView', function (this: HTMLElement) {
    steps.push(`landed on ${this.id}, near ${near()}`);
  });
  fireEvent.click(screen.getByRole('link', { name: 'Equation 1' }));
  assert.deepEqual(steps, ['measured, near true', 'landed on ft-E1, near true']);
});

test('temmlMarkup clones macros so Temml prototype mutation does not break KaTeX', () => {
  const macros = { '\\Fp': '\\mathbb{F}_p' };
  const temmlHtml = temmlMarkup(temml, '\\Fp', false, macros);
  assert.match(temmlHtml ?? '', /^<math[\s>]/);
  assert.ok(temmlHtml?.includes('𝔽'));
  assert.equal(Object.getPrototypeOf(macros), Object.prototype);
  const katexHtml = katex.renderToString('\\Fp', { throwOnError: true, macros: { ...macros } });
  assert.match(katexHtml, /class="katex"/);
  assert.ok(katexHtml.includes('double-struck'));
  assert.equal(Object.getPrototypeOf(macros), Object.prototype);
  assert.deepEqual(macros, { '\\Fp': '\\mathbb{F}_p' });
});

test('a PDF-only marker is an English paragraph outside the highlightable passages', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const doc: FullText = { source: 'editor', sourceUrl: 'papertok-editor://revision', lang: 'fr', abstract: [],
    body: [
      { t: 'p', children: [{ t: 'text', text: 'Before' }] },
      { t: 'pdf-only', passages: 1 },
      { t: 'p', children: [{ t: 'text', text: 'After' }] },
    ], references: [], notes: [], conversionErrors: 0 };
  const paper = paperLegacyAdapter({ id: 'editor-marker', title: 'Edited paper', authors: [] });
  let opened = 0;
  const article = (document: FullText) => createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
    createElement(Article, { doc: document, paper, onViewPdf: () => { opened++; } }));
  const view = render(article(doc));
  const marker = screen.getByText('This passage is only in the PDF of My version.');
  assert.equal(marker.tagName, 'P');
  assert.equal(marker.lang, 'en');
  assert.equal(marker.closest('[data-passage]'), null);
  const button = screen.getByRole('button', { name: 'View PDF of My version' });
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.textContent, 'View PDF');
  assert.equal(button.closest('[data-passage]'), null);
  fireEvent.click(button);
  assert.equal(opened, 1);
  if (typeof NodeFilter === 'undefined') {
    Object.defineProperty(globalThis, 'NodeFilter', { configurable: true, value: window.NodeFilter });
    t.after(() => Reflect.deleteProperty(globalThis, 'NodeFilter'));
  }
  const passages = [...view.container.querySelectorAll<HTMLElement>('[data-passage]')];
  assert.deepEqual(passages.map(node => [node.dataset.passage, blockPassage(node)?.quote]), [['e:revision:b0', 'Before'], ['e:revision:b2', 'After']]);
  assert.equal(passageRange(passages[1], 'After')?.toString(), 'After');
  const selection = document.createRange();
  selection.setStartBefore(passages[0]);
  selection.setEndAfter(passages[1]);
  assert.equal(passageClipboardText(selection), 'Before\n\nAfter');
  view.rerender(article({ ...doc, body: [{ t: 'pdf-only', passages: 3 }] }));
  assert.ok(screen.getByText('These 3 passages are only in the PDF of My version.'));
});

test('only the edited article shows the document title and follows the version on screen', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'translated-title', title: 'The original paper', authors: [] });
  const article = (source: FullText['source'], title: string, applied = true) => {
    const doc: FullText = {
      source, sourceUrl: 'https://example.invalid/', lang: 'es',
      passages: { abstract: [], body: ['b0'], ...(applied ? { title: true } : {}) },
      title: { t: 'heading', level: 1, children: [{ t: 'em', children: [{ t: 'text', text: title }] }] },
      body: [{ t: 'p', children: [{ t: 'text', text: 'Body' }] }], abstract: [], references: [], notes: [], conversionErrors: 0,
    };
    return createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement(Article, { doc, paper }));
  };
  const view = render(article('editor', 'El artículo'));
  const title = view.getByRole('heading', { level: 2, name: 'El artículo' });
  assert.equal(title.querySelector('em')?.closest('[lang]')?.getAttribute('lang'), 'es');
  view.rerender(article('editor', 'Otro título'));
  assert.equal(title.textContent, 'Otro título');
  view.rerender(article('editor', 'Inherited title', false));
  assert.equal(title.textContent, 'The original paper');
  view.rerender(article('arxiv', 'Title from the source'));
  assert.equal(title.textContent, 'The original paper');
});

test('a composed Spanish heading and paragraph use their own language in an English article', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const base = { format: 'latexml' as const, source: 'arxiv' as const, url: 'https://arxiv.org/html/2612.00001',
    document: '<html lang="en"><body><article class="ltx_document"><h1 class="ltx_title ltx_title_document" lang="en">A small paper</h1><section class="ltx_section"><p class="ltx_p">The first test passed without trouble.</p><p class="ltx_p">The second test failed.</p></section></article></body></html>' };
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, value: window.DOMParser });
  t.after(() => Reflect.deleteProperty(globalThis, 'DOMParser'));
  const change: PassageChange = {
    id: '0123456789abcdef',
    title: { latex: 'Un artículo', was: { letters: 11, start: 'asmallpaper', end: 'asmallpaper' }, shown: { letters: 10, start: 'unartículo', end: 'unartículo' } },
    operations: [{
      from: 0, to: 0, head: 0, tail: 0, latex: 'La primera prueba pasó sin problemas.', citations: {}, labels: {},
      was: { letters: 32, start: 'thefirsttestpassedwithou', end: 'testpassedwithouttrouble' },
      shown: { letters: 31, start: 'laprimerapruebapasósinpr', end: 'rapruebapasósinproblemas' },
    }],
  };
  const doc = parseReaderBuild({ buildId: 'b1', builtAt: '', sourceRevision: 's1', currentSourceRevision: 's1', stale: false,
    rootFile: 'main.tex', source: 'arxiv', textAvailable: true, passages: { base, changes: [change] } }, []);
  const unknown = structuredClone(doc);
  await enrichEditorDocumentLanguages(unknown, async texts => texts.map(() => 'und'));
  const { queue } = fullTextListen(unknown, { withAbstract: true });
  assert.equal(queue[0].lang, '');
  assert.equal(queue[1].lang ?? unknown.lang, 'en');
  const samples: string[] = [];
  await enrichEditorDocumentLanguages(doc, async texts => { samples.push(...texts); return texts.map(() => 'es'); });
  const paper = paperLegacyAdapter({ id: 'languages', title: 'A small paper', authors: [] });
  render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  assert.equal(screen.getByText('Un artículo').closest('[lang]')?.getAttribute('lang'), 'es');
  assert.equal(screen.getByText('La primera prueba pasó sin problemas.').closest('[lang]')?.getAttribute('lang'), 'es');
  assert.equal(screen.getByText('The second test failed.').closest('[lang]')?.getAttribute('lang'), 'en');
  assert.deepEqual(samples, ['Un artículo', 'La primera prueba pasó sin problemas.']);
  assert.equal(fullTextListen(doc, { withAbstract: true }).queue[0].lang, 'es');
});

test('a failed vector switches to its own alternative and retry leaves working panels mounted', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2604.00967v1', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [{ t: 'figure', label: 'Figure 3', caption: [{ t: 'text', text: 'Independent panels.' }], images: [
      { src: 'https://arxiv.org/html/2604.00967v1/a.svg', fallback: 'https://arxiv.org/html/2604.00967v1/a.png', alt: 'Panel A' },
      { src: 'https://arxiv.org/html/2604.00967v1/b.png', alt: 'Panel B' },
    ] }],
  };
  const paper = paperLegacyAdapter({ id: '2604.00967', title: 'Pictures', abstract: '' });
  render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  const panel = () => screen.getByAltText('Panel A');
  const other = screen.getByAltText('Panel B');
  fireEvent.error(panel());
  assert.equal(panel().getAttribute('src'), 'https://arxiv.org/html/2604.00967v1/a.png');
  assert.equal(screen.queryByText('Retry image'), null);
  fireEvent.error(panel());
  fireEvent.click(screen.getByRole('button', { name: 'Retry image' }));
  assert.equal(screen.getByAltText('Panel B'), other);
  assert.equal(panel().getAttribute('src'), 'https://arxiv.org/html/2604.00967v1/a.svg');
  fireEvent.load(panel());
  assert.equal(screen.queryByText('Retry image'), null);
});

test('a refused diagram keeps its own panel caption and leaves the next panel’s notes in place', async t => {
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const doc: FullText = {
    source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2512.21046v1', abstract: [], notes: [], references: [], conversionErrors: 0,
    body: [{ t: 'figure', label: 'Figure 1', caption: [], images: [
      { src: '', panelIndex: 1, id: 'A', caption: [{ t: 'text', text: 'Missing panel.' }] },
      { src: 'https://arxiv.org/html/2512.21046v1/b.png', panelIndex: 2, id: 'B', caption: [{ t: 'text', text: 'Visible panel.' }] },
    ] }],
  };
  const paper = paperLegacyAdapter({ id: '2512.21046', title: 'Panels', abstract: '' });
  const view = render(createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })));
  assert.equal(view.container.querySelector('#ft-A img'), null);
  assert.equal(view.container.querySelector('#ft-A figcaption')?.getAttribute('data-passage'), 'b0:panel:1');
  assert.equal(view.container.querySelector('#ft-B figcaption')?.getAttribute('data-passage'), 'b0:panel:2');
  assert.ok(screen.getByText('Part of Figure 1 is missing from the text version.'));
});
