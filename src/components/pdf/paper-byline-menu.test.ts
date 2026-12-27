import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import { loadReaderProfileMenus } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { paperLegacyAdapter, type Paper } from '../../models/paper.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import type { FollowInput } from '../../utils/following.ts';
import type { FullText } from '../../utils/full-text.ts';

const paper = {
  ...paperLegacyAdapter({
    id: '2611.00024', title: 'Optical signals', authors: [
      { name: 'Ada Researcher', id: 'https://openalex.org/A42' }, { name: 'Wei Zhang' },
    ],
  }),
  institutions: [{ ror: 'https://ror.org/04mhzgx49', displayName: 'Example University' }],
};
const doc: FullText = {
  source: 'arxiv', sourceUrl: 'https://arxiv.org/html/2611.00024', abstract: [], notes: [], conversionErrors: 0,
  body: [{ t: 'p', children: [
    { t: 'ref', cites: true, target: 'r1', children: [{ t: 'text', text: '[1]' }] },
    { t: 'ref', cites: true, target: 'r2', children: [{ t: 'text', text: '[2]' }] },
  ] }],
  references: [
    { id: 'r1', label: '1', title: 'A cited study', authors: ['Uma Example'], text: '' },
    { id: 'r2', label: '2', title: 'Two authors with the same name', authors: ['Wei Zhang', 'Wei Zhang', 'Kai Example'], doi: '10.1000/byline', text: '' },
  ],
};

async function reader(t: TestContext, guest = false, articlePaper: Paper = paper) {
  mockDesktop(() => null);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'www.wikidata.org') return Response.json({ query: { search: [], searchinfo: { totalhits: 0 } } });
    if (url.hostname === 'api.ror.org') return Response.json({ items: [], number_of_results: 0 });
    if (url.pathname.endsWith('/authors/A42')) return Response.json({ id: 'https://openalex.org/A42', display_name: 'Ada Researcher' });
    if (url.pathname.endsWith('/openalex/works/doi:10.1000/byline')) return Response.json({
      id: 'https://openalex.org/W123', display_name: 'Two authors with the same name', cited_by_count: 7,
      authorships: ['Wei Zhang', 'Wei Zhang', 'Kai Example'].map((name, index) => ({
        author: { id: 'https://openalex.org/A' + (index + 1), display_name: name },
      })),
    });
    return Response.json({ results: [], meta: { count: 0 } });
  });
  const { Article, DesktopPageMenu, DesktopNavigationContext, AuthContext, FollowingContext, LanguageContext, close } = await loadReaderProfileMenus();
  const route = '/paper/arxiv:2611.00024';
  window.history.replaceState(null, '', route);
  const copies: string[] = [];
  const follows: FollowInput[] = [];
  const parentMenu = t.mock.fn();
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (value: string) => { copies.push(value); },
  } });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { HTMLAnchorElement: window.HTMLAnchorElement, DOMRect: window.DOMRect });
  t.after(async () => {
    cleanup();
    toast.dismiss();
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    for (const key of ['paperTokDesktop', 'HTMLAnchorElement', 'DOMRect']) Reflect.deleteProperty(globalThis, key);
    window.history.replaceState(null, '', '/');
    await close();
  });
  function Page() {
    const location = useLocation();
    return createElement('output', { 'aria-label': 'Page' }, location.pathname + location.search + ' ' + JSON.stringify(location.state));
  }
  const following = {
    isFollowing: (input: FollowInput) => input.type === 'institution', isFollowPending: () => false, loading: false,
    toggleFollow: async (input: FollowInput) => { follows.push(input); return input.type !== 'institution'; },
  };
  const article = createElement('div', { className: 'pdf-overlay', onContextMenu: parentMenu },
    createElement('div', { className: 'ft-scroll' }, createElement(Article, { paper: articlePaper, doc })));
  render(createElement(MemoryRouter, { initialEntries: [route] },
    createElement(LanguageContext, { value: { language: 'en', locale: 'en-US' } },
      createElement(AuthContext, { value: { user: guest ? null : { uid: 'reader' } } },
        createElement(FollowingContext, { value: following },
          createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) },
            createElement(DesktopPageMenu, null, article, createElement(Page))))))));
  return { copies, follows, page: () => screen.getByLabelText('Page').textContent, parentMenu };
}

const dismissed = () => waitFor(() => assert.ok(!screen.queryByRole('menu')));

