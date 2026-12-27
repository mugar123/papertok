import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, useRef, useState } from 'react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadRelatedPapersSheet } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';

async function loadDesktopSheet(t: import('node:test').TestContext) {
  mockDesktop(() => null);
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { CSS: window.CSS, HTMLAnchorElement: window.HTMLAnchorElement, DOMRect: window.DOMRect, matchMedia: window.matchMedia });
  const { close, ...modules } = await loadRelatedPapersSheet();
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(document, 'fonts');
    for (const key of ['paperTokDesktop', 'CSS', 'HTMLAnchorElement', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, key);
    await close();
  });
  modules.auth.currentUser = { uid: 'reader', getIdToken: async () => 'session' };
  return modules;
}

async function desktopSheet(t: import('node:test').TestContext) {
  const { Sheet, contexts: { LanguageContext, AnalyticsContext, ShellReaderContext }, DesktopPageMenu, DesktopNavigationContext } = await loadDesktopSheet(t);
  return (name: string | Paper, onSelectPaper: (paper: Paper, origin?: HTMLElement | null) => void = () => {}, pointerOpen = false) => {
    const navigation = new DesktopNavigation(history);
    const props = (detail: boolean) => ({
      paper: typeof name === 'string' ? paper(name) : name, onClose() {}, onSelectPaper, pointerOpen, detail: detail ? () => null : undefined,
    });
    const sheet = (detail: boolean) => createElement(LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(AnalyticsContext, { value: { trackEvent: async () => {} } },
        createElement(DesktopNavigationContext, { value: navigation },
          createElement(DesktopPageMenu, null, createElement(Sheet, props(detail))))));
    const frame = (reading: boolean, detail = false) => createElement(ShellReaderContext, { value: reading }, sheet(detail));
    const view = render(frame(false));
    return (reading: boolean, detail = false) => view.rerender(frame(reading, detail));
  };
}

function observePageEnds(t: import('node:test').TestContext, onObserve: (enter: () => void) => void) {
  const originalObserver = globalThis.IntersectionObserver;
  t.after(() => { globalThis.IntersectionObserver = originalObserver; });
  Object.assign(globalThis, { IntersectionObserver: class {
    callback: (entries: { isIntersecting: boolean }[]) => void;
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { this.callback = callback; }
    observe(target: Element) { onObserve(() => this.callback([{ isIntersecting: target.isConnected }])); }
    disconnect() {}
  } });
}

function paper(name: string) {
  return paperLegacyAdapter({ id: name, title: name, doi: '10.1234/' + name, year: 2011, citationCount: 5 });
}

test('a paper keeps its title language in the index and graph header, and Back restores focus without a plot', async t => {
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', (input: string | URL) => Promise.resolve(Response.json({
    references: new URL(input).searchParams.get('doi') === '10.1234/a' ? [{ ...paper('Origen'), language: 'es', year: null }] : [paper('C')],
  })));
  show('A');
  await screen.findByText('No papers to plot yet');
  const entry = () => screen.getByRole('button', { name: /Cited by this paper.*Origen$/ });
  assert.equal(within(entry()).getByText('Origen').closest('[lang]')?.getAttribute('lang'), 'es');
  fireEvent.contextMenu(entry(), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Centre the graph here' }));
  await screen.findByRole('button', { name: /Cited by this paper.*C$/ });
  const centre = screen.getByRole('heading', { name: 'Origen' });
  assert.equal(centre.lang, 'es');
  fireEvent.click(screen.getByRole('button', { name: 'Back to A' }));
  assert.ok(document.activeElement === entry());
});

test('an open citation list releases the window to the Mac reader and returns without losing its place', async t => {
  const show = await desktopSheet(t);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', () => {
    requests++;
    return Promise.resolve(Response.json({ references: [paper('B')] }));
  });
  const reader = show('Reading');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  const title = await screen.findByRole('button', { name: 'Centre the graph on B' });
  reader(true);
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(document.querySelector('[aria-modal="true"]'), null);
  reader(false);
  assert.ok(await screen.findByRole('dialog'));
  assert.ok(await screen.findByRole('button', { name: 'Centre the graph on B' }) === title);
  assert.equal(requests, 1);
});

test('Open paper in a connection menu returns to the original index button', async t => {
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ references: [paper('B')] })));
  let origin: HTMLElement | null | undefined;
  show('A', (_, target) => { origin = target; });
  const entry = await screen.findByRole('button', { name: /Cited by this paper.*B$/ });
  fireEvent.contextMenu(entry, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open paper' }));
  await waitFor(() => assert.ok(origin));
  assert.ok(origin === entry && entry.isConnected);
});

function observePlotSize(t: import('node:test').TestContext) {
  const original = globalThis.ResizeObserver;
  t.after(() => { globalThis.ResizeObserver = original; });
  let resize!: (width: number) => void;
  globalThis.ResizeObserver = class extends original {
    constructor(callback: ResizeObserverCallback) {
      super(callback);
      this.observe = target => {
        if (!target.matches('.graph-viewport')) return;
        resize = width => callback([{
          target, contentRect: new window.DOMRect(0, 0, width, 600),
          borderBoxSize: [], contentBoxSize: [], devicePixelContentBoxSize: [],
        }], this);
      };
    }
  };
  return (width: number) => act(() => resize(width));
}

function nearbyPaper(name: string) {
  return { ...paper(name), year: 2001, citationCount: 2 };
}

test('opening the reader over a zoomed graph preserves the node that opened the paper', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ references: [nearbyPaper('B')] })));
  let origin: HTMLElement | null | undefined;
  const reader = show('A', (_, target) => { origin = target; });
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  resize(800);
  const map = screen.getByRole('group', { name: 'Citation map' });
  fireEvent.keyDown(map, { key: '+' });
  await waitFor(() => assert.ok(parseFloat(map.querySelector<HTMLElement>('.graph-plot')!.style.width) > 800));
  const star = await screen.findByRole('button', { name: 'B, 2001, Cited by this paper, 2 citations' });
  const width = map.querySelector<HTMLElement>('.graph-plot')!.style.width;
  fireEvent.click(star);
  const panel = within(screen.getByRole('complementary', { name: 'Connected papers' }));
  const open = await panel.findByRole('button', { name: 'Open paper' });
  assert.equal(screen.getAllByRole('dialog').length, 1, 'a star keeps the map unobstructed');
  assert.equal(panel.getAllByText('B').length, 1, 'only one copy of the selected connection');
  assert.equal(Boolean(origin), false);
  fireEvent.click(open);
  assert.ok(origin === star);
  reader(true);
  assert.ok(map.closest('[data-under-reader=""][inert]'));
  reader(true, true);
  assert.ok(map.closest('[data-under-reader=""][inert]'));
  assert.ok(!screen.queryByRole('dialog'), 'the reader owns focus until it closes');
  resize(0);
  assert.ok(star.isConnected, 'a hidden plot must not discard the return target');
  reader(false);
  resize(800);
  await screen.findByRole('dialog');
  assert.ok(!map.closest('[data-under-reader]'));
  assert.ok(screen.getByRole('button', { name: 'B, 2001, Cited by this paper, 2 citations' }) === star);
  assert.equal(map.querySelector<HTMLElement>('.graph-plot')!.style.width, width);
});

test('switching rows preserves the reading position through opening and collapsing a paper', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [nearbyPaper('B'), paper('C')],
  })));
  const visits: Array<[string, HTMLElement | null | undefined]> = [];
  const reader = show('A', (item, origin) => { visits.push([item.title, origin]); });
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  resize(800);
  const panel = within(screen.getByRole('complementary', { name: 'Connected papers' }));
  const list = panel.getByRole('list', { name: 'Connection results' });
  list.scrollTop = 42;
  fireEvent.click(await screen.findByRole('button', { name: 'B, 2001, Cited by this paper, 2 citations' }));
  await panel.findByRole('button', { name: 'Open paper' });
  assert.equal(list.scrollTop, 42);
  assert.equal(panel.getByText('B').closest('button')?.getAttribute('aria-expanded'), 'true');
  list.scrollTop = 312;
  const next = panel.getByText('C').closest('button')!;
  fireEvent.click(next);
  assert.equal(visits.length, 0);
  assert.equal(panel.getByText('B').closest('button')?.getAttribute('aria-expanded'), 'false');
  fireEvent.click(panel.getByRole('button', { name: 'Open paper', description: 'C' }));
  assert.equal(visits[0][0], 'C');
  assert.ok(visits[0][1] === next);
  reader(false, true);
  reader(false);
  assert.equal(list.scrollTop, 312);
  assert.ok(next.isConnected);
  assert.equal(next.getAttribute('aria-expanded'), 'true');
  fireEvent.click(screen.getByRole('button', { name: 'C, 2011, Cited by this paper, 5 citations' }));
  assert.equal(next.getAttribute('aria-expanded'), 'false');
  assert.equal(list.scrollTop, 312);
});

test('returning from a paper focuses its new group if its star merged while reading', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ references: ['B', 'C'].map(nearbyPaper) })));
  const frame = show('A', () => frame(false, true));
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  resize(1200);
  const star = screen.getByRole('button', { name: 'C, 2001, Cited by this paper, 2 citations' });
  fireEvent.click(star);
  fireEvent.click(await screen.findByRole('button', { name: 'Open paper' }));
  frame(true, true);
  resize(0);
  frame(false, true);
  resize(320);
  const group = await screen.findByRole('button', { name: 'Show 2 papers at this point' });
  assert.ok(!star.isConnected);
  frame(false);
  assert.ok(document.activeElement === group);
});

