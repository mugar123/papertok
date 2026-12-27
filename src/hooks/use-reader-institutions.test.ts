import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, renderHook, waitFor, within } from '@testing-library/react';
import { loadPaperByline, loadReaderInstitutions } from '../../tests/dom/component-modules.ts';
import type { Paper } from '../models/paper.ts';

const paper: Paper = {
  id: 'saved-original', openAlexId: 'W99010', title: 'Source title', abstract: 'Source abstract',
  authors: [{ name: 'Ada Example', id: 'https://openalex.org/A99010' }, 'Grace Example'],
  sources: { primary: 'arxiv', enrichedBy: ['openalex'] },
  categories: ['cs.AI'], primaryCategory: 'cs.AI', doi: '10.1234/original', citationCount: 7,
};
const institution = { id: 'https://openalex.org/I99010', ror: 'https://ror.org/012345678', display_name: 'Work Institute' };
const work = (id = 'W99010') => ({
  id: `https://openalex.org/${id}`, title: 'Different provider title', cited_by_count: 999,
  authorships: [{ author: { id: 'https://openalex.org/A99010', display_name: 'Ada Example' }, institutions: [institution] }],
});

async function load(t: TestContext, holdPortraits = false) {
  window.localStorage.clear();
  const requests: Array<{ filter: string; answer: (body: unknown, status?: number) => void }> = [];
  const imageRequests: string[] = [];
  const portraitRequests: Array<(body: unknown) => void> = [];
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === 'https://api.ror.org' && url.pathname === '/v2/organizations') return Promise.resolve(Response.json({ items: [] }));
    if (url.pathname.startsWith('/openalex/authors/')) return Promise.resolve(Response.json({
      id: `https://openalex.org/${url.pathname.split('/').at(-1)}`, display_name: 'Ada Example', ids: {},
    }));
    if (url.pathname === '/author-portrait') return new Promise<Response>(resolve => {
      portraitRequests.push(body => resolve(Response.json(body)));
      if (!holdPortraits) resolve(Response.json({ status: 'not-found', portrait: null }));
    });
    if (url.hostname === 'www.wikidata.org') return Promise.resolve(Response.json({ query: { search: [] } }));
    if (url.pathname.startsWith('/openalex/institutions/')) {
      imageRequests.push(url.pathname);
      return Promise.resolve(Response.json({ id: `https://openalex.org/${url.pathname.split('/').at(-1)}`, display_name: institution.display_name }));
    }
    assert.equal(url.origin + url.pathname, 'https://api.papertok.app/openalex/works');
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      requests.push({ filter: url.searchParams.get('filter') ?? '', answer: (body, status = 200) => resolve(Response.json(body, { status })) });
    });
  });
  const { useReaderInstitutions, enrichPapersBatch, close } = await loadReaderInstitutions();
  t.after(async () => { cleanup(); await close(); window.localStorage.clear(); });
  return { useReaderInstitutions, enrichPapersBatch, requests, imageRequests, portraitRequests };
}

test('portrait preparation runs beside an already settled reader header without waiting for its source', async t => {
  const { useReaderInstitutions, portraitRequests, requests } = await load(t, true);
  const source = { ...paper, authors: [{ name: 'Ada Example', id: 'A99010' }], institutions: [{ id: institution.id, displayName: 'Work Institute' }] };
  const view = renderHook(() => useReaderInstitutions(source));
  assert.equal(view.result.current.settled, true);
  assert.equal(view.result.current.paper, source);
  await waitFor(() => assert.equal(portraitRequests.length, 1));
  assert.equal(view.result.current.settled, true, 'the portrait response is still pending');
  assert.equal(requests.length, 0, 'known identities need no work repair');
  await act(async () => { portraitRequests[0]({ status: 'not-found', portrait: null }); });
  assert.equal(view.result.current.paper, source);
});

test('opening on Mac leaves the image queue to the visible authors and institutions', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { useReaderInstitutions, portraitRequests, imageRequests } = await load(t);
  const source = {
    ...paper,
    authors: Array.from({ length: 7 }, (_, i) => ({ name: `Author ${i}`, id: `A9901${i}` })),
    institutions: Array.from({ length: 6 }, (_, i) => ({ displayName: `Institute ${i}`, id: `I9901${i}` })),
  };
  const view = renderHook(() => useReaderInstitutions(source));
  await act(async () => {});
  assert.equal(view.result.current.paper.authors.length, 7, 'all authors remain available to expand');
  assert.deepEqual(imageRequests, ['/openalex/institutions/I99010', '/openalex/institutions/I99011']);
  assert.equal(portraitRequests.length, 3);
});

