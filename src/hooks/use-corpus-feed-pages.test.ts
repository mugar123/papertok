import '../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, useCallback } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Paper } from '../models/paper.ts';
import type { CustomFeedPages } from '../utils/custom-feed-pages.ts';
import { createSessionCache } from '../utils/session-cache.ts';
import { useCorpusFeedPages } from './use-corpus-feed-pages.ts';

const paper = (id: string): Paper => ({ id, title: id } as Paper);

test('loadMore clears a previous next-page failure as soon as the retry starts', async t => {
  t.after(cleanup);
  const caches = {
    pages: createSessionCache<CustomFeedPages>({ maxEntries: 4 }),
    runs: createSessionCache<number>({ maxEntries: 4 }),
  };
  let retryResolve!: (answer: { papers: Paper[]; hasMore: boolean }) => void;
  let pageOneAttempts = 0;
  const calls: Array<{ page: number; blocking: boolean }> = [];

  function Harness() {
    const runFor = useCallback((current: number | null, page: number) => (current !== null && page > 0 ? current : 1), []);
    const shown = useCallback((papers: Paper[]) => papers, []);
    const ask = useCallback((_run: number, page: number, options: { blocking: boolean }) => {
      calls.push({ page, blocking: options.blocking });
      if (page === 0) return Promise.resolve({ papers: [paper('p0')], hasMore: true });
      pageOneAttempts += 1;
      if (pageOneAttempts === 1) return Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'));
      return new Promise<{ papers: Paper[]; hasMore: boolean }>(resolve => { retryResolve = resolve; });
    }, []);
    const { papers, loading, error, loadMore, refresh } = useCorpusFeedPages({
      key: 'recent:test',
      ready: true,
      press: null,
      asksNothing: false,
      runFor,
      ask,
      shown,
      caches,
    });
    return createElement('div', null,
      createElement('output', { 'aria-label': 'state' }, JSON.stringify({
        ids: papers.map(item => item.id),
        loading,
        hasError: Boolean(error),
      })),
      createElement('button', { type: 'button', onClick: () => { loadMore(); } }, 'Load more'),
      createElement('button', { type: 'button', onClick: () => { refresh(); } }, 'Refresh'));
  }

  render(createElement(Harness));
  const readState = () => JSON.parse(screen.getByLabelText('state').textContent ?? '{}') as { ids: string[]; loading: boolean; hasError: boolean };
  await waitFor(() => assert.deepEqual(readState(), { ids: ['p0'], loading: false, hasError: false }));

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await waitFor(() => assert.deepEqual(readState(), { ids: ['p0'], loading: false, hasError: true }));

  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await waitFor(() => assert.deepEqual(readState(), { ids: ['p0'], loading: true, hasError: false }));

  await act(async () => { retryResolve({ papers: [paper('p1')], hasMore: false }); });
  await waitFor(() => assert.deepEqual(readState(), { ids: ['p0', 'p1'], loading: false, hasError: false }));

  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => assert.equal(calls.length, 4));
  assert.deepEqual(calls, [
    { page: 0, blocking: true },
    { page: 1, blocking: true },
    { page: 1, blocking: true },
    { page: 0, blocking: false },
  ]);
});