test('a paper sharing the centre has its own control, leaving the original noninteractive', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [paper('Shared'), ...[2001, 2002, 2003, 2004].map(year => ({ ...nearbyPaper('Other ' + year), year }))],
  })));
  show({ ...paper('A'), citationCountKnown: true });
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  resize(320);
  const group = await screen.findByRole('button', { name: /Show 1 other paper at this point$/ });
  assert.ok(group.textContent && group.getAttribute('aria-label')?.startsWith(group.textContent));
  const mark = screen.getByRole('group', { name: 'Citation map' }).querySelector('.graph-mark');
  assert.ok(mark && !mark.closest('a,button') && !mark.querySelector('a,button'));
  fireEvent.click(mark);
  assert.ok(!screen.queryByRole('button', { name: 'All connections' }));
  fireEvent.click(group);
  const panel = within(screen.getByRole('complementary', { name: 'Connected papers' }));
  assert.ok(panel.getByRole('button', { name: /Cited by this paper.*Shared$/ }));
  assert.ok(!panel.queryByRole('button', { name: /Cited by this paper.*Other/ }));
});

test('zooming separates the highlighted index rows as their shared point splits', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ references: ['B', 'C'].map(nearbyPaper) })));
  show('A');
  await screen.findByText('B');
  resize(320);
  const map = screen.getByRole('group', { name: 'Citation map' });
  const first = screen.getByRole('button', { name: /Cited by this paper.*B$/ });
  const second = screen.getByRole('button', { name: /Cited by this paper.*C$/ });
  fireEvent.pointerOver(first, { pointerType: 'mouse' });
  assert.ok(first.hasAttribute('data-hover') && second.hasAttribute('data-hover'));
  for (let i = 0; i < 3; i++) fireEvent.keyDown(map, { key: '+' });
  await screen.findByRole('button', { name: 'C, 2001, Cited by this paper, 2 citations' });
  assert.ok(first.hasAttribute('data-hover') && !second.hasAttribute('data-hover'));
  fireEvent.pointerOut(first, { pointerType: 'mouse' });
  assert.ok(!first.hasAttribute('data-hover'));
});

test('a selected paper stays in the panel when regrouped, and Escape focuses the new group', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: ['B', 'C'].map(nearbyPaper),
  })));
  show('A');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  for (const name of ['B', 'C']) {
    resize(1200);
    fireEvent.click(screen.getByRole('button', { name: name + ', 2001, Cited by this paper, 2 citations' }));
    const open = await screen.findByRole('button', { name: 'Open paper' });
    resize(320);
    const group = await screen.findByRole('button', { name: 'Show 2 papers at this point' });
    assert.ok(open.isConnected);
    assert.ok(screen.getByRole('button', { name: 'Open paper', description: name }) === open);
    fireEvent.keyDown(open, { key: 'Escape' });
    assert.ok(!screen.queryByRole('button', { name: 'Open paper' }));
    assert.ok(document.activeElement === group);
  }
});

test('the map keeps focus when a new page groups the focused star', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  let finish!: (response: Response) => void;
  const second = new Promise<Response>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', (input: string | URL) =>
    new URL(input).searchParams.get('page') === '2' ? second : Promise.resolve(Response.json({
      references: [nearbyPaper('B')], nextPage: { page: 2, references: true, citations: false },
    })));
  show('A');
  const more = await screen.findByRole('button', { name: 'Load more connections' });
  resize(320);
  fireEvent.click(more);
  const star = screen.getByRole('button', { name: 'B, 2001, Cited by this paper, 2 citations' });
  act(() => star.focus());
  assert.ok(document.activeElement === star);
  await act(async () => { finish(Response.json({ references: [nearbyPaper('C')] })); });
  await screen.findByRole('button', { name: 'Show 2 papers at this point' });
  assert.ok(document.activeElement === screen.getByRole('group', { name: 'Citation map' }));
});

test('a pointer can return from a new graph centre before its connections arrive', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', (input: string | URL) =>
    new URL(input).searchParams.get('doi') === '10.1234/b' ? pending
      : Promise.resolve(Response.json({ references: [nearbyPaper('B')] })));
  show('A');
  await screen.findByText('B');
  resize(1200);
  const star = () => screen.getByRole('button', { name: 'B, 2001, Cited by this paper, 2 citations' });
  fireEvent.pointerDown(star(), { pointerType: 'mouse' });
  fireEvent.click(star(), { detail: 1 });
  fireEvent.click(await screen.findByRole('button', { name: 'Centre here' }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Back to A' }), { detail: 1 });
  await act(async () => { finish(Response.json({ references: [paper('C')] })); });
  assert.equal(document.activeElement, star());
  assert.ok(screen.getByRole('heading', { name: 'A' }));
  assert.equal(screen.queryByText('C'), null);
});

test('Back focuses the group when the fitted map no longer has a separate star for the chosen paper', async t => {
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', (input: string | URL) => Promise.resolve(Response.json({
    references: new URL(input).searchParams.get('doi') === '10.1234/a' ? ['B', 'C'].map(nearbyPaper) : [paper('D')],
  })));
  show('A');
  await screen.findByText('B');
  resize(320);
  assert.ok(screen.getByRole('button', { name: 'Show 2 papers at this point' }));
  const map = screen.getByRole('group', { name: 'Citation map' });
  fireEvent.keyDown(map, { key: '+' });
  fireEvent.keyDown(map, { key: '+' });
  fireEvent.keyDown(map, { key: '+' });
  fireEvent.click(await screen.findByRole('button', { name: 'C, 2001, Cited by this paper, 2 citations' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Centre here' }));
  await screen.findByRole('button', { name: /Cited by this paper.*D$/ });
  fireEvent.click(screen.getByRole('button', { name: 'Back to A' }));
  assert.ok(document.activeElement === screen.getByRole('button', { name: 'Show 2 papers at this point' }));
});

test('the desktop list only arrives from loading and Back omits a forward button', async t => {
  const show = await desktopSheet(t);
  let finishSecond!: (response: Response) => void;
  const second = new Promise<Response>(resolve => { finishSecond = resolve; });
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    const doi = new URL(input).searchParams.get('doi');
    return doi === '10.1234/b' ? second : Promise.resolve(Response.json({ references: [paper('B'), paper('C')] }));
  });
  show('A');
  const button = (name: string) => screen.getByRole('button', { name });
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  const mapNote = screen.getByRole('searchbox', { name: 'Find connections' });
  fireEvent.click(button('View full list'));
  assert.equal(document.activeElement, button('List'));
  assert.equal(mapNote.isConnected, false);
  assert.equal(document.querySelector('.graph-placeholder-row, .graph-row[data-arriving]'), null);
  fireEvent.pointerDown(button('Centre the graph on B'));
  fireEvent.click(button('Centre the graph on B'));
  assert.equal(screen.getByRole('status').textContent, 'Loading connections…');
  assert.ok(document.querySelector('.graph-placeholder-row'));
  await act(async () => { finishSecond(Response.json({ citations: [paper('D')] })); });
  await screen.findByRole('button', { name: 'Centre the graph on D' });
  assert.equal(screen.getByRole('status').textContent, '1 connection loaded.');
  assert.ok(document.querySelector('.graph-row[data-arriving]'));
  fireEvent.click(button('Map'));
  fireEvent.click(button('List'));
  assert.equal(document.querySelector('.graph-row[data-arriving], .graph-table-wait'), null);
  fireEvent.click(button('Back to A'));
  assert.equal(document.activeElement, button('Centre the graph on B'));
  assert.equal(screen.queryByRole('button', { name: /^Forward to / }), null);
  fireEvent.click(button('Centre the graph on C'));
  fireEvent.click(button('Back to A'));
  assert.equal(screen.queryByRole('button', { name: /^Forward to / }), null);
});

test('centring a cold list brings the papers in where its skeleton stood, in reading order through both sections', async t => {
  const show = await desktopSheet(t);
  let finish!: (page: Response) => void;
  const loading = new Promise<Response>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', (input: string | URL) =>
    new URL(input).searchParams.get('doi') === '10.1234/centre' ? loading
      : Promise.resolve(Response.json({ references: [paper('Centre')] })));
  show('Trail');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Centre the graph on Centre' }));
  fireEvent.click(screen.getByRole('button', { name: 'Centre the graph on Centre' }));
  const wait = document.querySelector('.graph-table-wait')!;
  assert.equal(wait.getAttribute('aria-hidden'), 'true');
  assert.equal(wait.closest('.graph-table')?.getAttribute('aria-busy'), 'true');
  assert.ok(wait.textContent?.includes('Cited by this paper') && wait.textContent.includes('Cites this paper'));
  assert.ok(wait.querySelector('.graph-placeholder-row') && !wait.hasAttribute('data-leaving'));
  await act(async () => { finish(Response.json({
    references: ['R1', 'R2', 'R3'].map(paper), citations: Array.from({ length: 20 }, (_, i) => paper('C' + (i + 1))),
  })); });
  assert.equal(wait.closest('.graph-table')?.getAttribute('aria-busy'), 'false');
  const rows = [...document.querySelectorAll<HTMLElement>('.graph-row')];
  assert.equal(rows.length, 23);
  assert.deepEqual(rows.map(row => row.style.getPropertyValue('--line')), [...Array.from({ length: 16 }, (_, i) => String(i)), ...Array<string>(7).fill('')]);
  assert.ok(wait.isConnected && wait.hasAttribute('data-leaving'), 'the same skeleton dissolves over them');
  await waitFor(() => assert.equal(document.querySelectorAll('.graph-table-wait, [data-arriving]').length, 0), { timeout: 3000 });
  fireEvent.click(screen.getByRole('button', { name: 'Back to Trail' }));
  assert.equal(screen.queryByRole('button', { name: /^Forward to / }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Centre the graph on Centre' }));
  assert.ok(screen.getByText('R3'));
  assert.equal(document.querySelector('.graph-placeholder-row, [data-arriving]'), null);
});

test('a second page landing during the cascade moves no paper out of its turn', async t => {
  const show = await desktopSheet(t);
  const pages = new Map<string, (page: Response) => void>();
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    const query = new URL(input).searchParams;
    return query.get('doi') === '10.1234/centre' ? new Promise<Response>(resolve => { pages.set(query.get('page') ?? '1', resolve); })
      : Promise.resolve(Response.json({ references: [paper('Centre')] }));
  });
  show('Turns');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Centre the graph on Centre' }));
  fireEvent.click(screen.getByRole('button', { name: 'Centre the graph on Centre' }));
  await waitFor(() => assert.ok(pages.has('1')));
  await act(async () => { pages.get('1')!(Response.json({ citations: [paper('C1'), paper('C2')], nextPage: { page: 2, citations: true } })); });
  await waitFor(() => assert.ok(pages.has('2')));
  await act(async () => { pages.get('2')!(Response.json({ citations: [{ ...paper('Most cited'), citationCount: 900 }] })); });
  const turns = [...document.querySelectorAll<HTMLElement>('.graph-row')].map(row => [row.querySelector('.graph-row-title')?.textContent, row.style.getPropertyValue('--line')]);
  assert.deepEqual(turns, [['Most cited', ''], ['C1', '0'], ['C2', '1']]);
});

