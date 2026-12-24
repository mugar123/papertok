import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement, type ComponentType, type Context, type PropsWithChildren } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { startAppModules } from '../../tests/dom/app-modules.ts';
import type { FollowEntity } from '../utils/following.ts';
import { getFollowingSignature, getFollowingUpdatesStorageKey } from '../utils/following-updates.ts';

test('a failed batch of forty journals keeps the last answer and gives a project its turn on retry', async t => {
  const sdk = import.meta.resolve('firebase/firestore');
  const store = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const doc = () => ({}), getDoc = async () => ({ exists: () => false });
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: store, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    await app.close();
    localStorage.clear();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  Object.assign(globalThis, { paperTokDesktop: {} });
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
  const { AuthContext, FollowingContext } = await app.load<Record<'AuthContext' | 'FollowingContext', Context<unknown>>>('/src/context/contexts');
  // Keep the DOM application's timer types out of the Node test project.
  const { FollowingUpdatesProvider, useFollowingUpdates } = await app.load<{
    FollowingUpdatesProvider: ComponentType<PropsWithChildren>;
    useFollowingUpdates: () => {
      refresh: () => Promise<void>;
      items: { id: string }[];
      lastUpdatedAt: string | null;
      meta: { checkedEntities: number; totalEntities: number; failedEntities: number };
      error: unknown;
      refreshing: boolean;
    };
  }>('/src/context/following-updates-context');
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
  const mount = () => renderHook(useFollowingUpdates, {
    wrapper: ({ children }: PropsWithChildren) => createElement(AuthContext, { value: { user } },
      createElement(FollowingContext, { value: { followedEntities, loading: false } },
        createElement(FollowingUpdatesProvider, {}, children))),
  });

  // A failure arriving after the provider left cannot consume the next turn.
  const former = mount();
  await waitFor(() => assert.equal(former.result.current.items.length, 1));
  let pending!: Promise<void>;
  act(() => { pending = former.result.current.refresh(); });
  former.unmount();
  await pending;
  assert.equal(localStorage.getItem(key), JSON.stringify(saved));
  journalRequests.length = 0;

  const { result } = mount();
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
