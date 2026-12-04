import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useOutlineActive } from './use-outline.ts';

test('tracks sections in both directions without measuring the whole paper, including missing headings', async () => {
  const scroll = document.createElement('div');
  document.body.append(scroll);
  Object.defineProperty(scroll, 'clientHeight', { value: 400 });
  scroll.getBoundingClientRect = () => new window.DOMRect(0, 0, 600, 400);
  let offset = 0;
  let measured = 0;
  const items = Array.from({ length: 512 }, (_, index) => {
    const heading = document.createElement('h2');
    heading.id = `section-${index}`;
    heading.getBoundingClientRect = () => {
      measured += 1;
      return new window.DOMRect(0, 200 + index * 500 - offset, 600, 30);
    };
    scroll.append(heading);
    return { target: heading.id, title: `Section ${index}`, depth: 0 };
  });
  const view = renderHook(() => useOutlineActive(items, scroll));
  const move = async (position: number, expected: number) => {
    offset = position;
    measured = 0;
    act(() => { scroll.dispatchEvent(new window.Event('scroll')); });
    await waitFor(() => assert.equal(view.result.current.active, expected));
  };
  try {
    await waitFor(() => assert.ok(measured > 0));
    await move(200, 0);
    assert.ok(measured < 20, `the first section required ${measured} heading measurements`);
    await move(128_100, 256);
    await move(300_000, 511);
    await move(0, -1);
    document.getElementById('section-256')?.remove();
    await move(128_100, 255);
    await move(129_000, 257);
  } finally {
    view.unmount();
    scroll.remove();
  }
});