test('reader repair adds work institutions and matched author metadata to an already enriched paper', async t => {
  const { useReaderInstitutions, requests, imageRequests } = await load(t);
  const view = renderHook(({ value }) => useReaderInstitutions(value), { initialProps: { value: paper } });
  assert.equal(view.result.current.settled, false);
  await waitFor(() => assert.equal(requests.length, 1));
  assert.equal(requests[0].filter, 'openalex:W99010');
  await act(async () => { requests[0].answer({ results: [work()] }); });
  await waitFor(() => assert.equal(view.result.current.settled, true));
  await waitFor(() => assert.equal(imageRequests.length, 1, 'recovered affiliations prepare their logos without waiting for the byline'));
  assert.deepEqual(view.result.current.paper, {
    ...paper,
    authors: [{ name: 'Ada Example', id: 'https://openalex.org/A99010', affiliation: 'Work Institute' }, 'Grace Example'],
    institutions: [{ id: institution.id, ror: institution.ror, displayName: institution.display_name }],
  });
  view.rerender({ value: { ...paper } });
  assert.equal(view.result.current.settled, true);
  assert.equal(requests.length, 1, 'a new copy of the same source paper does not refetch');
  assert.equal(imageRequests.length, 1);
  view.unmount();
  const reopened = renderHook(() => useReaderInstitutions(paper));
  assert.equal(reopened.result.current.settled, true, 'the shared cache supplies the initial render');
  assert.equal(reopened.result.current.paper.institutions?.[0].displayName, 'Work Institute');
  assert.equal(requests.length, 1);
});

test('readers with verified institutions and usable identities, no work identifier, or an embedded owner make no repair request', async t => {
  const { useReaderInstitutions, requests, imageRequests } = await load(t);
  const cases: Array<[Partial<Paper>, boolean]> = [
    [{ ...paper, authors: [{ name: 'Ada Example', id: 'A99010' }], institutions: [{ id: institution.id, displayName: 'Existing Institute' }] }, true],
    [{ ...paper, authors: [{ name: 'Ada Example', orcid: '0000-0002-1825-0097', affiliation: 'Source institute' }], institutions: [{ id: institution.id, displayName: 'Existing Institute' }] }, true],
    [{ id: 'unidentified', title: 'No identifier' }, true],
    [paper, false],
    [{ ...paper, institutions: [{ id: 'https://openalex.org/I99011', displayName: 'Embedded Institute' }] }, false],
  ];
  for (const [value, enabled] of cases) {
    const view = renderHook(() => useReaderInstitutions(value, enabled));
    assert.equal(view.result.current.settled, true);
    assert.equal(view.result.current.paper, value);
    view.unmount();
  }
  await waitFor(() => assert.deepEqual(imageRequests, ['/openalex/institutions/I99010'], 'only the enabled reader with known institutions prepares logos'));
  assert.equal(requests.length, 0);
});

test('plain affiliations gain verified work institutions on the first opening and reuse them on the next', async t => {
  const affiliation = 'School of Physics and Wuhan National High Magnetic Field Center, Huazhong University of Science and Technology, Wuhan 430074, China';
  const sources: Record<string, Paper> = {
    'author with identity': { ...paper, authors: [{ name: 'Ada Example', id: 'https://openalex.org/A99010', affiliation }] },
    'author without identity': { ...paper, authors: [{ name: 'Ada Example', affiliation }] },
    'unidentified work institution': { ...paper, authors: [{ name: 'Ada Example', id: 'https://openalex.org/A99010' }], institutions: [{ displayName: affiliation }] },
  };
  for (const [name, source] of Object.entries(sources)) await t.test(name, async t => {
    const { useReaderInstitutions, requests, imageRequests } = await load(t);
    const view = renderHook(() => useReaderInstitutions(source));
    assert.equal(view.result.current.settled, true, 'existing text never waits for identity recovery');
    assert.equal(view.result.current.paper, source);
    await waitFor(() => assert.equal(requests.length, 1));
    await act(async () => { requests[0].answer({ results: [work()] }); });
    const expected = {
      ...source,
      authors: source.authors.map(author => typeof author === 'string' ? author : { ...author, id: 'https://openalex.org/A99010' }),
      institutions: [...source.institutions ?? [], { id: institution.id, ror: institution.ror, displayName: institution.display_name }],
    };
    assert.deepEqual(view.result.current.paper, expected);
    assert.equal(view.result.current.settled, true);
    await waitFor(() => assert.equal(imageRequests.length, 1, 'the current header prepares the verified logo'));
    view.unmount();
    const reopened = renderHook(() => useReaderInstitutions(source));
    assert.deepEqual(reopened.result.current.paper, expected, 'cached work identities fill the same gap on the first render');
    assert.equal(reopened.result.current.settled, true);
    await waitFor(() => assert.equal(imageRequests.length, 1));
    assert.equal(requests.length, 1);
  });
});

test('the open reader links plain affiliation text when a later feed batch identifies the arXiv work', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const { PaperByline, close } = await loadPaperByline();
  t.after(close);
  const source: Paper = {
    ...paper, id: '2611.00003v2', openAlexId: undefined, authors: [{ name: 'Ada Example', affiliation: 'Work Institute' }],
  };
  function ReaderHeader() {
    return createElement(PaperByline, { paper: useReaderInstitutions(source).paper });
  }
  const view = render(createElement(ReaderHeader));
  await waitFor(() => assert.equal(requests.length, 1));
  assert.ok(view.getByText('Work Institute'));
  assert.equal(view.queryByRole('link', { name: /Work Institute/ }), null);
  await act(async () => { requests[0].answer({ results: [] }); });
  const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => {
    requests[1].answer({ results: [{ ...work(), locations: [{ landing_page_url: 'https://arxiv.org/abs/2611.00003' }] }] });
    await batch;
  });
  const link = view.getByRole('link', { name: /Work Institute/ });
  assert.equal(link.getAttribute('href'), '/explorer/institution/I99010?name=Work%20Institute');
  assert.equal(requests.length, 2);
});

