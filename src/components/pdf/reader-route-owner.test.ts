import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, StrictMode, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { loadReaderRouteOwner } from '../../../tests/dom/component-modules.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { createSessionCache } from '../../utils/session-cache.ts';
import type { Paper } from '../../models/paper.ts';

/** Synthetic provider records for exercising the real App, router and reader history together. */
async function renderReaderHistory(t: TestContext, path: string, strict = false) {
  mockDesktop(() => null);
  Object.assign(globalThis, { CSS: window.CSS, DOMRect: window.DOMRect, DOMParser: window.DOMParser, NodeFilter: window.NodeFilter, Text: window.Text });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.defineProperty(HTMLElement.prototype, 'getAnimations', { configurable: true, value: () => [] });
  localStorage.clear();
  sessionStorage.clear();
  const institutions = [
    { id: 'https://openalex.org/I99098001', display_name: 'First University', works_count: 3, cited_by_count: 3, ids: {} },
    { id: 'https://openalex.org/I99098002', display_name: 'Second University', ror: 'https://ror.org/099098002', works_count: 3, cited_by_count: 3, ids: {} },
  ];
  const relatedInstitution = { id: 'https://openalex.org/I99098004', display_name: 'Related University', ror: 'https://ror.org/099098004', works_count: 3, cited_by_count: 3, ids: {} };
  const author = { id: 'https://openalex.org/A99098003', display_name: 'Third Author', works_count: 3, cited_by_count: 3, ids: {}, last_known_institutions: [institutions[0]] };
  const works = ['First paper', 'Second paper', 'Third paper'].map((title, index) => {
    const arxiv = `2611.9800${index + 1}`;
    const location = { landing_page_url: `https://arxiv.org/abs/${arxiv}`, pdf_url: `https://arxiv.org/pdf/${arxiv}`, is_oa: true };
    return { id: `https://openalex.org/W9909800${index + 1}`, display_name: title, title, type: 'article',
      publication_date: '2026-01-01', publication_year: 2026, cited_by_count: 1,
      authorships: [{ author, institutions }], primary_location: location, locations: [location],
      open_access: { is_oa: true, oa_url: location.pdf_url } };
  });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const institution = [...institutions, relatedInstitution].find(entity => url.pathname.endsWith(`/institutions/${entity.id.split('/').at(-1)}`));
    if (institution) return Response.json(institution);
    if (url.pathname.endsWith('/organizations/099098002')) return Response.json({
      id: institutions[1].ror, names: [{ value: 'Second University', types: ['ror_display'] }],
      relationships: [{ id: relatedInstitution.ror, label: relatedInstitution.display_name, type: 'related' }],
    });
    if (url.pathname.endsWith('/organizations/099098004')) return Response.json({
      id: relatedInstitution.ror, names: [{ value: relatedInstitution.display_name, types: ['ror_display'] }],
    });
    if (url.pathname.endsWith('/institutions') && url.searchParams.get('filter')?.includes(relatedInstitution.ror)) return Response.json({ results: [relatedInstitution], meta: { count: 1 } });
    if (url.pathname.endsWith('/authors/A99098003')) return Response.json(author);
    if (url.pathname.endsWith('/works')) {
      const results = url.searchParams.get('filter')?.includes('A99098003') ? [works[0], works[2]] : works;
      return Response.json({ results, meta: { count: results.length } });
    }
    if (url.pathname === '/resources/full-text') return Response.json({ source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.98001',
      document: '<html lang="en"><body><article class="ltx_document"><section><h2 class="ltx_title">Introduction</h2><p class="ltx_p">A reader history fixture.</p></section></article></body></html>' });
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const { Page: App, close } = await loadReaderRouteOwner('app');
  t.after(async () => {
    cleanup();
    await close();
    for (const key of ['paperTokDesktop', 'CSS', 'DOMRect', 'DOMParser', 'NodeFilter', 'Text']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations');
  });
  window.history.replaceState({ idx: 0, key: 'history-origin', usr: { fromReader: true } }, '', path);
  const tree = createElement(BrowserRouter, null, createElement(App));
  render(strict ? createElement(StrictMode, null, tree) : tree);
}

async function openHistoryPaper(title: string, index: number) {
  fireEvent.click(await screen.findByRole('button', { name: title }, { timeout: 15_000 }));
  await screen.findByRole('dialog', { name: 'Publication details' });
  fireEvent.click(screen.getByRole('button', { name: /Read article/i }));
  const text = await screen.findByRole('region', { name: 'Paper text' });
  await waitFor(() => assert.equal(window.history.state.idx, index));
  return text;
}

async function expectParkedReader(text: HTMLElement) {
  await waitFor(() => {
    const viewer = text.closest<HTMLElement>('[role="dialog"]');
    assert.ok(viewer);
    assert.equal(viewer.getAttribute('aria-hidden'), 'true');
    assert.ok(viewer.tabIndex < 0, 'Tab skips the dialog itself');
    assert.ok(!viewer.contains(document.activeElement), 'focus has left the covered reader');
    const controls = viewer.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]');
    assert.ok([...controls].every(control => control.tabIndex < 0), 'Tab skips the reader and its toolbar');
  });
}

