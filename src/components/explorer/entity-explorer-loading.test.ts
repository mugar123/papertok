import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { toast } from 'sonner';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadEntityExplorer } from '../../../tests/dom/component-modules.ts';
import { createSessionCache } from '../../utils/session-cache.ts';

function renderExplorer(loaded: Awaited<ReturnType<typeof loadEntityExplorer>>, publicMode = true) {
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
        path: publicMode ? '/public/entity/:type/:id' : '/explorer/:type/:id', element: createElement(Explorer, { visits: createSessionCache(), publicMode }),
      }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  return render(tree);
}

for (const [type, id] of [['author', 'A900000041'], ['institution', 'I900000042'], ['project', 'project-loading-shape']]) {
  test(`${type} loading reserves its live hero topology and search-before-tabs order`, async t => {
    localStorage.clear();
    sessionStorage.clear();
    let answer: ((response: Response) => void) | undefined;
    const response = new Promise<Response>(resolve => { answer = resolve; });
    t.mock.method(globalThis, 'fetch', () => response);
    const loaded = await loadEntityExplorer();
    t.after(async () => { cleanup(); answer?.(Response.json({ results: [], header: { numFound: 0 } })); await loaded.close(); });
    window.history.replaceState(null, '', `/public/entity/${type}/${id}`);
    const { container } = renderExplorer(loaded);
    const loading = screen.getByRole('status', { name: 'Loading' });
    assert.ok(loading.querySelector('.ehc-layout > .ehc-layout-main > .ehc-header'));
    if (type === 'author') {
      assert.ok(loading.querySelector('.ehc-header .ehc-activity'));
      assert.ok(loading.querySelector('.ehc-header .ehc-stats-grid'));
    } else {
      assert.ok(loading.querySelector('.ehc-layout--sheet > .ehc-project-aside > .ehc-project-sheet > .ehc-stats-grid'));
      assert.equal(loading.querySelector('.ehc-header .ehc-stats-grid'), null);
    }
    assert.equal(loading.querySelectorAll('.ex-skel-follow').length, 0);
    assert.equal(loading.querySelectorAll('.ehc-info > .ex-skel').length, 2);
    if (type === 'project') {
      assert.ok(loading.querySelector('.ehc-layout-main > .project-summary-box--reserved'));
      assert.equal(loading.querySelector('.ehc-visual-slot'), null);
    }
    const toolbar = container.querySelector('.explorer-toolbar--list');
    assert.ok(toolbar);
    assert.ok(toolbar.children[0].matches('.ex-skel-search'));
    assert.equal(toolbar.querySelector('.ee-filter-bar'), null, 'public pages do not show desktop filters');
    assert.ok(toolbar.children[1].matches('.ee-seg'));
  });
}

for (const phone of [false, true]) {
  test(`app loading ${phone ? 'omits desktop filters on a phone' : 'reserves desktop filters'}`, async t => {
    localStorage.clear();
    sessionStorage.clear();
    const media = window.matchMedia.bind(window);
    t.mock.method(window, 'matchMedia', (query: string) => ({ ...media(query), matches: query.includes('max-width') ? phone : media(query).matches }));
    let answer: ((response: Response) => void) | undefined;
    const response = new Promise<Response>(resolve => { answer = resolve; });
    t.mock.method(globalThis, 'fetch', () => response);
    const loaded = await loadEntityExplorer();
    t.after(async () => { cleanup(); answer?.(Response.json({ results: [] })); await loaded.close(); });
    window.history.replaceState(null, '', '/explorer/author/A900000046');
    const { container } = renderExplorer(loaded, false);
    const toolbar = container.querySelector('.explorer-toolbar--list');
    assert.ok(toolbar);
    assert.equal(toolbar.querySelectorAll('.ee-filter-bar').length, phone ? 0 : 1);
    if (!phone) {
      assert.equal(toolbar.querySelector('.ee-filter-bar')?.children.length, 4);
      assert.equal(toolbar.querySelectorAll('button:not(:disabled)').length, 0, 'loading controls cannot receive keyboard focus');
    }
    assert.ok(toolbar.lastElementChild?.matches('.ee-seg'));
  });
}

