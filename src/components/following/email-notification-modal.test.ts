import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { loadEmailNotificationModal } from '../../../tests/dom/component-modules.ts';

let app: Awaited<ReturnType<typeof loadEmailNotificationModal>>;
before(async () => { app = await loadEmailNotificationModal(); });
after(async () => app.close());
afterEach(() => { cleanup(); toast.dismiss(); });

const preferences = {
  email: 'reader@example.org', enabled: true, maxPapers: 5, language: 'en', frequency: 'weekly',
  lastSentAt: null, lastTestAt: null,
};
const notifications = () => toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []);

function emailForm(actions: object) {
  const { EmailNotificationModal, AuthContext, LanguageContext, FollowingContext, EmailNotificationsContext } = app;
  const user = { uid: 'reader' };
  app.forgetAccountToasts(user.uid);
  const value = { preferences, health: { available: true }, notificationDataReady: true, digestCovered: true, digestSendReady: true, ...actions };
  const form = (saving: boolean) => createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user } },
      createElement(LanguageContext.Provider, { value: { language: 'en' } },
        createElement(FollowingContext.Provider, { value: { followedEntities: [] } },
          createElement(EmailNotificationsContext.Provider, { value: { ...value, saving } },
            createElement(EmailNotificationModal, { isOpen: true, onClose: () => {} }))))));
  const view = render(form(false));
  return { ...view, saving: (pending: boolean) => view.rerender(form(pending)) };
}

test('saving email settings confirms the saved choice through Sonner and leaves the form open', async () => {
  emailForm({ savePreferences: async () => preferences });
  assert.ok(await screen.findByRole('switch', { name: 'Enable email updates', description: 'They will be sent to reader@example.org' }));
  assert.ok(screen.getByRole('combobox', { name: 'Maximum per email', description: /PaperTok will send fewer/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
  await waitFor(() => assert.deepEqual(notifications(), ['Email updates enabled.']));
  assert.ok(screen.getByRole('dialog'));
  assert.ok(!screen.queryByText('Email updates enabled.'));
});

test('a malformed save reports one error and keeps the selected email choice available for retry', async t => {
  app.auth.currentUser = { uid: 'reader', getIdToken: async () => 'test' };
  t.after(() => { app.auth.currentUser = null; });
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ preferences: ++attempts === 1 ? {} : preferences }));
  emailForm({ preferences: { ...preferences, enabled: false }, savePreferences: app.emailService.saveEmailNotificationPreferences });
  const enable = await screen.findByRole('switch', { name: 'Enable email updates' });
  fireEvent.click(enable);
  const save = screen.getByRole('button', { name: 'Save changes' });
  save.focus();
  await act(async () => { fireEvent.click(save); });
  assert.deepEqual(notifications(), ['The email service is not available right now.']);
  assert.equal(enable.getAttribute('aria-checked'), 'true');
  assert.equal(document.activeElement, save);
  await act(async () => { fireEvent.click(save); });
  assert.deepEqual(notifications(), ['Email updates enabled.']);
  assert.equal(attempts, 2);
  assert.equal(document.activeElement, save);
});

for (const succeeds of [true, false]) {
  test(`an email save keeps focus, blocks duplicate presses and recovers after ${succeeds ? 'success' : 'failure'}`, async t => {
    let finish: () => void;
    const request = new Promise<typeof preferences>((resolve, reject) => {
      finish = () => succeeds ? resolve(preferences) : reject(new Error('offline'));
    });
    const save = t.mock.fn(() => request);
    const view = emailForm({ savePreferences: save });
    const button = await screen.findByRole('button', { name: 'Save changes' });
    button.focus();
    fireEvent.click(button);
    view.saving(true);
    assert.equal(button.hasAttribute('disabled'), false);
    assert.equal(button.getAttribute('aria-disabled'), 'true');
    assert.equal(button.getAttribute('aria-busy'), 'true');
    assert.equal(document.activeElement, button);
    fireEvent.click(button);
    assert.equal(save.mock.callCount(), 1);
    await act(async () => { finish(); });
    view.saving(false);
    assert.equal(document.activeElement, button);
    assert.equal(screen.getByRole('button', { name: 'Save changes' }), button);
    assert.notEqual(button.getAttribute('aria-disabled'), 'true');
    assert.equal(fireEvent.keyDown(button, { key: 'Enter', repeat: true }), false);
    assert.deepEqual(notifications(), [succeeds ? 'Email updates enabled.' : 'The email service is not available right now.']);
  });
}

