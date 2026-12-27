import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Toaster, toast } from 'sonner';
import { loadPaperCard } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { desktopReadingKey } from '../../utils/desktop-reading-cache.ts';
import type { FollowInput } from '../../utils/following.ts';
import { decodePaperKey } from '../../utils/public-navigation.ts';

const paper = paperLegacyAdapter({
  id: '2611.00024', title: 'Optical signals', abstract: 'A series of weak pulses.',
  authors: [{ name: 'Ada Example', id: 'https://openalex.org/A42' }, { name: 'Wei Zhang' }, { name: 'Josiah Carberry', orcid: '0000-0002-1825-0097' }, { name: 'Fourth author' }],
  primaryTopic: { id: 'https://openalex.org/T234', display_name: 'Signal analysis' },
  concepts: [{ id: 'https://openalex.org/C39', display_name: 'Optical beams' }],
});

async function card(t: TestContext, { guest = false, signedIn = false, narrow = false, refuse = false, inFeed = false, article = paper, surface = 'feed',
  like = () => Promise.resolve() } = {}) {
  mockDesktop(() => null);
  const worker = stubWorker();
  const { PaperCard, AuthContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider,
    DesktopNavigationContext, DesktopPageMenu, forgetAccountToasts, auth, close } = await loadPaperCard();
  forgetAccountToasts(guest ? null : 'reader');
  const copies: string[] = [];
  const follows: FollowInput[] = [];
  const calls: string[] = [];
  const matchMedia = window.matchMedia;
  if (narrow) t.mock.method(window, 'matchMedia', (query: string) => ({
    ...matchMedia(query), matches: query === '(max-width: 767px)' || matchMedia(query).matches,
  }));
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { copies.push(value); },
  } });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { HTMLAnchorElement: window.HTMLAnchorElement, DOMRect: window.DOMRect, matchMedia: window.matchMedia });
  t.after(async () => {
    cleanup();
    toast.dismiss();
    worker.stop();
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    for (const key of ['paperTokDesktop', 'HTMLAnchorElement', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, key);
    await close();
  });
  function Page() {
    const location = useLocation();
    return createElement('output', { 'aria-label': 'Page' }, location.pathname + location.search);
  }
  const navigation = new DesktopNavigation(history);
  type Campus = { domain: string; name: string };
  let institution: Campus | null = null;
  let abstractLoading = false;
  const tree = (pending = false, liked = false, saved = false) => {
    const following = {
      followedByType: {}, loading: false, isFollowPending: () => pending,
      isFollowing: (input: FollowInput) => input.id === 'T234',
      toggleFollow: async (input: FollowInput) => {
        follows.push(input);
        if (refuse) throw new Error('Offline');
        return input.id !== 'T234';
      },
    };
    const item = createElement(PaperCard, {
      paper: article, analyticsSurface: surface, publicMode: guest, isLiked: liked, isSaved: saved, marksUnknown: pending,
      // The DOM loader's narrow props omit the feed position and pending state.
      ...(inFeed ? { position: 1, abstractLoading } : {}),
      onAuthRequired: reason => calls.push(reason),
      onOpenPdf: (item: Paper) => calls.push('read ' + item.id),
      onSaveToList: () => calls.push('save'),
      onPickList: () => calls.push('organize'),
      onLike: (_item, surface, options) => {
        calls.push('like ' + surface);
        return options?.throwOnError ? like() : like().catch(() => {});
      },
    });
    return createElement(MemoryRouter, null,
      createElement(AuthContext.Provider, { value: { user: guest ? null : { uid: 'reader' }, institution } },
        createElement(FollowingContext.Provider, { value: following },
          createElement(AnalyticsContext.Provider, { value: { trackEvent: async () => {} } },
            createElement(LanguageProvider, null,
              createElement(SimilarFeedContext.Provider, { value: {
                openSimilar: (item: Paper, button: HTMLElement) => calls.push(item.id + ' ' + button.getAttribute('aria-label')),
              } },
                createElement(DesktopNavigationContext, { value: navigation },
                  createElement(DesktopPageMenu, null, item, createElement(Page)))))))));
  };
  if (signedIn) auth.currentUser = { uid: 'reader', getIdToken: async () => 'session' };
  const view = render(tree());
  return {
    copies, follows, calls,
    connect: (next: Campus | null) => { institution = next; view.rerender(tree()); },
    updateArticle: (next: Paper) => { article = next; view.rerender(tree()); },
    waitForAbstract: (next: boolean) => { abstractLoading = next; view.rerender(tree()); },
    page: () => screen.getByLabelText('Page').textContent,
    authors: screen.getByRole('button', { name: /show all 4 authors/ }),
    pending: (next: boolean) => view.rerender(tree(next)),
    liked: (next: boolean) => view.rerender(tree(false, next)),
    saved: (next: boolean) => view.rerender(tree(false, false, next)),
    forgetAccountToasts, auth, worker,
  };
}

const dismissed = () => waitFor(() => assert.ok(!screen.queryByRole('menu')));

test('Recent papers records a standalone card when its title arrives and ignores stale account updates', async t => {
  const key = desktopReadingKey('reader', 'opened');
  t.after(() => localStorage.clear());
  const { updateArticle, auth } = await card(t, {
    signedIn: true, surface: 'search', article: { ...paper, title: 'Untitled paper' },
  });
  assert.equal(localStorage.getItem(key), null);
  updateArticle(paper);
  const saved = localStorage.getItem(key);
  assert.ok(saved?.includes(paper.title));
  auth.currentUser = { uid: 'other', getIdToken: async () => 'other' };
  updateArticle({ ...paper, id: 'W43', title: 'Another signal' });
  assert.equal(localStorage.getItem(key), saved);
  assert.equal(localStorage.getItem(desktopReadingKey('other', 'opened')), null);
});

test('Recent papers ignores feed impressions and failed external launches until the browser accepts Read article', async t => {
  const key = desktopReadingKey('reader', 'opened');
  t.after(() => localStorage.clear());
  const { updateArticle } = await card(t, { signedIn: true, inFeed: true });
  const pdfUrl = 'https://journals.example.test/article.pdf';
  updateArticle({ ...paper, id: 'W43', arxivId: '', pdfUrl, title: 'Journal paper' });
  assert.equal(localStorage.getItem(key), null);
  const requests: unknown[] = [];
  mockDesktop((command, args) => {
    if (command !== 'open_browser_link') return;
    requests.push(args.href);
    if (requests.length === 1) throw new Error('No browser available');
  });
  const read = screen.getByRole('button', { name: 'Read article' });
  await act(async () => { fireEvent.click(read); });
  assert.deepEqual(requests, [pdfUrl]);
  assert.equal(localStorage.getItem(key), null);
  await act(async () => { fireEvent.click(read); });
  assert.deepEqual(requests, [pdfUrl, pdfUrl]);
  assert.ok(localStorage.getItem(key)?.includes('Journal paper'));
});

