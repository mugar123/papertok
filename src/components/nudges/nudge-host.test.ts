import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { startAppModules } from '../../../tests/dom/app-modules.ts';
import { loadNudgeHost } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { AGENT_INTRO_VERSION, readAgentIntroShown, rememberAgentIntro } from '../../utils/agent-intro.ts';
import { orcidNudgeAnswered, readDismissedNudges } from '../../utils/nudges.ts';

let app: Awaited<ReturnType<typeof loadNudgeHost>>;
before(async () => { app = await loadNudgeHost(); });
after(async () => app.close());
afterEach(() => {
  cleanup();
  toast.dismiss();
  localStorage.clear();
  app.introRecords.clear();
});

function macVisit(t: TestContext, start = '/feed') {
  const { NudgeHost, AuthContext, FeedContext, EmailNotificationsContext, AnalyticsContext } = app;
  history.replaceState(null, '', start);
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  return (uid: string | null, onboardingComplete: boolean, papers: object[] = [{}]) => {
    const user = uid ? { uid, metadata: { creationTime: '2030-01-01T12:00:00Z' } } : null;
    return createElement(BrowserRouter, null,
      createElement(AuthContext.Provider, { key: uid, value: { user, loading: false, onboardingComplete, readingPreferences: {} } },
        createElement(FeedContext.Provider, { value: { papers } },
          createElement(EmailNotificationsContext.Provider, { value: { loading: false, health: { available: true } } },
            createElement(AnalyticsContext.Provider, { value: { consent: 'denied' } }, createElement(NudgeHost))))));
  };
}

async function waitForIntroModule() {
  // Let Vite finish the host's lazy import before checking dialog visibility.
  await act(async () => { await app.loadIntro(); });
}

