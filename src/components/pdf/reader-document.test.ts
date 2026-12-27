import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, createRef, useState, type ComponentRef } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { loadFullTextArticle } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import type { FullText } from '../../utils/full-text.ts';

const paper = paperLegacyAdapter({ id: 'version-motion', title: 'Version comparison', authors: [] });
const doc = (source: 'arxiv' | 'editor', first: string, second: string): FullText => ({
  source, sourceUrl: 'https://arxiv.org/html/2612.00001', notes: [], references: [], abstract: [], conversionErrors: 0,
  body: [{ t: 'p', children: [{ t: 'text', text: first }] }, { t: 'p', children: [{ t: 'text', text: second }] }],
});

test('both directions compare in place and keyboard restores the original without animation', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));
  const { ReaderDocument, LanguageContext, close } = await loadFullTextArticle();
  const rect = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 600, width: 600, height, x: 0, y: top, toJSON() {} });
  t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    return rect(100, this.className === 'ft-scroll' ? 600 : 100);
  });
  const original = doc('arxiv', 'Original paragraph.', 'Unchanged.');
  const translated = doc('editor', 'Párrafo traducido.', 'Unchanged.');
  function Reader({ document, transition }: { document: FullText; transition: 'switch' | 'instant' }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll', ref: setScroller }, createElement(ReaderDocument, { scroller, doc: document, paper, transition, readerActive: true })));
  }
  try {
    const view = render(createElement(Reader, { document: original, transition: 'switch' }));
    const scroller = view.container.firstElementChild;
    view.rerender(createElement(Reader, { document: translated, transition: 'switch' }));
    assert.equal(view.getByText('Párrafo traducido.').getAttribute('data-revision-reveal'), 'fade');
    assert.equal(view.getByText('Unchanged.').getAttribute('data-revision-reveal'), null);
    view.rerender(createElement(Reader, { document: original, transition: 'switch' }));
    assert.equal(view.getByText('Original paragraph.').getAttribute('data-revision-reveal'), 'fade');
    assert.equal(view.container.firstElementChild, scroller, 'the scroll region stays mounted');
    view.rerender(createElement(Reader, { document: translated, transition: 'instant' }));
    assert.equal(view.container.querySelector('[data-revision-reveal]'), null);
  } finally { cleanup(); await close(); }
});

test('a revision received under Listen keeps its last visible reading anchor without measuring skipped content', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));
  const { ReaderDocument, LanguageContext, close } = await loadFullTextArticle();
  let hidden = false;
  let hiddenMeasurements = 0;
  t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    const scroller = this.closest<HTMLElement>('.ft-scroll');
    if (hidden && this.dataset.passage) hiddenMeasurements++;
    const second = this.textContent === 'Current paragraph.';
    const changed = scroller?.textContent?.includes('Translated opening.');
    const top = this.className === 'ft-scroll' ? 100 : (second ? changed ? 550 : 400 : 100) - (scroller?.scrollTop ?? 0);
    return { top: hidden ? 0 : top, bottom: hidden ? 0 : top + 100, left: 0, right: 600, width: 600, height: 100, x: 0, y: top, toJSON() {} };
  });
  const original = doc('arxiv', 'Opening.', 'Current paragraph.');
  const translated = doc('editor', 'Translated opening.', 'Current paragraph.');
  function Reader({ document, active, transition = 'revision' }: { document: FullText; active: boolean; transition?: 'revision' | 'instant' }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll', ref: setScroller }, createElement(ReaderDocument, { scroller, doc: document, paper, transition, readerActive: active })));
  }
  try {
    const view = render(createElement(Reader, { document: original, active: true }));
    const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
    scroller.scrollTop = 320;
    view.rerender(createElement(Reader, { document: original, active: false }));
    hidden = true;
    view.rerender(createElement(Reader, { document: translated, active: false }));
    assert.equal(hiddenMeasurements, 0, 'hidden article geometry is not meaningful');
    assert.equal(scroller.scrollTop, 320);
    hidden = false;
    view.rerender(createElement(Reader, { document: translated, active: true, transition: 'instant' }));
    assert.equal(scroller.scrollTop, 470);
    assert.equal(view.getByText('Current paragraph.').getBoundingClientRect().top, 80);
    assert.equal(scroller.querySelector('[data-revision-reveal]'), null, 'returning from Listen does not replay a background edit');
  } finally { cleanup(); await close(); }
});

