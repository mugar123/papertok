import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { loadSettingsPage } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

test('a failed author statistics write keeps the previous setting and reports the failure through Sonner', async t => {
  const app = await loadSettingsPage();
  t.after(async () => { cleanup(); toast.dismiss(); await app.close(); });
  const user = { uid: 'reader' };
  app.forgetAccountToasts(user.uid);
  // The DOM harness rejects Firestore writes. Start with a known saved setting.
  app.authorMetricsAnswer.startChange(user.uid)(true);
  render(createElement(MemoryRouter, { initialEntries: ['/settings/privacy'] },
    createElement(app.AuthContext.Provider, { value: { user } },
      createElement(app.AnalyticsContext.Provider, { value: { consent: 'denied' } },
        createElement(app.SettingsPage, { page: 'privacy' })))));
  assert.ok(screen.getByText('Control what PaperTok measures to improve the app.'));
  assert.ok(screen.getByRole('switch', { name: 'Allow usage analytics', description: /Measures repeat visits.*Saved in this browser\.$/ }));
  const control = screen.getByRole('switch', { name: 'Count my saves in weekly paper totals', description: /On by default once your email is verified/ });
  fireEvent.click(control);
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Could not save your author statistics preference. Try again.')));
  assert.equal(control.getAttribute('aria-checked'), 'true');
  assert.ok(!screen.queryByText('Could not save your author statistics preference. Try again.'));
});

test('reader switches use the visible title as their name and the hint as a description', async t => {
  const app = await loadSettingsPage();
  t.after(async () => { cleanup(); await app.close(); localStorage.clear(); });
  const readingPreferences = { aiExplanationLevel: 'beginner', readAloudFromPosition: true };
  render(createElement(MemoryRouter, { initialEntries: ['/settings/reading'] },
    createElement(app.AuthContext.Provider, { value: { readingPreferences } },
      createElement(app.SettingsPage, { page: 'reading' }))));
  const showAbstract = screen.getByRole('switch', {
    name: 'Show the abstract', description: 'Start each paper with its abstract, above the first section. Saved in this browser.',
  });
  const initial = showAbstract.getAttribute('aria-checked');
  fireEvent.click(screen.getByText('Show the abstract'));
  assert.notEqual(showAbstract.getAttribute('aria-checked'), initial);
  assert.ok(screen.getByRole('switch', {
    name: 'Start reading aloud from where I am', description: 'When off, the voice starts at the top of the paper.',
  }));
});

test('the Mac reading page keeps levels and reader controls without a summaries section', async t => {
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const app = await loadSettingsPage();
  t.after(async () => { cleanup(); await app.close(); });
  const readingPreferences = { aiExplanationLevel: 'university', readAloudFromPosition: true };
  render(createElement(MemoryRouter, { initialEntries: ['/settings/reading'] },
    createElement(app.AuthContext.Provider, { value: { user: { uid: 'reader' }, readingPreferences } },
      createElement(app.SettingsPage, { page: 'reading' }))));
  assert.equal(screen.getAllByRole('radio').length, 3);
  assert.ok(screen.getByRole('radiogroup', { name: 'Preferred reading level' }));
  assert.ok(screen.getByText(/Desktop agents follow their own instructions/));
  assert.ok(screen.getByRole('switch', {
    name: 'Show the abstract',
    description: 'Start each paper with its abstract, above the first section. Saved on this device.',
  }));
  assert.ok(screen.getByRole('switch', { name: 'Start reading aloud from where I am' }));
  assert.equal(screen.queryByText('AI summaries'), null);
  assert.equal(screen.queryByText('No summaries yet'), null);
});

test('agent permission switches keep their names and descriptions distinct while unavailable', async t => {
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const app = await loadSettingsPage();
  t.after(async () => { cleanup(); await app.close(); });
  render(createElement(MemoryRouter, { initialEntries: ['/settings/agents'] },
    createElement(app.AuthContext.Provider, { value: { user: null } },
      createElement(app.SettingsPage, { page: 'agents' }))));
  const control = screen.getByRole('switch', {
    name: 'Create private lists', description: 'It can add a private list to your library. You can undo each one from the chat.',
  });
  assert.equal(control.getAttribute('aria-disabled'), 'true');
});

test('desktop privacy settings explain that usage analytics does not run on desktop and the choice is saved on this device', async t => {
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const app = await loadSettingsPage();
  t.after(async () => { cleanup(); toast.dismiss(); await app.close(); });
  render(createElement(MemoryRouter, { initialEntries: ['/settings/privacy'] },
    createElement(app.AuthContext.Provider, { value: { user: { uid: 'reader' } } },
      createElement(app.AnalyticsContext.Provider, { value: { consent: 'denied' } },
        createElement(app.SettingsPage, { page: 'privacy' })))));
  assert.ok(screen.getByText('Manage your analytics preference for this app.'));
  assert.ok(screen.getByRole('switch', {
    name: 'Allow usage analytics',
    description: 'The desktop app does not send usage events to PostHog or Vercel Web Analytics. This switch saves your preference for this app only. It does not change your browser settings, feed personalization or author statistics.',
  }));
});

test('delete account dialog uses platform-neutral re-sign-in copy and your browser for privacy links on desktop', async t => {
  const authSdk = import.meta.resolve('firebase/auth');
  const pendingReauth = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(authSdk + '?original')};
    export const reauthenticateWithPopup = () => new Promise(() => {});
  `);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'firebase/auth' || specifier === authSdk) return { url: pendingReauth, shortCircuit: true };
      return next(specifier, context);
    },
  });
  const app = await startAppModules();
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    hooks.deregister();
    await app.close();
  });
  const [{ default: DeleteAccountDialog }, firebase] = await Promise.all([
    app.load<typeof import('./delete-account-dialog.tsx')>('/src/components/settings/delete-account-dialog'),
    app.firebase(),
  ]);
  Object.assign(firebase.auth, {
    currentUser: { uid: 'reader', providerData: [{ providerId: 'google.com' }], getIdToken: async () => 'test-token' },
  });

  for (const desktop of [false, true]) {
    if (desktop) mockDesktop(() => null);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    render(createElement(DeleteAccountDialog, { open: true, onClose: () => {}, onDeleted: () => {} }));
    assert.ok(screen.getByText(desktop
      ? /Before anything is deleted, you’ll be asked to sign in again\.$/
      : /Before anything is deleted, a new window asks you to sign in again\.$/));
    assert.ok(screen.getByRole('link', {
      name: desktop ? 'Privacy policy (opens in your browser)' : 'Privacy policy (opens in a new tab)',
    }));
    fireEvent.change(screen.getByLabelText('Type DELETE to confirm'), { target: { value: 'DELETE' } });
    fireEvent.click(screen.getByRole('button', { name: 'Delete my account' }));
    assert.equal(
      screen.getByRole('status').textContent,
      desktop ? 'Sign in again to continue.' : 'Sign in again in the new window to continue.',
    );
    cleanup();
  }
});