test('a reader avatar opens one author menu and its profile keeps the route back to the paper', async t => {
  const { follows, parentMenu, page } = await reader(t);
  const chip = screen.getByRole('link', { name: 'Ada Researcher' });
  assert.equal(fireEvent.contextMenu(chip.firstElementChild!, { button: 2 }), false);
  const popup = await screen.findByRole('menu', { name: 'Ada Researcher' });
  assert.equal(screen.getAllByRole('menu').length, 1);
  assert.equal(parentMenu.mock.callCount(), 0);
  const follow = within(popup).getByRole('menuitem', { name: 'Follow' });
  assert.equal(follow.getAttribute('aria-keyshortcuts'), 'Shift+Meta+F');
  assert.equal(follow.querySelector('kbd')?.textContent, '⇧⌘F');
  fireEvent.keyDown(popup, { key: 'F', shiftKey: true, metaKey: true });
  await dismissed();
  assert.deepEqual(follows.map(({ id, type }) => [id, type]), [['A42', 'author']]);
  fireEvent.keyDown(chip, { key: 'F10', shiftKey: true });
  const open = await screen.findByRole('menuitem', { name: 'View profile' });
  assert.equal(open.querySelector('kbd')?.textContent, '⌘O');
  fireEvent.keyDown(open, { key: 'o', metaKey: true });
  await dismissed();
  assert.equal(page(), '/explorer/author/A42?name=Ada%20Researcher {"fromReader":true}');
});

test('Control-click on the reader institution keeps its ROR ID, and its preview opens the same profile', async t => {
  const { follows, page } = await reader(t);
  const chip = screen.getByRole('link', { name: 'Example University' });
  fireEvent.click(chip.firstElementChild!, { ctrlKey: true, button: 0, detail: 1 });
  const popup = await screen.findByRole('menu', { name: 'Example University' });
  assert.match(page() ?? '', /^\/paper\//);
  fireEvent.click(within(popup).getByRole('menuitem', { name: 'Unfollow' }));
  await dismissed();
  assert.deepEqual(follows.map(({ id, type }) => [id, type]), [['04mhzgx49', 'institution']]);
  await act(async () => { chip.focus(); });
  await waitFor(() => assert.equal(screen.getAllByRole('link', { name: 'Example University' }).length, 2));
  const preview = screen.getAllByRole('link', { name: 'Example University' })[1];
  fireEvent.contextMenu(preview, { button: 2 });
  const open = await screen.findByRole('menuitem', { name: 'View profile' });
  await waitFor(() => assert.ok(!preview.isConnected));
  fireEvent.click(open);
  await dismissed();
  assert.equal(page(), '/explorer/institution/04mhzgx49?name=Example%20University {"fromReader":true}');
});

test('a reader institution keeps the paper’s ROR alongside its OpenAlex ID before the profile loads', async t => {
  const { follows } = await reader(t, false, {
    ...paper, institutions: [{ id: 'https://openalex.org/I49', ror: 'https://ror.org/04mhzgx49', displayName: 'Example University' }],
  });
  fireEvent.contextMenu(screen.getByRole('link', { name: 'Example University' }), { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Unfollow' }));
  await dismissed();
  assert.deepEqual(follows.map(({ id, externalIds }) => [id, externalIds?.ror]), [['I49', '04mhzgx49']]);
});

test('the author preview confirms a follow in Notifications without moving focus', async t => {
  const { follows } = await reader(t);
  const chip = screen.getByRole('link', { name: 'Ada Researcher' });
  await act(async () => { chip.focus(); });
  const button = await screen.findByRole('button', { name: 'Follow Ada Researcher' });
  await act(async () => { button.focus(); fireEvent.click(button); });
  assert.equal(follows.length, 1);
  assert.deepEqual(toast.getToasts().flatMap(item => 'title' in item ? [item.title] : []), ['Following Ada Researcher']);
  assert.equal(document.activeElement, button);
});

test('Escape from a preview’s author menu returns focus to the byline link', async t => {
  await reader(t);
  const chip = screen.getByRole('link', { name: 'Ada Researcher' });
  await act(async () => { chip.focus(); });
  await waitFor(() => assert.equal(screen.getAllByRole('link', { name: 'Ada Researcher' }).length, 2));
  const preview = screen.getAllByRole('link', { name: 'Ada Researcher' })[1];
  await act(async () => { preview.focus(); });
  fireEvent.keyDown(preview, { key: 'F10', shiftKey: true });
  const menu = await screen.findByRole('menu', { name: 'Ada Researcher' });
  fireEvent.keyDown(menu, { key: 'Escape' });
  await dismissed();
  await waitFor(() => assert.ok(document.activeElement === chip));
});

test('an unverified affiliation is copied verbatim without a profile or follow action', async t => {
  const affiliation = 'North Island Laboratory';
  const { copies, follows } = await reader(t, false, {
    ...paper, authors: [{ name: 'Uma Example', affiliation }], institutions: [],
  });
  const chip = await screen.findByRole('group', { name: affiliation });
  chip.focus();
  fireEvent.keyDown(chip, { key: 'ContextMenu' });
  const menu = await screen.findByRole('menu', { name: affiliation });
  assert.equal(within(menu).getAllByRole('menuitem').length, 1);
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Copy affiliation' }));
  await dismissed();
  assert.deepEqual(copies, [affiliation]);
  assert.deepEqual(follows, []);
});

test('a shortened affiliation copies the full source and leaves the disclosure closed', async t => {
  const affiliation = 'Example Devices, Rivière 12345, France';
  const { copies } = await reader(t, false, {
    ...paper, authors: [{ name: 'Uma Example', affiliation }], institutions: [],
  });
  const chip = await screen.findByRole('button', { name: 'Show full affiliation for Example Devices' });
  fireEvent.click(chip, { ctrlKey: true, button: 0, detail: 1 });
  const menu = await screen.findByRole('menu', { name: 'Example Devices' });
  fireEvent.keyDown(menu, { key: 'c', metaKey: true });
  await dismissed();
  assert.deepEqual(copies, [affiliation]);
  assert.equal(chip.getAttribute('aria-expanded'), 'false');
});

test('a name-only byline can be explored and copied, with an explicit selection taking priority', async t => {
  const { copies, follows, parentMenu } = await reader(t);
  const chip = screen.getByRole('link', { name: 'Wei Zhang' });
  chip.focus();
  fireEvent.keyDown(chip, { key: 'ContextMenu' });
  const popup = await screen.findByRole('menu', { name: 'Wei Zhang' });
  assert.ok(within(popup).getByRole('menuitem', { name: 'Explore author' }));
  assert.equal(within(popup).queryByRole('menuitem', { name: 'Follow' }), null);
  const copy = within(popup).getByRole('menuitem', { name: 'Copy name' });
  assert.equal(copy.getAttribute('aria-keyshortcuts'), 'Meta+C');
  fireEvent.keyDown(copy, { key: 'c', metaKey: true });
  await dismissed();
  await waitFor(() => assert.ok(document.activeElement === chip));
  assert.deepEqual(copies, ['Wei Zhang']);

  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(0, 0, 120, 25)] });
  t.after(() => Reflect.deleteProperty(window.Range.prototype, 'getClientRects'));
  const name = within(chip).getByText('Wei Zhang');
  const text = name.firstChild!;
  window.getSelection()!.setBaseAndExtent(text, 4, text, 9);
  const press = { clientX: 10, clientY: 10, button: 2 };
  fireEvent.mouseDown(name, press);
  fireEvent.contextMenu(name, press);
  const textMenu = await screen.findByRole('menu', { name: 'Text actions' });
  fireEvent.click(within(textMenu).getByRole('menuitem', { name: 'Copy selected text' }));
  await dismissed();
  assert.deepEqual(copies, ['Wei Zhang', 'Zhang']);
  assert.deepEqual(follows, []);
  assert.equal(parentMenu.mock.callCount(), 0);
});

