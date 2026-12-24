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
    const { observer, target } = await waitFor(() => {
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

function onDesktop(t: TestContext) {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: { zoomFactor: () => 1, invoke: async () => ({ value: null }), listen: () => () => {} } });
  t.after(() => {
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
}

test('on desktop a further page of papers cascades like the first, while a new order and a return stay still', async t => {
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
  const { container } = renderExplorer(loaded, session);
  const rows = () => arrivals(container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn');
  await screen.findByRole('button', { name: 'Test Paper 1' });
  const first = [['Test Paper 1', '0'], ['Test Paper 2', '1']];
  assert.deepEqual(rows(), first);

  await enterPageEnd();
  await screen.findByRole('button', { name: 'Test Paper 5' });
  const both = [...first, ['Test Paper 3', '0'], ['Test Paper 4', '1'], ['Test Paper 5', '2']];
  assert.deepEqual(rows(), both, 'the new rows start their own cascade and the shown ones keep their place');

  cleanup();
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
  assert.ok(arrivals(returned.container, '.explorer-grid > .list-row:not(.ex-skel-row)', '.list-row-title-btn').every(([, step]) => step === null),
    'a list in another order comes back still');
});

test('on desktop each page of authors cascades, and the list shown again by its tab stays still', async t => {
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
});
