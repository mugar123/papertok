import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { after, afterEach, before, mock, test } from 'node:test';
import { createElement, type ReactNode, useState } from 'react';
import { AnimatePresence, usePresence } from 'framer-motion';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadDesktopEntityMenus } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { paperLegacyAdapter } from '../../models/paper.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { createFollowEntity, type FollowInput } from '../../utils/following.ts';
import { createSessionCache } from '../../utils/session-cache.ts';
import { readRecentSearches, updateRecentSearches } from './recent-searches.ts';

// Synthetic OpenAlex search result and author profile.
const author = { id: 'https://openalex.org/A104', display_name: 'Ada Lovelace', works_count: 7 };
const followedAuthor = createFollowEntity({ type: 'author', id: author.id, displayName: author.display_name })!;

const orcid = { id: '0000-0002-1825-0097', host: 'orcid.org', name: 'Example Reader', connectedAt: '2026-01-01' };

let app: Awaited<ReturnType<typeof loadDesktopEntityMenus>>;
let desktop: ReturnType<typeof mockDesktop>;
before(async () => {
  // The OpenAlex client captures fetch when the modules load.
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // Synthetic ORCID and OpenAlex responses. Only two papers appear on both records.
    if (url.hostname === 'pub.orcid.org') return Response.json({
      group: [1, 2, 3, 4].map(n => ({
        'work-summary': [{
          'put-code': n, title: { title: { value: `Recorded paper ${n}` } },
          'external-ids': { 'external-id': n === 4 ? [] : [{ 'external-id-type': 'doi', 'external-id-value': `10.1000/paper${n}` }] },
        }],
      })),
    });
    if (url.searchParams.get('filter')?.startsWith('author.orcid:')) return Response.json({
      meta: { count: 4 },
      results: [1, 2, 7, 9].map(n => ({
        id: `https://openalex.org/W40${n}`, display_name: `OpenAlex paper ${n}`, title: `OpenAlex paper ${n}`,
        doi: n <= 2 ? `https://doi.org/10.1000/paper${n}` : null, publication_year: 2026,
        authorships: [
          { author: { id: 'https://openalex.org/A70', display_name: orcid.name, orcid: `https://orcid.org/${orcid.id}` } },
          { author: { id: author.id, display_name: author.display_name } },
        ],
      })),
    });
    if (url.pathname.endsWith('/authors/A104')) return Response.json({
      ...author, last_known_institutions: [{ display_name: 'Example University' }],
    });
    if (url.pathname.endsWith('/authors')) return Response.json({ results: [author] });
    return Response.json({ results: [], items: [], meta: { count: 0 } });
  });
  desktop = mockDesktop(() => null);
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { HTMLAnchorElement: window.HTMLAnchorElement, DOMRect: window.DOMRect, matchMedia: window.matchMedia });
  app = await loadDesktopEntityMenus();
});
after(async () => {
  Reflect.deleteProperty(document, 'fonts');
  Reflect.deleteProperty(navigator, 'clipboard');
  for (const key of ['paperTokDesktop', 'HTMLAnchorElement', 'DOMRect', 'matchMedia']) Reflect.deleteProperty(globalThis, key);
  await app.close();
  mock.restoreAll();
});
afterEach(() => {
  cleanup();
  toast.dismiss();
  localStorage.clear();
  sessionStorage.clear();
  app.decisions.length = 0;
});

function Page() {
  const location = useLocation();
  return createElement('output', { 'aria-label': 'Page', 'data-search': location.search }, location.pathname);
}

function surface(child: ReactNode, { path = '/', followed = false, guest = false, feeds = {}, focusSearch = false, reactStrictMode = false, state = undefined as object | undefined } = {}) {
  const { DesktopPageMenu, DesktopNavigationContext, contexts, CustomFeedsContext } = app;
  const readLater = new Set<string>();
  const copies: string[] = [];
  const toggles: FollowInput[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { copies.push(value); },
  } });
  const navigation = new DesktopNavigation(history);
  const applied: string[] = [];
  const tree = (pending = false, following = followed, uid = 'reader') => {
    const followedEntities = following ? [followedAuthor] : [];
    const values: Record<keyof typeof contexts, unknown> = {
      AuthContext: { user: guest ? null : { uid }, orcid: path === '/profile' ? orcid : null },
      AnalyticsContext: { trackEvent: async () => {} },
      LanguageContext: { language: 'en', locale: 'en' },
      FollowingContext: {
        followedEntities, followedByType: { author: followedEntities },
        isFollowing: () => following, isFollowPending: () => pending,
        toggleFollow: async (entity: FollowInput) => {
          applied.push(following ? 'unfollow' : 'follow');
          toggles.push(entity);
          return !following;
        },
      },
      FeedContext: {
        papers: [], personalLibrary: {}, likedPaperIds: new Set(), savedPaperIds: new Set(), readPaperIds: new Set(),
        interactionIdFor: (paper: { id: string }) => paper.id,
        saveStateFor: () => ({ saved: true, readLater: false }),
        toggleReadLater: async (paper: { id: string }, value: boolean) => {
          if (value) readLater.add(paper.id);
          else readLater.delete(paper.id);
        },
      },
      SimilarFeedContext: { openSimilar() {} },
    };
    const entry = focusSearch || state ? { pathname: '/search', search: path.slice('/search'.length), state: state ?? { focusSearch } } : path;
    let content: ReactNode = createElement(MemoryRouter, { initialEntries: [entry] },
      createElement(CustomFeedsContext.Provider, { value: { feeds: [], status: 'ready', ...feeds } },
        createElement(DesktopNavigationContext, { key: uid, value: navigation },
          createElement(DesktopPageMenu, null, child, createElement(Page)))));
    for (const name of Object.keys(values) as Array<keyof typeof contexts>) {
      content = createElement(contexts[name].Provider, { value: values[name] }, content);
    }
    return content;
  };
  const view = render(tree(), { reactStrictMode });
  return {
    switchAccount: (uid: string) => view.rerender(tree(false, followed, uid)),
    readLater, toggles, copies, applied, update: (pending: boolean, following?: boolean) => view.rerender(tree(pending, following)),
    page: () => screen.getByLabelText('Page').textContent,
  };
}

const dismissed = () => waitFor(() => assert.ok(!screen.queryByRole('menu')));
const confirmations = (title: string) => toast.getToasts().filter(item => 'title' in item && item.type === 'success' && item.title === title).length;

