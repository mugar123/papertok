import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement, createRef } from 'react';
import { cleanup, render } from '@testing-library/react';
import { loadExplorerListFoot } from '../../../tests/dom/component-modules.ts';

let app: Awaited<ReturnType<typeof loadExplorerListFoot>>;
before(async () => {
  app = await loadExplorerListFoot();
});
after(async () => app.close());
afterEach(cleanup);

for (const [list, shape] of [['papers', '.list-row'], ['authors', '.ee-author-card']] as const) {
  test(`while the next page of ${list} loads, the foot is skeleton ${shape} rows hidden from screen readers, with no illustration`, () => {
    const ref = createRef<HTMLDivElement>();
    const { container } = render(createElement(app.ExplorerListFoot, { list, loading: true, ref }));
    assert.ok(ref.current, 'the foot is the element the observer watches');
    const rows = ref.current.querySelectorAll(`${shape}.ex-skel-row`);
    assert.ok(rows.length > 0, 'skeleton rows shaped like the list stand where the next rows will mount');
    for (const row of rows) assert.equal(row.getAttribute('aria-hidden'), 'true');
    assert.equal(container.querySelector('svg'), null, 'Petri no longer stands at the foot');
    assert.equal(ref.current.textContent, '', 'the foot says nothing of its own; the list status speaks for it');
  });
}

test('rows drawn with the page keep their turn in its light when the header lands, and rows drawn later have their own', () => {
  const inPageLight = (container: HTMLElement) => [...container.querySelectorAll('.ex-skel-row')].map(row => row.hasAttribute('data-opening'));
  const { container, rerender, unmount } = render(createElement(app.ExplorerSkeletonRows, { opening: true }));
  const drawn = [...container.children];
  rerender(createElement(app.ExplorerSkeletonRows));
  assert.deepEqual([...container.children], drawn);
  assert.deepEqual(inPageLight(container), [true, true, true, true, true]);
  unmount();
  assert.deepEqual(inPageLight(render(createElement(app.ExplorerSkeletonRows)).container), [false, false, false, false, false]);
});
