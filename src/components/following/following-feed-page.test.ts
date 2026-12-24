import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement, type ComponentType, type Context, type PropsWithChildren } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';

test('a local journal keeps its cards but cannot hide a failed account subscription when Following is empty', async t => {
  const sdk = import.meta.resolve('firebase/firestore');
  const stub = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const collection = () => ({});
    export let subscriptions = 0, fail;
    export const onSnapshot = (_, options, next, error) => {
      subscriptions++;
      fail = () => error({ code: 'unavailable' });
      next({ metadata: { fromCache: false }, docs: [], size: 0, docChanges: () => [] });
      return () => { fail = undefined; };
    };
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: stub, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const remote: { subscriptions: number; fail: () => void } = await import(stub);
  const app = await startAppModules();
  const worker = stubWorker();
  mockDesktop(() => null);
  t.after(async () => {
    cleanup();
    localStorage.clear();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    worker.stop();
    await app.close();
  });
  localStorage.setItem('papertok_journalFollows:reader', JSON.stringify({ S123: 'Botany' }));
  const { FollowingProvider } = await app.load<{ FollowingProvider: ComponentType<PropsWithChildren> }>('/src/context/following-context');
  const { default: FollowingFeedPage } = await app.load<{ default: ComponentType }>('/src/components/following/following-feed-page');
  const { CustomFeedsContext } = await app.load<{ CustomFeedsContext: Context<unknown> }>('/src/context/custom-feeds-context');
  const contexts = await app.load<Record<'AuthContext' | 'AnalyticsContext' | 'FeedContext' | 'FollowingUpdatesContext'
    | 'LanguageContext' | 'SimilarFeedContext', Context<unknown>>>('/src/context/contexts');
  const auth = { user: { uid: 'reader' }, followedAuthors: [] };
  const feed = {
    notInterestedIds: new Set(), likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(),
    interactionIdFor: (paper: Paper) => paper.id, trackViewTime: () => {},
  };
  const refresh = t.mock.fn(async () => {});
  const updates = { refresh, loading: false, refreshing: false, seenIds: new Set(), lastUpdatedAt: '2026-07-26T00:00:00Z' };
  const tree = (items: Paper[]) => createElement(MemoryRouter, { initialEntries: ['/following'] },
    createElement(contexts.AuthContext.Provider, { value: auth },
      createElement(contexts.AnalyticsContext.Provider, { value: { trackEvent: async () => true } },
        createElement(contexts.LanguageContext.Provider, { value: { language: 'en' } },
          createElement(CustomFeedsContext.Provider, { value: { feeds: [] } },
            createElement(contexts.SimilarFeedContext.Provider, { value: { openSimilar: () => {} } },
              createElement(contexts.FeedContext.Provider, { value: feed },
                createElement(FollowingProvider, {},
                  createElement(contexts.FollowingUpdatesContext.Provider, { value: { ...updates, items } },
                    createElement(FollowingFeedPage))))))))));

  const view = render(tree([]));
  assert.ok(screen.getByRole('button', { name: 'Check for updates' }));
  act(() => remote.fail());
  assert.ok(screen.getByRole('alert'));
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  assert.equal(remote.subscriptions, 2);
  assert.equal(refresh.mock.callCount(), 1);
  assert.ok(screen.getByRole('button', { name: 'Check for updates' }));

  view.rerender(tree([paperLegacyAdapter({
    id: 'W100', title: 'Plant study', abstract: 'A field report.', authors: ['Ada Example'], venueId: 'S123',
    _followedEntityMatches: [{ type: 'journal', canonicalId: 'S123', displayName: 'Botany' }],
  })]));
  const title = screen.getByText('Plant study');
  act(() => remote.fail());
  assert.equal(screen.getByText('Plant study'), title);
  assert.equal(screen.queryByRole('alert'), null);
});
