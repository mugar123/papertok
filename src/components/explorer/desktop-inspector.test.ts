import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, useState, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, renderHook, waitFor, within } from '@testing-library/react';
import { loadEntityExplorer } from '../../../tests/dom/component-modules.ts';
import { createSessionCache } from '../../utils/session-cache.ts';
import { useInspectorReady, type InspectorStep } from './use-inspector-ready.ts';

function deferred() {
  let answer!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { answer = resolve; });
  return { answer, response };
}

type Visits = ReturnType<typeof createSessionCache>;

function renderDesktopExplorer(loaded: Awaited<ReturnType<typeof loadEntityExplorer>>, visits: Visits, publicationPages?: Visits,
  { still = false, isSliding = () => false }: { still?: boolean; isSliding?: () => boolean } = {}) {
  const { Explorer, contexts, CustomFeedsContext, PageTransitionCustomProvider, PageArrivalProvider } = loaded;
  const values: Record<string, unknown> = {
    AuthContext: { user: null },
    AnalyticsContext: { trackEvent() {}, consent: 'denied' },
    LanguageContext: { language: 'en', locale: 'en-US' },
    FeedContext: { likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (paper: { id: string }) => paper.id },
    SimilarFeedContext: { openSimilar() {} },
  };
  let tree: ReactNode = createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } },
    createElement(BrowserRouter, null, createElement(Routes, null,
      createElement(Route, { path: '/explorer/:type/:id', element: createElement(Explorer, { visits, ...{ publicationPages }, publicMode: false }) }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  // An account that follows whatever it is told to.
  function Account() {
    const [following, setFollowing] = useState(false);
    const toggleFollow = async () => { setFollowing(!following); return !following; };
    return createElement(contexts.FollowingContext.Provider, { value: { isFollowing: () => following, isFollowPending: () => false, toggleFollow } }, tree);
  }
  return render(createElement(PageTransitionCustomProvider, { value: { direction: 0, lateral: false, historyDirection: 0, still } },
    createElement(PageArrivalProvider, { value: isSliding }, createElement(Account)))).container;
}

function onDesktop(t: test.TestContext, platform = 'macos') {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: { platform, zoomFactor: () => 1, invoke: async () => ({ value: null }), listen: () => () => {} } });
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

const REGIONS = { header: '.explorer-hero', toolbar: '.explorer-toolbar-wrapper', facts: '.ee-facts-list' };
/** The regions taking their skeleton's place at this moment. */
const arriving = (container: HTMLElement) => Object.entries(REGIONS)
  .flatMap(([region, selector]) => container.querySelector(`${selector}[data-arriving]`) ? [region] : []);
const atRest = (container: HTMLElement) => waitFor(() => {
  assert.deepEqual(arriving(container), []);
  assert.equal(container.querySelector('[data-leaving]'), null);
}, { timeout: 3_000 });

/** Every region that takes its skeleton's place from now on, and the placeholders that give theirs up. */
function watchArrivals(container: HTMLElement) {
  const seen = new Set<string>();
  const dissolved = new Set<Element>();
  const look = () => {
    for (const region of arriving(container)) seen.add(region);
    for (const placeholder of container.querySelectorAll('[data-leaving]')) dissolved.add(placeholder);
  };
  new MutationObserver(look).observe(container, { attributes: true, childList: true, subtree: true });
  look();
  return { seen, dissolved };
}

/** An author with papers in three of the last five years, whose profile, papers and ORCID record the test answers. */
async function openAuthor(t: test.TestContext, id: string, address = `/explorer/author/${id}`) {
  const profile = deferred();
  const papers = deferred();
  const orcid = deferred();
  const thisYear = new Date().getFullYear();
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith(`/authors/${id}`)) return (await profile.response).clone();
    if (url.pathname.endsWith('/works') && !url.search.includes('fwci')) return (await papers.response).clone();
    if (url.hostname === 'pub.orcid.org') return (await orcid.response).clone();
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  const answerPapers = () => act(async () => { papers.answer(Response.json({ results: [], meta: { count: 0 } })); await papers.response; });
  t.after(async () => { cleanup(); profile.answer(Response.json({})); await answerPapers(); orcid.answer(Response.json({})); await loaded.close(); });
  window.history.replaceState({ key: 'first' }, '', address);
  return {
    loaded,
    answerPapers,
    answerProfile: () => act(async () => {
      profile.answer(Response.json({ ...authorRecord(id), counts_by_year: [4, 1, 3].map((works_count, i) => ({ year: thisYear - 2 * i, works_count })) }));
      await profile.response;
    }),
    answerCareer: () => act(async () => {
      orcid.answer(Response.json({ person: {}, 'activities-summary': {} }));
      await orcid.response;
    }),
  };
}