function openSeriesSelection(t: TestContext, words: HTMLElement) {
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(0, 0, 200, 30)] });
  t.after(() => Reflect.deleteProperty(window.Range.prototype, 'getClientRects'));
  const text = words.firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 2, text, 8);
  const press = { clientX: 10, clientY: 10, button: 2 };
  fireEvent.mouseDown(words, press);
  fireEvent.contextMenu(words, press);
}

test('a desktop feed card keeps the abstract selectable under its heading, and opens the full text on request', async t => {
  const { calls } = await card(t, { inFeed: true, article: { ...paper, sourceType: 'conference', conference: 'NeurIPS' } });
  const preview = screen.getByRole('group', { name: 'Abstract' });
  assert.ok(within(preview).getByText(paper.abstract));
  assert.ok(screen.getByRole('heading', { name: 'Abstract' }));
  assert.ok(!screen.queryByRole('button', { name: 'View abstract' }));
  assert.ok(!screen.queryByRole('button', { name: 'Next paper' }));
  assert.ok(screen.getByText('NeurIPS'));
  preview.focus();
  fireEvent.keyDown(preview, { key: 'a', metaKey: true });
  assert.equal(window.getSelection()?.toString(), paper.abstract);
  window.getSelection()!.removeAllRanges();
  fireEvent.click(preview);
  assert.ok(!screen.queryByRole('dialog'));
  const trigger = screen.getByRole('button', { name: 'Read full abstract' });
  trigger.focus();
  fireEvent.click(trigger);
  assert.ok(!screen.queryByRole('dialog'));
  assert.ok(document.activeElement === preview);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  fireEvent.keyDown(preview, { key: 'Escape' });
  assert.ok(document.activeElement === trigger);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('button', { name: 'Read article' }));
  await waitFor(() => assert.deepEqual(calls, ['read 2611.00024']));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog')));
});

test('a desktop feed card reserves space for a pending abstract and distinguishes a missing one', async t => {
  const { waitForAbstract, updateArticle } = await card(t, { inFeed: true, article: { ...paper, abstract: '' } });
  assert.equal(document.querySelector('.pc-feed-missing')?.textContent, 'No abstract to show');
  waitForAbstract(true);
  assert.ok(document.querySelectorAll('.sk-feed-lines .sk-block').length > 1);
  assert.ok(!document.querySelector('.pc-feed-missing'));
  assert.ok(!screen.queryByRole('button', { name: 'Read full abstract' }));
  assert.ok(screen.getByRole('button', { name: 'Read article' }));
  updateArticle(paper);
  assert.ok(!document.querySelector('.sk-feed-lines, .pc-feed-missing'));
  assert.ok(screen.getByText(paper.abstract));
});

test('Read full abstract expands in place, keeping selection, focus and reading actions on the same card', async t => {
  const { calls, copies, saved } = await card(t, { inFeed: true });
  const region = screen.getByRole('group', { name: 'Abstract' });
  const words = within(region).getByText(paper.abstract);
  const trigger = screen.getByRole('button', { name: 'Read full abstract' });
  assert.equal(trigger.getAttribute('aria-controls'), region.id);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  trigger.focus();
  fireEvent.click(trigger);
  assert.ok(!screen.queryByRole('dialog', { name: 'Abstract' }));
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(document.activeElement, region);
  assert.equal(screen.getByRole('button', { name: 'Show less' }), trigger);
  assert.equal(screen.getByText(paper.abstract), words);
  fireEvent.keyDown(region, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy abstract' }));
  await dismissed();
  assert.deepEqual(copies, [paper.abstract]);
  assert.ok(words.isConnected);
  openSeriesSelection(t, words);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy selected text' }));
  await dismissed();
  assert.deepEqual(copies, [paper.abstract, 'series']);
  window.getSelection()!.removeAllRanges();
  fireEvent.contextMenu(words, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Read article' }));
  await dismissed();
  assert.deepEqual(calls, ['read 2611.00024']);
  const read = screen.getByRole('button', { name: 'Read article' });
  read.focus();
  fireEvent.keyDown(read, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Reading actions' });
  fireEvent.keyDown(menu, { key: 'o', metaKey: true });
  await dismissed();
  assert.deepEqual(calls, ['read 2611.00024', 'read 2611.00024']);
  saved(true);
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Read article' }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Organize paper…' }));
  await dismissed();
  assert.deepEqual(calls, ['read 2611.00024', 'read 2611.00024', 'organize']);
  region.scrollTop = 320;
  fireEvent.click(trigger);
  assert.equal(region.scrollTop, 0);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(document.activeElement, trigger);
  assert.equal(screen.getByText(paper.abstract), words);
});

test('a paper accepts keyboard actions with the menu closed and never removes a save on Command-S', async t => {
  const { calls, copies, saved, pending } = await card(t);
  const key = (key: string, shiftKey = false) => fireEvent.keyDown(document.body, { key, shiftKey, metaKey: true });
  pending(true);
  key('s');
  key('l');
  assert.deepEqual(calls, []);
  pending(false);
  key('S', true);
  key('l');
  key('s');
  saved(true);
  assert.equal(screen.getByRole('button', { name: 'Save' }).getAttribute('aria-pressed'), 'true');
  assert.equal(key('s'), false);
  key('o');
  assert.deepEqual(calls, ['organize', 'like feed', 'save', 'organize', 'read 2611.00024']);
  key('C', true);
  assert.equal(decodePaperKey(new URL(copies[0]).pathname.split('/').at(-1)!), 'arxiv:2611.00024');
  key('i');
  const about = await screen.findByRole('dialog', { name: /About this paper/ });
  fireEvent.keyDown(about, { key: 'S', metaKey: true, shiftKey: true });
  assert.equal(calls.length, 5);
  fireEvent.keyDown(about, { key: 'Escape' });
  const more = screen.getByRole('button', { name: 'More actions', hidden: true });
  await waitFor(() => assert.ok(document.activeElement === more));
  fireEvent.keyDown(more, { key: 'o', metaKey: true });
  assert.deepEqual(calls.slice(5), ['read 2611.00024']);
});

