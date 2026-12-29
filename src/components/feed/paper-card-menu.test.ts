import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadPaperCard } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { stubWorker } from '../../../tests/dom/worker-stub.ts';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';

async function card(t: TestContext, desktop = true, alias = false, desktopNotes?: object) {
  if (desktop) {
    mockDesktop(() => null);
    t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  }
  const { PaperCard, AuthContext, FeedContext, FollowingContext, AnalyticsContext, SimilarFeedContext, LanguageProvider, caches, close } = await loadPaperCard();
  const worker = stubWorker();
  t.after(async () => { cleanup(); worker.stop(); await close(); });
  const paper = paperLegacyAdapter({
    id: '2611.00024', trialRegistration: 'NCT00000012', title: 'Optical signals', abstract: 'A series of weak pulses.',
  });
  const calls: string[] = [];
  const handlers = {
    onOpenPdf: (item: Paper) => { calls.push('open ' + item.id); },
    onLike: (item: Paper) => { calls.push('like ' + item.id); },
    onSaveToList: (item: Paper) => { calls.push('save ' + item.id); },
    onPickList: (item: Paper) => { calls.push('organize ' + item.id); },
    onNotInterested: (item: Paper) => { calls.push('dismiss ' + item.id); },
  };
  if (alias) caches.rememberOwnLists('reader', [
    { id: 'existing', name: 'Existing', paperIds: ['W42'] },
    { id: 'publisher', name: 'Publisher', paperIds: ['doi:10.1234/alias'] },
    { id: 'unrelated', name: 'Other', paperIds: ['W7'] },
  ]);
  const tree = (isSaved = false, marksUnknown = false, guest = false) => createElement(MemoryRouter, null,
    createElement(AuthContext.Provider, { value: { user: guest ? null : { uid: 'reader' }, institution: null } },
      createElement(FollowingContext.Provider, { value: { followedByType: {}, isFollowing: () => false, isFollowPending: () => false, loading: false } },
        createElement(AnalyticsContext.Provider, { value: { trackEvent: () => Promise.resolve() } },
          createElement(LanguageProvider, null,
            createElement(SimilarFeedContext.Provider, { value: { openSimilar: () => {} } },
              createElement(FeedContext, { value: {
                desktopNotes,
                saveStateFor: (id: string) => ({ saved: id === 'W42' }),
                interactionIdFor: (_item: Paper, mark?: 'saved') => alias && mark === 'saved' ? 'W42' : paper.id,
                libraryCopyFor: (item: Paper) => item.id === 'W42' ? { id: 'W42', paper: { id: 'W42', doi: '10.1234/alias' } } : null,
              } },
                createElement(PaperCard, { paper, analyticsSurface: 'search', isSaved, marksUnknown, publicMode: guest, ...handlers }))))))));
  const view = render(tree());
  return {
    calls, title: screen.getByRole('heading', { name: paper.title }),
    update: (saved: boolean, waiting: boolean) => view.rerender(tree(saved, waiting)),
    signOut: () => view.rerender(tree(false, false, true)),
  };
}