test('the header and its toolbar take their skeleton\'s place together, the facts when they answer, and each only once', async t => {
  onDesktop(t);
  const { loaded, answerProfile, answerPapers, answerCareer } = await openAuthor(t, 'A900000077');
  const container = renderDesktopExplorer(loaded, createSessionCache());
  const [header, toolbar, panel, row] = ['.explorer-hero-content > .ehc-main', '.explorer-toolbar', '.ee-facts-list[data-pending]', '.explorer-grid > .ex-skel-row']
    .map(placeholder => container.querySelector(placeholder)!);
  const { seen, dissolved } = watchArrivals(container);
  assert.deepEqual([...seen], [], 'nothing arrives while the profile is on its way');

  await answerProfile();
  await waitFor(() => assert.deepEqual([...seen], ['header', 'toolbar']));
  assert.equal(container.querySelector('h1')?.textContent, 'Ada Example');
  for (const placeholder of [header, toolbar]) {
    assert.ok(dissolved.has(placeholder), 'the placeholders already on screen are the ones that dissolve');
    assert.equal(placeholder.getAttribute('aria-hidden'), 'true');
  }
  assert.ok(isPending(container) && panel.isConnected && !dissolved.has(panel), 'the facts have a wait of their own');
  assert.ok(row.isConnected && row.hasAttribute('data-opening'), 'so do the papers, whose rows keep their turn in the light');
  await waitFor(() => assert.deepEqual([header.isConnected, toolbar.isConnected], [false, false]), { timeout: 3_000 });
  assert.deepEqual(arriving(container), []);

  seen.clear();
  await answerPapers();
  await answerCareer();
  await waitFor(() => assert.ok(dissolved.has(panel)), { timeout: 3_000 });
  assert.deepEqual([...facts(container)!.querySelectorAll<HTMLElement>('.ayc-bar')].map(bar => bar.closest<HTMLElement>('.ayc-column')!.style.getPropertyValue('--i')),
    ['5', '6', '7', '8', '9'], 'each year with a bar takes its turn from its place on the axis');
  await atRest(container);
  assert.deepEqual([...seen], ['facts'], 'the header does not arrive again with them');

  seen.clear();
  fireEvent.click(facts(container)!.querySelector('.ayc-column[aria-pressed]:not([aria-disabled])')!, { detail: 1 });
  fireEvent.change(container.querySelector('.explorer-search-box input')!, { target: { value: 'circuits' } });
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 800); }); });
  const follow = container.querySelector('.follow-toggle')!;
  fireEvent.click(follow);
  await waitFor(() => assert.equal(follow.getAttribute('aria-pressed'), 'true'));
  assert.deepEqual([...seen], [], 'a year and a search reload the papers and nothing else, and a follow changes its button');
});

for (const [linked, arrival, what] of [
  ['Ada Example', 'named', 'stays where it is while the rest of the header arrives'],
  ['A. Example', '', 'gives way to the one the author goes by, which arrives with the rest'],
] as const) {
  test(`the name its link gave, ${linked}, ${what}`, async t => {
    onDesktop(t);
    const { loaded, answerProfile } = await openAuthor(t, 'A900000078', `/explorer/author/A900000078?name=${encodeURIComponent(linked)}`);
    const container = renderDesktopExplorer(loaded, createSessionCache());
    const heading = () => within(container).getByRole('heading', { level: 1 }).textContent;
    assert.equal(heading(), linked);
    await answerProfile();
    await waitFor(() => assert.equal(container.querySelector('.explorer-hero')?.getAttribute('data-arriving'), arrival));
    assert.equal(heading(), 'Ada Example', 'and only one of the two is read out');
  });
}

test('a profile that fails and is asked for again arrives when it answers', async t => {
  onDesktop(t);
  let isDown = true;
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A900000081')) return isDown ? new Response(null, { status: 500 }) : Response.json(authorRecord('A900000081'));
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState({ key: 'first' }, '', '/explorer/author/A900000081');
  const container = renderDesktopExplorer(loaded, createSessionCache());
  const retry = await within(container).findByRole('button', { name: 'Try again' }, { timeout: 5_000 });
  const { seen } = watchArrivals(container);
  isDown = false;
  fireEvent.click(retry);
  assert.ok(container.querySelector('.explorer-skeleton'));
  await waitFor(() => assert.ok(facts(container)), { timeout: 5_000 });
  await atRest(container);
  assert.deepEqual([...seen], ['header', 'toolbar', 'facts']);
});

