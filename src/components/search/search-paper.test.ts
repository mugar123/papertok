import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, mock, test } from 'node:test';
import { Activity, createElement, type ReactNode } from 'react';
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadReaderRouteOwner } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { searchPaperDestination } from '../../utils/search-destinations.ts';
import { createSessionCache } from '../../utils/session-cache.ts';

let app: Awaited<ReturnType<typeof loadReaderRouteOwner>>;
let fetchOverride: ((url: URL) => Response | Promise<Response> | null) | null = null;
before(async () => {
  mockDesktop(() => null);
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    const custom = fetchOverride?.(url);
    if (custom) return custom;
    if (url.pathname.endsWith('/arxiv') || url.hostname === 'export.arxiv.org') {
      return new Response('<feed xmlns="http://www.w3.org/2005/Atom"></feed>');
    }
    return Response.json({ results: [], meta: { count: 0 }, header: { numFound: 0 }, notes: [] });
  });
  Object.assign(globalThis, { DOMParser: window.DOMParser, DOMRect: window.DOMRect, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  app = await loadReaderRouteOwner('search');
});
afterEach(() => {
  fetchOverride = null;
  cleanup();
  localStorage.clear();
});
after(async () => {
  await app.close();
  mock.restoreAll();
  Reflect.deleteProperty(document, 'fonts');
  for (const key of ['paperTokDesktop', 'DOMParser', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, key);
});

const quickPaper = paperLegacyAdapter({ id: 'local', title: 'Unindexed paper' });
const destination = searchPaperDestination(quickPaper, 'signals');

function HistoryControls() {
  const { search } = useLocation();
  const navigate = useNavigate();
  return createElement('div', null,
    createElement(Link, { to: { pathname: '/search', search }, replace: false, state: { focusSearch: true } }, 'Return to search'),
    createElement(Link, { to: destination.path, replace: false, state: destination.state }, 'Open from quick search'),
    createElement('button', { onClick: () => { void navigate(-1); } }, 'Previous search'),
    createElement('button', { onClick: () => { void navigate(1); } }, 'Next search'),
    createElement('output', { 'aria-label': 'Search URL' }, search));
}

function AppRoutes({ toolbar, visits }: { toolbar: HTMLElement; visits: ReturnType<typeof createSessionCache> }) {
  const location = useLocation();
  const navigationType = useNavigationType();
  return createElement(Routes, { location },
    createElement(Route, { path: '/lists', element: 'Previous page' }),
    createElement(Route, { path: '/search', element: createElement(app.Page, { navigationType, visits, searchSlot: toolbar }) }));
}

function renderSearch(search = '?q=signals', fromPalette = false) {
  const { contexts, CustomFeedsContext } = app;
  const toolbar = document.createElement('div');
  const paper = paperLegacyAdapter({ id: 'W102', title: 'Optical signals' });
  const visits = createSessionCache();
  visits.set(JSON.stringify(['default', 'signals', 'all']), {
    results: { papers: [paper], authors: [], topics: [], institutions: [], journals: [], projects: [] }, pending: [], issues: [],
  });
  const values = {
    ToolbarSlotContext: toolbar,
    AuthContext: { user: { uid: 'reader' } },
    AnalyticsContext: { trackEvent: async () => {} },
    LanguageContext: { language: 'en', locale: 'en' },
    FollowingContext: { followedEntities: [], followedByType: {}, isFollowing: () => false, isFollowPending: () => false },
    FeedContext: { personalLibrary: {}, likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (value: { id: string }) => value.id },
    SimilarFeedContext: { openSimilar() {} },
  };
  const entry = { key: 'default', pathname: '/search', search, state: fromPalette ? destination.state : null };
  let tree: ReactNode = createElement(MemoryRouter, { initialEntries: ['/lists', entry], useTransitions: false },
    createElement(HistoryControls),
    createElement('div', { id: 'main-content' }, createElement('div', { className: 'page-transition' },
      createElement(AppRoutes, { toolbar, visits }))));
  tree = createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } }, tree);
  for (const [name, value] of Object.entries(values)) tree = createElement(contexts[name].Provider, { value }, tree);
  const view = render(tree);
  view.container.prepend(toolbar);
}