test('only the rows inside the list window arrive when a page lands', async t => {
  const show = await desktopSheet(t);
  // A 220px window whose rows stand 44px apart, one after another in each section.
  t.mock.method(window.HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    const box = (top: number, height: number) => ({ x: 0, y: top, left: 0, top, width: 800, right: 800, height, bottom: top + height, toJSON() {} });
    if (this.classList.contains('graph-table')) return box(0, 220);
    return box((this.parentElement ? [...this.parentElement.children].indexOf(this) : 0) * 44, 44);
  });
  let finish!: (page: Response) => void;
  const loading = new Promise<Response>(resolve => { finish = resolve; });
  t.mock.method(globalThis, 'fetch', (input: string | URL) => new URL(input).searchParams.get('page') === '2' ? loading
    : Promise.resolve(Response.json({ references: [paper('Reference')], counts: { references: 1, citations: 12 }, nextPage: { page: 2, citations: true } })));
  show('Windowed');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  await act(async () => { finish(Response.json({ citations: Array.from({ length: 12 }, (_, i) => paper('Citing ' + (i + 1))) })); });
  const group = within(screen.getByRole('region', { name: 'Cites this paper' }));
  const arriving = group.getAllByRole('listitem').map(row => row.classList.contains('graph-row-arriving'));
  assert.deepEqual(arriving, Array.from({ length: 12 }, (_, i) => i < 6));
  const held = () => document.querySelectorAll('.graph-row-arriving[data-arrival-held]').length;
  assert.equal(held(), 6, 'they wait at their first frame until painted');
  await waitFor(() => assert.equal(held(), 0));
});

test('opening the list loads the remaining 22 of 72 citations without a click and preserves the first 50', async t => {
  const show = await desktopSheet(t);
  const requests: string[] = [];
  let finish!: (page: Response) => void;
  const remaining = new Promise<Response>(resolve => { finish = resolve; });
  const citations = Array.from({ length: 72 }, (_, i) => paper('Citing-' + (i + 1)));
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    const params = new URL(input).searchParams;
    const page = params.get('page');
    requests.push(page + ':' + (params.get('cursor') ?? ''));
    return page === '2' ? remaining : Promise.resolve(Response.json({
      references: [paper('Reference')], citations: citations.slice(0, 50), counts: { references: 2, citations: 72 },
      nextPage: { page: 2, cursor: 'next+page' },
    }));
  });
  show('Paged');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  assert.deepEqual(requests, ['1:']);
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  const group = within(screen.getByRole('region', { name: 'Cites this paper' }));
  assert.equal(group.getAllByRole('listitem').length, 50);
  assert.ok(group.getByRole('heading', { name: 'Cites this paper 50 of 72 reported papers loaded' }));
  assert.equal(screen.queryByRole('button', { name: 'Load more connections' }), null);
  assert.ok(document.querySelector('section[data-relation="citation"] .graph-placeholder-row'));
  await waitFor(() => assert.deepEqual(requests, ['1:', '2:next+page']));
  await act(async () => { finish(Response.json({ citations: citations.slice(50), counts: { references: 2, citations: 72 } })); });
  assert.equal(group.getAllByRole('listitem').length, 72);
  assert.ok(group.getByText('Citing-1'));
  assert.ok(group.getByText('Citing-72'));
  assert.ok(group.getByRole('heading', { name: 'Cites this paper 72 loaded' }));
  assert.ok(screen.getByRole('heading', { name: 'Cited by this paper 1 of 2 reported papers loaded' }));
  assert.equal(group.getByText('Citing-1').closest('li')?.classList.contains('graph-row-arriving'), false);
  assert.ok(group.getByText('Citing-51').closest('li')?.classList.contains('graph-row-arriving'));
  assert.equal(document.querySelector('.graph-placeholder-row'), null);
});

test('switching from references to citations keeps loading from the visible section', async t => {
  const show = await desktopSheet(t);
  const ends: Array<() => void> = [];
  observePageEnds(t, enter => ends.push(enter));
  const requests: number[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    const page = Number(new URL(input).searchParams.get('page'));
    requests.push(page);
    return Promise.resolve(Response.json({
      references: [paper('Reference ' + page)], citations: [paper('Citation ' + page)],
      nextPage: page < 3 ? { page: page + 1, references: true, citations: true } : null,
    }));
  });
  show('Filtered');
  await screen.findByText('Reference 1');
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  await screen.findByText('Citation 2');
  fireEvent.click(screen.getByRole('tab', { name: /References/ }));
  fireEvent.click(screen.getByRole('tab', { name: /Citations/ }));
  await act(async () => { ends.forEach(enter => enter()); });
  assert.deepEqual(requests, [1, 2, 3]);
  assert.ok(screen.getByText('Citation 3'));
  assert.equal(screen.queryByText('Reference 3'), null);
});

test('rows that sort ahead on later pages preserve the reading position in both sections', async t => {
  const show = await desktopSheet(t);
  let enterEnd!: () => void;
  observePageEnds(t, enter => { enterEnd = enter; });
  // Give the synthetic list a viewport and include the space taken by loading rows.
  t.mock.method(window.HTMLElement.prototype, 'getBoundingClientRect', function (this: HTMLElement) {
    const list = this.closest('.graph-table');
    if (list === this) return new window.DOMRect(0, 0, 800, 200);
    if (!list || !this.matches('li')) return new window.DOMRect();
    const index = [...list.querySelectorAll('li, .graph-placeholder-row')].indexOf(this);
    return new window.DOMRect(0, index * 80 - list.scrollTop, 800, 80);
  });
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    const page = Number(new URL(input).searchParams.get('page'));
    const papers = (kind: string) => Array.from({ length: 3 }, (_, i) =>
      ({ ...paper(kind + ' ' + page + '-' + i), citationCount: page * 10 }));
    return Promise.resolve(Response.json({
      references: papers('Reference'), citations: papers('Citation'),
      nextPage: page < 4 ? { page: page + 1, references: true, citations: true } : null,
    }));
  });
  show('Sorted');
  await screen.findByText('Reference 1-0');
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  await screen.findByText('Reference 2-0');
  const list = screen.getByRole('region', { name: 'Citation list' });
  assert.equal(list.scrollTop, 0);
  for (const kind of ['Reference', 'Citation']) {
    const row = screen.getByText(kind + ' 1-0').closest('li')!;
    list.scrollTop += row.getBoundingClientRect().top - 25;
    await act(async () => { enterEnd(); });
    const section = within(row.closest('section')!);
    const page = kind === 'Reference' ? 3 : 4;
    assert.ok(section.getAllByRole('listitem')[0].textContent?.includes(kind + ' ' + page + '-0'));
    assert.equal(row.getBoundingClientRect().top, 25);
  }
});

test('the list keeps its rows after a failed page and loads later pages as the reader scrolls', async t => {
  const show = await desktopSheet(t);
  let enterEnd!: () => void;
  observePageEnds(t, enter => { enterEnd = enter; });
  const requests: number[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    const page = Number(new URL(input).searchParams.get('page'));
    requests.push(page);
    if (page === 2 && requests.length === 2) return Promise.resolve(new Response(null, { status: 503 }));
    return Promise.resolve(Response.json({ citations: [paper('Page-' + page)],
      nextPage: page < 3 ? { page: page + 1, cursor: 'c' + page } : null }));
  });
  show('Retry');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  const retry = await screen.findByRole('button', { name: 'Retry' });
  assert.ok(screen.getByText('Page-1'));
  retry.focus();
  fireEvent.click(retry);
  await screen.findByText('Page-2');
  assert.equal(document.activeElement, screen.getByRole('button', { name: 'Back from Citation graph' }));
  assert.deepEqual(requests, [1, 2, 2]);
  act(() => enterEnd());
  await screen.findByText('Page-3');
  assert.deepEqual(requests, [1, 2, 2, 3]);
  assert.ok(screen.getByText('Page-1'));
});

