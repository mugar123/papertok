import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { BrowserRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { loadDesktopSidebar } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import type { LibraryState } from '../../context/library-entry.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { getPublicPaperPath } from '../../utils/public-navigation.ts';
import { saveStoredLists } from '../../utils/user-scoped-storage.ts';
import { forgetOpenings, recordOpening } from '../../utils/opened-papers.ts';

function sidebar(
  { Sidebar, contexts }: Awaited<ReturnType<typeof loadDesktopSidebar>>,
  onOpenSearch?: () => void,
  { uid = 'sidebar-reader', ...feed }: {
    uid?: string;
    personalLibrary?: LibraryState['personalLibrary'];
    personalLibraryReady?: boolean;
    ensurePersonalLibrary?: () => Promise<void>;
  } = {},
) {
  return createElement(contexts.AuthContext.Provider, { value: { user: { uid, email: 'reader@example.test', photoURL: null } } },
    createElement(contexts.FeedContext.Provider, { value: {
      ensurePersonalLibrary() {},
      likedPaperIds: new Set(['a', 'b']),
      readPaperIds: new Set(['a', 'b', 'c']),
      readLaterStatus: 'ready',
      personalLibrary: { a: { readLater: true }, b: { readLater: false } },
      ...feed,
    } },
      createElement(contexts.ThemeContext.Provider, { value: { preference: 'system', setPreference() {} } },
        createElement(BrowserRouter, null, createElement(Sidebar, { onOpenSearch })))));
}

test('marking papers as read and loading Reading history never manufacture a recent opening', async t => {
  mockDesktop(() => {});
  const app = await loadDesktopSidebar();
  t.after(async () => {
    cleanup();
    forgetOpenings('another-reader');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    localStorage.removeItem('papertok_sidebar_collapsed');
    await app.close();
  });
  localStorage.setItem('papertok_sidebar_collapsed', '0');
  const ensurePersonalLibrary = t.mock.fn(() => Promise.resolve());
  const earlier = { paperId: 'a', readAt: '2021-11-15T10:00:00Z', readLater: true, paper: { title: 'Earlier read', doi: '10.5555/a' } };
  const tree = (personalLibrary: LibraryState['personalLibrary'], personalLibraryReady = false, uid?: string) =>
    createElement(app.CustomFeedsContext, { value: { feeds: [], status: 'ready' } },
      sidebar(app, undefined, { uid, personalLibrary, personalLibraryReady, ensurePersonalLibrary }));
  const { rerender } = render(tree({ a: earlier }));
  assert.ok(!screen.queryByRole('list', { name: 'Recent papers' }));
  const current = { paperId: 'b', readAt: new Date().toISOString(), paper: { title: 'Current read', doi: '10.5555/b' } };
  rerender(tree({ a: earlier, b: current }));
  assert.ok(!screen.queryByRole('link', { name: 'Current read' }));
  assert.ok(!screen.queryByRole('link', { name: 'Earlier read' }));
  rerender(tree({ a: earlier, b: current }, true));
  assert.ok(!screen.queryByRole('list', { name: 'Recent papers' }));
  recordOpening('another-reader', { title: 'Optical signals', id: 'W13' });
  rerender(tree({}, false, 'another-reader'));
  const shortcut = screen.getByRole('link', { name: 'Optical signals' });
  assert.equal(shortcut.getAttribute('href'), getPublicPaperPath('openalex', 'W13'));
  rerender(tree({ a: earlier, b: current }, true));
  assert.ok(!screen.queryByRole('list', { name: 'Recent papers' }));
  assert.equal(ensurePersonalLibrary.mock.callCount(), 0);
});

test('the sidebar shows library counts and remembers the choice to expand it across mounts', async (t) => {
  const app = await loadDesktopSidebar();
  t.after(async () => {
    cleanup();
    localStorage.removeItem('papertok_sidebar_collapsed');
    await app.close();
  });
  const tree = createElement(app.CustomFeedsContext, { value: { feeds: [], status: 'ready' } }, sidebar(app));

  localStorage.removeItem('papertok_sidebar_collapsed');
  render(tree);
  assert.equal(screen.getByRole('button', { name: 'Show sidebar' }).getAttribute('aria-expanded'), 'false');
  assert.equal(document.documentElement.dataset.sidebar, 'collapsed');
  fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
  assert.equal(screen.getByRole('button', { name: 'Hide sidebar' }).getAttribute('aria-expanded'), 'true');
  assert.equal(screen.getByRole('link', { name: 'Favorites, 2 papers' }).getAttribute('href'), '/lists/__favorites__');
  assert.equal(screen.getByRole('link', { name: 'Read later, 1 paper' }).getAttribute('href'), '/lists/__read_later__');
  assert.equal(screen.getByRole('link', { name: 'Reading history, 3 papers' }).getAttribute('href'), '/lists/__read__');
  const toggle = screen.getByRole('button', { name: 'Hide sidebar' });
  const original = window.location.href;
  for (const [path, fromReader] of [['/explorer/author/A1', true], ['/explorer/institution/I2', false], ['/paper/key', false]] as const) {
    act(() => {
      window.history.replaceState({ usr: { fromReader } }, '', path);
      window.dispatchEvent(new window.PopStateEvent('popstate'));
    });
    assert.equal(screen.getByRole('button', { name: 'Hide sidebar' }), toggle);
    assert.equal(document.documentElement.dataset.sidebar, 'open');
    assert.equal(document.documentElement.dataset.shell, 'sidebar');
  }
  cleanup();
  assert.equal(document.documentElement.dataset.shell, undefined);
  assert.equal(document.documentElement.dataset.sidebar, undefined);
  window.history.replaceState(null, '', original);
  render(tree);
  assert.ok(screen.getByRole('button', { name: 'Hide sidebar' }));
  fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }));
  cleanup();
  render(tree);
  assert.equal(screen.getByRole('button', { name: 'Show sidebar' }).getAttribute('aria-expanded'), 'false');
});