/** jsdom does not run CSS; complete the roots so presence can remove the outgoing page. */
async function finishHistoryPageMotion() {
  await waitFor(() => {
    for (const page of document.querySelectorAll<HTMLElement>('.page-transition')) {
      if (page.dataset.pageMotion !== 'rest') assert.equal(page.dataset.live, page.dataset.pageMotion, 'the page must start before its animation can end');
    }
  });
  for (const page of document.querySelectorAll('.page-transition')) {
    fireEvent(page, new window.Event('animationend', { bubbles: true }));
    fireEvent(page, new window.Event('webkitAnimationEnd', { bubbles: true }));
  }
  await waitFor(() => {
    assert.equal(document.querySelectorAll('.page-transition').length, 1);
    assert.equal(document.querySelector('.page-transition')?.getAttribute('data-page-motion'), 'rest');
  });
}

for (const entity of [
  { path: '/explorer/institution/I99098001', name: 'First University' },
  { path: '/explorer/author/A99098003', name: 'Third Author' },
]) for (const query of ['', `?name=${encodeURIComponent(entity.name)}`]) {
  test(`a reader link to its own ${entity.path.includes('institution') ? 'institution' : 'author'} closes its history layer with ${query ? 'the same URL' : 'a new display-name query'}`, async t => {
    const path = entity.path + query;
    await renderReaderHistory(t, path);
    const original = window.history.state;
    await openHistoryPaper('First paper', 1);
    const reader = screen.getByRole('dialog', { name: 'Paper viewer' });
    fireEvent.click(within(reader).getByRole('link', { name: entity.name }));
    await waitFor(() => assert.ok(document.querySelector('.pdf-overlay') === null));
    await waitFor(() => assert.equal(window.history.state.idx, 0, 'the reader entry is consumed without adding an entity visit'));
    assert.equal(window.location.pathname + window.location.search, path, 'the page keeps its original URL');
    assert.deepEqual(window.history.state, original, 'the original route state and key survive');
    assert.ok(document.querySelector('.page-transition[data-over-reader]'), 'an earlier reader still owns this page');
    act(() => { window.history.forward(); });
    await screen.findByRole('dialog', { name: 'Paper viewer' });
    assert.equal(window.history.state.idx, 1, 'Forward restores the reader entry');
    assert.ok(screen.getByRole('region', { name: 'Paper text' }).textContent?.includes('First paper'));
  });
}