// Synthetic responses for the same work, with one author and one institution only partially indexed.
const completeWork = {
  ...work(), authorships: [{ ...work().authorships[0], institutions: [institution,
    { id: 'https://openalex.org/I99012', display_name: 'Second Institute' }] }],
};
const partialWork = {
  ...work(), authorships: [{ author: { display_name: 'Ada Example' }, institutions: [
    { id: 'I99010', display_name: 'Work Institute' }] }],
};

test('an arXiv result without authorships follows its exact work when another batch only has the DOI', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const source: Paper = { ...paper, id: '2611.00003v2', openAlexId: undefined, doi: '10.1234/confirmed' };
  const view = renderHook(() => useReaderInstitutions(source));
  await waitFor(() => assert.equal(requests.length, 1));
  const batch = enrichPapersBatch(['openalex:W99010']);
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => { requests[0].answer({ results: [{ ...work(), authorships: [], type: 'preprint',
    cited_by_count: 44, doi: 'https://doi.org/10.1234/confirmed',
    locations: [{ landing_page_url: 'https://arxiv.org/abs/2611.00003' }] }] }); });
  const initial = view.result.current.paper;
  assert.equal(initial.institutions, undefined);
  await act(async () => {
    requests[1].answer({ results: [{ ...completeWork, type: 'preprint', cited_by_count: undefined,
      doi: 'https://doi.org/10.1234/confirmed' }] });
    await batch;
  });
  const arxiv = (await enrichPapersBatch(['2611.00003']))['2611.00003'];
  assert.equal(arxiv.doi, undefined, 'the publisher DOI has no publication evidence for this preprint');
  assert.equal(arxiv.citationCountKnown, true);
  assert.equal(arxiv.citationCount, 44);
  const expected = [institution.id, 'https://openalex.org/I99012'];
  assert.deepEqual(view.result.current.paper.institutions?.map(place => place.id), expected);
  view.unmount();
  const fresh = await loadReaderInstitutions();
  t.after(fresh.close);
  const reopened = renderHook(() => fresh.useReaderInstitutions({ ...source, doi: undefined }));
  assert.deepEqual(reopened.result.current.paper.institutions?.map(place => place.id), expected);
  assert.equal(requests.length, 2);
});

test('a registry result with its ROR in both fields upgrades to the verified OpenAlex link', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const source: Paper = {
    ...paper, authors: [paper.authors[0]],
    institutions: [{ id: institution.ror, ror: institution.ror, displayName: 'Existing name' }],
  };
  const view = renderHook(() => useReaderInstitutions(source));
  const batch = enrichPapersBatch(['openalex:W99010']);
  await waitFor(() => assert.equal(requests.length, 1));
  await act(async () => {
    requests[0].answer({ results: [work()] });
    await batch;
  });
  assert.deepEqual(view.result.current.paper.institutions, [
    { id: institution.id, ror: institution.ror, displayName: 'Existing name' },
  ]);
  assert.equal(requests.length, 1);
});

test('a late OpenAlex and ROR pair joins two existing institution links on the same paper', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const source: Paper = {
    ...paper, authors: [paper.authors[0]],
    institutions: [{ id: institution.id, displayName: 'Original institute' }, { ror: institution.ror, displayName: 'Other label' }],
  };
  const view = renderHook(() => useReaderInstitutions(source));
  assert.equal(view.result.current.paper, source);
  const batch = enrichPapersBatch(['openalex:W99010']);
  await waitFor(() => assert.equal(requests.length, 1));
  await act(async () => {
    requests[0].answer({ results: [work()] });
    await batch;
  });
  assert.deepEqual(view.result.current.paper.institutions, [
    { id: institution.id, ror: institution.ror, displayName: 'Original institute' },
  ]);
  assert.equal(requests.length, 1);
});

test('a complete byline follows the feed cache without issuing another work request', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const source: Paper = {
    ...paper, authors: [paper.authors[0]],
    institutions: [{ ror: institution.ror, displayName: 'Original institute' }],
  };
  const view = renderHook(() => useReaderInstitutions(source));
  assert.equal(view.result.current.settled, true);
  assert.equal(view.result.current.paper, source);
  assert.equal(requests.length, 0);
  const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
  await waitFor(() => assert.equal(requests.length, 1));
  const other = { id: 'https://openalex.org/I99012', display_name: 'Second Institute' };
  await act(async () => {
    requests[0].answer({ results: [{ ...work(), authorships: [
      { ...work().authorships[0], institutions: [institution, other] },
    ] }] });
    await batch;
  });
  assert.deepEqual(view.result.current.paper.institutions, [
    { ...source.institutions![0], id: institution.id },
    { id: other.id, ror: undefined, displayName: other.display_name },
  ]);
  assert.equal(view.result.current.paper.authors, source.authors);
  assert.equal(requests.length, 1);
});