test('coming back to the same Text after resizing the column in PDF keeps the line in view', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));
  const { ReaderDocument, LanguageContext, close } = await loadFullTextArticle();
  const original = doc('arxiv', 'Opening.', 'Current paragraph.');
  function Reader({ active, held }: { active: boolean; held?: boolean }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'pdf-stage' }, createElement('div', { className: 'ft-scroll', ref: setScroller },
        createElement(ReaderDocument, { scroller, doc: original, held, paper, transition: 'instant', readerActive: active, nativeLayout: true }))));
  }
  try {
    const view = render(createElement(Reader, { active: true }));
    const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
    const text = view.getByText('Current paragraph.').firstChild!;
    scroller.scrollTop = 320;
    scroller.getBoundingClientRect = () => new window.DOMRect(0, 40, 760, 500);
    let line = 366;
    const rect = () => new window.DOMRect(8, line - scroller.scrollTop, 7, 22);
    Object.defineProperty(globalThis, 'Text', { configurable: true, value: window.Text });
    Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: () => ({ offsetNode: text, offset: 2 }) });
    Object.defineProperty(window.Range.prototype, 'getBoundingClientRect', { configurable: true, value: rect });
    t.after(() => {
      Reflect.deleteProperty(globalThis, 'Text');
      Reflect.deleteProperty(document, 'caretPositionFromPoint');
      Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect');
    });
    view.rerender(createElement(Reader, { active: false }));
    line += 196;
    view.rerender(createElement(Reader, { active: true }));
    assert.equal(rect().top, 46, 'the same character returns to its former screen position');
    view.rerender(createElement(Reader, { active: false }));
    line -= 196;
    view.rerender(createElement(Reader, { active: true }));
    assert.equal(scroller.scrollTop, 320, 'the wider column brings back the original scroll offset');
    view.rerender(createElement(Reader, { active: true, held: true }));
    line += 94;
    view.rerender(createElement(Reader, { active: true }));
    assert.equal(rect().top, 46, 'Back from the author page restores the line after a sidebar toggle');
  } finally { cleanup(); await close(); }
});

test('Show in Reader reveals the ready revision when returning from Editor, including its first opening', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [] }));
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: false, media, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
  const { ReaderDocument, LanguageContext, close } = await loadFullTextArticle();
  t.mock.method(HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    return { top: 100, bottom: 700, left: 0, right: 600, width: 600, height: 600, x: 0, y: 100, toJSON() {} };
  });
  const original = doc('arxiv', 'Original paragraph.', 'Unchanged.');
  const translated = doc('editor', 'Párrafo traducido.', 'Unchanged.');
  function Reader({ document, active }: { document: FullText; active: boolean }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll', ref: setScroller }, createElement(ReaderDocument, { scroller, doc: document, paper, transition: 'revision', readerActive: active })));
  }
  try {
    for (const visited of [true, false]) {
      const view = render(createElement(Reader, { document: original, active: visited }));
      if (visited) view.rerender(createElement(Reader, { document: original, active: false }));
      view.rerender(createElement(Reader, { document: translated, active: true }));
      assert.equal(view.getByText('Párrafo traducido.').getAttribute('data-revision-reveal'), 'sweep');
      assert.equal(view.getByText('Unchanged.').getAttribute('data-revision-reveal'), null);
      view.unmount();
    }
  } finally { cleanup(); await close(); }
});