test('Option-Command-Z checks Zotero on demand and sends only on an explicit press with a known connection', async t => {
  const { auth, worker, saved } = await card(t);
  t.after(() => window.localStorage.clear());
  auth.currentUser = { uid: 'reader', getIdToken: async () => 'session' };
  const status = worker.hold('/zotero/status');
  const send = worker.hold('/zotero/send');
  const requests: string[] = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/zotero/status') requests.push('check ' + url.searchParams.get('paperId'));
    if (url.pathname === '/zotero/send') requests.push('send ' + JSON.parse(String(init?.body)).paper.id);
    if (url.pathname === '/resources/full-text') requests.push('full text');
    return fetch(input, init);
  };
  const shortcut = { key: 'Ω', code: 'KeyZ', altKey: true, metaKey: true };
  saved(false);
  const field = document.body.appendChild(document.createElement('textarea'));
  t.after(() => field.remove());
  assert.ok(fireEvent.keyDown(field, shortcut));
  assert.ok(fireEvent.keyDown(document.body, { key: 'z', metaKey: true }));
  assert.ok(fireEvent.keyDown(document.body, { key: 'c', metaKey: true }));
  fireEvent.keyDown(document.body, { ...shortcut, repeat: true });
  assert.equal(screen.queryByRole('dialog'), null);
  assert.deepEqual(requests, []);

  assert.equal(fireEvent.keyDown(document.body, shortcut), false);
  const citation = within(await screen.findByRole('dialog', { name: /About this paper/ }));
  assert.ok(citation.getByRole('tab', { name: 'Cite', selected: true }));
  const waiting = citation.getByRole('button', { name: 'Zotero', description: /Checking/ });
  await waitFor(() => assert.ok(document.activeElement === waiting));
  assert.equal(waiting.getAttribute('aria-disabled'), 'true');
  fireEvent.click(waiting);
  await status.requested();
  await act(async () => status.answer({ connected: true, username: null, sentAt: null }));
  const ready = citation.getByRole('button', { name: 'Send to Zotero' });
  assert.ok(document.activeElement === ready);
  assert.deepEqual(requests, ['check 2611.00024']);
  fireEvent.keyDown(ready, { key: 'Escape' });
  const more = await screen.findByRole('button', { name: 'More actions' });
  await waitFor(() => assert.ok(document.activeElement === more));

  const selection = window.getSelection()!;
  selection.selectAllChildren(screen.getByText('A series of weak pulses.'));
  assert.ok(fireEvent.keyDown(more, shortcut));
  selection.removeAllRanges();
  assert.equal(fireEvent.keyDown(more, shortcut), false);
  fireEvent.keyDown(more, shortcut);
  await send.requested();
  await act(async () => send.answer({ sentAt: '2026-11-25T10:00:00Z', highlights: 0 }));
  auth.currentUser = { uid: 'another-reader', getIdToken: async () => 'another-session' };
  saved(false);
  assert.ok(fireEvent.keyDown(more, shortcut));
  assert.deepEqual(requests, ['check 2611.00024', 'send 2611.00024']);
});

test('focus on a card control only changes the shortcuts while its menu is open', async t => {
  const { calls } = await card(t);
  for (const name of ['Save', 'Like', 'More actions']) {
    const control = screen.getByRole('button', { name });
    control.focus();
    fireEvent.keyDown(control, { key: 'o', metaKey: true });
  }
  const connections = screen.getByRole('button', { name: 'Connections' });
  connections.focus();
  fireEvent.keyDown(connections, { key: 'l', metaKey: true });
  assert.deepEqual(calls, ['read 2611.00024', 'read 2611.00024', 'read 2611.00024', 'like feed']);
});

test('a card leaves editing, selections and open menus alone', async t => {
  const { calls, copies } = await card(t);
  const organize = { key: 'S', shiftKey: true, metaKey: true };
  const field = document.body.appendChild(document.createElement('textarea'));
  try {
    assert.ok(fireEvent.keyDown(field, organize));
    assert.ok(fireEvent.keyDown(document.body, { key: 'k', metaKey: true }));
    assert.ok(fireEvent.keyDown(document.body, { key: 's', metaKey: true, ctrlKey: true }));
    assert.ok(fireEvent.keyDown(document.body, { ...organize, isComposing: true }));
    fireEvent.keyDown(document.body, { ...organize, repeat: true });
    const selection = window.getSelection()!;
    selection.selectAllChildren(screen.getByText('A series of weak pulses.'));
    assert.ok(fireEvent.keyDown(document.body, organize));
    assert.ok(fireEvent.keyDown(document.body, { key: 'C', metaKey: true, shiftKey: true }));
    assert.deepEqual(copies, []);
    assert.equal(selection.toString(), 'A series of weak pulses.');
    selection.removeAllRanges();
    const heart = screen.getByRole('button', { name: 'Like' });
    fireEvent.contextMenu(heart, { button: 2 });
    const menu = await screen.findByRole('menu', { name: 'Favorites actions' });
    fireEvent.keyDown(menu, organize);
    assert.deepEqual(calls, []);
    fireEvent.keyDown(menu, { key: 'l', metaKey: true });
    await dismissed();
    assert.deepEqual(calls, ['like feed']);
  } finally { field.remove(); }
});

test('a feed card identifies the language of the paper without changing its controls', async t => {
  const title = 'Señales ópticas';
  const abstract = 'Medimos una serie de pulsos débiles.';
  await card(t, { article: { ...paper, title, abstract, language: 'es' } });
  for (const content of [title, abstract]) {
    assert.equal(screen.getByText(content).closest('[lang]')?.getAttribute('lang'), 'es');
  }
  assert.notEqual(screen.getByRole('button', { name: 'Like' }).closest('[lang]')?.getAttribute('lang'), 'es');
});

test('the Like button follows changes to Reduce Motion while the card stays open', async t => {
  const matchMedia = window.matchMedia;
  const motion = Object.assign(new window.EventTarget(), { matches: false, addListener() {}, removeListener() {} });
  t.mock.method(window, 'matchMedia', (query: string) => query.includes('prefers-reduced-motion') ? motion : matchMedia(query));
  const { calls } = await card(t);
  const heart = screen.getByRole('button', { name: 'Like' });
  const animate = t.mock.fn();
  Object.assign(heart.querySelector('svg')!, { getAnimations: () => [], animate });
  fireEvent.click(heart);
  assert.equal(animate.mock.callCount(), 1);
  for (const reduced of [true, false]) {
    motion.matches = reduced;
    act(() => { motion.dispatchEvent(new window.Event('change')); });
    fireEvent.click(heart);
    assert.equal(animate.mock.callCount(), reduced ? 1 : 2);
  }
  assert.equal(calls.length, 3);
});

