import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { loadEntityExplorer } from '../../../tests/dom/component-modules.ts';
import { createSessionCache } from '../../utils/session-cache.ts';

// Synthetic OpenAlex and ROR records. ROR stays pending until the test supplies
// its optional English institution name; the author's own publications are ready.
const author = (id: string, name: string, institution: string, ror?: string) => ({
  id: `https://openalex.org/${id}`, display_name: name, works_count: 1,
  cited_by_count: 12, summary_stats: { h_index: 1 },
  last_known_institutions: [{ id: 'https://openalex.org/I123', display_name: institution,
    ...(ror ? { ror } : { localized_names: { en: institution } }) }],
});
const work = {
  id: 'https://openalex.org/W987654321', title: 'Fast author publications',
  display_name: 'Fast author publications', publication_date: '2026-01-01',
  publication_year: 2026, cited_by_count: 12, type: 'article',
  authorships: [{ author: { id: 'https://openalex.org/A987654321', display_name: 'First Author' } }],
  primary_location: { source: { display_name: 'Test Journal' } },
};

test('an author and their publications appear before optional institution localization, which cannot replace a later author', async t => {
  localStorage.clear();
  sessionStorage.clear();
  const first = author('A987654321', 'First Author', 'Original University', 'https://ror.org/03yrm5c26');
  const second = author('A987654322', 'Second Author', 'Second University');
  let answerInstitution: ((response: Response) => void) | undefined;
  const institution = new Promise<Response>(resolve => { answerInstitution = resolve; });
  let institutionStarted = false;
  let publicationsStarted = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'api.ror.org') {
      institutionStarted = true;
      return institution;
    }
    if (url.pathname.endsWith('/authors/A987654321')) return Response.json(first);
    if (url.pathname.endsWith('/authors/A987654322')) return Response.json(second);
    if (url.pathname.endsWith('/works')) {
      const isPublications = url.searchParams.get('sort') === 'cited_by_count:desc';
      publicationsStarted ||= isPublications;
      return Response.json({ results: isPublications ? [work] : [], meta: { count: isPublications ? 1 : 0 } });
    }
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const { Explorer, contexts, CustomFeedsContext, close } = await loadEntityExplorer();
  t.after(async () => {
    cleanup();
    answerInstitution?.(Response.json({}));
    await close();
  });
  window.history.replaceState(null, '', '/public/entity/author/A987654321');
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
        path: '/public/entity/:type/:id', element: createElement(Explorer, { visits: createSessionCache(), publicMode: true }),
      }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  render(tree);
  await waitFor(() => assert.equal(institutionStarted, true), { timeout: 15_000 });
  assert.ok(screen.getByRole('heading', { name: 'First Author' }));
  assert.equal(screen.queryByText('Found by name: these results may mix people who share it.'), null);
  await waitFor(() => assert.equal(publicationsStarted, true));
  assert.ok(await screen.findByText('Fast author publications'));
  assert.ok(screen.getByText('Original University'));

  await act(async () => {
    window.history.pushState(null, '', '/public/entity/author/A987654322');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  assert.ok(await screen.findByRole('heading', { name: 'Second Author' }));
  await act(async () => {
    answerInstitution?.(Response.json({
      id: 'https://ror.org/03yrm5c26',
      names: [{ value: 'Late First University', lang: 'en', types: ['ror_display', 'label'] }],
    }));
    await institution;
  });
  assert.ok(screen.getByRole('heading', { name: 'Second Author' }));
  assert.ok(screen.getByText('Second University'));
  assert.equal(screen.queryByText('Late First University'), null);

  await act(async () => {
    window.history.pushState(null, '', '/public/entity/author/A987654321');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  assert.ok(await screen.findByRole('heading', { name: 'First Author' }));
  assert.ok(await screen.findByText('Late First University'));
});

test('a name-only author page does not attribute a homonym\'s institution, metrics or ORCID profile', async t => {
  localStorage.clear();
  sessionStorage.clear();
  let orcidRequested = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    orcidRequested ||= url.hostname.includes('orcid.org') || url.pathname.includes('/orcid');
    if (url.pathname.includes('/works/')) return new Response('{}', { status: 404 });
    if (url.pathname.endsWith('/authors')) return Response.json({ results: [{
      ...author('A9000000019', 'Shuang Li', 'Unconfirmed University'),
      orcid: 'https://orcid.org/0000-0002-1825-0097',
    }] });
    if (url.pathname.endsWith('/works')) return Response.json({ results: [work], meta: { count: 1 } });
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const { Explorer, contexts, CustomFeedsContext, close } = await loadEntityExplorer();
  t.after(async () => { cleanup(); await close(); });
  window.history.replaceState(null, '', '/public/entity/author/Shuang%20Li?arxivId=2611.35691');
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
        path: '/public/entity/:type/:id', element: createElement(Explorer, { visits: createSessionCache(), publicMode: true }),
      }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  render(tree);
  assert.ok(await screen.findByText('Found by name: these results may mix people who share it.'));
  assert.ok(await screen.findByText('Fast author publications'));
  assert.equal(screen.queryByText('Unconfirmed University') === null, true);
  assert.equal(screen.queryByText('H-Index') === null, true);
  assert.equal(screen.queryByText('Total citations') === null, true);
  assert.equal(screen.queryByText('Recent impact') === null, true);
  assert.equal(orcidRequested, false);
});

test('an explicit ORCID keeps its biography, photo and owner editor when OpenAlex has not linked its publications', async t => {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  t.after(() => { Reflect.deleteProperty(document, 'fonts'); });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === '/author-portrait') return Response.json({ status: 'found', portrait: {
      imageUrl: 'https://example.edu/researcher.jpg', source: 'personal', sourceUrl: 'https://example.edu/researcher',
      credit: 'University photographer', licenseUrl: 'https://creativecommons.org/licenses/by/4.0/',
      usageBasis: 'explicit-license', identityEvidence: 'orcid', checkedAt: '2026-12-01T10:00:00Z', width: 400, height: 400,
    } });
    if (url.hostname === 'www.wikidata.org') return Response.json({ query: { search: [] } });
    if (url.hostname === 'pub.orcid.org') return Response.json({
      person: {
        name: { 'given-names': { value: 'Known' }, 'family-name': { value: 'Researcher' } },
        biography: { content: 'Studies robot learning and control.' },
      },
    });
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const { Explorer, contexts, CustomFeedsContext, close } = await loadEntityExplorer();
  t.after(async () => { cleanup(); await close(); });
  window.history.replaceState(null, '', '/public/entity/author/0000-0002-1825-0097');
  const values: Record<string, unknown> = {
    AuthContext: { user: { uid: 'photo-owner' }, orcid: { id: '0000-0002-1825-0097', host: 'orcid.org' } },
    AnalyticsContext: { trackEvent() {}, consent: 'denied' },
    LanguageContext: { language: 'en', locale: 'en-US' },
    FollowingContext: { isFollowing: () => false, isFollowPending: () => false },
    FeedContext: { likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (paper: { id: string }) => paper.id },
    SimilarFeedContext: { openSimilar() {} },
  };
  let tree: ReactNode = createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } },
    createElement(BrowserRouter, null,
      createElement(Routes, null, createElement(Route, {
        path: '/public/entity/:type/:id', element: createElement(Explorer, { visits: createSessionCache(), publicMode: true }),
      }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  render(tree);
  assert.ok(await screen.findByRole('heading', { name: 'Known Researcher' }));
  assert.ok(await screen.findByText('Studies robot learning and control.'));
  assert.ok(screen.getByRole('button', { name: 'Edit your photo' }));
  const photo = await screen.findByAltText('Known Researcher');
  assert.equal(photo.getAttribute('src'), 'https://example.edu/researcher.jpg');
  assert.ok(screen.getByText('Found by name: these results may mix people who share it.'));
  assert.equal(screen.queryByText('H-Index') === null, true);
  assert.equal(screen.queryByText('Total citations') === null, true);
});