test('after guest sign-up on Mac the agent introduction counts only once the dialog is on screen', async t => {
  const tree = macVisit(t, '/onboarding');
  const reads = t.mock.method(app.introRecords, 'get');
  const save = app.introRecords.set.bind(app.introRecords);
  const atSave: Array<HTMLElement | null> = [];
  t.mock.method(app.introRecords, 'set', (uid: string, version: string) => {
    atSave.push(screen.queryByRole('dialog'));
    return save(uid, version);
  });
  const view = render(tree(null, false));
  view.rerender(tree('first', false));
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(screen.queryByRole('dialog'), null);
  await act(async () => view.rerender(tree('first', true)));
  assert.equal(readAgentIntroShown('first'), null);
  await act(async () => {
    history.replaceState(null, '', '/feed');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  await waitForIntroModule();
  const dialog = await screen.findByRole('dialog', { name: 'Connect your agent' });
  assert.ok(atSave[0] === dialog, 'the account was marked before the dialog appeared');
  assert.equal(reads.mock.callCount(), 1);
  assert.ok(readAgentIntroShown('first'));
  assert.equal(readAgentIntroShown('second'), null);
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  view.rerender(tree('first', true));
  view.unmount();
  render(tree('first', true));
  assert.equal(screen.queryByRole('dialog'), null);
  assert.equal(reads.mock.callCount(), 1);
  assert.equal(atSave.length, 1);
});

test('a direct Mac sign-in waits for feed cards and other dialogs, then each account gets one introduction', async t => {
  const tree = macVisit(t);
  const reads = t.mock.method(app.introRecords, 'get');
  const view = render(tree('one', true, []));
  await waitFor(() => assert.equal(reads.mock.callCount(), 1));
  await waitForIntroModule();
  assert.equal(readAgentIntroShown('one'), null);
  const overlay = document.createElement('div');
  overlay.setAttribute('aria-modal', 'true');
  document.body.append(overlay);
  t.after(() => overlay.remove());
  view.rerender(tree('one', true));
  assert.ok(screen.queryByRole('dialog') === null, 'the introduction opened over another dialog');
  assert.equal(readAgentIntroShown('one'), null);
  overlay.remove();
  const first = await screen.findByRole('dialog', { name: 'Connect your agent' });
  assert.ok(readAgentIntroShown('one'));
  const agent = within(first).getByRole('radio', { name: 'Antigravity' });
  fireEvent.click(agent);
  assert.equal(agent.getAttribute('aria-checked'), 'true');
  view.rerender(tree('two', true));
  const second = await screen.findByRole('dialog', { name: 'Connect your agent' });
  assert.equal(first.isConnected, false);
  assert.equal(within(second).getByRole('radio', { name: 'Antigravity' }).getAttribute('aria-checked'), 'false');
  assert.ok(readAgentIntroShown('two'));
  assert.deepEqual([...app.introRecords.keys()], ['one', 'two']);
  fireEvent.click(within(second).getByRole('button', { name: 'Not now' }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  localStorage.clear();
  await act(async () => view.rerender(tree('one', true)));
  assert.equal(readAgentIntroShown('one'), app.introRecords.get('one'));
  assert.equal(screen.queryByRole('dialog'), null);
});

function visit(t: TestContext, emailDown: boolean) {
  const { NudgeHost, Toaster, AuthContext, FeedContext, EmailNotificationsContext, AnalyticsContext, ThemeContext, forgetAccountToasts } = app;
  history.replaceState(null, '', '/feed');
  const user = { uid: 'reader', metadata: { creationTime: '2030-01-01T12:00:00Z' } };
  const health = emailDown ? { code: 'EMAIL_NOT_CONFIGURED', available: false } : { available: true };
  forgetAccountToasts(user.uid);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2030-01-03T12:00:00Z') });
  render(createElement(BrowserRouter, null,
    createElement(ThemeContext.Provider, { value: { theme: 'light' } }, createElement(Toaster)),
    createElement(AuthContext.Provider, { value: { user, loading: false, onboardingComplete: true, profileConfirmed: true, orcid: null, readingPreferences: {} } },
      createElement(FeedContext.Provider, { value: { papers: [{}] } },
        createElement(EmailNotificationsContext.Provider, { value: { loading: false, health } },
          createElement(AnalyticsContext.Provider, { value: { consent: 'denied' } }, createElement(NudgeHost)))))));
  act(() => { t.mock.timers.tick(59_999); });
  assert.equal(toast.getToasts().length, 0);
  act(() => { t.mock.timers.tick(1); });
  act(() => { t.mock.timers.tick(0); });
  t.mock.timers.reset();
  return { forgetAccountToasts, notifications: within(screen.getByRole('region', { name: /Notifications/ })) };
}

test('a minute spent waiting for the agent introduction does not add an email or ORCID reminder', async t => {
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  visit(t, true);
  await waitForIntroModule();
  const dialog = await screen.findByRole('dialog', { name: 'Connect your agent' });
  assert.equal(toast.getToasts().length, 0);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Not now' }));
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.equal(screen.queryByText('Email updates are paused'), null);
  assert.equal(screen.queryByText('Connect your ORCID iD'), null);
});

test('the email outage appears in Notifications after a minute and Settings answers it', t => {
  const { notifications } = visit(t, true);
  assert.ok(notifications.getByText('Email updates are paused'));
  assert.ok(notifications.getByText(/The email service is not connected yet/));
  assert.deepEqual(readDismissedNudges(), []);
  fireEvent.click(notifications.getByRole('button', { name: 'Settings' }));
  assert.equal(location.pathname, '/settings/notifications');
  assert.deepEqual(readDismissedNudges(), ['email-down']);
  assert.equal(orcidNudgeAnswered('reader'), false);
  assert.equal(toast.getToasts().length, 0);
});

test('a reader overlay or the citation graph hides the ORCID toast without answering it, then My profile answers for this account only', async t => {
  const { notifications } = visit(t, false);
  assert.ok(notifications.getByText('Connect your ORCID iD'));
  const overlay = document.createElement('div');
  overlay.setAttribute('data-open', '');
  document.body.append(overlay);
  t.after(() => overlay.remove());
  for (const layer of ['pdf-overlay', 'related-sheet--window']) {
    overlay.className = layer;
    await waitFor(() => assert.ok(!notifications.queryByText('Connect your ORCID iD')), { onTimeout: () => new Error(layer) });
    assert.equal(orcidNudgeAnswered('reader'), false);
    overlay.className = '';
    overlay.toggleAttribute('data-open', false);
    assert.ok(await notifications.findByText('Connect your ORCID iD'));
    overlay.toggleAttribute('data-open', true);
  }
  overlay.remove();
  fireEvent.click(await notifications.findByRole('button', { name: 'Open My profile' }));
  assert.equal(location.pathname, '/profile');
  assert.equal(orcidNudgeAnswered('reader'), true);
  assert.equal(orcidNudgeAnswered('someone-else'), false);
  assert.deepEqual(readDismissedNudges(), []);
});

test('a departing reminder cannot act or record an answer after sign-out', async t => {
  const { notifications, forgetAccountToasts } = visit(t, false);
  const action = notifications.getByRole('button', { name: 'Open My profile' });
  forgetAccountToasts(null);
  fireEvent.click(action);
  await waitFor(() => assert.ok(!notifications.queryByText('Connect your ORCID iD')));
  assert.equal(location.pathname, '/feed');
  assert.equal(orcidNudgeAnswered('reader'), false);
});

test('closing the email toast remembers the dismissal without opening Settings', t => {
  const { notifications } = visit(t, true);
  assert.ok(notifications.getByText('Closing this reminder dismisses it for future visits.'));
  fireEvent.click(notifications.getByRole('button', { name: /close|dismiss/i }));
  assert.deepEqual(readDismissedNudges(), ['email-down']);
  assert.equal(location.pathname, '/feed');
});

test('the reminder leaves page focus alone, Alt+T reaches it and Escape dismisses it', async t => {
  const trigger = document.createElement('button');
  document.body.append(trigger);
  t.after(() => trigger.remove());
  trigger.focus();
  const { notifications } = visit(t, false);
  // On the web the reminder shares the one stack at the top.
  assert.equal(toast.getToasts().length, 1);
  assert.ok(toast.getToasts().every(shown => !('position' in shown) || (shown.position ?? null) === null));
  assert.equal(screen.getAllByRole('region').length, 1);
  assert.equal(screen.getAllByRole('list').length, 1);
  assert.ok(document.activeElement === trigger);
  fireEvent.keyDown(trigger, { key: 't', code: 'KeyT', altKey: true });
  const list = notifications.getByRole('list');
  assert.equal(list.getAttribute('data-y-position'), 'top');
  assert.ok(document.activeElement === list);
  fireEvent.keyDown(list, { key: 'Escape', code: 'Escape' });
  assert.equal(orcidNudgeAnswered('reader'), true);
  assert.equal(location.pathname, '/feed');
  await waitFor(() => assert.ok(document.activeElement === trigger));
});

/** A desktop visit whose reminder is on screen, with focus on a page control. */
function desktopVisit(t: TestContext, emailDown: boolean) {
  mockDesktop(() => null);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  rememberAgentIntro('reader', AGENT_INTRO_VERSION);
  const trigger = document.createElement('button');
  document.body.append(trigger);
  t.after(() => trigger.remove());
  trigger.focus();
  const { notifications } = visit(t, emailDown);
  // Sonner draws one list per position in the one region.
  const stackAt = (y: 'top' | 'bottom') => document.querySelector<HTMLElement>(`section[aria-label="Notifications alt+T"] > [data-sonner-toaster][data-y-position="${y}"]`);
  const stackOf = (text: string) => notifications.queryByText(text)?.closest('[data-sonner-toaster]')?.getAttribute('data-y-position') ?? null;
  return { notifications, trigger, stackAt, stackOf };
}

function openReader(t: TestContext) {
  const reader = document.createElement('div');
  reader.className = 'pdf-overlay';
  reader.setAttribute('data-open', '');
  document.body.append(reader);
  t.after(() => reader.remove());
  return reader;
}

for (const emailDown of [false, true]) {
  const title = emailDown ? 'Email updates are paused' : 'Connect your ORCID iD';
  test(`on the desktop "${title}" sits in the bottom-right list, Alt+T reaches it and Escape dismisses it`, async t => {
    const { notifications, trigger, stackAt, stackOf } = desktopVisit(t, emailDown);
    assert.equal(screen.getAllByRole('region').length, 1);
    assert.equal(stackOf(title), 'bottom');
    assert.equal(stackAt('bottom')?.getAttribute('data-x-position'), 'right');
    // Another notification at the top, or the reader, still hides it without answering it.
    const receipt = toast.success('Saved to Read later');
    await notifications.findByText('Saved to Read later');
    assert.equal(stackOf('Saved to Read later'), 'top');
    await waitFor(() => assert.ok(!notifications.queryByText(title)));
    toast.dismiss(receipt);
    await notifications.findByText(title);
    await waitFor(() => assert.ok(!notifications.queryByText('Saved to Read later'), 'the receipt is still there'));
    const reader = openReader(t);
    await waitFor(() => assert.ok(!notifications.queryByText(title)));
    reader.remove();
    await notifications.findByText(title);
    assert.equal(orcidNudgeAnswered('reader'), false);
    assert.deepEqual(readDismissedNudges(), []);
    assert.ok(document.activeElement === trigger);
    fireEvent.keyDown(trigger, { key: 't', code: 'KeyT', altKey: true });
    const shown = stackAt('bottom')!;
    assert.ok(document.activeElement === shown);
    fireEvent.keyDown(shown, { key: 'Escape', code: 'Escape' });
    assert.equal(orcidNudgeAnswered('reader'), !emailDown);
    assert.deepEqual(readDismissedNudges(), emailDown ? ['email-down'] : []);
    assert.equal(location.pathname, '/feed');
    await waitFor(() => assert.ok(document.activeElement === trigger));
    await waitFor(() => assert.ok(!notifications.queryByText(title)));
  });
}

test('on the desktop Alt+T reaches the notices at the top once the reminder has left for them, and Escape collapses them and returns focus', async t => {
  const { notifications, trigger, stackAt, stackOf } = desktopVisit(t, false);
  assert.equal(stackOf('Connect your ORCID iD'), 'bottom');
  act(() => { toast('Removed from Read later', { action: { label: 'Undo', onClick: () => {} } }); });
  await notifications.findByText('Removed from Read later');
  await waitFor(() => assert.ok(!stackAt('bottom'), 'the reminder list is still there'));
  fireEvent.keyDown(trigger, { key: 't', code: 'KeyT', altKey: true });
  const top = stackAt('top')!;
  await waitFor(() => assert.ok(document.activeElement === top, `focus on ${document.activeElement?.outerHTML.slice(0, 60)}`));
  // It stays there once Sonner has drawn the expanded stack.
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  assert.ok(document.activeElement === top, `focus on ${document.activeElement?.outerHTML.slice(0, 60)}`);
  const item = within(top).getByText('Removed from Read later').closest('li')!;
  assert.equal(item.dataset.expanded, 'true');
  fireEvent.keyDown(top, { key: 'Escape', code: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === trigger));
  await waitFor(() => assert.equal(item.dataset.expanded, 'false'));
  assert.ok(notifications.getByText('Removed from Read later'));
  // Another control that takes focus on the same Alt+T keeps it.
  const other = document.createElement('button');
  document.body.append(other);
  t.after(() => other.remove());
  const takeFocus = (event: KeyboardEvent) => { if (event.altKey && event.code === 'KeyT') other.focus(); };
  window.addEventListener('keydown', takeFocus);
  t.after(() => window.removeEventListener('keydown', takeFocus));
  fireEvent.keyDown(trigger, { key: 't', code: 'KeyT', altKey: true });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  assert.ok(document.activeElement === other, `focus on ${document.activeElement?.outerHTML.slice(0, 60)}`);
  assert.equal(orcidNudgeAnswered('reader'), false);
});

test('on the desktop notices still expire after the reminder was hidden twice and Alt+T was pressed with nothing on screen', async t => {
  const title = 'Connect your ORCID iD';
  const { trigger, stackOf } = desktopVisit(t, false);
  await screen.findByText(title);
  // Each time the reminder comes back it is a new notification.
  let reader = openReader(t);
  await waitFor(() => assert.ok(!screen.queryByText(title)));
  reader.remove();
  await screen.findByText(title);
  reader = openReader(t);
  await waitFor(() => assert.ok(!document.querySelector('[data-sonner-toast]'), 'a notification is still on screen'));
  fireEvent.keyDown(trigger, { key: 't', code: 'KeyT', altKey: true });
  act(() => {
    toast.success('Saved to Read later', { duration: 300 });
    toast.success('Link copied', { duration: 300 });
  });
  await screen.findByText('Link copied');
  const onScreen = () => ['Saved to Read later', 'Link copied'].filter(text => screen.queryByText(text));
  await waitFor(() => assert.deepEqual(onScreen(), []), { timeout: 3000 });
  reader.remove();
  await screen.findByText(title);
  assert.equal(stackOf(title), 'bottom');
  assert.equal(orcidNudgeAnswered('reader'), false);
});

test('a reminder waits for each new action receipt without being answered', async t => {
  const { notifications } = visit(t, true);
  const first = toast.success('Saved to Read later');
  await notifications.findByText('Saved to Read later');
  await waitFor(() => assert.ok(!notifications.queryByText('Email updates are paused')));
  const next = toast('Removed from your saved papers');
  toast.dismiss(first);
  await notifications.findByText('Removed from your saved papers');
  assert.ok(!notifications.queryByText('Email updates are paused'));
  toast.dismiss(next);
  await notifications.findByText('Email updates are paused');
  assert.deepEqual(readDismissedNudges(), []);
});

test('privacy policy updated modal announces a new tab on web and your browser on desktop', async t => {
  const modules = await startAppModules();
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await modules.close();
  });
  const { default: PrivacyNotice } = await modules.load<typeof import('./privacy-notice.tsx')>('/src/components/nudges/privacy-notice');

  for (const desktop of [false, true]) {
    if (desktop) mockDesktop(() => null);
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    render(createElement(PrivacyNotice, { open: true, onClose: () => {} }));
    const link = screen.getByRole('link', {
      name: desktop ? /Read the policy\s*\(opens in your browser\)/ : /Read the policy\s*\(opens in a new tab\)/,
    });
    assert.equal(link.textContent, desktop ? 'Read the policy (opens in your browser)' : 'Read the policy (opens in a new tab)');
    assert.equal(link.querySelector('.visually-hidden')?.textContent, desktop ? ' (opens in your browser)' : ' (opens in a new tab)');
    cleanup();
  }
});