test('a new account on the same search URL starts on its own landing', async () => {
  function AccountSearch() {
    const [visits] = useState(() => createSessionCache());
    const props = { searchSlot: null, visits, navigationType: 'REPLACE' };
    return createElement(app.SearchPage, props);
  }
  const { switchAccount } = surface(createElement(AccountSearch), { path: '/search?scope=authors' });
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Ada Lovelace' } });
  await screen.findByRole('heading', { name: 'Best match' });
  await waitFor(() => assert.deepEqual(readRecentSearches('reader'), ['Ada Lovelace']));
  await waitFor(() => assert.match(screen.getByLabelText('Page').dataset.search ?? '', /q=Ada\+Lovelace/));
  switchAccount('other');
  await waitFor(() => assert.equal(screen.getByLabelText('Page').dataset.search, ''));
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, '');
  assert.ok(screen.getByRole('heading', { name: 'Try a search' }));
  assert.equal(screen.queryByRole('tabpanel'), null);
  assert.equal(screen.queryByText('Ada Lovelace'), null);
  assert.deepEqual(readRecentSearches('other'), []);
});

test('a paper handed over by quick search leaves its search with the account that ran it', async () => {
  const paper = paperLegacyAdapter({ id: 'local', title: 'Unindexed paper' });
  function AccountSearch() {
    const [visits] = useState(() => {
      const cache = createSessionCache();
      cache.set(JSON.stringify(['default', 'signals', 'all']), {
        results: { papers: [paper], authors: [], topics: [], institutions: [], journals: [], projects: [] }, pending: [], issues: [],
      });
      return cache;
    });
    const props = { searchSlot: null, visits, navigationType: 'PUSH' };
    return createElement(app.SearchPage, props);
  }
  const { switchAccount } = surface(createElement(AccountSearch), { path: '/search?q=signals', state: { paper, searchOwner: 'reader' } });
  // The page takes the paper out of its history entry once it has opened it.
  await act(async () => {});
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, 'signals');
  switchAccount('other');
  await waitFor(() => assert.equal(screen.getByLabelText('Page').dataset.search, ''));
  assert.equal(screen.getByRole<HTMLInputElement>('searchbox').value, '');
});

// The test account has not finished the onboarding, so the gate sends it there too.
for (const [who, guest, searchOwner, returnTo] of [
  ['a visitor', true, 'reader', '/search'],
  ['another account', false, 'other', '/search'],
  ['its own account', false, 'reader', '/search?q=Ada+Lovelace'],
] as const) {
  test(`the gate returns ${who} to ${returnTo} from a search that ${searchOwner} ran`, async () => {
    function Welcome() {
      return createElement('output', { 'aria-label': 'Return' }, useLocation().state?.returnTo);
    }
    surface(createElement(Routes, null,
      createElement(Route, { path: '/search', element: createElement(app.ProtectedRoute, null, 'Results') }),
      createElement(Route, { path: '/onboarding', element: createElement(Welcome) })),
    { path: '/search?q=Ada+Lovelace', guest, state: { searchOwner } });
    assert.equal((await screen.findByLabelText('Return')).textContent, returnTo);
  });
}

test('a URL alone does not save a successful query', async () => {
  surface(createElement(app.SearchPage, { searchSlot: null }), { path: '/search?q=Ada+Lovelace&scope=authors' });
  await screen.findByRole('heading', { name: 'Best match' });
  assert.deepEqual(readRecentSearches('reader'), []);
});

for (const query of ['Luis lopez USAL', 'Luis Lopez-Diaz']) {
  test(`Best match requires a name match for ${query}`, () => {
    const visits = createSessionCache();
    const candidate = { ...author, display_name: 'Luis Lopez-Diaz', affiliationQuery: 'Luis lopez USAL' };
    visits.set(JSON.stringify(['default', query, 'authors']), {
      results: { papers: [], authors: [candidate], topics: [], institutions: [], journals: [], projects: [] }, pending: [], issues: [],
    });
    surface(createElement(app.SearchPage, { searchSlot: null, visits }), { path: '/search?q=' + encodeURIComponent(query) + '&scope=authors' });
    assert.ok(within(screen.getByRole('tabpanel')).getByText(candidate.display_name));
    assert.equal(Boolean(screen.queryByRole('heading', { name: 'Best match' })), query === candidate.display_name);
  });
}

test('the page saves successful searches for quick search and removes them from the same account', async () => {
  updateRecentSearches('other', 'Private query');
  // The page writes its query to the URL in place, as the app's router reports it.
  const props = { searchSlot: null, navigationType: 'REPLACE' };
  surface(createElement(app.SearchPage, props), { path: '/search?scope=authors' });
  const field = screen.getByRole('searchbox');
  fireEvent.change(field, { target: { value: 'Ada Lovelace' } });
  assert.ok(await screen.findByRole('heading', { name: 'Best match' }));
  assert.ok(screen.getByRole('tab', { name: 'Papers —' }));
  fireEvent.keyDown(field, { key: 'Escape' });
  assert.ok(await screen.findByRole('button', { name: 'Remove from recent: Ada Lovelace' }));
  cleanup();
  surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove from recent: Ada Lovelace' }));
  cleanup();
  surface(createElement(app.SearchPage, { searchSlot: null }), { path: '/search' });
  assert.ok(screen.getByRole('heading', { name: 'Try a search' }));
  assert.deepEqual(readRecentSearches('other'), ['Private query']);
});