test('the heart offers Like or Unlike and Open Favorites, and each quick change has its own confirmation', async t => {
  const { calls, page, liked, pending, forgetAccountToasts } = await card(t, { surface: 'search' });
  const heart = screen.getByRole('button', { name: 'Like' });
  heart.focus();
  pending(true);
  fireEvent.keyDown(heart, { key: 'F10', shiftKey: true });
  const waiting = await screen.findByRole('menuitem', { name: 'Like' });
  assert.equal(waiting.getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(waiting, { key: 'l', metaKey: true });
  assert.deepEqual(calls, []);
  fireEvent.keyDown(waiting, { key: 'Escape' });
  await dismissed();
  pending(false);
  fireEvent.contextMenu(heart.querySelector('svg')!, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Favorites actions' });
  assert.equal(within(menu).getAllByRole('menuitem').length, 2);
  assert.equal(within(menu).getByRole('menuitem', { name: 'Like' }).querySelector('kbd')?.textContent, '⌘L');
  fireEvent.keyDown(menu, { key: 'l', metaKey: true });
  await dismissed();
  liked(true);
  fireEvent.click(heart);
  liked(false);
  fireEvent.click(heart);
  liked(true);
  assert.deepEqual(calls, ['like search', 'like search', 'like search']);
  const notices = toast.getToasts();
  assert.deepEqual(notices.map(item => 'title' in item && item.title), ['Added to Favorites', 'Removed from Favorites', 'Added to Favorites']);
  assert.equal(new Set(notices.map(item => item.id)).size, 3);
  fireEvent.keyDown(heart, { key: 'ContextMenu' });
  const unlike = await screen.findByRole('menuitem', { name: 'Unlike' });
  fireEvent.keyDown(unlike, { key: 'o', metaKey: true });
  await waitFor(() => assert.equal(page(), '/lists/__favorites__'));
  assert.equal(calls.length, 3);
  forgetAccountToasts('next-reader');
  assert.equal(toast.getToasts().length, 0);
});

test('a refused Favorite replaces its own success without reversing an open Unlike command or leaking to another account', async t => {
  let reject!: () => void;
  const { forgetAccountToasts, liked, calls } = await card(t, { like: () => new Promise<void>((_, fail) => { reject = () => fail(new Error('Offline')); }) });
  const heart = screen.getByRole('button', { name: 'Like' });
  fireEvent.click(heart);
  liked(true);
  fireEvent.contextMenu(heart, { button: 2 });
  const unlike = await screen.findByRole('menuitem', { name: 'Unlike' });
  await act(async () => reject());
  liked(false);
  fireEvent.click(unlike);
  await dismissed();
  assert.deepEqual(calls, ['like feed']);
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Could not add to Favorites']);
  fireEvent.click(heart);
  forgetAccountToasts('next-reader');
  await act(async () => reject());
  assert.equal(toast.getToasts().length, 0);
});

test('a Favorite failure survives the original notification leaving the screen', async t => {
  let reject!: () => void;
  await card(t, { like: () => new Promise<void>((_, fail) => { reject = () => fail(new Error('Offline')); }) });
  render(createElement(Toaster, { duration: 300 }));
  fireEvent.click(screen.getByRole('button', { name: 'Like' }));
  const confirmation = (await screen.findByText('Added to Favorites')).closest('li')!;
  await waitFor(() => assert.equal(confirmation.dataset.removed, 'true'));
  await act(async () => reject());
  await waitFor(() => assert.equal(confirmation.isConnected, false));
  assert.ok(screen.getByText('Could not add to Favorites'));
});

test('a guest can request sign-in from Like without a private shortcut or a Favorite confirmation', async t => {
  const { calls } = await card(t, { guest: true });
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Like' }), { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Favorites actions' });
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Open Favorites' }), null);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Like' }));
  await waitFor(() => assert.deepEqual(calls, ['like']));
  assert.equal(toast.getToasts().length, 0);
});

