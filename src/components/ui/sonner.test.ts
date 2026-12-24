import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadNotificationDialog } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

let app: Awaited<ReturnType<typeof loadNotificationDialog>>;
before(async () => { app = await loadNotificationDialog(); });
after(async () => app.close());
afterEach(() => { cleanup(); toast.dismiss(); });

async function notifyInDialog() {
  const { Dialog, DialogContent, DialogTitle, ThemeContext, Toaster, toastError } = app;
  const changes: boolean[] = [];
  let presses = 0;
  render(createElement(ThemeContext.Provider, { value: { theme: 'light' } },
    createElement(Toaster),
    createElement(Dialog, { open: true, onOpenChange: open => { changes.push(open); } },
      createElement(DialogContent, null,
        createElement(DialogTitle, null, 'History'),
        createElement('button', { type: 'button', onClick: () => {
          toast.success('File saved');
          toastError('Could not restore this version', { action: { label: 'Retry', onClick: () => { presses++; } } });
        } }, 'Restore')))));
  const trigger = await screen.findByRole('button', { name: 'Restore' });
  trigger.focus();
  fireEvent.click(trigger);
  const notices = within(screen.getByRole('region', { name: /Notifications/ }));
  const retry = await notices.findByRole('button', { name: 'Retry' });
  return { notices, trigger, retry, changes, presses: () => presses };
}

test('Escape from notifications returns to the dialog without closing it', async () => {
  const { notices, trigger, changes } = await notifyInDialog();
  fireEvent.keyDown(trigger, { key: 't', code: 'KeyT', altKey: true });
  const stack = notices.getByRole('list');
  assert.ok(document.activeElement === stack);
  assert.equal(stack.getAttribute('data-x-position'), 'right');
  assert.equal(stack.getAttribute('data-y-position'), 'top');
  fireEvent.keyDown(stack, { key: 'Escape', code: 'Escape' });
  assert.deepEqual(changes, []);
  await waitFor(() => assert.ok(document.activeElement === trigger));
  await waitFor(() => assert.ok(!notices.queryByText('Could not restore this version')));
  assert.ok(notices.getByText('File saved'));
  fireEvent.keyDown(trigger, { key: 'Escape', code: 'Escape' });
  assert.deepEqual(changes, [false]);
});

test('Escape after Alt+T collapses a mixed stack and resumes the remaining notifications', async t => {
  const { notices, trigger, retry, changes } = await notifyInDialog();
  let expired = 0;
  toast.success('Export complete', { onAutoClose: () => { expired++; } });
  const item = (await notices.findByText('Export complete')).closest('li')!;
  const stack = notices.getByRole('list');
  fireEvent.keyDown(trigger, { key: 't', code: 'KeyT', altKey: true });
  assert.ok(document.activeElement === stack);
  assert.equal(item.dataset.expanded, 'true');
  retry.focus();
  assert.ok(document.activeElement === retry);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  act(() => { t.mock.timers.tick(10_000); });
  assert.equal(expired, 0);
  fireEvent.keyDown(retry, { key: 'Escape', code: 'Escape' });
  assert.ok(document.activeElement === trigger);
  assert.deepEqual(changes, []);
  const expanded = item.dataset.expanded;
  act(() => { t.mock.timers.tick(10_000); });
  assert.deepEqual({ expanded, expired }, { expanded: 'false', expired: 1 });
  act(() => { t.mock.timers.tick(1_000); }); // Let Sonner finish the exit animation.
  t.mock.timers.reset();
  await waitFor(() => assert.ok(!notices.queryByText('Could not restore this version')));
  assert.ok(!notices.queryByText('Export complete'));
  assert.ok(!notices.queryByText('File saved'));
});

test('pressing a notification action keeps the dialog that raised it open', async () => {
  const { retry, changes, presses } = await notifyInDialog();
  retry.setPointerCapture = () => {}; // jsdom has no pointer capture for Sonner's swipe gesture.
  fireEvent.pointerDown(retry, { button: 0, pointerType: 'mouse' });
  fireEvent.mouseDown(retry, { button: 0 });
  retry.focus();
  fireEvent.pointerUp(retry, { button: 0, pointerType: 'mouse' });
  fireEvent.mouseUp(retry, { button: 0 });
  fireEvent.click(retry, { detail: 1 });
  assert.equal(presses(), 1);
  assert.deepEqual(changes, []);
});

test('a desktop notification returns focus as its action starts leaving, before the next paint', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const { trigger, retry, changes } = await notifyInDialog();
  const item = retry.closest('li')!;
  retry.focus();
  assert.ok(document.activeElement === retry);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await act(async () => { fireEvent.click(retry); });
    assert.ok(item.isConnected);
    assert.equal(item.dataset.removed, 'true');
    assert.ok(document.activeElement === trigger);
    assert.deepEqual(changes, []);
  } finally {
    t.mock.timers.reset();
  }
});