test('a focused ROR profile stays in place until the OpenAlex upgrade can take over', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const workerFetch = globalThis.fetch;
  const profiles = new Set<string>();
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/openalex/institutions' && url.searchParams.get('filter') === `ror:${institution.ror}`) {
      profiles.add('OpenAlex');
      return Promise.resolve(Response.json({ results: [{ ...institution, works_count: 21 }] }));
    }
    if (url.origin + url.pathname === 'https://api.ror.org/v2/organizations/012345678') {
      profiles.add('ROR');
      return Promise.resolve(Response.json({ id: institution.ror, names: [{ value: institution.display_name, types: ['ror_display'] }] }));
    }
    return workerFetch(input, init);
  });
  const view = await renderProfileLinks(t, paper, useReaderInstitutions);
  await waitFor(() => assert.equal(requests.length, 1));
  const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => { requests[0].answer({ results: [{ ...work(), authorships: [{
    ...work().authorships[0], institutions: [{ ror: institution.ror, display_name: institution.display_name }],
  }] }] }); });
  const link = view.getByRole('link', { name: /Work Institute/ });
  assert.equal(link.getAttribute('href'), '/explorer/institution/012345678?name=Work%20Institute');
  act(() => link.focus());
  await waitFor(() => assert.deepEqual(profiles, new Set(['ROR', 'OpenAlex'])));
  await act(async () => { requests[1].answer({ results: [work()] }); await batch; });
  assert.ok(document.activeElement === link, 'the focused ROR link remains mounted');
  assert.equal(link.getAttribute('href'), '/explorer/institution/012345678?name=Work%20Institute');
  act(() => link.blur());
  const upgraded = view.getByRole('link', { name: /Work Institute/ });
  assert.equal(upgraded.getAttribute('href'), '/explorer/institution/I99010?name=Work%20Institute');
});

test('complementary author IDs survive reopening and only explicit provider aliases join institutions', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const source: Paper = { ...paper, authors: ['Ada Example', 'Grace Example'] };
  const view = renderHook(() => useReaderInstitutions(source));
  await waitFor(() => assert.equal(requests.length, 1));
  const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => {
    requests[1].answer({ results: [{ ...work(), authorships: [
      { ...work().authorships[0], institutions: [{ id: institution.id, display_name: institution.display_name }] },
      { author: { display_name: 'Grace Example' }, institutions: [{ ror: institution.ror, display_name: institution.display_name }] },
    ] }] });
    await batch;
  });
  assert.equal(view.result.current.paper.institutions?.length, 2, 'identical names do not prove an alias');
  await act(async () => { requests[0].answer({ results: [{ ...work(), authorships: [
    { author: { display_name: 'Ada Example' }, institutions: [institution] },
    { author: { id: 'https://openalex.org/A99012', display_name: 'Grace Example' }, institutions: [institution] },
  ] }] }); });
  assert.deepEqual(view.result.current.paper.institutions,
    [{ id: institution.id, ror: institution.ror, displayName: institution.display_name }]);
  view.unmount();
  const next = renderHook(() => useReaderInstitutions(source));
  assert.deepEqual(next.result.current.paper.authors, [
    { name: 'Ada Example', id: 'https://openalex.org/A99010', affiliation: 'Work Institute' },
    { name: 'Grace Example', id: 'https://openalex.org/A99012', affiliation: 'Work Institute' },
  ]);
  assert.equal(requests.length, 2);
});

for (const repeatFirstName of [true, false]) {
  test(`an overlapping batch adds another author ID ${repeatFirstName ? 'with' : 'without'} the first name present`, async t => {
    const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
    const source: Paper = { ...paper, authors: ['Ada Example', 'Grace Example'] };
    const view = renderHook(() => useReaderInstitutions(source));
    await waitFor(() => assert.equal(requests.length, 1));
    const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
    await waitFor(() => assert.equal(requests.length, 2));
    await act(async () => { requests[0].answer({ results: [work()] }); });
    await act(async () => {
      requests[1].answer({ results: [{ ...work(), authorships: [
        ...(repeatFirstName ? [{ author: { display_name: 'Ada Example' } }] : []),
        { author: { id: 'https://openalex.org/A99012', display_name: 'Grace Example' } },
      ] }] });
      await batch;
    });
    view.unmount();
    const next = renderHook(() => useReaderInstitutions(source));
    assert.deepEqual(next.result.current.paper.authors.map(author => typeof author === 'string' ? null : author.id),
      ['https://openalex.org/A99010', 'https://openalex.org/A99012']);
  });
}

async function renderProfileLinks(t: TestContext, source: Paper, useReaderInstitutions: Awaited<ReturnType<typeof load>>['useReaderInstitutions']) {
  const { PaperByline, AuthContext, FollowingContext, close } = await loadPaperByline();
  t.after(close);
  function ReaderHeader() {
    return createElement(PaperByline, { paper: useReaderInstitutions(source).paper });
  }
  // Focus can open a guest preview before the work arrives. Its links live
  // in a portal and must not stand in for the original byline links.
  const view = render(createElement(AuthContext, { value: { user: null } },
    createElement(FollowingContext, { value: {} }, createElement(ReaderHeader))));
  return within(view.container);
}

