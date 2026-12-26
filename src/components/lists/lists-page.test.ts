import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { Toaster, toast } from 'sonner';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ArrowLeft } from '@phosphor-icons/react/dist/csr/ArrowLeft';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Trash } from '@phosphor-icons/react/dist/csr/Trash';
import { loadListsPage } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { decodePaperKey } from '../../utils/public-navigation.ts';
import { createSessionCache } from '../../utils/session-cache.ts';
import { initialFilter } from './mac-library-model.ts';

async function favorite(t: TestContext, { custom = false, fromChat = false, shelf = false, legacy = false, note = 'Check the time scale.' } = {}) {
  const edits: string[] = [];
  let afterEdit: ((overlay: HTMLElement | null) => HTMLElement | boolean) | undefined;
  mockDesktop(() => null);
  const copies: string[] = [];
  Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { copies.push(value); },
  } });
  const { ListsPage, contexts, DesktopPageMenu, DesktopNavigationContext, caches, firebase, close } = await loadListsPage();
  t.after(async () => {
    cleanup();
    toast.dismiss();
    for (const name of ['paperTokDesktop', 'DOMRect', 'HTMLAnchorElement', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    await close();
  });
  const paper = paperLegacyAdapter({
    ...(legacy ? { id: 'scopus:42' } : { id: 'W42', doi: '10.1234/optics' }),
    title: 'Optical signals', year: 2026,
    classificationVersion: 1, primaryCategory: 'quant-ph', journal: 'Optics Letters', venueId: 'S42',
    authors: [{ id: 'https://openalex.org/A104', name: 'Ada Lovelace' }],
  });
  const feed = {
    likedPaperIds: new Set([paper.id]), savedPaperIds: new Set(), readPaperIds: new Set(),
    personalLibrary: { [paper.id]: { note, tags: ['spectroscopy'] } },
    personalLibraryReady: true, libraryPapers: { [paper.id]: paper },
    interactionIdFor: () => paper.id,
  };
  function Page() {
    return createElement('output', { 'aria-label': 'Page' }, useLocation().pathname);
  }
  const user = custom || legacy ? { uid: 'reader', getIdToken: async () => '' } : null;
  if (user) {
    (await firebase()).auth.currentUser = user;
    caches.rememberOwnLists(user.uid, [{ id: 'optics', name: 'Optics', paperIds: [paper.id] }]);
    caches.rememberFieldAnswers(user.uid, [paper.id]);
    caches.rememberSavedAnswers(user.uid, [paper.id]);
  }
  const pathname = shelf ? '/lists' : custom ? '/lists/optics' : '/lists/__favorites__';
  const route = createElement(MemoryRouter, { initialEntries: [{ pathname, state: fromChat ? { fromAgent: true } : null }] },
    createElement(Page), createElement(Routes, null,
      createElement(Route, { path: '/lists/:listId?', element: createElement(ListsPage, { onOpenPdf() {}, onEditPaper(item, restore) { edits.push(item.id); afterEdit = restore; } }) }),
      createElement(Route, { path: '/explorer/author/:id', element: null }),
      createElement(Route, { path: '/paper/:id', element: null }),
      createElement(Route, { path: '/explorer/topic/:id', element: null })));
  render(createElement(contexts.AuthContext, { value: { user } },
    createElement(contexts.LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(contexts.AnalyticsContext, { value: { trackEvent() {} } },
        createElement(contexts.FeedContext, { value: feed },
          createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) },
            createElement(DesktopPageMenu, null,
              createElement(contexts.FollowingContext, { value: { followedByType: {}, isFollowing: () => false, isFollowPending: () => false } },
                createElement(contexts.SimilarFeedContext, { value: { openSimilar() {} } }, route)))))))));
  return { copies, edits, afterEdit: () => afterEdit?.(null), page: () => screen.getByLabelText('Page').textContent };
}

test('the Favorites heading copies the list name and exports its papers without offering folder changes', async t => {
  const { copies } = await favorite(t);
  const heading = await screen.findByRole('heading', { name: 'Favorites' });
  assert.ok(!screen.queryByRole('button', { name: 'Back to My lists' }));
  heading.focus();
  fireEvent.keyDown(heading, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'List actions' });
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Delete list' }), null);
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Publish & share' }), null);
  assert.equal(within(menu).getByRole('menuitem', { name: 'BibTeX (.bib)' }).getAttribute('aria-keyshortcuts'), 'Alt+Meta+B');
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await waitFor(() => assert.deepEqual(copies, ['Favorites']));
  await waitFor(() => assert.ok(document.activeElement === heading));
});

