import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, type Context } from 'react';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { loadFullTextArticle, loadPaperByline } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { parseArxivHtml } from '../../utils/full-text.ts';
import { saveReaderPlace } from './reader-place.ts';

// Answers ROR's affiliation matcher with the records `answer` proposes for a whole affiliation string.
function stubAffiliationSearch(t: TestContext, answer: (affiliation: string) => { items: unknown[] } | Promise<{ items: unknown[] }> = () => ({ items: [] })) {
  const fetch = globalThis.fetch;
  const queries: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== 'https://api.ror.org') return fetch(input, init);
    assert.equal(url.pathname, '/v2/organizations');
    const affiliation = url.searchParams.get('affiliation') ?? '';
    queries.push(affiliation);
    const { items } = await answer(affiliation);
    return Response.json({ number_of_results: items.length, items: items.map(organization => ({
      chosen: false, score: 1, matching_type: 'SINGLE SEARCH', substring: affiliation, organization,
    })) });
  });
  return queries;
}

// Synthetic ROR records exercise identity resolution without relying on a real institution.
function institutionRecord(name: string, id = '012345678', location?: { name: string; country_code?: string }) {
  return {
    id: `https://ror.org/${id}`, names: [{ value: name, lang: 'en', types: ['ror_display', 'label'] }], status: 'active',
    ...(location && { locations: [{ geonames_details: location }] }),
  };
}

test('name-only reader authors link to profiles with the source paper for disambiguation', async () => {
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({
      id: '2611.27611',
      title: 'Cosmological Correlators with Triple Massive Exchanges',
      authors: ['Shuntaro Aoki', 'Lucas Pinol', 'Zhehan Qin', 'Fumiya Sano', 'Masahide Yamaguchi', 'Yuhang Zhu'],
    });
    const view = render(createElement(PaperByline, { paper }));
    assert.equal(view.getAllByRole('link').length, 6);
    const lucas = view.getByRole('link', { name: /Lucas Pinol/ });
    assert.equal(lucas.getAttribute('href'), '/explorer/author/Lucas%20Pinol?arxivId=2611.27611');
    assert.equal(lucas.getAttribute('target'), '_blank');
    lucas.focus();
    assert.equal(document.activeElement, lucas);
  } finally {
    cleanup();
    await close();
  }
});

test('an ORCID author keeps their identity and the DOI of the paper in their profile link', async () => {
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({
      id: 'doi:10.1234/example', doi: '10.1234/example', title: 'A paper',
      authors: [{ name: 'Lucas Pinol', orcid: 'https://orcid.org/0000-0002-2218-5929' }],
    });
    const view = render(createElement(PaperByline, { paper }));
    assert.equal(view.getByRole('link', { name: /Lucas Pinol/ }).getAttribute('href'),
      '/explorer/author/0000-0002-2218-5929?name=Lucas%20Pinol&paper=doi%3A10.1234%2Fexample');
  } finally {
    cleanup();
    await close();
  }
});

test('an ORCID-only preview keeps the chip’s paper context in its name and Read more links', async t => {
  const claim = (value: unknown) => [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value } } }];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'www.wikidata.org' && url.searchParams.get('list') === 'search') {
      return Response.json({ query: { search: [{ title: 'Q987654322' }], searchinfo: { totalhits: 1 } } });
    }
    if (url.hostname === 'www.wikidata.org' && url.searchParams.get('action') === 'wbgetentities') {
      return Response.json({ entities: { Q987654322: { id: 'Q987654322', sitelinks: { enwiki: { title: 'Ada Researcher' } }, claims: {
        P31: claim({ id: 'Q5' }), P496: claim('0000-0001-6128-3356'),
      } } } });
    }
    if (url.hostname === 'en.wikipedia.org') {
      return Response.json({ query: { pages: { 1: { title: 'Ada Researcher', extract: 'Ada studies particle physics.',
        fullurl: 'https://en.wikipedia.org/wiki/Ada_Researcher', pageprops: { wikibase_item: 'Q987654322' } } } } });
    }
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  });
  // The article loader returns the context module alongside the component.
  const { Article, ReaderActiveContext, LanguageContext, AuthContext, FollowingContext, close } = await loadFullTextArticle() as
    Awaited<ReturnType<typeof loadFullTextArticle>> & Record<'AuthContext' | 'FollowingContext', Context<unknown>>;
  t.after(async () => { cleanup(); await close(); });
  const doc = parseArxivHtml('<html lang="en"><body><article class="ltx_document"><section><h2 class="ltx_title">Introduction</h2><p class="ltx_p">Source text.</p></section></article></body></html>',
    'https://arxiv.org/html/2611.00003', source => new window.DOMParser().parseFromString(source, 'text/html'));
  assert.ok(doc);
  const paper = paperLegacyAdapter({ id: '2611.00003', title: 'Source paper', authors: [{ name: 'Ada Researcher', orcid: '0000-0001-6128-3356' }] });
  const byline = (active: boolean) => createElement(ReaderActiveContext.Provider, { value: active },
    createElement(AuthContext.Provider, { value: { user: null } },
      createElement(FollowingContext.Provider, { value: { isFollowing: () => false, isFollowPending: () => false } },
        createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } }, createElement(Article, { doc, paper })))));
  const view = render(byline(true));
  const chip = view.getByRole('link', { name: /Ada Researcher/ });
  const href = chip.getAttribute('href');
  assert.match(href ?? '', /arxivId=2611.00003/);
  await act(async () => { chip.focus(); });
  assert.ok(await view.findByText('Ada studies particle physics.'));
  const names = view.getAllByRole('link', { name: /^Ada Researcher/ });
  assert.equal(names.length, 2);
  assert.equal(names[1].getAttribute('href'), href, 'the popup name matches the article link used to restore focus');
  assert.equal(view.getByRole('link', { name: /^Read more/ }).getAttribute('href'), href);
  view.rerender(byline(false));
  assert.ok(!view.queryByText('Ada studies particle physics.'), 'the portal closes as the reader is covered');
  assert.ok(view.getByRole('link', { name: /^Ada Researcher/ }) === chip, 'the trigger stays mounted for Back');
  view.rerender(byline(true));
  assert.ok(!view.queryByText('Ada studies particle physics.'), 'uncovering the reader does not reopen a stale preview');
  await act(async () => { chip.blur(); chip.focus(); });
  assert.ok(await view.findByText('Ada studies particle physics.'));
});

test('the reader shows identified institutions as links to their pages, two before "Show more"', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'https://openalex.org/I16391192', display_name: 'Tel Aviv University', works_count: 0, ids: {},
  }));
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = {
      ...paperLegacyAdapter({ id: '2611.27611', title: 'A paper', authors: [{ name: 'Lucas Pinol', affiliation: 'Tel Aviv University' }] }),
      institutions: [
        { id: 'https://openalex.org/I16391192', ror: 'https://ror.org/04mhzgx49', displayName: 'Tel Aviv University' },
        { displayName: 'An institution without an id' },
        ...[1, 2, 3, 4, 5].map(n => ({ ror: `https://ror.org/0abcde${n}2${n}`, displayName: `Institute ${n}` })),
      ],
    };
    const view = render(createElement(PaperByline, { paper }));
    assert.equal(view.getByRole('link', { name: /Tel Aviv University/ }).getAttribute('href'),
      '/explorer/institution/I16391192?name=Tel%20Aviv%20University');
    assert.equal(view.queryByText('An institution without an id'), null);
    assert.equal(view.queryByRole('link', { name: /Institute 5/ }), null);
    fireEvent.click(view.getByRole('button', { name: 'Show 4 more institutions' }));
    assert.ok(await view.findByRole('link', { name: /Institute 5/ }));
  } finally {
    cleanup();
    await close();
  }
});