test('a partial work response preserves both profile links and the focused second institution', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const view = await renderProfileLinks(t, { ...paper, authors: ['Ada Example'] }, useReaderInstitutions);
  await waitFor(() => assert.equal(requests.length, 1));
  const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => { requests[1].answer({ results: [completeWork] }); await batch; });
  const author = view.getByRole('link', { name: /Ada Example/ });
  const second = view.getByRole('link', { name: /Second Institute/ });
  assert.match(author.getAttribute('href')!, /author\/A99010/);
  act(() => second.focus());
  await act(async () => { requests[0].answer({ results: [partialWork] }); });
  assert.ok(document.activeElement === second, 'the second holds focus');
  assert.ok(view.getByRole('link', { name: /Ada Example/ }) === author);
  assert.ok(view.getByRole('link', { name: /Second Institute/ }) === second);
  assert.equal(view.getAllByRole('link', { name: /Work Institute/ }).length, 1);
});

test('a partial arXiv response retains the complete work byline from a previous session', async t => {
  const { enrichPapersBatch, requests } = await load(t);
  const batch = enrichPapersBatch(['openalex:W99010']);
  await waitFor(() => assert.equal(requests.length, 1));
  requests[0].answer({ results: [completeWork] });
  await batch;
  const fresh = await loadReaderInstitutions();
  t.after(fresh.close);
  const source: Paper = { ...paper, id: '2611.00003', openAlexId: undefined, doi: undefined, authors: ['Ada Example'] };
  const view = renderHook(() => fresh.useReaderInstitutions(source));
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => { requests[1].answer({ results: [{ ...partialWork, locations: [{ landing_page_url: 'https://arxiv.org/abs/2611.00003' }] }] }); });
  const result = view.result.current.paper;
  assert.deepEqual(result.institutions?.map(place => place.id), [institution.id, 'https://openalex.org/I99012']);
  assert.deepEqual(result.authors, [{ name: 'Ada Example', id: 'https://openalex.org/A99010', affiliation: 'Work Institute' }]);
});

for (const profile of ['ORCID', 'OpenAlex', 'recovered'] as const) test(`an identified ${profile} author retains keyboard focus while institutions resolve`, async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const identity = profile === 'ORCID' ? { orcid: '0000-0002-1825-0097' } : { id: 'A99010' };
  const source: Paper = { ...paper, authors: profile === 'recovered' ? ['Ada Example'] :
    [{ ...identity, name: 'Ada Example', affiliation: 'Source Institute' }] };
  const view = await renderProfileLinks(t, source, useReaderInstitutions);
  await waitFor(() => assert.equal(requests.length, 1));
  if (profile === 'recovered') {
    const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
    await waitFor(() => assert.equal(requests.length, 2));
    await act(async () => {
      requests[1].answer({ results: [{ ...work(), authorships: [{ ...work().authorships[0], institutions: [] }] }] });
      await batch;
    });
  }
  const author = view.getByRole('link', { name: /Ada Example/ });
  const href = author.getAttribute('href');
  act(() => author.focus());
  const byline = work().authorships[0];
  await act(async () => { requests[0].answer({ results: [{ ...work(), authorships: [{
    ...byline, author: { ...byline.author, orcid: 'https://orcid.org/0000-0002-1825-0097' },
  }] }] }); });
  assert.ok(view.getByRole('link', { name: /Work Institute/ }));
  assert.ok(document.activeElement === author, 'the author holds focus');
  assert.ok(view.getByRole('link', { name: /Ada Example/ }) === author);
  assert.equal(author.getAttribute('href'), href);
});

test('a work answer waits for the full affiliation dialog to close and restore focus', async t => {
  const { useReaderInstitutions, requests } = await load(t);
  const { PaperByline, close } = await loadPaperByline();
  t.after(close);
  const source: Paper = { ...paper, authors: [{ name: 'Ada Example', id: 'A99010',
    affiliation: 'Department of Physics, Lateford University, Lateford, Canada' }] };
  function ReaderHeader() {
    return createElement(PaperByline, { paper: useReaderInstitutions(source).paper });
  }
  const view = render(createElement(ReaderHeader));
  const disclosure = await view.findByRole('button', { name: 'Show full affiliation for Lateford University' });
  act(() => disclosure.focus());
  await act(async () => { requests[0].answer({ results: [work()] }); });
  fireEvent.click(disclosure, { detail: 0 });
  const dialog = await view.findByRole('dialog', { name: 'Full affiliation' });
  await waitFor(() => assert.ok(document.activeElement === dialog, 'the dialog holds focus'));
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === disclosure, 'the disclosure holds focus'));
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  assert.ok(document.activeElement === disclosure);
  act(() => disclosure.blur());
  assert.ok(view.getByRole('link', { name: /Work Institute/ }));
});

