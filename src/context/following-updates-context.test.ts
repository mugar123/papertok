import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { createElement, type ComponentType, type Context, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { startAppModules } from '../../tests/dom/app-modules.ts';
import type { FollowEntity } from '../utils/following.ts';
import { getFollowingSignature, getFollowingUpdatesStorageKey } from '../utils/following-updates.ts';

async function loadUpdates(t: TestContext) {
  const sdk = import.meta.resolve('firebase/firestore');
  const store = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const db = { read: async () => undefined, writes: [], fromCache: false, writeFailure: null };
    export const doc = (_, collection, uid) => uid;
    export const getDoc = async uid => {
      const seenIds = await db.read(uid);
      return { exists: () => !!seenIds, data: () => ({ seenIds }), metadata: { fromCache: db.fromCache } };
    };
    export const setDoc = async (uid, { seenIds }) => {
      db.writes.push({ uid, seenIds });
      if (db.writeFailure === 'rejected') throw new Error('offline');
      if (db.writeFailure === 'stalled') return new Promise(() => {});
    };
  `) + '#' + encodeURIComponent(t.name);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: store, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { db }: { db: {
    read: (uid: string) => Promise<string[] | undefined>;
    fromCache: boolean;
    writeFailure: 'rejected' | 'stalled' | null;
    writes: { uid: string; seenIds: string[] }[];
  } } = await import(store);
  const app = await startAppModules();
  const { auth } = await app.firebase();
  t.after(async () => {
    cleanup();
    await app.close();
    localStorage.clear();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  Object.assign(globalThis, { paperTokDesktop: {} });
  const { AuthContext, FollowingContext } = await app.load<Record<'AuthContext' | 'FollowingContext', Context<unknown>>>('/src/context/contexts');
  // Keep the DOM application's timer types out of the Node test project.
  const { FollowingUpdatesProvider, useFollowingUpdates } = await app.load<{
    FollowingUpdatesProvider: ComponentType<PropsWithChildren>;
    useFollowingUpdates: () => {
      refresh: () => Promise<void>;
      markSeen: (id: string) => void;
      seenIds: Set<string>;
      items: { id: string }[];
      lastUpdatedAt: string | null;
      meta: { checkedEntities: number; totalEntities: number; failedEntities: number };
      error: unknown;
      refreshing: boolean;
    };
  }>('/src/context/following-updates-context');
  const follows: { followedEntities: FollowEntity[]; loading: boolean } = { followedEntities: [], loading: true };
  function render(user: { uid: string }) {
    auth.currentUser = { get uid() { return user.uid; }, getIdToken: async () => 'test' };
    return renderHook(useFollowingUpdates, {
      wrapper: ({ children }: PropsWithChildren) => createElement(AuthContext, { value: { user } },
        createElement(FollowingContext, { value: { ...follows } },
          createElement(FollowingUpdatesProvider, {}, children))),
    });
  }
  function pendingRead() {
    let answer!: (ids: string[]) => void;
    const pending = new Promise<string[]>(resolve => { answer = resolve; });
    db.read = () => pending;
    return answer;
  }
  return { app, db, render, follows, pendingRead };
}

test('following a journal keeps seen marks restored from another device', async t => {
  const { db, render, follows, pendingRead } = await loadUpdates(t);
  const user = { uid: 'reader' };
  const key = getFollowingUpdatesStorageKey(user.uid);
  const journal: FollowEntity = { type: 'journal', canonicalId: 'S1', displayName: 'Botany' };
  localStorage.setItem(key, JSON.stringify({
    seenIds: ['local'], signature: getFollowingSignature([journal]),
    items: [{ id: 'W1', _followedEntityMatches: [journal] }],
  }));
  const answer = pendingRead();
  const { result, rerender } = render(user);
  await waitFor(() => assert.ok(result.current.seenIds.has('local')));
  await act(async () => { answer(['remote']); });
  assert.ok(result.current.seenIds.has('remote'));
  follows.followedEntities = [journal];
  rerender();
  await waitFor(() => assert.equal(result.current.items[0]?.id, 'W1'));
  assert.ok(result.current.seenIds.has('remote'));
  await act(async () => result.current.markSeen('next'));
  window.dispatchEvent(new window.Event('pagehide'));
  await waitFor(() => assert.equal(db.writes.length, 1));
  assert.equal(db.writes[0].uid, user.uid);
  assert.deepEqual(db.writes[0].seenIds.toSorted(), ['local', 'next', 'remote']);
  assert.deepEqual(JSON.parse(localStorage.getItem(key)!).seenIds.toSorted(), ['local', 'next', 'remote']);
});

test('a mark on the first render survives the local restore and the account read', async t => {
  const { db, render, pendingRead } = await loadUpdates(t);
  const user = { uid: 'immediate' };
  const key = getFollowingUpdatesStorageKey(user.uid);
  localStorage.setItem(key, JSON.stringify({ seenIds: ['local'] }));
  const answer = pendingRead();
  const { result } = render(user);
  await act(async () => result.current.markSeen('new'));
  await waitFor(() => assert.ok(result.current.seenIds.has('local')));
  await act(async () => { answer(['remote']); });
  window.dispatchEvent(new window.Event('pagehide'));
  await waitFor(() => assert.equal(db.writes.length, 1));
  assert.deepEqual(db.writes[0].seenIds, ['local', 'remote', 'new']);
});

test('a follow change during the account read cannot replace remote marks with local ones', async t => {
  const { db, render, follows, pendingRead } = await loadUpdates(t);
  const user = { uid: 'new-session' };
  const key = getFollowingUpdatesStorageKey(user.uid);
  localStorage.setItem(key, JSON.stringify({ seenIds: ['local'] }));
  const answer = pendingRead();
  const { result, rerender } = render(user);
  await waitFor(() => assert.ok(result.current.seenIds.has('local')));
  follows.followedEntities = [{ type: 'author', canonicalId: 'A1', displayName: 'Ada' }];
  rerender();
  await act(async () => result.current.markSeen('recent'));
  window.dispatchEvent(new window.Event('pagehide'));
  assert.deepEqual(JSON.parse(localStorage.getItem(key)!).seenIds, ['local', 'recent']);
  assert.equal(db.writes.length, 0);
  await act(async () => { answer(['remote']); });
  await waitFor(() => assert.equal(db.writes.length, 1));
  assert.deepEqual(db.writes[0].seenIds.toSorted(), ['local', 'recent', 'remote']);
  assert.deepEqual([...result.current.seenIds].sort(), ['local', 'recent', 'remote']);
});

test('a card seen during a full account read stays among the 500 marks Firestore accepts', async t => {
  const { db, render, pendingRead } = await loadUpdates(t);
  const answer = pendingRead();
  const user = { uid: 'full' };
  const key = getFollowingUpdatesStorageKey(user.uid);
  localStorage.setItem(key, JSON.stringify({ seenIds: ['old'] }));
  const { result } = render(user);
  await waitFor(() => assert.ok(result.current.seenIds.has('old')));
  await act(async () => result.current.markSeen('newest'));
  const remote = Array.from({ length: 500 }, (_, i) => 'paper-' + i);
  await act(async () => { answer(remote); });
  window.dispatchEvent(new window.Event('pagehide'));
  await waitFor(() => assert.equal(db.writes.length, 1));
  assert.deepEqual(db.writes[0].seenIds, [...remote.slice(1), 'newest']);
});

test('a failed account read leaves local marks intact and the next mark can retry', async t => {
  const { db, render } = await loadUpdates(t);
  const user = { uid: 'offline' };
  const key = getFollowingUpdatesStorageKey(user.uid);
  t.mock.method(console, 'warn', () => {});
  db.read = async () => { throw new Error('offline'); };
  localStorage.setItem(key, JSON.stringify({ seenIds: ['old'] }));
  const { result } = render(user);
  await waitFor(() => assert.ok(result.current.seenIds.has('old')));
  await act(async () => result.current.markSeen('first'));
  await act(async () => { window.dispatchEvent(new window.Event('pagehide')); });
  assert.equal(db.writes.length, 0);
  assert.deepEqual(JSON.parse(localStorage.getItem(key)!).seenIds, ['old', 'first']);
  const remote = Array.from({ length: 500 }, (_, i) => 'other-device-' + i);
  db.read = async () => remote;
  await act(async () => result.current.markSeen('second'));
  window.dispatchEvent(new window.Event('pagehide'));
  await waitFor(() => assert.equal(db.writes.length, 1));
  assert.deepEqual(db.writes[0].seenIds, [...remote.slice(2), 'first', 'second']);
});

test('a reload after a stalled read uploads only the pending marks without another swipe', async t => {
  const { db, render, pendingRead } = await loadUpdates(t);
  const user = { uid: 'reloading' };
  const key = getFollowingUpdatesStorageKey(user.uid);
  const remote = Array.from({ length: 500 }, (_, i) => 'other-device-' + i);
  localStorage.setItem(key, JSON.stringify({ seenIds: remote }));
  const stale = pendingRead();
  const first = render(user);
  await waitFor(() => assert.ok(first.result.current.seenIds.has('other-device-0')));
  await act(async () => first.result.current.markSeen('offline'));
  first.unmount();
  assert.deepEqual(db.writes, []);

  db.read = async () => remote;
  const second = render(user);
  const expected = [...remote.slice(1), 'offline'];
  await waitFor(() => assert.equal(db.writes.length, 1));
  assert.deepEqual(db.writes[0], { uid: user.uid, seenIds: expected });
  await act(async () => { stale(['stale']); });
  second.unmount();

  db.read = async () => expected;
  const third = render(user);
  await waitFor(() => assert.ok(third.result.current.seenIds.has('other-device-499')));
  third.unmount();
  assert.equal(db.writes.length, 1);
});

for (const failure of ['rejected', 'stalled'] as const) {
  test(`a ${failure} upload during recovery keeps the mark for the next visit`, async t => {
    const { db, render, pendingRead } = await loadUpdates(t);
    const user = { uid: 'interrupted-upload' };
    localStorage.setItem(getFollowingUpdatesStorageKey(user.uid), JSON.stringify({ seenIds: ['remote'] }));
    t.mock.method(console, 'warn', () => {});
    const answer = pendingRead();
    const first = render(user);
    await waitFor(() => assert.ok(first.result.current.seenIds.has('remote')));
    await act(async () => first.result.current.markSeen('offline'));
    window.dispatchEvent(new window.Event('pagehide'));
    db.writeFailure = failure;
    await act(async () => { answer(['remote']); });
    await waitFor(() => assert.equal(db.writes.length, 1));
    first.unmount();
    db.writeFailure = null;
    db.read = async () => ['remote', 'newer'];
    const second = render(user);
    await waitFor(() => assert.ok(second.result.current.seenIds.has('newer')));
    assert.deepEqual(db.writes[1], { uid: user.uid, seenIds: ['remote', 'newer', 'offline'] });
  });
}

test('a second rejected write keeps both new marks across a reload of a full account', async t => {
  const { db, render, pendingRead } = await loadUpdates(t);
  t.mock.method(console, 'warn', () => {});
  const user = { uid: 'offline' };
  const remote = Array.from({ length: 500 }, (_, i) => 'other-device-' + i);
  const answer = pendingRead();
  const first = render(user);
  db.writeFailure = 'rejected';
  await act(async () => first.result.current.markSeen('first'));
  window.dispatchEvent(new window.Event('pagehide'));
  await act(async () => { answer(remote); });
  await waitFor(() => assert.equal(db.writes.length, 1));
  await act(async () => first.result.current.markSeen('second'));
  await act(async () => { window.dispatchEvent(new window.Event('pagehide')); });
  assert.equal(db.writes.length, 2);
  first.unmount();

  db.writeFailure = null;
  db.read = async () => remote;
  const second = render(user);
  await waitFor(() => assert.ok(second.result.current.seenIds.has(remote[0])));
  assert.deepEqual(db.writes[2], { uid: user.uid, seenIds: [...remote.slice(2), 'first', 'second'] });
});

test('a rejected write after a successful save retries only the new mark on the next visit', async t => {
  const { db, render } = await loadUpdates(t);
  t.mock.method(console, 'warn', () => {});
  const user = { uid: 'interrupted-save' };
  db.read = async () => ['start'];
  const first = render(user);
  await waitFor(() => assert.ok(first.result.current.seenIds.has('start')));
  await act(async () => first.result.current.markSeen('confirmed'));
  await act(async () => { window.dispatchEvent(new window.Event('pagehide')); });
  assert.deepEqual(db.writes[0].seenIds, ['start', 'confirmed']);
  db.writeFailure = 'rejected';
  await act(async () => first.result.current.markSeen('offline'));
  await act(async () => { window.dispatchEvent(new window.Event('pagehide')); });
  first.unmount();

  const remote = Array.from({ length: 500 }, (_, i) => 'newer-' + i);
  db.writeFailure = null;
  db.read = async () => remote;
  const second = render(user);
  await waitFor(() => assert.ok(second.result.current.seenIds.has(remote[0])));
  assert.deepEqual(db.writes[2], { uid: user.uid, seenIds: [...remote.slice(1), 'offline'] });
});

test('teardown after sign-out cannot restore the cleared account cache or save the last card', async t => {
  const { app, db, render } = await loadUpdates(t);
  const { auth } = await app.firebase();
  const user = { uid: 'leaving' };
  const key = getFollowingUpdatesStorageKey(user.uid);
  db.read = async () => ['remote'];
  const { result, unmount } = render(user);
  await waitFor(() => assert.ok(result.current.seenIds.has('remote')));
  await act(async () => result.current.markSeen('last'));
  auth.currentUser = null;
  localStorage.removeItem(key);
  unmount();
  assert.equal(localStorage.getItem(key), null);
  assert.deepEqual(db.writes, []);
});

test('a previous account’s late read cannot add seen marks to the next account', async t => {
  const { db, render } = await loadUpdates(t);
  const user = { uid: 'first' };
  let first!: (ids: string[]) => void;
  db.read = uid => uid === 'first' ? new Promise(resolve => { first = resolve; }) : Promise.resolve(['second-only']);
  localStorage.setItem(getFollowingUpdatesStorageKey(user.uid), JSON.stringify({ seenIds: ['first-only'] }));
  const { result, rerender } = render(user);
  await waitFor(() => assert.ok(result.current.seenIds.has('first-only')));
  const markForFirst = result.current.markSeen;
  user.uid = 'second';
  rerender();
  await waitFor(() => assert.ok(result.current.seenIds.has('second-only')));
  await act(async () => { first(['stale']); markForFirst('old-card'); });
  assert.deepEqual([...result.current.seenIds], ['second-only']);
  await act(async () => { result.current.markSeen('genuine'); markForFirst('stale-a'); });
  await act(async () => { markForFirst('stale-b'); result.current.markSeen('other'); });
  window.dispatchEvent(new window.Event('pagehide'));
  assert.deepEqual(db.writes, [{ uid: 'second', seenIds: ['second-only', 'genuine', 'other'] }]);
});

test('a stalled first read cannot hold a pending seen mark forever', async t => {
  const { db, render, pendingRead } = await loadUpdates(t);
  const old = pendingRead();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { result } = render({ uid: 'stalled' });
  await act(async () => { t.mock.timers.tick(0); result.current.markSeen('first'); });
  window.dispatchEvent(new window.Event('pagehide'));
  assert.deepEqual(db.writes, []);
  db.read = async () => ['restored'];
  await act(async () => { t.mock.timers.tick(10_000); });
  await act(async () => { old(['stale']); });
  assert.deepEqual(db.writes, [{ uid: 'stalled', seenIds: ['restored', 'first'] }]);
  assert.deepEqual([...result.current.seenIds], ['restored', 'first']);
});

test('a cached absence cannot authorize replacing the account marks when the connection returns', async t => {
  const { db, render } = await loadUpdates(t);
  db.fromCache = true;
  const { result } = render({ uid: 'reconnect' });
  await act(async () => result.current.markSeen('offline'));
  await act(async () => { window.dispatchEvent(new window.Event('pagehide')); });
  assert.deepEqual(db.writes, []);
  db.fromCache = false;
  db.read = async () => ['other-device'];
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  await waitFor(() => assert.deepEqual(db.writes, [{ uid: 'reconnect', seenIds: ['other-device', 'offline'] }]));
});

test('coming back online saves a pending mark even after the account read timed out', async t => {
  const { db, render, pendingRead } = await loadUpdates(t);
  pendingRead();
  t.mock.method(console, 'warn', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { result } = render({ uid: 'interrupted' });
  await act(async () => { t.mock.timers.tick(0); result.current.markSeen('local'); });
  // Let both the first read and the retry it schedules expire.
  await act(async () => { t.mock.timers.tick(10_000); });
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.deepEqual(db.writes, []);
  db.read = async () => ['other-device'];
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.deepEqual(db.writes, [{ uid: 'interrupted', seenIds: ['other-device', 'local'] }]);
});

test('a hidden tab flushes immediately and retries a failed write only once on reconnect', async t => {
  const { db, render } = await loadUpdates(t);
  t.mock.method(console, 'warn', () => {});
  db.read = async () => ['remote'];
  db.writeFailure = 'rejected';
  const { result } = render({ uid: 'hidden' });
  await waitFor(() => assert.ok(result.current.seenIds.has('remote')));
  await act(async () => result.current.markSeen('new'));
  t.mock.getter(document, 'visibilityState', () => 'hidden');
  await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
  const marks = { uid: 'hidden', seenIds: ['remote', 'new'] };
  assert.deepEqual(db.writes, [marks]);
  db.writeFailure = null;
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  assert.deepEqual(db.writes, [marks, marks]);
});

test('returning to an account ignores its earlier read and flushes the last mark on unmount', async t => {
  const { db, render, pendingRead } = await loadUpdates(t);
  const user = { uid: 'A' };
  const old = pendingRead();
  localStorage.setItem(getFollowingUpdatesStorageKey(user.uid), JSON.stringify({ seenIds: ['local'] }));
  const { result, rerender, unmount } = render(user);
  await waitFor(() => assert.ok(result.current.seenIds.has('local')));
  db.read = async uid => [uid];
  user.uid = 'B';
  rerender();
  await waitFor(() => assert.ok(result.current.seenIds.has('B')));
  user.uid = 'A';
  rerender();
  await waitFor(() => assert.ok(result.current.seenIds.has('A')));
  await act(async () => { old(['stale']); });
  assert.deepEqual([...result.current.seenIds], ['local', 'A']);
  await act(async () => result.current.markSeen('last'));
  unmount();
  await waitFor(() => assert.deepEqual(db.writes, [{ uid: 'A', seenIds: ['local', 'A', 'last'] }]));
});

test('a damaged local list cannot prevent the account marks from loading', async t => {
  const { db, render } = await loadUpdates(t);
  const user = { uid: 'damaged' };
  localStorage.setItem(getFollowingUpdatesStorageKey(user.uid), JSON.stringify({ seenIds: {} }));
  db.read = async () => ['remote'];
  const { result } = render(user);
  await waitFor(() => assert.deepEqual([...result.current.seenIds], ['remote']));
});

test('a failed batch of forty journals keeps the last answer and gives a project its turn on retry', async t => {
  const { app, render, follows } = await loadUpdates(t);
  const journalRequests: string[] = [];
  const projectRequests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    projectRequests.push(url.searchParams.get('relProjectCode') ?? url.pathname);
    return Response.json({ header: { numFound: 0 }, results: [] });
  });
  t.mock.method(console, 'error', () => {});
  const { openAlexClient } = await app.load<typeof import('../services/open-alex-client.ts')>('/src/services/open-alex-client');
  openAlexClient.fetchImpl = async url => {
    journalRequests.push(new URL(String(url)).searchParams.get('filter') ?? '');
    throw new TypeError('OpenAlex unavailable');
  };
  const user = { uid: 'rotation' };
  const journals = Array.from({ length: 40 }, (_, i): FollowEntity => ({
    type: 'journal', canonicalId: 'S' + (880000 + i), displayName: 'Journal ' + i,
  }));
  const project: FollowEntity = { type: 'project', canonicalId: '100010', displayName: 'Quantum leap' };
  const followedEntities = [project, ...journals];
  const key = getFollowingUpdatesStorageKey(user.uid);
  const saved = {
    signature: getFollowingSignature(followedEntities),
    savedAt: new Date(Date.now() - 60000).toISOString(),
    items: [{ id: 'W1', title: 'Known paper', published: new Date().toISOString(), _followedEntityMatches: [journals[0]] }],
    meta: { checkedEntities: 40, totalEntities: 41, failedEntities: 0 },
    seenIds: ['W2'],
  };
  localStorage.setItem(key, JSON.stringify(saved));
  follows.followedEntities = followedEntities;
  follows.loading = false;

  // A failure arriving after the provider left cannot consume the next turn.
  const former = render(user);
  await waitFor(() => assert.equal(former.result.current.items.length, 1));
  let pending!: Promise<void>;
  act(() => { pending = former.result.current.refresh(); });
  former.unmount();
  await pending;
  assert.equal(localStorage.getItem(key), JSON.stringify(saved));
  journalRequests.length = 0;

  const { result } = render(user);
  await waitFor(() => assert.equal(result.current.items.length, 1));
  const previous = result.current.items;
  await act(() => result.current.refresh());
  assert.equal(new Set(journalRequests).size, 40);
  assert.deepEqual(projectRequests, []);
  assert.equal(result.current.items, previous);
  assert.equal(result.current.lastUpdatedAt, saved.savedAt);
  assert.deepEqual(result.current.meta, saved.meta);
  assert.match(String(result.current.error), /All follows failed/);
  assert.equal(result.current.refreshing, false);
  const { nextOrder, ...unchanged } = JSON.parse(localStorage.getItem(key)!);
  assert.deepEqual(unchanged, saved);
  assert.equal(nextOrder[0], 'project:100010');

  await act(() => result.current.refresh());
  assert.deepEqual(projectRequests, ['100010']);
  assert.equal(result.current.error, null);
  assert.equal(result.current.meta.checkedEntities, 40);
  assert.equal(result.current.meta.failedEntities, 39);
  assert.deepEqual(result.current.items.map(paper => paper.id), ['W1']);
});
