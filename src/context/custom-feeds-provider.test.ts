import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement, useContext, useLayoutEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { loadCustomFeedsProvider } from '../../tests/dom/component-modules.ts';
import type { CustomFeedsValue } from './custom-feeds-context.ts';
import type { CustomFeed } from '../utils/custom-feeds.ts';

let app: Awaited<ReturnType<typeof loadCustomFeedsProvider>>;
const values: CustomFeedsValue[] = [];
const renders: string[][] = [];
const physics: CustomFeed[] = [{ id: 'physics01', name: 'Physics', order: 'newest', ingredients: [{ kind: 'category', id: 'quant-ph' }] }];
const biology: CustomFeed[] = [{ id: 'biology01', name: 'Biology', order: 'best', ingredients: [] }];

before(async () => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  app = await loadCustomFeedsProvider();
});
after(() => app.close());
afterEach(() => { cleanup(); localStorage.clear(); app.store.subscriptions.length = 0; app.store.writes.length = 0; renders.length = 0; values.length = 0; });

function Navbar() {
  const value = useContext(app.CustomFeedsContext);
  assert.ok(value);
  const names = value.feeds.map(feed => feed.name);
  useLayoutEffect(() => { values.push(value); renders.push(names); });
  return createElement('nav', { 'aria-label': 'Feeds' }, names.join(', '));
}

function tree(uid: string | null) {
  app.firebase.auth.currentUser = uid ? { uid, getIdToken: () => Promise.resolve('test') } : null;
  return createElement(app.AuthContext.Provider, { value: { user: uid ? { uid } : null, loading: uid === null } },
    createElement(app.AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
      createElement(app.CustomFeedsProvider, null, createElement(Navbar))));
}

test('an account becoming known renders its stored tabs on the first navbar paint', () => {
  app.storage.saveStoredCustomFeeds('alice', physics);
  const view = render(tree(null));
  renders.length = 0;
  view.rerender(tree('alice'));
  assert.deepEqual(renders[0], ['Physics']);
  assert.equal(screen.getByRole('navigation', { name: 'Feeds' }).textContent, 'Physics');
  assert.equal(values.at(-1)?.status, 'ready');
});

test('a server answer survives a restart, and a confirmed empty answer removes old tabs', () => {
  const view = render(tree('alice'));
  act(() => app.store.subscriptions[0].answer(physics));
  view.unmount();
  render(tree('alice'));
  assert.equal(screen.getByRole('navigation', { name: 'Feeds' }).textContent, 'Physics');
  act(() => app.store.subscriptions[1].answer([]));
  assert.equal(screen.getByRole('navigation', { name: 'Feeds' }).textContent, '');
  assert.deepEqual(app.storage.readStoredCustomFeeds('alice'), []);
});

test('switching accounts restores only the new owner and ignores the old listener after cleanup', () => {
  app.storage.saveStoredCustomFeeds('alice', physics);
  app.storage.saveStoredCustomFeeds('bob', biology);
  const view = render(tree('alice'));
  const old = app.store.subscriptions[0];
  view.rerender(tree('bob'));
  app.storage.clearUserScopedStorage('alice');
  assert.equal(old.closed, true);
  act(() => old.answer(physics));
  assert.equal(screen.getByRole('navigation', { name: 'Feeds' }).textContent, 'Biology');
  assert.equal(app.storage.readStoredCustomFeeds('alice'), null);
  assert.deepEqual(app.storage.readStoredCustomFeeds('bob'), biology);
});

test('a listener arriving after Firebase signs out cannot repopulate cleared storage before React cleanup', () => {
  render(tree('alice'));
  app.firebase.auth.currentUser = null;
  app.storage.clearUserScopedStorage('alice');
  act(() => app.store.subscriptions[0].answer(physics));
  assert.equal(app.storage.readStoredCustomFeeds('alice'), null);
  assert.equal(screen.getByRole('navigation', { name: 'Feeds' }).textContent, '');
});

test('an old committed write cannot restore storage after the same account signs in again', async () => {
  const view = render(tree('alice'));
  const current = values.at(-1);
  assert.ok(current);
  const change = current.updateFeed('physics01', physics[0]);
  view.rerender(tree(null));
  app.storage.clearUserScopedStorage('alice');
  view.rerender(tree('alice'));
  await act(async () => { app.store.writes[0](physics); await change; });
  assert.equal(app.storage.readStoredCustomFeeds('alice'), null);
  assert.equal(screen.getByRole('navigation', { name: 'Feeds' }).textContent, '');
});
