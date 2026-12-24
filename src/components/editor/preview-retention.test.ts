import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { loadLatexPreviewPages } from '../../../tests/dom/component-modules.ts';
import { pdfLayout } from '../../../tests/dom/pdf-layout.ts';

test('switching from PDF to Errors and back retains the drawn canvas and reading position', async t => {
  const layout = pdfLayout(t);
  const { LatexPreview, pdf, close } = await loadLatexPreviewPages();
  t.after(async () => { cleanup(); await close(); });
  pdf.reset();
  pdf.settings.pages = 1;
  const props = { view: 'pdf' as const, onViewChange() {}, building: false, file: null, errorsAt() {}, build: { pdfUrl: 'blob:build', success: true, log: 'Output written on main.pdf', errors: [], stale: false, buildId: 'b1' } };
  // Start at the intended width. A resize after mounting schedules a
  // second drawing even without a tab change, racing the last assertion.
  layout.resize(440);
  const view = render(createElement(LatexPreview, props));
  await waitFor(() => assert.equal(Boolean(view.container.querySelector('.pdf-page')), true));
  const page = view.container.querySelector('.pdf-page')!;
  layout.near(page);
  await waitFor(() => assert.equal(pdf.drawings.length, 1));
  await act(async () => { pdf.drawings[0].finish(); });
  await waitFor(() => assert.equal(pdf.texts.length, 1));
  await act(async () => { pdf.texts[0].finish(); });
  const canvas = view.container.querySelector('canvas');
  const scroller = view.container.querySelector('.pdf-pages');
  assert.ok(canvas);
  assert.ok(scroller);
  scroller.scrollTop = 137;
  view.rerender(createElement(LatexPreview, { ...props, view: 'log' }));
  assert.equal(view.container.querySelector('canvas') === canvas, true);
  assert.equal(canvas.closest('[role="tabpanel"]')?.hasAttribute('inert'), true);
  view.rerender(createElement(LatexPreview, props));
  assert.equal(view.container.querySelector('canvas') === canvas, true);
  assert.equal(scroller.scrollTop, 137);
  assert.equal(canvas.closest('[role="tabpanel"]')?.hasAttribute('inert'), false);
  assert.equal(pdf.drawings.length, 1, 'returning to PDF does not start another render');
});