test('closing the guest sign-in prompt returns to Follow in the reader About dialog', async t => {
  await renderReaderHistory(t, '/explorer/institution/I99098001');
  const text = await openHistoryPaper('First paper', 1);
  text.scrollTop = 320;
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper.*First paper/ });
  const follow = within(dialog).getByRole('button', { name: 'Follow Second University' });
  act(() => { follow.focus(); });
  fireEvent.click(follow);
  await waitFor(() => assert.ok(document.querySelector('.auth-modal')?.contains(document.activeElement)));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => assert.ok(document.querySelector('.auth-modal') === null));
  await waitFor(() => assert.ok(document.activeElement === follow));
  assert.ok(screen.getByRole('dialog', { name: /About this paper.*First paper/ }) === dialog);
  assert.equal(text.scrollTop, 320);
});

test('About links back to the current institution by closing only the reader', async t => {
  const path = '/explorer/institution/I99098001';
  await renderReaderHistory(t, path);
  const original = window.history.state;
  await openHistoryPaper('First paper', 1);
  fireEvent.click(screen.getByRole('button', { name: 'More actions' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper.*First paper/ });
  fireEvent.click(within(dialog).getByRole('button', { name: 'First University' }));
  await waitFor(() => assert.ok(document.querySelector('.pdf-overlay') === null));
  await waitFor(() => assert.equal(window.history.state.idx, 0));
  assert.equal(window.location.pathname + window.location.search, path);
  assert.deepEqual(window.history.state, original);
});

test('an institution in About this paper opens over the reader and Back restores the dialog and paper', async t => {
  await renderReaderHistory(t, '/explorer/institution/I99098001');
  const text = await openHistoryPaper('First paper', 1);
  text.scrollTop = 480;
  const more = screen.getByRole('button', { name: 'More actions' });
  fireEvent.click(more);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }), { detail: 1 });
  const dialog = await screen.findByRole('dialog', { name: /About this paper.*First paper/ });
  assert.ok(within(dialog).getByText('2026'));
  assert.ok(within(dialog).getByText('1 min read'));
  const about = within(dialog).getByRole('tabpanel', { name: 'About' });
  about.scrollTop = 160;
  const institution = within(about).getByRole('button', { name: 'Second University' });
  act(() => { institution.focus(); });
  fireEvent.click(institution);
  await screen.findByRole('heading', { name: 'Second University' });
  assert.equal(window.location.pathname, '/explorer/institution/I99098002');
  assert.equal(window.history.state.usr.fromReader, true);
  await finishHistoryPageMotion();
  await expectParkedReader(text);
  assert.equal(screen.queryByRole('dialog', { name: /About this paper/ }), null);

  act(() => { window.history.back(); });
  await waitFor(() => assert.equal(window.history.state.idx, 1));
  assert.equal(window.history.state.readerPlace?.top, 480);
  await screen.findByRole('heading', { name: 'First University', hidden: true });
  await finishHistoryPageMotion();
  const returned = await screen.findByRole('dialog', { name: /About this paper.*First paper/ });
  await waitFor(() => assert.ok(returned.contains(document.activeElement)));
  assert.ok(within(returned).getByRole('button', { name: 'Second University' }) === institution);
  assert.equal(within(returned).getByRole('tabpanel', { name: 'About' }).scrollTop, 160);
  fireEvent.keyDown(returned, { key: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === more));
  assert.ok(screen.getByRole('region', { name: 'Paper text' }) === text);
  assert.equal(text.scrollTop, 480);
  fireEvent.click(more);
  const reopened = await screen.findByRole('menuitem', { name: 'About this paper' });
  assert.ok(screen.getByRole('menuitem', { name: 'Copy link' }));
  assert.ok(screen.getByRole('menuitem', { name: 'Cite' }));
  fireEvent.click(reopened);
  assert.ok(await screen.findByRole('dialog', { name: /About this paper.*First paper/ }));
});