test('the Similar papers shortcut uses its button, and Connections offers both views', async t => {
  const { calls } = await card(t);
  const graph = screen.getByRole('button', { name: 'Connections' });
  fireEvent.contextMenu(graph, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Connections' });
  assert.equal(within(menu).getByRole('menuitem', { name: 'Show map' }).getAttribute('aria-keyshortcuts'), 'Meta+G');
  assert.equal(within(menu).getByRole('menuitem', { name: 'Show list' }).getAttribute('aria-keyshortcuts'), 'Meta+L');
  assert.equal(graph.getAttribute('aria-pressed'), 'false');
  fireEvent.keyDown(menu, { key: 'Escape' });
  await dismissed();
  const similar = screen.getByRole('button', { name: 'Similar papers' });
  fireEvent.click(similar, { ctrlKey: true, button: 0, detail: 1 });
  const show = await screen.findByRole('menuitem', { name: 'Show similar papers' });
  assert.deepEqual(calls, []);
  fireEvent.keyDown(show, { key: 'o', metaKey: true });
  await waitFor(() => assert.deepEqual(calls, ['2611.00024 Similar papers']));
});

test('the Connections shortcuts open the chosen view and closing returns to its button', async t => {
  const { worker, auth } = await card(t, { article: { ...paper, doi: '10.1234/optics' } });
  auth.currentUser = { uid: 'reader', getIdToken: async () => 'session' };
  const citationGraph = worker.hold('/citation-graph');
  citationGraph.answer({
    references: [{ id: 'W43', title: 'Laser cavities', year: 2020, citationCount: 6, doi: '10.1234/laser' }],
  });
  const button = screen.getByRole('button', { name: 'Connections' });
  button.focus();
  for (const [key, name, fromMenu] of [['l', 'List', true], ['g', 'Map', true], ['g', 'Map', false]] as const) {
    if (fromMenu) fireEvent.keyDown(button, { key: 'F10', shiftKey: true });
    const target = fromMenu ? await screen.findByRole('menu', { name: 'Connections' }) : button;
    fireEvent.keyDown(target, { key, metaKey: true });
    // The sheet loads on demand. The first request tells us it has mounted.
    await citationGraph.requested();
    const graph = await screen.findByRole('group', { name: 'Graph view' });
    assert.equal(within(graph).getByRole('button', { name }).getAttribute('aria-pressed'), 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Back from Citation graph' }));
    await waitFor(() => assert.ok(!screen.queryByRole('dialog') && document.activeElement === button));
  }
});

test('Read and More offer their own commands instead of the full card menu', async t => {
  const { calls, pending } = await card(t);
  const read = screen.getByRole('button', { name: 'Read article' });
  read.focus();
  pending(true);
  fireEvent.keyDown(read, { key: 'ContextMenu' });
  const waiting = await screen.findByRole('menu', { name: 'Reading actions' });
  assert.equal(within(waiting).getByRole('menuitem', { name: 'Save to Read later' }).getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(waiting, { key: 's', metaKey: true });
  assert.deepEqual(calls, []);
  fireEvent.keyDown(waiting, { key: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === read));
  pending(false);
  fireEvent.keyDown(read, { key: 'F10', shiftKey: true });
  const reading = await screen.findByRole('menu', { name: 'Reading actions' });
  assert.ok(within(reading).getByRole('menuitem', { name: 'Mark as read' }));
  assert.equal(within(reading).queryByRole('menuitem', { name: 'Not interested' }), null);
  fireEvent.keyDown(reading, { key: 'o', metaKey: true });
  await dismissed();
  assert.deepEqual(calls, ['read 2611.00024']);
  fireEvent.contextMenu(screen.getByRole('button', { name: 'More actions' }), { button: 2 });
  const more = await screen.findByRole('menu', { name: 'More actions' });
  assert.ok(within(more).getByRole('menuitem', { name: 'Cite' }));
  assert.equal(within(more).queryByRole('menuitem', { name: 'Read article' }), null);
  assert.equal(within(more).queryByRole('menuitem', { name: 'Save to Read later' }), null);
});

test('a Save command opened before a failed removal cannot remove the restored paper again', async t => {
  const { calls, saved } = await card(t);
  const read = screen.getByRole('button', { name: 'Read article' });
  fireEvent.contextMenu(read, { button: 2 });
  const save = await screen.findByRole('menuitem', { name: 'Save to Read later' });
  saved(true);
  fireEvent.keyDown(save, { key: 's', metaKey: true });
  await dismissed();
  assert.deepEqual(calls, []);
  fireEvent.contextMenu(read, { button: 2 });
  const organize = await screen.findByRole('menuitem', { name: 'Organize paper…' });
  fireEvent.keyDown(organize, { key: 'S', metaKey: true, shiftKey: true });
  await dismissed();
  assert.deepEqual(calls, ['organize']);
});

test('a secondary click targets the individual avatar, and the keyboard reaches the same actions from each author link', async t => {
  const show = observeCard(t);
  const { authors, calls, follows, copies, page, pending } = await card(t);
  act(() => show());
  assert.equal(authors.getAttribute('aria-expanded'), 'false');
  assert.equal(authors.querySelector('.pc-author-avatar, .pc-author-portrait, img'), null);
  fireEvent.click(authors);
  const list = within(await screen.findByRole('dialog', { name: /^Authors/ }));
  const wei = list.getByRole('link', { name: 'Wei Zhang' });
  const portrait = wei.querySelector('.pc-author-portrait')!;
  assert.equal(portrait.getAttribute('data-initials'), 'WZ');
  assert.equal(fireEvent.contextMenu(portrait, { button: 2 }), false);
  const author = await screen.findByRole('menu', { name: 'Wei Zhang' });
  assert.ok(within(author).getByText('Wei Zhang'));
  assert.ok(within(author).getByRole('menuitem', { name: 'Explore author' }));
  assert.equal(within(author).queryByRole('menuitem', { name: 'Follow' }), null);
  assert.equal(authors.getAttribute('aria-expanded'), 'true');
  fireEvent.keyDown(author, { key: 'c', metaKey: true });
  await dismissed();
  assert.deepEqual(copies, ['Wei Zhang']);

  // The list takes the focus back a frame after a menu inside it closes.
  await act(async () => { await new Promise(requestAnimationFrame); });
  const ada = list.getByRole('link', { name: 'Ada Example' });
  ada.focus();
  assert.equal(fireEvent.keyDown(ada, { key: 'F10', shiftKey: true }), false);
  const known = await screen.findByRole('menu', { name: 'Ada Example' });
  const follow = within(known).getByRole('menuitem', { name: 'Follow' });
  assert.equal(follow.getAttribute('aria-keyshortcuts'), 'Shift+Meta+F');
  assert.equal(follow.querySelector('kbd')?.textContent, '⇧⌘F');
  pending(true);
  assert.equal(follow.getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(known, { key: 'f', shiftKey: true, metaKey: true });
  assert.deepEqual(follows, []);
  pending(false);
  fireEvent.keyDown(known, { key: 'f', shiftKey: true, metaKey: true });
  await dismissed();
  assert.deepEqual(follows.map(({ id, type, displayName }) => [id, type, displayName]), [['A42', 'author', 'Ada Example']]);
  assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Following Ada Example'));
  await waitFor(() => assert.ok(document.activeElement === ada));
  fireEvent.keyDown(ada, { key: 'ContextMenu' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }));
  await dismissed();
  const address = new URL(copies[1]);
  assert.equal(address.pathname, '/public/entity/author/A42');
  assert.equal(address.searchParams.get('name'), 'Ada Example');
  assert.equal(page(), '/');
  fireEvent.contextMenu(within(ada).getByText('Ada Example'), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'View profile' }));
  await dismissed();
  assert.equal(page(), '/explorer/author/A42?name=Ada%20Example');
  assert.deepEqual(calls, []);
});

test('Control-click on a topic keeps the card in place and Unfollow uses the topic ID', async t => {
  const { follows, calls, page } = await card(t);
  const topic = screen.getByRole('button', { name: 'Signal analysis' });
  assert.equal(fireEvent.click(topic, { ctrlKey: true, button: 0, detail: 1 }), false);
  const popup = await screen.findByRole('menu', { name: 'Signal analysis' });
  assert.equal(page(), '/');
  fireEvent.click(within(popup).getByRole('menuitem', { name: 'Unfollow' }));
  await dismissed();
  assert.deepEqual(follows.map(({ id, type, displayName }) => [id, type, displayName]), [['T234', 'topic', 'Signal analysis']]);
  assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Unfollowed Signal analysis'));
  fireEvent.keyDown(topic, { key: 'ContextMenu' });
  const explore = await screen.findByRole('menuitem', { name: 'Explore topic' });
  assert.equal(explore.querySelector('kbd')?.textContent, '⌘O');
  fireEvent.keyDown(explore, { key: 'o', metaKey: true });
  await dismissed();
  assert.equal(page(), '/explorer/topic/T234');
  assert.deepEqual(calls, []);
});

test('a desktop card with no subject names its journal as the venue, never as a topic', async t => {
  const journal = 'Physical Review X';
  await card(t, { article: { ...paper, primaryTopic: undefined, concepts: [], journal }, inFeed: true });
  assert.equal(screen.getByText('Venue').nextElementSibling?.textContent, journal);
  assert.ok(!screen.queryByRole('button', { name: journal }));
  assert.ok(!screen.queryByRole('link', { name: journal }));
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = within(await screen.findByRole('dialog', { name: /About this paper/ }));
  assert.ok(dialog.getByRole('heading', { name: 'Published in' }));
  assert.ok(dialog.getByText(journal));
  assert.ok(!dialog.queryByRole('heading', { name: 'Topics' }));
});

async function openAbout() {
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  return within(await screen.findByRole('dialog', { name: /About this paper/ }));
}

test('the whole publication opens the journal page, its access status included', async t => {
  const { page } = await card(t, {
    article: { ...paper, journal: 'Physical Review X', venueId: 'S5554443332', openAccess: true }, inFeed: true,
  });
  const dialog = await openAbout();
  const publication = dialog.getByRole('button', { name: 'Published in Physical Review X Preprint Open access' });
  fireEvent.click(within(publication).getByText('Open access'));
  assert.equal(page(), '/explorer/source/S5554443332');
});

test('a publication without a journal page is plain text, and only the DOI opens the DOI', async t => {
  const journal = 'Phys. Rev. Lett. 130, 041801 (2023)';
  const { page } = await card(t, { article: { ...paper, journal, doi: '10.5555/optics.107' }, inFeed: true });
  const dialog = await openAbout();
  fireEvent.click(dialog.getByText(journal));
  assert.equal(page(), '/');
  assert.ok(!dialog.queryByRole('button', { name: new RegExp('Phys. Rev. Lett.') }));
  assert.deepEqual(dialog.getAllByRole('link').map(link => link.textContent?.trim()), ['DOI']);
});

test('a connected paper can have an explicit topic with the same name as its journal', async t => {
  const article = { ...paper, primaryTopic: undefined, journal: 'Blood', concepts: [{ id: 'C39', display_name: 'Blood' }] };
  await card(t, { article, surface: 'connections' });
  assert.equal(screen.getByText('Venue').nextElementSibling?.textContent, 'Blood');
  assert.ok(!screen.queryByRole('button', { name: 'Blood' }));
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = within(await screen.findByRole('dialog', { name: /About this paper/ }));
  assert.equal(dialog.getAllByText('Blood').length, 2);
  assert.ok(dialog.getByRole('button', { name: 'Blood Topic' }));
});

test('a topic in About this paper opens its own menu in the dialog and follows its canonical concept', async t => {
  const { follows } = await card(t);
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper/ });
  const topic = within(dialog).getByRole('button', { name: /Optical beams/ });
  fireEvent.contextMenu(topic, { button: 2 });
  const popup = await within(dialog).findByRole('menu', { name: 'Optical beams' });
  fireEvent.click(within(popup).getByRole('menuitem', { name: 'Follow' }));
  await dismissed();
  assert.deepEqual(follows.map(({ id, type }) => [id, type]), [['C39', 'topic']]);
  assert.ok(dialog.isConnected);
});