test('a pending long revision keeps the original available, then reuses both complete native articles', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  if (!Object.hasOwn(Element.prototype, 'ariaOwnsElements')) {
    Object.defineProperty(Element.prototype, 'ariaOwnsElements', { configurable: true, get() { return null; } });
    t.after(() => { Reflect.deleteProperty(Element.prototype, 'ariaOwnsElements'); });
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [], results: [], meta: { count: 0 } }));
  const observed = new Set<Element>();
  t.mock.method(IntersectionObserver.prototype, 'observe', (element: Element) => { observed.add(element); });
  const { ReaderDocument, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const formulas = (source: 'arxiv' | 'editor', letter: string): FullText => ({
    ...doc(source, '', ''), sourceUrl: source === 'editor' ? 'papertok-editor://later' : 'https://arxiv.org/html/sample',
    body: Array.from({ length: 130 }, (_, i) => ({ t: 'equation', id: `eq-${i}`, mathml: `<math><mi>${letter}</mi><mn>${i}</mn></math>` })),
  });
  const original = formulas('arxiv', 'x'), edited = formulas('editor', 'y');
  original.body.push({ t: 'p', children: [{ t: 'ref', target: 'r1', cites: true, children: [{ t: 'text', text: '[1]' }] }] });
  original.references.push({ id: 'r1', label: '1', title: 'Visible reference', text: '', authors: [] });
  edited.body.push({ t: 'figure', id: 'fig1', label: 'Figure 1', images: [{ src: 'data:image/png;base64,AA==' }], caption: [] });
  const controller = createRef<ComponentRef<typeof ReaderDocument>>();
  function Reader({ document, active = true }: { document: FullText; active?: boolean }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll', ref: setScroller, tabIndex: 0 }, createElement(ReaderDocument, {
        ref: controller, scroller, doc: document, paper, transition: 'instant', readerActive: active, nativeLayout: true,
      }))));
  }
  const view = render(createElement(Reader, { document: original }));
  const shown = () => view.container.querySelector('[data-reader-current]')!;
  const spare = () => view.container.querySelector('[data-reader-staged]')!;
  const parked = (slot: Element) => Boolean(slot.id) && [...view.container.querySelectorAll('[aria-hidden="true"][aria-owns]')]
    .some(owner => owner.getAttribute('aria-owns') === slot.id);
  const oldEquation = shown().querySelector('math');
  let ready = false;
  act(() => {
    const preparing = controller.current!.prepare(edited, () => true);
    assert.ok(preparing);
    void preparing.then(() => { ready = true; });
  });
  assert.equal(ready, false);
  assert.equal(shown().querySelector('math'), oldEquation);
  assert.ok(parked(spare()));
  assert.equal(parked(shown()), false);
  for (let frame = 0; !ready && frame <= edited.body.length; frame++) {
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  }
  assert.equal(ready, true);
  const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 4800 });
  scroller.scrollTop = 850;
  view.rerender(createElement(Reader, { document: original, active: false }));
  assert.ok(parked(shown()));
  assert.equal(shown().querySelector('button')?.tabIndex, -1);
  assert.equal(scroller.querySelector<HTMLElement>('.ft-version-reserve')!.style.height, '4800px');
  view.rerender(createElement(Reader, { document: original }));
  assert.equal(parked(shown()), false);
  assert.equal(shown().querySelector('button')?.tabIndex, 0);
  assert.equal(scroller.scrollTop, 850);
  assert.equal(spare().querySelectorAll('math').length, 130);
  assert.equal(shown().querySelector('math'), oldEquation);
  assert.ok([...spare().querySelectorAll('button')].every(button => button.tabIndex < 0));
  const image = spare().querySelector('img[loading="lazy"]')!;
  assert.ok(image);
  assert.equal(observed.has(image), false);
  const citation = view.getByRole('link', { name: '[1]' });
  fireEvent.click(citation);
  const tray = await view.findByRole('dialog', { name: 'Visible reference' });
  tray.querySelector<HTMLElement>('button')!.focus();
  const nextEquation = spare().querySelector('math');
  view.rerender(createElement(Reader, { document: edited }));
  await waitFor(() => assert.ok(document.activeElement === scroller, document.activeElement?.outerHTML.slice(0, 100)));
  assert.equal(observed.has(image), true);
  assert.equal(shown().querySelector('math'), nextEquation);
  assert.equal(shown().querySelector('button')?.tabIndex, 0);
  assert.equal(spare().querySelector('math'), oldEquation);
  assert.equal(parked(shown()), false);
  assert.ok(parked(spare()));
  spare().querySelector<HTMLElement>('a')!.focus();
  assert.equal(document.activeElement, scroller, 'a stale focus request stays out of the parked copy');
  const ids = [...view.container.querySelectorAll('[id]')].map(element => element.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(controller.current!.prepare(original, () => true), undefined);
  view.rerender(createElement(Reader, { document: original }));
  assert.equal(shown().querySelector('math'), oldEquation);
  assert.equal(spare().querySelector('math'), nextEquation);
});

