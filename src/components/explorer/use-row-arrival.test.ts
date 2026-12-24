import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { useRowArrival } from './use-row-arrival.ts';

afterEach(cleanup);

test('an arriving row is held at its first frame on its first render, then released once painted', async () => {
  const { result } = renderHook(() => useRowArrival(2, { color: 'red' }));
  assert.equal(result.current['data-arriving'], '');
  assert.equal(result.current['data-arrival-held'], '', 'the first render holds the arrival at its start');
  assert.deepEqual(result.current.style, { color: 'red', '--arrival-step': 2 });
  await waitFor(() => assert.equal(result.current['data-arrival-held'], undefined));
  assert.equal(result.current['data-arriving'], '', 'released, the row still arrives');
});

test('a row already shown is neither arriving nor held, and later steps do not make it arrive', () => {
  const { result, rerender } = renderHook(({ step }) => useRowArrival(step), { initialProps: { step: null as number | null } });
  assert.deepEqual(result.current, { style: undefined });
  rerender({ step: 0 });
  assert.deepEqual(result.current, { style: undefined });
});
