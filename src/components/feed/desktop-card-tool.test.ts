import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { startAppModules } from '../../../tests/dom/app-modules.ts';

for (const [label, width, whole] of [['cuts', 60, false], ['shows whole', 120, true]] as const) {
  test(`a label its button ${label} ${whole ? 'has no tooltip' : 'is whole in a tooltip'}`, async t => {
    const app = await startAppModules();
    t.after(async () => { cleanup(); await app.close(); });
    const { LabelTooltip } = await app.load<typeof import('./desktop-card-tool.tsx')>('/src/components/feed/desktop-card-tool');
    render(createElement(LabelTooltip, { label: 'Via the university library', children: createElement('button', { type: 'button' }, createElement('span', null, 'Via the univ')) }));
    const button = screen.getByRole('button');
    Object.defineProperties(button.firstElementChild!, { scrollWidth: { value: 100 }, clientWidth: { value: width } });
    act(() => button.focus());
    const tooltip = () => screen.queryByText('Via the university library');
    if (whole) {
      await act(() => new Promise<void>(resolve => { setTimeout(resolve, 100); }));
      assert.ok(!tooltip());
    } else await waitFor(() => assert.ok(tooltip()));
  });
}