test('a reader institution opens in the Mac window with a path back to the paper', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  window.history.replaceState(null, '', '/paper/arxiv:2611.27611');
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    window.history.replaceState(null, '', '/');
    await close();
  });
  const paper = {
    ...paperLegacyAdapter({ id: '2611.27611', title: 'A paper', authors: [] }),
    institutions: [{ ror: 'https://ror.org/04mhzgx49', displayName: 'Tel Aviv University' }],
  };
  function Where() {
    const location = useLocation();
    return createElement('output', null, `${location.pathname} ${JSON.stringify(location.state)}`);
  }
  const view = render(createElement(MemoryRouter, { initialEntries: ['/paper/arxiv:2611.27611'] },
    createElement(PaperByline, { paper }), createElement(Where)));
  const institution = view.getByRole('link', { name: 'Tel Aviv University' });
  assert.equal(institution.getAttribute('target'), null);
  institution.focus();
  assert.equal(document.activeElement, institution);
  assert.equal(fireEvent.click(institution), false);
  assert.equal(view.getByRole('status').textContent, '/explorer/institution/04mhzgx49 {"fromReader":true}');
});

test('without an institution id the reader lists the places the authors give', async t => {
  stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({ id: '2611.27611', title: 'A paper', authors: [{ name: 'Lucas Pinol', affiliation: 'CNRS' }] });
    const view = render(createElement(PaperByline, { paper }));
    assert.ok(view.getByText('CNRS'));
    assert.equal(view.container.querySelector('.ft-institutions'), null);
  } finally {
    cleanup();
    await close();
  }
});

test('source affiliations fill a missing byline as unlinked text in their original language', async t => {
  stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [{ name: 'Alice Example' }] });
    const sourceAffiliations = ['Université de Montréal', 'CNRS <img src=x onerror=alert(1)>'];
    const view = render(createElement(PaperByline, { paper, sourceAffiliations, sourceLanguage: 'fr' }));
    assert.ok(view.getByText('Université de Montréal'));
    assert.ok(view.getByText('CNRS <img src=x onerror=alert(1)>'));
    assert.equal(view.getByText('Université de Montréal').closest('[lang]')?.getAttribute('lang'), 'fr');
    assert.equal(view.container.querySelector('.ft-institutions'), null);
    assert.equal(view.getAllByRole('link').length, 1, 'source places have no invented institution pages');
    assert.equal(view.container.querySelector('.ft-affiliations img'), null);
    assert.equal(view.container.querySelector('.ft-authors sup, .ft-affiliations sup'), null, 'source places imply no author-to-institution mapping');
    view.rerender(createElement(PaperByline, { paper }));
    assert.equal(view.container.querySelector('.ft-affiliations'), null);
  } finally { cleanup(); await close(); }
});

test('a pending source affiliation is a plain short name in the box its settled chip takes', async t => {
  let release!: () => void;
  const answered = new Promise<void>(resolve => { release = resolve; });
  // Captured: the affiliations arXiv 2312.04240 prints, with the ROR record its first one resolves to.
  const sources = [
    'Optics & Quantum Information Group, The Institute of Mathematical Sciences, C. I. T. Campus, Taramani, Chennai 600113, India',
    'Homi Bhabha National Institute, Training School Complex, Anushaktinagar, Mumbai 400094, India',
    'School of Physics and Wuhan National High Magnetic Field Center, Huazhong University of Science and Technology, Wuhan 430074, China',
  ];
  stubAffiliationSearch(t, async affiliation => {
    await answered;
    return { items: affiliation === sources[0] ? [institutionRecord('Institute of Mathematical Sciences', '05078rg59', { name: 'Chennai', country_code: 'IN' })] : [] };
  });
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { release(); cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'pending-short-names', title: 'Paper', authors: ['Kai-Wen Huang', 'Xinggang Hou', 'Ying-Hai Wu'] });
  const view = render(createElement(PaperByline, { paper, sourceAffiliations: sources, sourceLanguage: 'en' }));
  fireEvent.click(view.getByRole('button', { name: 'Show 1 more institutions' }), { detail: 0 });
  const rows = [...view.getByRole('group', { name: 'Institutions' }).querySelectorAll('li')];
  const chips = rows.map(row => row.querySelector<HTMLElement>('.ft-institution'));
  assert.deepEqual(chips.map(chip => chip?.textContent), ['The Institute of Mathematical Sciences', 'Homi Bhabha National Institute', sources[2]]);
  for (const chip of chips) {
    assert.equal(chip!.tagName, 'SPAN');
    assert.equal(chip!.tabIndex, -1, 'nothing focusable waits to be replaced');
    assert.equal(chip!.querySelector('a, button, img'), null);
    assert.ok(chip!.querySelector('svg[aria-hidden="true"]'), 'an unidentified affiliation has a generic institution marker');
  }
  assert.equal(view.getAllByRole('link').length, 3, 'only the authors have profile links while identities are pending');
  await act(async () => { release(); });
  const verified = await view.findByRole('link', { name: /^Institute of Mathematical Sciences/ });
  assert.equal(verified.closest('li'), rows[0]);
  const disclosure = await view.findByRole('button', { name: 'Show full affiliation for Homi Bhabha National Institute' });
  assert.equal(disclosure.closest('li'), rows[1]);
  assert.equal(disclosure.textContent, 'Homi Bhabha National Institute');
  assert.ok(disclosure.classList.contains('ft-institution'), 'the settled disclosure keeps the pending chip’s box');
  assert.equal(rows[2].textContent, sources[2], 'a string without a shorter name stays whole');
  assert.equal(rows[2].querySelector('a, button'), null);
});

for (const opened of [false, true]) test(`a late affiliation match preserves the ${opened ? 'open dialog' : 'focused disclosure'} until the reader leaves`, async t => {
  let release!: () => void;
  const answered = new Promise<void>(resolve => { release = resolve; });
  // Synthetic.
  const source = 'Department of Physics, Lateford University, Lateford, Canada';
  stubAffiliationSearch(t, async () => {
    await answered;
    return { items: [institutionRecord('Lateford University', '045678901', { name: 'Lateford', country_code: 'CA' })] };
  });
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { release(); cleanup(); await close(); });
  // Long waits are held and run by hand; everything shorter keeps its real timer.
  const waits: (() => void)[] = [];
  const realTimeout = window.setTimeout.bind(window);
  t.mock.method(window, 'setTimeout', (callback: TimerHandler, delay?: number, ...rest: unknown[]) => {
    if (typeof callback !== 'function' || (delay ?? 0) < 1000) return realTimeout(callback, delay, ...rest);
    waits.push(() => callback());
    return 0;
  });
  const paper = paperLegacyAdapter({ id: 'late-answer', title: 'Paper', authors: ['Ada Example'] });
  const view = render(createElement(PaperByline, { paper, sourceAffiliations: [source], sourceLanguage: 'en' }));
  const row = view.getByRole('group', { name: 'Institutions' }).querySelector('li')!;
  assert.equal(row.textContent, 'Lateford University');
  assert.equal(row.querySelector('a, button'), null);
  act(() => { waits.forEach(run => run()); });
  const disclosure = view.getByRole('button', { name: 'Show full affiliation for Lateford University' });
  act(() => disclosure.focus());
  if (opened) fireEvent.click(disclosure, { detail: 0 });
  const popup = opened ? await view.findByRole('dialog', { name: 'Full affiliation' }) : null;
  if (popup) await waitFor(() => assert.ok(document.activeElement === popup, 'the dialog holds focus'));
  await act(async () => { release(); await new Promise(resolve => realTimeout(resolve, 20)); });
  assert.ok(view.queryByRole('link', { name: /^Lateford University/ }) === null, 'the focused control is still present');
  if (popup) {
    assert.ok(document.activeElement === popup, 'the dialog holds focus');
    fireEvent.keyDown(popup, { key: 'Escape' });
    await waitFor(() => assert.ok(view.queryByRole('dialog') === null));
    await waitFor(() => assert.ok(document.activeElement === disclosure, 'the disclosure keeps focus'));
    await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
  }
  assert.ok(document.activeElement === disclosure, 'the disclosure keeps focus');
  act(() => disclosure.blur());
  const link = view.getByRole('link', { name: /^Lateford University/ });
  assert.equal(link.getAttribute('href'), '/explorer/institution/045678901?name=Lateford%20University');
});