test('a guest can copy a byline name and explore a citation author inside the open reference', async t => {
  const { copies, page } = await reader(t, true);
  fireEvent.contextMenu(screen.getByRole('link', { name: 'Ada Researcher' }), { button: 2 });
  const popup = await screen.findByRole('menu', { name: 'Ada Researcher' });
  assert.equal(within(popup).queryByRole('menuitem', { name: 'Follow' }), null);
  fireEvent.click(within(popup).getByRole('menuitem', { name: 'Copy name' }));
  await dismissed();
  assert.deepEqual(copies, ['Ada Researcher']);
  fireEvent.click(screen.getByRole('link', { name: '[1]' }));
  const tray = await screen.findByRole('dialog', { name: 'A cited study' });
  const author = within(tray).getByRole('link', { name: 'Uma Example' });
  fireEvent.contextMenu(author, { button: 2 });
  const menu = await within(tray).findByRole('menu', { name: 'Uma Example' });
  fireEvent.click(within(menu).getByRole('menuitem', { name: 'Explore author' }));
  await dismissed();
  assert.equal(page(), '/explorer/author/Uma%20Example {"fromReader":true}');
});

test('a citation author can be followed only when the name identifies one author in the cited paper', async t => {
  const { follows } = await reader(t);
  fireEvent.click(screen.getByRole('link', { name: '[2]' }));
  const tray = within(await screen.findByRole('dialog', { name: 'Two authors with the same name' }));
  await tray.findByText('7 citations');
  fireEvent.contextMenu(tray.getAllByRole('link', { name: 'Wei Zhang' })[1], { button: 2 });
  const menu = await tray.findByRole('menu', { name: 'Wei Zhang' });
  assert.ok(!within(menu).queryByRole('menuitem', { name: 'Follow' }));
  assert.ok(within(menu).getByRole('menuitem', { name: 'Explore author' }));
  fireEvent.keyDown(menu, { key: 'Escape' });
  await dismissed();
  fireEvent.contextMenu(tray.getByRole('link', { name: 'Kai Example' }), { button: 2 });
  fireEvent.click(await tray.findByRole('menuitem', { name: 'Follow' }));
  await dismissed();
  assert.deepEqual(follows.map(({ id }) => id), ['A3']);
});