test('a shared reference page only reserves rows at the end of the references', async t => {
  const show = await desktopSheet(t);
  let finish!: (page: Response) => void;
  const remaining = new Promise<Response>(resolve => { finish = resolve; });
  const citations = Array.from({ length: 25 }, (_, i) => paper('Citing-' + i));
  t.mock.method(globalThis, 'fetch', (input: string | URL) => new URL(input).searchParams.get('page') === '1'
    ? Promise.resolve(Response.json({ references: [paper('Reference-1')], citations, counts: { references: 200, citations: 25 }, nextPage: { page: 2 } }))
    : remaining);
  show('References');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  const refs = screen.getByRole('region', { name: 'Cited by this paper' });
  const cites = screen.getByRole('region', { name: 'Cites this paper' });
  assert.ok(refs.querySelector('.graph-placeholder-row'));
  assert.equal(cites.querySelector('.graph-placeholder-row, .graph-page-end'), null);
  await act(async () => { finish(Response.json({ references: [paper('Reference-2')], counts: { references: 200, citations: 25 }, nextPage: { page: 3 } })); });
  assert.ok(within(refs).getByText('Reference-2'));
  assert.ok(refs.querySelector('.graph-page-end'));
  assert.equal(cites.querySelector('.graph-page-end'), null);
});

test('the next page reserves rows only in the sections the Worker says it can fill, and guesses from the totals without that', async t => {
  const show = await desktopSheet(t);
  const pending: Array<(page: Response) => void> = [];
  let sections: { references?: boolean; citations?: boolean } = {};
  t.mock.method(globalThis, 'fetch', (input: string | URL) => new URL(input).searchParams.get('page') === '1'
    ? Promise.resolve(Response.json({
      references: [paper('Known reference')], citations: [paper('Citing paper')],
      counts: { references: 2, citations: 80 }, nextPage: { page: 2, cursor: 'more', ...sections },
    }))
    : new Promise<Response>(resolve => { pending.push(resolve); }));
  const reserved = async (name: string) => {
    show(name);
    await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    await waitFor(() => assert.equal(pending.length > 0, true));
    const result = (['Cited by this paper', 'Cites this paper'] as const).map(region =>
      Boolean(screen.getByRole('region', { name: region }).querySelector('.graph-placeholder-row')));
    cleanup();
    pending.splice(0).forEach(resolve => resolve(Response.json({})));
    return result;
  };
  sections = { references: false, citations: true };
  assert.deepEqual(await reserved('Told'), [false, true], 'the reference the totals promise cannot arrive');
  sections = {};
  assert.deepEqual(await reserved('Guessed'), [true, true], 'without the sections, the totals still decide');
});

test('an empty degraded page stays available to retry when the list opens', async t => {
  const show = await desktopSheet(t);
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    requests.push(new URL(input).searchParams.get('page')!);
    return Promise.resolve(Response.json(requests.length === 1
      ? { degraded: true, counts: { references: 200 }, nextPage: { page: 2 } }
      : { references: [paper('Recovered reference')] }));
  });
  show('Unavailable-records');
  await screen.findByRole('button', { name: 'Retry' });
  assert.ok(screen.getByText('Could not load some connections.'));
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  assert.ok(screen.getByText('No connections found'));
  assert.deepEqual(requests, ['1']);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await screen.findByText('Recovered reference');
  assert.deepEqual(requests, ['1', '1']);
  assert.equal(screen.queryByText('Could not load some connections.'), null);
});

test('retrying an empty degraded continuation preserves the earlier papers and requests the failed page', async t => {
  const show = await desktopSheet(t);
  observePageEnds(t, enter => queueMicrotask(enter));
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    const page = new URL(input).searchParams.get('page')!;
    requests.push(page);
    if (page === '1') return Promise.resolve(Response.json({ references: [paper('Earlier')], nextPage: { page: 2 }, counts: { references: 150 } }));
    if (requests.length === 2) return Promise.resolve(Response.json({ degraded: true, nextPage: { page: 3 }, counts: { references: 150 } }));
    return Promise.resolve(Response.json({ references: [paper('More references')] }));
  });
  show('Missing-continuation');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  const retry = await screen.findByRole('button', { name: 'Retry' });
  assert.ok(screen.getByText('Earlier'));
  assert.deepEqual(requests, ['1', '2']);
  fireEvent.click(retry);
  await screen.findByText('More references');
  assert.deepEqual(requests, ['1', '2', '2']);
});

test('the map can find and open every loaded connection, including those without coordinates', async t => {
  const show = await desktopSheet(t);
  let page = 0;
  t.mock.method(globalThis, 'fetch', () => {
    page += 1;
    return Promise.resolve(Response.json(page === 1 ? {
      references: [{ ...paper('Optical clocks'), year: null }],
      citations: [paper('Atomic clocks')],
      nextPage: { page: 2, references: true, citations: true },
    } : { references: [paper('Coherence')] }));
  });
  const opened: string[] = [];
  show('Experiment', item => opened.push(item.title));
  const search = await screen.findByRole('searchbox', { name: 'Find connections' });
  const results = within(screen.getByRole('list', { name: 'Connection results' }));
  await results.findByText('Optical clocks');
  fireEvent.change(search, { target: { value: 'atomic' } });
  assert.equal(results.queryByText('Optical clocks'), null);
  assert.ok(results.getByText('Atomic clocks'));
  fireEvent.keyDown(search, { key: 'Escape' });
  assert.ok(results.getByText('Optical clocks'));
  fireEvent.click(screen.getByRole('button', { name: '1 off map' }));
  assert.equal(results.queryByText('Atomic clocks'), null);
  fireEvent.click(results.getByText('Optical clocks'));
  fireEvent.click(results.getByRole('button', { name: 'Open paper', description: 'Optical clocks' }));
  assert.deepEqual(opened, ['Optical clocks']);
  assert.equal(page, 1);
});

test('when no connection has coordinates the map explains the empty plot and the index keeps searching and paging', async t => {
  const show = await desktopSheet(t);
  let page = 0;
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(++page === 1 ? {
    references: [{ ...paper('With no year'), year: null }],
    nextPage: { page: 2, citations: true },
  } : { citations: [paper('A measured citation')] })));
  show('Experiment');
  assert.ok(await screen.findByText('No papers to plot yet'));
  const search = screen.getByRole('searchbox', { name: 'Find connections' });
  fireEvent.change(search, { target: { value: 'measured' } });
  assert.ok(screen.getByText('No matching papers in the loaded connections.'));
  const more = screen.getByRole('button', { name: 'Load more connections' });
  more.focus();
  fireEvent.click(more);
  await screen.findByText('A measured citation');
  assert.equal(screen.queryByText('No papers to plot yet'), null);
  assert.equal(document.activeElement, search);
  assert.equal(page, 2);
});

/** The first page answers at once. Each later request waits for `answer`. */
function laterPages(t: import('node:test').TestContext, first: object) {
  const pages: string[] = [];
  const waiting: Array<(response: Response) => void> = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL) => {
    pages.push(new URL(input).searchParams.get('page')!);
    return pages.length === 1 ? Promise.resolve(Response.json(first)) : new Promise<Response>(resolve => { waiting.push(resolve); });
  });
  return { pages, answer: async (response: Response) => {
    await waitFor(() => assert.equal(waiting.length, 1));
    await act(async () => { waiting.pop()!(response); });
  } };
}
const button = (name: string) => screen.getByRole('button', { name });

test('one button beside the map asks for a page, waits, retries a failed one and keeps the focus until none is left', async t => {
  const show = await desktopSheet(t);
  const { pages, answer } = laterPages(t, { references: [paper('B')], nextPage: { page: 2, references: true, citations: true } });
  show('A');
  const more = await screen.findByRole('button', { name: 'Load more connections' });
  const index = screen.getByRole('complementary', { name: 'Connected papers' });
  more.focus();
  fireEvent.click(more);
  assert.equal(button('Loading connections…'), more);
  assert.equal(more.getAttribute('aria-busy'), 'true');
  assert.equal(more.getAttribute('aria-disabled'), 'true');
  fireEvent.click(more);
  await answer(new Response(null, { status: 503 }));
  assert.equal(await screen.findByRole('button', { name: 'Retry' }), more);
  assert.deepEqual(pages, ['1', '2'], 'a second press during the wait asks for nothing');
  assert.equal(document.activeElement, more);
  assert.equal(within(index).getByText('Could not load connections.', { selector: '[aria-live]' }).getAttribute('aria-live'), 'polite');
  assert.ok(within(index).getByText('Could not load connections.', { selector: '.graph-index-notice' }));

  fireEvent.click(more);
  assert.equal(screen.queryByText('Could not load connections.'), null);
  await answer(Response.json({ references: [paper('C')], nextPage: { page: 3, references: true, citations: false } }));
  assert.equal(button('Load more connections'), more);
  assert.equal(more.getAttribute('aria-busy'), null);
  assert.equal(document.activeElement, more);

  fireEvent.click(more);
  await answer(Response.json({ references: [paper('D')] }));
  assert.deepEqual(pages, ['1', '2', '2', '3']);
  assert.equal(more.isConnected, false);
  assert.equal(document.activeElement, screen.getByRole('searchbox', { name: 'Find connections' }));
});

test('a degraded page beside the map offers Retry with the papers it did bring', async t => {
  const show = await desktopSheet(t);
  const { pages, answer } = laterPages(t, { references: [paper('B')], degraded: true });
  show('A');
  const retry = await screen.findByRole('button', { name: 'Retry' });
  assert.ok(screen.getByText('Could not load some connections.', { selector: '.graph-index-notice' }));
  fireEvent.click(retry);
  assert.equal(button('Loading connections…'), retry);
  await answer(Response.json({ references: [paper('B'), paper('C')] }));
  assert.deepEqual(pages, ['1', '1']);
  assert.equal(retry.isConnected, false);
  assert.equal(screen.queryByText('Could not load some connections.'), null);
});