for (const type of ['author', 'institution']) {
  test(`${type} impact stays pending from a handed profile until its sample actually answers`, async t => {
    localStorage.clear();
    sessionStorage.clear();
    const id = type === 'author' ? 'A900000043' : 'I900000044';
    // Synthetic identified profiles and an empty FWCI sample, not a live-provider result.
    const entity = { id: `https://openalex.org/${id}`, display_name: `Pending ${type}`, works_count: 7,
      cited_by_count: 12, summary_stats: { h_index: 2 } };
    let answerEntity: ((response: Response) => void) | undefined;
    let answerImpact: ((response: Response) => void) | undefined;
    const profile = new Promise<Response>(resolve => { answerEntity = resolve; });
    const sample = new Promise<Response>(resolve => { answerImpact = resolve; });
    let impactRequested = false;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith(`/${type}s/${id}`)) return profile;
      if (url.searchParams.get('select')?.includes('fwci')) {
        impactRequested = true;
        return sample;
      }
      return Response.json({ results: [], meta: { count: 0 } });
    });
    const loaded = await loadEntityExplorer();
    t.after(async () => {
      cleanup();
      answerEntity?.(Response.json(entity));
      answerImpact?.(Response.json({ results: [], meta: { count: 0 } }));
      await loaded.close();
    });
    window.history.replaceState({ usr: { entity, entityType: type }, key: `impact-${type}` }, '', `/public/entity/${type}/${id}`);
    renderExplorer(loaded);
    assert.ok(screen.getByRole('heading', { name: `Pending ${type}` }));
    assert.equal(screen.queryByText('Insufficient data'), null);
    assert.equal(screen.getByLabelText('Calculating recent impact').getAttribute('aria-busy'), 'true');
    await act(async () => { answerEntity?.(Response.json(entity)); await profile; });
    await waitFor(() => assert.equal(impactRequested, true));
    assert.equal(screen.queryByText('Insufficient data'), null);
    await act(async () => {
      answerImpact?.(Response.json({ results: [], meta: { count: 0 } }));
      await sample;
    });
    assert.ok(await screen.findByText('Insufficient data'));
    assert.equal(screen.queryByLabelText('Calculating recent impact'), null);
  });
}

test('a handed author whose full profile is missing stops calculating and reports unavailable impact', async t => {
  localStorage.clear();
  sessionStorage.clear();
  const entity = { id: 'https://openalex.org/A900000045', display_name: 'Missing profile', works_count: 7,
    cited_by_count: 12, summary_stats: { h_index: 2 } };
  let answer: ((response: Response) => void) | undefined;
  const response = new Promise<Response>(resolve => { answer = resolve; });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A900000045')) return response;
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); answer?.(new Response(null, { status: 404 })); await loaded.close(); });
  window.history.replaceState({ usr: { entity, entityType: 'author' }, key: 'missing-profile' }, '', '/public/entity/author/A900000045');
  renderExplorer(loaded);
  assert.ok(screen.getByLabelText('Calculating recent impact'));
  await act(async () => { answer?.(new Response(null, { status: 404 })); await response; });
  assert.ok(await screen.findByText('Unavailable'));
  assert.ok(screen.getByRole('heading', { name: 'Missing profile' }));
  assert.equal(screen.queryByLabelText('Calculating recent impact'), null);
  assert.equal(screen.queryByText('Insufficient data'), null);
});

test('an institution lookup with no match leaves the author open and reports the failure in Notifications', async t => {
  const entity = {
    id: 'https://openalex.org/A900000047', display_name: 'Local author',
    last_known_institutions: [{ display_name: 'No Match University' }],
  };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A900000047')) return Response.json(entity);
    if (url.hostname === 'www.wikidata.org') return Response.json({ query: { search: [] } });
    return Response.json({ items: [], results: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); toast.dismiss(); await loaded.close(); });
  window.history.replaceState({ usr: { entity, entityType: 'author' } }, '', '/public/entity/author/A900000047');
  renderExplorer(loaded);
  const link = await screen.findByRole('button', { name: 'No Match University' });
  fireEvent.click(link);
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'We could not find this institution profile.')));
  assert.ok(!screen.queryByText('We could not find this institution profile.'));
  assert.equal(link.hasAttribute('disabled'), false);
  assert.equal(location.pathname, '/public/entity/author/A900000047');
});
