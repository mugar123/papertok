import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createElement, useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import type { Paper } from '../models/paper.ts';
import { loadFeedProvider } from '../../tests/dom/component-modules.ts';

type FeedView = ReturnType<Awaited<ReturnType<typeof loadFeedProvider>>['useFeed']>;

const cards = (prefix: string, count = 15): Paper[] => Array.from({ length: count }, (_, index) => ({
  id: `${prefix}-${index}`, title: `Synthetic ${prefix} paper ${index}`, abstract: 'Synthetic abstract.',
  authors: ['Test author'], sources: { primary: 'openalex', enrichedBy: [] }, primaryCategory: 'cs.AI',
}));

async function mountFeed(t: TestContext) {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const app = await loadFeedProvider();
  const requests: Array<{ main: boolean; answer: (papers: Paper[]) => void }> = [];
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.origin, 'https://api.papertok.app');
    assert.equal(url.pathname, '/store/papers');
    const body = JSON.parse(String(init?.body)) as { groups?: unknown };
    return new Promise<Response>(resolve => {
      requests.push({ main: Boolean(body.groups), answer: papers => resolve(Response.json({ papers, skipsSeen: true })) });
    });
  });
  // The existing Firebase stub rejects profile reads; the provider's normal
  // unavailable-profile path still loads papers, without touching an account.
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  t.after(async () => {
    // Closing a page flushes its pending snapshot before the next test starts.
    window.dispatchEvent(new window.Event('pagehide'));
    cleanup();
    for (const request of requests) request.answer([]);
    await app.close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    localStorage.clear();
    sessionStorage.clear();
  });
  const { firebase, contexts, FeedProvider, useFeed } = app;
  let user = { uid: `first-reader-${t.name}`, getIdToken: () => Promise.resolve('test-token') };
  firebase.auth.currentUser = user;
  let feed: FeedView | undefined;
  function Probe() {
    const current = useFeed();
    useEffect(() => { feed = current; });
    return null;
  }
  const preferences = ['cs.AI'];
  const following = { followedEntities: [], loading: false };
  const analytics = { trackEvent: () => Promise.resolve(true), markActivation: () => Promise.resolve(false) };
  const tree = () => createElement(contexts.AuthContext.Provider, {
    value: { user, userPreferences: preferences, deselectedPreferences: [], addedPreferences: [], followedAuthors: [] },
  }, createElement(contexts.FollowingContext.Provider, { value: following },
    createElement(contexts.AnalyticsContext.Provider, { value: analytics },
      createElement(FeedProvider, { feedRouteActive: true }, createElement(Probe)))));
  const view = render(tree());
  return {
    requests,
    feed: () => {
      assert.ok(feed);
      return feed;
    },
    switchAccount: () => {
      user = { uid: `second-reader-${t.name}`, getIdToken: () => Promise.resolve('second-token') };
      firebase.auth.currentUser = user;
      view.rerender(tree());
    },
    firstPage: async () => {
      await waitFor(() => assert.ok(requests.some(request => request.main) && requests.some(request => !request.main), `Requests: ${JSON.stringify(requests.map(request => request.main))}`));
      const main = requests.find(request => request.main)!;
      const optional = requests.find(request => !request.main)!;
      main.answer(cards('main'));
      await waitFor(() => assert.equal(feed?.papers.length, 15));
      assert.equal(feed?.loading, false);
      return optional;
    },
  };
}

test('Electron shows the main page before optional sources and adds them below the reader later', async t => {
  const view = await mountFeed(t);
  const optional = await view.firstPage();
  const first = view.feed().papers[0];
  const locked = view.feed().papers.slice(0, 3).map(paper => paper.id);
  view.feed().reportVisiblePaper(first.id);
  optional.answer(cards('optional', 2));
  await waitFor(() => assert.equal(view.feed().papers.length, 17));
  assert.deepEqual(view.feed().papers.slice(0, 3).map(paper => paper.id), locked);
  assert.equal(view.feed().papers[0], first);
  assert.deepEqual(view.feed().papers.filter(paper => paper.id.startsWith('optional')).map(paper => paper.id).sort(), ['optional-0', 'optional-1']);
});

test('a refresh discards optional papers still arriving from the previous feed', async t => {
  const view = await mountFeed(t);
  const oldOptional = await view.firstPage();
  const count = view.requests.length;
  const refresh = view.feed().loadPapers(true);
  await waitFor(() => assert.ok(view.requests.slice(count).some(request => request.main)));
  await act(async () => {
    oldOptional.answer(cards('stale', 2));
    await Promise.resolve();
  });
  assert.ok(view.feed().papers.every(paper => !paper.id.startsWith('stale-')));
  for (const request of view.requests.slice(count)) request.answer(request.main ? cards('fresh') : []);
  await refresh;
  await waitFor(() => {
    assert.equal(view.feed().papers.length, 15);
    assert.ok(view.feed().papers.every(paper => paper.id.startsWith('fresh-')));
  });
});

test('an account change discards the previous account’s deferred papers', async t => {
  const view = await mountFeed(t);
  const oldOptional = await view.firstPage();
  const count = view.requests.length;
  view.switchAccount();
  await waitFor(() => assert.ok(view.requests.slice(count).some(request => request.main)));
  await act(async () => {
    oldOptional.answer(cards('first-account-late', 2));
    await Promise.resolve();
  });
  assert.ok(view.feed().papers.every(paper => !paper.id.startsWith('first-account-late-')));
  for (const request of view.requests.slice(count)) request.answer(request.main ? cards('second-account') : []);
  await waitFor(() => {
    assert.equal(view.feed().papers.length, 15);
    assert.ok(view.feed().papers.every(paper => paper.id.startsWith('second-account-')));
  });
});

test('a short main page waits for optional papers without starting a second page', async t => {
  const view = await mountFeed(t);
  await waitFor(() => assert.equal(view.requests.length, 2));
  const main = view.requests.find(request => request.main)!;
  const optional = view.requests.find(request => !request.main)!;
  await act(async () => {
    main.answer(cards('main', 14));
    await Promise.resolve();
  });
  assert.equal(view.feed().loading, true);
  assert.deepEqual(view.feed().papers, []);
  assert.equal(view.requests.length, 2);
  optional.answer(cards('optional', 2));
  await waitFor(() => assert.equal(view.feed().papers.length, 16));
  assert.equal(view.feed().loading, false);
  assert.equal(view.requests.length, 2);
  assert.equal(view.feed().papers.filter(paper => paper.id.startsWith('optional-')).length, 2);
});