test('loading more during a list search holds the button, its focus and the sentence above it through a failed page', async t => {
  const show = await desktopSheet(t);
  observePageEnds(t, () => {});
  const { answer } = laterPages(t, { references: [paper('B')], nextPage: { page: 2, references: true, citations: false } });
  show('A');
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  fireEvent.click(button('List'));
  await answer(Response.json({ references: [paper('C')], nextPage: { page: 3, references: true, citations: false } }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'periodic' } });
  const more = button('Load more connections');
  more.focus();
  fireEvent.click(more);
  assert.equal(button('Loading connections…'), more);
  assert.ok(screen.getByText('No matching papers in the loaded connections.'));
  await answer(new Response(null, { status: 503 }));
  assert.equal(await screen.findByRole('button', { name: 'Retry' }), more);
  assert.ok(screen.getByText('Could not load connections.'));
  assert.equal(document.activeElement, more);
  fireEvent.click(more);
  assert.equal(button('Loading connections…'), more);
  await answer(Response.json({ references: [paper('D')], nextPage: { page: 4, references: true, citations: false } }));
  assert.equal(button('Load more connections'), more);
  assert.equal(document.activeElement, more);
  fireEvent.click(more);
  await answer(Response.json({ references: [paper('Periodic clocks')] }));
  assert.ok(screen.getByText('Periodic clocks'));
  assert.equal(document.activeElement, screen.getByRole('searchbox'));
});

test('a session that ends between pages leaves the reason beside the map and no button', async t => {
  const show = await desktopSheet(t);
  // Without a session the client refuses the request with this code before sending it.
  t.mock.method(globalThis, 'fetch', (input: string | URL) => new URL(input).searchParams.get('page') === '1'
    ? Promise.resolve(Response.json({ references: [paper('B')], nextPage: { page: 2, references: true, citations: false } }))
    : Promise.reject(Object.assign(new Error('no session'), { code: 'WORKER_AUTH_REQUIRED' })));
  show('A');
  const more = await screen.findByRole('button', { name: 'Load more connections' });
  more.focus();
  fireEvent.click(more);
  assert.ok(await screen.findByText('Sign in to load more connections.', { selector: '.graph-index-notice' }));
  assert.equal(more.isConnected, false);
  assert.equal(screen.queryByRole('button', { name: 'Retry' }), null);
  assert.equal(document.activeElement, screen.getByRole('searchbox', { name: 'Find connections' }));
});

test('loading past an empty first page keeps the focus in the graph', async t => {
  const show = await desktopSheet(t);
  const { answer } = laterPages(t, { counts: { references: 3 }, nextPage: { page: 2, references: true, citations: false } });
  show('A');
  await screen.findByText('No connections found');
  const more = button('Load more connections');
  more.focus();
  fireEvent.click(more);
  assert.equal(document.activeElement, button('Back from Citation graph'));
  await answer(Response.json({ references: [paper('B')] }));
  assert.ok(screen.getByRole('button', { name: /Cited by this paper.*B$/ }));
});

test('a provider returning the centre itself never creates a connection to it, even on a later page', async t => {
  const show = await desktopSheet(t);
  let page = 0;
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json(++page === 1 ? {
    references: [
      { ...paper('Mirror'), doi: 'https://doi.org/10.1234/ORIGIN' },
      { ...paper('Different'), title: 'Origin.' },
    ],
    nextPage: { page: 2, citations: true },
  } : {
    citations: [{ ...paper('Duplicate'), id: 'Origin.', doi: '' }, paper('Later')],
  })));
  show('Origin.');
  assert.ok(await screen.findByRole('button', { name: /Cited by this paper.*Origin\.$/ }));
  assert.ok(!screen.queryByText('Mirror'));
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  await screen.findByRole('button', { name: 'Centre the graph on Later' });
  assert.ok(screen.getByRole('button', { name: 'Centre the graph on Origin.' }));
  assert.ok(!screen.queryByText('Mirror'));
  assert.ok(!screen.queryByText('Duplicate'));
});

test('a different DOI for the same OpenAlex work does not link the graph to itself', async t => {
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    citations: [{ ...paper('Mirror'), doi: '10.1234/new', id: '10.1234/new', openAlexId: 'W42' }],
  })));
  show('openalex:W42');
  await screen.findByText('No connections found');
  assert.ok(!screen.queryByText('Mirror'));
});

test('the original title is static and a side row expands before Open paper opens it', async t => {
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ references: [{ ...paper('B'), year: null }] })));
  const visits: Array<[string, HTMLElement | null | undefined]> = [];
  show('Origin', (item, origin) => { visits.push([item.title, origin]); });
  await screen.findByText('No papers to plot yet');
  const title = screen.getByRole('heading', { name: 'Origin' });
  assert.ok(!title.closest('button, a, [tabindex="0"]'));
  fireEvent.click(title);
  fireEvent.contextMenu(title, { button: 2 });
  assert.ok(!screen.queryByRole('menu', { name: 'Connection actions' }));
  assert.equal(visits.length, 0);
  const row = screen.getByRole('button', { name: /Cited by this paper.*B$/ });
  fireEvent.click(row);
  assert.equal(visits.length, 0);
  assert.equal(row.getAttribute('aria-expanded'), 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Open paper', description: 'B' }));
  assert.equal(visits.length, 1);
  assert.equal(visits[0][0], 'B');
  assert.ok(visits[0][1] === row);
  assert.equal(screen.queryByRole('button', { name: /^Forward to / }), null);
});

test('selecting a row adds only its actions, and pressing it again opens the paper', async t => {
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [{ ...paper('Optical clocks'), journal: 'Physics Letters', authors: ['Ada Long', 'Ben Ode', 'Cleo Park'] }],
  })));
  const visits: Array<[string, HTMLElement | null | undefined]> = [];
  show('Experiment', (item, origin) => { visits.push([item.title, origin]); });
  const panel = within(screen.getByRole('complementary', { name: 'Connected papers' }));
  const row = await panel.findByRole('button', { name: /Optical clocks/ });
  fireEvent.click(row);
  assert.equal(visits.length, 0);
  assert.equal(row.closest('li')?.textContent,
    'Cited by this paper, 20115 citationsOptical clocksAda Long, Ben Ode et al.Open paperCentre here');
  // The browser presses a button on each Enter keydown that is not prevented. A held key repeats.
  assert.equal(fireEvent.keyDown(row, { key: 'Enter', repeat: true }), false);
  assert.equal(fireEvent.keyDown(row, { key: 'Enter' }), true);
  fireEvent.click(row);
  assert.equal(visits.length, 1);
  assert.equal(visits[0][0], 'Optical clocks');
  assert.ok(visits[0][1] === row);
});

test('a double click opens the row its first half pressed, whatever its second half lands on', async t => {
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [paper('Optical clocks')], citations: [paper('Atomic clocks')],
  })));
  const opened: string[] = [];
  show('Experiment', item => opened.push(item.title));
  const panel = within(screen.getByRole('complementary', { name: 'Connected papers' }));
  const optical = await panel.findByRole('button', { name: /Optical clocks/ });
  const atomic = panel.getByRole('button', { name: /Atomic clocks/ });
  // The first half closed a menu over the list, so this is an ordinary press.
  fireEvent.click(atomic, { detail: 2 });
  assert.deepEqual(opened, []);
  assert.equal(atomic.getAttribute('aria-expanded'), 'true');
  fireEvent.click(optical, { detail: 1 });
  fireEvent.click(atomic, { detail: 2 });
  assert.deepEqual(opened, ['Optical clocks']);
  assert.equal(optical.getAttribute('aria-expanded'), 'true');
  fireEvent.click(atomic, { detail: 1 });
  fireEvent.click(panel.getByRole('button', { name: 'Centre here' }), { detail: 2 });
  assert.deepEqual(opened, ['Optical clocks', 'Atomic clocks']);
  assert.ok(screen.getByRole('heading', { name: 'Experiment' }));
  // At the end of the list the pressed row can move away and leave only the list.
  fireEvent.click(optical, { detail: 1 });
  fireEvent.click(panel.getByRole('list', { name: 'Connection results' }), { detail: 2 });
  assert.deepEqual(opened, ['Optical clocks', 'Atomic clocks', 'Optical clocks']);
  // The row pressed before the menu opened is not the first half either.
  Object.assign(window, { __PAPERTOK_DOUBLE_CLICK_MS__: 0 });
  t.after(() => Reflect.deleteProperty(window, '__PAPERTOK_DOUBLE_CLICK_MS__'));
  fireEvent.click(atomic, { detail: 1 });
  fireEvent.click(optical, { detail: 2 });
  assert.equal(opened.length, 3);
  assert.equal(optical.getAttribute('aria-expanded'), 'true');
});

