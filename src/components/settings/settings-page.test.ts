import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast } from 'sonner';
import { loadAccountForms } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

test('a failed author statistics write keeps the previous setting and reports the failure through Sonner', async t => {
  const app = await loadAccountForms();
  t.after(async () => { cleanup(); toast.dismiss(); await app.close(); });
  const user = { uid: 'reader' };
  app.forgetAccountToasts(user.uid);
  // The DOM harness rejects Firestore writes. Start with a known saved setting.
  app.authorMetricsAnswer.startChange(user.uid)(true);
  render(createElement(MemoryRouter, { initialEntries: ['/settings/privacy'] },
    createElement(app.AuthContext.Provider, { value: { user } },
      createElement(app.AnalyticsContext.Provider, { value: { consent: 'denied' } },
        createElement(app.SettingsPage, { page: 'privacy' })))));
  assert.ok(screen.getByRole('switch', { name: 'Allow usage analytics', description: /Measures repeat visits/ }));
  const control = screen.getByRole('switch', { name: 'Count my saves in weekly paper totals', description: /On by default once your email is verified/ });
  fireEvent.click(control);
  await waitFor(() => assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Could not save your author statistics preference. Try again.')));
  assert.equal(control.getAttribute('aria-checked'), 'true');
  assert.ok(!screen.queryByText('Could not save your author statistics preference. Try again.'));
});

test('reader switches use the visible title as their name and the hint as a description', async t => {
  const app = await loadAccountForms();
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
  const app = await loadAccountForms();
  t.after(async () => { cleanup(); await app.close(); });
  const readingPreferences = { aiExplanationLevel: 'university', readAloudFromPosition: true };
  render(createElement(MemoryRouter, { initialEntries: ['/settings/reading'] },
    createElement(app.AuthContext.Provider, { value: { user: { uid: 'reader' }, readingPreferences } },
      createElement(app.SettingsPage, { page: 'reading' }))));
  assert.equal(screen.getAllByRole('radio').length, 3);
  assert.ok(screen.getByRole('radiogroup', { name: 'Preferred reading level' }));
  assert.ok(screen.getByText(/Desktop agents follow their own instructions/));
  assert.ok(screen.getByRole('switch', { name: 'Show the abstract' }));
  assert.ok(screen.getByRole('switch', { name: 'Start reading aloud from where I am' }));
  assert.equal(screen.queryByText('AI summaries'), null);
  assert.equal(screen.queryByText('No summaries yet'), null);
});

test('agent permission switches keep their names and descriptions distinct while unavailable', async t => {
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const app = await loadAccountForms();
  t.after(async () => { cleanup(); await app.close(); });
  render(createElement(MemoryRouter, { initialEntries: ['/settings/agents'] },
    createElement(app.AuthContext.Provider, { value: { user: null } },
      createElement(app.SettingsPage, { page: 'agents' }))));
  const control = screen.getByRole('switch', {
    name: 'Create private lists', description: 'It can add a private list to your library. You can undo each one from the chat.',
  });
  assert.equal(control.getAttribute('aria-disabled'), 'true');
});