test('the sidebar toggles with Control+Command+S on macOS and Ctrl+B on Windows', async t => {
  mockDesktop(() => {});
  const app = await loadDesktopSidebar();
  t.after(async () => {
    cleanup();
    localStorage.removeItem('papertok_sidebar_collapsed');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await app.close();
  });
  const macKeys = { key: 's', ctrlKey: true, metaKey: true };
  const windowsKeys = { key: 'b', ctrlKey: true };
  for (const { platform, keys, others, announced, hint } of [
    { platform: 'macos', keys: macKeys, others: [windowsKeys, { key: 'b', metaKey: true }], announced: 'Control+Meta+S', hint: '⌃⌘S' },
    { platform: 'windows', keys: windowsKeys, others: [macKeys, { key: 's', ctrlKey: true }, { key: 'b', metaKey: true }], announced: 'Control+B', hint: 'Ctrl+B' },
  ]) {
    Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform });
    localStorage.setItem('papertok_sidebar_collapsed', '0');
    render(createElement(app.CustomFeedsContext, { value: { feeds: [], status: 'ready' } }, sidebar(app)));
    const toggle = screen.getByRole('button', { name: 'Hide sidebar' });
    assert.equal(toggle.title, `Hide sidebar (${hint})`);
    assert.equal(toggle.getAttribute('aria-keyshortcuts'), announced);
    for (const other of others) fireEvent.keyDown(window, other);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(fireEvent.keyDown(window, keys), false);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    cleanup();
  }
});

test('My lists and Recent papers fold on their own, and stay folded the next time', async t => {
  mockDesktop(() => {});
  const app = await loadDesktopSidebar();
  const uid = 'folding-reader';
  t.after(async () => {
    cleanup();
    localStorage.clear();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await app.close();
  });
  localStorage.setItem('papertok_sidebar_collapsed', '0');
  saveStoredLists(uid, [{ id: 'l1', name: 'Cosmology', emoji: 'Folder', color: 'teal', paperIds: [], publicShareId: null }]);
  recordOpening(uid, { id: 'a', title: 'Opened paper', doi: '10.5555/a', authors: [], abstract: '' });
  const tree = createElement(app.CustomFeedsContext, { value: { feeds: [], status: 'ready' } }, sidebar(app, undefined, { uid }));
  const list = (name: string) => screen.getByRole('list', { name });
  render(tree);
  const lists = screen.getByRole('button', { name: 'Hide lists' });
  assert.ok(document.getElementById(lists.getAttribute('aria-controls')!)!.contains(list('Personal lists')));
  fireEvent.click(lists);
  assert.equal(screen.getByRole('button', { name: 'Show lists' }).getAttribute('aria-expanded'), 'false');
  assert.ok(list('Personal lists').closest('[inert]'));
  assert.ok(!list('Recent papers').closest('[inert]'));
  fireEvent.click(screen.getByRole('button', { name: 'Recent papers' }));
  assert.ok(list('Recent papers').closest('[inert]'));
  cleanup();
  render(tree);
  assert.ok(list('Recent papers').closest('[inert]'));
  fireEvent.click(screen.getByRole('button', { name: 'Show lists' }));
  assert.ok(!list('Personal lists').closest('[inert]'));
});

