import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes, useLocation } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadEntityExplorer } from '../../../tests/dom/component-modules.ts';
import { createSessionCache } from '../../utils/session-cache.ts';

for (const origin of ['author', 'institution']) for (const publicMode of [false, true]) {
  test(`an institution opened from an ${origin} keeps its known name in ${publicMode ? 'public' : 'app'} navigation`, async t => {
    localStorage.clear();
    sessionStorage.clear();
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
    let answerRelated: ((response: Response) => void) | undefined;
    const related = new Promise<Response>(resolve => { answerRelated = resolve; });
    let relatedRequested = false;
    // Synthetic identity records; the related institution's provider stays pending.
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.endsWith('/institutions/I730000001')) return Response.json({
        id: 'https://openalex.org/I730000001', display_name: 'First University',
        works_count: 7, cited_by_count: 24, summary_stats: { h_index: 3 },
        relationships: [{ rorId: '03yrm5c26', type: 'related', label: 'Related University' }],
      });
      if (url.pathname.endsWith('/authors/A730000001')) return Response.json({
        id: 'https://openalex.org/A730000001', display_name: 'First Author',
        works_count: 7, cited_by_count: 24, summary_stats: { h_index: 3 },
        last_known_institutions: [{ id: 'https://openalex.org/I730000002', display_name: 'Related University', localized_names: { en: 'Related University' } }],
      });
      if (url.pathname.endsWith('/institutions/I730000002') || (url.pathname.endsWith('/institutions') && url.searchParams.get('filter')?.includes('03yrm5c26'))) {
        relatedRequested = true;
        return related;
      }
      return Response.json({ results: [], meta: { count: 0 } });
    });
    const { Explorer, contexts, CustomFeedsContext, close } = await loadEntityExplorer();
    t.after(async () => {
      cleanup();
      answerRelated?.(Response.json({ results: [] }));
      Reflect.deleteProperty(document, 'fonts');
      await close();
    });
    const prefix = publicMode ? '/public/entity' : '/explorer';
    window.history.replaceState(null, '', `${prefix}/${origin}/${origin === 'author' ? 'A' : 'I'}730000001`);
    const visits = createSessionCache();
    function Destination() {
      const location = useLocation();
      return createElement(Explorer, { key: location.pathname, visits, publicMode });
    }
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
        createElement(Route, { path: `${prefix}/:type/:id`, element: createElement(Destination) }))));
    for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
      if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
    }
    render(tree);
    const relationship = await screen.findByRole('button', { name: origin === 'author' ? 'Related University' : 'Related: Related University' }, { timeout: 15_000 });
    fireEvent.click(relationship);
    assert.ok(screen.getByRole('heading', { name: 'Related University' }), 'the destination name survives its first paint');
    assert.equal(screen.queryByRole('heading', { name: origin === 'author' ? 'First Author' : 'First University' }), null);
    await waitFor(() => assert.equal(relatedRequested, true));
    assert.ok(screen.getByRole('heading', { name: 'Related University' }), 'the heading remains visible while metadata is pending');
  });
}

test('an institution page waits for a larger image without briefly showing the small site icon', async t => {
  const nativeImage = globalThis.Image;
  const loaded: string[] = [];
  let finishDecode!: () => void;
  const decoding = new Promise<void>(resolve => { finishDecode = resolve; });
  class InstitutionImage {
    onload: (() => void) | null = null;
    naturalWidth = 32;
    naturalHeight = 32;
    set src(value: string) {
      if (value) {
        this.naturalWidth = this.naturalHeight = value.includes('/institution-logo') ? 32 : 400;
        loaded.push(value);
        queueMicrotask(() => this.onload?.());
      }
    }
    async decode() { if (this.naturalWidth === 400) await decoding; }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, writable: true, value: InstitutionImage });
  t.after(() => { Object.defineProperty(globalThis, 'Image', { configurable: true, writable: true, value: nativeImage }); });
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/institutions/I730000003')) return Response.json({
      id: 'https://openalex.org/I730000003', display_name: 'University of Technology Sydney',
      homepage_url: 'https://www.uts.edu.au', works_count: 7, cited_by_count: 24,
      image_thumbnail_url: 'https://upload.wikimedia.org/wikipedia/commons/Campus.jpg',
    });
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const { Explorer, contexts, CustomFeedsContext, close } = await loadEntityExplorer();
  t.after(async () => { cleanup(); Reflect.deleteProperty(document, 'fonts'); await close(); localStorage.clear(); });
  window.history.replaceState(null, '', '/explorer/institution/I730000003');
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
      createElement(Route, { path: '/explorer/:type/:id', element: createElement(Explorer, { visits: createSessionCache(), publicMode: false }) }))));
  for (const name of Object.keys(contexts) as Array<keyof typeof contexts>) {
    if (name in values) tree = createElement(contexts[name].Provider, { value: values[name] }, tree);
  }
  const view = render(tree);
  const icon = 'https://api.papertok.app/institution-logo?domain=www.uts.edu.au&v=2';
  const campus = 'https://upload.wikimedia.org/wikipedia/commons/Campus.jpg';
  await waitFor(() => assert.deepEqual(loaded, [icon, campus]));
  assert.equal(view.container.querySelector('.ehc-wiki-image img'), null, 'the small icon stays offscreen while the selected image decodes');
  finishDecode();
  await waitFor(() => assert.equal(view.container.querySelector('.ehc-wiki-image img')?.getAttribute('src'), campus));
  const image = view.container.querySelector<HTMLImageElement>('.ehc-wiki-image img');
  assert.ok(image);
  Object.defineProperty(image, 'naturalWidth', { configurable: true, value: 400 });
  fireEvent.load(image);
  await waitFor(() => assert.equal(image.closest('.ehc-wiki-image')?.getAttribute('aria-hidden'), 'false'));
  assert.equal(view.container.querySelector('.ehc-wiki-image img')?.getAttribute('src'), campus);
  assert.equal(view.container.querySelector('.ehc-wiki-image img')?.getAttribute('data-icon'), null);
});