test('a journal lands once its page has slid in, and choosing a tab meanwhile ends its arrival', async t => {
  onDesktop(t);
  let isSliding = true;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/sources/S900000082')) return Response.json({ id: 'https://openalex.org/S900000082', type: 'journal', display_name: 'Example Letters', works_count: 48, cited_by_count: 389 });
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  const loaded = await loadEntityExplorer();
  t.after(async () => { cleanup(); await loaded.close(); });
  window.history.replaceState({ key: 'first' }, '', '/explorer/source/S900000082');
  const container = renderDesktopExplorer(loaded, createSessionCache(), undefined, { isSliding: () => isSliding });
  const { seen } = watchArrivals(container);
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 200); }); });
  assert.ok(container.querySelector('.explorer-skeleton'), 'its record is here, and the page still on its way');
  isSliding = false;
  await waitFor(() => assert.ok(seen.has('toolbar')));

  for (const tab of [/^Authors/, /^Papers/]) {
    fireEvent.click(within(container).getByRole('button', { name: tab }));
    assert.equal(arriving(container).includes('toolbar'), false, 'or the filters would arrive again with their tab');
    assert.equal(container.querySelector('.explorer-toolbar[data-leaving]'), null);
  }
});

for (const [type, id, record] of [
  ['author', 'A900000079', authorRecord('A900000079')],
  ['source', 'S900000079', { id: 'https://openalex.org/S900000079', type: 'journal', display_name: 'Example Letters', works_count: 48, cited_by_count: 389 }],
  ['topic', 'T900000079', { id: 'https://openalex.org/T900000079', display_name: 'Example Topic', works_count: 48, cited_by_count: 389 }],
] as const) {
  test(`${type}: a new visit to a profile already known has only its facts to wait for, and Back has nothing`, async t => {
    onDesktop(t);
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith(`/${type}s/${id}`)) return Response.json(record);
      if (url.hostname === 'pub.orcid.org') return Response.json({ person: {}, 'activities-summary': {} });
      return Response.json({ results: [], items: [], meta: { count: 0 } });
    });
    const loaded = await loadEntityExplorer();
    t.after(async () => { cleanup(); await loaded.close(); });
    const visits = createSessionCache();
    const pages = createSessionCache();
    window.history.replaceState({ key: 'first' }, '', `/explorer/${type}/${id}`);
    const first = renderDesktopExplorer(loaded, visits, pages);
    assert.ok(first.querySelector('.explorer-skeleton'));
    await waitFor(() => assert.ok(facts(first)), { timeout: 4_000 });
    assert.ok(arriving(first).includes('facts'), 'the page is left while its facts arrive');
    cleanup();

    window.history.replaceState({ key: 'second' }, '', `/explorer/${type}/${id}`);
    const again = renderDesktopExplorer(loaded, visits, pages);
    const { seen } = watchArrivals(again);
    assert.equal(again.querySelector('h1')?.textContent, record.display_name, 'the header is there on the first frame');
    await waitFor(() => assert.deepEqual([...seen], ['facts']), { timeout: 4_000 });
    cleanup();

    window.history.replaceState({ key: 'first' }, '', `/explorer/${type}/${id}`);
    const back = renderDesktopExplorer(loaded, visits, pages);
    const { seen: seenOnBack } = watchArrivals(back);
    assert.ok(facts(back));
    await act(async () => { await new Promise(resolve => { setTimeout(resolve, 300); }); });
    assert.deepEqual([...seenOnBack], []);
    assert.equal(back.querySelector('.explorer-hero [data-leaving], .explorer-toolbar-wrapper [data-leaving], .explorer-inspector [data-leaving]'), null);
  });
}

for (const [where, platform, still] of [['a page opened without motion', 'macos', true], ['Windows', 'windows', false], ['the web', null, false]] as const) {
  test(`${where}: the profile replaces its skeleton at once`, async t => {
    onDesktop(t, platform ?? undefined);
    if (!platform) Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    const { loaded, answerProfile, answerCareer } = await openAuthor(t, 'A900000080');
    const container = renderDesktopExplorer(loaded, createSessionCache(), undefined, { still });
    const { seen } = watchArrivals(container);
    if (platform !== 'macos') assert.ok(container.querySelector('.explorer-skeleton .ehc-header > .ehc-main'), 'the waiting page is still the one this platform had');
    await answerProfile();
    await answerCareer();
    await waitFor(() => assert.ok(platform ? facts(container) : container.querySelector('h1')), { timeout: 4_000 });
    assert.deepEqual([...seen], []);
    assert.equal(container.querySelector('.explorer-hero .ex-skel, .explorer-toolbar-wrapper .ex-skel, .explorer-inspector .ex-skel'), null);
  });
}
