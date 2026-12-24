import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { loadEntityExplorer } from '../../../tests/dom/component-modules.ts';
import { createSessionCache } from '../../utils/session-cache.ts';
import { useInspectorReady, type InspectorStep } from './use-inspector-ready.ts';

function deferred() {
  let answer!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { answer = resolve; });
  return { answer, response };
}

type Visits = ReturnType<typeof createSessionCache>;

function renderDesktopExplorer(loaded: Awaited<ReturnType<typeof loadEntityExplorer>>, visits: Visits, publicationPages?: Visits) {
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
    createElement(BrowserRouter, null, createElement(Routes, null,
      createElement(Route, { path: '/explorer/:type/:id', element: createElement(Explorer, { visits, ...{ publicationPages }, publicMode: false }) }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  return render(tree).container;
}

function onDesktop(t: test.TestContext) {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: { zoomFactor: () => 1, invoke: async () => ({ value: null }), listen: () => () => {} } });
  t.after(() => {
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
}

const facts = (container: HTMLElement) => container.querySelector<HTMLElement>('.explorer-inspector .ee-facts-list:not([data-pending])');
const isPending = (container: HTMLElement) => Boolean(container.querySelector('.explorer-inspector .ee-facts-list[data-pending]'));

test('an author inspector keeps its skeleton until impact and career have both answered, and a return opens on the facts', async t => {
  onDesktop(t);
  const orcid = deferred();
  const impact = deferred();
  // Synthetic records: a profile whose ORCID record and FWCI sample are answered by hand.
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A900000071')) return Response.json({
      id: 'https://openalex.org/A900000071', display_name: 'Ada Example', orcid: 'https://orcid.org/0000-0002-1825-0097',
      works_count: 48, cited_by_count: 389, summary_stats: { h_index: 10 },
    });
    if (url.hostname === 'pub.orcid.org') return (await orcid.response).clone();
    if (url.searchParams.get('select')?.includes('fwci')) return (await impact.response).clone();
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState(null, '', '/explorer/author/A900000071');
  const visits = createSessionCache();
  const container = renderDesktopExplorer(loaded, visits);

  await waitFor(() => assert.equal(container.querySelector('h1')?.textContent, 'Ada Example'));
  assert.ok(isPending(container), 'the name is on screen while the facts wait');
  await act(async () => {
    impact.answer(Response.json({ results: Array.from({ length: 30 }, (_, i) => ({ id: `W${i}`, fwci: 1.5, publication_year: 2026 })), meta: { count: 30 } }));
    await impact.response;
    await new Promise(resolve => { setTimeout(resolve, 50); });
  });
  assert.ok(isPending(container), 'one answer out of two does not open the panel');
  assert.equal(facts(container), null);

  await act(async () => {
    orcid.answer(Response.json({ person: {}, 'activities-summary': { employments: { 'affiliation-group': [{ summaries: [{ 'employment-summary': {
      organization: { name: 'Example Institute' }, 'role-title': 'Postdoctoral Scholar', 'start-date': { year: { value: '2026' } },
    } }] }] } } }));
    await orcid.response;
  });
  await waitFor(() => assert.ok(facts(container)), { timeout: 3_000 });
  assert.match(facts(container)!.textContent, /389.*Recent impact.*Postdoctoral Scholar/s);
  assert.equal(container.querySelector('.explorer-inspector [role="status"]')?.textContent, '');

  cleanup();
  const returned = renderDesktopExplorer(loaded, visits);
  assert.match(facts(returned)!.textContent, /Postdoctoral Scholar/, 'a return paints the facts at once');
});

test('the inspector opens without a provider that does not answer in time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(cleanup);
  const view = renderHook(({ step }: { step: InspectorStep }) => useInspectorReady({ loadKey: 'visit', complete: false, step, marks: [] }),
    { initialProps: { step: 'entity' as InspectorStep } });
  await act(async () => { t.mock.timers.tick(60_000); });
  assert.equal(view.result.current, false, 'without an entity there is nothing to open');
  view.rerender({ step: 'details' });
  await act(async () => { t.mock.timers.tick(4_000); });
  assert.equal(view.result.current, false);
  await act(async () => { t.mock.timers.tick(1_000); });
  assert.equal(view.result.current, true);
});

test('a different visit waits for its own facts', async t => {
  t.after(cleanup);
  const view = renderHook(({ loadKey, step }: { loadKey: string; step: InspectorStep }) => useInspectorReady({ loadKey, complete: false, step, marks: [] }),
    { initialProps: { loadKey: 'first', step: 'settled' as InspectorStep } });
  await waitFor(() => assert.equal(view.result.current, true));
  view.rerender({ loadKey: 'second', step: 'entity' });
  assert.equal(view.result.current, false);
});

/** A synthetic author whose answers are held or refused by the test. */
function authorRecord(id: string) {
  return { id: `https://openalex.org/${id}`, display_name: 'Ada Example', orcid: 'https://orcid.org/0000-0002-1825-0097',
    works_count: 48, cited_by_count: 389, summary_stats: { h_index: 10 } };
}

