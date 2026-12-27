import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { BrowserRouter, useNavigate } from 'react-router-dom';
import { act, cleanup, render } from '@testing-library/react';
import { loadRouteAnnouncer } from '../../../tests/dom/component-modules.ts';
import { liveRoute } from '../pdf/cited-paper-route.ts';

for (const initialPath of ['/', '/feed']) test(`the desktop redirect from ${initialPath} announces only the screen the session opens`, async t => {
  const { RouteAnnouncer, CustomFeedsContext, close } = await loadRouteAnnouncer();
  const before = window.location.pathname;
  window.history.replaceState(null, '', initialPath);
  t.after(async () => {
    cleanup();
    window.history.replaceState(null, '', before);
    await close();
  });
  let go: (path: string) => void = () => {};
  function Navigator() {
    const navigate = useNavigate();
    go = path => { void navigate(path); };
    return null;
  }
  const app = (waitingForSession: boolean) => createElement(BrowserRouter, null,
    createElement(CustomFeedsContext.Provider, { value: { feeds: [] } },
      createElement<{ waitingForSession: boolean }>(RouteAnnouncer, { waitingForSession }), createElement(Navigator)),
    createElement('div', { id: 'main-content', tabIndex: -1 }));
  const view = render(app(initialPath === '/feed'));
  const status = view.getByRole('status');
  if (initialPath === '/') {
    view.rerender(app(true));
    await act(async () => go('/feed'));
  }
  assert.equal(status.textContent, '');
  assert.notEqual(document.activeElement, document.getElementById('main-content'));
  await act(async () => go('/onboarding'));
  view.rerender(app(false));
  assert.equal(status.textContent, 'Welcome');
  assert.equal(document.activeElement, document.getElementById('main-content'));
  await act(async () => go('/feed'));
  assert.equal(status.textContent, 'For you');
});

test('a route change moves focus to the page, except Back to the entry the uncovered Mac reader was opened over', async (t) => {
  const { RouteAnnouncer, CustomFeedsContext, close } = await loadRouteAnnouncer();
  const before = window.location.pathname;
  // The window's first entry, which history gives no key.
  window.history.replaceState(null, '', '/feed');
  t.after(async () => {
    cleanup();
    window.history.replaceState(null, '', before);
    await close();
  });
  let go: (path: string) => void = () => {};
  function Navigator() {
    const navigate = useNavigate();
    go = (path) => { void navigate(path); };
    return null;
  }
  render(createElement(BrowserRouter, null,
    createElement(CustomFeedsContext.Provider, { value: { feeds: [] } }, createElement(RouteAnnouncer), createElement(Navigator)),
    createElement('div', { id: 'main-content', tabIndex: -1 })));
  const main = document.getElementById('main-content');
  // The reader opened over the feed, which an earlier Back has already uncovered once (pdf-viewer.tsx).
  const reader = document.createElement('div');
  reader.className = 'pdf-overlay';
  reader.setAttribute('data-open', '');
  reader.setAttribute('data-arrival', 'reveal');
  reader.dataset.openedOver = liveRoute().key;
  const link = document.createElement('a');
  link.href = '#';
  reader.append(link);
  document.body.append(reader);
  t.after(() => reader.remove());
  // An author's page opened from a link in it: focus moves to the page.
  link.focus();
  act(() => go('/explorer/author/A1'));
  assert.ok(document.activeElement === main, 'focus moves to the page opened from the reader');
  // Back uncovers the reader, which has put focus back on that link: it stays there.
  link.focus();
  await act(async () => {
    const popped = new Promise<void>((resolve) => { window.addEventListener('popstate', () => resolve(), { once: true }); });
    window.history.back();
    await popped;
  });
  assert.equal(window.location.pathname, '/feed');
  assert.ok(document.activeElement === link, 'focus stays on the link in the uncovered reader');
  // Any other step moves focus to the page, as it always has.
  act(() => go('/paper/abc'));
  assert.ok(document.activeElement === main, 'focus moves to the next page');
});

test('Back to the entry a Mac reader is being uncovered over leaves focus for that reader to take', async (t) => {
  const { RouteAnnouncer, CustomFeedsContext, close } = await loadRouteAnnouncer();
  const before = window.location.pathname;
  window.history.replaceState(null, '', '/feed');
  t.after(async () => {
    cleanup();
    window.history.replaceState(null, '', before);
    await close();
  });
  let go: (path: string) => void = () => {};
  function Navigator() {
    const navigate = useNavigate();
    go = (path) => { void navigate(path); };
    return null;
  }
  render(createElement(BrowserRouter, null,
    createElement(CustomFeedsContext.Provider, { value: { feeds: [] } }, createElement(RouteAnnouncer), createElement(Navigator)),
    createElement('div', { id: 'main-content', tabIndex: -1 }),
    createElement('button', { id: 'elsewhere' })));
  const openedOver = liveRoute().key;
  act(() => go('/explorer/author/A1'));
  // Back slides the page off the reader parked under it, which wakes once uncovered (pdf-viewer.tsx).
  const reader = document.createElement('div');
  reader.className = 'pdf-overlay';
  reader.dataset.openedOver = openedOver;
  reader.setAttribute('data-uncovering', '');
  document.body.append(reader);
  t.after(() => reader.remove());
  const elsewhere = document.getElementById('elsewhere')!;
  elsewhere.focus();
  await act(async () => {
    const popped = new Promise<void>((resolve) => { window.addEventListener('popstate', () => resolve(), { once: true }); });
    window.history.back();
    await popped;
  });
  assert.equal(window.location.pathname, '/feed');
  assert.ok(document.activeElement === elsewhere, 'focus is not taken to the page under the reader');
  // Awake and gone again, any other step moves focus to the page.
  reader.removeAttribute('data-uncovering');
  act(() => go('/paper/abc'));
  assert.ok(document.activeElement === document.getElementById('main-content'), 'focus moves to the next page');
});

for (const slot of ['page', 'title bar']) test(`entering Search leaves the cursor in its ${slot} field`, async t => {
  const { RouteAnnouncer, CustomFeedsContext, close } = await loadRouteAnnouncer();
  const before = window.location.pathname;
  window.history.replaceState(null, '', '/feed');
  t.after(async () => {
    cleanup();
    window.history.replaceState(null, '', before);
    await close();
  });
  let go: (path: string) => void = () => {};
  function Page() {
    const navigate = useNavigate();
    go = path => { void navigate(path); };
    return window.location.pathname === '/search'
      ? createElement('input', { type: 'search', className: 'search-input', autoFocus: true })
      : null;
  }
  render(createElement(BrowserRouter, null,
    createElement(CustomFeedsContext.Provider, { value: { feeds: [] } }, createElement(RouteAnnouncer)),
    createElement('div', { className: 'dt-field' }, slot === 'title bar' && createElement(Page)),
    createElement('div', { id: 'main-content', tabIndex: -1 }, slot === 'page' && createElement(Page))));
  act(() => go('/search'));
  assert.ok(document.activeElement === document.querySelector('input[type="search"]'));
  act(() => go('/feed'));
  assert.ok(document.activeElement === document.getElementById('main-content'));
});