function observeCard(t: TestContext) {
  const original = globalThis.IntersectionObserver;
  t.after(() => { globalThis.IntersectionObserver = original; });
  let showCard!: (ratios: number[]) => void;
  globalThis.IntersectionObserver = class extends original {
    constructor(callback: IntersectionObserverCallback) {
      super(callback);
      this.observe = target => {
        if (!target.matches('.pc')) return;
        const rect = target.getBoundingClientRect();
        showCard = ratios => callback(ratios.map(intersectionRatio => ({
          target, isIntersecting: true, intersectionRatio, time: performance.now(),
          boundingClientRect: rect, intersectionRect: rect, rootBounds: null,
        })), this);
      };
    }
  };
  return (ratios = [1]) => showCard(ratios);
}

test('a departing feed card returns the focus of any of its controls to the scroller without moving the next paper', async t => {
  const observe = observeCard(t);
  const { authors } = await card(t);
  const article = authors.closest<HTMLElement>('.pc')!;
  const feed = article.parentElement!;
  feed.classList.add('feed-container');
  feed.tabIndex = -1;
  const focus = t.mock.method(feed, 'focus');
  for (const control of [authors, screen.getByRole('group', { name: 'Abstract' }), screen.getByRole('button', { name: 'Like' })]) {
    act(() => observe([1]));
    control.focus();
    act(() => observe([0, 0.15]));
    assert.ok(document.activeElement === control, 'a reversal leaves the focus where it was');
    act(() => observe([0.5, 0]));
    assert.ok(document.activeElement === feed, 'the previous card can still touch the viewport at zero area');
    assert.deepEqual(focus.mock.calls.at(-1)?.arguments, [{ preventScroll: true }]);
  }
  const next = feed.appendChild(document.createElement('button'));
  next.focus();
  act(() => observe([0]));
  assert.ok(document.activeElement === next);
  assert.equal(focus.mock.callCount(), 3);
});