test('the exact publisher DOI can fill a missed arXiv lookup without overriding a different known work', async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const source: Paper = { ...paper, id: '2611.00003v2', openAlexId: undefined, doi: 'https://doi.org/10.1234/Confirmed' };
  const view = renderHook(({ value }) => useReaderInstitutions(value), { initialProps: { value: source } });
  await waitFor(() => assert.equal(requests.length, 1));
  await act(async () => { requests[0].answer({ results: [] }); });
  const batch = enrichPapersBatch(['doi:10.1234/confirmed']);
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => {
    requests[1].answer({ results: [{ ...completeWork, doi: 'https://doi.org/10.1234/confirmed' }] });
    await batch;
  });
  assert.deepEqual(view.result.current.paper.institutions?.map(place => place.id), [institution.id, 'https://openalex.org/I99012']);
  assert.equal(requests.length, 2, 'the reader does not initiate a DOI request');
  const otherWork = { ...source, openAlexId: 'https://openalex.org/W99011' };
  view.rerender({ value: otherWork });
  assert.ok(view.result.current.paper === otherWork, 'a known OpenAlex work wins over another DOI match');
  await waitFor(() => assert.equal(requests.length, 3));
  assert.equal(requests[2].filter, 'openalex:W99011');
  await act(async () => { requests[2].answer({ results: [] }); });
  assert.ok(view.result.current.paper === otherWork, 'a known OpenAlex work wins over another DOI match');
});

for (const response of ['reader request', 'separate batch', 'name-only reply'] as const) test(`institution recovery preserves expanded affiliations and keyboard focus after a ${response}`, async t => {
  const { useReaderInstitutions, enrichPapersBatch, requests } = await load(t);
  const { PaperByline, close } = await loadPaperByline();
  t.after(close);
  const source: Paper = {
    ...paper,
    authors: [
      { name: 'Ada Example', id: 'https://openalex.org/A99010', affiliation: 'Source Institute 1' },
      { name: 'Grace Example', id: 'https://openalex.org/A99011', affiliation: 'Source Institute 2' },
      { name: 'Carol Example', id: 'https://openalex.org/A99012', affiliation: 'Source Institute 3' },
    ],
  };
  function ReaderHeader() {
    const result = useReaderInstitutions(source);
    return createElement(PaperByline, { paper: result.paper });
  }
  const view = render(createElement(ReaderHeader));
  await waitFor(() => assert.equal(requests.length, 1));
  const disclosure = view.getByRole('button', { name: 'Show 1 more institutions' });
  disclosure.focus();
  fireEvent.click(disclosure, { detail: 0 });
  assert.equal(disclosure.getAttribute('aria-expanded'), 'true');
  const affiliations = view.container.querySelector('.ft-affiliations')?.parentElement;
  assert.equal(affiliations?.querySelectorAll('li').length, 3);
  if (response !== 'reader request') {
    const batch = enrichPapersBatch(['openalex:W99010', 'openalex:W99011']);
    await waitFor(() => assert.equal(requests.length, 2));
    assert.notEqual(requests[0].filter, requests[1].filter, 'the independent batch does not share the reader request');
    await act(async () => { requests[1].answer({ results: [work(), work('W99011')] }); await batch; });
    const authorships = response === 'name-only reply'
      ? [{ ...work().authorships[0], institutions: [{ display_name: 'Work Institute' }] }]
      : [];
    await act(async () => { requests[0].answer({ results: [{ ...work(), authorships }] }); });
  } else {
    await act(async () => { requests[0].answer({ results: [work()] }); });
  }
  assert.equal(document.activeElement, disclosure, 'metadata arriving after the header cannot remove the focused control');
  assert.equal(disclosure.getAttribute('aria-expanded'), 'true');
  assert.equal(view.getByRole('button', { name: 'Show fewer institutions' }), disclosure);
  assert.equal(view.container.querySelector('.ft-affiliations')?.parentElement, affiliations);
  assert.equal(affiliations?.querySelectorAll('li').length, 3);
  assert.ok(view.getByText('Source Institute 3'));
  assert.equal(view.queryByRole('link', { name: /Work Institute/ }), null);
  act(() => disclosure.blur());
  const link = view.getByRole('link', { name: /Work Institute/ });
  assert.equal(link.getAttribute('href'), '/explorer/institution/I99010?name=Work%20Institute');
  view.unmount();
  const reopened = render(createElement(ReaderHeader));
  assert.ok(reopened.getByRole('link', { name: /Work Institute/ }), 'the next opening uses the cached institution from its first render');
  assert.equal(reopened.queryByRole('button', { name: 'Show fewer institutions' }), null);
  assert.equal(requests.length, response === 'reader request' ? 1 : 2);
});

test('failed or unverified work institutions preserve existing affiliation text without retrying', async t => {
  for (const [name, response, status] of [
    ['missing', { results: [] }, 200],
    ['empty', { results: [{ id: 'https://openalex.org/W99010', authorships: [] }] }, 200],
    ['refused', { error: 'Forbidden' }, 403],
    ['unavailable', { error: 'Service unavailable' }, 503],
    ['unidentified', { results: [{ ...work(), authorships: [{ ...work().authorships[0], institutions: [{ display_name: 'Unidentified provider institution' }] }] }] }, 200],
    ['invalid identity', { results: [{ ...work(), authorships: [{ ...work().authorships[0], institutions: [{ id: 'invalid', display_name: 'Unidentified provider institution' }] }] }] }, 200],
  ] as const) await t.test(name, async t => {
    const { useReaderInstitutions, requests, imageRequests } = await load(t);
    const source = { ...paper, authors: [{ name: 'Ada Example', id: 'https://openalex.org/A99010', affiliation: 'Source institute' }], institutions: [{ displayName: 'Source work affiliation' }] };
    const view = renderHook(({ value }) => useReaderInstitutions(value), { initialProps: { value: source } });
    assert.equal(view.result.current.settled, true);
    await waitFor(() => assert.equal(requests.length, 1));
    await act(async () => { requests[0].answer(response, status); });
    assert.equal(view.result.current.identified, true, 'the reader can show the byline without waiting for another lookup');
    assert.equal(view.result.current.paper, source);
    view.rerender({ value: { ...source } });
    assert.deepEqual(view.result.current.paper, source);
    assert.equal(view.result.current.settled, true);
    assert.equal(requests.length, 1);
    assert.equal(imageRequests.length, 0);
  });
});