async function openPaper(fromPalette = false) {
  renderSearch('?q=signals', fromPalette);
  if (!fromPalette) fireEvent.click(await screen.findByRole('button', { name: 'Optical signals' }));
  await screen.findByRole('dialog', { name: 'Paper details' });
  return screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search PaperTok' });
}

const dismissed = () => waitFor(() => assert.ok(!screen.queryByRole('dialog', { name: 'Paper details' })));

test('a suggestion on the empty search page keeps the field while setting both term and scope', async () => {
  renderSearch('');
  const field = screen.getByRole<HTMLInputElement>('searchbox');
  fireEvent.click(await screen.findByRole('button', { name: /Geoffrey Hinton/ }));
  await waitFor(() => assert.equal(screen.getByLabelText('Search URL').textContent, '?q=Geoffrey+Hinton&scope=authors'));
  assert.ok(field.isConnected && document.activeElement === field);
  assert.equal(field.value, 'Geoffrey Hinton');
  assert.ok(screen.getByRole('heading', { name: 'Geoffrey Hinton' }));
});

test('the journal suggestion searches journals by title', async () => {
  fetchOverride = url => url.pathname.endsWith('/autocomplete/sources')
    ? Response.json({ results: [{ id: 'https://openalex.org/S137773608', display_name: 'Nature', hint: 'Nature Portfolio' }] })
    : null;
  renderSearch('');
  fireEvent.click(await screen.findByRole('button', { name: /^Nature/ }));
  await waitFor(() => assert.equal(screen.getByLabelText('Search URL').textContent, '?q=Nature&scope=journals'));
  assert.ok(await screen.findByRole('tab', { name: 'Journals 1', selected: true }));
  assert.ok(screen.getByRole('button', { name: 'Nature' }));
});

test('the skeleton stays over the answer until it has dissolved, and a query typed meanwhile brings it back whole', async () => {
  fetchOverride = url => url.pathname.endsWith('/autocomplete/sources')
    ? Response.json({ results: [{ id: 'https://openalex.org/S137773608', display_name: 'Nature', hint: 'Nature Portfolio' }] })
    : null;
  const skeleton = () => document.querySelector('.search-skeleton');
  const arriving = () => document.querySelector('.search-filtered-results[data-arriving]');
  renderSearch('?q=nature&scope=journals');
  const field = screen.getByRole('searchbox');
  assert.ok(skeleton() && !skeleton()!.hasAttribute('data-leaving'));
  assert.ok(await screen.findByRole('button', { name: 'Nature' }));
  assert.ok(skeleton()!.hasAttribute('data-leaving') && arriving());
  // JSDOM: see page-transition.test.ts. A row ending before the last one leaves the skeleton there.
  fireEvent(skeleton()!.querySelector('.list-row')!, new window.Event('webkitAnimationEnd', { bubbles: true }));
  assert.ok(skeleton());

  fireEvent.change(field, { target: { value: 'nature phys' } });
  assert.ok(skeleton() && !skeleton()!.hasAttribute('data-leaving'));
  assert.ok(await screen.findByRole('button', { name: 'Nature' }));
  fireEvent(skeleton()!, new window.Event('webkitAnimationEnd', { bubbles: true }));
  assert.ok(!skeleton());
  assert.ok(arriving());
});

for (const platform of ['windows', 'linux'] as const) {
  test(`${platform} hands the skeleton over to the answer, as macOS does`, async t => {
    t.after(() => { mockDesktop(() => null); });
    Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform });
    renderSearch('?q=nature&scope=journals');
    assert.ok(document.querySelector('.search-skeleton'));
    assert.ok(!document.querySelector('.search-loading-state'));
  });
}

test('results that were never waited for are there without an arrival', async () => {
  renderSearch();
  const arrival = () => document.querySelector('.search-skeleton, .search-filtered-results[data-arriving]');
  assert.ok(await screen.findByRole('button', { name: 'Optical signals' }));
  assert.ok(!arrival());
  fireEvent.click(screen.getByRole('tab', { name: 'Papers 1' }));
  assert.ok(await screen.findByRole('tab', { name: 'Papers 1', selected: true }));
  assert.ok(!arrival());
});

