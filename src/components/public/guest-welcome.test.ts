import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderApp } from '../../../tests/dom/render-app.ts';
// After render-app, which makes the jsdom browser these queries read.
import { act, createEvent, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderErrors, translatePage } from '../../../tests/dom/browser-translation.ts';
import { clearGuestInterests, readGuestInterests } from '../../utils/guest-interests.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

test('a step takes focus immediately and a double press only moves one step in either direction', async () => {
  const app = await renderApp('/onboarding');
  try {
    const heading = (name: string) => {
      const current = screen.getByRole('heading', { level: 1 });
      assert.equal(current.textContent, name);
      assert.equal(document.activeElement, current);
    };
    const button = (name: string) => screen.getByRole('button', { name });
    const press = (name: string) => fireEvent.click(button(name), { detail: 1 });
    const doublePress = (name: string, count: number) => {
      // Timestamp both clicks together, even if the DOM queries run slowly.
      const target = button(name);
      const first = createEvent.click(target, { detail: 1 });
      const second = createEvent.click(target, { detail: count });
      fireEvent(target, first);
      fireEvent(button(name), second);
    };
    const intro = await screen.findByRole('heading', { level: 1 });
    assert.notEqual(document.activeElement, intro);
    press('Get started');
    heading('You read science the way you scroll.');
    press('Skip the intro');
    heading('What are you into?');
    press('Physics');
    doublePress('Continue', 1);
    heading('Anything more specific?');
    doublePress('Back', 2);
    heading('What are you into?');
    assert.equal(button('Physics').getAttribute('aria-pressed'), 'true');

    // Keyboard activation is immediate, including a second deliberate press.
    fireEvent.click(button('Continue'));
    fireEvent.click(button('Continue'));
    heading('How deep do you want to go?');
  } finally {
    await app.stop();
  }
});

test('a live reduced-motion change stops the landing stars without moving focus', async t => {
  const match = window.matchMedia.bind(window);
  const listeners = new Set<() => void>();
  const motion = {
    ...match('(prefers-reduced-motion: reduce)'),
    matches: false,
    addEventListener(_type: string, listener: () => void) { listeners.add(listener); },
    removeEventListener(_type: string, listener: () => void) { listeners.delete(listener); },
  };
  const reduce = (enabled: boolean) => act(() => {
    motion.matches = enabled;
    for (const listener of listeners) listener();
  });
  t.mock.method(window, 'matchMedia', (query: string) => query.includes('prefers-reduced-motion') ? motion : match(query));
  const app = await renderApp('/onboarding');
  try {
    const account = await screen.findByRole('button', { name: 'I already have an account' });
    // The button can appear before React subscribes to live preference changes.
    await waitFor(() => assert.ok(listeners.size > 0));
    account.focus();
    assert.ok(document.querySelector('.gw-stars'));
    reduce(true);
    assert.ok(document.querySelector('.gw-stars') === null, 'the star field leaves when Reduce Motion turns on');
    assert.ok(document.activeElement === account, 'focus stays on the account button when stars leave');

    reduce(false);
    assert.ok(document.querySelector('.gw-stars'));
    assert.ok(document.activeElement === account, 'focus stays on the account button when stars return');
  } finally {
    await app.stop();
  }
});

test('the university question saves the guest answers and opens sign-up directly', async () => {
  const app = await renderApp('/onboarding');
  try {
    const button = (name: string) => screen.getByRole('button', { name });
    fireEvent.click(await screen.findByRole('button', { name: 'Get started' }));
    fireEvent.click(button('Skip the intro'));
    fireEvent.click(button('Physics'));
    fireEvent.click(button('Continue'));
    assert.equal(document.activeElement?.textContent, 'Anything more specific?');
    fireEvent.click(button('Quantum Physics'));
    fireEvent.click(button('Continue'));
    assert.equal(document.activeElement?.textContent, 'How deep do you want to go?');
    fireEvent.click(screen.getByRole('radio', { name: /Researcher/ }));
    fireEvent.click(button('Continue'));
    assert.equal(document.activeElement?.textContent, 'A little science in your inbox?');
    fireEvent.click(screen.getByRole('switch', { name: 'Email me the weekly digest' }));
    fireEvent.click(button('Continue'));
    assert.equal(document.activeElement?.textContent, 'Do you read through a university library?');
    assert.equal(screen.getByRole('listitem', { current: 'step' }).textContent, 'Step 7 of 7');

    const email = screen.getByRole('textbox', { name: 'University email' });
    fireEvent.change(email, { target: { value: 'incomplete@' } });
    fireEvent.click(button('Create your account'));
    assert.equal(email.getAttribute('aria-invalid'), 'true');
    assert.ok(document.activeElement === email, 'the invalid address receives focus');
    assert.equal(screen.queryByRole('dialog'), null);
    assert.equal(readGuestInterests(), null);

    fireEvent.change(email, { target: { value: 'reader@example.edu' } });
    fireEvent.click(button('Create your account'));
    await screen.findByRole('dialog', { name: 'Join PaperTok' });
    const answers = {
      areas: ['physics'], topics: ['quant-ph'], dismissed: false,
      readingLevel: 'researcher', emailDigest: true,
    };
    assert.deepEqual(readGuestInterests(), { ...answers, institutionEmail: 'reader@example.edu' });

    fireEvent.click(button('Close'));
    fireEvent.change(await screen.findByRole('textbox', { name: 'University email' }), { target: { value: '' } });
    assert.equal(readGuestInterests(), null, 'the previous university email is no longer submitted');
    fireEvent.click(button('Create your account'));
    await screen.findByRole('dialog', { name: 'Join PaperTok' });
    assert.deepEqual(readGuestInterests(), answers);

    fireEvent.click(button('Close'));
    fireEvent.click(await screen.findByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('switch', { name: 'Email me the weekly digest' }));
    fireEvent.click(button('Continue'));
    fireEvent.click(button('Sign in'));
    await screen.findByRole('dialog', { name: 'Join PaperTok' });
    assert.equal(readGuestInterests(), null, 'signing in from the bar must never reuse the previous opt-in');
  } finally {
    clearGuestInterests();
    await app.stop();
  }
});

