import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { loadNotificationDialog } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { forgetFollowAttempts, toggleFollowWithNotice } from '../following/follow-refused-toast.ts';
import { confirmCopy, forgetAccountToasts } from './toast.ts';

let app: Awaited<ReturnType<typeof loadNotificationDialog>>;
before(async () => { app = await loadNotificationDialog(); });
after(async () => app.close());
afterEach(() => { cleanup(); toast.dismiss(); forgetFollowAttempts(); });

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

test('desktop Toaster keeps one fixed top-right offset, and the account reminders bottom right, across Explorer, Feed, Reader and dialog states', async t => {
  const { ThemeContext, Toaster } = app;
  mockDesktop(() => {});
  document.documentElement.dataset.platform = 'macos';
  document.documentElement.dataset.shell = 'sidebar';
  t.after(() => {
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.shell;
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const modules = await startAppModules();
  t.after(() => modules.close());
  const sheets = await Promise.all([
    '/src/styles/variables.css?inline',
    '/src/components/layout/desktop-sidebar.css?inline',
    '/src/components/ui/sonner.css?inline',
    '/src/components/feed/about-paper-dialog.css?inline',
    '/src/components/settings/following-settings-page.css?inline',
  ].map(path => modules.load<{ default: string }>(path)));
  const style = document.createElement('style');
  style.textContent = sheets.map(sheet => sheet.default).join('\n');
  document.head.append(style);
  t.after(() => style.remove());
  const views = [
    createElement('div', { className: 'explorer-container' }, createElement('div', { className: 'ehc-actions' })),
    createElement('div', { className: 'dpc' }),
    createElement('div', { className: 'public-paper-page--app' }, createElement('div', { className: 'dpc' })),
    createElement('div', { className: 'navbar-reader-slot' }, createElement('div', { className: 'pdf-topbar' })),
    createElement('div', { className: 'pdf-stage', 'data-covered': 'source' }),
    createElement('div', { className: 'pc-record', 'data-open': '' }),
    createElement('div', { className: 'following-dialog' }),
  ];
  const tree = (view: ReturnType<typeof createElement>) => createElement(
    ThemeContext.Provider, { value: { theme: 'dark' } },
    createElement(Toaster),
    view,
  );
  const rendered = render(tree(views[0]));
  const reminder = () => toast('Connect your ORCID iD', { position: 'bottom-right', className: 'pt-reminder', duration: Infinity, closeButton: true });
  act(() => { reminder(); });
  const region = within(screen.getByRole('region', { name: 'Notifications alt+T' }));
  await region.findByText('Connect your ORCID iD');
  // Sonner keeps the list of its default position mounted. Empty, it must not cover the controls under it.
  const [emptyTop, alone] = region.getAllByRole('list', { hidden: true });
  assert.equal(emptyTop.getAttribute('data-y-position'), 'top');
  assert.equal(emptyTop.childElementCount, 0);
  assert.equal(window.getComputedStyle(emptyTop).display, 'none');
  assert.equal(alone.getAttribute('data-y-position'), 'bottom');
  act(() => { toast.success('Unfollowed Gang Li'); });
  await region.findByText('Unfollowed Gang Li');
  assert.equal(screen.getAllByRole('region').length, 1);
  const stackAt = (y: string) => region.getAllByRole('list').find(list => list.getAttribute('data-y-position') === y)!;
  assert.ok(within(stackAt('top')).getByText('Unfollowed Gang Li'));
  assert.ok(within(stackAt('bottom')).getByText('Connect your ORCID iD'));
  const expectedTop = 'calc(max(var(--title-height), var(--inset-top)) + var(--space-2))';
  for (const view of views) {
    rendered.rerender(tree(view));
    const stack = stackAt('top');
    const computed = window.getComputedStyle(stack);
    assert.equal(stack.getAttribute('data-x-position'), 'right');
    assert.equal(stack.getAttribute('data-y-position'), 'top');
    assert.equal(stack.style.getPropertyValue('--offset-top'), expectedTop);
    assert.equal(stack.style.getPropertyValue('--mobile-offset-top'), expectedTop);
    assert.equal(stack.style.getPropertyValue('--offset-right'), 'var(--space-4)');
    assert.equal(computed.top, '48px');
    assert.notEqual(computed.display, 'none');
    const reminderStack = stackAt('bottom');
    const reminderComputed = window.getComputedStyle(reminderStack);
    assert.equal(reminderStack.getAttribute('data-x-position'), 'right');
    assert.equal(reminderStack.getAttribute('data-y-position'), 'bottom');
    assert.equal(reminderStack.style.getPropertyValue('--offset-bottom'), 'var(--space-4)');
    assert.equal(reminderStack.style.getPropertyValue('--mobile-offset-bottom'), 'var(--space-4)');
    assert.equal(reminderStack.style.getPropertyValue('--offset-right'), 'var(--space-4)');
    assert.equal(reminderComputed.top, 'auto');
    assert.equal(reminderComputed.bottom, '16px');
    assert.equal(reminderComputed.right, computed.right);
    assert.equal(reminderComputed.width, computed.width);
  }
});

test('web Toaster keeps one stack at the navbar top-right offset', async () => {
  const { ThemeContext, Toaster } = app;
  render(createElement(ThemeContext.Provider, { value: { theme: 'light' } }, createElement(Toaster)));
  act(() => { toast.success('Saved to Read later'); });
  const notices = within(screen.getByRole('region', { name: /Notifications/ }));
  await notices.findByText('Saved to Read later');
  assert.equal(screen.getAllByRole('region').length, 1);
  assert.equal(screen.getAllByRole('list').length, 1);
  const stack = notices.getByRole('list');
  assert.equal(stack.style.getPropertyValue('--offset-top'), 'calc(var(--nav-total) + var(--space-2))');
  assert.equal(stack.style.getPropertyValue('--mobile-offset-top'), 'calc(var(--nav-total) + var(--space-2))');
  assert.equal(stack.style.getPropertyValue('--offset-right'), 'var(--space-4)');
});

test('a dialog opened while a desktop reminder has focus keeps focus, and returns it to the control used before the reminders', async t => {
  const { Dialog, DialogContent, DialogTitle, ThemeContext, Toaster } = app;
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const tree = (open: boolean) => createElement(ThemeContext.Provider, { value: { theme: 'dark' } },
    createElement('button', { type: 'button' }, 'Refresh'),
    createElement(Toaster),
    createElement(Dialog, { open, onOpenChange: () => {} },
      createElement(DialogContent, null, createElement(DialogTitle, null, 'Search'), createElement('input', { 'aria-label': 'Search papers' }))));
  const view = render(tree(false));
  const page = screen.getByRole('button', { name: 'Refresh' });
  page.focus();
  act(() => {
    toast('Connect your ORCID iD', {
      position: 'bottom-right', className: 'pt-reminder', duration: Infinity, closeButton: true,
      action: { label: 'Open My profile', onClick: () => {} },
    });
  });
  const region = within(screen.getByRole('region', { name: /Notifications/ }));
  const action = await region.findByRole('button', { name: 'Open My profile' });
  assert.equal(action.closest('ol')?.getAttribute('data-y-position'), 'bottom');
  fireEvent.keyDown(page, { key: 't', code: 'KeyT', altKey: true });
  action.focus();
  assert.ok(document.activeElement === action);
  view.rerender(tree(true));
  const dialog = await screen.findByRole('dialog', { name: 'Search' });
  await waitFor(() => assert.ok(dialog.contains(document.activeElement), `focus on ${document.activeElement?.outerHTML.slice(0, 80)}`));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  assert.ok(dialog.contains(document.activeElement), `focus on ${document.activeElement?.outerHTML.slice(0, 80)}`);
  view.rerender(tree(false));
  await waitFor(() => assert.ok(document.activeElement === page, `focus on ${document.activeElement?.outerHTML.slice(0, 80)}`));
});

test('hovering a desktop follow/unfollow stack expands previous notifications and computes stack height', async t => {
  const { ThemeContext, Toaster } = app;
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  forgetAccountToasts('reader');
  t.mock.method(HTMLElement.prototype, 'offsetHeight', function (this: HTMLElement) {
    return this.matches('[data-sonner-toast]') ? 36 : 0;
  }, { getter: true });
  render(createElement(ThemeContext.Provider, { value: { theme: 'dark' } }, createElement(Toaster)));
  const author = { type: 'author', id: 'A202', name: 'Gang Li' } as const;
  await act(async () => {
    await toggleFollowWithNotice({
      isFollowing: () => false, isFollowPending: () => false, toggleFollow: async () => true,
    }, author);
    await toggleFollowWithNotice({
      isFollowing: () => true, isFollowPending: () => false, toggleFollow: async () => false,
    }, author);
  });
  const notices = within(screen.getByRole('region', { name: /Notifications/ }));
  const newest = (await notices.findByText('Unfollowed Gang Li')).closest('li')!;
  const previous = (await notices.findByText('Following Gang Li')).closest('li')!;
  const stack = notices.getByRole('list');
  assert.equal(newest.dataset.front, 'true');
  assert.equal(previous.dataset.front, 'false');
  assert.equal(newest.dataset.expanded, 'false');
  assert.equal(previous.dataset.expanded, 'false');

  fireEvent.mouseEnter(stack);
  await waitFor(() => {
    assert.equal(newest.dataset.expanded, 'true');
    assert.equal(previous.dataset.expanded, 'true');
  });
  await waitFor(() => {
    assert.ok(Number.parseFloat(stack.style.getPropertyValue('--stack-height')) >= 36);
  });

  fireEvent.mouseLeave(stack);
  await waitFor(() => {
    assert.equal(newest.dataset.expanded, 'false');
    assert.equal(previous.dataset.expanded, 'false');
  });
});

test('a collapsed desktop reminder taller than the window scrolls, while the collapsed notices at the top keep their size', async t => {
  const { ThemeContext, Toaster } = app;
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  t.mock.method(HTMLElement.prototype, 'offsetHeight', function (this: HTMLElement) {
    return this.matches('.pt-reminder') ? 400 : this.matches('[data-sonner-toast]') ? 36 : 0;
  }, { getter: true });
  // The room between the title bar and the window's foot.
  t.mock.method(HTMLElement.prototype, 'clientHeight', function (this: HTMLElement) {
    return this.matches('[data-sonner-toaster]') ? 300 : 0;
  }, { getter: true });
  render(createElement(ThemeContext.Provider, { value: { theme: 'dark' } }, createElement(Toaster)));
  act(() => {
    toast('Connect your ORCID iD', { position: 'bottom-right', className: 'pt-reminder', duration: Infinity, closeButton: true });
    toast.success('Saved to Read later');
  });
  const region = within(screen.getByRole('region', { name: /Notifications/ }));
  const reminder = (await region.findByText('Connect your ORCID iD')).closest('li')!;
  const notice = (await region.findByText('Saved to Read later')).closest('li')!;
  const reminders = reminder.closest('ol')!;
  const notices = notice.closest('ol')!;
  assert.equal(reminders.getAttribute('data-y-position'), 'bottom');
  assert.equal(reminder.dataset.expanded, 'false');
  assert.equal(notice.dataset.expanded, 'false');
  await waitFor(() => assert.ok(reminders.hasAttribute('data-scrollable')));
  assert.equal(reminders.style.getPropertyValue('--stack-height'), '400px');
  assert.ok(!notices.hasAttribute('data-scrollable'));
  assert.equal(notices.style.getPropertyValue('--stack-height'), '');
});

test('hovering stacked copy confirmations expands earlier distinct copies', async t => {
  const { ThemeContext, Toaster } = app;
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  render(createElement(ThemeContext.Provider, { value: { theme: 'light' } }, createElement(Toaster)));
  act(() => {
    confirmCopy('DOI copied');
    confirmCopy('Link copied');
  });
  const notices = within(screen.getByRole('region', { name: /Notifications/ }));
  const latest = (await notices.findByText('Link copied')).closest('li')!;
  const earlier = (await notices.findByText('DOI copied')).closest('li')!;
  const stack = notices.getByRole('list');
  fireEvent.mouseEnter(stack);
  await waitFor(() => {
    assert.equal(latest.dataset.expanded, 'true');
    assert.equal(earlier.dataset.expanded, 'true');
  });
});
