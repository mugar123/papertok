import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { loadFeedProvider } from '../../tests/dom/component-modules.ts';
import { renderFeed } from '../../tests/dom/render-feed.ts';
import type { LibraryPreview } from '../services/interaction-profile-store.ts';
import { createEmptyInteractionProfile } from '../utils/interaction-profile.ts';

test('Read later finishes across a renewed sign-in and keeps the complete result on reopening', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const { FeedProvider, useFeed, contexts, firebase, close } = await loadFeedProvider();
  t.after(async () => {
    cleanup();
    await close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const { auth } = firebase;
  const user = { uid: 'library-reader', getIdToken: () => Promise.resolve('test-token') };
  auth.currentUser = user;
  const { result } = renderHook(useFeed, {
    wrapper: ({ children }: PropsWithChildren) => createElement(contexts.AuthContext.Provider, {
      value: { user, userPreferences: [], addedPreferences: [], deselectedPreferences: [], followedAuthors: [] },
    }, createElement(contexts.FollowingContext.Provider, { value: { followedEntities: [], loading: false } },
      createElement(contexts.AnalyticsContext.Provider, { value: {} },
        createElement(FeedProvider, { feedRouteActive: false }, children)))),
  });
  const notes = result.current.desktopNotes;
  assert.ok(notes);
  const records = ['first', 'last'].map(id => ({ id, data: { readLater: true, paperTitle: `The ${id} paper` } }));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const read = t.mock.method(notes, 'loadReadLater', async (preview?: LibraryPreview) => {
    preview?.onBatch(records.slice(0, 1));
    await pending;
    return { records, fromCache: false };
  });
  let loading!: Promise<void>;
  act(() => { loading = result.current.ensureReadLater(); });
  assert.equal(result.current.readLaterStatus, 'loading');
  assert.equal(result.current.personalLibrary.first?.readLater, true);
  auth.currentUser = { ...user };
  await act(async () => {
    release();
    await loading;
  });
  assert.equal(result.current.readLaterStatus, 'ready');
  assert.equal(result.current.personalLibrary.last?.readLater, true);
  await act(() => result.current.ensureReadLater());
  assert.equal(read.mock.callCount(), 1);

  // Past the 30 seconds it is asked again, and the complete answer stands meanwhile.
  const later = performance.now() + 31_000;
  t.mock.method(performance, 'now', () => later);
  let answer!: (result: { records: typeof records; fromCache: boolean }) => void;
  read.mock.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  let refreshing!: Promise<void>;
  act(() => { refreshing = result.current.ensureReadLater(); });
  assert.equal(read.mock.callCount(), 2);
  assert.equal(result.current.readLaterStatus, 'ready');
  await act(async () => {
    answer({ records: records.slice(0, 1), fromCache: false });
    await refreshing;
  });
  assert.equal(result.current.readLaterStatus, 'ready');
  assert.equal(result.current.personalLibrary.last?.readLater, false);
  // This account's profile could not be read: the feed may start, without the reader's marks.
  assert.equal(result.current.savedMarksPending, false);
  assert.equal(result.current.interactionProfileLoaded, false);
});

test('a late profile preserves Read later pages after a failure and allows a full retry', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  let releaseProfile!: () => void;
  const pending = new Promise<void>(resolve => { releaseProfile = resolve; });
  const view = await renderFeed({ profile: async () => {
    await pending;
    return { status: 'loaded', profile: createEmptyInteractionProfile(), reads: 1, rebuilt: false, truncated: false, drift: null };
  } });
  t.after(async () => {
    await view.stop();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  view.showFeed(false);
  type Library = Pick<ReturnType<Awaited<ReturnType<typeof loadFeedProvider>>['useFeed']>,
    'desktopNotes' | 'readLaterStatus' | 'personalLibrary' | 'ensureReadLater' | 'interactionProfileLoaded'>;
  const feed = () => view.feed() as ReturnType<typeof view.feed> & Library;
  const marked = () => Object.values(feed().personalLibrary).filter(row => row.readLater).length;
  const notes = feed().desktopNotes;
  assert.ok(notes);
  const first = Array.from({ length: 200 }, (_, index) => ({
    id: 'queued-' + index, data: { readLater: true, paperTitle: 'Study ' + index },
  }));
  const last = { id: 'last', data: { readLater: true, paperTitle: 'Last paper' } };
  let attempts = 0;
  t.mock.method(notes, 'loadReadLater', async (preview?: LibraryPreview) => {
    preview?.onBatch(first);
    if (++attempts === 1) throw new Error('Second page unavailable');
    return { records: [...first, last], fromCache: false };
  });
  await act(() => feed().ensureReadLater());
  assert.equal(feed().readLaterStatus, 'failed');
  assert.equal(marked(), first.length);
  assert.equal(feed().savedMarksPending, true);
  await act(async () => { releaseProfile(); });
  assert.equal(feed().savedMarksPending, false);
  assert.equal(feed().interactionProfileLoaded, true);
  assert.equal(feed().readLaterStatus, 'failed');
  assert.equal(marked(), first.length);
  await act(() => feed().ensureReadLater());
  assert.equal(attempts, 2);
  assert.equal(feed().readLaterStatus, 'ready');
  assert.equal(marked(), first.length + 1);
  assert.equal(feed().personalLibrary.last?.readLater, true);
});
