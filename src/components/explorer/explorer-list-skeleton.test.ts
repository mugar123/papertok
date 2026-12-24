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