test('an expanded custom list uses the folder shortcuts from its title and overflow menu', async t => {
  await favorite(t, { custom: true });
  const heading = await screen.findByRole('heading', { name: 'Optics' });
  assert.ok(screen.getByRole('button', { name: 'Back to My lists' }));
  assert.ok(!screen.queryByText('Optics Letters'));
  const more = screen.getByRole('button', { name: 'List actions' });
  for (const target of [heading, more]) {
    fireEvent.contextMenu(target, { button: 2 });
    const menu = await screen.findByRole('menu', { name: 'List actions' });
    assert.equal(within(menu).getByRole('menuitem', { name: 'Delete list' }).querySelector('kbd')?.textContent, '⌘⌫');
    assert.equal(within(menu).getByRole('menuitem', { name: 'Move earlier' }).getAttribute('aria-disabled'), 'true');
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  }
  heading.focus();
  fireEvent.keyDown(heading, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'Edit list' }), { key: 'e', metaKey: true });
  assert.ok(await screen.findByRole('dialog', { name: 'Edit list' }));
});

test('a chat list keeps its actions in the heading without a second navigation bar', async t => {
  await favorite(t, { custom: true, fromChat: true });
  await screen.findByRole('button', { name: 'Optical signals' });
  assert.ok(!document.querySelector('.ml-bar'));
  const actions = screen.getByRole('button', { name: 'List actions' });
  assert.ok(actions.closest('header'));
  fireEvent.click(actions);
  const menu = await screen.findByRole('menu', { name: 'List actions' });
  for (const name of [/Edit list/, /Publish & share/, /BibTeX/, /RIS/]) {
    assert.ok(within(menu).getByRole('menuitem', { name }));
  }
});

function pressThenClick(title: HTMLElement, duration: number) {
  const pointer = { isPrimary: true, pointerId: 7, button: 0, detail: 1, bubbles: true, cancelable: true };
  const send = (type: string, timeStamp: number, clientX: number) => {
    const event = new PointerEvent(type, { ...pointer, clientX });
    Object.defineProperty(event, 'timeStamp', { value: timeStamp });
    return fireEvent(title, event);
  };
  send('pointerdown', 100, 25);
  send('pointerup', 100 + duration, 28);
  return send('click', 100 + duration, 28);
}

test('holding a folder without any neighbours never opens it on release', async t => {
  await favorite(t, { custom: true, shelf: true });
  const title = await screen.findByRole('button', { name: 'Optics' });
  assert.equal(pressThenClick(title, 700), false);
  assert.ok(!screen.queryByRole('button', { name: 'Optical signals' }));
  pressThenClick(title, 60);
  assert.ok(await screen.findByRole('button', { name: 'Optical signals' }));
});

