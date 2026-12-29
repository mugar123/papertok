import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadPdfZoomControls } from '../../../tests/dom/component-modules.ts';
import { createPdfZoom } from '../../hooks/use-pdf-zoom.ts';

test('the zoom control steps in and out, shows the size, fits the width from its figure and stops at the limits', async t => {
  const { PdfZoomControls, close } = await loadPdfZoomControls();
  t.after(async () => { cleanup(); window.localStorage.clear(); await close(); });
  const zoom = createPdfZoom('editor');
  render(createElement(PdfZoomControls, { zoom, compact: true }));
  const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
  const zoomOut = screen.getByRole('button', { name: 'Zoom out' });
  const figure = () => screen.getByRole('button', { name: /, fit to width$/ });
  const disabled = (button: HTMLElement) => button.getAttribute('aria-disabled') === 'true' || button.hasAttribute('disabled');
  assert.equal(figure().textContent, '100%');
  assert.equal(screen.getByRole('status').textContent, '', 'a control that appears says nothing');

  fireEvent.click(zoomIn);
  const once = figure().textContent;
  assert.match(once ?? '', /^\d+%$/);
  assert.ok(Number.parseInt(once ?? '', 10) > 100);
  await waitFor(() => assert.equal(screen.getByRole('status').textContent, `Zoom ${once}`), { timeout: 1000 });

  for (let press = 0; press < 20; press += 1) fireEvent.click(zoomIn);
  assert.equal(figure().textContent, '400%');
  assert.ok(disabled(zoomIn), 'zoom in stops at 400%');
  assert.ok(!disabled(zoomOut));
  assert.equal(screen.getByRole('status').textContent, `Zoom ${once}`, 'the size is said once it has settled');
  await waitFor(() => assert.equal(screen.getByRole('status').textContent, 'Zoom 400%'), { timeout: 1000 });

  fireEvent.click(figure());
  assert.equal(figure().textContent, '100%', 'its figure fits the width again');
  assert.equal(zoom.factor(), 1);

  for (let press = 0; press < 20; press += 1) fireEvent.click(zoomOut);
  assert.equal(figure().textContent, '50%');
  assert.ok(disabled(zoomOut), 'zoom out stops at 50%');
  assert.ok(!disabled(zoomIn));

  // A pinch on the pages moves the figure at every frame.
  act(() => { zoom.set(1.37); });
  assert.equal(figure().textContent, '137%');
});

test('the zoom control that goes with the focus in it hands the focus on, and leaves focus elsewhere alone', async t => {
  const { PdfZoomControls, close } = await loadPdfZoomControls();
  t.after(async () => { cleanup(); window.localStorage.clear(); await close(); });
  const zoom = createPdfZoom('reader');
  const Surface = ({ shown }: { shown: boolean }) => createElement('div', null,
    createElement('button', { type: 'button' }, 'PDF'),
    createElement('button', { type: 'button' }, 'Other'),
    shown && createElement(PdfZoomControls, { zoom, focusAfter: () => screen.getByRole('button', { name: 'PDF' }) }));
  const view = render(createElement(Surface, { shown: true }));

  screen.getByRole('button', { name: 'Zoom in' }).focus();
  view.rerender(createElement(Surface, { shown: false }));
  await waitFor(() => assert.ok(document.activeElement === screen.getByRole('button', { name: 'PDF' }), 'the focus goes to the control given'));

  view.rerender(createElement(Surface, { shown: true }));
  screen.getByRole('button', { name: 'Other' }).focus();
  view.rerender(createElement(Surface, { shown: false }));
  await Promise.resolve();
  assert.ok(document.activeElement === screen.getByRole('button', { name: 'Other' }), 'focus elsewhere stays');
});
