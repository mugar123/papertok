import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement, useState } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { loadPaperOverlay } from '../../../tests/dom/component-modules.ts';

test('a paper in the Mac shell leaves the toolbar available, keeps its page while open, and restores it on Back', async t => {
  const { PaperOverlay, KeepPageContext, ToolbarSlotContext, close } = await loadPaperOverlay();
  t.after(async () => { cleanup(); await close(); });
  const keepEvents: boolean[] = [];

  function AuthorPage({ inShell }: { inShell: boolean }) {
    const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
    const [open, setOpen] = useState(false);
    return createElement(KeepPageContext.Provider, { value: (_holder: string, kept: boolean) => { keepEvents.push(kept); } },
      createElement(ToolbarSlotContext.Provider, { value: inShell ? toolbar : null },
        createElement('div', { ref: setToolbar }, createElement('button', null, 'Show sidebar')),
        createElement('div', { id: 'main-content' },
          createElement('div', { className: 'page-transition', style: { display: 'none' } }, 'Previous graph'),
          createElement('div', { className: 'page-transition' },
            createElement('button', { onClick: () => setOpen(true) }, 'Open publication'),
            createElement(PaperOverlay, { open, onClose: () => setOpen(false) })))));
  }

  const view = render(createElement(AuthorPage, { inShell: true }));
  const publication = screen.getByRole('button', { name: 'Open publication' });
  fireEvent.click(publication);
  const card = await screen.findByRole('dialog', { name: 'Publication details' });
  assert.equal(card.getAttribute('aria-modal'), 'false');
  assert.ok(!screen.getByText('Previous graph').inert);
  assert.equal(publication.parentElement?.inert, true);
  assert.deepEqual(keepEvents, [true]);
  assert.ok(screen.getByRole('button', { name: 'Show sidebar' }));
  fireEvent.click(within(card).getByRole('button', { name: 'Back' }));
  assert.equal(publication.parentElement?.inert, false);
  assert.deepEqual(keepEvents, [true, false]);

  keepEvents.length = 0;
  view.rerender(createElement(AuthorPage, { inShell: false }));
  fireEvent.click(screen.getByRole('button', { name: 'Open publication' }));
  await screen.findByRole('dialog', { name: 'Publication details' });
  assert.deepEqual(keepEvents, [], 'non-shell modal overlay must not retain the route');
});