test('right-clicking a Mac card gives that paper’s commands without activating Save or Like', async t => {
  const { calls, title, update } = await card(t);
  assert.equal(fireEvent.contextMenu(title, { button: 2, clientX: 48, clientY: 72 }), false);
  const menu = within(await screen.findByRole('menu', { name: 'More actions' }));
  for (const name of ['Read article', 'About this paper', 'Copy link', 'Mark as read']) {
    assert.ok(menu.getByRole('menuitem', { name }));
  }
  const cite = menu.getByRole('menuitem', { name: 'Cite' });
  fireEvent.keyDown(cite, { key: 'ArrowRight' });
  const commands = await screen.findByRole('menu', { name: 'Cite' });
  assert.ok(within(commands).getByRole('menuitem', { name: 'Copy BibTeX' }));
  fireEvent.keyDown(commands, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu', { name: 'Cite' })));
  const dismiss = menu.getByRole('menuitem', { name: 'Not interested' });
  fireEvent.mouseDown(dismiss, { button: 2 });
  fireEvent.contextMenu(dismiss, { button: 2 });
  fireEvent.mouseUp(dismiss, { button: 2 });
  assert.deepEqual(calls, []);
  fireEvent.click(menu.getByRole('menuitem', { name: 'Save to Read later' }));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.deepEqual(calls, ['save 2611.00024']);

  update(true, false);
  fireEvent.contextMenu(title, { button: 2 });
  const saved = within(await screen.findByRole('menu', { name: 'More actions' }));
  assert.ok(!saved.queryByRole('menuitem', { name: 'Save to Read later' }));
  fireEvent.click(saved.getByRole('menuitem', { name: 'Organize paper…' }));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.deepEqual(calls, ['save 2611.00024', 'organize 2611.00024']);
});

test('Control-click on Read opens the menu and only choosing Read opens the paper', async t => {
  const { calls } = await card(t);
  const read = screen.getByRole('button', { name: 'Read article' });
  assert.equal(fireEvent.click(read, { ctrlKey: true, button: 0, detail: 1 }), false);
  const menu = within(await screen.findByRole('menu', { name: 'More actions' }));
  assert.deepEqual(calls, []);
  fireEvent.click(menu.getByRole('menuitem', { name: 'Read article' }));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.deepEqual(calls, ['open 2611.00024']);
  fireEvent.click(read);
  assert.deepEqual(calls, ['open 2611.00024', 'open 2611.00024']);
});

test('the card’s keyboard menu respects pending saves and Escape returns to the focused control', async t => {
  const { update, calls } = await card(t);
  update(false, true);
  const read = screen.getByRole('button', { name: 'Read article' });
  read.focus();
  for (const key of [{ key: 'F10', shiftKey: true }, { key: 'ContextMenu' }]) {
    assert.equal(fireEvent.keyDown(read, key), false);
    const popup = await screen.findByRole('menu', { name: 'More actions' });
    const menu = within(popup);
    await waitFor(() => assert.ok(popup.contains(document.activeElement)));
    assert.ok(!menu.queryByRole('menuitem', { name: 'Mark as read' }));
    const save = menu.getByRole('menuitem', { name: 'Save to Read later' });
    assert.equal(save.getAttribute('aria-disabled'), 'true');
    fireEvent.click(save);
    assert.deepEqual(calls, []);
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    await waitFor(() => assert.ok(!screen.queryByRole('menu') && document.activeElement === read));
  }
});

test('links and selected words keep their own commands and More keeps its usual menu', async t => {
  const { title } = await card(t);
  // The header or the Overview box shows it, by the card's size.
  const [link] = screen.getAllByRole('link', { name: /ClinicalTrials.gov/ });
  assert.equal(fireEvent.contextMenu(link, { button: 2 }), true);
  window.getSelection()!.selectAllChildren(title);
  assert.equal(fireEvent.keyDown(title, { key: 'F10', shiftKey: true }), true);
  window.getSelection()!.removeAllRanges();
  assert.ok(!screen.queryByRole('menu'));
  const more = screen.getByRole('button', { name: 'More actions' });
  fireEvent.mouseDown(more);
  const menu = within(await screen.findByRole('menu', { name: 'More actions' }));
  assert.ok(menu.getByRole('menuitem', { name: 'Cite' }));
  assert.ok(!menu.queryByRole('menuitem', { name: 'Save to Read later' }));
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu') && document.activeElement === more));
});

test('a focus that moves on while More is closing stays where it went', async t => {
  await card(t);
  fireEvent.mouseDown(screen.getByRole('button', { name: 'More actions' }));
  const menu = await screen.findByRole('menu', { name: 'More actions' });
  await waitFor(() => assert.ok(menu.contains(document.activeElement)));
  let faded = () => {};
  const finished = new Promise<void>(resolve => { faded = resolve; });
  Object.defineProperty(menu, 'getAnimations', { configurable: true, value: () => [{ finished }] });
  fireEvent.keyDown(menu, { key: 'Escape' });
  const read = screen.getByRole('button', { name: 'Read article' });
  read.focus();
  faded();
  await waitFor(() => assert.ok(!menu.isConnected));
  assert.ok(document.activeElement === read);
});

test('the web card leaves the context menu to the browser', async t => {
  const { title } = await card(t, false);
  assert.equal(fireEvent.contextMenu(title, { button: 2 }), true);
  assert.ok(!screen.queryByRole('menu'));
});

test('Mac shortcuts run the displayed paper action once and respect disabled rows and submenus', async t => {
  const { calls, title, update } = await card(t);
  const open = async () => {
    fireEvent.contextMenu(title, { button: 2 });
    return screen.findByRole('menu', { name: 'More actions' });
  };
  const menu = await open();
  const save = within(menu).getByRole('menuitem', { name: 'Save to Read later' });
  assert.equal(save.getAttribute('aria-keyshortcuts'), 'Meta+S');
  assert.equal(save.querySelector('kbd')?.textContent, '⌘S');
  fireEvent.keyDown(within(menu).getByRole('menuitem', { name: 'Cite' }), { key: 'ArrowRight' });
  const cite = await screen.findByRole('menu', { name: 'Cite' });
  fireEvent.keyDown(cite, { key: 's', metaKey: true });
  assert.deepEqual(calls, []);
  fireEvent.keyDown(cite, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu', { name: 'Cite' })));
  fireEvent.keyDown(save, { key: 's', metaKey: true, repeat: true });
  assert.deepEqual(calls, []);
  fireEvent.keyDown(menu, { key: 's', metaKey: true });
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.deepEqual(calls, ['save 2611.00024']);
  update(true, true);
  const waiting = await open();
  fireEvent.keyDown(waiting, { key: 'S', metaKey: true, shiftKey: true });
  assert.deepEqual(calls, ['save 2611.00024']);
  assert.ok(screen.getByRole('menu'));
});

test('an open bookmark menu learns the list stored under the newly checked Read later ID', async t => {
  const listeners = new Set<() => void>();
  const notes = new Map([['openalex:W7', { readLater: true }]]);
  let snapshot = { notes: new Map() };
  let answer!: () => void;
  let reads = 0;
  const { calls } = await card(t, true, true, {
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => snapshot,
    idFor: (_paper: Paper, id: string) => id,
    knownPaper: () => snapshot.notes.size ? { organizer: { savedId: 'W42', readLaterId: 'openalex:W7', ids: ['W42'] } } : undefined,
    readPaper: () => new Promise<void>(resolve => {
      reads += 1;
      answer = () => {
        snapshot = { notes };
        listeners.forEach(listener => listener());
        resolve();
      };
    }),
  });
  fireEvent.keyDown(screen.getByRole('button', { name: 'Save' }), { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Save to list' });
  const choice = () => within(menu).getByRole('menuitem', { name: /Other/ });
  assert.notEqual(choice().getAttribute('aria-disabled'), 'true');
  assert.equal(within(choice()).queryByText('Already saved'), null);
  assert.equal(within(menu).queryByText('Checking which lists contain this paper…'), null);
  const known = within(menu).getByRole('menuitem', { name: /Existing/ });
  assert.equal(known.getAttribute('aria-disabled'), 'true');
  assert.ok(within(known).getByText('Already saved'));
  fireEvent.click(known);
  assert.deepEqual(calls, []);
  await act(async () => { answer(); });
  assert.equal(choice().getAttribute('aria-disabled'), 'true');
  assert.ok(within(choice()).getByText('Already saved'));
  fireEvent.click(choice());
  assert.deepEqual(calls, []);
  assert.equal(reads, 1);
});

test('a right-click can choose a cached list before the paper lookup has answered', async t => {
  let reads = 0;
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  const { calls } = await card(t, true, true, {
    idFor: (_item: Paper, id: string) => id,
    knownPaper: () => undefined,
    readPaper: () => { reads++; return delayed; },
  });
  const previous = globalThis.AbortController;
  globalThis.AbortController = window.AbortController;
  t.after(() => { globalThis.AbortController = previous; });
  const trigger = screen.getByRole('button', { name: 'Save' });
  assert.equal(reads, 0, 'scrolling past cards does not fetch their notes');
  fireEvent.contextMenu(trigger, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Save to list' });
  assert.equal(reads, 1);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Other' }));
  assert.deepEqual(calls, ['save 2611.00024']);
  await act(async () => { release(); });
});

test('a bookmark menu can retry an unresolved list check before choosing a destination', async t => {
  let reads = 0;
  const { calls } = await card(t, true, true, {
    idFor: (_paper: Paper, id: string) => id,
    knownPaper: () => reads > 1 ? { organizer: { savedId: 'W42', readLaterId: 'W42', ids: ['W42'] } } : undefined,
    readPaper: async () => {
      reads += 1;
      if (reads === 1) throw new Error('Unavailable');
    },
  });
  fireEvent.keyDown(screen.getByRole('button', { name: 'Save' }), { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Save to list' });
  const choice = () => within(menu).getByRole('menuitem', { name: 'Other' });
  assert.equal(choice().getAttribute('aria-disabled'), 'true');
  fireEvent.click(await within(menu).findByRole('menuitem', { name: 'Retry' }));
  await waitFor(() => assert.notEqual(choice().getAttribute('aria-disabled'), 'true'));
  fireEvent.click(choice());
  assert.deepEqual(calls, ['save 2611.00024']);
  assert.equal(reads, 2);
});

test('the bookmark menu checks the saved ID and its stored DOI when both are missing from the card', async t => {
  const { calls, signOut } = await card(t, true, true);
  const save = screen.getByRole('button', { name: 'Save' });
  save.focus();
  fireEvent.keyDown(save, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Save to list' });
  const existing = within(menu).getByRole('menuitem', { name: /Existing/ });
  assert.equal(existing.getAttribute('aria-disabled'), 'true');
  assert.ok(within(existing).getByText('Already saved'));
  assert.equal(within(menu).getByRole('menuitem', { name: /Publisher/ }).getAttribute('aria-disabled'), 'true');
  assert.notEqual(within(menu).getByRole('menuitem', { name: 'Other' }).getAttribute('aria-disabled'), 'true');
  fireEvent.click(existing);
  assert.deepEqual(calls, []);
  signOut();
  await waitFor(() => assert.equal(screen.queryByText('Existing'), null));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Save' }), { key: 'F10', shiftKey: true });
  assert.equal(screen.queryByRole('menu', { name: 'Save to list' }), null);
});