test('a covered prose paper keeps its scroll extent when a math-heavy revision starts and is cancelled', async t => {
  const { ReaderDocument, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const original = doc('arxiv', 'Earlier prose.', 'The paragraph being read.');
  const edited: FullText = { ...original, source: 'editor', sourceUrl: 'papertok-editor://math',
    body: Array.from({ length: 130 }, () => ({ t: 'equation', mathml: '<math><mi>z</mi></math>' })) };
  const controller = createRef<ComponentRef<typeof ReaderDocument>>();
  function Reader({ active }: { active: boolean }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll', ref: setScroller }, createElement(ReaderDocument, {
        ref: controller, scroller, doc: original, paper, transition: 'instant', readerActive: active, nativeLayout: true,
      })));
  }
  const view = render(createElement(Reader, { active: true }));
  const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 4800 });
  scroller.scrollTop = 850;
  view.rerender(createElement(Reader, { active: false }));
  let current = true;
  let preparation: Promise<void> | undefined;
  act(() => { preparation = controller.current!.prepare(edited, () => current); });
  assert.ok(preparation);
  const reserve = scroller.querySelector<HTMLElement>('.ft-version-reserve')!;
  assert.equal(reserve.hidden, false);
  assert.equal(reserve.style.height, '4800px');
  current = false;
  await act(async () => { await preparation; });
  view.rerender(createElement(Reader, { active: true }));
  assert.equal(scroller.scrollTop, 850);
  assert.equal(scroller.querySelector('[data-reader-staged]'), null);
});

test('replacing one edited version with another transfers only the outgoing article and reference tray focus', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [], results: [], meta: { count: 0 } }));
  const { ReaderDocument, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const build = (id: number): FullText => ({
    ...doc('editor', '', ''), sourceUrl: `papertok-editor://build-${id}`,
    references: [{ id: 'r1', label: '1', title: 'Paper reference', text: '', authors: [] }],
    body: [{ t: 'p', children: [{ t: 'ref', target: 'r1', cites: true, children: [{ t: 'text', text: '[1]' }] }] },
      { t: 'p', children: Array.from({ length: 130 }, () => ({ t: 'math', mathml: '<math><mi>x</mi></math>' })) }],
  });
  const controller = createRef<ComponentRef<typeof ReaderDocument>>();
  function Reader({ document }: { document: FullText }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('button', null, 'Reader toolbar'),
      createElement('div', { className: 'ft-scroll', ref: setScroller, tabIndex: 0 }, createElement(ReaderDocument, {
        ref: controller, scroller, doc: document, paper, transition: 'instant', readerActive: true, nativeLayout: true,
      }))));
  }
  const view = render(createElement(Reader, { document: build(0) }));
  const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
  const toolbar = view.getByRole('button', { name: 'Reader toolbar' });
  for (const [index, owner] of ['citation', 'tray', 'toolbar'].entries()) {
    await t.test(owner, async () => {
      const next = build(index + 1);
      let prepared: Promise<void> | undefined;
      act(() => { prepared = controller.current!.prepare(next, () => true); });
      assert.ok(prepared);
      await act(async () => { await prepared; });
      const link = view.getByRole('link', { name: '[1]' });
      if (owner === 'tray') {
        fireEvent.click(link);
        const tray = await view.findByRole('dialog', { name: 'Paper reference' });
        tray.querySelector<HTMLElement>('button')!.focus();
      } else {
        (owner === 'toolbar' ? toolbar : link).focus();
      }
      view.rerender(createElement(Reader, { document: next }));
      assert.equal(link.isConnected, false);
      const expected = owner === 'toolbar' ? toolbar : scroller;
      await waitFor(() => assert.ok(document.activeElement === expected, document.activeElement?.outerHTML.slice(0, 100)));
    });
  }
});