for (const source of ['source', 'author', 'work'] as const) test(`an unresolved ${source} affiliation shows a short name and discloses the unchanged source`, async t => {
  const queries = stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); });
  const affiliation = 'Example Devices, Rivière 12345, France';
  const paper = { ...paperLegacyAdapter({
    id: `${source}-compact-affiliation`, title: 'Paper',
    authors: [{ name: 'Ada Example', ...(source === 'author' ? { affiliation } : {}) }],
    ...(source === 'work' ? { institutions: [{ displayName: affiliation }] } : {}),
  }), language: 'fr' };
  const original = structuredClone(paper);
  const view = render(createElement(PaperByline, { paper,
    ...(source === 'source' ? { sourceAffiliations: [affiliation], sourceLanguage: 'fr' } : {}),
  }));
  const trigger = await view.findByRole('button', { name: 'Show full affiliation for Example Devices' });
  assert.equal(trigger.textContent, 'Example Devices');
  assert.equal(trigger.lang, 'en', 'the action label uses the interface language');
  assert.equal(view.getByText('Example Devices').getAttribute('lang'), 'fr');
  assert.equal(view.queryByText(affiliation), null, 'the address is not shown in the compact byline');
  assert.ok(trigger.querySelector('svg[aria-hidden="true"]'));
  assert.equal(view.getAllByRole('link').length, 1, 'only the author has a profile link');
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.focus();
  fireEvent.click(trigger, { detail: 0 });
  const popup = await view.findByRole('dialog', { name: 'Full affiliation' });
  const description = view.getByText(affiliation);
  assert.ok(popup.contains(description));
  assert.equal(description.getAttribute('lang'), 'fr');
  assert.equal(popup.getAttribute('aria-describedby'), description.id);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  fireEvent.keyDown(popup, { key: 'Escape' });
  await waitFor(() => assert.equal(view.queryByRole('dialog'), null));
  await waitFor(() => assert.equal(document.activeElement, trigger));
  assert.deepEqual(queries, [affiliation]);
  assert.deepEqual(paper, original, 'the compact label does not overwrite the source metadata');
});

test('numbered compact affiliations keep distinct accessible names and their full addresses', async t => {
  stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'numbered-compact-affiliations', title: 'Paper', authors: [
    { name: 'Ada Example', affiliation: 'Example Devices, Northbridge 12345, Canada' },
    { name: 'Grace Example', affiliation: 'Example Devices, Southbank 54321, Canada' },
  ] });
  const view = render(createElement(PaperByline, { paper }));
  const first = await view.findByRole('button', { name: 'Show full affiliation 1 for Example Devices' });
  const second = await view.findByRole('button', { name: 'Show full affiliation 2 for Example Devices' });
  assert.equal(first.querySelector('sup')?.textContent, '1');
  assert.equal(second.querySelector('sup')?.textContent, '2');
  fireEvent.click(second);
  await view.findByRole('dialog', { name: 'Full affiliation' });
  assert.ok(view.getByText('Example Devices, Southbank 54321, Canada'));
  assert.equal(view.queryByText('Example Devices, Northbridge 12345, Canada'), null);
});

test('work institution names without identifiers remain visible as unlinked affiliation text', async t => {
  stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = {
      ...paperLegacyAdapter({ id: 'nasa:1234', title: 'Paper', authors: [{ name: 'Alice Example' }] }),
      institutions: [{ displayName: ' NASA Research Center ' }, { display_name: 'Example Laboratory' }, { displayName: 'NASA Research Center' }, { displayName: ' ' }],
    };
    const view = render(createElement(PaperByline, { paper, sourceAffiliations: ['Source Institute'] }));
    assert.equal(view.getAllByText('NASA Research Center').length, 1);
    assert.ok(view.getByText('Example Laboratory'));
    assert.equal(view.queryByText('Source Institute'), null);
    assert.equal(view.container.querySelector('.ft-institutions'), null);
    assert.equal(view.getAllByRole('link').length, 1, 'names without identifiers do not get institution links');
    assert.equal(view.container.querySelector('.ft-authors sup, .ft-affiliations sup'), null, 'work names have no inferred author mapping');
    view.rerender(createElement(PaperByline, { paper: { ...paper, authors: [{ name: 'Alice Example', affiliation: 'Author Institute' }] }, sourceAffiliations: ['Source Institute'] }));
    assert.ok(view.getByText('Author Institute'));
    assert.equal(view.queryByText('NASA Research Center'), null, 'the existing author affiliation remains the more specific evidence');
  } finally { cleanup(); await close(); }
});

test('source affiliations never replace identified institutions or paper author affiliations', async t => {
  stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [{ name: 'Alice Example', affiliation: 'Paper Institute' }] });
    const sourceAffiliations = ['Source Institute'];
    const view = render(createElement(PaperByline, { paper, sourceAffiliations }));
    assert.ok(view.getByText('Paper Institute'));
    assert.equal(view.queryByText('Source Institute'), null);
    const identified = { ...paper, authors: [], institutions: [{ ror: 'https://ror.org/04mhzgx49', displayName: 'Verified Institute' }] };
    view.rerender(createElement(PaperByline, { paper: identified, sourceAffiliations }));
    assert.ok(view.getByRole('link', { name: /Verified Institute/ }));
    assert.equal(view.queryByText('Source Institute'), null);
    view.rerender(createElement(PaperByline, { paper: { ...identified, institutions: [{ id: 'invalid', displayName: 'Unidentified Institute' }] }, sourceAffiliations }));
    assert.ok(view.getByText('Unidentified Institute'), 'a missing identity still leaves the work institution name');
    assert.equal(view.queryByRole('link', { name: /Unidentified Institute/ }), null);
    assert.equal(view.queryByText('Source Institute'), null);
  } finally { cleanup(); await close(); }
});

test('source affiliation matches upgrade their rows while unresolved text and disclosure focus remain', async t => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const names = ['Northbridge University', 'Southbank Research Institute', 'Eastfield University'];
  const records = names.map((name, index) => institutionRecord(name, ['012345678', '023456789', '034567890'][index],
    index === 0 ? { name: 'Northbridge', country_code: 'CA' } : undefined));
  stubAffiliationSearch(t, async affiliation => {
    await pending;
    return { items: records.filter(record => affiliation.includes(record.names[0].value)) };
  });
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { release(); cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'source-resolution', title: 'Source affiliations', authors: ['Ada Example'] });
  const sourceAffiliations = [
    'Department of Physics, Northbridge University, Northbridge, Canada',
    'Uncatalogued Institute',
    'Southbank Research Institute; Eastfield University',
  ];
  const originalPaper = structuredClone(paper);
  const originalSource = [...sourceAffiliations];
  const view = render(createElement(PaperByline, { paper, sourceAffiliations, sourceLanguage: 'en' }));
  const disclosure = view.getByRole('button', { name: 'Show 1 more institutions' });
  disclosure.focus();
  fireEvent.click(disclosure, { detail: 0 });
  const group = view.getByRole('group', { name: 'Institutions' });
  const rows = [...group.querySelectorAll('li')];
  assert.equal(rows.length, 3);
  assert.equal(rows[0].textContent, 'Northbridge University', 'the article does not wait for identity resolution');
  assert.equal(rows[0].querySelector('a, button'), null, 'a name still being resolved is plain text');
  await act(async () => { release(); });
  const university = await view.findByRole('link', { name: /^Northbridge University/ });
  await view.findByRole('link', { name: /^Eastfield University/ });
  assert.equal(university.getAttribute('href'), '/explorer/institution/012345678?name=Northbridge%20University');
  assert.equal(university.getAttribute('target'), '_blank');
  assert.equal(university.closest('li'), rows[0]);
  assert.equal(rows[1].textContent, sourceAffiliations[1]);
  assert.equal(rows[1].querySelector('a, button'), null);
  assert.equal(view.getByRole('link', { name: /^Southbank Research Institute/ }).closest('li'), rows[2]);
  assert.equal(view.getByRole('link', { name: /^Eastfield University/ }).closest('li'), rows[2]);
  assert.equal(view.getByRole('group', { name: 'Institutions' }), group);
  assert.equal(view.getByRole('button', { name: 'Show fewer institutions' }), disclosure);
  assert.equal(document.activeElement, disclosure);
  assert.deepEqual([...group.querySelectorAll('li')], rows);
  assert.equal(view.container.querySelector('.ft-institutions'), null, 'the source group stays mounted after resolution');
  assert.equal(view.container.querySelector('.ft-authors sup, .ft-affiliations sup'), null);
  assert.deepEqual(paper, originalPaper);
  assert.deepEqual(sourceAffiliations, originalSource);

  act(() => disclosure.blur());
  const partial = { ...paper, institutions: [
    { ror: records[0].id, displayName: names[0] },
    { displayName: 'Another department' },
  ] };
  view.rerender(createElement(PaperByline, { paper: partial, sourceAffiliations, sourceLanguage: 'en' }));
  for (const name of names) {
    assert.equal(view.getAllByRole('link', { name: new RegExp(name) }).length, 1, 'a mixed work response retains each verified source link');
  }
});

