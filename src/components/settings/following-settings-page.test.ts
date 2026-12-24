import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { loadFollowSurfaces } from '../../../tests/dom/component-modules.ts';
import { createFollowEntity, type FollowEntity, type FollowInput } from '../../utils/following.ts';

let app: Awaited<ReturnType<typeof loadFollowSurfaces>>;
before(async () => { app = await loadFollowSurfaces(); });
after(async () => app.close());
afterEach(() => { cleanup(); toast.dismiss(); });

const entity = createFollowEntity({ type: 'author', id: 'A101', displayName: 'Ada Lovelace' })!;
const journal = createFollowEntity({ type: 'journal', id: 'S24807848', displayName: 'Physical Review Letters' })!;

function list(followed: boolean, toggleFollow: (entity: FollowInput) => Promise<boolean>, open = true, uid = 'reader', pending = false) {
  return followsDialog(followed ? [entity] : [], toggleFollow, { open, uid, pending });
}

function followsDialog(followedEntities: FollowEntity[], toggleFollow: (entity: FollowInput) => Promise<boolean>,
  { open = true, uid = 'reader', pending = false, loading = false, error }: {
    open?: boolean; uid?: string; pending?: boolean; loading?: boolean; error?: Error;
  } = {}) {
  const { FollowingDialog, Toaster, ThemeContext, AuthContext, LanguageContext, FollowingContext } = app;
  const accountFollows = followedEntities.filter(item => item.type !== 'journal');
  const followedByType: Record<string, FollowEntity[]> = {};
  for (const item of followedEntities) (followedByType[item.type] ??= []).push(item);
  const value = { followedByType, followedEntities, accountFollows, loading, error,
    isFollowing: (input: FollowInput) => followedEntities.some(item => item.canonicalId === input.canonicalId && item.type === input.type),
    isFollowPending: () => pending, toggleFollow };
  return createElement(MemoryRouter, null,
    createElement(ThemeContext.Provider, { value: { theme: 'light' } },
      createElement(AuthContext.Provider, { value: { user: { uid } } },
        createElement(LanguageContext.Provider, { value: { language: 'en', locale: 'en' } },
          createElement(FollowingContext.Provider, { value },
            createElement(Toaster), open && createElement(FollowingDialog, { open }))))));
}

async function confirmUnfollow(name = 'Unfollow Ada Lovelace') {
  app.forgetAccountToasts('reader');
  fireEvent.click(await screen.findByRole('button', { name }));
  const question = await screen.findByRole('alertdialog');
  fireEvent.click(within(question).getByRole('button', { name: 'Unfollow' }));
}

test('the Follows dialog puts Undo in Notifications and a failed Undo stays available as an error', async t => {
  t.mock.method(console, 'error', () => {});
  const view = render(list(true, async () => false));
  await confirmUnfollow();
  const notice = await screen.findByText('Unfollowed Ada Lovelace');
  assert.ok(notice.closest('[data-sonner-toast]'));
  const undo = screen.getByText('Undo');
  assert.ok(undo.closest('[data-sonner-toast]'));
  view.rerender(list(false, async () => { throw new Error('offline'); }));
  fireEvent.click(undo);
  const failure = await screen.findByText('Could not follow Ada Lovelace. Try again.');
  assert.ok(failure.closest('[data-sonner-toast]'));
  assert.ok(screen.getByRole('dialog'));
});

test('Undo still restores the original follow after Settings closes', async () => {
  const view = render(list(true, async () => false));
  await confirmUnfollow();
  await screen.findByText('Unfollowed Ada Lovelace');
  const restored: FollowInput[] = [];
  view.rerender(list(false, async input => { restored.push(input); return true; }, false));
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  assert.deepEqual(restored, [entity]);
  assert.ok((await screen.findByText('Following Ada Lovelace')).closest('[data-sonner-toast]'));
  assert.deepEqual(toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []), ['Following Ada Lovelace']);
});

test('Undo after leaving the list cannot toggle a follow that was already restored elsewhere', async () => {
  let toggles = 0;
  const toggle = async () => { toggles++; return false; };
  const view = render(list(true, toggle));
  await confirmUnfollow();
  await screen.findByText('Unfollowed Ada Lovelace');
  view.rerender(list(false, toggle));
  view.rerender(list(true, toggle, false));
  fireEvent.click(screen.getByText('Undo'));
  assert.equal(toggles, 1);
});