test('filters keep a matching selection and remove excluded rows from results and Enter', async t => {
  const show = await desktopSheet(t);
  const opened: string[] = [];
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [paper('Optical clocks')], citations: [paper('Atomic clocks')],
  })));
  show('Experiment', item => opened.push(item.title));
  const results = within(await screen.findByRole('list', { name: 'Connection results' }));
  const panel = within(screen.getByRole('complementary', { name: 'Connected papers' }));
  const search = panel.getByRole('searchbox');
  const row = await results.findByRole('button', { name: /Cited by this paper.*Optical clocks/ });
  fireEvent.click(row);
  fireEvent.change(search, { target: { value: 'clocks' } });
  assert.equal(row.getAttribute('aria-expanded'), 'true');
  fireEvent.click(screen.getByRole('tab', { name: /Citations/ }));
  assert.equal(results.getAllByRole('listitem').length, 1);
  assert.ok(results.getByRole('button', { name: /Cites this paper.*Atomic clocks/, expanded: false }));
  assert.equal(panel.getByRole('status').textContent, '1 connection shown.');
  fireEvent.keyDown(search, { key: 'Enter' });
  assert.deepEqual(opened, ['Atomic clocks']);
  fireEvent.click(screen.getByRole('tab', { name: /All/ }));
  const restored = results.getByRole('button', { name: /Optical clocks/, expanded: false });
  fireEvent.click(restored);
  fireEvent.change(search, { target: { value: 'missing' } });
  assert.equal(results.queryAllByRole('button', { expanded: true }).length, 0);
  assert.ok(results.getByText('No matching papers in the loaded connections.'));
  assert.equal(panel.getByRole('status').textContent, '0 connections shown.');
  fireEvent.keyDown(search, { key: 'Enter' });
  assert.deepEqual(opened, ['Atomic clocks']);
  fireEvent.change(search, { target: { value: '' } });
  assert.ok(results.getByRole('button', { name: /Optical clocks/, expanded: false }));
});

test('Map and List keep one search and filter, and Enter opens the first matching row', async t => {
  const show = await desktopSheet(t);
  const opened: string[] = [];
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [paper('Atomic clocks'), paper('Optical methods')],
    citations: [{ ...paper('Optical lattice'), citationCount: 0 }, { ...paper('Optical experiments'), citationCount: 70 }],
  })));
  show('Experiment', item => opened.push(item.title));
  await screen.findByText('Atomic clocks');
  const search = () => screen.getByRole<HTMLInputElement>('searchbox', { name: 'Find connections' });
  fireEvent.change(search(), { target: { value: 'optical' } });
  fireEvent.click(screen.getByRole('tab', { name: /Citations/ }));
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  assert.equal(search().value, 'optical');
  assert.equal(screen.getByRole('tab', { name: /Citations/ }).getAttribute('aria-selected'), 'true');
  const table = within(screen.getByRole('region', { name: 'Citation list' }));
  assert.equal(table.queryByText('Optical methods'), null);
  assert.ok(table.getByRole('heading', { name: 'Cites this paper 2 matches' }));
  assert.equal(screen.getByRole('status').textContent, 'Showing 2 of 4 loaded connections.');
  assert.deepEqual(table.getAllByRole('listitem').map(row => row.querySelector('.graph-row-title')?.textContent),
    ['Optical experiments', 'Optical lattice']);
  fireEvent.keyDown(screen.getByRole('button', { name: 'List' }), { key: 'f', metaKey: true });
  assert.equal(document.activeElement === search(), true);
  fireEvent.keyDown(search(), { key: 'Enter' });
  assert.deepEqual(opened, ['Optical experiments']);
  fireEvent.click(screen.getByRole('button', { name: 'Map' }));
  assert.equal(search().value, 'optical');
  assert.equal(screen.getByRole('tab', { name: /Citations/ }).getAttribute('aria-selected'), 'true');
  fireEvent.keyDown(search(), { key: 'Escape' });
  assert.equal(search().value, '');
  assert.equal(screen.getByRole('tab', { name: /Citations/ }).getAttribute('aria-selected'), 'true');
});

async function filteredGraph(t: import('node:test').TestContext, { width = 1200, motion = false, extra = [] as Paper[] } = {}) {
  // The test browser asks for reduced motion unless a test needs to see some.
  if (motion) t.mock.method(window, 'matchMedia', (media: string) => Object.assign(new window.EventTarget(), { media, matches: false }));
  const resize = observePlotSize(t);
  const show = await desktopSheet(t);
  const at = (name: string, year: number, citationCount: number) => ({ ...paper(name), year, citationCount });
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [...[1990, 1995, 2000, 2005].map(year => at('Reference ' + year, year, 900)), at('Beside a citation', 2012, 40)],
    citations: [at('Beside a reference', 2012, 40), at('Citation 2013', 2013, 10), ...extra],
  })));
  show({ ...paper('A'), citationCountKnown: true });
  await screen.findByRole('button', { name: 'Download these papers as BibTeX' });
  resize(width);
  const map = () => screen.getByRole('group', { name: 'Citation map' });
  return {
    map,
    stars: () => within(map()).getAllByRole('button').map(star => star.getAttribute('aria-label') || '').filter(label => /this paper,|at this point/.test(label)).sort(),
    links: () => map().querySelectorAll('.graph-branches .graph-link').length,
    zoom: () => parseFloat(map().querySelector<HTMLElement>('.graph-plot')?.style.width || '') / width,
    /** `detail` is 1 for a pointer and 0 for a key, as in the browser. */
    filter: (name: RegExp, detail = 0) => fireEvent.click(screen.getByRole('tab', { name }), { detail }),
  };
}

test('a filter takes the other side off the map: its stars, links, places in a group and tab stops', async t => {
  const { map, stars, links, zoom, filter } = await filteredGraph(t);
  const all = stars();
  assert.deepEqual([all.length, links(), zoom()], [7, 7, 1]);
  filter(/Citations/);
  assert.deepEqual(stars(), ['Beside a reference, 2012, Cites this paper, 40 citations', 'Citation 2013, 2013, Cites this paper, 10 citations']);
  assert.equal(links(), 2);
  assert.ok(zoom() > 1 && zoom() <= 4, `framed at ${zoom()}`);
  assert.equal(map().querySelectorAll('.is-dimmed').length, 0);
  filter(/References/);
  assert.equal(stars().length, 5);
  assert.ok(stars().every(label => label.includes('Cited by this paper')));
  assert.equal(links(), 5);
  filter(/All/);
  assert.deepEqual(stars(), all);
  assert.equal(zoom(), 1);
});

test('the side a pointer filters out fades as a picture, and a key skips it', async t => {
  const { map, stars, filter } = await filteredGraph(t, { motion: true });
  const leaving = () => map().querySelectorAll('div.graph-leaving > *').length;
  filter(/Citations/, 1);
  assert.equal(leaving(), 5);
  assert.equal(map().querySelector('div.graph-leaving')?.getAttribute('aria-hidden'), 'true');
  assert.equal(map().querySelectorAll('.graph-leaving :is(button, a, [tabindex])').length, 0);
  assert.equal(stars().length, 2, 'what is leaving is already out of reach');
  await waitFor(() => assert.equal(map().querySelectorAll('.graph-leaving').length, 0));
  filter(/References/);
  assert.equal(map().querySelectorAll('.graph-leaving').length, 0);
});

test('a second filter fades what it takes away afresh, and resumes what it brings back', async t => {
  const { map, filter } = await filteredGraph(t, { motion: true });
  const plot = () => map().querySelector<HTMLElement>('.graph-plot')!;
  filter(/Citations/, 1);
  const first = map().querySelector<HTMLElement>('div.graph-leaving')!;
  first.style.opacity = '0.4';
  filter(/References/, 1);
  const second = map().querySelector('div.graph-leaving');
  assert.ok(second && second !== first);
  assert.equal(second.children.length, 2);
  assert.equal(plot().style.getPropertyValue('--graph-from'), '0.4');
});

test('with reduced motion a pointer filter leaves nothing fading', async t => {
  const { map, stars, zoom, filter } = await filteredGraph(t);
  filter(/Citations/, 1);
  assert.equal(map().querySelectorAll('.graph-leaving').length, 0);
  assert.equal(stars().length, 2);
  assert.ok(zoom() > 1 && !map().hasAttribute('data-tween'));
});

test('a point both sides share counts only the side on view', async t => {
  const { stars, filter } = await filteredGraph(t, { width: 320 });
  assert.ok(stars().includes('Show 2 papers at this point'), 'they merge in a narrow window');
  filter(/Citations/);
  assert.deepEqual(stars(), ['Beside a reference, 2012, Cites this paper, 40 citations', 'Citation 2013, 2013, Cites this paper, 10 citations']);
});

test('the map frames the side on view from a group and from the papers off the map', async t => {
  const extra = [...Array.from({ length: 60 }, (_, index) => ({ ...paper('Twin ' + index), year: 2013, citationCount: 10 })), { ...paper('Undated'), year: null }];
  const { map, stars, zoom, filter } = await filteredGraph(t, { extra });
  const selected = () => screen.getByRole('tab', { selected: true }).textContent;
  const search = () => screen.getByRole('searchbox');
  const openGroup = () => fireEvent.click(within(map()).getAllByRole('button', { name: /at this point/ })[0]);
  filter(/References/);
  const references = [stars(), zoom()];
  filter(/Citations/);
  const citations = [stars(), zoom()];
  assert.notEqual(references[1], citations[1]);

  openGroup();
  assert.deepEqual([stars(), zoom()], citations);
  fireEvent.keyDown(search(), { key: 'Escape' });
  assert.ok(selected()?.startsWith('Citations'));
  assert.deepEqual([stars(), zoom()], citations);

  openGroup();
  filter(/References/);
  assert.deepEqual([stars(), zoom()], references);

  filter(/Citations/);
  fireEvent.click(screen.getByRole('button', { name: 'All connections' }));
  filter(/Citations/);
  fireEvent.click(screen.getByRole('button', { name: '1 off map' }));
  assert.ok(stars().some(label => label.includes('Cited by this paper')));
  assert.equal(zoom(), 1);
});