// A visitor translates the welcome with the browser, opens the sign-in options
// and presses GitHub: the button's mark turns into a spinner beside its
// translated label, and back once the attempt ends. Neither swap may take the
// page down (facebook/react#11538).
test('on a translated welcome, pressing Continue with GitHub swaps its icon without a crash', async () => {
  const app = await renderApp('/onboarding');
  // The stubbed sign-in fails, and the app logs why.
  const logError = console.error;
  console.error = () => {};
  try {
    const github = await screen.findByRole('button', { name: 'Continue with GitHub' });
    screen.getByRole('button', { name: 'I already have an account' }).click();
    assert.ok(translatePage(document.body) > 0, 'the translator replaced the page text');

    let spinnerShown = false;
    const observer = new MutationObserver(records => {
      if (records.some(record => [...record.addedNodes].some(node => node instanceof window.Element && node.matches('.auth-spinner')))) spinnerShown = true;
    });
    observer.observe(github, { childList: true, subtree: true });
    // The press, then the attempt failing against the stubbed Firebase: each
    // wait is its own `act`, so the renders it causes are committed in it.
    const errors = await renderErrors(() => github.click());
    for (let waits = 0; github.querySelector('.auth-spinner') && waits < 100; waits += 1) {
      errors.push(...await renderErrors(() => new Promise(resolve => setTimeout(resolve, 50))));
    }
    observer.disconnect();

    assert.deepEqual(errors, [], 'nothing is thrown while the icon swaps');
    assert.ok(spinnerShown, 'the spinner showed while the attempt ran');
    assert.equal(github.querySelector('.auth-spinner'), null, 'the mark is back once the attempt ended');
    assert.match(github.textContent ?? '', /\[es\] Continue with GitHub/, 'the label stays translated');
  } finally {
    console.error = logError;
    await app.stop();
  }
});

test('desktop welcome and privacy controls say your browser and this device instead of browser tabs', async t => {
  mockDesktop(() => null);
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); Reflect.deleteProperty(document, 'fonts'); });
  const app = await renderApp('/onboarding');
  try {
    const help = await screen.findByRole('link', { name: 'Help (opens in your browser)' });
    assert.equal(help.getAttribute('title'), 'Help (opens in your browser)');
    fireEvent.click(screen.getByRole('button', { name: 'Privacy' }));
    assert.ok(await screen.findByText('The desktop app does not send usage events to PostHog or Vercel Web Analytics. This switch saves your preference for this app only. It does not change your browser settings, feed personalization or author statistics.'));
    assert.equal(screen.queryByText(/persistent browser identifier/i), null);
    assert.ok(screen.getByText('Your choice is kept on this device.'));
    const policy = screen.getByRole('link', { name: /Privacy policy\s*\(opens in your browser\)/ });
    assert.equal(policy.textContent, 'Privacy policy (opens in your browser)');

    const blockStorage = t.mock.method(window.Storage.prototype, 'setItem', () => { throw new Error('blocked'); });
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => '',
      set: () => { throw new Error('blocked'); },
    });
    try {
      fireEvent.click(screen.getByRole('switch', { name: 'Allow usage analytics' }));
      const failure = await screen.findByText('Could not save your preference on this device. Your previous setting is unchanged.');
      assert.equal(failure.getAttribute('role'), 'status');
      assert.equal(screen.queryByText('Your choice is kept on this device.'), null);
    } finally {
      blockStorage.mock.restore();
      Reflect.deleteProperty(document, 'cookie');
    }
  } finally {
    await app.stop();
  }
});

test('web privacy popover keeps the browser wording for measurement, storage, failures and policy links', async t => {
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  t.after(() => Reflect.deleteProperty(document, 'fonts'));
  const app = await renderApp('/onboarding');
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'Privacy' }));
    assert.ok(await screen.findByText('PaperTok measures repeat visits, papers viewed and opened, and reading time. A persistent browser identifier connects visits across days and is linked to your account when you sign in.'));
    assert.ok(screen.getByText('Your choice is kept in this browser.'));
    const policy = screen.getByRole('link', { name: /Privacy policy\s*\(opens in a new tab\)/ });
    assert.equal(policy.textContent, 'Privacy policy (opens in a new tab)');

    const blockStorage = t.mock.method(window.Storage.prototype, 'setItem', () => { throw new Error('blocked'); });
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => '',
      set: () => { throw new Error('blocked'); },
    });
    try {
      fireEvent.click(screen.getByRole('switch', { name: 'Allow usage analytics' }));
      const failure = await screen.findByText('Not saved: this browser is blocking site storage, so analytics is unchanged.');
      assert.equal(failure.getAttribute('role'), 'status');
      assert.equal(screen.queryByText('Your choice is kept in this browser.'), null);
    } finally {
      blockStorage.mock.restore();
      Reflect.deleteProperty(document, 'cookie');
    }
  } finally {
    await app.stop();
  }
});