test('work institution names still fill a missing affiliation when their identities are unavailable', async t => {
  const { useReaderInstitutions, requests, imageRequests } = await load(t);
  const view = renderHook(() => useReaderInstitutions(paper));
  await waitFor(() => assert.equal(requests.length, 1));
  await act(async () => { requests[0].answer({ results: [{ ...work(), authorships: [
    { ...work().authorships[0], institutions: [{ display_name: 'Unidentified provider institution' }] },
  ] }] }); });
  assert.deepEqual(view.result.current.paper.institutions, [{ id: undefined, ror: undefined, displayName: 'Unidentified provider institution' }]);
  assert.deepEqual(view.result.current.paper.authors, [
    { name: 'Ada Example', id: 'https://openalex.org/A99010', affiliation: 'Unidentified provider institution' }, 'Grace Example',
  ]);
  assert.equal(view.result.current.settled, true);
  assert.equal(imageRequests.length, 0);
});

test('existing affiliations do not skip identity recovery or delay the document, and source evidence stays intact', async t => {
  const { useReaderInstitutions, requests } = await load(t);
  const source = {
    ...paper,
    authors: [{ name: 'Ada Example', affiliation: 'Source institute' }, { name: 'Grace Example' }],
    institutions: [{ id: institution.id, displayName: 'Existing Institute' }],
  };
  const view = renderHook(() => useReaderInstitutions(source));
  assert.equal(view.result.current.settled, true, 'identity-only recovery must not hold full text');
  assert.equal(view.result.current.identified, false, 'an author can still gain an identity');
  await waitFor(() => assert.equal(requests.length, 1));
  await act(async () => { requests[0].answer({ results: [{ ...work(), authorships: [
    { author: { display_name: 'Example, G.', orcid: 'https://orcid.org/0000-0002-1825-0097' }, institutions: [institution] },
    { author: { id: 'https://openalex.org/A99010', display_name: 'Example, A.' }, institutions: [institution] },
  ] }] }); });
  await waitFor(() => assert.deepEqual(view.result.current.paper.authors, [
    { name: 'Ada Example', affiliation: 'Source institute', id: 'https://openalex.org/A99010' },
    { name: 'Grace Example', orcid: '0000-0002-1825-0097' },
  ]));
  assert.deepEqual(view.result.current.paper.institutions, [
    { id: institution.id, ror: institution.ror, displayName: 'Existing Institute' },
  ], 'the alias lets an affiliation resolved by ROR reuse the existing link');
  assert.deepEqual(source.institutions, [{ id: institution.id, displayName: 'Existing Institute' }]);
  assert.equal(view.result.current.settled, true);
  assert.equal(view.result.current.identified, true);
  view.unmount();
  const reopened = renderHook(() => useReaderInstitutions(source));
  assert.equal(reopened.result.current.settled, true);
  assert.equal(reopened.result.current.identified, true, 'the completed repair is known on the first render');
  assert.deepEqual(reopened.result.current.paper.authors, view.result.current.paper.authors);
  assert.equal(requests.length, 1, 'reopening uses the completed identity repair');
});

test('identity recovery ignores stale responses and reuses their cache only when that paper reopens', async t => {
  const { useReaderInstitutions, requests } = await load(t);
  const first = { ...paper, authors: [{ name: 'Ada Example', affiliation: 'Source institute' }] };
  const second = { ...first, id: 'second-paper', openAlexId: 'W99011' };
  const view = renderHook(({ value }) => useReaderInstitutions(value), { initialProps: { value: first } });
  await waitFor(() => assert.equal(requests.length, 1));
  view.rerender({ value: second });
  assert.equal(view.result.current.settled, true);
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => { requests[0].answer({ results: [work()] }); });
  assert.equal(view.result.current.paper, second);
  view.unmount();
  await act(async () => { requests[1].answer({ results: [work('W99011')] }); });
  assert.equal(view.result.current.paper, second);
  const reopened = renderHook(() => useReaderInstitutions(first));
  assert.deepEqual(reopened.result.current.paper.authors, [{ name: 'Ada Example', affiliation: 'Source institute', id: 'https://openalex.org/A99010' }]);
  assert.deepEqual(reopened.result.current.paper.institutions, [{ id: institution.id, ror: institution.ror, displayName: institution.display_name }]);
  assert.equal(requests.length, 2);
});