/** A paper long enough to mount in parts: a link to its last section, many paragraphs, that section, a reference. */
const longPaper = (paragraphs: number): FullText => ({
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2612.00002', notes: [], conversionErrors: 0,
  abstract: [{ t: 'p', children: [{ t: 'text', text: 'Abstract text.' }] }],
  references: [{ id: 'r-last', label: '1', title: 'Last reference', text: '', authors: [] }],
  body: [
    { t: 'p', children: [{ t: 'ref', target: 's-last', children: [{ t: 'text', text: 'see the last section' }] }] },
    ...Array.from({ length: paragraphs }, (_, index) => ({ t: 'p' as const, children: [{ t: 'text' as const, text: `Paragraph ${index + 1}.` }] })),
    { t: 'heading', id: 's-last', level: 2, children: [{ t: 'text', text: 'Last section' }] },
  ],
});

async function fillingReader(t: import('node:test').TestContext, document: FullText, { nativeLayout = true, fills = true } = {}) {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ items: [], results: [], meta: { count: 0 } }));
  const { ReaderDocument, ReaderActiveContext, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => { cleanup(); await close(); });
  const controller = createRef<ComponentRef<typeof ReaderDocument>>();
  const filled: (FullText | null)[] = [];
  type Cover = 'held' | 'parked' | 'closing';
  function Reader({ shown, active, cover }: { shown: FullText; active: boolean; cover?: Cover }) {
    const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
    return createElement(MemoryRouter, null, createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement(ReaderActiveContext.Provider, { value: !cover },
        createElement('div', { className: 'ft-scroll', ref: setScroller, tabIndex: 0 }, createElement(ReaderDocument, {
          ref: controller, scroller, doc: shown, paper, transition: 'instant', readerActive: active, nativeLayout,
          held: cover === 'held', parked: cover === 'parked', fillsInFrames: () => fills, onFilled: doc => { filled.push(doc); },
        })))));
  }
  const view = render(createElement(Reader, { shown: document, active: true }));
  const paragraphs = () => view.queryAllByText(/^Paragraph \d+\.$/).length;
  const frame = () => act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  return { view, controller, filled, paragraphs, frame,
    rerender: (shown: FullText, active = true, cover?: Cover) => view.rerender(createElement(Reader, { shown, active, cover })) };
}

test('the Mac reader mounts a long text over several frames, below the place being read, and reports it whole once', async t => {
  const paper = longPaper(80);
  const { view, filled, paragraphs, frame } = await fillingReader(t, paper);
  const first = paragraphs();
  assert.ok(view.getByText('Abstract text.'), 'the abstract is in the first commit');
  assert.ok(first > 0 && first < 80, `the first commit holds a first screenful, not ${first} paragraphs`);
  assert.equal(view.queryByText('Last reference'), null);
  assert.deepEqual(filled, [null]);
  const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
  scroller.scrollTop = 120;
  const counts = [first];
  for (let frames = 0; !view.queryByText('Last reference') && frames < 200; frames++) {
    await frame();
    counts.push(paragraphs());
  }
  assert.ok(view.getByText('Last reference'));
  assert.equal(paragraphs(), 80);
  assert.ok(counts.length > 2, 'more than one frame mounted the rest');
  assert.ok(counts.every((count, index) => index === 0 || count >= counts[index - 1]), 'blocks are only ever added');
  assert.equal(scroller.scrollTop, 120, 'filling never sets the scroll position');
  assert.deepEqual(filled, [null, paper]);
  await frame();
  assert.deepEqual(filled, [null, paper]);
});

