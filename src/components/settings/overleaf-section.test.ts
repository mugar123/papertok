import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { toast } from 'sonner';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadOverleafAccount } from '../../../tests/dom/component-modules.ts';

/**
 * The Mac app with an Overleaf session the test sets. `answers` false is the app once it has stopped
 * answering: whatever Settings draws then, it draws without waiting for it.
 */
async function macApp(t: TestContext, session: { connected: boolean; answers: boolean; windowOpen?: boolean; held?: (answer: unknown) => void }) {
  mockDesktop(async (command: string) => {
    switch (command) {
      case 'editor_set_account': return undefined;
      case 'editor_overleaf_account':
        if (!session.answers) return new Promise((resolve) => { session.held = resolve; });
        return { connected: session.connected, name: session.connected ? 'Ada Lovelace' : null, email: session.connected ? 'ada@example.org' : null, signingIn: Boolean(session.windowOpen) };
      case 'editor_overleaf_cancel_login': session.windowOpen = false; return undefined;
      case 'editor_overleaf_logout': session.connected = false; return undefined;
      default: throw `No stand-in for ${command}`;
    }
  });
  const loaded = await loadOverleafAccount();
  await loaded.latexEditor.setAccount('reader');
  t.after(async () => {
    cleanup();
    toast.dismiss();
    await loaded.close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  return loaded;
}

for (const connected of [true, false]) {
  test(`Settings draws an Overleaf account that is ${connected ? 'signed in' : 'signed out'} on arrival`, async t => {
    t.after(() => localStorage.clear());
    const session = { connected, answers: true };
    const { OverleafSection, readOverleafAccount } = await macApp(t, session);
    // The read the app makes when it opens the account.
    await readOverleafAccount('reader');
    session.answers = false;
    render(createElement(OverleafSection, { uid: 'reader' }));
    assert.ok(screen.getByRole('button', { name: connected ? 'Sign out of Overleaf' : 'Sign in to Overleaf' }));
    assert.equal(screen.queryByText('Checking your Overleaf account…'), null);
    if (connected) assert.ok(screen.getByText(/Signed in as Ada Lovelace \(ada@example\.org\)\./));
  });
}

test('a reopened Mac app still draws the Overleaf row on arrival', async t => {
  t.after(() => localStorage.clear());
  const first = await macApp(t, { connected: true, answers: true });
  await first.readOverleafAccount('reader');
  // A new window starts with none of the last one's memory.
  const { OverleafSection } = await macApp(t, { connected: true, answers: false });
  render(createElement(OverleafSection, { uid: 'reader' }));
  assert.ok(screen.getByRole('button', { name: 'Sign out of Overleaf' }));
});

test('an account the Mac app has not read yet says so, then draws its row', async t => {
  t.after(() => localStorage.clear());
  const { OverleafSection } = await macApp(t, { connected: false, answers: true });
  render(createElement(OverleafSection, { uid: 'reader' }));
  assert.ok(screen.getByText('Checking your Overleaf account…'));
  assert.ok(await screen.findByRole('button', { name: 'Sign in to Overleaf' }));
});

test('cancelling a sign-in from Settings closes its window and leaves the keyboard on Sign in', async t => {
  t.after(() => localStorage.clear());
  const session = { connected: false, answers: true, windowOpen: true };
  const { OverleafSection } = await macApp(t, session);
  render(createElement(OverleafSection, { uid: 'reader' }));
  const cancel = await screen.findByRole('button', { name: 'Cancel signing in to Overleaf' });
  cancel.focus();
  fireEvent.click(cancel);
  assert.ok(document.activeElement === await screen.findByRole('button', { name: 'Sign in to Overleaf' }));
  assert.equal(session.windowOpen, false);
});

test('signing out of Overleaf from Settings turns the row to Sign in', async t => {
  t.after(() => localStorage.clear());
  const session = { connected: true, answers: true };
  const { OverleafSection } = await macApp(t, session);
  render(createElement(OverleafSection, { uid: 'reader' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Sign out of Overleaf' }));
  assert.ok(await screen.findByRole('button', { name: 'Sign in to Overleaf' }));
  assert.equal(session.connected, false);
  assert.equal(toast.getToasts().filter(notice => 'title' in notice && notice.title === 'Signed out of Overleaf.').length, 1);
});

test('an answer that was on its way when the reader signed out of Overleaf does not sign the row back in', async t => {
  t.after(() => localStorage.clear());
  const session: Parameters<typeof macApp>[1] = { connected: true, answers: false };
  const { OverleafSection, readOverleafAccount, signOutOfOverleaf } = await macApp(t, session);
  const read = readOverleafAccount('reader');
  await signOutOfOverleaf('reader');
  session.held?.({ connected: true, name: 'Ada Lovelace', email: 'ada@example.org', signingIn: false });
  await read;
  render(createElement(OverleafSection, { uid: 'reader' }));
  assert.ok(screen.getByRole('button', { name: 'Sign in to Overleaf' }));
});

test('an answer that was on its way when the reader signed out of PaperTok is not kept for the account', async t => {
  t.after(() => localStorage.clear());
  const session: Parameters<typeof macApp>[1] = { connected: true, answers: false };
  const { OverleafSection, readOverleafAccount, forgetSettingsAnswers } = await macApp(t, session);
  const read = readOverleafAccount('reader');
  // What closing the account's session does (account-session.ts).
  forgetSettingsAnswers('reader');
  await new Promise(resolve => setTimeout(resolve, 0));
  session.held?.({ connected: true, name: 'Ada Lovelace', email: 'ada@example.org', signingIn: false });
  await read;
  render(createElement(OverleafSection, { uid: 'reader' }));
  assert.ok(screen.getByText('Checking your Overleaf account…'));
  assert.equal(screen.queryByRole('button', { name: 'Sign out of Overleaf' }), null);
});
