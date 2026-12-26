import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadEntityExplorer } from '../../../tests/dom/component-modules.ts';
import { createSessionCache } from '../../utils/session-cache.ts';

function observePageEnds(t: TestContext) {
  const original = globalThis.IntersectionObserver;
  const observers = new Set<{ targets: Set<Element>; callback: (entries: { target: Element; isIntersecting: boolean }[]) => void }>();
  t.after(() => { globalThis.IntersectionObserver = original; });
  Object.assign(globalThis, { IntersectionObserver: class {
    targets = new Set<Element>();
    callback: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      this.callback = callback;
      observers.add(this);
    }
    observe(target: Element) { this.targets.add(target); }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { observers.delete(this); }
  } });
  return async () => {
    // The first row can paint before the effect observes the foot. A browser
    // only delivers the intersection after observation has started.
    const { observer, target } = await t.waitFor(() => {
      for (const observer of observers) {
        for (const target of observer.targets) {
          if (target.isConnected && target.matches('.explorer-list-foot')) return { observer, target };
        }
      }
      assert.fail('No visible list has registered its page end');
    });
    await act(async () => { observer.callback([{ target, isIntersecting: true }]); });
  };
}

function renderExplorer(loaded: Awaited<ReturnType<typeof loadEntityExplorer>>, session: { visits?: ReturnType<typeof createSessionCache>; publicationPages?: ReturnType<typeof createSessionCache> } = {}) {
  const { Explorer, contexts, CustomFeedsContext } = loaded;
  const values: Record<string, unknown> = {
    AuthContext: { user: null },
    AnalyticsContext: { trackEvent() {}, consent: 'denied' },
    LanguageContext: { language: 'en', locale: 'en-US' },
    FollowingContext: { isFollowing: () => false, isFollowPending: () => false },
    FeedContext: { likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (paper: { id: string }) => paper.id },
    SimilarFeedContext: { openSimilar() {} },
  };
  let tree: ReactNode = createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } },
    createElement(BrowserRouter, null,
      createElement(Routes, null, createElement(Route, {
        path: '/explorer/:type/:id', element: createElement(Explorer, { visits: createSessionCache(), ...session, publicMode: false }),
      }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  return render(tree);
}

// Synthetic OpenAlex pages; every request, including optional metadata, stays local.
const author = (index: number) => ({
  id: `https://openalex.org/A991838${index}`, display_name: `Test Author ${index}`,
  works_count: 2, cited_by_count: 10, summary_stats: { h_index: 2 },
});

test('a search replaces a pending author pagination with skeletons and discards its late response', async t => {
  localStorage.clear();
  sessionStorage.clear();
  const enterPageEnd = observePageEnds(t);
  const entity = { id: 'https://openalex.org/I999918381', display_name: 'Test Institution',
    works_count: 0, cited_by_count: 0, localized_names: { en: 'Test Institution' } };
  let answerMore: ((response: Response) => void) | undefined;
  let answerSearch: ((response: Response) => void) | undefined;
  const more = new Promise<Response>(resolve => { answerMore = resolve; });
  const search = new Promise<Response>(resolve => { answerSearch = resolve; });
  let moreRequested = false;
  let searchRequested = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/institutions/I999918381')) return Response.json(entity);
    if (url.pathname.endsWith('/authors')) {
      if (url.searchParams.get('search') === 'test') {
        searchRequested = true;
        return search;
      }
      if (url.searchParams.get('page') === '2') {
        moreRequested = true;
        return more;
      }
      return Response.json({ results: [author(1), author(2)], meta: { count: 80 } });
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => {
    cleanup();
    answerMore?.(Response.json({ results: [], meta: { count: 0 } }));
    answerSearch?.(Response.json({ results: [], meta: { count: 0 } }));
    await loaded.close();
  });
  window.history.replaceState({ usr: { entity, entityType: 'institution' }, key: 'author-pagination' }, '', '/explorer/institution/I999918381');
  const { container } = renderExplorer(loaded);
  fireEvent.click(await screen.findByRole('button', { name: 'Authors' }));
  const first = await screen.findByRole('link', { name: 'Open profile for Test Author 1' });
  await enterPageEnd();
  await waitFor(() => assert.equal(moreRequested, true));
  assert.ok(container.querySelector('.explorer-list-foot'));

  fireEvent.change(screen.getByRole('textbox', { name: 'Search authors in this entity' }), { target: { value: 'test' } });
  await waitFor(() => assert.equal(searchRequested, true));
  assert.equal(container.querySelectorAll('.ee-author-card:not(.ex-skel-row)').length, 0, 'old search results leave while the new query loads');
  assert.equal(container.querySelectorAll('.ee-authors-grid > .ex-skel-row').length, 6);
  assert.equal(container.querySelectorAll('.explorer-list-foot').length, 0, 'the previous query cannot keep its pagination foot');
  assert.equal(first.isConnected, false);

  await act(async () => {
    answerSearch?.(Response.json({ results: [author(1)], meta: { count: 1 } }));
    await search;
  });
  const filtered = await screen.findByRole('link', { name: 'Open profile for Test Author 1' });
  assert.equal(filtered === first, false, 'a matching author arrives with the new result list');
  assert.equal(filtered.hasAttribute('data-arriving'), true);
  assert.equal(screen.queryByText('Test Author 2') === null, true);
  await act(async () => {
    answerMore?.(Response.json({ results: [author(3)], meta: { count: 80 } }));
    await more;
  });
  assert.equal(screen.queryByText('Test Author 3') === null, true, 'the superseded second page cannot append to the search');
  assert.equal(container.querySelectorAll('.ee-author-card:not(.ex-skel-row)').length, 1);
  assert.equal(container.querySelectorAll('.explorer-list-foot').length, 0);
});

test('inserting a more cited paper preserves an existing row, its keyboard focus and expanded authors', async t => {
  localStorage.clear();
  sessionStorage.clear();
  const enterPageEnd = observePageEnds(t);
  const entity = { id: 'https://openalex.org/A999918391', display_name: 'Test Person', works_count: 60, cited_by_count: 100 };
  const work = (index: number, citations: number) => ({
    id: `https://openalex.org/W991839${index}`, title: `Test Paper ${index}`, display_name: `Test Paper ${index}`,
    publication_date: '2026-01-01', publication_year: 2026, cited_by_count: citations, type: 'article',
    authorships: [{ author: { id: entity.id, display_name: entity.display_name } }],
  });
  let answerMore: ((response: Response) => void) | undefined;
  const more = new Promise<Response>(resolve => { answerMore = resolve; });
  let moreRequested = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A999918391')) return Response.json(entity);
    if (url.pathname.endsWith('/works') && url.searchParams.get('sort') === 'cited_by_count:desc') {
      if (url.searchParams.get('page') === '2') {
        moreRequested = true;
        return more;
      }
      return Response.json({ results: [work(1, 10), work(2, 5)], meta: { count: 60 } });
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => {
    cleanup();
    answerMore?.(Response.json({ results: [], meta: { count: 0 } }));
    await loaded.close();
  });
  window.history.replaceState({ usr: { entity, entityType: 'author' }, key: 'paper-insertion' }, '', '/explorer/author/A999918391');
  const { container } = renderExplorer(loaded);
  const first = await screen.findByRole('button', { name: 'Test Paper 1' });
  const row = first.closest<HTMLElement>('.list-row');
  assert.ok(row);
  const disclosure = within(row).getByRole('button', { name: /^Authors:/ });
  fireEvent.click(disclosure);
  assert.equal(disclosure.getAttribute('aria-expanded'), 'true');
  first.focus();
  assert.equal(document.activeElement === first, true);
  await enterPageEnd();
  await waitFor(() => assert.equal(moreRequested, true));
  await act(async () => {
    answerMore?.(Response.json({ results: [work(3, 50)], meta: { count: 60 } }));
    await more;
  });
  const inserted = await screen.findByRole('button', { name: 'Test Paper 3' });
  assert.deepEqual([...container.querySelectorAll('.list-row-title-btn')].map(button => button.textContent), ['Test Paper 3', 'Test Paper 1', 'Test Paper 2']);
  assert.equal(screen.getByRole('button', { name: 'Test Paper 1' }) === first, true, 'sorting a new page must preserve the existing paper row');
  assert.equal(first.isConnected, true);
  assert.equal(row.isConnected, true);
  assert.equal(document.activeElement === first, true);
  assert.equal(within(row).getByRole('button', { name: /^Authors:/ }).getAttribute('aria-expanded'), 'true');
  assert.equal(inserted.closest('.list-row')?.hasAttribute('data-arriving'), true);
});

/** Each row's title or name with the step it arrives on, or null when it stays still. */
const arrivals = (container: HTMLElement, rows: string, name: string) => [...container.querySelectorAll<HTMLElement>(rows)]
  .map(row => [row.querySelector(name)?.textContent, row.hasAttribute('data-arriving') ? row.style.getPropertyValue('--arrival-step') : null]);

function onDesktop(t: TestContext, platform?: string) {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  Object.defineProperty(globalThis, 'paperTokDesktop', {
    configurable: true,
    value: { ...(platform ? { platform } : {}), zoomFactor: () => 1, invoke: async () => ({ value: null }), listen: () => () => {} },
  });
  t.after(() => {
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
}

test('on desktop a further page and pointer sort cascade like the first, while Back stays still', async t => {
  onDesktop(t);
  const enterPageEnd = observePageEnds(t);
  const entity = { id: 'https://openalex.org/A999918392', display_name: 'Test Person', works_count: 60, cited_by_count: 100 };
  const work = (index: number) => ({
    id: `https://openalex.org/W991840${index}`, title: `Test Paper ${index}`, display_name: `Test Paper ${index}`,
    publication_date: `202${index}-01-01`, publication_year: 2020 + index, cited_by_count: 100 - index, type: 'article',
    authorships: [{ author: { id: entity.id, display_name: entity.display_name } }],
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A999918392')) return Response.json(entity);
    const sort = url.searchParams.get('sort');
    if (url.pathname.endsWith('/works') && sort) {
      if (url.searchParams.get('page') === '2') return Response.json({ results: [work(3), work(4), work(5)], meta: { count: 60 } });
      // Ordered by date, the first page has nothing to show and the list asks for the next one itself.
      return Response.json({ results: sort.startsWith('publication_date') ? [] : [work(1), work(2)], meta: { count: 60 } });
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState({ usr: { entity, entityType: 'author' }, key: 'desktop-papers' }, '', '/explorer/author/A999918392');
  const session = { visits: createSessionCache(), publicationPages: createSessionCache() };
  // The second page arrives while the first page's skeletons are still dissolving.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { container } = renderExplorer(loaded, session);
  const rows = () => arrivals(container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn');
  await t.waitFor(() => screen.getByRole('button', { name: 'Test Paper 1' }));
  const first = [['Test Paper 1', '0'], ['Test Paper 2', '1']];
  assert.deepEqual(rows(), first);

  await enterPageEnd();
  await t.waitFor(() => screen.getByRole('button', { name: 'Test Paper 5' }));
  const both = [...first, ['Test Paper 3', '0'], ['Test Paper 4', '1'], ['Test Paper 5', '2']];
  assert.deepEqual(rows(), both, 'the new rows start their own cascade and the shown ones keep their place');

  cleanup();
  t.mock.timers.reset();
  const returned = renderExplorer(loaded, session);
  await within(returned.container).findByRole('button', { name: 'Test Paper 5' });
  assert.deepEqual(arrivals(returned.container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn'),
    both.map(([title]) => [title, null]), 'rows restored by Back stay still');

  fireEvent.click(within(returned.container).getByRole('combobox', { name: /sort/i }));
  const recent = await screen.findByRole('option', { name: 'Most recent' });
  fireEvent.mouseMove(recent);
  fireEvent.pointerDown(recent);
  fireEvent.click(recent);
  await waitFor(() => assert.equal(returned.container.querySelectorAll('.explorer-grid > .list-row:not(.ex-skel-row)').length, 0));
  await waitFor(() => assert.equal(returned.container.querySelectorAll('.explorer-grid > .list-row:not(.ex-skel-row)').length, 3), { timeout: 3_000 });
  assert.deepEqual(
    arrivals(returned.container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn'),
    [['Test Paper 5', '0'], ['Test Paper 4', '1'], ['Test Paper 3', '2']],
    'a pointer sort cascades the reloaded list in reading order',
  );
});

test('on desktop each page of authors and pointer author sort cascade, while tab returns stay still', async t => {
  onDesktop(t);
  const enterPageEnd = observePageEnds(t);
  const entity = { id: 'https://openalex.org/I999918393', display_name: 'Test Institution', works_count: 0, cited_by_count: 0 };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/institutions/I999918393')) return Response.json(entity);
    if (url.pathname.endsWith('/authors')) return Response.json({
      results: url.searchParams.get('page') === '2' ? [author(3), author(4)] : [author(1), author(2)], meta: { count: 60 },
    });
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState({ usr: { entity, entityType: 'institution' }, key: 'desktop-authors' }, '', '/explorer/institution/I999918393');
  const { container } = renderExplorer(loaded);
  const cards = () => arrivals(container, '.ee-author-card:not(.ex-skel-row)', '.ee-author-name');
  fireEvent.click(await screen.findByRole('button', { name: 'Authors' }));
  await screen.findByText('Test Author 1');
  assert.deepEqual(cards(), [['Test Author 1', '0'], ['Test Author 2', '1']]);
  await enterPageEnd();
  await screen.findByText('Test Author 4');
  assert.deepEqual(cards(), [['Test Author 1', '0'], ['Test Author 2', '1'], ['Test Author 3', '0'], ['Test Author 4', '1']]);

  fireEvent.click(screen.getByRole('button', { name: /^Papers/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Authors/ }));
  await screen.findByText('Test Author 4');
  assert.ok(cards().every(([, step]) => step === null));

  fireEvent.click(within(container).getByRole('combobox', { name: 'Sort authors' }));
  const byName = await screen.findByRole('option', { name: /Name/ });
  fireEvent.mouseMove(byName);
  fireEvent.pointerDown(byName);
  fireEvent.click(byName);
  assert.deepEqual(
    cards(),
    [['Test Author 1', '0'], ['Test Author 2', '1'], ['Test Author 3', '2'], ['Test Author 4', '3']],
    'pointer author sort cascades the reordered directory cleanly',
  );
});

test('on macOS year-bar click dissolves generic paper skeletons into cascading rows, cached clear skips skeletons, and removing a chip restores focus', async t => {
  onDesktop(t, 'macos');
  const thisYear = new Date().getFullYear();
  const prevYear = thisYear - 1;
  const entity = {
    id: 'https://openalex.org/A999918401',
    display_name: 'Yi-Yun Example',
    works_count: 2,
    cited_by_count: 2,
    summary_stats: { h_index: 1 },
    counts_by_year: [
      { year: prevYear, works_count: 1 },
      { year: thisYear, works_count: 1 },
    ],
  };
  const paperPrev = {
    id: 'https://openalex.org/W9918411',
    title: 'Gamma-ray burst observation',
    display_name: 'Gamma-ray burst observation',
    publication_date: `${prevYear}-06-01`,
    publication_year: prevYear,
    cited_by_count: 2,
    type: 'article',
    authorships: [{ author: { id: entity.id, display_name: entity.display_name } }],
  };
  const paperNow = {
    id: 'https://openalex.org/W9918412',
    title: 'Recent follow-up study',
    display_name: 'Recent follow-up study',
    publication_date: `${thisYear}-02-01`,
    publication_year: thisYear,
    cited_by_count: 0,
    type: 'article',
    authorships: [{ author: { id: entity.id, display_name: entity.display_name } }],
  };
  let answerYear: ((response: Response) => void) | undefined;
  const yearFetch = new Promise<Response>(resolve => { answerYear = resolve; });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A999918401')) return Response.json(entity);
    if (url.pathname.endsWith('/works') && !url.search.includes('fwci')) {
      const filter = url.searchParams.get('filter') ?? '';
      if (filter.includes(`publication_year:${prevYear}`)) return yearFetch;
      if (filter.includes(`publication_year:${thisYear}`)) return Response.json({ results: [paperNow], meta: { count: 1 } });
      return Response.json({ results: [paperPrev, paperNow], meta: { count: 2 } });
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => {
    cleanup();
    answerYear?.(Response.json({ results: [paperPrev], meta: { count: 1 } }));
    await loaded.close();
  });
  window.history.replaceState({ usr: { entity, entityType: 'author' }, key: 'mac-year-chart' }, '', '/explorer/author/A999918401');
  const session = { visits: createSessionCache(), publicationPages: createSessionCache() };
  const { container } = renderExplorer(loaded, session);
  await screen.findByRole('button', { name: 'Gamma-ray burst observation' });
  await waitFor(() => assert.ok(container.querySelector('.ayc-column')), { timeout: 4_000 });
  // Wait for any initial handover to settle.
  await waitFor(() => assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0), { timeout: 2_500 });

  // Click the previous year bar with the pointer -> immediate skeleton, no stale rows.
  const yearBar = screen.getByRole('button', { name: new RegExp(`^${prevYear}, 1 paper`) });
  fireEvent.click(yearBar, { detail: 1 });
  const skeletons = [...container.querySelectorAll<HTMLElement>('.explorer-grid > .ex-skel-row')];
  assert.equal(skeletons.length, 5, 'clicking an uncached year bar immediately shows the five generic paper skeletons');
  assert.equal(container.querySelectorAll('.explorer-grid > .list-row:not(.ex-skel-row)').length, 0);
  assert.equal(container.querySelector('.explorer-grid')?.getAttribute('aria-busy'), 'true');
  const yearChip = await screen.findByRole('button', { name: `Remove filter: ${prevYear}` });
  assert.ok(yearChip);

  // Resolve the year fetch -> the matching skeleton node dissolves over the single arriving paper row (no overflow skeletons).
  await act(async () => {
    answerYear?.(Response.json({ results: [paperPrev], meta: { count: 1 } }));
    await yearFetch;
  });
  await screen.findByRole('button', { name: 'Gamma-ray burst observation' });
  const currentSkeletons = [...container.querySelectorAll<HTMLElement>('.explorer-grid > .ex-skel-row')];
  assert.equal(currentSkeletons.length, 1, 'short-list handover keeps only one dissolving skeleton for the single landed paper');
  assert.equal(
    currentSkeletons[0] === skeletons[0],
    true,
    'the first skeleton row stays mounted during the macOS handover dissolve',
  );
  assert.equal(currentSkeletons[0].hasAttribute('data-leaving'), true);
  assert.equal(currentSkeletons[0].style.getPropertyValue('--step'), '0');
  const landedRow = screen.getByRole('button', { name: 'Gamma-ray burst observation' }).closest<HTMLElement>('.list-row')!;
  assert.equal(landedRow.getAttribute('data-arriving'), 'handover');
  assert.equal(landedRow.style.getPropertyValue('--arrival-step'), '0');
  assert.equal(
    container.querySelector('.explorer-content > [role="status"]')?.textContent,
    `1 paper shown for ${prevYear}, sorted by most cited.`,
  );
  assert.ok(within(container).getByRole('button', { name: 'Filters 1' }), 'Filters trigger keeps whitespace before the active count');

  // Remove the focused year chip with the pointer -> cached unfiltered list skips skeletons, cascades rows, and restores focus to Filters.
  yearChip.focus();
  const observer = new MutationObserver(() => {});
  observer.observe(container, { childList: true, subtree: true });
  fireEvent.click(yearChip, { detail: 1 });
  const addedNodes = observer.takeRecords().flatMap(record => [...record.addedNodes]);
  observer.disconnect();
  const sawSkeletonOnCachedClear = addedNodes.some(
    node => node instanceof HTMLElement && (node.matches('.ex-skel-row:not([data-leaving])') || Boolean(node.querySelector('.ex-skel-row:not([data-leaving])'))),
  );
  assert.equal(sawSkeletonOnCachedClear, false, 'clearing back to a cached unfiltered page never flashes a skeleton');
  assert.equal(document.activeElement === container.querySelector('.ee-filters'), true, 'removing the last chip restores focus to the Filters trigger');
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0, 'clearing cancels any active leaving skeleton');
  assert.deepEqual(
    arrivals(container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn'),
    [['Gamma-ray burst observation', '0'], ['Recent follow-up study', '1']],
    'cached clear arrives in a clean cascade without flashing skeletons',
  );
  assert.equal(
    container.querySelector('.explorer-content > [role="status"]')?.textContent,
    '2 papers shown, sorted by most cited.',
  );

  // Keyboard activation on the year bar lands instantly with zero arrival animation,
  // and moving the pointer afterward restores smooth transitions on the year chart.
  const cachedYearBar = screen.getByRole('button', { name: new RegExp(`^${prevYear}, 1 paper`) });
  fireEvent.click(cachedYearBar, { detail: 0 });
  assert.deepEqual(
    arrivals(container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn'),
    [['Gamma-ray burst observation', null]],
    'keyboard year selection skips row cascade motion',
  );
  const chartFigure = screen.getByRole('figure', { name: /Papers per year/ });
  assert.equal(chartFigure.hasAttribute('data-instant'), true);
  fireEvent.pointerMove(cachedYearBar);
  fireEvent.pointerOver(cachedYearBar);
  assert.equal(chartFigure.hasAttribute('data-instant'), false, 'pointer hover clears instant state after keyboard chart selection');

  // Keyboard chip removal also sets external instant on the chart, and subsequent pointer movement clears it.
  const keyboardYearChip = screen.getByRole('button', { name: `Remove filter: ${prevYear}` });
  fireEvent.click(keyboardYearChip, { detail: 0 });
  assert.equal(chartFigure.hasAttribute('data-instant'), true);
  fireEvent.pointerMove(document);
  assert.equal(chartFigure.hasAttribute('data-instant'), false, 'pointer movement clears external instant state after keyboard chip removal');
});

test('on macOS Filters popover and rapid Most cited <-> Most recent switches use unified handover, never flash cached skeletons, and stay interruptible', async t => {
  onDesktop(t, 'macos');
  const entity = {
    id: 'https://openalex.org/A999918402',
    display_name: 'Interruptible Author',
    works_count: 2,
    cited_by_count: 42,
    summary_stats: { h_index: 2 },
  };
  const citedTop = {
    id: 'https://openalex.org/W9918421',
    title: 'Highly cited classic',
    display_name: 'Highly cited classic',
    publication_date: '2021-03-01',
    publication_year: 2021,
    cited_by_count: 40,
    type: 'article',
    primary_location: { is_published: true, source: { type: 'journal', display_name: 'Nature' } },
    authorships: [{ author: { id: entity.id, display_name: entity.display_name } }],
  };
  const recentTop = {
    id: 'https://openalex.org/W9918422',
    title: 'Newest preprint',
    display_name: 'Newest preprint',
    publication_date: '2026-08-01',
    publication_year: 2026,
    cited_by_count: 2,
    type: 'preprint',
    authorships: [{ author: { id: entity.id, display_name: entity.display_name } }],
  };
  let answerRecent: ((response: Response) => void) | undefined;
  let recentFetch = new Promise<Response>(resolve => { answerRecent = resolve; });
  let answerPeer: ((response: Response) => void) | undefined;
  const peerFetch = new Promise<Response>(resolve => { answerPeer = resolve; });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A999918402')) return Response.json(entity);
    if (url.pathname.endsWith('/works') && !url.search.includes('fwci')) {
      const filter = url.searchParams.get('filter') ?? '';
      const sort = url.searchParams.get('sort') ?? '';
      if (filter.includes('primary_location.is_published:true')) return peerFetch;
      if (sort === 'publication_date:desc') return recentFetch;
      return Response.json({ results: [citedTop, recentTop], meta: { count: 2 } });
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => {
    cleanup();
    answerRecent?.(Response.json({ results: [recentTop, citedTop], meta: { count: 2 } }));
    answerPeer?.(Response.json({ results: [citedTop], meta: { count: 1 } }));
    await loaded.close();
  });
  window.history.replaceState({ usr: { entity, entityType: 'author' }, key: 'mac-sort-filter' }, '', '/explorer/author/A999918402');
  const session = { visits: createSessionCache(), publicationPages: createSessionCache() };
  const { container } = renderExplorer(loaded, session);
  await screen.findByRole('button', { name: 'Highly cited classic' });
  await waitFor(() => assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0), { timeout: 2_500 });

  // Switch to Most recent (uncached) -> immediate skeleton, no pre-sorted flash of old rows!
  const sortTrigger = within(container).getByRole('combobox', { name: 'Sort by' });
  fireEvent.click(sortTrigger, { detail: 1 });
  const recentOption = await screen.findByRole('option', { name: 'Most recent' });
  fireEvent.mouseMove(recentOption);
  fireEvent.pointerDown(recentOption);
  fireEvent.click(recentOption, { detail: 1 });
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 5, 'uncached sort immediately enters skeleton loading without flashing re-sorted old rows');
  assert.equal(container.querySelectorAll('.explorer-grid > .list-row:not(.ex-skel-row)').length, 0);

  // Rapidly toggle back to Most cited BEFORE Most recent finishes -> cancels pending skeleton cleanly from cache!
  fireEvent.click(sortTrigger, { detail: 1 });
  const citedOption = await screen.findByRole('option', { name: 'Most cited' });
  fireEvent.mouseMove(citedOption);
  fireEvent.pointerDown(citedOption);
  fireEvent.click(citedOption, { detail: 1 });
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0, 'interrupting with cached Most cited skips skeletons');
  assert.deepEqual(
    arrivals(container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn'),
    [['Highly cited classic', '0'], ['Newest preprint', '1']],
  );

  // Resolve the superseded Most recent fetch late -> cannot overwrite Most cited!
  await act(async () => {
    answerRecent?.(Response.json({ results: [recentTop, citedTop], meta: { count: 2 } }));
    await recentFetch;
  });
  assert.deepEqual(
    [...container.querySelectorAll('.list-row-title-btn')].map(button => button.textContent),
    ['Highly cited classic', 'Newest preprint'],
    'superseded sort response cannot overwrite the active order',
  );

  // Now switch to Most recent again with a fresh fetch and let it complete -> handover dissolve + cascade.
  recentFetch = new Promise<Response>(resolve => { answerRecent = resolve; });
  fireEvent.click(sortTrigger, { detail: 1 });
  const recentOptionAgain = await screen.findByRole('option', { name: 'Most recent' });
  fireEvent.mouseMove(recentOptionAgain);
  fireEvent.pointerDown(recentOptionAgain);
  fireEvent.click(recentOptionAgain, { detail: 1 });
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row:not([data-leaving])').length, 5);
  await act(async () => {
    answerRecent?.(Response.json({ results: [recentTop, citedTop], meta: { count: 2 } }));
    await recentFetch;
  });
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row[data-leaving]').length, 2);
  assert.deepEqual(
    [...container.querySelectorAll<HTMLElement>('.explorer-grid > .list-row:not(.ex-skel-row)')]
      .map(row => [row.querySelector('.list-row-title-btn')?.textContent, row.getAttribute('data-arriving'), row.style.getPropertyValue('--arrival-step')]),
    [['Newest preprint', 'handover', '0'], ['Highly cited classic', 'handover', '1']],
  );
  assert.equal(
    container.querySelector('.explorer-content > [role="status"]')?.textContent,
    '2 papers shown, sorted by most recent.',
  );

  // Keyboard sort switch back to cached Most cited -> popup opens instant and rows stay still (no cascade/skeleton).
  sortTrigger.focus();
  fireEvent.keyDown(sortTrigger, { key: 'Enter' });
  fireEvent.click(sortTrigger, { detail: 0 });
  const citedOptionKeyboard = await screen.findByRole('option', { name: 'Most cited' });
  const sortPopup = citedOptionKeyboard.closest<HTMLElement>('[data-slot="select-content"]');
  assert.equal(sortPopup?.hasAttribute('data-instant'), true, 'keyboard-opened sort popup sets data-instant');
  fireEvent.keyDown(citedOptionKeyboard, { key: 'Enter' });
  fireEvent.click(citedOptionKeyboard, { detail: 0 });
  assert.deepEqual(
    arrivals(container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn'),
    [['Highly cited classic', null], ['Newest preprint', null]],
    'keyboard sort selection skips row cascade motion',
  );
  assert.equal(
    container.querySelector('.explorer-content > [role="status"]')?.textContent,
    '2 papers shown, sorted by most cited.',
  );

  // Open Filters popover and toggle Peer-reviewed only with pointer -> unified skeleton handover + badge + chip + Clear all focus retention.
  const filtersButton = within(container).getByRole('button', { name: 'Filters' });
  fireEvent.pointerDown(filtersButton);
  fireEvent.click(filtersButton, { detail: 1 });
  const peerSwitch = await screen.findByRole('switch', { name: 'Peer-reviewed only' });
  fireEvent.pointerDown(peerSwitch);
  fireEvent.click(peerSwitch, { detail: 1 });
  assert.ok(within(container).getByRole('button', { name: 'Filters 1' }));
  assert.equal(container.querySelector('.ee-filters-count')?.textContent, '1');
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row:not([data-leaving])').length, 5);
  await act(async () => {
    answerPeer?.(Response.json({ results: [citedTop], meta: { count: 1 } }));
    await peerFetch;
  });
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row[data-leaving]').length, 1);
  assert.equal(screen.getByRole('button', { name: 'Highly cited classic' }).closest('.list-row')?.getAttribute('data-arriving'), 'handover');

  // Keyboard toggle off on Peer-reviewed only -> cached unfiltered list lands still with zero cascade or skeleton.
  peerSwitch.focus();
  fireEvent.keyDown(peerSwitch, { key: ' ' });
  fireEvent.click(peerSwitch, { detail: 0 });
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0);
  assert.deepEqual(
    arrivals(container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn'),
    [['Highly cited classic', null], ['Newest preprint', null]],
    'keyboard Switch toggle keeps reloaded rows still',
  );

  // Re-enable Peer-reviewed only via pointer, then Clear all keeps focus on Clear all (focusableWhenDisabled) and returns without skeletons.
  fireEvent.pointerDown(peerSwitch);
  fireEvent.click(peerSwitch, { detail: 1 });
  const clearAll = screen.getByRole('button', { name: 'Clear all' });
  clearAll.focus();
  fireEvent.pointerDown(clearAll);
  fireEvent.click(clearAll, { detail: 1 });
  assert.equal(document.activeElement === clearAll, true, 'Clear all stays focusable when disabled so focus is never dropped');
  assert.equal(clearAll.getAttribute('aria-disabled'), 'true');
  assert.equal(container.querySelector('.ee-filters-count') === null, true);
  assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0);
});

test('prefers-reduced-motion keeps filter/year/sort reloads functional without stuck states', async t => {
  onDesktop(t, 'macos');
  const originalMatchMedia = window.matchMedia.bind(window);
  t.mock.method(window, 'matchMedia', (query: string) => ({
    ...originalMatchMedia(query),
    matches: query.includes('prefers-reduced-motion') ? true : originalMatchMedia(query).matches,
  }));
  const entity = { id: 'https://openalex.org/A999918403', display_name: 'Reduced Motion Author', works_count: 2, cited_by_count: 10 };
  const paper1 = { id: 'https://openalex.org/W9918431', title: 'First paper', display_name: 'First paper', publication_date: '2024-01-01', publication_year: 2024, cited_by_count: 10, type: 'article', authorships: [{ author: { id: entity.id, display_name: entity.display_name } }] };
  const paper2 = { id: 'https://openalex.org/W9918432', title: 'Second paper', display_name: 'Second paper', publication_date: '2026-01-01', publication_year: 2026, cited_by_count: 1, type: 'article', authorships: [{ author: { id: entity.id, display_name: entity.display_name } }] };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A999918403')) return Response.json(entity);
    if (url.pathname.endsWith('/works') && !url.search.includes('fwci')) {
      return Response.json({
        results: url.searchParams.get('sort') === 'publication_date:desc' ? [paper2, paper1] : [paper1, paper2],
        meta: { count: 2 },
      });
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState({ usr: { entity, entityType: 'author' }, key: 'reduced-motion' }, '', '/explorer/author/A999918403');
  const { container } = renderExplorer(loaded, { visits: createSessionCache(), publicationPages: createSessionCache() });
  await screen.findByRole('button', { name: 'First paper' });
  await waitFor(() => assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0), { timeout: 2_500 });

  fireEvent.click(within(container).getByRole('combobox', { name: 'Sort by' }), { detail: 1 });
  const recent = await screen.findByRole('option', { name: 'Most recent' });
  fireEvent.mouseMove(recent);
  fireEvent.pointerDown(recent);
  fireEvent.click(recent, { detail: 1 });
  await waitFor(() => assert.deepEqual(
    [...container.querySelectorAll('.list-row-title-btn')].map(button => button.textContent),
    ['Second paper', 'First paper'],
  ));
  await waitFor(() => assert.equal(container.querySelectorAll('.explorer-grid > .ex-skel-row').length, 0), { timeout: 2_500 });
});

test('reopening a cached desktop Explorer page mounts all visible rows immediately without a premature partial-load box', async t => {
  onDesktop(t);
  const { entityPapersRequestKey } = await import('../../utils/entity-explorer.ts');

  const makeCached = (authorId: string, name: string, count: number) => {
    const entity = { id: `https://openalex.org/${authorId}`, display_name: name, works_count: count, cited_by_count: 500 };
    const cachedPapers = Array.from({ length: count }, (_, index) => ({
      id: `${authorId}-W${String(index + 1).padStart(2, '0')}`,
      title: `Relativity Paper ${index + 1}`,
      authors: [{ name, id: entity.id }],
      year: 2025,
      published: '2025-01-01',
      citationCount: 200 - index,
      citationCountKnown: true,
      categories: ['gr-qc'],
      primaryCategory: 'gr-qc',
      sources: { openalex: true },
    }));
    const listKey = entityPapersRequestKey({
      type: 'author',
      id: authorId,
      entity,
      entityDisplayName: name,
      sortBy: 'cited_by_count:desc',
      page: 1,
      searchQuery: '',
      filters: { category: '', peerReviewed: false, dateRange: '', year: null },
      searchParams: '',
    });
    const publicationPages = createSessionCache<{ papers: unknown[]; hasMore: boolean; freshUntil: number; error: string | null }>();
    publicationPages.set(listKey, {
      papers: cachedPapers,
      hasMore: false,
      error: 'PARTIAL_PUBLICATIONS_LOAD_FAILED',
      freshUntil: 0,
    });
    return { entity, publicationPages };
  };

  const clean = makeCached('A999918394', 'Cached Physicist', 57);
  const failing = makeCached('A999918395', 'Failing Refresh Physicist', 24);
  let releaseClean: (() => void) | undefined;
  let releaseFail: (() => void) | undefined;
  const cleanRefresh = new Promise<void>(resolve => { releaseClean = resolve; });
  const failRefresh = new Promise<void>(resolve => { releaseFail = resolve; });
  t.after(() => { releaseClean?.(); releaseFail?.(); });
  // Mock fetch before loading EntityExplorer, because OpenAlexClient captures globalThis.fetch on import.
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A999918394')) return Response.json(clean.entity);
    if (url.pathname.endsWith('/authors/A999918395')) return Response.json(failing.entity);
    if (url.pathname.endsWith('/works') && url.searchParams.get('sort')) {
      if (url.searchParams.get('filter')?.includes('A999918394')) {
        await cleanRefresh;
        return Response.json({
          results: Array.from({ length: 30 }, (_, index) => ({
            id: `https://openalex.org/W991841${String(index + 1).padStart(2, '0')}`,
            title: `Refreshed Relativity Paper ${index + 1}`,
            display_name: `Refreshed Relativity Paper ${index + 1}`,
            publication_date: '2025-01-01',
            publication_year: 2025,
            cited_by_count: 200 - index,
            type: 'article',
            authorships: [{ author: { id: clean.entity.id, display_name: clean.entity.display_name } }],
          })),
          meta: { count: 30 },
        });
      }
      if (url.searchParams.get('filter')?.includes('A999918395')) {
        await failRefresh;
        return new Response('provider failed', { status: 400 });
      }
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });

  // Case 1: Reopen a stale cached 57-paper page while its clean background refresh is in flight.
  window.history.replaceState({ usr: { entity: clean.entity, entityType: 'author' }, key: 'cached-explorer-clean' }, '', '/explorer/author/A999918394');
  const first = renderExplorer(loaded, { visits: createSessionCache(), publicationPages: clean.publicationPages });

  const mountedRows = first.container.querySelectorAll('.explorer-grid > .list-row:not(.ex-skel-row)');
  assert.ok(mountedRows.length >= 24, `expected at least 24 cached rows immediately on desktop, got ${mountedRows.length}`);
  assert.ok(screen.getByRole('button', { name: 'Relativity Paper 9' }), 'row 9 is rendered immediately on frame 0');
  assert.ok(screen.getByRole('button', { name: 'Relativity Paper 24' }), 'row 24 is rendered immediately on frame 0');
  assert.equal(first.container.querySelector('.explorer-inline-error'), null, 'no partial-load notice appears under partial rows or while refreshing');

  await act(async () => {
    releaseClean?.();
    await cleanRefresh;
  });
  await screen.findByRole('button', { name: 'Refreshed Relativity Paper 1' }, { timeout: 5_000 });
  assert.equal(first.container.querySelector('.explorer-inline-error'), null, 'clean refresh settles without an error banner');
  cleanup();

  // Case 2: Reopen a stale cached 24-paper page whose background refresh fails: error stays hidden
  // while refreshing, then appears once the refresh settles and all rows are mounted.
  window.history.replaceState({ usr: { entity: failing.entity, entityType: 'author' }, key: 'cached-explorer-fail' }, '', '/explorer/author/A999918395');
  const second = renderExplorer(loaded, { visits: createSessionCache(), publicationPages: failing.publicationPages });
  assert.equal(second.container.querySelector('.explorer-inline-error'), null, 'error stays hidden while stale refresh is in flight');
  await act(async () => {
    releaseFail?.();
    await failRefresh;
  });
  await waitFor(() => assert.ok(second.container.querySelector('.explorer-inline-error'), 'error banner appears once refresh settles with failure'), { timeout: 5_000 });
});