test('a text mounted in parts mounts each block once and ends as the same text mounted at once', async t => {
  const paper: FullText = {
    ...longPaper(150),
    notes: Array.from({ length: 40 }, (_, index) => ({ id: `n${index}`, label: `${index + 1}`, content: [{ t: 'text', text: `Note ${index + 1}.` }] })),
    references: Array.from({ length: 70 }, (_, index) => ({ id: `r${index}`, label: `${index + 1}`, title: `Reference ${index + 1}`, text: '', authors: [] })),
  };
  const parts = await fillingReader(t, paper);
  const blocks = () => [...parts.view.container.querySelectorAll('.ft-article :is(p, li, h2)')];
  const mounted = new Set(blocks());
  let frames = 0;
  for (; !parts.view.queryByText('Reference 70') && frames < 300; frames++) {
    await parts.frame();
    for (const block of blocks()) mounted.add(block);
  }
  assert.ok(frames > 1, 'the text was mounted over more than one frame');
  assert.deepEqual(parts.filled, [null, paper]);
  assert.ok([...mounted].every(block => block.isConnected), 'no block was mounted again in place of one mounted before');
  assert.equal(mounted.size, blocks().length);
  const inParts = parts.view.container.querySelector('.ft-article')!.innerHTML;
  cleanup();
  const atOnce = await fillingReader(t, paper, { fills: false });
  assert.equal(atOnce.view.container.querySelector('.ft-article')!.innerHTML, inParts);
});

test('a scroll while the text fills, with no more of it mounted below the window, mounts the rest at once', async t => {
  const paper = longPaper(80);
  const { view, filled, paragraphs, frame } = await fillingReader(t, paper);
  assert.ok(paragraphs() < 80);
  act(() => { view.container.querySelector('.ft-scroll')!.dispatchEvent(new window.Event('scroll')); });
  assert.equal(paragraphs(), 80);
  assert.ok(view.getByText('Last reference'));
  assert.deepEqual(filled, [null, paper]);
  await frame();
  assert.deepEqual(filled, [null, paper]);
});

test('a scroll with text mounted well below the window leaves it filling in parts; near the end of that text it mounts the rest at once', async t => {
  const paper = longPaper(80);
  const { view, filled, paragraphs, frame } = await fillingReader(t, paper);
  const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
  // Thirteen windows of text are mounted below the one read.
  let top = 0;
  Object.defineProperties(scroller, {
    scrollHeight: { get: () => 10_000 }, clientHeight: { get: () => 700 },
    scrollTop: { get: () => top, set: (value: number) => { top = value; } },
  });
  const first = paragraphs();
  assert.ok(first < 80);
  act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
  assert.equal(paragraphs(), first, 'the scroll mounted nothing by itself');
  await frame();
  const next = paragraphs();
  assert.ok(next > first && next < 80, `the next frame mounted the next part, not ${next - first} paragraphs`);
  assert.deepEqual(filled, [null]);
  // Less than a window of text is left below.
  top = 9_000;
  act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
  assert.equal(paragraphs(), 80);
  assert.ok(view.getByText('Last reference'));
  assert.deepEqual(filled, [null, paper]);
});