test('a successful retry restores institution links on the second opening without holding the text', async t => {
  const { useReaderInstitutions, requests } = await load(t);
  const source: Paper = { ...paper, authors: [{ name: 'Ada Example', affiliation: 'Source institute' }] };
  const first = renderHook(() => useReaderInstitutions(source));
  await waitFor(() => assert.equal(requests.length, 1));
  await act(async () => { requests[0].answer({ error: 'Forbidden' }, 403); });
  await waitFor(() => assert.equal(first.result.current.identified, true));
  first.unmount();
  const reopened = renderHook(() => useReaderInstitutions(source));
  assert.equal(reopened.result.current.identified, true, 'the reopened paper is not held for the lookup that failed');
  await waitFor(() => assert.equal(requests.length, 2, 'which is asked again'));
  await act(async () => { requests[1].answer({ results: [work()] }); });
  assert.equal(reopened.result.current.paper.institutions?.[0].id, institution.id);
  assert.equal(reopened.result.current.paper.authors, source.authors, 'an author does not gain a portrait under the reader');
  reopened.unmount();
  assert.deepEqual(renderHook(() => useReaderInstitutions(source)).result.current.paper.authors,
    [{ name: 'Ada Example', affiliation: 'Source institute', id: 'https://openalex.org/A99010' }]);
});

test('a paper closed and opened again while its lookup runs waits for its own lookup', async t => {
  const { useReaderInstitutions, requests } = await load(t);
  const source = { ...paper, authors: [{ name: 'Ada Example', affiliation: 'Source institute' }] };
  const first = renderHook(() => useReaderInstitutions(source));
  await waitFor(() => assert.equal(requests.length, 1));
  await new Promise(resolve => { setTimeout(resolve, 1000); });
  first.unmount();
  const reopened = renderHook(() => useReaderInstitutions(source));
  await act(async () => { await new Promise(resolve => { setTimeout(resolve, 700); }); });
  reopened.rerender();
  assert.equal(reopened.result.current.identified, false, 'the first opening running out of time does not end the second one');
  await waitFor(() => assert.equal(reopened.result.current.identified, true), { timeout: 2000 });
});

test('missing works, empty authorships and provider refusals settle without inventing affiliations or retrying on rerender', async t => {
  for (const [name, response, status] of [
    ['missing', { results: [] }, 200],
    ['empty', { results: [{ id: 'https://openalex.org/W99010', authorships: [] }] }, 200],
    ['refused', { error: 'Forbidden' }, 403],
    ['unavailable', { error: 'Service unavailable' }, 503],
  ] as const) await t.test(name, async t => {
    const { useReaderInstitutions, requests } = await load(t);
    const view = renderHook(({ value }) => useReaderInstitutions(value), { initialProps: { value: paper } });
    await waitFor(() => assert.equal(requests.length, 1));
    await act(async () => { requests[0].answer(response, status); });
    await waitFor(() => assert.equal(view.result.current.settled, true));
    assert.equal(view.result.current.paper, paper);
    const next = { ...paper };
    view.rerender({ value: next });
    assert.equal(view.result.current.paper, next);
    assert.equal(view.result.current.settled, true);
    assert.equal(requests.length, 1);
    view.unmount();
    assert.equal(renderHook(() => useReaderInstitutions(paper)).result.current.identified, true, 'a paper opened again does not hold its text for the lookup that found nothing');
  });
});

test('an old paper response cannot settle or contaminate the next paper, and unmount discards its pending result', async t => {
  const { useReaderInstitutions, requests } = await load(t);
  const next = { ...paper, id: 'another-paper', openAlexId: 'W99011', title: 'Next paper' };
  const view = renderHook(({ value }) => useReaderInstitutions(value), { initialProps: { value: paper } });
  await waitFor(() => assert.equal(requests.length, 1));
  view.rerender({ value: next });
  await waitFor(() => assert.equal(requests.length, 2));
  await act(async () => { requests[0].answer({ results: [work()] }); });
  assert.equal(view.result.current.paper, next);
  assert.equal(view.result.current.settled, false);
  view.unmount();
  await act(async () => { requests[1].answer({ results: [work('W99011')] }); });
  assert.equal(view.result.current.paper, next);
  assert.equal(view.result.current.settled, false);
});

test('a request can still supply an institution after the text deadline', async t => {
  const { useReaderInstitutions, requests } = await load(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const view = renderHook(({ value }) => useReaderInstitutions(value), { initialProps: { value: paper } });
  await act(async () => {});
  assert.equal(requests.length, 1);
  await act(async () => { t.mock.timers.tick(1500); });
  assert.equal(view.result.current.settled, true);
  assert.equal(view.result.current.paper, paper);
  await act(async () => { requests[0].answer({ results: [work()] }); });
  assert.equal(view.result.current.paper.institutions?.[0].id, institution.id);
  assert.deepEqual(view.result.current.paper.authors, paper.authors);
  assert.equal(view.result.current.settled, true);
  assert.equal(requests.length, 1);
  view.unmount();
  const reopened = renderHook(() => useReaderInstitutions(paper));
  assert.equal(reopened.result.current.settled, true);
  assert.equal(reopened.result.current.paper.institutions?.[0].displayName, 'Work Institute');
});