test('a filter chosen in List opens the map framed on its side', async t => {
  const { stars, zoom, filter } = await filteredGraph(t);
  filter(/Citations/);
  const framed = zoom();
  filter(/All/);
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  filter(/Citations/);
  const list = within(screen.getByRole('region', { name: 'Citation list' }));
  assert.equal(list.queryByText('Reference 1990'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Map' }));
  assert.equal(stars().length, 2);
  assert.equal(zoom(), framed);
});

test('a citation row locates the same paper on the map and returns to the row with the filter intact', async t => {
  const show = await desktopSheet(t);
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
    references: [{ ...paper('A measured paper'), year: 1998, citationCount: 0, authors: ['Ada Long'] },
      { ...paper('A paper without a year'), year: null, citationCountKnown: false, citationCount: 0 }],
  })));
  show('Experiment');
  await screen.findByText('A measured paper');
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'paper' } });
  const table = screen.getByRole('region', { name: 'Citation list' });
  const locate = within(table).getByRole('button', { name: 'Show A measured paper on map' });
  assert.equal(within(table).queryByRole('button', { name: 'Show A paper without a year on map' }), null);
  assert.ok(within(table).getByRole('button', { name: /A measured paper Ada Long 1998 0 citations/ }));
  assert.ok(within(table).getByRole('button', { name: /A paper without a year year unknown citations unknown off map/ }));
  fireEvent.contextMenu(within(table).getByText('A measured paper'), { button: 2 });
  const action = await screen.findByRole('menuitem', { name: 'Show on map' });
  fireEvent.keyDown(action, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  table.scrollTop = 859;
  fireEvent.click(locate);
  await screen.findByRole('button', { name: 'Open paper' });
  const list = within(screen.getByRole('list', { name: 'Connection results', hidden: true }));
  assert.ok(list.getByRole('button', { name: /Cited by this paper.*A measured paper/, expanded: true }));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Open paper' }), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'Open paper' })));
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, 'paper');
  const restored = screen.getByRole('region', { name: 'Citation list' });
  const samePaper = within(restored).getByRole('button', { name: /A measured paper Ada Long/ });
  await waitFor(() => assert.ok(document.activeElement === samePaper));
  assert.equal(restored.scrollTop, 859);
  fireEvent.click(screen.getByRole('button', { name: 'Show A measured paper on map' }));
  fireEvent.keyDown(await screen.findByRole('button', { name: 'Open paper' }), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'Open paper' })));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'without' } });
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  assert.equal(screen.getByRole('region', { name: 'Citation list' }).scrollTop, 0);
  assert.equal(screen.queryByText('A measured paper'), null);
  assert.equal(screen.getByRole('status').textContent, 'Showing 1 of 2 loaded connections.');
});

test('a citation search with no local match can load another page without fetching the entire graph', async t => {
  const show = await desktopSheet(t);
  let page = 0;
  t.mock.method(globalThis, 'fetch', () => {
    page++;
    return Promise.resolve(Response.json({
      references: [paper(page === 3 ? 'Periodic clocks' : 'Reference ' + page)],
      nextPage: { page: page + 1, references: true, citations: false },
    }));
  });
  const watched: Array<() => void> = [];
  observePageEnds(t, run => { watched.push(run); });
  show('Experiment');
  await screen.findByText('Reference 1');
  fireEvent.click(screen.getByRole('button', { name: 'List' }));
  await screen.findByText('Reference 2');
  const search = screen.getByRole<HTMLInputElement>('searchbox');
  fireEvent.change(search, { target: { value: 'periodic' } });
  assert.ok(screen.getByText('No matching papers in the loaded connections.'));
  assert.equal(screen.getByRole('status').textContent, 'Showing 0 of 2 loaded connections.');
  await act(async () => { watched.forEach(run => run()); });
  assert.equal(page, 2);
  fireEvent.click(screen.getByRole('button', { name: 'Load more connections' }));
  assert.ok(await screen.findByText('Periodic clocks'));
  assert.equal(page, 3);
  assert.equal(search.value, 'periodic');
  fireEvent.keyDown(search, { key: 'Escape' });
  assert.ok(screen.getByText('Reference 2'));
});

/** Answers each paper's graph when the test says so. */
function heldGraphs(t: import('node:test').TestContext) {
  const waiting = new Map<string | null, (response: Response) => void>();
  t.mock.method(globalThis, 'fetch', (input: string | URL) => new Promise<Response>(resolve => {
    waiting.set(new URL(input).searchParams.get('doi'), resolve);
  }));
  return {
    answer: (name: string, graph: object) => act(async () => {
      await waitFor(() => assert.ok(waiting.has('10.1234/' + name)));
      waiting.get('10.1234/' + name)!(Response.json(graph));
    }),
  };
}
const skeletons = () => [...document.querySelectorAll('.graph-index-skeleton, .graph-map-skeleton')];
const arriving = () => [...document.querySelectorAll('.graph-index-rows [data-arriving]')].map(row => row.querySelector('.graph-index-title')?.textContent);

test('the graph opens on a skeleton of its papers, which give way to them in reading order once', async t => {
  const show = await desktopSheet(t);
  const { answer } = heldGraphs(t);
  show('A', undefined, true);
  await screen.findByRole('dialog');
  const waiting = skeletons();
  assert.equal(waiting.length, 2, 'one in the map and one in the index');
  assert.ok(waiting.every(skeleton => skeleton.getAttribute('aria-hidden') === 'true' && !skeleton.hasAttribute('data-leaving')));
  assert.equal(screen.getByRole('dialog').getAttribute('aria-busy'), 'true');
  assert.ok(screen.getByText('Loading connections…'));
  assert.ok(screen.getByRole('tab', { name: 'References' }), 'nothing has been counted yet');

  await answer('a', { references: [{ ...paper('Second'), citationCount: 3 }], citations: [{ ...paper('First'), citationCount: 9 }] });
  assert.deepEqual(arriving(), ['First', 'Second']);
  assert.ok(waiting.every(skeleton => skeleton.isConnected && skeleton.hasAttribute('data-leaving')));
  assert.ok(screen.getByText('2 connections shown.'));
  assert.ok(screen.getByRole('tab', { name: /^References\s*1$/ }));
  await waitFor(() => assert.deepEqual([skeletons().length, arriving().length], [0, 0]), { timeout: 3000 });

  fireEvent.click(screen.getByRole('tab', { name: /References/ }), { detail: 1 });
  fireEvent.click(screen.getByRole('tab', { name: /All/ }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'List' }), { detail: 1 });
  fireEvent.click(screen.getByRole('button', { name: 'Map' }), { detail: 1 });
  assert.ok(screen.getByText('2 connections shown.'));
  assert.deepEqual([skeletons().length, arriving().length], [0, 0]);
});

test('a filter pressed while the papers arrive shows its side at once', async t => {
  const show = await desktopSheet(t);
  const { answer } = heldGraphs(t);
  show('A', undefined, true);
  await screen.findByRole('dialog');
  await answer('a', { references: [paper('B')], citations: [paper('C')] });
  assert.equal(arriving().length, 2);
  fireEvent.click(screen.getByRole('tab', { name: /Citations/ }), { detail: 1 });
  assert.ok(screen.getByText('1 connection shown.'));
  assert.deepEqual([skeletons().length, arriving().length], [0, 0]);
});

test('a filter chosen during the wait keeps the skeleton, and its side still arrives', async t => {
  const show = await desktopSheet(t);
  const { answer } = heldGraphs(t);
  show('A', undefined, true);
  await screen.findByRole('dialog');
  fireEvent.click(screen.getByRole('tab', { name: 'Citations' }), { detail: 1 });
  assert.equal(skeletons().length, 2);
  await answer('a', { references: [paper('B')], citations: [paper('C')] });
  assert.deepEqual(arriving(), ['C']);
});

test('from the keyboard the papers replace the skeleton at once', async t => {
  const show = await desktopSheet(t);
  const { answer } = heldGraphs(t);
  show('A');
  assert.equal(skeletons().length, 2);
  await answer('a', { references: [paper('B')] });
  assert.ok(screen.getByText('1 connection shown.'));
  assert.deepEqual([skeletons().length, arriving().length], [0, 0]);
});