test('sidebar menus target the current feed, quick search and built-in lists without copying private URLs', async t => {
  const original = window.location.href;
  const media = window.matchMedia;
  window.matchMedia = query => query.includes('759px') ? { ...media(query), matches: true } : media(query);
  mockDesktop(() => {});
  Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  const app = await loadDesktopSidebar();
  t.after(async () => {
    cleanup();
    window.matchMedia = media;
    window.history.replaceState(null, '', original);
    for (const name of ['paperTokDesktop', 'DOMRect', 'HTMLAnchorElement', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    await app.close();
  });
  const calls: string[] = [];
  const feeds = {
    feeds: [{ id: 'f_91', name: 'Geometry' }], status: 'ready',
    openFeedEditor: (target?: { feedId: string }) => calls.push(target?.feedId ?? 'new'),
  };
  window.history.replaceState(null, '', '/feeds/f_91');
  render(createElement(app.CustomFeedsContext, { value: feeds },
    createElement(app.DesktopNavigationContext, { value: new DesktopNavigation(history) },
      createElement(app.DesktopPageMenu, null, sidebar(app, () => { calls.push('search'); })))));
  const closed = () => waitFor(() => assert.ok(!screen.queryByRole('menu')));
  fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
  const home = screen.getByRole('link', { name: 'Home' });
  fireEvent.contextMenu(home, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Home actions' });
  assert.ok(!screen.queryByRole('menuitem', { name: 'Copy link' }));
  assert.ok(screen.getByRole('menuitem', { name: /New feed/ }));
  fireEvent.keyDown(menu, { key: 'e', metaKey: true });
  await closed();
  assert.deepEqual(calls, ['f_91']);
  const search = screen.getByRole('link', { name: 'Search' });
  fireEvent.click(search, { ctrlKey: true, detail: 1 });
  const quick = await screen.findByRole('menuitem', { name: /Quick search/ });
  assert.equal(quick.hasAttribute('aria-keyshortcuts'), false);
  assert.equal(screen.getByRole('menuitem', { name: 'Open Search' }).getAttribute('aria-keyshortcuts'), 'Meta+K');
  fireEvent.pointerDown(quick, { button: 0 });
  fireEvent.click(quick);
  await closed();
  assert.deepEqual(calls, ['f_91', 'search']);
  assert.equal(window.location.pathname, '/feeds/f_91');
  assert.equal(document.documentElement.dataset.sidebar, 'overlay');
  assert.ok(document.activeElement === search);
  const lists = screen.getByRole('link', { name: 'My lists' });
  lists.focus();
  fireEvent.keyDown(lists, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: /Read later/ }));
  await closed();
  assert.equal(window.location.pathname, '/lists/__read_later__');
  assert.equal(document.documentElement.dataset.sidebar, 'collapsed');
  assert.ok(document.activeElement === screen.getByRole('button', { name: 'Show sidebar' }));
  fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
  const favorites = screen.getByRole('link', { name: 'Favorites, 2 papers' });
  favorites.focus();
  fireEvent.keyDown(favorites, { key: 'ContextMenu' });
  const favoriteMenu = await screen.findByRole('menu', { name: 'Favorites actions' });
  assert.ok(!screen.queryByRole('menuitem', { name: /My lists/ }));
  assert.ok(!screen.queryByRole('menuitem', { name: /Copy link|Delete|Rename/ }));
  fireEvent.keyDown(favoriteMenu, { key: 'o', metaKey: true });
  await closed();
  assert.equal(window.location.pathname, '/lists/__favorites__');
  assert.ok(document.activeElement === screen.getByRole('button', { name: 'Show sidebar' }));

  act(() => {
    window.history.pushState(null, '', '/search');
    window.dispatchEvent(new window.PopStateEvent('popstate'));
  });
  fireEvent.click(screen.getByRole('button', { name: 'Show sidebar' }));
  assert.equal(document.documentElement.dataset.sidebar, 'overlay');
  assert.ok(fireEvent.keyDown(window, { key: 'k', metaKey: true }), 'Search still receives the shortcut');
  assert.equal(document.documentElement.dataset.sidebar, 'collapsed');
});

test('account menu labels the open-source link for a new tab on web and your browser on desktop', async t => {
  Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  const app = await loadDesktopSidebar();
  t.after(async () => {
    cleanup();
    localStorage.removeItem('papertok_sidebar_collapsed');
    for (const name of ['paperTokDesktop', 'DOMRect', 'HTMLAnchorElement']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    await app.close();
  });

  for (const desktop of [false, true]) {
    if (desktop) mockDesktop(() => {});
    else Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    localStorage.setItem('papertok_sidebar_collapsed', '0');
    render(createElement(app.CustomFeedsContext, { value: { feeds: [], status: 'ready' } }, sidebar(app)));
    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    const openSource = await screen.findByRole('menuitem', {
      name: desktop ? /PaperTok is open source\s*\(opens in your browser\)/ : /PaperTok is open source\s*\(opens in a new tab\)/,
    });
    assert.equal(openSource.querySelector('.visually-hidden')?.textContent, desktop ? '(opens in your browser)' : '(opens in a new tab)');
    cleanup();
  }
});