for (const source of ['author', 'work'] as const) test(`${source} affiliation matches keep numbering and reuse the verified name on reopening`, async t => {
  const affiliation = 'Department of Chemistry, Westhaven University, Westhaven';
  const queries = stubAffiliationSearch(t, place => ({ items: place === affiliation ? [institutionRecord('Westhaven University', '012345678', { name: 'Westhaven' })] : [] }));
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); });
  const paper = paperLegacyAdapter({
    id: `${source}-resolution`, title: 'Affiliations',
    authors: source === 'author' ? [{ name: 'Ada Example', affiliation }, { name: 'Grace Example', affiliation: 'Unknown Institute' }] : [],
    institutions: source === 'work' ? [{ displayName: affiliation }, { displayName: 'Unknown Institute' }] : [],
  });
  const original = structuredClone(paper);
  const view = render(createElement(PaperByline, { paper }));
  const link = await view.findByRole('link', { name: /^Westhaven University/ });
  assert.equal(link.closest('li')?.querySelector('sup')?.textContent ?? null, source === 'author' ? '1' : null);
  if (source === 'author') {
    assert.equal(view.getByRole('link', { name: /Ada Example/ }).closest('li')?.querySelector('sup')?.textContent, '1');
    assert.equal(view.getByRole('link', { name: /Grace Example/ }).closest('li')?.querySelector('sup')?.textContent, '2');
    assert.equal(view.getByText('Unknown Institute').closest('li')?.querySelector('sup')?.textContent, '2');
  }
  const completedRequests = queries.length;
  view.rerender(createElement(PaperByline, { paper: { ...paper } }));
  assert.equal(queries.length, completedRequests);
  view.unmount();
  const reopened = render(createElement(PaperByline, { paper }));
  assert.ok(reopened.getByRole('link', { name: /^Westhaven University/ }), 'cached identities are available on the first render');
  assert.equal(queries.length, completedRequests);
  assert.deepEqual(paper, original);
});

test('ambiguous and unavailable affiliation matches remain text without rerender retries', async t => {
  const queries = stubAffiliationSearch(t, query => {
    if (query === 'Unavailable Institute') throw new TypeError('Provider unavailable');
    return { items: [institutionRecord(query), institutionRecord(query, '023456789')] };
  });
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'ambiguous-resolution', title: 'Unknown institutions', authors: [] });
  const sourceAffiliations = ['Namesake University', 'Unavailable Institute'];
  const view = render(createElement(PaperByline, { paper, sourceAffiliations }));
  await waitFor(() => assert.equal(queries.length, 2));
  await act(async () => {});
  view.rerender(createElement(PaperByline, { paper: { ...paper }, sourceAffiliations: [...sourceAffiliations] }));
  await act(async () => {});
  assert.equal(queries.length, 2);
  assert.equal(view.queryByRole('link'), null);
  for (const affiliation of sourceAffiliations) assert.ok(view.getByText(affiliation));
});

test('pending source matches cannot replace another paper or a changed source affiliation', async t => {
  const replies = new Map<string, (body: { items: unknown[] }) => void>();
  stubAffiliationSearch(t, query => new Promise(resolve => { replies.set(query, resolve); }));
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { for (const reply of replies.values()) reply({ items: [] }); cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'first-resolution', title: 'First', authors: [] });
  const view = render(createElement(PaperByline, { paper, sourceAffiliations: ['First University'] }));
  await waitFor(() => assert.ok(replies.has('First University')));
  const next = { ...paper, id: 'next-resolution', title: 'Next' };
  view.rerender(createElement(PaperByline, { paper: next, sourceAffiliations: ['Second University'] }));
  await waitFor(() => assert.ok(replies.has('Second University')));
  await act(async () => { replies.get('First University')!({ items: [institutionRecord('First University')] }); });
  assert.equal(view.queryByRole('link', { name: /^First University/ }), null);
  assert.ok(view.getByText('Second University'));
  view.rerender(createElement(PaperByline, { paper: next, sourceAffiliations: ['Third University'] }));
  await waitFor(() => assert.ok(replies.has('Third University')));
  await act(async () => { replies.get('Second University')!({ items: [institutionRecord('Second University', '023456789')] }); });
  assert.equal(view.queryByRole('link'), null);
  await act(async () => { replies.get('Third University')!({ items: [institutionRecord('Third University', '034567890')] }); });
  assert.ok(await view.findByRole('link', { name: /^Third University/ }));
  assert.equal(view.queryByText('First University'), null);
  assert.equal(view.queryByText('Second University'), null);
});

test('resolved source institutions use reader navigation in the Mac window', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  stubAffiliationSearch(t, () => ({ items: [institutionRecord('Northbridge University')] }));
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
  const paper = paperLegacyAdapter({ id: 'native-source-resolution', title: 'Native', authors: [] });
  function Where() {
    const location = useLocation();
    return createElement('output', null, `${location.pathname} ${JSON.stringify(location.state)}`);
  }
  const view = render(createElement(MemoryRouter, { initialEntries: ['/paper/native-source-resolution'] },
    createElement(PaperByline, { paper, sourceAffiliations: ['Department of Physics, Northbridge University'] }), createElement(Where)));
  const link = await view.findByRole('link', { name: /^Northbridge University/ });
  assert.equal(link.getAttribute('target'), null);
  assert.equal(fireEvent.click(link), false);
  assert.equal(view.getByRole('status').textContent, '/explorer/institution/012345678 {"fromReader":true}');
});

test('affiliation lookups stop after twenty unique lines and skip an identified byline', async t => {
  const queries = stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'bounded-source-resolution', title: 'Large collaboration', authors: [] });
  const sourceAffiliations = Array.from({ length: 25 }, (_, index) => `Research Institute ${index + 1}`);
  const view = render(createElement(PaperByline, { paper: { ...paper, institutions: [{ ror: 'https://ror.org/012345678', displayName: 'Known University' }] }, sourceAffiliations }));
  assert.equal(queries.length, 0);
  view.rerender(createElement(PaperByline, { paper, sourceAffiliations }));
  fireEvent.click(view.getByRole('button', { name: 'Show 23 more institutions' }), { detail: 0 });
  await waitFor(() => assert.equal(queries.length, 20));
  assert.equal(new Set(queries).size, 20);
  assert.ok(view.getByText('Research Institute 25'), 'lines outside the lookup budget remain available');
  assert.equal(view.queryByRole('link'), null);
});

test('expanding a large institution list keeps automatic logo lookups capped at five', async t => {
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (/\/institutions\/I900\d+$/.test(url.pathname)) requests.push(url.pathname);
    return Response.json({ id: url.pathname.split('/').at(-1), display_name: 'Institute', works_count: 1, ids: {} });
  });
  localStorage.clear();
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = {
      ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }),
      institutions: Array.from({ length: 100 }, (_, index) => ({ id: `https://openalex.org/I${900000 + index}`, displayName: `Institution ${index}` })),
    };
    const view = render(createElement(PaperByline, { paper }));
    await waitFor(() => assert.equal(requests.length, 2));
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Show 98 more institutions' })); });
    assert.equal(view.getAllByRole('link').length, 100);
    assert.equal(view.getByRole('link', { name: /Institution 99/ }).getAttribute('href'), '/explorer/institution/I900099?name=Institution%2099');
    await waitFor(() => assert.equal(requests.length, 5, 'expanded names outside the viewport do not fetch more institution profiles'));
    fireEvent.click(view.getByRole('button', { name: 'Show fewer institutions' }));
    await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Show 98 more institutions' })); });
    assert.equal(requests.length, 5, 'reopening the list does not restart profile requests');
  } finally {
    cleanup();
    await close();
    localStorage.clear();
  }
});

