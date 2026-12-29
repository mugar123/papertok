import '../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { CustomFeedsContext, type CustomFeedsValue } from '../context/custom-feeds-context.ts';
import { usePageTransitionCustom } from './use-page-transition-custom.ts';

const unused = () => { throw new Error('Navigation must not mutate custom feeds'); };
const feeds: CustomFeedsValue = {
  feeds: [], status: 'ready', refreshRequest: null,
  createFeed: unused, updateFeed: unused, deleteFeed: unused, moveFeed: unused,
  openFeedEditor: unused, confirmDeleteFeed: unused, requestRefresh: unused, retry: unused,
};

function navigation(state: { pageMotion?: string }) {
  const results: ReturnType<typeof usePageTransitionCustom>[] = [];
  function ReadNavigation() {
    results.push(usePageTransitionCustom());
    return null;
  }
  renderToString(createElement(MemoryRouter, {
    initialEntries: [{ pathname: '/lists', state }],
  }, createElement(CustomFeedsContext.Provider, { value: feeds }, createElement(ReadNavigation))));
  return results[0];
}

test('returning to a list without motion still carries the history direction for scroll restoration', () => {
  assert.deepEqual(navigation({ pageMotion: 'still' }), {
    direction: 0, lateral: false, still: true, historyDirection: -1, overReader: false,
  });
});

test('returning to a list on the web keeps the history direction and regular motion', () => {
  assert.deepEqual(navigation({}), { direction: -1, lateral: false, historyDirection: -1, exploration: false, overReader: false });
});

test('a chat link covers the reader in either tab direction, but clicking a feed still slides laterally', t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const tabs: CustomFeedsValue = {
    ...feeds,
    feeds: ['first', 'second'].map(id => ({ id, name: id, order: 'best', ingredients: [{ kind: 'category', id: 'gr-qc' }] })),
  };
  const visits: ReturnType<typeof usePageTransitionCustom>[] = [];
  let go: ReturnType<typeof useNavigate> = unused;
  function Visit() {
    go = useNavigate();
    visits.push(usePageTransitionCustom());
    return null;
  }
  render(createElement(MemoryRouter, { initialEntries: ['/feeds/first'] },
    createElement(CustomFeedsContext.Provider, { value: tabs }, createElement(Visit))));
  for (const [id, tabDirection] of [['second', 1], ['first', -1]] as const) {
    const path = '/feeds/' + id;
    act(() => { void go(path, { state: { fromAgent: true, fromReader: true } }); });
    assert.deepEqual(visits.at(-1), { direction: 1, lateral: false, historyDirection: 1, exploration: true, overReader: true });
    act(() => { void go(-1); });
    assert.deepEqual(visits.at(-1), { direction: -1, lateral: false, historyDirection: -1, exploration: true, overReader: false });
    act(() => { void go(path); });
    assert.deepEqual(visits.at(-1), { direction: tabDirection, lateral: true, historyDirection: 1, exploration: false, overReader: false });
  }
});

test('every page a reader link opens moves like one opened from the feed, on the way in and on Back', t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => { cleanup(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const visits: ReturnType<typeof usePageTransitionCustom>[] = [];
  let go: ReturnType<typeof useNavigate> = unused;
  function Visit() {
    go = useNavigate();
    visits.push(usePageTransitionCustom());
    return null;
  }
  render(createElement(MemoryRouter, { initialEntries: ['/feed'] },
    createElement(CustomFeedsContext.Provider, { value: feeds }, createElement(Visit))));
  act(() => { void go('/explorer/author/A1'); });
  const opened = visits.at(-1);
  act(() => { void go(-1); });
  const left = visits.at(-1);
  assert.deepEqual([opened?.exploration, left?.exploration], [true, true]);
  for (const [path, state] of [
    ['/explorer/author/A1', { fromReader: true }],
    ['/paper/cited', { fromReader: true }],
    ['/search', { fromReader: true, focusSearch: true }],
    ['/lists/saved', { fromReader: true }],
  ] as const) {
    act(() => { void go(path, { state }); });
    assert.deepEqual(visits.at(-1), { ...opened, overReader: true }, `${path} opens with the feed's motion over the reader`);
    act(() => { void go(-1); });
    assert.deepEqual(visits.at(-1), left, `Back from ${path} has the feed's motion`);
  }
});