test('a tab already answered has no arrival when the reader leaves another that is still loading', async () => {
  let release = () => {};
  const held = new Promise<Response>(resolve => { release = () => resolve(new Response('offline', { status: 503 })); });
  fetchOverride = url => url.pathname.endsWith('/autocomplete/sources')
    ? Response.json({ results: [{ id: 'https://openalex.org/S137773608', display_name: 'Nature', hint: 'Nature Portfolio' }] })
    : url.hostname === 'api.ror.org' ? held : null;
  const arrival = () => document.querySelector('.search-skeleton, .search-filtered-results[data-arriving]');
  try {
    renderSearch('?q=nature&scope=journals');
    assert.ok(await screen.findByRole('button', { name: 'Nature' }));
    fireEvent.click(screen.getByRole('tab', { name: /^Institutions/ }));
    await waitFor(() => assert.ok(document.querySelector('.search-skeleton:not([data-leaving])')));
    fireEvent.click(screen.getByRole('tab', { name: /^Journals/ }));
    assert.ok(await screen.findByRole('button', { name: 'Nature' }));
    assert.ok(!arrival());
  } finally {
    release();
  }
});

test('syncing typed text to the URL leaves the focused search field mounted', async () => {
  renderSearch('?scope=authors');
  const field = screen.getByRole<HTMLInputElement>('searchbox');
  field.focus();
  fireEvent.change(field, { target: { value: 'radio' } });
  await waitFor(() => assert.equal(screen.getByLabelText('Search URL').textContent, '?q=radio&scope=authors'));
  assert.ok(field.isConnected && document.activeElement === field);
});

test('quick search over Search adopts the new query and consumes a paper without a public URL once', async () => {
  renderSearch('?scope=authors');
  fireEvent.click(screen.getByRole('link', { name: 'Open from quick search' }));
  assert.ok(await screen.findByRole('heading', { name: 'Unindexed paper' }));
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, 'signals');
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  await waitFor(() => assert.equal(screen.getByLabelText('Search URL').textContent, '?scope=authors'));
  fireEvent.click(screen.getByRole('button', { name: 'Next search' }));
  await waitFor(() => assert.equal(screen.getByLabelText('Search URL').textContent, '?q=signals'));
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, 'signals');
  assert.ok(!screen.queryByRole('dialog', { name: 'Paper details' }));
});

test('editing the title bar query reveals the results without following the palette Back action', async () => {
  const field = await openPaper(true);
  field.focus();
  fireEvent.change(field, { target: { value: 'radio' } });
  await dismissed();
  assert.ok(document.activeElement === field);
  assert.ok(screen.getByRole('heading', { name: 'radio' }));
});

test('result tabs push the scope and history restores it without replacing the field', async () => {
  renderSearch();
  const field = screen.getByRole('searchbox');
  const papers = await screen.findByRole('tab', { name: 'Papers 1' });
  assert.equal(screen.getByRole('tab', { name: 'Authors 0' }).getAttribute('aria-disabled'), 'true');
  act(() => { papers.focus(); });
  fireEvent.click(papers);
  await waitFor(() => assert.equal(screen.getByLabelText('Search URL').textContent, '?q=signals&scope=papers'));
  assert.ok(document.activeElement === papers);
  assert.ok(screen.getByRole('button', { name: 'Optical signals' }));
  fireEvent.click(screen.getByRole('button', { name: 'Previous search' }));
  assert.ok(await screen.findByRole('tab', { name: 'All 1', selected: true }));
  assert.equal(screen.getByLabelText('Search URL').textContent, '?q=signals');
  fireEvent.click(screen.getByRole('button', { name: 'Next search' }));
  assert.ok(await screen.findByRole('tab', { name: 'Papers 1', selected: true }));
  assert.ok(screen.getByRole('searchbox') === field);
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.ok(await screen.findByRole('heading', { name: 'Try a search' }));
});

test('returning to search on the same route restores focus and allows the paper to reopen', async () => {
  const field = await openPaper();
  fireEvent.click(screen.getByRole('link', { name: 'Return to search' }));
  await dismissed();
  await waitFor(() => assert.ok(document.activeElement === field));
  assert.equal(field.value, 'signals');
  fireEvent.click(screen.getByRole('button', { name: 'Optical signals' }));
  assert.ok(await screen.findByRole('dialog', { name: 'Paper details' }));
});