test('a departing Undo cannot follow on another account', async () => {
  let toggles = 0;
  const toggle = async () => { toggles++; return false; };
  const view = render(list(true, toggle));
  await confirmUnfollow();
  const undo = await screen.findByText('Undo');
  view.rerender(list(false, toggle));
  app.forgetAccountToasts('other-reader');
  fireEvent.click(undo);
  assert.equal(toggles, 1);
  await waitFor(() => assert.ok(!screen.queryByText('Undo')));
});

test('a refused Unfollow appears once in Notifications while the list stays open', async t => {
  t.mock.method(console, 'error', () => {});
  render(list(true, async () => { throw new Error('offline'); }));
  await confirmUnfollow();
  const failure = await screen.findByText('Could not unfollow Ada Lovelace. Try again.');
  assert.ok(failure.closest('[data-sonner-toast]'));
  assert.ok(screen.getByRole('button', { name: 'Unfollow Ada Lovelace' }));
  assert.equal(screen.queryByText('Undo'), null);
});

const followingName = 'Following Ada Lovelace. Unfollow';

test('web keeps its four follow types and no local journal settings', async () => {
  render(list(true, async () => false));
  const strip = await screen.findByRole('tablist');
  assert.equal(within(strip).getAllByRole('tab').length, 4);
  assert.equal(within(strip).queryByRole('tab', { name: /Journals/ }), null);
  assert.equal(screen.queryByText(/only on this device/), null);
});

test('the desktop Journals tab explains local storage even before following a journal', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  render(list(true, async () => false));
  const journals = await screen.findByRole('tab', { name: 'Journals 0' });
  assert.equal(screen.getAllByRole('tab').length, 5);
  fireEvent.click(journals);
  assert.equal(journals.getAttribute('aria-selected'), 'true');
  assert.ok(screen.getByText(/Journal follows are saved only on this device/));
  fireEvent.click(screen.getByRole('tab', { name: 'Authors 1' }));
  assert.equal(screen.queryByText(/only on this device/), null);
});

test('Journals opens and stays usable after the last unfollow while account follows are loading', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const toggles: FollowInput[] = [];
  const toggle = async (item: FollowInput) => toggles.push(item) === 2;
  const journals = (followed: boolean) => followsDialog(followed ? [journal] : [], toggle, { loading: true });
  const view = render(journals(true));
  const tab = await screen.findByRole('tab', { name: 'Journals 1' });
  assert.equal(tab.getAttribute('aria-selected'), 'true');
  const link = screen.getByRole('link', { name: 'Physical Review Letters' });
  assert.equal(link.getAttribute('href'), '/explorer/source/S24807848');
  assert.ok(link.querySelector('svg'));
  assert.ok(screen.getByText('Journal follows are saved only on this device.'));
  const name = 'Following Physical Review Letters. Unfollow';
  const button = screen.getByRole('button', { name });
  assert.equal(button.textContent, 'Following');
  assert.equal(button.querySelector('svg'), null);
  fireEvent.pointerOver(button, { pointerType: 'mouse' });
  assert.equal(button.textContent, 'Unfollow');
  fireEvent.pointerOut(button, { pointerType: 'mouse' });
  await confirmUnfollow(name);
  await screen.findByText('Unfollowed Physical Review Letters');
  view.rerender(journals(false));
  assert.ok(screen.getByRole('tab', { name: 'Journals 0' }) === tab);
  assert.ok(screen.getByRole('button', { name: 'Follow Physical Review Letters' }) === button);
  assert.equal(button.textContent, 'Follow');
  assert.ok(button.querySelector('svg'));
  fireEvent.click(button);
  await screen.findByText('Following Physical Review Letters');
  view.rerender(journals(true));
  assert.deepEqual(toggles, [journal, journal]);
  assert.equal(button.textContent, 'Following');
  assert.equal(button.querySelector('svg'), null);
  fireEvent.click(screen.getByRole('tab', { name: 'Authors 0' }));
  assert.ok(within(screen.getByRole('tabpanel')).getByRole('status'));
});

test('before any interaction a late account snapshot still selects the first populated desktop tab', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const toggle = async () => false;
  const view = render(followsDialog([journal], toggle, { loading: true }));
  const tab = await screen.findByRole('tab', { name: 'Journals 1', selected: true });
  await waitFor(() => assert.ok(document.activeElement === tab));
  view.rerender(followsDialog([entity, journal], toggle));
  assert.ok(document.activeElement === screen.getByRole('tab', { name: 'Authors 1', selected: true }));
  assert.ok(screen.getByRole('link', { name: 'Ada Lovelace' }));
});

