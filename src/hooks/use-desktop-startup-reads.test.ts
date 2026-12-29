import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { loadDesktopStartupReads } from '../../tests/dom/component-modules.ts';
import type { CustomFeed } from '../utils/custom-feeds.ts';

const uid = 'startup-reader';
const user = { uid, getIdToken: () => Promise.resolve('test-token') };
const physics: CustomFeed = { id: 'physics0001', name: 'Physics', order: 'newest', ingredients: [{ kind: 'category', id: 'quant-ph' }] };
const vision: CustomFeed = { id: 'vision00001', name: 'Vision', order: 'best', ingredients: [{ kind: 'category', id: 'cs.CV' }] };

let app: Awaited<ReturnType<typeof loadDesktopStartupReads>>;
const realFetch = globalThis.fetch;
let asked: string[] = [];
let answers: Array<(response: Response) => void> = [];
before(async () => { app = await loadDesktopStartupReads(); });
after(() => app.close());
beforeEach(() => {
  asked = [];
  answers = [];
  app.auth.currentUser = user;
  globalThis.fetch = (_url, init) => {
    const { categories } = JSON.parse(String(init?.body)) as { categories: string[] };
    asked.push(categories.join());
    return new Promise(resolve => { answers.push(resolve); });
  };
});
afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  app.pages.forgetCustomFeedPages();
});

const answer = (id: string, loading: Array<{ type: string; canonicalId: string }> = []) => act(async () => {
  answers.shift()!(Response.json({ papers: [{ id, title: id }], more: false, loading }));
  await Promise.resolve();
});
const cached = (feed: CustomFeed) => app.pages.customFeedPagesCache.get(app.pages.feedPagesKey(uid, feed))?.papers.map(paper => paper.id);

/** The shell on `path`, over the parts of the two contexts the startup reads use. */
function open(path = '/feed', initial: { ready?: boolean; interactionProfileLoaded?: boolean } = {}) {
  const state = { ready: true, interactionProfileLoaded: true, feeds: [physics, vision], loading: false, readLaterStatus: 'idle', laterReads: 0, ...initial };
  const ensureReadLater = () => { state.laterReads += 1; return Promise.resolve(); };
  const desktopNotes = {};
  const signals = { getPositiveExampleIds: () => [], getInterestRunSignals: () => ({ viewedIds: [] }) };
  const snapshots = new Map([true, false].map(ready => [ready, () => ({ ready, userId: uid })]));
  let go: (to: string) => void = () => {};
  function Shell() {
    const navigate = useNavigate();
    go = (to) => { void navigate(to); };
    app.useDesktopStartupReads();
    return null;
  }
  const tree = () => createElement(MemoryRouter, { initialEntries: [path] },
    createElement(app.AuthContext.Provider, { value: { user } },
      createElement(app.FeedContext.Provider, { value: {
        ...signals, desktopNotes, ensureReadLater, loading: state.loading, interactionProfileLoaded: state.interactionProfileLoaded, readLaterStatus: state.readLaterStatus,
        getRecommendationProfileSnapshot: snapshots.get(state.ready),
      } },
      createElement(app.CustomFeedsContext.Provider, { value: { feeds: state.feeds } }, createElement(Shell)))));
  const view = render(tree());
  return {
    state,
    set(change: Partial<typeof state>) { Object.assign(state, change); view.rerender(tree()); },
    go: (to: string) => act(() => { go(to); }),
  };
}

test('opening the app reads Read later and each custom feed without a visit, one feed at a time', async () => {
  const shell = open();
  assert.equal(shell.state.laterReads, 1);
  await waitFor(() => assert.deepEqual(asked, ['quant-ph']));
  await answer('qubits');
  await waitFor(() => assert.deepEqual(asked, ['quant-ph', 'cs.CV']));
  await answer('segmentation');
  await waitFor(() => assert.deepEqual(cached(vision), ['segmentation']));
  assert.deepEqual(cached(physics), ['qubits']);
  assert.equal(asked.length, 2);
});

test('feeds wait for the profile and for For you, skip the one on screen, and go on after a failure', async () => {
  const shell = open('/feeds/physics0001', { ready: false });
  await act(async () => {});
  assert.deepEqual(asked, []);
  // Too slow a profile counts as ready without the reader's likes.
  shell.set({ ready: true, interactionProfileLoaded: false });
  await act(async () => {});
  assert.deepEqual(asked, []);
  shell.set({ interactionProfileLoaded: true });
  await waitFor(() => assert.deepEqual(asked, ['cs.CV']));
  shell.set({ loading: true });
  shell.go('/feed');
  await act(async () => { answers.shift()!(new Response('{}', { status: 503 })); });
  await act(async () => {});
  assert.deepEqual(asked, ['cs.CV']);
  shell.set({ loading: false });
  await waitFor(() => assert.deepEqual(asked, ['cs.CV', 'quant-ph']));
  await answer('qubits');
  await waitFor(() => assert.deepEqual(cached(physics), ['qubits']));
  assert.equal(cached(vision), undefined);
  await act(async () => { window.dispatchEvent(new window.Event('online')); });
  await waitFor(() => assert.deepEqual(asked, ['cs.CV', 'quant-ph', 'cs.CV']));
  await answer('segmentation');
  await waitFor(() => assert.deepEqual(cached(vision), ['segmentation']));
});

test('a feed nobody opened is dropped after half an hour, and a visited one stays', async t => {
  const expiries: Array<() => void> = [];
  const realTimeout = window.setTimeout;
  t.mock.method(window, 'setTimeout', (run: () => void, ms?: number) => {
    if (ms !== 30 * 60_000) return realTimeout(run, ms);
    return expiries.push(run);
  });
  const shell = open();
  for (const id of ['qubits', 'segmentation']) {
    await waitFor(() => assert.equal(answers.length, 1));
    await answer(id);
  }
  await waitFor(() => assert.equal(expiries.length, 2));
  shell.go('/feeds/physics0001');
  shell.go('/feed');
  // Edited after its visit, it is another feed nobody has opened.
  const edited: CustomFeed = { ...physics, order: 'best' };
  shell.set({ feeds: [edited, vision] });
  await waitFor(() => assert.equal(answers.length, 1));
  await answer('entanglement');
  await waitFor(() => assert.equal(expiries.length, 3));
  assert.deepEqual(cached(edited), ['entanglement']);
  act(() => { expiries.forEach(expire => expire()); });
  assert.deepEqual(cached(physics), ['qubits']);
  assert.equal(cached(edited), undefined);
  assert.equal(cached(vision), undefined);
});

test('a feed whose follow is still being gathered is left to its visit', async () => {
  open();
  await waitFor(() => assert.equal(answers.length, 1));
  await answer('partial', [{ type: 'author', canonicalId: 'https://openalex.org/A1' }]);
  await waitFor(() => assert.deepEqual(asked, ['quant-ph', 'cs.CV']));
  assert.equal(cached(physics), undefined);
});

test('Read later is asked again when the network returns, until it has answered', () => {
  const shell = open();
  shell.set({ readLaterStatus: 'failed' });
  assert.equal(shell.state.laterReads, 1);
  act(() => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(shell.state.laterReads, 2);
  shell.set({ readLaterStatus: 'ready' });
  act(() => { window.dispatchEvent(new window.Event('online')); });
  assert.equal(shell.state.laterReads, 2);
  // A refresh the list asked for failed: its Try again stays, with no read of its own.
  shell.set({ readLaterStatus: 'failed' });
  assert.equal(shell.state.laterReads, 2);
});