test('a text being scrolled as it fills mounts smaller parts, and larger ones again once the scroll rests', async t => {
  // Each part takes 8 ms to mount and lay out, on a clock the test moves.
  let now = 1_000;
  t.mock.method(performance, 'now', () => now);
  const height = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'offsetHeight')!;
  Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { now += 8; return 0; } });
  t.after(() => { Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', height); });
  const { view, paragraphs, frame } = await fillingReader(t, longPaper(600));
  const scroller = view.container.querySelector<HTMLElement>('.ft-scroll')!;
  // Text is always mounted well below the window: no scroll mounts the rest at once.
  Object.defineProperties(scroller, { scrollHeight: { get: () => 100_000 }, clientHeight: { get: () => 700 } });
  const part = async (scrolled: boolean) => {
    const before = paragraphs();
    if (scrolled) act(() => { scroller.dispatchEvent(new window.Event('scroll')); });
    await frame();
    return paragraphs() - before;
  };
  // The size of a part is decided as the one before it ends.
  const scrolled = [await part(true), await part(true), await part(true)];
  assert.ok(scrolled[1] < scrolled[0] && scrolled[2] < scrolled[1], `parts shrink while the text is scrolled: ${scrolled.join(', ')}`);
  assert.ok(scrolled[2] >= 1);
  now += 1_000;
  const rested = [await part(false), await part(false), await part(false)];
  assert.ok(rested[1] > rested[0] && rested[2] > rested[1], `parts grow once the scroll rests: ${rested.join(', ')}`);
});

test('the wheel is not listened to on the text: only the scroll it makes is', async t => {
  const added: string[] = [];
  const add = window.HTMLElement.prototype.addEventListener;
  t.mock.method(window.HTMLElement.prototype, 'addEventListener', function (this: HTMLElement, type: string, ...rest: unknown[]) {
    if (this.classList.contains('ft-scroll')) added.push(type);
    return Reflect.apply(add, this, [type, ...rest]);
  });
  const { view, paragraphs } = await fillingReader(t, longPaper(80));
  const first = paragraphs();
  assert.ok(first < 80);
  // In WebKit a wheel listener added to or taken off the scroller restyles the whole text under it.
  assert.ok(added.includes('scroll'));
  assert.deepEqual(added.filter(type => type === 'wheel'), []);
  act(() => { view.container.querySelector('.ft-scroll')!.dispatchEvent(new window.WheelEvent('wheel', { deltaY: 40 })); });
  assert.equal(paragraphs(), first);
});

for (const cover of ['PDF', 'profile'] as const) test(`a text filling under a ${cover} waits and resumes when uncovered`, async t => {
  const paper = longPaper(80);
  const { view, filled, paragraphs, frame, rerender } = await fillingReader(t, paper);
  const first = paragraphs();
  assert.ok(first < 80);
  if (cover === 'PDF') rerender(paper, false);
  else {
    rerender(paper, true, 'held');
    await frame();
    assert.equal(paragraphs(), first, 'the arriving profile gets the first frame');
    rerender(paper, true, 'parked');
  }
  act(() => { view.container.querySelector('.ft-scroll')!.dispatchEvent(new window.Event('scroll')); });
  for (let frames = 0; frames < 10; frames++) await frame();
  assert.equal(paragraphs(), first, 'nothing more is mounted while the text is out of sight');
  assert.deepEqual(filled, [null]);
  rerender(paper, true);
  for (let frames = 0; !view.queryByText('Last reference') && frames < 200; frames++) await frame();
  assert.equal(paragraphs(), 80);
  assert.deepEqual(filled, [null, paper]);
});

test('finishing now mounts the rest of the text in one commit', async t => {
  const paper = longPaper(80);
  const { view, controller, filled, paragraphs, frame } = await fillingReader(t, paper);
  assert.ok(paragraphs() < 80);
  act(() => { controller.current!.complete(); });
  assert.equal(paragraphs(), 80);
  assert.ok(view.getByText('Last reference'));
  assert.deepEqual(filled, [null, paper]);
  await frame();
  assert.deepEqual(filled, [null, paper]);
});

test('a link to a section not mounted yet lands on it', async t => {
  // jsdom has no CSS namespace, which the article uses to find a link's target.
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { supports: () => false, escape: (id: string) => id.replace(/[^\w-]/g, character => `\\${character}`) } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'CSS'); });
  const { view } = await fillingReader(t, longPaper(80));
  assert.equal(view.queryByRole('heading', { name: 'Last section' }), null);
  fireEvent.click(view.getByRole('link', { name: 'see the last section' }));
  const heading = view.getByRole('heading', { name: 'Last section' });
  assert.equal(document.activeElement, heading);
});