test('correcting the DOI of a mounted card drops the previous open copy from About', async t => {
  const show = observeCard(t);
  const article = { ...paper, id: 'openalex:W9009', arxivId: undefined, pdfUrl: undefined, doi: '10.5555/copy1', openAccess: false };
  const { worker, updateArticle } = await card(t, { article });
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => String(input).includes('api.openaire.eu/graph/')
    ? Response.json({ header: { numFound: 0 }, results: [] }) : fetch(input, init);
  const copies = worker.hold('/oa');
  copies.answer({ best_oa_location: {
    url_for_pdf: 'https://repository.example.org/first.pdf', host_type: 'repository', version: 'acceptedVersion',
  } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  act(show);
  await act(async () => { t.mock.timers.tick(1000); });
  t.mock.timers.reset();
  await copies.requested();
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const detail = within(await screen.findByRole('dialog', { name: /About this paper/ }));
  assert.ok(await detail.findByText('Open access'));
  worker.hold('/oa').answer({});
  await act(async () => { updateArticle({ ...article, doi: '10.5555/copy2' }); });
  assert.ok(!detail.queryByText('Open access'));
  assert.ok(detail.getByText('Closed access'));
});

test('the open desktop record follows its current university and DOI when answers arrive out of order', async t => {
  const article = { ...paper, id: 'openalex:W9010', doi: '10.5555/optics.107',
    arxivId: undefined, pdfUrl: undefined, openAccess: false };
  const { worker, auth, updateArticle, connect } = await card(t, { article });
  auth.currentUser = { uid: 'reader', getIdToken: async () => 'session' };
  const first = { domain: 'first.example.edu', name: 'First University' };
  const second = { domain: 'second.example.edu', name: 'Second University' };
  const covered = { status: 'entitled', url: 'https://library.example.edu/item' };
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const detail = within(await screen.findByRole('dialog', { name: /About this paper/ }));
  assert.ok(detail.getByText('Closed access'));

  const late = worker.hold('/access');
  connect(first);
  await late.requested();
  assert.ok(!detail.queryByText(/^(Closed|University) access$/));
  worker.hold('/access').answer(covered);
  await act(async () => { connect(second); });
  const hint = () => detail.getByText('University access').title;
  assert.match(hint(), /Second University/);
  await act(async () => { late.answer(covered); });
  assert.match(hint(), /Second University/);

  worker.hold('/access').answer({ status: 'not-entitled' });
  await act(async () => { updateArticle({ ...article, doi: '10.5555/optics.108' }); });
  assert.ok(detail.getByText('Closed access'));
  assert.ok(!detail.queryByText('University access'));
  await act(async () => { updateArticle(article); });
  assert.match(hint(), /Second University/);
  connect(null);
  assert.ok(!detail.queryByText('University access'));
  assert.ok(detail.getByText('Closed access'));
});

test('the funding project in About this paper offers its name and opens that project', async t => {
  const showCard = observeCard(t);
  const { copies, page } = await card(t);
  const fetch = globalThis.fetch;
  // Synthetic OpenAIRE publication. All other requests stay with the offline stub.
  globalThis.fetch = async (input, init) => String(input).includes('api.openaire.eu/graph/') ? Response.json({
    header: { numFound: 1 }, results: [{ projects: [{ id: 'ec::123', title: 'Optical signals', acronym: 'OPTICS' }] }],
  }) : fetch(input, init);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  act(showCard);
  await act(async () => { t.mock.timers.tick(1000); });
  t.mock.timers.reset();
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper/ });
  const project = within(dialog).getByRole('button', { name: /OPTICS/ });
  fireEvent.contextMenu(project, { button: 2 });
  fireEvent.click(await within(dialog).findByRole('menuitem', { name: 'Copy name' }));
  await dismissed();
  assert.deepEqual(copies, ['OPTICS']);
  fireEvent.keyDown(project, { key: 'F10', shiftKey: true });
  fireEvent.click(await within(dialog).findByRole('menuitem', { name: 'Open project' }));
  await dismissed();
  assert.match(page() ?? '', /^\/explorer\/project\/ec%3A%3A123\?/);
});

test('an institution in About this paper keeps both verified identifiers and opens from the dialog', async t => {
  const { follows, page } = await card(t, { article: {
    ...paper, institutions: [{ id: 'https://openalex.org/I49', ror: 'https://ror.org/04mhzgx49', displayName: 'Example University' }],
  } });
  fireEvent.contextMenu(screen.getByRole('heading', { name: paper.title }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'About this paper' }));
  const dialog = await screen.findByRole('dialog', { name: /About this paper/ });
  const institution = within(dialog).getByRole('button', { name: 'Example University' });
  fireEvent.contextMenu(institution, { button: 2 });
  const popup = await within(dialog).findByRole('menu', { name: 'Example University' });
  fireEvent.click(within(popup).getByRole('menuitem', { name: 'Follow' }));
  await dismissed();
  assert.deepEqual(follows.map(({ id, type, externalIds }) => [id, type, externalIds?.ror]), [['I49', 'institution', '04mhzgx49']]);
  fireEvent.keyDown(institution, { key: 'ContextMenu' });
  fireEvent.click(await within(dialog).findByRole('menuitem', { name: 'View profile' }));
  await dismissed();
  assert.match(page() ?? '', /^\/explorer\/institution\/I49/);
});