for (const visit of [
  { kind: 'institution and its related institution', link: 'Second University', path: '/explorer/institution/I99098002', next: 'Related: Related University', nextPath: '/public/entity/institution/099098004', nextHeading: 'Related University' },
  { kind: 'author and their institution', link: 'Third Author', path: '/explorer/author/A99098003', next: 'First University', nextPath: '/public/entity/institution/I99098001', nextHeading: 'First University' },
]) test(`Back from an ${visit.kind} preserves the original reader text and scroll`, async t => {
  await renderReaderHistory(t, '/explorer/institution/I99098001');
  const original = await openHistoryPaper('First paper', 1);
  assert.ok(original.classList.contains('ft-scroll'));
  original.scrollTop = 480;
  const link = within(original).getByRole('link', { name: visit.link });
  act(() => { link.focus(); });
  fireEvent.click(link);
  await waitFor(() => assert.equal(window.location.pathname, visit.path));
  await screen.findByRole('heading', { name: visit.link });
  await finishHistoryPageMotion();
  await expectParkedReader(original);
  assert.equal(original.isConnected, true, 'the reader remains under the first entity');

  fireEvent.click(await screen.findByRole('button', { name: visit.next }));
  await waitFor(() => assert.equal(window.history.state.idx, 3));
  assert.equal(window.location.pathname, visit.nextPath);
  const nextHeading = await screen.findByRole('heading', { name: visit.nextHeading });
  const nextPage = nextHeading.closest('.page-transition');
  assert.ok(nextPage?.hasAttribute('data-exploration'), 'the next profile uses the same motion');
  assert.ok(!nextPage?.hasAttribute('data-over-reader'), 'Back returns to the previous profile first');
  await finishHistoryPageMotion();

  act(() => { window.history.back(); });
  await waitFor(() => assert.equal(window.history.state.idx, 2));
  assert.equal(window.location.pathname, visit.path);
  await screen.findByRole('heading', { name: visit.link });
  await finishHistoryPageMotion();

  act(() => { window.history.back(); });
  await waitFor(() => assert.equal(window.history.state.idx, 1));
  await waitFor(() => assert.equal(document.querySelector('.page-transition[data-over-reader][data-page-motion="leave"]')?.getAttribute('data-leave-direction'), '-1'));
  await screen.findByRole('heading', { name: 'First University', hidden: true });
  await finishHistoryPageMotion();
  const reader = await screen.findByRole('dialog', { name: 'Paper viewer' });
  assert.ok(screen.getByRole('region', { name: 'Paper text' }) === original, 'the last Back uncovers the original reader without rebuilding its text');
  assert.equal(original.scrollTop, 480);
  await waitFor(() => assert.ok(reader.contains(document.activeElement), 'Back returns focus to the reader'));
  assert.equal(link.tabIndex, 0);
  await waitFor(() => assert.ok(document.activeElement === link, 'Back focuses the link that opened the profile'));
  assert.equal(document.querySelectorAll('.pdf-overlay').length, 1);
});