test('web still selects the first populated tab on arrival', async () => {
  const toggle = async () => false;
  const view = render(followsDialog([], toggle, { loading: true }));
  await screen.findByRole('tab', { name: /Authors/, selected: true });
  const topic = createFollowEntity({ type: 'topic', id: 'T123', displayName: 'Optics' })!;
  view.rerender(followsDialog([topic], toggle));
  assert.ok(screen.getByRole('tab', { name: /Topics/, selected: true }));
  assert.equal(screen.queryByRole('tab', { name: /Journals/ }), null);
});

test('an author arriving after the reader enters a journal row preserves the link and its focus', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const toggle = async () => false;
  const view = render(followsDialog([journal], toggle, { loading: true }));
  const link = await screen.findByRole('link', { name: journal.displayName });
  act(() => link.focus());
  assert.ok(document.activeElement === link);
  view.rerender(followsDialog([entity, journal], toggle));
  assert.ok(screen.getByRole('tab', { name: 'Journals 1', selected: true }));
  assert.ok(document.activeElement === link && link.isConnected);
  fireEvent.click(screen.getByRole('tab', { name: 'Authors 1' }));
  assert.ok(screen.getByRole('link', { name: entity.displayName }));
});

test('choosing the already active Journals tab keeps it usable if account loading fails with a fallback author', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const toggles: FollowInput[] = [];
  const toggle = async (item: FollowInput) => toggles.push(item) === 2;
  const view = render(followsDialog([journal], toggle, { loading: true }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Journals 1', selected: true }));
  const failure = { error: new Error('offline') };
  view.rerender(followsDialog([entity, journal], toggle, failure));
  assert.ok(screen.getByRole('tab', { name: 'Journals 1', selected: true }));
  await confirmUnfollow('Following Physical Review Letters. Unfollow');
  await screen.findByText('Unfollowed Physical Review Letters');
  view.rerender(followsDialog([entity], toggle, failure));
  fireEvent.click(screen.getByRole('button', { name: 'Follow Physical Review Letters' }));
  await screen.findByText('Following Physical Review Letters');
  assert.deepEqual(toggles, [journal, journal]);
});

test('desktop Follows keeps the same control and shows the plus only when it can follow again', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const toggles: FollowInput[] = [];
  const toggle = async (item: FollowInput) => toggles.push(item) === 2;
  const view = render(list(true, toggle));
  const row = await screen.findByRole('button', { name: followingName });
  assert.equal(row.textContent, 'Following');
  assert.ok(!row.querySelector('svg'));
  await confirmUnfollow(followingName);
  await screen.findByText('Unfollowed Ada Lovelace');
  const undo = screen.getByText('Undo');

  view.rerender(list(false, toggle, true, 'reader', true));
  assert.ok(row === screen.getByRole('button', { name: 'Follow Ada Lovelace' }));
  assert.equal(row.getAttribute('aria-busy'), 'true');
  fireEvent.click(row);
  assert.equal(toggles.length, 1);

  view.rerender(list(false, toggle));
  assert.ok(screen.getByText('0 follows influence your recommendations.'));
  assert.ok(screen.getByRole('tab', { name: 'Authors 0' }));
  assert.equal(row.textContent, 'Follow');
  assert.equal(row.querySelectorAll('svg[aria-hidden="true"]').length, 1);
  assert.ok(!row.hasAttribute('aria-haspopup'));
  fireEvent.click(row);
  await screen.findByText('Following Ada Lovelace');
  view.rerender(list(true, toggle));
  fireEvent.click(undo);
  assert.deepEqual(toggles, [entity, entity]);
  assert.ok(row === screen.getByRole('button', { name: followingName }));
  assert.equal(row.textContent, 'Following');
  assert.ok(!row.querySelector('svg'));
  assert.ok(screen.getByRole('tab', { name: 'Authors 1' }));
  assert.ok(!screen.queryByRole('alertdialog'));
});

test('a follow kept for the current desktop visit never shows on the next account', async t => {
  mockDesktop(() => {});
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const toggle = async () => false;
  const view = render(list(true, toggle));
  await confirmUnfollow(followingName);
  await screen.findByText('Unfollowed Ada Lovelace');
  view.rerender(list(false, toggle));
  const action = screen.getByRole('button', { name: 'Follow Ada Lovelace' });
  view.rerender(list(false, toggle, true, 'another-reader'));
  assert.ok(!action.isConnected);
  assert.ok(screen.getByText('Nothing followed here yet'));
  view.rerender(list(false, toggle));
  assert.ok(!screen.queryByRole('button', { name: 'Follow Ada Lovelace' }));
});