test('a refused follow for a local topic uses its taxonomy ID and reports the failure in Notifications', async t => {
  t.mock.method(console, 'error', () => {});
  const { follows } = await card(t, { refuse: true, article: { ...paper, primaryCategory: 'cs.AI', categories: ['cs.AI'] } });
  const topic = screen.getByRole('button', { name: 'Artificial Intelligence' });
  fireEvent.contextMenu(topic, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Follow' }));
  await dismissed();
  assert.deepEqual(follows.map(({ id, type, metadata }) => [id, type, metadata?.categoryIds]), [['cs.AI', 'topic', ['cs.AI']]]);
  assert.ok(toast.getToasts().some(item => 'title' in item && item.title === 'Could not follow Artificial Intelligence. Try again.'));
});

test('the author count opens the authors list and the guest’s follow asks for sign-in without opening a profile', async t => {
  const show = observeCard(t);
  const { authors, follows, calls, page } = await card(t, { guest: true, narrow: true });
  act(() => show());
  fireEvent.contextMenu(authors.lastElementChild!, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Show all authors' }));
  const dialog = await screen.findByRole('dialog', { name: /^Authors/ });
  const row = within(dialog).getByRole('link', { name: 'Josiah Carberry' });
  fireEvent.contextMenu(row, { button: 2 });
  const menu = await within(dialog).findByRole('menu', { name: 'Josiah Carberry' });
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Follow' }));
  await dismissed();
  assert.deepEqual(follows, []);
  assert.deepEqual(calls, ['follow']);
  assert.equal(page(), '/');
  assert.ok(dialog.isConnected);
  fireEvent.keyDown(row, { key: 'ContextMenu' });
  fireEvent.click(await within(dialog).findByRole('menuitem', { name: 'View profile' }));
  await waitFor(() => assert.match(page() ?? '', /^\/public\/entity\/author\/0000-0002-1825-0097\?/));
});

test('the abstract copies in full or opens the article, and an explicit selection takes precedence', async t => {
  const { copies, calls } = await card(t);
  const words = screen.getByText('A series of weak pulses.');
  const abstract = screen.getByRole('group', { name: 'Abstract' });
  abstract.focus();
  assert.ok(document.activeElement === abstract);
  fireEvent.keyDown(abstract, { key: 'F10', shiftKey: true });
  const copy = await screen.findByRole('menuitem', { name: 'Copy abstract' });
  assert.equal(copy.getAttribute('aria-keyshortcuts'), 'Meta+C');
  fireEvent.click(copy);
  await dismissed();
  assert.deepEqual(copies, ['A series of weak pulses.']);
  fireEvent.contextMenu(words, { button: 2 });
  const popup = await screen.findByRole('menu', { name: 'Abstract actions' });
  fireEvent.click(within(popup).getByRole('menuitem', { name: 'Read article' }));
  await dismissed();
  assert.deepEqual(calls, ['read 2611.00024']);

  openSeriesSelection(t, words);
  const selected = await screen.findByRole('menu', { name: 'Text actions' });
  assert.equal(within(selected).queryByRole('menuitem', { name: 'Copy abstract' }), null);
  fireEvent.click(within(selected).getByRole('menuitem', { name: 'Copy selected text' }));
  await dismissed();
  assert.deepEqual(copies, ['A series of weak pulses.', 'series']);
});

test('a paper without a readable source offers no open command on its abstract or card', async t => {
  const article = paperLegacyAdapter({ id: 'W42', title: 'Optical signals', authors: paper.authors, abstract: paper.abstract });
  await card(t, { article });
  fireEvent.contextMenu(screen.getByRole('group', { name: 'Abstract' }), { button: 2 });
  const popup = await screen.findByRole('menu', { name: 'Abstract actions' });
  assert.equal(within(popup).getAllByRole('menuitem').length, 1);
  assert.ok(within(popup).getByRole('menuitem', { name: 'Copy abstract' }));
  fireEvent.keyDown(popup, { key: 'Escape' });
  await dismissed();
  fireEvent.contextMenu(screen.getByRole('heading', { name: article.title }), { button: 2 });
  const cardMenu = await screen.findByRole('menu', { name: 'More actions' });
  assert.ok(!within(cardMenu).queryByRole('menuitem', { name: 'Source' }));
});

test('a provider field without a topic name can be copied without inventing a topic to follow', async t => {
  const { copies, follows } = await card(t, {
    article: { ...paper, primaryTopic: { id: 'T234', field: { id: '42', display_name: 'Signal processing' } } },
  });
  const field = screen.getByText('Signal processing');
  field.focus();
  fireEvent.keyDown(field, { key: 'ContextMenu' });
  const popup = await screen.findByRole('menu', { name: 'Signal processing' });
  assert.equal(within(popup).getAllByRole('menuitem').length, 1);
  fireEvent.click(within(popup).getByRole('menuitem', { name: 'Copy name' }));
  await dismissed();
  assert.deepEqual(copies, ['Signal processing']);
  assert.deepEqual(follows, []);
});

test('Option-Command cites the active paper and only copies an available DOI', async t => {
  const doi = '10.1234/optics';
  const { copies } = await card(t, { article: { ...paper, doi } });
  const downloads: string[] = [];
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function (this: HTMLAnchorElement) { downloads.push(this.download); });
  const title = screen.getByRole('heading', { name: paper.title });
  const bib = { key: '∫', code: 'KeyB', metaKey: true, altKey: true };
  const ris = { key: '®', code: 'KeyR', metaKey: true, altKey: true };
  const copyDoi = { key: 'ç', code: 'KeyC', metaKey: true, altKey: true };
  const field = document.body.appendChild(document.createElement('textarea'));
  t.after(() => field.remove());
  field.focus();
  for (const command of [bib, ris, copyDoi]) assert.ok(fireEvent.keyDown(field, command));
  field.blur();
  fireEvent.keyDown(title, bib);
  fireEvent.keyDown(title, { ...bib, repeat: true });
  fireEvent.keyDown(title, ris);
  assert.deepEqual(downloads, ['papertok-paper.bib', 'papertok-paper.ris']);
  fireEvent.keyDown(title, copyDoi);
  assert.deepEqual(copies, [doi]);
  assert.ok(fireEvent.keyDown(title, { key: 'c', code: 'KeyC', metaKey: true }));
  assert.ok(fireEvent.keyDown(title, { key: 'Ω', code: 'KeyZ', altKey: true, metaKey: true }), 'Zotero requires a signed-in session');
  fireEvent.contextMenu(title, { button: 2 });
  const cite = await screen.findByRole('menuitem', { name: 'Cite' });
  fireEvent.keyDown(cite, bib);
  assert.equal(downloads.length, 2, 'the parent menu has not entered Cite');
  fireEvent.keyDown(cite, { key: 'ArrowRight' });
  const submenu = await screen.findByRole('menu', { name: 'Cite' });
  assert.equal(within(submenu).getByRole('menuitem', { name: 'Copy DOI' }).querySelector('kbd')?.textContent, '⌥⌘C');
  fireEvent.keyDown(submenu, copyDoi);
  await dismissed();
  assert.deepEqual(copies, [doi, doi]);
});

test('the card copies its public link and the focused Cite submenu exports the requested format', async t => {
  const { copies, calls } = await card(t);
  const title = screen.getByRole('heading', { name: paper.title });
  assert.ok(fireEvent.keyDown(title, { key: 'ç', code: 'KeyC', metaKey: true, altKey: true }));
  fireEvent.contextMenu(title, { button: 2 });
  const link = await screen.findByRole('menuitem', { name: 'Copy link' });
  assert.equal(link.getAttribute('aria-keyshortcuts'), 'Shift+Meta+C');
  assert.equal(link.querySelector('kbd')?.textContent, '⇧⌘C');
  fireEvent.keyDown(link, { key: 'C', metaKey: true, shiftKey: true });
  await dismissed();
  assert.equal(copies.length, 1);
  const [, route, key] = new URL(copies[0]).pathname.split('/');
  assert.equal(route, 'paper');
  assert.equal(decodePaperKey(key), 'arxiv:2611.00024');

  const downloads: string[] = [];
  t.mock.method(window.HTMLAnchorElement.prototype, 'click', function (this: HTMLAnchorElement) { downloads.push(this.download); });
  for (const [format, key, file] of [['BibTeX', 'B', 'bib'], ['RIS', 'R', 'ris']]) {
    fireEvent.contextMenu(title, { button: 2 });
    const cite = await screen.findByRole('menuitem', { name: 'Cite' });
    fireEvent.keyDown(cite, { key: 'ArrowRight' });
    const submenu = await screen.findByRole('menu', { name: 'Cite' });
    assert.equal(within(submenu).queryByRole('menuitem', { name: 'Copy DOI' }), null);
    const item = within(submenu).getByRole('menuitem', { name: `Export ${format}` });
    assert.equal(item.getAttribute('aria-keyshortcuts'), `Alt+Meta+${key}`);
    assert.equal(item.querySelector('kbd')?.textContent, `⌥⌘${key}`);
    fireEvent.keyDown(submenu, { key: key.toLowerCase(), code: `Key${key}`, metaKey: true, altKey: true });
    await dismissed();
    assert.deepEqual(downloads.splice(0), [`papertok-paper.${file}`]);
  }
  assert.deepEqual(calls, []);
});