test('Back through chained institutions, an author and three readers restores each paper and its page motion', async t => {
  await renderReaderHistory(t, '/explorer/institution/I99098001');
  const firstText = await openHistoryPaper('First paper', 1);
  fireEvent.click(screen.getByRole('link', { name: 'Second University' }));
  await screen.findByRole('heading', { name: 'Second University' });
  await finishHistoryPageMotion();
  await expectParkedReader(firstText);
  assert.equal(firstText.isConnected, true, 'the first reader waits under its institution');

  const secondText = await openHistoryPaper('Second paper', 3);
  assert.equal(firstText.isConnected, false, 'opening another reader releases the old parked instance');
  fireEvent.click(screen.getByRole('link', { name: 'Third Author' }));
  await screen.findByRole('heading', { name: 'Third Author' });
  await finishHistoryPageMotion();
  await expectParkedReader(secondText);
  assert.equal(secondText.isConnected, true);

  await openHistoryPaper('Third paper', 5);
  assert.equal(secondText.isConnected, false);
  // The byline names the author whose page is already under this reader.
  fireEvent.click(screen.getByRole('link', { name: 'Third Author' }));
  await waitFor(() => assert.equal(window.history.state.idx, 4));
  await waitFor(() => assert.ok(document.querySelector('.pdf-overlay') === null));
  assert.equal(window.history.state.usr.fromReader, true, 'closing the third reader preserves the page over the second');

  for (const [index, title, pathname] of [
    [3, 'Second paper', '/explorer/institution/I99098002'],
    [1, 'First paper', '/explorer/institution/I99098001'],
  ] as const) {
    act(() => { window.history.back(); });
    await waitFor(() => assert.equal(window.history.state.idx, index));
    await waitFor(() => {
      const leaving = document.querySelector('.page-transition[data-over-reader][data-page-motion="leave"]');
      assert.equal(leaving?.getAttribute('data-leave-direction'), '-1');
    });
    await finishHistoryPageMotion();
    const text = await screen.findByRole('region', { name: 'Paper text' });
    assert.ok(text.textContent?.includes(title));
    assert.equal(window.location.pathname, pathname);
    assert.equal(document.querySelectorAll('.pdf-overlay').length, 1, 'only the restored reader owns a viewer');
    const more = screen.getByRole('button', { name: 'More actions' });
    fireEvent.click(more);
    const about = await screen.findByRole('menuitem', { name: 'About this paper' });
    assert.ok(screen.getByRole('menuitem', { name: 'Copy link' }));
    fireEvent.click(about);
    const dialog = await screen.findByRole('dialog', { name: new RegExp(`About this paper.*${title}`) });
    assert.ok(within(dialog).getByRole('tab', { name: 'Cite' }));
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => assert.ok(document.activeElement === more));
    act(() => { window.history.back(); });
    await waitFor(() => assert.equal(window.history.state.idx, index - 1));
    await waitFor(() => assert.ok(document.querySelector('.pdf-overlay') === null, 'the previous owner has finished closing before the next Back'));
  }
});

test('StrictMode keeps one entry per reader and restores it through Forward', async t => {
  await renderReaderHistory(t, '/explorer/institution/I99098001', true);
  await openHistoryPaper('First paper', 1);
  act(() => { window.history.back(); });
  await waitFor(() => assert.equal(window.history.state.idx, 0));
  await waitFor(() => assert.ok(document.querySelector('.pdf-overlay') === null));
  act(() => { window.history.forward(); });
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  await waitFor(() => assert.equal(window.history.state.idx, 1));
  assert.equal(document.querySelectorAll('.pdf-overlay').length, 1);
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  await waitFor(() => assert.equal(window.history.state.idx, 0));
  await waitFor(() => assert.ok(document.querySelector('.pdf-overlay') === null));
});

test('a same-entity link closes its reader when WebKit refused its history entry', async t => {
  await renderReaderHistory(t, '/explorer/institution/I99098001');
  const original = window.history.state;
  t.mock.method(window.history, 'pushState', () => { throw new DOMException('Too many calls', 'SecurityError'); });
  await openHistoryPaper('First paper', 0);
  const reader = screen.getByRole('dialog', { name: 'Paper viewer' });
  fireEvent.click(within(reader).getByRole('link', { name: 'First University' }));
  await waitFor(() => assert.ok(document.querySelector('.pdf-overlay') === null));
  assert.equal(window.history.state.idx, original.idx, 'closing consumes no unrelated entry');
  assert.equal(window.history.state.key, original.key);
  assert.deepEqual(window.history.state.usr, original.usr);
  assert.equal(window.location.pathname, '/explorer/institution/I99098001');
});