test('a long press in a list cannot open the paper on release, even when there is only one item', async t => {
  const { page } = await favorite(t, { custom: true });
  const title = await screen.findByRole('button', { name: 'Optical signals' });
  assert.equal(pressThenClick(title, 700), false);
  assert.equal(page(), '/lists/optics');
  pressThenClick(title, 60);
  await waitFor(() => assert.match(page(), /^\/paper\//));
});

test('Open Favorites returns from a stored paper without a public address', async t => {
  const worker = stubWorker();
  t.after(() => worker.stop());
  const { page } = await favorite(t, { legacy: true });
  fireEvent.click(await screen.findByRole('button', { name: 'Optical signals' }));
  const card = await screen.findByRole('dialog', { name: 'Paper details' });
  fireEvent.contextMenu(within(card).getByRole('button', { name: 'Like' }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open Favorites' }));
  await waitFor(() => assert.ok(!screen.queryByRole('dialog', { name: 'Paper details' })));
  assert.equal(page(), '/lists/__favorites__');
});

test('only the focused paper takes Organize with the list menus closed', async t => {
  const { edits, copies } = await favorite(t);
  const title = await screen.findByRole('button', { name: 'Optical signals' });
  const organize = { key: 'S', metaKey: true, shiftKey: true };
  fireEvent.keyDown(screen.getByRole('heading', { name: 'Favorites' }), organize);
  fireEvent.keyDown(screen.getByRole('button', { name: /Ada Lovelace/ }), organize);
  assert.deepEqual(edits, []);
  title.focus();
  fireEvent.keyDown(title, { key: 'C', metaKey: true, shiftKey: true });
  assert.equal(decodePaperKey(new URL(copies[0]).pathname.split('/').at(-1)!), 'doi:10.1234/optics');
  assert.ok(title.getAttribute('aria-keyshortcuts')?.split(' ').includes('Alt+Meta+C'));
  fireEvent.keyDown(title, { key: 'ç', code: 'KeyC', metaKey: true, altKey: true });
  assert.deepEqual(copies.slice(1), ['10.1234/optics']);
  assert.ok(fireEvent.keyDown(title, { key: '∫', code: 'KeyB', metaKey: true, altKey: true }), 'the list export belongs to the folder menu');
  fireEvent.keyDown(title, organize);
  assert.deepEqual(edits, ['W42']);
  assert.equal(screen.queryByRole('menu'), null);
});

test('opening a focused list title passes the next paper command to the card once', async t => {
  const worker = stubWorker();
  t.after(() => worker.stop());
  const { edits } = await favorite(t, { legacy: true });
  const title = await screen.findByRole('button', { name: 'Optical signals' });
  title.focus();
  assert.deepEqual(title.getAttribute('aria-keyshortcuts')?.split(' ').sort(), ['Meta+O', 'Shift+Meta+S']);
  assert.ok(fireEvent.keyDown(title, { key: 'C', metaKey: true, shiftKey: true }));
  fireEvent.keyDown(title, { key: 'o', metaKey: true });
  const overlay = await screen.findByRole('dialog', { name: 'Paper details' });
  fireEvent.keyDown(overlay, { key: 'S', metaKey: true, shiftKey: true });
  assert.deepEqual(edits, ['scopus:42']);
});

test('a favorite offers the same paper commands and shortcuts from the ellipsis and the context menu', async t => {
  const { copies } = await favorite(t);
  const more = await screen.findByRole('button', { name: 'Actions for Optical signals' });
  const title = screen.getByRole('button', { name: 'Optical signals' });
  for (const open of [
    () => fireEvent.click(more),
    () => fireEvent.contextMenu(title, { button: 2 }),
    () => fireEvent.click(title, { button: 0, ctrlKey: true, detail: 1 }),
    () => fireEvent.keyDown(title, { key: 'F10', shiftKey: true }),
  ]) {
    open();
    const menu = await screen.findByRole('menu', { name: 'Actions for Optical signals' });
    const commands = within(menu).getAllByRole('menuitem');
    assert.deepEqual(commands.map(item => item.getAttribute('aria-keyshortcuts')), [
      'Meta+O', 'Meta+E', 'Shift+Meta+S', 'Meta+Backspace', 'Meta+C', 'Alt+Meta+C', 'Shift+Meta+C',
    ]);
    for (const name of ['Open paper', 'Edit note and tags', 'Organize paper', 'Remove from list', 'Copy title', 'Copy DOI', 'Copy paper link']) {
      assert.ok(within(menu).getByRole('menuitem', { name }));
    }
    fireEvent.keyDown(menu, { key: 'c', code: 'KeyC', metaKey: true, altKey: true });
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  }
  assert.deepEqual(copies, Array(4).fill('10.1234/optics'));
  fireEvent.click(more);
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy paper link' }));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.equal(decodePaperKey(new URL(copies.at(-1)!).pathname.split('/').at(-1)!), 'doi:10.1234/optics');
});

test('keyboard commands reach the topic and private note when the journal is omitted', async t => {
  const { copies, page, edits, afterEdit } = await favorite(t);
  const field = await screen.findByRole('link', { name: 'Quantum Physics' });
  assert.ok(!screen.queryByText('Optics Letters'));
  const note = screen.getByRole('button', { name: 'Edit private note' });
  for (const [control, command] of [[field, 'Open topic'], [note, 'Copy note']] as const) {
    control.focus();
    assert.ok(document.activeElement === control);
    fireEvent.keyDown(control, { key: 'F10', shiftKey: true });
    const item = await screen.findByRole('menuitem', { name: command });
    if (control === note) fireEvent.click(item);
    else fireEvent.keyDown(item, { key: 'Escape' });
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
    await waitFor(() => assert.ok(document.activeElement === control));
  }
  assert.deepEqual(copies, ['Check the time scale.']);
  assert.equal(page(), '/lists/__favorites__');
  fireEvent.click(note);
  assert.deepEqual(edits, ['W42']);
  note.blur();
  assert.ok(afterEdit() === note, 'the note control takes focus when its editor closes');
  fireEvent.click(field);
  await waitFor(() => assert.match(page(), /^\/explorer\/topic\//));
});

test('a folded author in Favorites opens the person without opening the paper or expanding the byline', async t => {
  const { page } = await favorite(t);
  const byline = await screen.findByRole('button', { name: /Ada Lovelace/ });
  fireEvent.contextMenu(within(byline).getByText('Ada Lovelace'), { button: 2 });
  const actions = await screen.findByRole('menu', { name: 'Author actions' });
  assert.equal(byline.getAttribute('aria-expanded'), 'false');
  assert.equal(within(actions).queryByRole('menuitem', { name: 'Open paper' }), null);
  fireEvent.click(within(actions).getByRole('menuitem', { name: 'Open author' }));
  await waitFor(() => assert.equal(page(), '/explorer/author/A104'));
});

test('a private note in Favorites shows math and leaves the original TeX available to copy', async t => {
  const note = 'Check $\\tau = 2\\pi$.\nUse $$\\frac{\\tau}{2}$$';
  const { copies, page } = await favorite(t, { note });
  await screen.findByRole('button', { name: 'Edit private note' });
  await waitFor(() => assert.equal(document.querySelectorAll('math').length, 2));
  const formula = document.querySelector('.note-equation .katex-html');
  assert.ok(formula);
  const equation = formula.closest<HTMLElement>('.note-equation')!;
  // Chromium makes an overflowing equation focusable and selects its glyphs as a unit.
  equation.tabIndex = 0;
  Object.defineProperties(equation, { clientWidth: { value: 180 }, scrollWidth: { value: 460 } });
  const selected = document.createRange();
  selected.selectNodeContents(formula);
  window.getSelection()!.removeAllRanges();
  window.getSelection()!.addRange(selected);
  assert.equal(window.getSelection()?.isCollapsed, false);
  fireEvent.click(formula);
  assert.ok(document.activeElement === equation, 'the arrow keys can scroll the selected equation');
  assert.equal(window.getSelection()?.isCollapsed, false, 'copy still has the selected formula');
  assert.equal(page(), '/lists/__favorites__', 'clicking a formula to scroll it keeps the list open');
  fireEvent.contextMenu(formula, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy note' }));
  await waitFor(() => assert.deepEqual(copies, [note]));
});

test('Favorites can filter from a tag menu and copy or edit the private note', async t => {
  const { copies, edits } = await favorite(t);
  const tag = await screen.findByRole('button', { name: 'spectroscopy' });
  assert.equal(fireEvent.click(tag, { button: 0, ctrlKey: true, detail: 1 }), false);
  assert.equal(tag.getAttribute('aria-pressed'), 'false');
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Filter by tag' }));
  await waitFor(() => assert.equal(tag.getAttribute('aria-pressed'), 'true'));
  fireEvent.keyDown(tag, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Clear tag filter' }));
  await waitFor(() => assert.equal(tag.getAttribute('aria-pressed'), 'false'));
  const note = screen.getByText('Check the time scale.');
  fireEvent.contextMenu(note, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy note' }));
  await waitFor(() => assert.deepEqual(copies, ['Check the time scale.']));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  fireEvent.contextMenu(note, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Edit note and tags' }));
  await waitFor(() => assert.deepEqual(edits, ['W42']));
});

test('the field in Favorites keeps its own commands without showing the journal', async t => {
  const { page, copies } = await favorite(t);
  fireEvent.contextMenu(await screen.findByText('Quantum Physics'), { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Topic actions' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Open topic' }));
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy name' }));
  await waitFor(() => assert.deepEqual(copies, ['Quantum Physics']));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.ok(!screen.queryByText('Optics Letters'));
  assert.equal(page(), '/lists/__favorites__');
});

test('Control-click, right-click and Shift+F10 target an expanded author in Favorites', async t => {
  const { copies, page } = await favorite(t);
  fireEvent.click(await screen.findByRole('button', { name: /Ada Lovelace/ }));
  const author = screen.getByRole('link', { name: 'Ada Lovelace' });
  const name = within(author).getByText('Ada Lovelace');
  author.focus();
  assert.equal(fireEvent.click(name, { button: 0, ctrlKey: true, detail: 1 }), false);
  const menu = await screen.findByRole('menu', { name: 'Author actions' });
  assert.ok(!within(menu).queryByRole('menuitem', { name: 'Open paper' }));
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy name' }));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.deepEqual(copies, ['Ada Lovelace']);
  assert.equal(page(), '/lists/__favorites__');
  fireEvent.mouseDown(name, { button: 0, ctrlKey: true });
  fireEvent.contextMenu(name, { button: 0, ctrlKey: true });
  assert.equal(fireEvent.click(name, { button: 0, detail: 1 }), false);
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Author actions' }), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.equal(page(), '/lists/__favorites__');
  fireEvent.contextMenu(name, { button: 2 });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Author actions' }), { key: 'Escape' });
  await waitFor(() => assert.ok(document.activeElement === author));
  fireEvent.keyDown(author, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open author' }));
  await waitFor(() => assert.equal(page(), '/explorer/author/A104'));
});

test('a selection in Favorites takes precedence over both author and paper commands', async t => {
  const { copies, page } = await favorite(t);
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(0, 0, 100, 20)] });
  t.after(() => Reflect.deleteProperty(window.Range.prototype, 'getClientRects'));
  fireEvent.click(await screen.findByRole('button', { name: /Ada Lovelace/ }));
  const author = screen.getByRole('link', { name: 'Ada Lovelace' });
  const name = within(author).getByText('Ada Lovelace');
  const title = screen.getByText('Optical signals');
  const selected = window.getSelection()!;
  for (const target of [name, title]) {
    for (const gesture of ['control-click', 'contextmenu', 'keyboard']) {
      selected.setBaseAndExtent(target.firstChild!, 0, target.firstChild!, 3);
      if (gesture === 'keyboard') {
        fireEvent.keyDown(target.closest('a, button')!, { key: 'ContextMenu' });
      } else {
        const press = { clientX: 10, clientY: 10, button: 0, ctrlKey: true };
        fireEvent.mouseDown(target, press);
        selected.removeAllRanges();
        if (gesture === 'contextmenu') fireEvent.contextMenu(target, press);
        assert.equal(fireEvent.click(target, { ...press, ctrlKey: gesture === 'control-click', detail: 1 }), false);
      }
      const menu = await screen.findByRole('menu', { name: 'Text actions' });
      assert.equal(screen.getAllByRole('menuitem').length, 1);
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy selected text' }));
      await waitFor(() => assert.ok(!screen.queryByRole('menu')));
      assert.equal(page(), '/lists/__favorites__');
      selected.removeAllRanges();
    }
  }
  assert.deepEqual(copies, ['Ada', 'Ada', 'Ada', 'Opt', 'Opt', 'Opt']);
});

test('both folder menus run the same shortcuts and skip a disabled move', async t => {
  Object.assign(globalThis, { paperTokDesktop: {}, DOMRect: window.DOMRect, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  const { LibraryIndex, contexts, close } = await loadListsPage();
  t.after(async () => {
    cleanup();
    for (const name of ['paperTokDesktop', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    await close();
  });
  const calls: string[] = [];
  render(createElement(contexts.LanguageContext, { value: { language: 'en', locale: 'en-US' } },
    createElement(LibraryIndex, {
      lists: [{ id: 'notes', name: 'Notes' }], query: '', rows: false, pending: false,
      open: () => calls.push('open'), actions: () => [
        { id: 'edit', label: 'Edit list', Icon: PencilSimple, onSelect: () => calls.push('edit') },
        { id: 'earlier', label: 'Move earlier', Icon: ArrowLeft, disabled: true, onSelect: () => calls.push('move') },
        { id: 'delete', label: 'Delete list', Icon: Trash, onSelect: () => calls.push('delete') },
      ],
    })));
  const folder = screen.getByRole('button', { name: 'Notes' });
  const more = screen.getByRole('button', { name: 'Actions for Notes' });
  for (const button of [folder, more]) {
    button.focus();
    if (button === folder) fireEvent.keyDown(button, { key: 'F10', shiftKey: true });
    else fireEvent.click(button);
    const menu = await screen.findByRole('menu');
    assert.ok(screen.getByText('⌘⌫'));
    fireEvent.keyDown(menu, { key: 'ArrowLeft', metaKey: true });
    fireEvent.keyDown(menu, { key: 'e', metaKey: true });
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  }
  assert.deepEqual(calls, ['edit', 'edit']);
});

for (const { platform, command, other } of [
  { platform: 'macos', command: 'metaKey', other: 'ctrlKey' },
  { platform: 'windows', command: 'ctrlKey', other: 'metaKey' },
]) {
  test(`the ${platform} command modifier finds, selects all and adds a folder to the selection`, async t => {
    mockDesktop(() => null);
    Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform });
    Object.assign(globalThis, { DOMRect: window.DOMRect, matchMedia: window.matchMedia });
    Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
    const { LibraryIndex, contexts, close } = await loadListsPage();
    t.after(async () => {
      cleanup();
      for (const name of ['paperTokDesktop', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
      Reflect.deleteProperty(document, 'fonts');
      await close();
    });
    let opened = 0;
    render(createElement(contexts.LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(LibraryIndex, {
        lists: [{ id: 'notes', name: 'Notes' }, { id: 'optics', name: 'Optics' }], query: '', rows: false, pending: false,
        open: () => { opened++; }, actions: () => [{ id: 'edit', label: 'Edit list', Icon: PencilSimple, onSelect() {} }],
      })));
    const folder = () => screen.getByRole('button', { name: 'Notes' });
    const search = screen.getByRole('searchbox', { name: 'Search lists' });
    fireEvent.keyDown(document.body, { key: 'f', [other]: true });
    assert.notEqual(document.activeElement, search);
    fireEvent.keyDown(document.body, { key: 'f', [command]: true });
    assert.equal(document.activeElement, search);
    assert.ok(fireEvent.keyDown(search, { key: 'a', [command]: true }), 'the field keeps its own Select all');
    assert.equal(screen.queryByText(/selected$/), null);

    fireEvent.click(folder(), { button: 0, detail: 1, [command]: true });
    assert.ok(screen.getByText('1 selected'));
    assert.equal(folder().getAttribute('aria-pressed'), 'true');
    assert.equal(screen.queryByRole('menu'), null);
    fireEvent.keyDown(folder(), { key: 'a', [other]: true });
    assert.ok(screen.getByText('1 selected'));
    fireEvent.keyDown(folder(), { key: 'a', [command]: true });
    assert.ok(screen.getByText('2 selected'));
    fireEvent.click(folder(), { button: 0, detail: 1, [command]: true });
    assert.ok(screen.getByText('1 selected'));
    fireEvent.keyDown(folder(), { key: 'Escape' });
    if (platform === 'macos') {
      fireEvent.click(folder(), { button: 0, detail: 1, ctrlKey: true });
      assert.ok(await screen.findByRole('menu', { name: 'Actions for Notes' }), 'Control-click is the secondary click');
      assert.equal(screen.queryByText(/selected$/), null);
    }
    assert.equal(opened, 0);
  });
}

test('Mac lists preserve a pending search, support End and wait for dates before showing history', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const { ListsPage, contexts, close } = await loadListsPage();
  t.after(async () => {
    cleanup();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  const { FeedContext, AuthContext, LanguageContext, AnalyticsContext } = contexts;
  const ids = Array.from({ length: 60 }, (_, i) => `2611.${10000 + i}`);
  let laterReads = 0;
  const edits: [string, boolean | undefined][] = [];
  const feed = {
    ensureReadLater: () => { laterReads++; },
    likedPaperIds: new Set(ids), savedPaperIds: new Set(),
    // The account menu already started the read. A second request resolves
    // immediately, before the library has an answer.
    interactionIdFor: () => null, ensurePersonalLibrary: async () => {}, lastLibraryBatch: () => undefined,
  };
  const page = (list: string) => createElement(MemoryRouter, { key: list, initialEntries: ['/lists/' + list] },
    createElement(Routes, null, createElement(Route, { path: '/lists/:listId', element:
      createElement(ListsPage, { onOpenPdf() {}, onEditPaper(paper, _focus, organize) { edits.push([paper.id, organize]); } }) })));
  const tree = (ready: boolean, list = '__favorites__', later = 'idle') => createElement(AuthContext.Provider, { value: { user: null } },
    createElement(AnalyticsContext.Provider, { value: { trackEvent() {} } },
      createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
        createElement(FeedContext.Provider, { value: {
          ...feed, readLaterStatus: later, personalLibraryReady: ready, readPaperIds: new Set(ids.slice(0, 2)),
          personalLibrary: later !== 'idle' ? {
            [ids[0]]: { paperId: ids[0], readLater: true, paper: { id: ids[0], title: 'The saved paper', year: 2026 } },
          } : ready ? { [ids[0]]: { readAt: 1 }, [ids[1]]: { readAt: 2 } } : {},
          libraryPapers: ready || list === '__read__' ? Object.fromEntries(ids.map((id, i) => [
            id, paperLegacyAdapter({ id, title: `Study number ${i}`, abstract: '' }),
          ])) : {},
        } }, page(list)))));
  const view = render(tree(false));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.ok(screen.getByText('Favorites'));
  assert.ok(screen.getByLabelText('Loading papers in this list...'));
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search this list' });
  fireEvent.change(search, { target: { value: 'number 59' } });
  view.rerender(tree(true));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  assert.equal(search.value, 'number 59');
  assert.ok(screen.getByText('Study number 59'));
  assert.equal(screen.queryAllByRole('button', { name: 'Edit note and tags' }).length, 0);
  const actions = screen.getByRole('button', { name: 'Actions for Study number 59' });
  for (const command of ['Edit note and tags', 'Organize paper']) {
    fireEvent.click(actions);
    fireEvent.click(await screen.findByRole('menuitem', { name: command }));
    await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  }
  assert.deepEqual(edits, [[ids[59], false], [ids[59], true]]);
  fireEvent.change(search, { target: { value: '' } });
  assert.ok(screen.getByText('Study number 0'));
  assert.equal(screen.queryAllByText('Study number 58').length, 0);
  fireEvent.keyDown(search, { key: 'End' });
  assert.equal(screen.queryAllByText('Study number 58').length, 0);
  fireEvent.keyDown(document.body, { key: 'ArrowDown', metaKey: true });
  assert.ok(screen.getByText('Study number 0'));
  assert.ok(screen.getByText('Study number 58'));
  assert.ok(screen.getByText('Study number 59'));

  view.rerender(tree(true, '__read_later__'));
  assert.ok(screen.getByLabelText('Loading papers in this list...'));
  assert.equal(screen.queryByText('This list is empty'), null);
  view.rerender(tree(false, '__read_later__', 'loading'));
  assert.ok(screen.getByText('The saved paper'));
  assert.ok(!screen.queryByRole('button', { name: 'Back to My lists' }));
  assert.ok(screen.getByRole('tab', { name: 'All papers' }));
  assert.equal(screen.queryByText('Export citations'), null);
  view.rerender(tree(true, '__read_later__', 'failed'));
  assert.equal(screen.queryByText('This list is empty'), null);
  assert.ok(screen.getByRole('tab', { name: 'All papers' }));
  assert.equal(screen.queryByText('Export citations'), null);
  const laterSearch = screen.getByRole('searchbox', { name: 'Search this list' });
  fireEvent.change(laterSearch, { target: { value: 'absent' } });
  assert.equal(screen.queryByText('No matching papers'), null);
  fireEvent.change(laterSearch, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  assert.equal(document.activeElement, screen.getByRole('heading', { name: 'Read later' }));
  assert.equal(laterReads, 2);
  view.rerender(tree(false, '__read_later__', 'ready'));
  assert.ok(screen.getByText('The saved paper'));
  assert.equal(screen.queryByLabelText('Loading papers in this list...'), null);

  view.rerender(tree(false, '__read__'));
  assert.ok(screen.getByText('Reading history'));
  assert.ok(!screen.queryByRole('button', { name: 'Back to My lists' }));
  assert.equal(screen.queryByText('Study number 0'), null);
  view.rerender(tree(true, '__read__'));
  assert.deepEqual(screen.getAllByText(/Study number/).map(row => row.textContent), ['Study number 1', 'Study number 0']);
});

for (const waitForUndo of [false, true]) {
  test(`a bookmark waits for the row ${waitForUndo ? 'Undo' : 'move'} and keeps the latest action`, async t => {
    Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
    const { ListsPage, contexts, close, firebase, caches, saveStores, useQuickSave, forgetAccountToasts } = await loadListsPage({ controlSaves: true });
    t.after(async () => {
      toast.dismiss();
      cleanup();
      Reflect.deleteProperty(globalThis, 'paperTokDesktop');
      await close();
    });
    const user = { uid: 'moving-reader', getIdToken: async () => '' };
    (await firebase()).auth.currentUser = user;
    forgetAccountToasts(user.uid);
    const paper = paperLegacyAdapter({ id: 'W42', title: 'Moving paper', year: 2026 });
    const alias = { ...paper, id: 'doi:10.1234/alias' };
    const visits = createSessionCache();
    visits.set('default', { paperId: paper.id, ids: [paper.id], filter: initialFilter });
    caches.rememberOwnLists(user.uid, [
      { id: 'reading', name: 'Reading', paperIds: [paper.id] },
      { id: 'methods', name: 'Methods', paperIds: [] },
    ]);
    caches.rememberFieldAnswers(user.uid, [paper.id]);
    caches.rememberSavedAnswers(user.uid, [paper.id]);
    const writes: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    saveStores.move = async () => {
      writes.push('move');
      if (!waitForUndo) await pending;
      return async () => { writes.push('undo'); await pending; };
    };
    const feed = {
      likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(),
      personalLibrary: {}, personalLibraryReady: true, libraryPapers: { [paper.id]: paper },
      interactionIdFor: () => paper.id, saveStateFor: () => ({ saved: false, readLater: false }),
      markSaved: async () => { writes.push('save'); }, toggleReadLater: async () => {},
    };
    function Bookmark() {
      const save = useQuickSave(() => {}, 'feed');
      return createElement('button', { onClick: () => { void save(alias); } }, 'Bookmark alias');
    }
    const route = createElement(MemoryRouter, { initialEntries: ['/lists/reading'] },
      createElement(Routes, null, createElement(Route, { path: '/lists/:listId', element:
        createElement(ListsPage, { visits, onOpenPdf() {}, onEditPaper() {} }) })));
    render(createElement(contexts.AuthContext, { value: { user } },
      createElement(contexts.LanguageContext, { value: { language: 'en', locale: 'en-US' } },
        createElement(contexts.AnalyticsContext, { value: { trackEvent() {}, markActivation() {} } },
          createElement(contexts.FeedContext, { value: feed }, route, createElement(Bookmark), createElement(Toaster))))));
    fireEvent.click(await screen.findByRole('button', { name: 'Actions for Moving paper' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to another list…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Methods' }));
    if (waitForUndo) fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Bookmark alias' }));
    const add = await screen.findByRole('button', { name: 'Add to list' });
    const before = [...writes];
    await act(async () => { release(); });
    if (!waitForUndo) await screen.findByText('Moved to Methods');
    assert.ok(add === screen.queryByRole('button', { name: 'Add to list' }));
    assert.equal(screen.queryByRole('button', { name: 'Undo' }), null);
    assert.deepEqual(before, waitForUndo ? ['move', 'undo'] : ['move']);
    assert.deepEqual(writes, [...before, 'save']);
  });
}

test('opening a desktop list renders all viewport rows immediately and prioritizes all visible Favorites preview ids', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const originalHeight = window.innerHeight;
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 });
  const { ListsPage, contexts, close, firebase } = await loadListsPage();
  t.after(async () => {
    cleanup();
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalHeight });
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  const user = { uid: 'viewport-reader', getIdToken: async () => '' };
  (await firebase()).auth.currentUser = user;
  const ids = Array.from({ length: 30 }, (_, i) => `2612.${10000 + i}`);
  const previewCalls: Array<{ paperId?: string; paperIds?: readonly string[]; onBatch: (records: Array<{ id: string; data: { paper?: { title: string; year: number } } }>) => void } | undefined> = [];
  const feed = {
    ensureReadLater: () => {},
    likedPaperIds: new Set(ids), savedPaperIds: new Set(), readPaperIds: new Set(),
    readLaterStatus: 'idle', personalLibraryReady: false, personalLibrary: {},
    libraryPapers: Object.fromEntries(ids.slice(0, 2).map((id, i) => [id, paperLegacyAdapter({ id, title: `Paper ${i}`, abstract: '' })])),
    interactionIdFor: () => null,
    ensurePersonalLibrary: async (preview?: typeof previewCalls[number]) => { previewCalls.push(preview); },
    lastLibraryBatch: () => undefined,
  };
  const route = createElement(MemoryRouter, { initialEntries: ['/lists/__favorites__'] },
    createElement(Routes, null, createElement(Route, { path: '/lists/:listId', element:
      createElement(ListsPage, { onOpenPdf() {}, onEditPaper() {} }) })));
  const view = render(createElement(contexts.AuthContext.Provider, { value: { user } },
    createElement(contexts.AnalyticsContext.Provider, { value: { trackEvent() {} } },
      createElement(contexts.LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
        createElement(contexts.FeedContext.Provider, { value: feed }, route)))));

  await waitFor(() => assert.ok(previewCalls.length > 0));
  const preview = previewCalls[0];
  assert.ok(preview?.paperIds && preview.paperIds.length >= 20, `expected at least 20 prioritized preview ids at 1080px height, got ${preview?.paperIds?.length}`);
  assert.equal(preview.paperId, ids[0]);
  assert.equal(preview.paperIds[19], ids[19]);

  // Merging rows past index 12 from an early batch renders them immediately without waiting for IntersectionObserver.
  act(() => {
    preview.onBatch(ids.slice(2, 22).map((id, offset) => ({
      id, data: { paper: { title: `Paper ${offset + 2}`, year: 2026 } },
    })));
  });
  await screen.findByText('Paper 19');
  assert.ok(view.container.querySelectorAll('.lists-expanded-papers > .list-row').length >= 20);
});

test('opening a custom desktop list with uncached rows past index 2 prioritizes all visible ids and streams arriving batches', async t => {
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  const originalHeight = window.innerHeight;
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 });
  const { ListsPage, contexts, close, firebase, caches } = await loadListsPage();
  t.after(async () => {
    cleanup();
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalHeight });
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  const user = { uid: 'custom-list-reader', getIdToken: async () => '' };
  (await firebase()).auth.currentUser = user;
  const ids = Array.from({ length: 25 }, (_, i) => `2612.${20000 + i}`);
  caches.rememberOwnLists(user.uid, [{ id: 'gravity', name: 'Gravity', paperIds: ids }]);
  const previewCalls: Array<{ paperId?: string; paperIds?: readonly string[]; onBatch: (records: Array<{ id: string; data: { paper?: { title: string; year: number } } }>) => void } | undefined> = [];
  const feed = {
    ensureReadLater: () => {},
    likedPaperIds: new Set(), savedPaperIds: new Set(ids), readPaperIds: new Set(),
    readLaterStatus: 'idle', personalLibraryReady: false, personalLibrary: {},
    // Only the first two papers are cached from the folder cover preview.
    libraryPapers: Object.fromEntries(ids.slice(0, 2).map((id, i) => [id, paperLegacyAdapter({ id, title: `Gravity Paper ${i}`, abstract: '' })])),
    interactionIdFor: () => null,
    ensurePersonalLibrary: async (preview?: typeof previewCalls[number]) => { previewCalls.push(preview); },
    lastLibraryBatch: () => undefined,
  };
  const route = createElement(MemoryRouter, { initialEntries: ['/lists/gravity'] },
    createElement(Routes, null, createElement(Route, { path: '/lists/:listId', element:
      createElement(ListsPage, { onOpenPdf() {}, onEditPaper() {} }) })));
  render(createElement(contexts.AuthContext.Provider, { value: { user } },
    createElement(contexts.AnalyticsContext.Provider, { value: { trackEvent() {} } },
      createElement(contexts.LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
        createElement(contexts.FeedContext.Provider, { value: feed }, route)))));

  await waitFor(() => assert.ok(previewCalls.length > 0));
  const preview = previewCalls[0];
  assert.ok(preview?.paperIds && preview.paperIds.length >= 20, `expected custom list preview ids on mount, got ${preview?.paperIds?.length}`);
  assert.equal(preview.paperId, ids[0]);
  assert.equal(preview.paperIds[19], ids[19]);

  // Simulate the first library wave landing while the custom list opens.
  act(() => {
    preview.onBatch(ids.slice(2, 22).map((id, offset) => ({
      id, data: { paper: { title: `Gravity Paper ${offset + 2}`, year: 2026 } },
    })));
  });
  await screen.findByText('Gravity Paper 19');
});