test('Back and Forward restore each search after editing the newer entry', async () => {
  const field = await openPaper();
  fireEvent.click(screen.getByRole('link', { name: 'Return to search' }));
  await dismissed();
  fireEvent.change(field, { target: { value: '' } });
  await waitFor(() => assert.equal(screen.getByLabelText('Search URL').textContent, ''));
  fireEvent.click(screen.getByRole('button', { name: 'Previous search' }));
  assert.ok(await screen.findByRole('button', { name: 'Optical signals' }));
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, 'signals');
  fireEvent.click(screen.getByRole('button', { name: 'Next search' }));
  assert.ok(await screen.findByRole('heading', { name: 'Try a search' }));
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, '');
});

test('Back on a paper opened by quick search still returns to the previous page', async () => {
  await openPaper(true);
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  assert.ok(await screen.findByText('Previous page'));
});

test('returning to a kept Search page after opening another tab keeps its results without refetching', async () => {
  let rorRequests = 0;
  let searchEvents = 0;
  let clockOffset = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + clockOffset;
  fetchOverride = url => {
    if (url.hostname !== 'api.ror.org') return null;
    rorRequests += 1;
    if (rorRequests > 1) return new Response('offline', { status: 503 });
    return Response.json({
      items: [{
        id: 'https://ror.org/02f40zc51',
        names: [{ value: 'University of Salamanca', types: ['ror_display'] }],
        locations: [{ geonames_details: { country_name: 'Spain', country_code: 'ES' } }],
      }],
    });
  };
  try {
    const { contexts, CustomFeedsContext } = app;
    const toolbar = document.createElement('div');
    const visits = createSessionCache();
    const values = {
      ToolbarSlotContext: toolbar,
      AuthContext: { user: { uid: 'reader' } },
      AnalyticsContext: {
        trackEvent: async (name: string) => { if (name === 'search_performed') searchEvents += 1; },
      },
      LanguageContext: { language: 'en', locale: 'en' },
      FollowingContext: { followedEntities: [], followedByType: {}, isFollowing: () => false, isFollowPending: () => false },
      FeedContext: { personalLibrary: {}, likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (value: { id: string }) => value.id },
      SimilarFeedContext: { openSimilar() {} },
    };
    const entry = { key: 'tab-keep', pathname: '/search', search: '?q=salamanca&scope=papers', state: null };
    const build = (mode: 'visible' | 'hidden') => {
      let tree: ReactNode = createElement(MemoryRouter, { initialEntries: [entry], useTransitions: false },
        createElement('div', { id: 'main-content' }, createElement('div', { className: 'page-transition' },
          createElement(contexts.PausedRouteContext.Provider, { value: mode === 'hidden' },
            createElement(Activity, { mode, children: createElement(AppRoutes, { toolbar, visits }) })))));
      tree = createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } }, tree);
      for (const [name, value] of Object.entries(values)) tree = createElement(contexts[name].Provider, { value }, tree);
      return tree;
    };
    const view = render(build('visible'));
    view.container.prepend(toolbar);
    const institutionsTab = await screen.findByRole('tab', { name: /^Institutions/ });
    await waitFor(() => assert.equal(searchEvents, 1));
    fireEvent.click(institutionsTab);
    assert.ok(await screen.findByText('University of Salamanca'));
    assert.equal(rorRequests, 1);
    const arrival = () => document.querySelector('.search-skeleton, .search-filtered-results[data-arriving]');
    assert.ok(arrival());

    // Hide the kept page, expire ROR's in-memory cache, and bring the page back while ROR fails.
    view.rerender(build('hidden'));
    clockOffset = 31 * 60 * 1000;
    view.rerender(build('visible'));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });

    assert.ok(screen.getByText('University of Salamanca'));
    assert.ok(!arrival(), 'returning to settled results must not play their arrival again');
    assert.equal(rorRequests, 1, 'reconnecting a settled tab must not refetch ROR');
    assert.equal(searchEvents, 1, 'reconnecting a settled search must not log search_performed again');
  } finally {
    Date.now = realNow;
  }
});