test('Try again after a failed load waits for the facts too', async t => {
  onDesktop(t);
  const impact = deferred();
  let refuse = true;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/institutions/I900000072') && refuse) throw new TypeError('offline');
    if (url.pathname.endsWith('/institutions/I900000072')) return Response.json({
      id: 'https://openalex.org/I900000072', display_name: 'Example University', works_count: 48, cited_by_count: 389 });
    if (url.searchParams.get('select')?.includes('fwci')) return (await impact.response).clone();
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); impact.answer(Response.json({ results: [], meta: { count: 0 } })); await loaded.close(); });
  window.history.replaceState(null, '', '/explorer/institution/I900000072');
  const container = renderDesktopExplorer(loaded, createSessionCache());
  const retry = await waitFor(() => {
    const button = [...container.querySelectorAll('button')].find(button => button.textContent === 'Try again');
    assert.ok(button);
    return button;
  }, { timeout: 12_000 });
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 50); }); });
  refuse = false;
  fireEvent.click(retry);
  await waitFor(() => assert.equal(container.querySelector('h1')?.textContent, 'Example University'), { timeout: 12_000 });
  assert.ok(isPending(container));
});

test('the same author opened again under another address waits for its own facts', async t => {
  onDesktop(t);
  let orcid = deferred();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A900000073')) return Response.json(authorRecord('A900000073'));
    if (url.hostname === 'pub.orcid.org') return (await orcid.response).clone();
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); orcid.answer(Response.json({})); await loaded.close(); });
  window.history.replaceState(null, '', '/explorer/author/A900000073');
  const container = renderDesktopExplorer(loaded, createSessionCache());
  await waitFor(() => assert.ok(isPending(container)));
  await act(async () => { orcid.answer(Response.json({ person: {}, 'activities-summary': {} })); });
  await waitFor(() => assert.ok(facts(container)), { timeout: 3_000 });

  orcid = deferred();
  await act(async () => {
    window.history.pushState(null, '', '/explorer/author/A900000073?name=Ada%20Example');
    window.dispatchEvent(new window.PopStateEvent('popstate', { state: null }));
    await new Promise(resolve => { setTimeout(resolve, 300); });
  });
  assert.equal(container.querySelector('h1')?.textContent, 'Ada Example');
  assert.ok(isPending(container), 'the first visit does not open the second');
});

test('the profile on screen opened again keeps its facts', async t => {
  onDesktop(t);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A900000074')) return Response.json(authorRecord('A900000074'));
    if (url.hostname === 'pub.orcid.org') return Response.json({ person: {}, 'activities-summary': {} });
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState({ key: 'first' }, '', '/explorer/author/A900000074');
  const container = renderDesktopExplorer(loaded, createSessionCache(), createSessionCache());
  await waitFor(() => assert.ok(facts(container)), { timeout: 3_000 });
  const list = facts(container);
  await openEntry('second', '/explorer/author/A900000074');
  assert.equal(facts(container) === list, true, 'the panel is the one already open');
});

/** Moves the mounted page to another entry of the browser's history. */
async function openEntry(key: string, address: string) {
  await act(async () => {
    window.history.pushState({ key }, '', address);
    window.dispatchEvent(new window.PopStateEvent('popstate', { state: { key } }));
    await new Promise(resolve => { setTimeout(resolve, 100); });
  });
}

test('an institution already read opens again with its Wikipedia text, without waiting out the deadline', async t => {
  onDesktop(t);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/institutions/I900000075')) return Response.json({
      id: 'https://openalex.org/I900000075', display_name: 'Example College', works_count: 48, cited_by_count: 389,
      ids: { wikidata: 'https://www.wikidata.org/wiki/Q900000075' } });
    if (url.hostname === 'www.wikidata.org') return Response.json({ entities: { Q900000075: { id: 'Q900000075', sitelinks: { enwiki: { title: 'Example College' } }, claims: {} } } });
    if (url.hostname === 'en.wikipedia.org') return Response.json({ query: { pages: { 1: {
      title: 'Example College', extract: 'Example College is a synthetic institution.', pageprops: { wikibase_item: 'Q900000075' }, fullurl: 'https://en.wikipedia.org/wiki/Example_College' } } } });
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState({ key: 'first' }, '', '/explorer/institution/I900000075');
  const container = renderDesktopExplorer(loaded, createSessionCache(), createSessionCache());
  await waitFor(() => assert.match(facts(container)?.textContent ?? '', /synthetic institution/), { timeout: 4_000 });

  await openEntry('second', '/explorer/institution/I900000075?name=Example%20College');
  await waitFor(() => assert.ok(facts(container)), { timeout: 3_000 });
  assert.match(facts(container)!.textContent, /synthetic institution/);
});

test('a returned panel opened again before its refresh ends waits rather than losing its facts', async t => {
  onDesktop(t);
  let orcid: ReturnType<typeof deferred> | null = null;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A900000076')) return Response.json(authorRecord('A900000076'));
    if (url.hostname === 'pub.orcid.org') return orcid ? (await orcid.response).clone() : Response.json({ person: {}, 'activities-summary': { employments: { 'affiliation-group': [{ summaries: [{ 'employment-summary': {
      organization: { name: 'Example Institute' }, 'role-title': 'Postdoctoral Scholar', 'start-date': { year: { value: '2026' } } } }] }] } } });
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); orcid?.answer(Response.json({})); await loaded.close(); });
  const visits = createSessionCache();
  const pages = createSessionCache();
  window.history.replaceState({ key: 'first' }, '', '/explorer/author/A900000076');
  const first = renderDesktopExplorer(loaded, visits, pages);
  await waitFor(() => assert.match(facts(first)?.textContent ?? '', /Postdoctoral Scholar/), { timeout: 4_000 });
  cleanup();

  orcid = deferred();
  const returned = renderDesktopExplorer(loaded, visits, pages);
  assert.match(facts(returned)!.textContent, /Postdoctoral Scholar/);
  await openEntry('second', '/explorer/author/A900000076');
  const shown = facts(returned);
  assert.ok(shown ? /Postdoctoral Scholar/.test(shown.textContent) : isPending(returned), 'an open panel never drops the career it showed');
});