test('a refused test email explains the retry in Notifications and keeps the button available', async () => {
  emailForm({ sendTest: async () => { throw Object.assign(new Error(), { code: 'EMAIL_TEST_RATE_LIMIT' }); } });
  fireEvent.click(await screen.findByRole('button', { name: 'Send test' }));
  await waitFor(() => assert.deepEqual(notifications(), ['Wait one minute before sending another test.']));
  assert.ok(!screen.queryByText('Wait one minute before sending another test.'));
  assert.equal((await screen.findByRole('button', { name: 'Send test' })).hasAttribute('disabled'), false);
});

test('the test email confirmation with its recipient disappears on account change', async t => {
  const send = t.mock.fn(async () => ({ preferences }));
  emailForm({ sendTest: send });
  const button = await screen.findByRole('button', { name: 'Send test' });
  button.focus();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  await act(async () => { fireEvent.click(button); });
  assert.equal(document.activeElement, button);
  await act(async () => { t.mock.timers.tick(1000); });
  assert.deepEqual(notifications(), ['Test email sent to reader@example.org.']);
  assert.equal(button.getAttribute('aria-disabled'), 'true');
  assert.equal(document.activeElement, button);
  fireEvent.click(button);
  assert.equal(send.mock.callCount(), 1);
  app.forgetAccountToasts('next-reader');
  assert.deepEqual(notifications(), []);
});

for (const reason of ['sign-out', 'closing the form']) {
  test(`a save finishing after ${reason} posts no notification`, async () => {
    let complete: (result: typeof preferences) => void;
    const pending = new Promise<typeof preferences>(resolve => { complete = resolve; });
    const form = emailForm({ savePreferences: () => pending });
    fireEvent.click(await screen.findByRole('button', { name: 'Save changes' }));
    if (reason === 'sign-out') app.forgetAccountToasts(null);
    else form.unmount();
    await act(async () => { complete(preferences); await pending; });
    assert.deepEqual(notifications(), []);
  });
}

test('a successful retry in the same form replaces its old failure and preserves unrelated notices', async () => {
  let attempts = 0;
  emailForm({ savePreferences: async () => {
    if (++attempts === 1) throw Object.assign(new Error(), { code: 'EMAIL_TEST_RATE_LIMIT' });
    return preferences;
  } });
  const button = await screen.findByRole('button', { name: 'Save changes' });
  toast.error('An unrelated list error', { duration: Infinity });
  await act(async () => { fireEvent.click(button); });
  assert.deepEqual(notifications(), ['An unrelated list error', 'Wait one minute before sending another test.']);
  await act(async () => { fireEvent.click(button); });
  assert.deepEqual(notifications(), ['An unrelated list error', 'Email updates enabled.']);
});

test('retrying a test email clears only the earlier test error and closing discards it', async () => {
  const view = emailForm({ sendTest: async () => { throw Object.assign(new Error(), { code: 'EMAIL_TEST_RATE_LIMIT' }); } });
  const button = await screen.findByRole('button', { name: 'Send test' });
  await act(async () => { fireEvent.click(button); });
  await act(async () => { fireEvent.click(button); });
  assert.deepEqual(notifications(), ['Wait one minute before sending another test.']);
  view.unmount();
  assert.deepEqual(notifications(), []);
});
