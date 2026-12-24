import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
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

test('a row that has arrived drops its mark, so moving it does not start its animation again', t => {
  class RunningAnimation {}
  const original = globalThis.CSSAnimation;
  t.after(() => { Object.assign(globalThis, { CSSAnimation: original }); });
  Object.assign(globalThis, { CSSAnimation: RunningAnimation });
  function Row() {
    return createElement('div', { ...useRowArrival<Record<string, unknown>>(0), 'data-testid': 'row' }, createElement('span'));
  }
  // The name jsdom gives React for the event.
  const finish = (element: Element) => fireEvent(element, new window.Event('webkitAnimationEnd', { bubbles: true }));
  const { getByTestId } = render(createElement(Row));
  const row = getByTestId('row');
  let running = [new RunningAnimation()];
  Object.assign(row, { getAnimations: () => running });
  finish(row);
  assert.equal(row.hasAttribute('data-arriving'), true, 'the longer of its two animations still runs');
  running = [];
  finish(row.firstElementChild!);
  assert.equal(row.hasAttribute('data-arriving'), true, 'something inside the row finished, not the row');
  finish(row);
  assert.equal(row.hasAttribute('data-arriving'), false);
});
