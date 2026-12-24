import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, Profiler, type ReactNode } from 'react';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadEntityExplorer } from '../../../tests/dom/component-modules.ts';
import { createSessionCache } from '../../utils/session-cache.ts';

function projectPage(app: Awaited<ReturnType<typeof loadEntityExplorer>>, visits: ReturnType<typeof createSessionCache>, onRender: () => void) {
  const values: Record<string, unknown> = {
    AuthContext: { user: null },
    AnalyticsContext: { trackEvent() {}, consent: 'denied' },
    LanguageContext: { language: 'en', locale: 'en-US' },
    FollowingContext: { isFollowing: () => false, isFollowPending: () => false },
    FeedContext: { likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(), interactionIdFor: (paper: { id: string }) => paper.id },
    SimilarFeedContext: { openSimilar() {} },
  };
  let tree: ReactNode = createElement(app.CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready' } },
    createElement(BrowserRouter, null,
      createElement(Profiler, { id: 'project', onRender },
        createElement(Routes, null, createElement(Route, {
          path: '/public/entity/:type/:id', element: createElement(app.Explorer, { visits, publicMode: true }),
        })))));
  for (const name of Object.keys(app.contexts) as Array<keyof typeof app.contexts>) {
    if (name in values) tree = createElement(app.contexts[name].Provider, { value: values[name] }, tree);
  }
  return tree;
}

test('a seeded project starts in its live layout, loads papers independently, and clears reservations after an unavailable lookup', async t => {
  localStorage.clear();
  sessionStorage.clear();
  let answerDetails: ((response: Response) => void) | undefined;
  const details = new Promise<Response>(resolve => { answerDetails = resolve; });
  let publicationsStarted = false;
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/projects')) return details;
    if (url.pathname.endsWith('/research-products')) publicationsStarted = true;
    return Response.json({ header: { numFound: 0 }, results: [] });
  });
  const app = await loadEntityExplorer();
  t.after(async () => {
    cleanup();
    answerDetails?.(new Response(null, { status: 503 }));
    await app.close();
  });
  window.history.replaceState(null, '', '/public/entity/project/snsf::pending?name=Pending%20project&funder=SNSF');
  const commits: Array<{ skeleton: boolean; title: string | null; summaryPending: boolean }> = [];
  render(projectPage(app, createSessionCache(), () => commits.push({
    skeleton: Boolean(document.querySelector('.explorer-skeleton')),
    title: document.querySelector('h1')?.textContent ?? null,
    summaryPending: Boolean(document.querySelector('.project-summary-box--reserved')),
  })));
  assert.deepEqual(commits[0], { skeleton: false, title: 'Pending project', summaryPending: true });
  await waitFor(() => assert.equal(publicationsStarted, true));
  await act(async () => {
    answerDetails?.(new Response(null, { status: 503 }));
    await details;
  });
  await waitFor(() => assert.equal(document.querySelector('.project-summary-box--reserved'), null));
  assert.ok(screen.getByRole('heading', { name: 'Pending project' }));
  assert.equal(screen.queryByText('Total budget'), null);
  assert.equal(screen.queryByText('Funding'), null);
  assert.equal(document.querySelector('.ehc-stats-grid .ex-skel'), null);
});

test('a long project summary exposes its toggle before the next animation frame and is ready on a warm visit', async t => {
  localStorage.clear();
  sessionStorage.clear();
  let answerDetails: ((response: Response) => void) | undefined;
  const details = new Promise<Response>(resolve => { answerDetails = resolve; });
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/projects')) return details;
    return Response.json({ header: { numFound: 0 }, results: [] });
  });
  // jsdom has no layout. Model a paragraph longer than the three visible lines;
  // frames stay queued so an effect/rAF cannot add the toggle after the paint.
  t.mock.getter(window.Element.prototype, 'scrollHeight', function (this: Element) {
    return this.matches('.project-summary-box p') ? 210 : 0;
  });
  t.mock.method(window, 'requestAnimationFrame', () => 1);
  t.mock.method(globalThis, 'requestAnimationFrame', () => 1);
  const app = await loadEntityExplorer();
  t.after(async () => { cleanup(); await app.close(); });
  window.history.replaceState(null, '', '/public/entity/project/snsf::summary?name=Summary%20project&funder=SNSF');
  const visits = createSessionCache();
  const first = render(projectPage(app, visits, () => {}));
  const summary = 'Synthetic project summary. '.repeat(30);
  await act(async () => {
    answerDetails?.(Response.json({ header: { numFound: 1 }, results: [{
      id: 'snsf::summary', code: '100010', title: 'Summary project', summary,
      fundings: [{ shortName: 'SNSF' }], startDate: '2024-01-01', endDate: '2027-12-31',
    }] }));
    await details;
  });
  await waitFor(() => assert.ok(screen.getByText(summary.trim())));
  assert.ok(screen.getByRole('button', { name: 'Expand project summary' }));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Expand project summary' }), { key: 'Enter' });
  assert.ok(screen.getByRole('button', { name: 'Collapse project summary' }));
  first.unmount();

  const commits: Array<{ skeleton: boolean; summary: boolean }> = [];
  render(projectPage(app, visits, () => commits.push({
    skeleton: Boolean(document.querySelector('.explorer-skeleton')),
    summary: Boolean(document.querySelector('.project-summary-box p')),
  })));
  assert.deepEqual(commits[0], { skeleton: false, summary: true });
  assert.ok(screen.getByRole('button', { name: 'Expand project summary' }));
});