test('an institution logo recovers after a temporary failure when the reader reopens', async t => {
  let requests = 0;
  const thumbnail = 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Institute.png/480px-Institute.png';
  const nativeImage = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  const images: LogoImage[] = [];
  class LogoImage {
    onload: (() => void) | null = null;
    naturalWidth = 256;
    naturalHeight = 256;
    source = '';
    finishDecode?: () => void;
    set src(value: string) { this.source = value; if (value) images.push(this); }
    decode() { return new Promise<void>(resolve => { this.finishDecode = resolve; }); }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: LogoImage });
  t.after(() => {
    if (nativeImage) Object.defineProperty(globalThis, 'Image', nativeImage);
    else Reflect.deleteProperty(globalThis, 'Image');
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.wikidata.org') {
      if (++requests === 1) return new Response('', { status: 503 });
      return Response.json({ claims: { P154: [{ rank: 'normal', mainsnak: {
        snaktype: 'value', datatype: 'commonsMedia', datavalue: { value: 'Institute.png' },
      } }] } });
    }
    if (url.hostname === 'commons.wikimedia.org') {
      return Response.json({ query: { pages: { '1': { imageinfo: [{ thumburl: thumbnail }] } } } });
    }
    return Response.json({ id: 'https://openalex.org/I999119991', display_name: 'Test Institute',
      works_count: 1, ids: { wikidata: 'https://www.wikidata.org/entity/Q999119991' } });
  });
  localStorage.clear();
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = { ...paperLegacyAdapter({ id: '2611.00001', title: 'A paper', authors: [] }),
      institutions: [{ id: 'https://openalex.org/I999119991', displayName: 'Test Institute' }] };
    const first = render(createElement(PaperByline, { paper }));
    await waitFor(() => assert.equal(requests, 1));
    await act(async () => {});
    assert.equal(first.getByRole('link', { name: /Test Institute/ }).querySelector('img'), null);
    assert.ok(first.getByText('TI'));
    assert.equal(images.length, 0, 'unavailable logo metadata starts no image download');
    cleanup();
    const reopened = render(createElement(PaperByline, { paper }));
    await waitFor(() => assert.equal(images.length, 1));
    assert.equal(images[0].source, thumbnail);
    assert.equal(reopened.getByRole('link', { name: /Test Institute/ }).querySelector('img'), null);
    assert.ok(reopened.getByText('TI'));
    await act(async () => { images[0].onload?.(); });
    assert.equal(reopened.getByRole('link', { name: /Test Institute/ }).querySelector('img'), null, 'downloaded logos still wait for decoding');
    assert.ok(reopened.getByText('TI'));
    assert.ok(images[0].finishDecode);
    await act(async () => { images[0].finishDecode!(); });
    await waitFor(() => assert.equal(reopened.getByRole('link', { name: /Test Institute/ }).querySelector('img')?.getAttribute('src'), thumbnail));
    assert.equal(reopened.queryByText('TI'), null);
    assert.equal(requests, 2);
  } finally { cleanup(); await close(); localStorage.clear(); }
});

test('returning to the reader keeps a loaded institution fallback on its first render', async t => {
  const thumbnail = 'https://upload.wikimedia.org/wikipedia/commons/Nanchang.png';
  const NativeImage = globalThis.Image;
  class FallbackImage {
    onload: (() => void) | null = null;
    naturalWidth = 256;
    naturalHeight = 256;
    set src(value: string) { if (value) queueMicrotask(() => this.onload?.()); }
    async decode() {}
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: FallbackImage });
  t.after(() => { Object.defineProperty(globalThis, 'Image', { configurable: true, value: NativeImage }); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'https://openalex.org/I990000011', display_name: 'Nanchang University',
    homepage_url: 'https://www.ncu.edu.cn', image_thumbnail_url: thumbnail, works_count: 1,
  }));
  localStorage.clear();
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); localStorage.clear(); });
  const paper = { ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }),
    institutions: [{ id: 'https://openalex.org/I990000011', displayName: 'Nanchang University' }] };
  const first = render(createElement(PaperByline, { paper }));
  const logo = () => first.getByRole('link', { name: /Nanchang University/ }).querySelector('img');
  await waitFor(() => assert.match(logo()?.getAttribute('src') ?? '', /institution-logo/));
  const siteIcon = logo();
  assert.ok(siteIcon);
  fireEvent.error(siteIcon);
  await waitFor(() => assert.equal(logo()?.getAttribute('src'), thumbnail));
  const fallback = logo();
  assert.ok(fallback);
  Object.defineProperties(fallback, { naturalWidth: { value: 256 }, naturalHeight: { value: 256 } });
  fireEvent.load(fallback);
  first.unmount();
  const returned = render(createElement(PaperByline, { paper }));
  assert.equal(returned.getByRole('link', { name: /Nanchang University/ }).querySelector('img')?.getAttribute('src'), thumbnail);
});

test('initials remain visible while a missing institution icon is retried on return', async t => {
  const nativeImage = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  const images: IconImage[] = [];
  class IconImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 256;
    naturalHeight = 256;
    source = '';
    finishDecode?: () => void;
    set src(value: string) { this.source = value; if (value) images.push(this); }
    decode() { return new Promise<void>(resolve => { this.finishDecode = resolve; }); }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: IconImage });
  t.after(() => {
    if (nativeImage) Object.defineProperty(globalThis, 'Image', nativeImage);
    else Reflect.deleteProperty(globalThis, 'Image');
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id: 'https://openalex.org/I990000012', display_name: 'Nanchang University',
    display_name_acronyms: ['NCU'], homepage_url: 'https://www.ncu.edu.cn', works_count: 1,
  }));
  localStorage.clear();
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); localStorage.clear(); });
  const paper = { ...paperLegacyAdapter({ id: '2611.00001', title: 'Paper', authors: [] }),
    institutions: [{ id: 'https://openalex.org/I990000012', displayName: 'Nanchang University' }] };
  const first = render(createElement(PaperByline, { paper }));
  await waitFor(() => assert.equal(images.length, 1));
  assert.match(images[0].source, /institution-logo/);
  assert.equal(first.container.querySelector('.ft-institution img'), null);
  assert.ok(first.getByText('NCU'));
  await act(async () => { images[0].onerror?.(); });
  assert.ok(first.getByText('NCU'));
  first.unmount();
  const returned = render(createElement(PaperByline, { paper }));
  assert.ok(returned.getByText('NCU'));
  assert.equal(returned.container.querySelector('.ft-institution img'), null);
  await waitFor(() => assert.equal(images.length, 2));
  assert.match(images[1].source, /institution-logo/);
  await act(async () => { images[1].onload?.(); });
  assert.equal(returned.container.querySelector('.ft-institution img'), null, 'the retry stays offscreen until decoded');
  assert.ok(returned.getByText('NCU'));
  assert.ok(images[1].finishDecode);
  await act(async () => { images[1].finishDecode!(); });
  const retry = returned.container.querySelector<HTMLImageElement>('.ft-institution img');
  assert.ok(retry);
  assert.equal(retry.getAttribute('src'), images[1].source);
  assert.equal(retry.style.display, '');
  assert.equal(returned.queryByText('NCU'), null, 'a successful retry replaces the initials');
});