for (const kind of ['search', 'explorer'] as const) test(`${kind} restores its paper card and opens the reader through the persistent owner`, async t => {
  mockDesktop(() => null);
  Object.assign(globalThis, { CSS: window.CSS, DOMRect: window.DOMRect, NodeFilter: window.NodeFilter, Text: window.Text });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  localStorage.clear();
  sessionStorage.clear();
  t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [], meta: { count: 0 } }));
  const app = await loadReaderRouteOwner(kind);
  t.after(async () => {
    cleanup();
    await app.close();
    for (const key of ['paperTokDesktop', 'CSS', 'DOMRect', 'NodeFilter', 'Text']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
  });
  const { Page, contexts, CustomFeedsContext } = app;
  const paper = paperLegacyAdapter({ id: '2611.00001', title: 'The reader remains mounted', abstract: 'A source abstract.', authors: [{ name: 'Ada Example', affiliation: 'Fixture University' }], arxivId: '2611.00001', pdfUrl: 'https://arxiv.org/pdf/2611.00001', openAccess: true });
  const opened: Paper[] = [];
  const visits = createSessionCache();
  const path = kind === 'search' ? '/search' : '/explorer/institution/I99001';
  window.history.replaceState(null, '', path);
  const values: Record<string, unknown> = {
    AuthContext: { user: null },
    AnalyticsContext: { trackEvent: async () => true, consent: 'denied' },
    LanguageContext: { language: 'en', locale: 'en-US' },
    FollowingContext: { followedEntities: [], followedByType: {}, isFollowing: () => false, isFollowPending: () => false },
    FeedContext: { likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (value: Paper) => value.id, getPositiveExampleIds: () => [], getInterestRunSignals: () => ({ viewedIds: [] }), getRecommendationProfileSnapshot: () => ({ ready: false }) },
    SimilarFeedContext: { openSimilar() {} },
  };
  const tree = (returnedPaper?: Paper) => {
    let content: ReactNode = createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } }, createElement(BrowserRouter, null,
      createElement(Routes, null, createElement(Route, { path: kind === 'search' ? '/search' : '/explorer/:type/:id', element: createElement(Page, { visits, searchSlot: null, publicMode: true, returnedPaper, onOpenPdf: (value: Paper) => { opened.push(value); } }) }))));
    for (const [name, value] of Object.entries(values)) content = createElement(contexts[name].Provider, { value }, content);
    return content;
  };
  const view = render(tree(paper));
  assert.equal(screen.queryByRole('dialog', { name: kind === 'search' ? 'Paper details' : 'Publication details' }), null, 'the restored card must not cover the still-open reader');
  view.rerender(tree());
  const card = await screen.findByRole('dialog', { name: kind === 'search' ? 'Paper details' : 'Publication details' });
  assert.ok(card.textContent?.includes(paper.title));
  fireEvent.click(screen.getByRole('button', { name: /Read article/i }));
  await waitFor(() => assert.equal(opened.length, 1));
  assert.equal(opened[0].id, paper.id);
  assert.equal(screen.queryByRole('dialog', { name: 'Paper viewer' }), null, 'the route never mounts a second viewer');
  view.rerender(tree());
  assert.equal(screen.getByRole('dialog', { name: kind === 'search' ? 'Paper details' : 'Publication details' }), card, 'closing the shared reader leaves the restored card');
  fireEvent.click(card.querySelector<HTMLButtonElement>('.paper-overlay-back')!);
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: kind === 'search' ? 'Paper details' : 'Publication details' }), null));
  await act(async () => { view.rerender(tree()); });
  assert.equal(screen.queryByRole('dialog', { name: kind === 'search' ? 'Paper details' : 'Publication details' }), null, 'a dismissed card stays closed');
});

