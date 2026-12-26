import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast, Toaster } from 'sonner';
import { loadPublicListPage } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';

const shareId = 'c0ffee00c0ffee00c0ffee00c0ffee00';
const url = 'http://localhost/public/list/' + shareId;

async function visit(t: TestContext, desktop = false) {
  if (desktop) {
    mockDesktop(() => null);
    Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
    Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement, matchMedia: window.matchMedia });
  }
  const { PublicListPage, AuthContext, LanguageContext, AnalyticsContext, firestoreRest, forgetAccountToasts,
    DesktopPageMenu, DesktopNavigationContext, close } = await loadPublicListPage();
  t.after(async () => {
    cleanup();
    toast.dismiss();
    Reflect.deleteProperty(navigator, 'clipboard');
    Reflect.deleteProperty(navigator, 'share');
    Reflect.deleteProperty(document, 'execCommand');
    if (desktop) {
      Reflect.deleteProperty(document, 'fonts');
      for (const name of ['paperTokDesktop', 'DOMRect', 'HTMLAnchorElement', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    }
    await close();
  });
  const papers = desktop ? [{ id: 'W42', title: 'Starlight', authors: ['Ada Example', 'Wei Zhang'] }] : [];
  t.mock.method(firestoreRest, 'getDocument', async () => ({ exists: true, id: shareId, data: { title: 'Optics', papers, paperCount: papers.length } }));
  const methods: string[] = [];
  const trackEvent = (_event: string, data: { method: string }) => methods.push(data.method);
  forgetAccountToasts('reader');
  const page = createElement(PublicListPage, { shareId });
  const view = render(createElement(MemoryRouter, null,
    createElement(Toaster),
    createElement(AuthContext.Provider, { value: { user: { uid: 'reader' }, onboardingComplete: true } },
      createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent } }, desktop
          ? createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) }, createElement(DesktopPageMenu, null, page))
          : page)))));
  const share = await screen.findByRole('button', { name: 'Share' });
  return { view, share, methods, forgetAccountToasts, notifications: within(screen.getByRole('region', { name: /Notifications/ })) };
}

test('each author on a public list keeps the paper reference and copies only that name or the public link', async t => {
  await visit(t, true);
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { copied.push(value); },
  } });
  const author = screen.getByRole('link', { name: 'Wei Zhang' });
  assert.equal(author.getAttribute('href'), '/explorer/author/Wei%20Zhang?paper=openalex%3AW42');
  author.focus();
  fireEvent.keyDown(author, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Author actions' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Open author' }));
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Back' }), null);
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await waitFor(() => assert.ok(!screen.queryByRole('menu') && document.activeElement === author));
  assert.deepEqual(copied, ['Wei Zhang']);
  fireEvent.contextMenu(screen.getByRole('link', { name: 'Ada Example' }), { button: 2 });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'Copy link' }), { key: 'C', metaKey: true, shiftKey: true });
  await waitFor(() => assert.equal(copied.length, 2));
  const link = new URL(copied[1]);
  assert.equal(link.pathname, '/public/entity/author/Ada%20Example');
  assert.equal(link.searchParams.get('paper'), 'openalex:W42');
});

test('sharing a list offers its selectable URL in Notifications on copy failure, then replaces it on retry', async t => {
  const { share, methods, notifications } = await visit(t);
  const copied: string[] = [];
  let allowed = false;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => {
      if (!allowed) throw new DOMException('Denied', 'NotAllowedError');
      copied.push(value);
    },
  } });
  Object.defineProperty(document, 'execCommand', { configurable: true, value: () => false });
  share.focus();
  fireEvent.click(share);
  const fallback = await notifications.findByRole<HTMLInputElement>('textbox', { name: 'Public link' });
  assert.ok(document.activeElement === share);
  assert.equal(fallback.value, url);
  assert.ok(fallback.readOnly);
  fallback.focus();
  assert.equal(fallback.selectionStart, 0);
  assert.equal(fallback.selectionEnd, url.length);
  assert.deepEqual(methods, []);

  allowed = true;
  share.focus();
  fireEvent.click(share);
  const confirmation = await notifications.findByText('Public link copied');
  await waitFor(() => assert.ok(!notifications.queryByRole('textbox')));
  assert.deepEqual(copied, [url]);
  assert.deepEqual(methods, ['clipboard']);
  assert.ok(document.activeElement === share);
  assert.equal(toast.getToasts().length, 1);

  toast.dismiss(toast.getToasts()[0].id);
  await waitFor(() => assert.equal(confirmation.closest('li')?.dataset.removed, 'true'));
  fireEvent.click(share);
  await waitFor(() => assert.ok(!confirmation.isConnected));
  assert.ok(notifications.getByText('Public link copied'));
  assert.deepEqual(copied, [url, url]);
});

test('native sharing stays silent on cancellation and ignores an answer after an account switch', async t => {
  const { share, methods, forgetAccountToasts, notifications } = await visit(t);
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { copied.push(value); },
  } });
  let fail!: (name: string) => void;
  let finish!: () => void;
  Object.defineProperty(navigator, 'share', { configurable: true, value:
    () => new Promise<void>((resolve, reject) => {
      fail = name => reject(new DOMException('Share sheet closed', name));
      finish = resolve;
    }),
  });
  fireEvent.click(share);
  assert.equal(share.getAttribute('aria-busy'), 'true');
  await act(async () => fail('AbortError'));
  assert.equal(share.getAttribute('aria-busy'), 'false');
  assert.equal(toast.getToasts().length, 0);
  assert.deepEqual(methods, []);
  fireEvent.click(share);
  await act(async () => finish());
  await notifications.findByText('Public link shared');
  assert.deepEqual(methods, ['native']);
  fireEvent.click(share);
  forgetAccountToasts('another');
  await act(async () => fail('NotAllowedError'));
  assert.deepEqual(copied, []);
  assert.deepEqual(methods, ['native']);
  assert.equal(toast.getToasts().length, 0);
});

test('leaving a shared list keeps its completed copy confirmation in the notification stack', async t => {
  const { view, share, notifications } = await visit(t);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async () => {},
  } });
  fireEvent.click(share);
  await notifications.findByText('Public link copied');
  view.unmount();
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Public link copied']);
});