test('author and institution disclosures expand independently and keep keyboard focus on collapse', async t => {
  stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({
      id: 'doi:10.1234/large-byline', title: 'Many collaborators',
      authors: Array.from({ length: 9 }, (_, i) => ({ name: `Researcher ${i + 1}`, affiliation: `Institute ${i % 4 + 1}` })),
    });
    const view = render(createElement(PaperByline, { paper }));
    const authors = view.getByRole('button', { name: 'Show 3 more authors' });
    const institutions = view.getByRole('button', { name: 'Show 2 more institutions' });
    assert.equal(view.getAllByRole('link').length, 6);
    assert.ok(view.getByRole('group', { name: 'Authors' }));
    assert.ok(view.getByRole('group', { name: 'Institutions' }));
    assert.equal(view.queryByText('Authors'), null);
    assert.equal(view.queryByText('Institutions'), null);
    assert.equal(view.queryByRole('link', { name: /Researcher 7/ }), null);
    assert.equal(view.container.querySelectorAll('.ft-affiliations li').length, 2);
    assert.equal(authors.getAttribute('aria-expanded'), 'false');
    assert.ok(document.getElementById(authors.getAttribute('aria-controls')!));

    authors.focus();
    fireEvent.click(authors, { detail: 0 });
    assert.equal(view.getAllByRole('link').length, 9);
    assert.equal(authors.getAttribute('aria-expanded'), 'true');
    assert.equal(authors.textContent, 'Show fewer');
    assert.equal(authors.getAttribute('aria-label'), 'Show fewer authors');
    assert.equal(document.activeElement, authors);
    assert.equal(institutions.getAttribute('aria-expanded'), 'false');
    assert.equal(view.container.querySelectorAll('.ft-affiliations li').length, 2);

    fireEvent.click(institutions, { detail: 0 });
    assert.equal(view.container.querySelectorAll('.ft-affiliations li').length, 4);
    const seventh = view.getByRole('link', { name: /Researcher 7/ });
    assert.equal(seventh.closest('li')?.querySelector('sup')?.textContent, '3');

    authors.focus();
    fireEvent.click(authors, { detail: 0 });
    await waitFor(() => assert.equal(view.getAllByRole('link').length, 6));
    assert.equal(document.activeElement, authors);
    assert.equal(institutions.getAttribute('aria-expanded'), 'true');
    assert.equal(institutions.textContent, 'Show fewer');
    assert.equal(institutions.getAttribute('aria-label'), 'Show fewer institutions');
    assert.equal(view.container.querySelectorAll('.ft-affiliations li').length, 4);
    fireEvent.click(institutions, { detail: 0 });
    await waitFor(() => assert.equal(view.container.querySelectorAll('.ft-affiliations li').length, 2));
  } finally {
    cleanup();
    await close();
  }
});

test('a visible author waits for profile claims then uses their paper ORCID and keeps initials if the photo fails', async t => {
  const realFetch = globalThis.fetch;
  const realObserver = globalThis.IntersectionObserver;
  const nativeImage = globalThis.Image;
  class DecodedPortrait {
    onload: (() => void) | null = null;
    naturalWidth = 500;
    naturalHeight = 500;
    set src(value: string) { if (value) queueMicrotask(() => this.onload?.()); }
    async decode() {}
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, writable: true, value: DecodedPortrait });
  t.after(() => { Object.defineProperty(globalThis, 'Image', { configurable: true, writable: true, value: nativeImage }); });
  let resolveMetadata!: (response: Response) => void;
  const metadata = new Promise<Response>(resolve => { resolveMetadata = resolve; });
  let metadataRequested = false;
  Object.assign(globalThis, { IntersectionObserver: class {
    callback: (entries: { isIntersecting: boolean }[]) => void;
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  } });
  // Synthetic provider records: the portrait belongs to the exact ORCID and OpenAlex ID.
  const claim = (value: unknown) => [{ rank: 'normal', mainsnak: { snaktype: 'value', datavalue: { value } } }];
  globalThis.fetch = async input => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/authors/A9876543210')) {
      metadataRequested = true;
      return metadata;
    }
    if (url.pathname === '/author-portrait') return Response.json({ status: 'not-found', portrait: null });
    if (url.hostname === 'www.wikidata.org' && url.searchParams.get('list') === 'search') {
      assert.match(url.searchParams.get('srsearch') || '', /P496=0000-0001-6128-3356/);
      return Response.json({ query: { search: [{ title: 'Q987654321' }], searchinfo: { totalhits: 1 } } });
    }
    if (url.hostname === 'www.wikidata.org' && url.searchParams.get('action') === 'wbgetentities') {
      return Response.json({ entities: { Q987654321: { id: 'Q987654321', sitelinks: {}, claims: {
        P31: claim({ id: 'Q5' }), P496: claim('0000-0001-6128-3356'), P10283: claim('A9876543210'),
        P18: [{ rank: 'normal', mainsnak: { snaktype: 'value', datatype: 'commonsMedia', datavalue: { type: 'string', value: 'Synthetic portrait.jpg' } } }],
      } } } });
    }
    if (url.hostname === 'commons.wikimedia.org') {
      return Response.json({ query: { pages: { 1: { title: 'File:Synthetic portrait.jpg', imageinfo: [{
        thumburl: 'https://upload.wikimedia.org/wikipedia/commons/synthetic.jpg',
        extmetadata: { Artist: { value: 'A. Photographer' }, LicenseShortName: { value: 'CC BY-SA 4.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/4.0/' } },
      }] } } } });
    }
    throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
  };
  const { PaperByline, close } = await loadPaperByline();
  try {
    const paper = paperLegacyAdapter({ id: 'doi:10.1234/portrait', title: 'Portrait', authors: [{
      id: 'https://openalex.org/A9876543210', name: 'Ada Researcher', orcid: '0000-0001-6128-3356',
    }] });
    const view = render(createElement(PaperByline, { paper }));
    const author = view.getByRole('link', { name: /Ada Researcher/ });
    await waitFor(() => assert.equal(metadataRequested, true));
    assert.equal(author.querySelector('img'), null, 'no provisional portrait appears while profile claims are pending');
    resolveMetadata(Response.json({}, { status: 404 }));
    await waitFor(() => assert.ok(author.querySelector('img')));
    const portrait = author.querySelector('img')!;
    assert.equal(portrait.src, 'https://upload.wikimedia.org/wikipedia/commons/synthetic.jpg');
    fireEvent.load(portrait);
    assert.equal(portrait.getAttribute('data-loaded'), 'true');
    fireEvent.error(portrait);
    assert.equal(author.querySelector('img'), null);
    assert.equal(author.querySelector('.ft-author-photo')?.textContent, 'AR');
    assert.match(author.getAttribute('href') || '', /\/explorer\/author\/A9876543210/);
  } finally {
    resolveMetadata(Response.json({}, { status: 404 }));
    cleanup();
    await close();
    globalThis.fetch = realFetch;
    globalThis.IntersectionObserver = realObserver;
  }
});

test('opening another paper resets both expanded bylines and small bylines have no disclosure', async t => {
  stubAffiliationSearch(t);
  const { PaperByline, close } = await loadPaperByline();
  try {
    const authors = Array.from({ length: 8 }, (_, i) => ({ name: `Scientist ${i + 1}`, affiliation: `Laboratory ${i + 1}` }));
    const first = paperLegacyAdapter({ id: 'doi:10.1234/first-byline', title: 'First', authors });
    const view = render(createElement(PaperByline, { paper: first }));
    fireEvent.click(view.getByRole('button', { name: 'Show 2 more authors' }));
    fireEvent.click(view.getByRole('button', { name: 'Show 6 more institutions' }));
    assert.equal(view.getAllByRole('link').length, 8);
    view.rerender(createElement(PaperByline, { paper: paperLegacyAdapter({ ...first, id: 'doi:10.1234/next-byline' }) }));
    assert.equal(view.getAllByRole('link').length, 6);
    assert.equal(view.getByRole('button', { name: 'Show 6 more institutions' }).getAttribute('aria-expanded'), 'false');
    view.rerender(createElement(PaperByline, { paper: paperLegacyAdapter({ id: 'doi:10.1234/small-byline', title: 'Small', authors: authors.slice(0, 2) }) }));
    assert.equal(view.queryByRole('button'), null);
    assert.equal(view.getAllByRole('link').length, 2);
  } finally {
    cleanup();
    await close();
  }
});