test('Back from a centre still loading brings back papers that were never waited for', async t => {
  const show = await desktopSheet(t);
  const { answer } = heldGraphs(t);
  show('A', undefined, true);
  await screen.findByRole('dialog');
  await answer('a', { references: [paper('B')] });
  await waitFor(() => assert.equal(skeletons().length, 0), { timeout: 3000 });
  fireEvent.click(screen.getByRole('button', { name: /Cited by this paper.*B$/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Centre here' }));
  assert.deepEqual(skeletons().map(skeleton => skeleton.classList[1]), ['graph-index-skeleton'], 'the map keeps the last centre on view');
  fireEvent.click(screen.getByRole('button', { name: 'Back to A' }));
  assert.ok(screen.getByText('1 connection shown.'));
  assert.deepEqual([skeletons().length, arriving().length], [0, 0]);
});

test('a graph opened again shows every page it had, without the skeleton or a request', async t => {
  const show = await desktopSheet(t);
  const fetch = t.mock.method(globalThis, 'fetch', (input: string | URL) => Promise.resolve(Response.json(
    new URL(input).searchParams.get('page') === '2' ? { citations: [paper('C'), paper('A')] }
      : { references: [paper('B')], nextPage: { page: 2, citations: true } })));
  show('A', undefined, true);
  fireEvent.click(await screen.findByRole('button', { name: 'List' }));
  assert.ok(await screen.findByText('2 connections loaded.'));
  cleanup();
  show('A', undefined, true);
  await screen.findByRole('dialog');
  assert.ok(screen.getByText('2 connections shown.'));
  assert.deepEqual([skeletons().length, arriving().length], [0, 0]);
  assert.equal(fetch.mock.callCount(), 2);
});

/** The feed page and its title bar, with the graph and the papers opened from it over the page. */
async function shellGraph(t: import('node:test').TestContext, { keyboard = false } = {}) {
  t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({ references: [paper('B')] })));
  const { Sheet, RelatedCardLayer, contexts: { LanguageContext, AnalyticsContext, ShellReaderContext, TitlebarSlotContext } } = await loadDesktopSheet(t);

  function Shell() {
    const [reading, setReading] = useState(false);
    const [pointer, setPointer] = useState(true);
    const navigate = useNavigate();
    const [bar, setBar] = useState<HTMLElement | null>(null);
    const [graph, setGraph] = useState(false);
    const [selected, setSelected] = useState<Paper | null>(null);
    const [detailOpen, setDetailOpen] = useState(false);
    const trigger = useRef<HTMLButtonElement>(null);
    const origin = useRef<HTMLElement | null>(null);
    return createElement(TitlebarSlotContext, { value: bar }, createElement(ShellReaderContext, { value: reading },
      createElement('header', null,
        createElement('button', { onClick: () => setReading(current => !current) }, 'Toggle reader'),
        createElement('button', { onClick: () => { void navigate('/feed'); } }, 'Home'),
        createElement('span', { ref: setBar })),
      createElement('main', { className: 'page-transition' },
        createElement('button', { ref: trigger, onClick: event => { setPointer(event.detail > 0); setGraph(true); } }, 'Connections'),
        graph && createElement(Sheet, {
          paper: paper('A'), pointerOpen: pointer, returnFocus: trigger, detailOpen,
          onClose: () => setGraph(false),
          onSelectPaper(item: Paper, target?: HTMLElement | null) { origin.current = target ?? null; setSelected(item); setDetailOpen(true); },
          detail: selected ? (covered: boolean, instant: boolean, graphOpen: boolean) => createElement(RelatedCardLayer, {
            open: detailOpen && graphOpen, covered, instant, returnFocus: origin,
            onClose: () => setDetailOpen(false), onClosed: () => setSelected(null),
            children: createElement('h2', null, selected.title),
          }) : undefined,
        }))));
  }

  render(createElement(MemoryRouter, { initialEntries: ['/feed'] },
    createElement(LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(AnalyticsContext, { value: { trackEvent: async () => {} } }, createElement(Shell)))));
  const header = within(screen.getByRole('banner'));
  const connections = screen.getByRole('button', { name: 'Connections' });
  fireEvent.click(connections, { detail: keyboard ? 0 : 1 });
  return { header, connections, page: connections.parentElement!, graph: await screen.findByRole('dialog', { name: 'Citation graph' }) };
}

test('the graph and its papers keep the title bar in use and put their Back there', async t => {
  const { header, connections, page, graph } = await shellGraph(t);
  assert.equal(graph.getAttribute('aria-modal'), 'false');
  assert.ok(page.inert, 'the covered page leaves the tab order');
  assert.ok(header.getByRole('button', { name: 'Home' }));
  assert.ok(header.getByRole('button', { name: 'Back from Citation graph' }));
  assert.ok(await within(graph).findByRole('button', { name: 'Download these papers as BibTeX' }));

  const entry = await within(graph).findByRole('button', { name: /Cited by this paper.*B$/ });
  fireEvent.click(entry);
  fireEvent.click(await within(graph).findByRole('button', { name: 'Open paper' }));
  const card = await screen.findByRole('dialog', { name: 'Related paper' });
  assert.equal(card.getAttribute('aria-modal'), 'false');
  assert.ok(graph.hasAttribute('inert'), 'the covered graph leaves the tab order');
  fireEvent.click(header.getByRole('button', { name: 'Back to citations' }));
  await waitFor(() => assert.ok(!card.isConnected));
  assert.ok(!graph.hasAttribute('inert') && page.inert);
  assert.ok(document.activeElement === entry);

  fireEvent.click(header.getByRole('button', { name: 'Back from Citation graph' }));
  await waitFor(() => assert.ok(!graph.isConnected));
  assert.ok(!page.inert);
  assert.ok(document.activeElement === connections);
  assert.equal(header.queryByRole('button', { name: /Back/ }), null);
});

test('Command-F reaches the graph search from the title bar', async t => {
  const { header, graph } = await shellGraph(t);
  const search = await within(graph).findByRole('searchbox');
  const home = header.getByRole('button', { name: 'Home' });
  home.focus();
  fireEvent.keyDown(home, { key: 'f', metaKey: true });
  assert.ok(document.activeElement === search);
});

test('a pointer opens and leaves the graph and its papers with the page motion', async t => {
  const { header, graph } = await shellGraph(t);
  assert.equal(graph.dataset.pageLayer, 'enter');
  fireEvent.click(await within(graph).findByRole('button', { name: /Cited by this paper.*B$/ }));
  fireEvent.click(await within(graph).findByRole('button', { name: 'Open paper' }));
  const card = await screen.findByRole('dialog', { name: 'Related paper' });
  assert.equal(card.dataset.pageLayer, 'enter');
  const left: Array<string | undefined> = [];
  const watch = (layer: HTMLElement) => {
    const observer = new window.MutationObserver(() => { left.push(layer.dataset.pageLayer); });
    observer.observe(layer, { attributes: true, attributeFilter: ['data-page-layer'] });
  };
  watch(card);
  watch(graph);
  fireEvent.click(header.getByRole('button', { name: 'Back to citations' }));
  await waitFor(() => assert.deepEqual(left, ['leave']));
  await waitFor(() => assert.ok(!card.isConnected));
  fireEvent.click(header.getByRole('button', { name: 'Back from Citation graph' }));
  await waitFor(() => assert.deepEqual(left, ['leave', 'leave']));
});

test('a graph and a paper opened from the keyboard have no page motion', async t => {
  const { graph } = await shellGraph(t, { keyboard: true });
  assert.equal(graph.dataset.pageLayer, undefined);
  assert.ok(graph.hasAttribute('data-instant'));
  const row = await within(graph).findByRole('button', { name: /Cited by this paper.*B$/ });
  fireEvent.keyDown(row, { key: 'Enter' });
  fireEvent.click(row);
  fireEvent.click(await within(graph).findByRole('button', { name: 'Open paper' }));
  const card = await screen.findByRole('dialog', { name: 'Related paper' });
  assert.equal(card.dataset.pageLayer, undefined);
});

test('the reader takes the title bar from the graph and gives it back', async t => {
  const { header, graph, page } = await shellGraph(t);
  const toggle = header.getByRole('button', { name: 'Toggle reader' });
  fireEvent.click(toggle);
  await waitFor(() => assert.equal(header.queryByRole('button', { name: /Back/ }), null));
  assert.ok(graph.hasAttribute('inert') && !page.inert);
  fireEvent.click(toggle);
  assert.ok(await header.findByRole('button', { name: 'Back from Citation graph' }));
  assert.ok(!graph.hasAttribute('inert') && page.inert);
  assert.equal(graph.dataset.pageLayer, undefined, 'the uncovered graph does not arrive again');
});

test('Escape leaves the graph alone while a title bar menu has it, then undoes a selection first', async t => {
  const { header, graph } = await shellGraph(t);
  const row = await within(graph).findByRole('button', { name: /Cited by this paper.*B$/ });
  fireEvent.click(row);
  await within(graph).findByRole('button', { name: 'Open paper' });
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.tabIndex = -1;
  document.body.append(menu);
  menu.focus();
  fireEvent.keyDown(menu, { key: 'Escape' });
  menu.remove();
  assert.ok(within(graph).getByRole('button', { name: 'Open paper' }));
  const home = header.getByRole('button', { name: 'Home' });
  home.focus();
  fireEvent.keyDown(home, { key: 'Escape' });
  await waitFor(() => assert.equal(within(graph).queryByRole('button', { name: 'Open paper' }), null));
  assert.ok(graph.hasAttribute('data-open'));
  home.focus();
  fireEvent.keyDown(home, { key: 'Escape' });
  await waitFor(() => assert.ok(!graph.isConnected));
});

test('Escape closes an open sidebar before the graph', async t => {
  const { graph } = await shellGraph(t);
  fireEvent.click(await within(graph).findByRole('button', { name: /Cited by this paper.*B$/ }));
  await within(graph).findByRole('button', { name: 'Open paper' });
  document.documentElement.dataset.sidebar = 'overlay';
  t.after(() => { delete document.documentElement.dataset.sidebar; });
  let reached = 0;
  const count = (event: KeyboardEvent) => { if (event.key === 'Escape') reached++; };
  window.addEventListener('keydown', count);
  t.after(() => window.removeEventListener('keydown', count));
  fireEvent.keyDown(graph, { key: 'Escape' });
  assert.equal(reached, 1);
  assert.ok(within(graph).getByRole('button', { name: 'Open paper' }), 'the selection stays too');
  delete document.documentElement.dataset.sidebar;
  fireEvent.keyDown(graph, { key: 'Escape' });
  await waitFor(() => assert.equal(within(graph).queryByRole('button', { name: 'Open paper' }), null));
  fireEvent.keyDown(graph, { key: 'Escape' });
  await waitFor(() => assert.ok(!graph.isConnected));
});

test('Home closes a graph opened over the feed itself, with the paper over it', async t => {
  const { header, graph, page } = await shellGraph(t);
  fireEvent.click(await within(graph).findByRole('button', { name: /Cited by this paper.*B$/ }));
  fireEvent.click(await within(graph).findByRole('button', { name: 'Open paper' }));
  await screen.findByRole('dialog', { name: 'Related paper' });
  fireEvent.click(header.getByRole('button', { name: 'Home' }));
  await waitFor(() => assert.ok(!graph.isConnected));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.ok(!page.inert);
});