test('recent queries can be removed with the menu shortcut without searching or touching another account', async () => {
  for (const uid of ['reader', 'other']) updateRecentSearches(uid, 'Dark matter');
  updateRecentSearches('reader', 'Another search');
  surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  const remove = await screen.findByRole('button', { name: 'Remove from recent: Dark matter' });
  assert.equal(fireEvent.keyDown(remove, { key: 'F10', shiftKey: true }), false);
  const menu = await screen.findByRole('menu', { name: 'Recent search actions' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Search again' }));
  assert.ok(within(menu).getByRole('menuitem', { name: 'Remove from recent' }));
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Back' }), null);
  fireEvent.keyDown(menu, { key: 'Backspace', metaKey: true, repeat: true });
  assert.deepEqual(readRecentSearches('reader'), ['Another search', 'Dark matter']);
  fireEvent.keyDown(menu, { key: 'Backspace', metaKey: true });
  await dismissed();
  assert.deepEqual(readRecentSearches('reader'), ['Another search']);
  assert.deepEqual(readRecentSearches('other'), ['Dark matter']);
  assert.equal(screen.queryByText('Dark matter'), null);
  assert.equal(screen.getByRole<HTMLInputElement>('combobox').value, '');
});

test('Search again from the recent row action returns typing focus to the query field', async () => {
  updateRecentSearches('reader', 'Dark matter');
  surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  const field = await screen.findByRole<HTMLInputElement>('combobox');
  field.focus();
  fireEvent.keyDown(field, { key: 'Home' });
  fireEvent.keyDown(field, { key: 'ArrowRight' });
  const remove = screen.getByRole('button', { name: 'Remove from recent: Dark matter' });
  assert.ok(document.activeElement === remove, 'ArrowRight focuses Remove');
  fireEvent.keyDown(remove, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Search again' }));
  await dismissed();
  assert.equal(field.value, 'Dark matter');
  assert.ok(document.activeElement === field, 'Search again focuses the query field');
});

test('recent queries have a separate Remove cell and removing the active one returns to search', async t => {
  // cmdk dispatches its Enter event on the selected DOM row.
  const originalEvent = globalThis.Event;
  globalThis.Event = window.Event;
  t.after(() => { globalThis.Event = originalEvent; });
  updateRecentSearches('reader', 'Dark matter');
  surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  const field = await screen.findByRole<HTMLInputElement>('combobox');
  const grid = screen.getByRole('grid', { name: 'Suggestions' });
  assert.equal(field.getAttribute('aria-controls'), grid.id);
  assert.equal(field.getAttribute('aria-haspopup'), 'grid');
  const recent = within(grid).getByRole('rowgroup', { name: 'Recent' });
  const [query, actions] = within(recent).getAllByRole('gridcell');
  assert.equal(query.textContent, 'Dark matter');
  const remove = within(actions).getByRole('button', { name: 'Remove from recent: Dark matter' });
  field.focus();
  fireEvent.keyDown(field, { key: 'End' });
  fireEvent.keyDown(field, { key: 'Home' });
  assert.equal(field.getAttribute('aria-activedescendant'), within(recent).getByRole('row', { selected: true }).id);
  fireEvent.keyDown(field, { key: 'ArrowRight' });
  assert.equal(document.activeElement, remove);
  fireEvent.keyDown(remove, { key: 'ArrowLeft' });
  assert.equal(document.activeElement, field);
  remove.focus();
  fireEvent.click(remove);
  assert.equal(document.activeElement, field);
  assert.equal(field.value, '');
  assert.equal(field.getAttribute('aria-activedescendant'), null);
  assert.ok(!within(grid).queryByRole('row', { selected: true }));
  assert.deepEqual(readRecentSearches('reader'), []);
  fireEvent.keyDown(field, { key: 'Home' });
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.equal(field.value, 'Cosmology');
});

test('a suggestion copies its full query, and Open starts the same search as the row', async () => {
  const { copies } = surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  const suggestion = await screen.findByText('MIT');
  fireEvent.pointerMove(suggestion, { pointerType: 'mouse' });
  const selected = screen.getByRole('row', { selected: true });
  assert.ok(selected.contains(suggestion));
  assert.equal(screen.getByRole('combobox').getAttribute('aria-activedescendant'), selected.id);
  fireEvent.contextMenu(suggestion, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Search actions' });
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Remove from recent' }), null);
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await dismissed();
  assert.deepEqual(copies, ['Massachusetts Institute of Technology']);
  fireEvent.contextMenu(suggestion, { button: 2 });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'o', metaKey: true });
  await dismissed();
  assert.equal(screen.getByRole<HTMLInputElement>('combobox').value, 'Massachusetts Institute of Technology');
});

test('the palette acts on the current follow state without picking the row or dismissing the dialog', async () => {
  let closed = false;
  const { toggles, applied, update, page } = surface(createElement(app.SearchCommand, { open: true, onOpenChange(open) { closed = !open; } }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Authors' }));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Ada Lovelace' } });
  fireEvent.contextMenu(await screen.findByText('Ada Lovelace'), { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Result actions' });
  const follow = within(menu).getByRole('menuitem', { name: 'Follow' });
  update(true);
  assert.equal(follow.getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(menu, { key: 'f', metaKey: true, shiftKey: true });
  assert.deepEqual(toggles, []);
  update(false, true);
  assert.ok(within(menu).getByRole('menuitem', { name: 'Unfollow' }));
  fireEvent.keyDown(menu, { key: 'f', metaKey: true, shiftKey: true });
  await dismissed();
  assert.deepEqual(toggles, [{ type: 'author', id: author.id, name: author.display_name }]);
  assert.deepEqual(applied, ['unfollow']);
  assert.equal(confirmations('Unfollowed Ada Lovelace'), 1);
  assert.equal(closed, false);
  assert.equal(page(), '/');
  fireEvent.keyDown(screen.getByRole('button', { name: 'Following' }), { key: 'ContextMenu' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open author' }));
  await dismissed();
  assert.equal(closed, true);
  assert.equal(page(), '/explorer/author/A104');
});

test('a followed author link opens its own actions, and Unfollow still asks for confirmation', async () => {
  const { toggles, page } = surface(createElement(app.FollowingDialog, { open: true }), { followed: true, path: '/settings/following' });
  const authorLink = await screen.findByRole('link', { name: 'Ada Lovelace' });
  fireEvent.click(authorLink, { ctrlKey: true, button: 0, detail: 1 });
  const menu = await screen.findByRole('menu', { name: 'Followed item actions' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Open author' }));
  assert.ok(within(menu).getByRole('menuitem', { name: 'Copy name' }));
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Copy link' }), null);
  fireEvent.keyDown(menu, { key: 'f', shiftKey: true, metaKey: true });
  assert.ok(await screen.findByRole('alertdialog', { name: 'Unfollow "Ada Lovelace"?' }));
  assert.deepEqual(toggles, []);
  assert.equal(page(), '/settings/following');
});


test('a search interrupted during its debounce waits for the same page to return', async () => {
  const visits = createSessionCache();
  function HeldPage() {
    // Keep the outgoing page mounted for the whole debounce, as the slide does.
    usePresence();
    const props = { searchSlot: null, visits, navigationType: 'REPLACE' };
    return createElement(app.SearchPage, props);
  }
  function Journey() {
    const [active, setActive] = useState(true);
    return createElement('div', null,
      createElement('button', { onClick: () => setActive(value => !value) }, 'Change page'),
      createElement(AnimatePresence, { initial: false }, active && createElement(HeldPage, { key: 'search' })));
  }
  surface(createElement(Journey), { path: '/search?scope=authors' });
  const change = () => fireEvent.click(screen.getByText('Change page'));
  const search = () => new URLSearchParams(screen.getByLabelText('Page').dataset.search).get('q') ?? '';
  const field = screen.getByLabelText('Search PaperTok');
  fireEvent.change(field, { target: { value: 'optics' } });
  change();
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 370)));
  assert.equal(search(), '', 'leaving must not replace the destination');
  change();
  await waitFor(() => assert.equal(search(), 'optics'));
  assert.ok(screen.getByLabelText('Search PaperTok') === field, 'the field stayed mounted');
  fireEvent.change(field, { target: { value: '' } });
  change();
  await act(() => new Promise<void>(resolve => setTimeout(resolve, 20)));
  assert.equal(search(), 'optics', 'clearing must also wait for the return');
  change();
  await waitFor(() => assert.equal(search(), ''));
});

test('a search result has one menu, and a direct ORCID copies the ID without the action label', async () => {
  const visits = createSessionCache();
  const id = '0000-0002-1825-0097';
  visits.set(JSON.stringify(['default', id, 'authors']), {
    results: { papers: [], authors: [author], topics: [], institutions: [], journals: [], projects: [] }, pending: [], issues: [],
  });
  const { copies, toggles, page } = surface(createElement(app.SearchPage, { searchSlot: null, visits }), {
    path: `/search?q=${id}&scope=authors`,
  });
  const row = await screen.findByRole('button', { name: 'View ORCID profile' });
  fireEvent.keyDown(row, { key: 'ContextMenu' });
  const direct = await screen.findByRole('menu');
  assert.ok(within(direct).getByRole('menuitem', { name: 'Copy ORCID iD' }));
  assert.equal(within(direct).queryByRole('menuitem', { name: 'Copy name' }), null);
  fireEvent.keyDown(direct, { key: 'c', metaKey: true });
  await dismissed();
  assert.deepEqual(copies, [id]);
  const result = await screen.findByRole('button', { name: author.display_name });
  fireEvent.contextMenu(result, { button: 2 });
  const menu = await screen.findByRole('menu');
  assert.ok(within(menu).getByRole('menuitem', { name: 'Open' }));
  assert.ok(within(menu).getByRole('menuitem', { name: 'Copy name' }));
  fireEvent.keyDown(menu, { key: 'f', shiftKey: true, metaKey: true });
  await dismissed();
  assert.deepEqual(toggles.map(input => input.id), [author.id]);
  assert.equal(confirmations('Following Ada Lovelace'), 1);
  assert.equal(page(), '/search');
});

test('reconnecting the Explorer list preserves the restored scroll offset', async () => {
  const visits = createSessionCache();
  const paper = paperLegacyAdapter({ id: 'W401', title: 'Optical signals' });
  visits.set(JSON.stringify(['author', 'A104', '', null]), {
    entity: author, publications: { position: { current: 970 }, more: { page: 2, papers: [paper], hasMore: false } },
  });
  surface(createElement(Routes, null,
    createElement(Route, { path: '/explorer/:type/:id', element: createElement(app.Explorer, { visits }) })),
  { path: '/explorer/author/A104', reactStrictMode: true });
  const title = await screen.findByRole('button', { name: 'Optical signals' });
  assert.equal(title.closest('.explorer-content')?.scrollTop, 970);
});

test('the Explorer paper menu keeps Save before copy and returns keyboard focus to the title', async t => {
  const { auth } = await app.firebase();
  auth.currentUser = { uid: 'reader', getIdToken: async () => 'test' };
  t.after(() => { auth.currentUser = null; });
  const visits = createSessionCache();
  const paper = paperLegacyAdapter({ id: 'W401', doi: '10.1000/paper1', title: 'Optical signals' });
  visits.set(JSON.stringify(['author', 'A104', '', null]), {
    entity: author, publications: { position: { current: 0 }, more: { page: 2, papers: [paper], hasMore: false } },
  });
  const path = '/explorer/author/A104';
  const { page, readLater } = surface(createElement(Routes, null,
    createElement(Route, { path: '/explorer/:type/:id', element: createElement(app.Explorer, { visits }) }),
    createElement(Route, { path: '/paper/:id', element: 'Opened paper' })), { path });
  const title = await screen.findByRole('button', { name: 'Optical signals' });
  assert.equal(screen.queryByRole('button', { name: 'More paper actions' }), null);
  title.focus();
  fireEvent.keyDown(title, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Paper actions' });
  const items = within(menu).getAllByRole('menuitem');
  const names = ['Open paper', 'Save to Read later', 'Copy title', 'Copy DOI', 'Copy paper link'];
  assert.equal(items.length, names.length);
  names.forEach((name, index) => assert.ok(items[index] === within(menu).getByRole('menuitem', { name })));
  fireEvent.keyDown(menu, { key: 'Escape' });
  await dismissed();
  await waitFor(() => assert.ok(document.activeElement === title));
  fireEvent.keyDown(title, { key: 'ContextMenu' });
  await screen.findByRole('menu', { name: 'Paper actions' });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Save to Read later' }));
  await dismissed();
  await waitFor(() => assert.deepEqual([...readLater], ['W401']));
  fireEvent.keyDown(title, { key: 'ContextMenu' });
  await screen.findByRole('menu', { name: 'Paper actions' });
  assert.equal(page(), path);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open paper' }));
  assert.ok(screen.getByText('Opened paper'));
});

for (const guest of [true, false]) {
  test(`an Explorer profile offers its public URL and ${guest ? 'no account commands for guests' : 'the signed-in actions'}`, async () => {
    const visits = createSessionCache();
    const path = guest ? '/public/entity/author/A104' : '/explorer/author/A104';
    const explorer = createElement(app.Explorer, { visits, publicMode: guest });
    const { copies, toggles } = surface(createElement(Routes, null,
      createElement(Route, { path: guest ? '/public/entity/:type/:id' : '/explorer/:type/:id', element: explorer })), { path, guest });
    const heading = await screen.findByRole('heading', { name: author.display_name });
    fireEvent.contextMenu(heading, { button: 2 });
    const menu = await screen.findByRole('menu', { name: 'Profile actions' });
    assert.equal(Boolean(within(menu).queryByRole('menuitem', { name: 'Follow' })), !guest);
    assert.equal(Boolean(within(menu).queryByRole('menuitem', { name: 'Make it a feed' })), !guest);
    fireEvent.keyDown(menu, { key: 'c', shiftKey: true, metaKey: true });
    await dismissed();
    assert.equal(new URL(copies[0]).pathname, '/public/entity/author/A104');
    if (!guest) {
      fireEvent.keyDown(screen.getByRole('button', { name: 'Follow' }), { key: 'F10', shiftKey: true });
      fireEvent.keyDown(await screen.findByRole('menu'), { key: 'f', shiftKey: true, metaKey: true });
      await dismissed();
      assert.equal(toggles[0].type, 'author');
      assert.equal(confirmations('Following Ada Lovelace'), 1);
    }
    const institution = await screen.findByRole('button', { name: 'Example University' });
    fireEvent.contextMenu(institution, { button: 2 });
    const related = await screen.findByRole('menu');
    assert.ok(within(related).getByRole('menuitem', { name: 'Open institution' }));
    assert.equal(within(related).queryByRole('menuitem', { name: 'Follow' }), null);
    fireEvent.keyDown(related, { key: 'c', metaKey: true });
    await dismissed();
    assert.equal(copies[1], 'Example University');
  });
}

test('the Feeds dialog guards list boundaries, edits the chosen feed and uses the delete confirmation', async () => {
  const calls: string[] = [];
  const feeds = {
    feeds: ['Thesis', 'Reading'].map(name => ({ name, id: name.toLowerCase(), order: 'best', ingredients: [] })),
    moveFeed: async (id: string, delta: number) => { calls.push(`${id} ${delta}`); },
    openFeedEditor: ({ feedId }: { feedId: string }) => calls.push(`edit ${feedId}`),
    confirmDeleteFeed: (id: string) => calls.push(`confirm ${id}`),
  };
  surface(createElement(app.FeedsDialog, { open: true, onOpenChange() {} }), { feeds });
  const first = await screen.findByRole('heading', { name: 'Thesis' });
  fireEvent.contextMenu(first, { button: 2 });
  const menu = await screen.findByRole('menu');
  const moveUp = within(menu).getByRole('menuitem', { name: 'Move up' });
  assert.equal(moveUp.getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(menu, { key: 'ArrowUp', metaKey: true });
  assert.deepEqual(calls, []);
  fireEvent.keyDown(menu, { key: 'ArrowDown', metaKey: true });
  await dismissed();
  assert.deepEqual(calls, ['thesis 1']);
  const edit = screen.getByRole('button', { name: 'Edit Reading' });
  fireEvent.keyDown(edit, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'e', metaKey: true });
  await dismissed();
  fireEvent.contextMenu(first, { button: 2 });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Backspace', metaKey: true });
  await dismissed();
  assert.deepEqual(calls, ['thesis 1', 'edit reading', 'confirm thesis']);
});

test('the feed editor can add a result, copy a chosen keyword and remove it from its chip', async () => {
  const { copies } = surface(createElement(app.FeedDialog, { onClosed() {} }));
  const search = await screen.findByRole('searchbox');
  fireEvent.change(search, { target: { value: 'dark matter' } });
  const keyword = await screen.findByRole('button', { name: /“dark matter”/ });
  keyword.focus();
  fireEvent.keyDown(keyword, { key: 'F10', shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'Add to feed' }), { key: 'Enter', metaKey: true });
  await dismissed();
  assert.equal(keyword.getAttribute('aria-pressed'), 'true');
  const chip = screen.getByRole('button', { name: 'Remove dark matter' });
  fireEvent.contextMenu(screen.getByText('dark matter'), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy query' }));
  await dismissed();
  assert.deepEqual(copies, ['dark matter']);
  chip.focus();
  fireEvent.keyDown(chip, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menuitem', { name: 'Remove from feed' }), { key: 'Backspace', metaKey: true });
  await dismissed();
  await waitFor(() => assert.ok(document.activeElement === search));
  assert.equal(keyword.getAttribute('aria-pressed'), 'false');
});

test('editing a feed can copy a category name or remove it from a selected result', async () => {
  const feed = { id: 'myfeed01', name: 'Thesis', order: 'newest', ingredients: [{ kind: 'category', id: 'cs.AI' }] };
  const { copies } = surface(createElement(app.FeedDialog, { feedId: feed.id, onClosed() {} }), { feeds: { feeds: [feed] } });
  const search = await screen.findByRole('searchbox');
  fireEvent.change(search, { target: { value: 'Artificial Intelligence' } });
  const result = await screen.findByRole('button', { name: /Artificial Intelligence/, pressed: true });
  fireEvent.contextMenu(result, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy name' }));
  await dismissed();
  assert.deepEqual(copies, ['Artificial Intelligence']);
  fireEvent.contextMenu(result, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove from feed' }));
  await dismissed();
  assert.equal(result.getAttribute('aria-pressed'), 'false');
  await waitFor(() => assert.ok(!screen.queryByRole('button', { name: 'Remove Artificial Intelligence' })));
});

test('Copy title from summary history leaves the private history and reading level out', async t => {
  t.mock.method(console, 'warn', () => {});
  const title = 'Optical signals';
  app.rememberSummaryHistory('reader', { rows: [{
    id: 'private-summary', paperId: 'private-paper', paperKey: 'key', title, level: 'beginner', updatedAt: null, pdfUrl: '',
  }], cursor: null, hasMore: false });
  const { copies } = surface(createElement(app.SummaryHistory, { uid: 'reader' }));
  fireEvent.contextMenu(await screen.findByRole('button', { name: /Optical signals/ }), { button: 2 });
  const menu = await screen.findByRole('menu');
  assert.ok(within(menu).getByRole('menuitem', { name: 'Copy title' }));
  assert.equal(within(menu).queryByRole('menuitem', { name: /Copy.+link/ }), null);
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await dismissed();
  assert.deepEqual(copies, [title]);
});

test('the profile offers public record data, coauthor actions and confirmation before disconnecting', async t => {
  t.mock.method(console, 'warn', () => {});
  const { copies, toggles } = surface(createElement(app.ProfilePage), { path: '/profile' });
  const link = await screen.findByRole('link', { name: /Recorded paper 3/ });
  fireEvent.contextMenu(link, { button: 2 });
  const publication = await screen.findByRole('menu');
  assert.ok(within(publication).getByRole('menuitem', { name: 'Open DOI' }));
  fireEvent.keyDown(publication, { key: 'c', code: 'KeyC', altKey: true, metaKey: true });
  await dismissed();
  assert.deepEqual(copies, ['10.1000/paper3']);
  fireEvent.contextMenu(await screen.findByText('Ada Lovelace'), { button: 2 });
  const coauthor = await screen.findByRole('menu', { name: 'Coauthor actions' });
  assert.equal(within(coauthor).queryByRole('menuitem', { name: /Open/ }), null);
  fireEvent.keyDown(coauthor, { key: 'f', shiftKey: true, metaKey: true });
  await dismissed();
  assert.deepEqual(toggles.map(input => input.id), ['A104']);
  assert.equal(confirmations('Following Ada Lovelace'), 1);
  const record = screen.getByRole('link', { name: /orcid.org/ });
  fireEvent.keyDown(record, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'Backspace', metaKey: true });
  assert.ok(await screen.findByRole('alertdialog', { name: 'Disconnect ORCID?' }));
});

test('a publication without a DOI has a keyboard menu for its title and no link commands', async t => {
  t.mock.method(console, 'warn', () => {});
  const { copies } = surface(createElement(app.ProfilePage), { path: '/profile' });
  const row = (await screen.findByText('Recorded paper 4')).closest<HTMLElement>('[role="listitem"]')!;
  row.focus();
  assert.ok(document.activeElement === row);
  fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Publication actions' });
  assert.equal(within(menu).getAllByRole('menuitem').length, 1);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy title' }));
  await dismissed();
  assert.deepEqual(copies, ['Recorded paper 4']);
  assert.equal(screen.getByRole('link', { name: /Recorded paper 3/ }).closest<HTMLElement>('[role="listitem"]')?.tabIndex, -1);
});

test('a focused profile publication can open and copy its link without offering to organize it', async () => {
  const { copies, page } = surface(createElement(app.ProfilePage), { path: '/profile' });
  const title = await screen.findByRole('button', { name: 'OpenAlex paper 7' });
  title.focus();
  assert.ok(fireEvent.keyDown(title, { key: 'S', metaKey: true, shiftKey: true }));
  fireEvent.keyDown(title, { key: 'C', metaKey: true, shiftKey: true });
  assert.equal(copies.length, 1);
  const link = new URL(copies[0]);
  assert.match(link.pathname, /^\/paper\//);
  assert.equal(page(), '/profile');
  fireEvent.keyDown(title, { key: 'o', metaKey: true });
  assert.equal(page(), link.pathname);
  assert.deepEqual(title.getAttribute('aria-keyshortcuts')?.split(' ').sort(), ['Meta+O', 'Shift+Meta+C']);
  assert.deepEqual(app.decisions, []);
});

test('publication context actions reuse the profile decisions, including Undo and Show again', async t => {
  t.mock.method(console, 'warn', () => {});
  const { page } = surface(createElement(app.ProfilePage), { path: '/profile' });
  fireEvent.contextMenu(await screen.findByRole('button', { name: 'OpenAlex paper 7' }), { button: 2 });
  const candidate = await screen.findByRole('menu');
  assert.ok(within(candidate).getByRole('menuitem', { name: 'This is mine' }));
  assert.ok(within(candidate).getByRole('menuitem', { name: 'Not mine' }));
  fireEvent.keyDown(candidate, { key: 'm', metaKey: true, shiftKey: true });
  await dismissed();
  const undo = await screen.findByRole('button', { name: 'Undo: OpenAlex paper 7' });
  fireEvent.keyDown(undo, { key: 'ContextMenu' });
  fireEvent.keyDown(await screen.findByRole('menu'), { key: 'z', metaKey: true });
  await dismissed();
  assert.ok(await screen.findByRole('button', { name: 'This is mine: OpenAlex paper 7' }));
  fireEvent.click(screen.getByRole('button', { name: 'Marked as not yours (1)' }));
  fireEvent.contextMenu(screen.getByRole('button', { name: 'OpenAlex paper 9' }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Show again' }));
  await dismissed();
  assert.ok(await screen.findByRole('button', { name: 'This is mine: OpenAlex paper 9' }));
  fireEvent.contextMenu(screen.getByRole('link', { name: /W408/ }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove' }));
  await dismissed();
  assert.equal(screen.queryByRole('link', { name: /W408/ }), null);
  assert.equal(page(), '/profile');
  assert.deepEqual(app.decisions, [
    ['reader', 'openalex:W407', 'mine'], ['reader', 'openalex:W407', null],
    ['reader', 'openalex:W409', null], ['reader', 'openalex:W408', null],
  ]);
});

test('desktop search renders entity icons without adding controls or a visual attribute', async () => {
  const visits = createSessionCache();
  visits.set(JSON.stringify(['default', 'signals', 'all']), {
    results: {
      authors: [author],
      institutions: [{ id: 'https://ror.org/05dxps055', display_name: 'Signal Institute', country_code: 'US' }],
      topics: [{ id: 'https://openalex.org/T10463', display_name: 'Signal processing' }],
      journals: [{ id: 'https://openalex.org/S1', display_name: 'Signal Letters', publisher: 'Signal Press' }],
      projects: [{ id: 'project-signals', title: 'Signals in space', funder: 'Research Council' }],
      papers: [paperLegacyAdapter({ id: 'W101', title: 'Optical signals', year: 2016, journal: 'Journal of Optics', primaryCategory: 'quant-ph' })],
    },
    pending: [], issues: [],
  });
  surface(createElement(app.SearchPage, { searchSlot: null, visits }), { path: '/search?q=signals' });
  await screen.findByRole('button', { name: 'Optical signals' });
  for (const section of ['authors', 'institutions', 'topics', 'journals', 'projects', 'papers']) {
    const row = document.querySelector<HTMLElement>(`.search-section[data-section="${section}"] .list-row`);
    assert.ok(row, section);
    assert.equal(row.hasAttribute('visual'), false, section);
    const content = row.querySelector(':scope > .list-row-content');
    assert.ok(content, section);
    if (section === 'papers') {
      assert.equal(row.firstElementChild, content);
      assert.match(row.textContent, /2016/);
      assert.doesNotMatch(row.textContent, /Journal of Optics|Quantum Physics/);
      assert.equal(row.querySelector('.list-row-entity'), null);
      continue;
    }
    const graphic = content.previousElementSibling;
    assert.ok(graphic && graphic.matches(section === 'authors' ? '.ee-author-icon' : '.search-visual'), section);
    assert.equal(graphic.getAttribute('aria-hidden'), 'true');
    assert.ok(graphic.querySelector('svg, img'));
    assert.equal(graphic.querySelector('a, button, [tabindex]'), null);
    const title = content.querySelector<HTMLButtonElement>('.list-row-title-btn');
    assert.ok(title);
    title.focus();
    assert.equal(document.activeElement, title);
  }
});

test('a submitted Search focuses once and leaves the paper open when the reader takes its title bar', async t => {
  const visits = createSessionCache();
  visits.set(JSON.stringify(['default', 'signals', 'papers']), {
    results: {
      papers: [paperLegacyAdapter({ id: 'W101', title: 'Optical signals' })],
      authors: [], topics: [], institutions: [], journals: [], projects: [],
    },
    pending: [], issues: [],
  });
  // The shared test loader only declares the inline field (a null slot).
  const Search = app.SearchPage as (props: {
    searchSlot: HTMLElement | null; visits: typeof visits; navigationType: 'PUSH';
  }) => ReactNode;
  function Journey() {
    const [bar, attach] = useState<HTMLDivElement | null>(null);
    const [active, setActive] = useState(true);
    return createElement('div', null, createElement('div', { ref: attach }),
      createElement('button', { onClick: () => setActive(value => !value) }, 'Switch bar'),
      createElement(Search, { searchSlot: active ? bar : null, visits, navigationType: 'PUSH' }));
  }
  surface(createElement(Journey), { path: '/search?q=signals&scope=papers', focusSearch: true });
  // Open the cached result before the next animation frame.
  assert.ok(document.activeElement === screen.getByLabelText('Search PaperTok'));
  fireEvent.click(screen.getByRole('button', { name: 'Optical signals' }));
  const card = await screen.findByRole('dialog', { name: 'Paper details' });
  let refocuses = 0;
  const check = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement && event.target.matches('.search-input')) refocuses++;
  };
  document.addEventListener('focusin', check);
  t.after(() => document.removeEventListener('focusin', check));
  for (const move of ['into the page', 'back to the title bar']) {
    fireEvent.click(screen.getByText('Switch bar'));
    await act(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    assert.ok(card.isConnected && card.hasAttribute('data-open'));
    assert.equal(refocuses, 0, move);
  }
});

test('Command-O in search opens the focused paper, even below the first result', async () => {
  const visits = createSessionCache();
  visits.set(JSON.stringify(['default', 'signals', 'papers']), {
    results: {
      papers: [
        paperLegacyAdapter({ id: 'W101', title: 'Optical signals' }),
        paperLegacyAdapter({ id: 'W102', title: 'Radio signals' }),
      ],
      authors: [], topics: [], institutions: [], journals: [], projects: [],
    },
    pending: [], issues: [],
  });
  surface(createElement(app.SearchPage, { searchSlot: null, visits }), { path: '/search?q=signals&scope=papers' });
  const title = await screen.findByRole('button', { name: 'Radio signals' });
  title.focus();
  fireEvent.keyDown(title, { key: 'o', metaKey: true });
  const overlay = await screen.findByRole('dialog', { name: 'Paper details' });
  assert.ok(within(overlay).getByRole('heading', { name: 'Radio signals' }));
});

test('an expanded byline targets the individual author and copies a public profile instead of the search route', async () => {
  const visits = createSessionCache();
  visits.set(JSON.stringify(['default', 'signals', 'papers']), {
    results: {
      papers: [{ id: 'W102', title: 'Optical signals', authors: [{ id: author.id, name: author.display_name }] }],
      authors: [], topics: [], institutions: [], journals: [], projects: [],
    },
    pending: [], issues: [],
  });
  const { copies, page } = surface(createElement(app.SearchPage, { searchSlot: null, visits }), { path: '/search?q=signals&scope=papers' });
  fireEvent.click(await screen.findByRole('button', { name: 'Authors: Ada Lovelace' }));
  const link = screen.getByRole('link', { name: author.display_name });
  fireEvent.contextMenu(link, { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Author actions' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Open author' }));
  assert.equal(within(menu).queryByRole('menuitem', { name: 'Open paper' }), null);
  fireEvent.keyDown(menu, { key: 'c', shiftKey: true, metaKey: true });
  await dismissed();
  assert.equal(new URL(copies[0]).pathname, '/public/entity/author/A104');
  assert.equal(page(), '/search');
  fireEvent.click(link);
  assert.equal(page(), '/explorer/author/A104');
});

test('the palette keyboard menu follows the active suggestion and restores focus to the search field', async () => {
  const { copies } = surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  const field = await screen.findByRole<HTMLInputElement>('combobox');
  field.focus();
  assert.equal(fireEvent.keyDown(field, { key: 'ContextMenu' }), true);
  const suggestions = screen.getByRole('rowgroup', { name: 'Suggestions' });
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  const first = within(suggestions).getByRole('row', { selected: true });
  assert.match(first.textContent, /Cosmology/);
  assert.equal(field.getAttribute('aria-activedescendant'), first.id);
  fireEvent.keyDown(field, { key: 'End' });
  const selected = within(suggestions).getByRole('row', { selected: true });
  assert.match(selected.textContent, /Human Brain Project/);
  assert.equal(field.getAttribute('aria-activedescendant'), selected.id);
  assert.equal(fireEvent.keyDown(field, { key: 'F10', shiftKey: true }), false);
  const menu = await screen.findByRole('menu', { name: 'Search actions' });
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await dismissed();
  assert.deepEqual(copies, ['Human Brain Project']);
  await waitFor(() => assert.ok(document.activeElement === field));
  fireEvent.keyDown(field, { key: 'ArrowUp' });
  fireEvent.keyDown(field, { key: 'ContextMenu' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy search' }));
  await dismissed();
  assert.deepEqual(copies, ['Human Brain Project', 'Nature']);
});

test('an empty author search announces zero results and clears the previous active row', async () => {
  surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Authors' }));
  const field = screen.getByRole<HTMLInputElement>('combobox');
  field.focus();
  fireEvent.keyDown(field, { key: 'Home' });
  fireEvent.change(field, { target: { value: 'Unmatched author' } });
  const grid = screen.getByRole('grid', { name: 'Search results' });
  assert.ok(await within(grid).findByRole('gridcell', { name: 'No results' }));
  assert.equal(field.getAttribute('aria-activedescendant'), null);
  assert.ok(screen.getByRole('tab', { name: 'Authors 0 results' }));
  assert.equal(within(screen.getByRole('dialog')).getByRole('status').textContent, '0 results available.');
  assert.equal(document.activeElement, field);
});

test('Enter in quick search sends a typed query to Search even over a hovered result, but never during composition', async () => {
  const { page } = surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Authors' }));
  const field = screen.getByRole<HTMLInputElement>('combobox');
  field.focus();
  fireEvent.change(field, { target: { value: 'Ada Lovelace' } });
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  const match = await screen.findByText('Ada Lovelace');
  assert.ok(!screen.queryByRole('row', { selected: true }));
  fireEvent.pointerMove(match, { pointerType: 'mouse' });
  assert.ok(screen.getByRole('row', { selected: true }).contains(match));
  fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
  fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
  assert.equal(page(), '/');
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.equal(page(), '/search');
  assert.equal(screen.getByLabelText('Page').dataset.search, '?q=Ada+Lovelace&scope=authors');
});

test('Enter in quick search submits the latest text while results are pending', async () => {
  const { page } = surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  const field = await screen.findByRole<HTMLInputElement>('combobox');
  assert.ok(!screen.queryByRole('button', { name: 'More results' }));
  fireEvent.change(field, { target: { value: '  O₂ & C++  ' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.equal(page(), '/search');
  assert.equal(screen.getByLabelText('Page').dataset.search, '?q=O%E2%82%82+%26+C%2B%2B');
});

test('More results opens Search directly with the query and scope', async () => {
  const { page } = surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Authors' }));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Ada Lovelace' } });
  await screen.findByText('Ada Lovelace');
  fireEvent.click(screen.getByRole('button', { name: 'More results' }));
  assert.equal(page(), '/search');
  assert.equal(screen.getByLabelText('Page').dataset.search, '?q=Ada+Lovelace&scope=authors');
});

test('a keyboard choice in quick search opens that result directly', async t => {
  const originalEvent = globalThis.Event;
  globalThis.Event = window.Event;
  t.after(() => { globalThis.Event = originalEvent; });
  const { page } = surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Authors' }));
  const field = screen.getByRole<HTMLInputElement>('combobox');
  field.focus();
  fireEvent.change(field, { target: { value: 'Ada Lovelace' } });
  await screen.findByText('Ada Lovelace');
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.equal(page(), '/explorer/author/A104');
});

test('the selected result gets the keyboard menu while field selections and pointer clicks keep the edit menu', async () => {
  surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  fireEvent.click(await screen.findByRole('tab', { name: 'Authors' }));
  const field = screen.getByRole<HTMLInputElement>('combobox');
  field.focus();
  fireEvent.change(field, { target: { value: 'Ada Lovelace' } });
  await screen.findByText('Ada Lovelace');
  assert.equal(fireEvent.keyDown(field, { key: 'F10', shiftKey: true }), true);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  assert.equal(field.getAttribute('aria-activedescendant'), screen.getByRole('row', { selected: true }).id);
  fireEvent.keyDown(field, { key: 'ArrowDown' });
  assert.equal(field.getAttribute('aria-activedescendant'), screen.getByRole('row', { selected: true }).id);
  fireEvent.keyDown(field, { key: 'ContextMenu' });
  const result = await screen.findByRole('menu', { name: 'Result actions' });
  assert.ok(within(result).getByRole('menuitem', { name: 'Open author' }));
  // An old edit response cannot replace the active result menu.
  const reply = async () => {
    await act(async () => { desktop.emit('desktop-edit-menu', { ticket: 'search', commands: [{ action: 'paste', enabled: true }] }); });
  };
  await reply();
  assert.ok(screen.getByRole('menu', { name: 'Result actions' }));
  fireEvent.keyDown(result, { key: 'Escape' });
  await dismissed();
  await waitFor(() => assert.ok(document.activeElement === field));
  for (const press of ['keyboard', 'secondary', 'control']) {
    field.setSelectionRange(0, press === 'keyboard' ? 3 : 0);
    const editable = press === 'keyboard' ? fireEvent.keyDown(field, { key: 'F10', shiftKey: true })
      : fireEvent.contextMenu(field, { button: press === 'secondary' ? 2 : 0, ctrlKey: press === 'control' });
    assert.equal(editable, true);
    await reply();
    const edit = await screen.findByRole('menu', { name: 'Edit text' });
    assert.ok(within(edit).getByRole('menuitem', { name: 'Paste' }));
    fireEvent.keyDown(edit, { key: 'Escape' });
    await dismissed();
  }
});

test('the palette keeps the search input editable and gives a selection priority over query actions', async t => {
  const { copies } = surface(createElement(app.SearchCommand, { open: true, onOpenChange() {} }));
  const field = await screen.findByRole('combobox');
  assert.equal(fireEvent.contextMenu(field, { button: 2 }), true);
  assert.equal(screen.queryByRole('menu'), null);
  const target = screen.getByText('Human Brain Project');
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(0, 0, 100, 20)] });
  t.after(() => Reflect.deleteProperty(window.Range.prototype, 'getClientRects'));
  window.getSelection()!.setBaseAndExtent(target.firstChild!, 6, target.firstChild!, 11);
  const point = { clientX: 10, clientY: 10, button: 2 };
  fireEvent.mouseDown(target, point);
  fireEvent.contextMenu(target, point);
  const selected = await screen.findByRole('menu', { name: 'Text actions' });
  assert.equal(within(selected).queryByRole('menuitem', { name: 'Search' }), null);
  fireEvent.keyDown(selected, { key: 'c', metaKey: true });
  await dismissed();
  assert.deepEqual(copies, ['Brain']);
});