test('Back remounts both expanded bylines before restoring the selected author or institution', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'https://openalex.org/I990000099', display_name: 'Institute', works_count: 1, ids: {} }));
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    window.history.replaceState(null, '', '/feed');
    await close();
  });
  const doc = parseArxivHtml('<html lang="en"><body><article class="ltx_document"><section><h2 class="ltx_title">Introduction</h2><p class="ltx_p"><a href="https://example.org/methods">Body link</a></p></section></article></body></html>',
    'https://arxiv.org/html/2611.00001', source => new window.DOMParser().parseFromString(source, 'text/html'));
  assert.ok(doc);
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Many authors',
    authors: Array.from({ length: 8 }, (_, index) => ({ name: `Author ${index + 1}` })),
    institutions: [1, 2, 3].map(index => ({ ror: `https://ror.org/0abcde${index}2${index}`, displayName: `Institute ${index}` })),
  });
  const article = (record = paper) => createElement(MemoryRouter, null,
    createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper: record }))));
  window.history.replaceState({ idx: 1, key: 'reader-entry' }, '', '/feed');
  let view = render(article());
  const showAuthors = view.getByRole('button', { name: 'All authors' });
  assert.equal(showAuthors.getAttribute('aria-description'), '5 more authors');
  assert.equal(view.getAllByRole('link', { name: /^Author / }).length, 3);
  assert.equal(showAuthors.getAttribute('aria-expanded'), 'false');
  fireEvent.click(showAuthors);
  const showInstitutions = view.getByRole('button', { name: 'All institutions' });
  assert.equal(showInstitutions.getAttribute('aria-description'), '1 more institution');
  fireEvent.click(showInstitutions);
  const author = view.getByRole('link', { name: 'Author 7' });
  const authorHref = author.getAttribute('href');
  const scroll = view.container.querySelector('.ft-scroll')!;
  scroll.scrollTop = 320;
  fireEvent.click(author);
  view.unmount();
  view = render(article());
  assert.ok(document.activeElement === view.getByRole('link', { name: 'Author 7' }), 'the selected author exists before Article restores focus');
  assert.equal(document.activeElement?.getAttribute('href'), authorHref);
  assert.equal(view.getByRole('button', { name: 'Show fewer institutions' }).getAttribute('aria-expanded'), 'true');
  assert.equal(view.container.querySelector('.ft-scroll')?.scrollTop, 320);

  const institution = view.getByRole('link', { name: 'Institute 3' });
  const institutionHref = institution.getAttribute('href');
  fireEvent.click(institution);
  view.unmount();
  view = render(article());
  assert.ok(document.activeElement === view.getByRole('link', { name: 'Institute 3' }));
  assert.equal(document.activeElement?.getAttribute('href'), institutionHref);
  assert.equal(view.getByRole('button', { name: 'Show fewer authors' }).getAttribute('aria-expanded'), 'true');

  const bodyLink = view.getByRole('link', { name: /Body link/ });
  const links = [...view.container.querySelector('.ft-article')!.querySelectorAll<HTMLElement>('a')];
  saveReaderPlace(view.container.querySelector('.ft-scroll'), paper.id, links.indexOf(bodyLink));
  view.unmount();
  view = render(article());
  assert.ok(document.activeElement === view.getByRole('link', { name: /Body link/ }), 'leaving through the body also retains both expanded groups');
  assert.ok(view.getByRole('link', { name: 'Author 7' }));
  assert.ok(view.getByRole('link', { name: 'Institute 3' }));

  fireEvent.click(view.getByRole('button', { name: 'Show fewer authors' }));
  await waitFor(() => assert.equal(view.queryByRole('link', { name: 'Author 7' }), null));
  fireEvent.click(view.getByRole('link', { name: 'Institute 3' }));
  view.unmount();
  view = render(article());
  assert.equal(view.queryByRole('link', { name: 'Author 7' }), null, 'a later collapse replaces the stored expansion');
  assert.ok(document.activeElement === view.getByRole('link', { name: 'Institute 3' }));
  const saved = window.history.state;
  view.unmount();
  view = render(article(paperLegacyAdapter({ ...paper, id: '2611.00002' })));
  assert.equal(view.queryByRole('link', { name: 'Institute 3' }), null, 'another paper starts collapsed');
  view.unmount();
  window.history.replaceState({ ...saved, idx: 2 }, '', '/feed');
  view = render(article());
  assert.equal(view.queryByRole('link', { name: 'Institute 3' }), null, 'a copied history entry does not restore the old expansion');
});

test('Back keeps verified affiliations and the selected profile when the work supplies institutions later', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'https://openalex.org/I990000099', display_name: 'Institute', ids: {} }));
  const names = ['Northbridge University', 'Eastfield University', 'Westhaven University'];
  const records = names.map((name, i) => institutionRecord(name, ['012345678', '023456789', '034567890'][i]));
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const lookups = stubAffiliationSearch(t, async affiliation => {
    if (affiliation === names[1]) await waiting;
    return { items: records.filter(record => record.names[0].value === affiliation) };
  });
  const { Article, LanguageContext, close } = await loadFullTextArticle();
  t.after(async () => {
    release();
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    window.history.replaceState(null, '', '/feed');
    await close();
  });
  const doc = parseArxivHtml('<html lang="en"><body><article class="ltx_document"><p class="ltx_p">Results</p></article></body></html>',
    'https://arxiv.org/html/2611.00001', source => new window.DOMParser().parseFromString(source, 'text/html'));
  assert.ok(doc);
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Three affiliations',
    authors: names.map((affiliation, i) => ({ name: `Author ${i + 1}`, affiliation })),
  });
  const verified = names.map((displayName, i) => ({ id: `I99000${i}`, ror: records[i].id, displayName }));
  const article = (institutions: typeof verified, parked = false, uncovered = 0) => createElement(MemoryRouter, null,
    createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper: { ...paper, institutions }, parked, held: parked, uncovered }))));
  window.history.replaceState({ idx: 1, key: 'reader-entry' }, '', '/feed');
  let view = render(article([]));
  const showInstitutions = view.getByRole('button', { name: 'All institutions' });
  assert.equal(showInstitutions.getAttribute('aria-description'), '1 more institution');
  fireEvent.click(showInstitutions);
  const selected = await view.findByRole('link', { name: /^Westhaven University/ });
  fireEvent.click(selected);
  const entry = window.history.state;
  window.history.replaceState({ idx: 2, key: 'university', usr: { fromReader: true } }, '', '/explorer/institution/034567890');
  view.rerender(article(verified.slice(0, 1), true));
  assert.equal(view.getAllByRole('link', { name: /^Northbridge University/ }).length, 1);
  assert.ok(view.getByRole('link', { name: /^Westhaven University/ }), 'a partial work answer keeps an existing profile');
  await act(async () => { release(); });
  await view.findByRole('link', { name: /^Eastfield University/ });
  assert.equal(lookups.length, 3);
  window.history.replaceState(entry, '', '/feed');
  view.rerender(article(verified, false, 1));
  assert.ok(document.activeElement === view.getByRole('link', { name: /^Westhaven University/ }));
  view.unmount();
  view = render(article(verified));
  assert.ok(document.activeElement === view.getByRole('link', { name: /^Westhaven University/ }));
  assert.equal(document.activeElement?.getAttribute('href'), '/explorer/institution/I990002?name=Westhaven%20University');
  assert.equal(view.getAllByRole('link').length, 6);
});

test('a profile resolved while Show more has focus survives the switch to work institutions', async t => {
  const names = ['Northbridge University', 'Eastfield University', 'Westhaven University'];
  const records = names.map((name, i) => institutionRecord(name, ['012345678', '023456789', '034567890'][i]));
  const queries = stubAffiliationSearch(t, affiliation => ({ items: records.filter(record => record.names[0].value === affiliation) }));
  const { PaperByline, close } = await loadPaperByline();
  t.after(async () => { cleanup(); await close(); });
  const paper = paperLegacyAdapter({ id: 'focused-disclosure', title: 'Three places', authors: [] });
  const view = render(createElement(PaperByline, { paper, sourceAffiliations: names }));
  await view.findByRole('link', { name: /Eastfield University/ });
  const show = view.getByRole('button', { name: 'Show 1 more institutions' });
  act(() => show.focus());
  const partial = { ...paper, institutions: [{ ror: records[0].id, displayName: names[0] }] };
  view.rerender(createElement(PaperByline, { paper: partial, sourceAffiliations: names }));
  assert.equal(queries.length, 2);
  fireEvent.click(show);
  const third = await view.findByRole('link', { name: /Westhaven University/ });
  act(() => show.blur());
  assert.equal(view.getByRole('link', { name: /Westhaven University/ }).getAttribute('href'), third.getAttribute('href'));
  assert.equal(queries.length, 3);
});

