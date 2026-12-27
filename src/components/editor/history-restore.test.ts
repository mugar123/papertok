import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadHistoryDialog } from '../../../tests/dom/component-modules.ts';

for (const outcome of ['success', 'failure']) test(`reopening history during a restore keeps the lock and discards the previous visit’s ${outcome} notice`, async t => {
  const { HistoryDialog, close } = await loadHistoryDialog();
  t.after(async () => { cleanup(); await close(); });
  let finish: (() => void) | undefined;
  let calls = 0;
  let reads = 0;
  const load = async () => {
    reads++;
    return { versions: [{ id: 'old', createdAt: '2026-12-01T10:00:00Z', reason: 'saved', files: [], totalBytes: 0, initial: true, current: false }], retention: { recentLimit: 20, byteLimit: 1000000 } };
  };
  const restore = async () => {
    calls++;
    await new Promise<void>(resolve => { finish = resolve; });
    if (outcome === 'failure') throw new Error('The previous restore failed.');
  };
  const dialog = (open: boolean) => createElement(HistoryDialog, { open, load, restore, onOpenChange() {}, blocked: null });
  const view = render(dialog(true));
  fireEvent.click(await screen.findByRole('button', { name: /^Restore / }));
  assert.equal(calls, 1);
  view.rerender(dialog(false));
  view.rerender(dialog(true));
  const action = await screen.findByRole('button', { name: /^Restore / });
  fireEvent.click(action);
  assert.equal(calls, 1, 'the original restore still owns the project');
  await act(async () => { finish?.(); });
  await waitFor(() => assert.ok(!action.hasAttribute('disabled') && action.getAttribute('aria-disabled') !== 'true'));
  assert.ok(!screen.queryByRole('alert'), 'the failure belongs to the previous visit');
  assert.ok(!screen.queryByText(/^Restored the version/), 'the success belongs to the previous visit');
  if (outcome === 'success') assert.equal(reads, 3, 'the new visit reloads the restored versions');
});