test('a hidden window, which gets no frames, mounts the rest at once', async t => {
  const { view, filled, paragraphs } = await fillingReader(t, longPaper(80));
  assert.ok(paragraphs() < 80);
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  t.after(() => { Reflect.deleteProperty(document, 'hidden'); });
  await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
  assert.equal(paragraphs(), 80);
  assert.ok(view.getByText('Last reference'));
  assert.equal(filled.length, 2);
});

test('the web, and a Mac reader restoring a place, mount the whole text in the first commit', async t => {
  for (const options of [{ nativeLayout: false }, { nativeLayout: true, fills: false }]) {
    await t.test(JSON.stringify(options), async t => {
      const paper = longPaper(80);
      const { view, filled, paragraphs } = await fillingReader(t, paper, options);
      assert.equal(paragraphs(), 80);
      assert.ok(view.getByText('Last reference'));
      assert.deepEqual(filled, [paper]);
    });
  }
});

test('a text replaced or closed while it fills is never reported whole', async t => {
  const first = longPaper(80);
  const next = { ...longPaper(40), sourceUrl: 'https://arxiv.org/html/2612.00003' };
  const { filled, paragraphs, frame, rerender } = await fillingReader(t, first);
  assert.ok(paragraphs() < 80);
  rerender(next);
  assert.equal(paragraphs(), 40, 'the text that replaces it mounts in one commit');
  assert.deepEqual(filled, [null, next]);
  for (let frames = 0; frames < 5; frames++) await frame();
  assert.equal(paragraphs(), 40, 'no frame left over from the first text adds to the second');
  assert.deepEqual(filled, [null, next]);

  cleanup();
  const closing = await fillingReader(t, first);
  assert.ok(closing.paragraphs() < 80);
  const mounted = closing.paragraphs();
  closing.rerender(first, true, 'closing');
  for (let frames = 0; frames < 5; frames++) await closing.frame();
  assert.equal(closing.paragraphs(), mounted, 'the exit keeps the text visible without laying out more of it');
  closing.view.unmount();
  for (let frames = 0; frames < 5; frames++) await closing.frame();
  assert.deepEqual(closing.filled, [null], 'a closed reader mounts and reports nothing more');
});

test('a version prepared while the first text fills mounts that text whole first', async t => {
  if (!Object.hasOwn(Element.prototype, 'ariaOwnsElements')) {
    Object.defineProperty(Element.prototype, 'ariaOwnsElements', { configurable: true, get() { return null; } });
    t.after(() => { Reflect.deleteProperty(Element.prototype, 'ariaOwnsElements'); });
  }
  const original = longPaper(80);
  const edited: FullText = { ...longPaper(0), source: 'editor', sourceUrl: 'papertok-editor://later',
    body: Array.from({ length: 130 }, (_, i) => ({ t: 'equation', id: `eq-${i}`, mathml: `<math><mi>y</mi><mn>${i}</mn></math>` })) };
  const { view, controller, filled, paragraphs, frame, rerender } = await fillingReader(t, original);
  assert.ok(paragraphs() < 80);
  let ready = false;
  act(() => {
    const preparing = controller.current!.prepare(edited, () => true);
    assert.ok(preparing);
    void preparing.then(() => { ready = true; });
  });
  const shown = () => view.container.querySelector('[data-reader-current]')!;
  assert.equal(paragraphs(), 80);
  assert.ok(shown().querySelector('#ft-s-last'));
  assert.deepEqual(filled, [null, original]);
  for (let frames = 0; !ready && frames <= edited.body.length; frames++) await frame();
  assert.equal(ready, true);
  rerender(edited);
  assert.equal(shown().querySelectorAll('math').length, 130);
  assert.deepEqual(filled, [null, original, edited]);
});
