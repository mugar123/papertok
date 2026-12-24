import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { loadFeedProvider } from '../../tests/dom/component-modules.ts';
import { writeFeedSnapshot } from './feed-snapshot.ts';
import { recordCardView } from './feed-viewed-papers.ts';

test('Electron replaces a cached page once after a journal change and resumes it on an unchanged launch', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const app = await loadFeedProvider();
  t.after(async () => {
    window.dispatchEvent(new window.Event('pagehide'));
    cleanup();
    await app.close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    localStorage.clear();
    sessionStorage.clear();
  });
  const { firebase, contexts, FeedProvider, useFeed } = app;
  const user = { uid: 'journal-reader', getIdToken: () => Promise.resolve('test-token') };
  firebase.auth.currentUser = user;
  const account = { user, userPreferences: ['cs.AI'], deselectedPreferences: [], addedPreferences: [], followedAuthors: [] };
  const analytics = { trackEvent: () => Promise.resolve(true), markActivation: () => Promise.resolve(false) };
  const batch = (prefix: string) => Array.from({ length: 15 }, (_, i) => ({
    id: prefix + '-' + i, title: `Synthetic ${prefix} paper ${i}`, abstract: 'Synthetic abstract.', authors: ['Test author'],
    primaryCategory: 'cs.AI', publicationType: 'article', sources: { primary: 'openalex', enrichedBy: [] },
  }));
  let pages = 0;
  const sources: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.pathname, '/store/papers');
    const body = JSON.parse(String(init?.body)) as { groups?: unknown; follows?: { canonicalId: string }[] };
    for (const follow of body.follows ?? []) sources.push(follow.canonicalId);
    return Response.json({ papers: body.groups ? batch('page' + ++pages) : [], skipsSeen: true });
  });
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  const seen: string[] = [];
  function Probe() {
    const feed = useFeed();
    useEffect(() => { if (feed.papers.length) seen.push(feed.papers[0].id); });
    return null;
  }
  const tree = (ids: string[], feedRouteActive: boolean, loading = false) => {
    const key = 'papertok_journalFollows:' + user.uid;
    if (ids.length) localStorage.setItem(key, JSON.stringify(Object.fromEntries(ids.map(id => [id, 'Botany']))));
    else localStorage.removeItem(key);
    const followedEntities = ids.map(canonicalId => ({ type: 'journal', displayName: 'Botany', canonicalId }));
    return createElement(contexts.AuthContext.Provider, { value: account },
      createElement(contexts.FollowingContext.Provider, { value: { followedEntities, loading } },
        createElement(contexts.AnalyticsContext.Provider, { value: analytics },
          createElement(FeedProvider, { feedRouteActive }, createElement(Probe)))));
  };
  writeFeedSnapshot(user.uid, 'cs.AI', { papers: batch('old'), page: 1, hasMore: true });
  const first = render(tree(['S123'], true));
  await waitFor(() => assert.match(seen.at(-1) ?? '', /^page1-/));
  assert.ok(seen.every(id => !id.startsWith('old-')), 'no stale list appears on launch');
  // Electron can display a full main page before the optional follows lane starts.
  await waitFor(() => assert.deepEqual(sources, ['S123']), { timeout: 5000 });
  const firstCard = seen.at(-1);
  first.unmount();
  seen.length = 0;

  // Relaunch on a profile route. A local unfollow before the first visit to
  // For You must still invalidate the list restored in the background.
  const second = render(tree(['S123'], false));
  await waitFor(() => assert.equal(seen.at(-1), firstCard));
  second.rerender(tree([], false));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(pages, 1, 'no background reload');
  second.rerender(tree([], true));
  await waitFor(() => assert.match(seen.at(-1) ?? '', /^page2-/));
  assert.equal(pages, 2);
  assert.deepEqual(sources, ['S123']);
  second.unmount();
  seen.length = 0;
  const third = render(tree([], true, true));
  await waitFor(() => assert.match(seen.at(-1) ?? '', /^page2-/));
  assert.equal(pages, 2, 'an unchanged launch resumes without a replacement request');
  third.rerender(tree(['S456'], true, true));
  third.rerender(tree(['S456'], true));
  await waitFor(() => assert.deepEqual(sources, ['S123', 'S456']));
  assert.equal(pages, 3, 'a local change during account loading needs just one refresh');
});

test('successive Electron launches open the next unread cached paper without a corpus request', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  localStorage.clear();
  sessionStorage.clear();
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    localStorage.clear();
    sessionStorage.clear();
  });
  // The account stub refuses remote profile access; all cards are synthetic.
  const fetch = t.mock.method(globalThis, 'fetch', () => Promise.reject(new Error('Unexpected network request')));
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  const uid = 'relaunch-reader';
  writeFeedSnapshot(uid, 'cs.AI', {
    papers: ['first', 'second', 'third'].map(id => ({
      id, title: `Synthetic ${id}`, abstract: 'Synthetic abstract.', authors: [],
      publicationType: 'article', sources: { primary: 'openalex', enrichedBy: [] },
    })), page: 1, hasMore: true,
  });
  for (const expected of ['first', 'second', 'third']) {
    // Each launch has fresh modules and session storage, with durable storage kept.
    sessionStorage.clear();
    const app = await loadFeedProvider();
    try {
      const { firebase, contexts, FeedProvider, useFeed } = app;
      const user = { uid, getIdToken: () => Promise.resolve('test-token') };
      firebase.auth.currentUser = user;
      let firstId: string | undefined;
      function Probe() {
        const feed = useFeed();
        useEffect(() => { firstId = feed.papers[0]?.id; });
        return null;
      }
      render(createElement(contexts.AuthContext.Provider, {
        value: { user, userPreferences: ['cs.AI'], deselectedPreferences: [], addedPreferences: [], followedAuthors: [] },
      }, createElement(contexts.FollowingContext.Provider, { value: { followedEntities: [], loading: false } },
        createElement(contexts.AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve(true), markActivation: () => Promise.resolve(false) } },
          createElement(FeedProvider, { feedRouteActive: true }, createElement(Probe))))));
      await waitFor(() => assert.equal(firstId, expected));
      assert.equal(fetch.mock.callCount(), 0, 'cached cards must not wait for or refresh the corpus');
      recordCardView(expected, uid, { activeUserId: uid, signedInUid: uid, sessionSeen: new Set() });
    } finally {
      window.dispatchEvent(new window.Event('pagehide'));
      cleanup();
      await app.close();
    }
  }
});