test('the app keeps an explorer reader mounted across an institution visit and restores its paper card', async t => {
  mockDesktop(() => null);
  Object.assign(globalThis, { CSS: window.CSS, DOMRect: window.DOMRect, DOMParser: window.DOMParser, NodeFilter: window.NodeFilter, Text: window.Text });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.defineProperty(HTMLElement.prototype, 'getAnimations', { configurable: true, value: () => [] });
  localStorage.clear();
  sessionStorage.clear();
  const institution = (id: string, name: string) => ({ id: `https://openalex.org/${id}`, display_name: name, works_count: 1, cited_by_count: 1, ids: {} });
  const work = {
    id: 'https://openalex.org/W99099001', display_name: 'A retained article', title: 'A retained article', type: 'article',
    publication_date: '2026-01-01', publication_year: 2026, cited_by_count: 1,
    authorships: [{ author: { display_name: 'Ada Example' }, institutions: [institution('I99099002', 'Destination University')] }],
    primary_location: { landing_page_url: 'https://arxiv.org/abs/2611.00001', pdf_url: 'https://arxiv.org/pdf/2611.00001', is_oa: true },
    locations: [{ landing_page_url: 'https://arxiv.org/abs/2611.00001', pdf_url: 'https://arxiv.org/pdf/2611.00001', is_oa: true }],
    open_access: { is_oa: true, oa_url: 'https://arxiv.org/pdf/2611.00001' },
  };
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/institutions/I99099001')) return Response.json(institution('I99099001', 'Origin University'));
    if (url.pathname.endsWith('/institutions/I99099002')) return Response.json(institution('I99099002', 'Destination University'));
    if (url.pathname.endsWith('/works')) return Response.json({ results: [work], meta: { count: 1 } });
    if (url.pathname === '/resources/full-text') return Response.json({ source: 'arxiv', format: 'latexml', url: 'https://arxiv.org/html/2611.00001', document: '<html lang="en"><body><article class="ltx_document"><section><h2 class="ltx_title">Introduction</h2><p class="ltx_p">A passage that must stay mounted.</p></section></article></body></html>' });
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const { Page: App, close } = await loadReaderRouteOwner('app');
  t.after(async () => {
    cleanup();
    await close();
    for (const key of ['paperTokDesktop', 'CSS', 'DOMRect', 'DOMParser', 'NodeFilter', 'Text']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(HTMLElement.prototype, 'getAnimations');
  });
  // Direct launch: React Router calls this entry "default", with no key in browser history.
  window.history.replaceState(null, '', '/explorer/institution/I99099001');
  render(createElement(BrowserRouter, null, createElement(App)));
  fireEvent.click(await screen.findByRole('button', { name: 'A retained article' }, { timeout: 15_000 }));
  await screen.findByRole('dialog', { name: 'Publication details' });
  fireEvent.click(screen.getByRole('button', { name: /Read article/i }));
  const original = await screen.findByRole('region', { name: 'Paper text' });
  original.scrollTop = 320;
  // Let the reader register its desktop history layer before navigating from it.
  await waitFor(() => assert.equal(window.history.state.idx, 1));
  fireEvent.click(screen.getByRole('link', { name: 'Destination University' }));
  await waitFor(() => assert.equal(window.location.pathname, '/explorer/institution/I99099002'));
  await screen.findByRole('heading', { name: 'Destination University' });
  // jsdom has no CSS animation engine. Finish both route roots, allowing AnimatePresence to unmount the origin.
  for (const page of document.querySelectorAll('.page-transition')) fireEvent(page, new window.Event('webkitAnimationEnd', { bubbles: true }));
  await waitFor(() => assert.equal(document.querySelectorAll('.page-transition').length, 1));
  assert.equal(original.isConnected, true, 'the full reader survives removal of its originating route');
  await expectParkedReader(original);
  act(() => { window.history.back(); });
  await waitFor(() => assert.equal(window.location.pathname, '/explorer/institution/I99099001'));
  await waitFor(() => assert.ok(document.querySelector('.page-transition[data-over-reader][data-page-motion="leave"]')));
  for (const page of document.querySelectorAll('.page-transition')) {
    fireEvent(page, new window.Event('animationend', { bubbles: true }));
    fireEvent(page, new window.Event('webkitAnimationEnd', { bubbles: true }));
  }
  await screen.findByRole('dialog', { name: 'Paper viewer' });
  assert.equal(screen.getByRole('region', { name: 'Paper text' }), original);
  assert.equal(original.scrollTop, 320);
  fireEvent.click(screen.getByRole('button', { name: 'Close paper' }));
  await waitFor(() => assert.ok(screen.queryByRole('dialog', { name: 'Paper viewer' }) === null));
  assert.ok(screen.getByRole('dialog', { name: 'Publication details' }).textContent?.includes('A retained article'));
});
