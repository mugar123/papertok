import '../../../tests/dom/dom-environment.ts';
import { registerHooks } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { loadListsPage } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';

test('a previous create cannot close, fail or unlock a new list form', async t => {
  mockDesktop(() => null);
  Object.assign(globalThis, { DOMRect: window.DOMRect, matchMedia: window.matchMedia });
  // Use the real index and its history entries. Control only the order in
  // which Firestore acknowledges the three writes.
  const sdk = import.meta.resolve('firebase/firestore');
  const store = 'data:text/javascript,' + encodeURIComponent(`
    export * from ${JSON.stringify(sdk + '?original')};
    export const collection = () => ({}), doc = () => ({}), query = value => value;
    const empty = fromCache => ({ metadata: { fromCache }, docs: [], empty: true, size: 0, forEach() {} });
    export const getDocsFromCache = async () => empty(true);
    export const getDocs = async () => empty(false);
    export const driver = {};
    export const setDoc = (_, list) => driver.create(list.name);
  `);
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'firebase/firestore' || specifier === sdk) return { url: store, shortCircuit: true };
    return next(specifier, context);
  } });
  t.after(() => hooks.deregister());
  const { driver }: { driver: { create: (name: string) => Promise<void> } } = await import(store);
  const writes: string[] = [];
  const finish = new Map<string, () => void>();
  driver.create = name => new Promise<void>((resolve, reject) => {
    writes.push(name);
    finish.set(name, name === 'A' ? () => reject(new Error('Refused A')) : resolve);
  });
  const { ListsPage, contexts, DesktopNavigationContext, caches, firebase, close } = await loadListsPage();
  t.after(async () => {
    cleanup();
    for (const key of ['paperTokDesktop', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, key);
    await close();
  });
  const user = { uid: 'reader', getIdToken: async () => '' };
  (await firebase()).auth.currentUser = user;
  caches.rememberOwnLists(user.uid, []);
  const feed = { likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(),
    personalLibrary: {}, personalLibraryReady: true, libraryPapers: {} };
  const router = createMemoryRouter([{
    path: '/lists', element: createElement(ListsPage, { onOpenPdf() {}, onEditPaper() {} }),
  }], { initialEntries: ['/lists'] });
  t.after(() => router.dispose());
  render(createElement(contexts.AuthContext, { value: { user } },
    createElement(contexts.LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(contexts.AnalyticsContext, { value: { trackEvent() {} } },
        createElement(contexts.FeedContext, { value: feed },
          createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) },
            createElement(RouterProvider, { router })))))));
  const submit = async (name: string) => {
    await act(async () => { await router.navigate('/lists', { state: { createList: true } }); });
    const form = within(await screen.findByRole('dialog', { name: 'New list' }));
    fireEvent.change(form.getByRole('textbox'), { target: { value: name } });
    fireEvent.click(form.getByRole('button', { name: 'Create' }));
    await waitFor(() => assert.ok(finish.has(name)));
  };
  const back = async () => {
    await act(async () => { await router.navigate(-1); });
    await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  };
  await submit('A');
  await back();
  await submit('B');
  await act(async () => { finish.get('A')!(); });
  const second = within(screen.getByRole('dialog'));
  assert.equal(second.queryByRole('alert'), null);
  assert.ok(second.getByRole('button', { name: 'Creating...' }));
  fireEvent.keyDown(second.getByRole('textbox'), { key: 'Enter' });
  assert.deepEqual(writes, ['A', 'B']);
  await back();
  await submit('C');
  await act(async () => { finish.get('B')!(); });
  assert.ok(within(screen.getByRole('dialog')).getByRole('button', { name: 'Creating...' }));
  await act(async () => { finish.get('C')!(); });
  await waitFor(() => assert.equal(screen.queryByRole('dialog'), null));
  assert.deepEqual(writes, ['A', 'B', 'C']);
});