/** A Mac reader left through a byline link and uncovered again by Back, as pdf-viewer.tsx parks and wakes it. */
async function returningReader(t: TestContext) {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'https://openalex.org/I990000099', display_name: 'Institute', works_count: 1, ids: {}, query: { search: [], searchinfo: { totalhits: 0 } } }));
  const { Article, ReaderActiveContext, LanguageContext, AuthContext, FollowingContext, close } = await loadFullTextArticle() as
    Awaited<ReturnType<typeof loadFullTextArticle>> & Record<'AuthContext' | 'FollowingContext', Context<unknown>>;
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    window.history.replaceState(null, '', '/feed');
    await close();
  });
  const doc = parseArxivHtml('<html lang="en"><body><article class="ltx_document"><p class="ltx_p">Results</p></article></body></html>',
    'https://arxiv.org/html/2611.00001', source => new window.DOMParser().parseFromString(source, 'text/html'));
  assert.ok(doc);
  const institutions = Array.from({ length: 5 }, (_, i) => ({ ror: `https://ror.org/0abcde${i}2${i}`, displayName: `Institute ${i + 1}` }));
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'Many authors',
    authors: Array.from({ length: 8 }, (_, i) => ({ id: `A99000${i}`, name: `Author ${i + 1}` })), institutions });
  const reader = (record: typeof paper, parked: boolean, uncovered: number) => createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: null } },
      createElement(FollowingContext.Provider, { value: { isFollowing: () => false, isFollowPending: () => false } },
        createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
          createElement(ReaderActiveContext.Provider, { value: !parked },
            createElement('div', { className: 'ft-scroll' }, createElement(Article, { doc, paper: record, parked, held: parked, uncovered })))))));
  window.history.replaceState({ idx: 1, key: 'reader-entry' }, '', '/feed');
  const view = render(reader(paper, false, 0));
  let returns = 0;
  return {
    view, institutions,
    leave(name: string) {
      fireEvent.click(within(view.container).getByRole('link', { name }));
      const entry: unknown = window.history.state;
      window.history.replaceState({ idx: 2, key: 'profile', usr: { fromReader: true } }, '', '/explorer');
      // The window is already on the page's entry while the reader still holds under it.
      view.rerender(reader({ ...paper }, false, returns));
      view.rerender(reader(paper, true, returns));
      return (found = institutions) => {
        window.history.replaceState(entry, '', '/feed');
        view.rerender(reader({ ...paper, institutions: found }, false, ++returns));
      };
    },
  };
}

test('leaving through an expanded byline link and coming back keeps both groups mounted and expanded', async t => {
  const { view, leave } = await returningReader(t);
  fireEvent.click(view.getByRole('button', { name: 'All authors' }));
  fireEvent.click(view.getByRole('button', { name: 'All institutions' }));
  const links = view.getAllByRole('link');
  assert.equal(links.length, 13);
  const kept = (moment: string) => {
    const now = view.getAllByRole('link');
    assert.equal(now.length, links.length, `both groups stay expanded (${moment})`);
    assert.ok(now.every((link, i) => link === links[i]), `every link stays in place (${moment})`);
  };
  for (const name of ['Institute 4', 'Author 7', 'Institute 5']) {
    const back = leave(name);
    kept(`under the page of ${name}`);
    back();
    kept(`back from ${name}`);
    assert.ok(document.activeElement === view.getByRole('link', { name }));
  }
  fireEvent.click(view.getByRole('button', { name: 'Show fewer institutions' }));
  await waitFor(() => assert.ok(!view.queryByRole('link', { name: 'Institute 5' })), { timeout: 2000 });
  leave('Author 7')();
  assert.ok(!view.queryByRole('link', { name: 'Institute 5' }), 'a group collapsed after a return stays collapsed');
});

test('Back expands a collapsed group when institutions found meanwhile push the selected one out of the first two', async t => {
  const { view, institutions, leave } = await returningReader(t);
  const selected = view.getByRole('link', { name: 'Institute 2' });
  assert.ok(!view.queryByRole('link', { name: 'Institute 3' }));
  const back = leave('Institute 2');
  back([institutions[0], institutions[2], institutions[1]]);
  assert.ok(document.activeElement === view.getByRole('link', { name: 'Institute 2' }));
  assert.equal(document.activeElement?.getAttribute('href'), selected.getAttribute('href'));
  assert.equal(view.getByRole('button', { name: 'Show fewer institutions' }).getAttribute('aria-expanded'), 'true');
});

// Wait past the preview delay so a pending open has time to fire.
const settle = () => act(async () => { await new Promise(resolve => { setTimeout(resolve, 600); }); });
function hover(link: HTMLElement) {
  fireEvent.pointerEnter(link, { pointerType: 'mouse' });
  fireEvent.mouseEnter(link);
}

test('opening a profile removes the byline preview immediately and rejects delayed opens behind it', async t => {
  const { view, leave } = await returningReader(t);
  fireEvent.click(view.getByRole('button', { name: 'All institutions' }));
  const preview = () => document.querySelector('[data-slot="preview-card-content"]');
  for (const name of ['Institute 4', 'Author 2']) {
    const link = view.getByRole('link', { name });
    await act(async () => { link.focus(); });
    await waitFor(() => assert.ok(preview()?.textContent?.includes(name)));
    const back = leave(name);
    assert.ok(!preview(), 'the card cannot paint over the arriving page');
    await act(async () => { link.blur(); link.focus(); });
    hover(link);
    await settle();
    assert.ok(!preview(), 'a covered reader cannot reopen the portal');
    back();
    assert.ok(!preview(), 'restoring the reader keeps the card closed');
    assert.ok(document.activeElement === link);
  }
});

test('Back opens no author preview until the pointer moves or focus does', async t => {
  const { view, leave } = await returningReader(t);
  fireEvent.click(view.getByRole('button', { name: 'All authors' }));
  const opened = () => document.querySelector('[data-slot="preview-card-content"]') !== null;
  leave('Author 7')();
  const author = view.getByRole('link', { name: 'Author 7' });
  assert.ok(document.activeElement === author, 'focus still returns to the link');
  await settle();
  assert.equal(opened(), false, 'the restored focus does not cover the list with a preview');
  hover(view.getByRole('link', { name: 'Author 5' }));
  await settle();
  assert.equal(opened(), false, 'nor does a link that came back under a still pointer');

  fireEvent.mouseMove(view.getByRole('link', { name: 'Author 6' }));
  hover(view.getByRole('link', { name: 'Author 6' }));
  await settle();
  assert.equal(opened(), true, 'a moved pointer opens previews as before');

  leave('Author 7')();
  await settle();
  assert.equal(opened(), false);
  await act(async () => { view.getByRole('link', { name: 'Author 8' }).focus(); });
  await settle();
  assert.equal(opened(), true, 'so does moving focus with the keyboard');

  fireEvent.click(view.getByRole('button', { name: 'All institutions' }));
  leave('Institute 4')();
  const institute = view.getByRole('link', { name: 'Institute 4' });
  assert.ok(document.activeElement === institute, 'focus returns to the institution link');
  await settle();
  assert.equal(opened(), false, 'restored focus does not open the institution preview');
  hover(view.getByRole('link', { name: 'Institute 5' }));
  await settle();
  assert.equal(opened(), false, 'a still pointer does not open an institution preview either');
  fireEvent.mouseMove(view.getByRole('link', { name: 'Institute 5' }));
  hover(view.getByRole('link', { name: 'Institute 5' }));
  await settle();
  assert.equal(opened(), true, 'a moved pointer opens institution previews as before');
});
