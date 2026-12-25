import { mockDesktop } from '../../../tests/dom/desktop.ts';
import '../../../tests/dom/dom-environment.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Paper } from '../../models/paper.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import { loadEditorProjects } from '../../../tests/dom/component-modules.ts';
import { renderApp } from '../../../tests/dom/render-app.ts';

type Opener = { onOpenEditor: (paper: Paper) => void };

// Synthetic entries in the shape the library hands the UI.
const paper = (id: string, title: string, authors: string[] = []) => ({ id, title, authors, arxivId: id } satisfies Partial<Paper>) as Paper;
const entry = (id: string, title: string, updatedAt = '2026-12-01T10:00:00.000Z') => ({ paperKey: `arxiv:${id}`, paper: paper(id, title, ['Ada Lovelace']), updatedAt });

/** The papers' titles in the order the page lists them. */
const titles = () => [...document.querySelectorAll('.list-row-title')].map(title => title.textContent);

async function load() {
  const { Page, Group, contexts, library, latexEditor, close } = await loadEditorProjects();
  const wrap = (child: ReactNode) => createElement(contexts.AuthContext.Provider, { value: { user: { uid: 'editor-reader' } } },
    createElement(contexts.LanguageContext.Provider, { value: { language: 'en', locale: 'en-US' } },
      createElement(MemoryRouter, { initialEntries: ['/editor'] },
        createElement(Routes, null, createElement(Route, { path: '/editor', element: child })))));
  return { Page: Page as (props: Opener) => ReactNode, Group, stub: library, latexEditor, wrap, close };
}

test('the Editor page lists every edited paper and opens the one chosen in its editor', async (t) => {
  const { Page, stub, wrap, close } = await load();
  t.after(async () => { cleanup(); stub.resetEditorLibrary(); await close(); });
  const opened: Paper[] = [];
  stub.setEditorLibraryState('editor-reader', { status: 'ready', error: null, projects: [entry('2611.00001', 'Sparse attention'), entry('2611.00002', 'Dense retrieval')] });

  render(wrap(createElement(Page, { onOpenEditor: (chosen: Paper) => opened.push(chosen) })));

  assert.ok(screen.getByRole('heading', { level: 1, name: 'Editor' }));
  assert.deepEqual(titles(), ['Sparse attention', 'Dense retrieval']);
  fireEvent.click(screen.getByRole('button', { name: 'Dense retrieval' }));
  assert.equal(opened[0]?.id, '2611.00002');
  assert.deepEqual(stub.refreshes, ['editor-reader'], 'the page asks for edits made since the cache was warmed');
});

test('the Editor page says what it is waiting for, what is missing and what failed', async (t) => {
  const { Page, stub, wrap, close } = await load();
  t.after(async () => { cleanup(); stub.resetEditorLibrary(); await close(); });
  render(wrap(createElement(Page, { onOpenEditor() {} })));

  assert.equal(screen.getByRole('status').textContent, 'Loading your edited papers', 'a cold read is announced, not left blank');

  act(() => stub.setEditorLibraryState('editor-reader', { status: 'ready', error: null, projects: [] }));
  assert.ok(screen.getByRole('heading', { name: 'No edited papers yet' }));

  act(() => stub.setEditorLibraryState('editor-reader', { status: 'error', error: 'The project index could not be read.', projects: [] }));
  const alert = screen.getByRole('alert');
  assert.match(alert.textContent ?? '', /The project index could not be read\./);
  fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
  assert.equal(stub.refreshes.length, 2, 'Retry reads the index again');

  act(() => stub.setEditorLibraryState('editor-reader', { status: 'error', error: 'The project index could not be read.', projects: [entry('2611.00001', 'Sparse attention')] }));
  assert.ok(screen.getByRole('alert'), 'a failed refresh says so');
  assert.ok(screen.getByRole('button', { name: 'Sparse attention' }), 'and keeps the rows it had');
});

test('searching the Editor page narrows it by title or author, and an empty search is not an empty Editor', async (t) => {
  const { Page, stub, wrap, close } = await load();
  t.after(async () => { cleanup(); stub.resetEditorLibrary(); await close(); });
  stub.setEditorLibraryState('editor-reader', { status: 'ready', error: null, projects: [
    { paperKey: 'arxiv:2611.00001', paper: paper('2611.00001', 'Sparse attention', ['Erwin Schrödinger']), updatedAt: '2026-12-01T10:00:00.000Z' },
    { paperKey: 'arxiv:2611.00002', paper: paper('2611.00002', 'Dense retrieval', ['Ada Lovelace']), updatedAt: '2026-11-30T10:00:00.000Z' },
  ] });
  render(wrap(createElement(Page, { onOpenEditor() {} })));
  const search = screen.getByRole('searchbox', { name: 'Search edited papers' });

  fireEvent.change(search, { target: { value: 'schrodinger' } });
  assert.deepEqual(titles(), ['Sparse attention']);
  assert.equal(screen.getByRole('status').textContent, '1 of 2 edited papers');

  fireEvent.change(search, { target: { value: 'quantum' } });
  assert.ok(screen.getByRole('heading', { name: 'No edited papers match your search' }));
  assert.equal(screen.queryByRole('heading', { name: 'No edited papers yet' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  assert.equal(titles().length, 2);

  fireEvent.change(search, { target: { value: 'dense' } });
  fireEvent.keyDown(search, { key: 'Escape' });
  assert.equal((search as HTMLInputElement).value, '', 'Escape clears the search');
});

for (const { platform, command, other } of [
  { platform: 'macos', command: 'metaKey', other: 'ctrlKey' },
  { platform: 'windows', command: 'ctrlKey', other: 'metaKey' },
]) {
  test(`the ${platform} command modifier with F reaches the Editor page's search`, async t => {
    mockDesktop(() => null);
    Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform });
    const { Page, stub, wrap, close } = await load();
    t.after(async () => { cleanup(); stub.resetEditorLibrary(); Reflect.deleteProperty(globalThis, 'paperTokDesktop'); await close(); });
    stub.setEditorLibraryState('editor-reader', { status: 'ready', error: null, projects: [entry('2611.00001', 'Sparse attention')] });
    render(wrap(createElement(Page, { onOpenEditor() {} })));
    const search = screen.getByRole('searchbox', { name: 'Search edited papers' });
    fireEvent.keyDown(document.body, { key: 'f', [other]: true });
    assert.notEqual(document.activeElement, search);
    fireEvent.keyDown(document.body, { key: 'f', [command]: true });
    assert.equal(document.activeElement, search);
  });
}

/** A moment of 2026 on the reader's own clock, so its day is the same in every time zone the tests run in. */
const local = (month: number, day: number, hour: number, minute: number) => new Date(2026, month, day, hour, minute).toISOString();

test('the papers sit under the day of their last edit, each with its time, its authors and its folder', async (t) => {
  const { Page, stub, latexEditor, wrap, close } = await load();
  const revealed: unknown[] = [];
  mockDesktop((command: string, args: unknown) => { if (command === 'editor_reveal') revealed.push(args); return Promise.resolve(null); });
  await latexEditor.setAccount('editor-reader');
  t.after(async () => {
    cleanup();
    stub.resetEditorLibrary();
    await close();
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });
  const opened: Paper[] = [];
  stub.setEditorLibraryState('editor-reader', { status: 'ready', error: null, projects: [
    { paperKey: 'arxiv:2611.00001', paper: paper('2611.00001', 'Sparse attention', ['Erwin Schrödinger']), updatedAt: local(11, 1, 12, 30) },
    { paperKey: 'arxiv:2611.00002', paper: paper('2611.00002', 'Dense retrieval', ['Ada Lovelace']), updatedAt: local(11, 1, 12, 0) },
    { paperKey: 'arxiv:2611.00003', paper: paper('2611.00003', 'Graph rewiring', []), updatedAt: local(10, 28, 12, 0) },
  ] });
  render(wrap(createElement(Page, { onOpenEditor: (chosen: Paper) => opened.push(chosen) })));

  assert.deepEqual(screen.getAllByRole('heading', { level: 2 }).map(heading => heading.textContent), ['Dec 1, 20262', 'Nov 28, 20261'], 'a day is said once, with how many papers it holds');
  const [latest, earlier] = screen.getAllByRole('list');
  assert.deepEqual([...latest.querySelectorAll('.list-row-title')].map(title => title.textContent), ['Sparse attention', 'Dense retrieval']);
  assert.ok(within(latest).getByText('Erwin Schrödinger'));
  assert.equal(latest.querySelectorAll('time').length, 2);
  assert.equal(latest.querySelector('time')?.getAttribute('datetime'), local(11, 1, 12, 30));
  assert.match(latest.querySelector('time')?.textContent ?? '', /^Edited \d/);
  assert.equal(earlier.querySelectorAll('.list-row-byline').length, 0, 'a paper stored without authors has no byline');

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Show in Finder: Dense retrieval' })); });
  assert.deepEqual(revealed, [{ uid: 'editor-reader', paperKey: 'arxiv:2611.00002' }]);
  assert.deepEqual(opened, [], 'showing the folder does not open the paper');
});

test('the sidebar folds the recent edited papers under Editor, with View all', async (t) => {
  const { Group, stub, wrap, close } = await load();
  t.after(async () => { cleanup(); stub.resetEditorLibrary(); localStorage.clear(); await close(); });
  const opened: Paper[] = [];
  const many = Array.from({ length: 7 }, (_, index) => entry(`2611.0000${index}`, `Paper ${index}`));
  const group = (uid = 'editor-reader') => wrap(createElement('ul', null, createElement(Group, { uid, active: true, onOpenEditor: (chosen: Paper) => opened.push(chosen) })));

  render(group());
  assert.equal(screen.getByRole('link', { name: 'Editor' }).getAttribute('aria-current'), 'page');
  assert.equal(screen.queryByRole('button', { name: /edited papers/ }), null, 'nothing to fold before the account has edited a paper');
  cleanup();

  stub.setEditorLibraryState('editor-reader', { status: 'ready', error: null, projects: many });
  render(group());
  const recent = screen.getByRole('list', { name: 'Recently edited' });
  const papers = within(recent).getAllByRole('button');
  assert.deepEqual(papers.map(button => button.textContent), ['Paper 0', 'Paper 1', 'Paper 2', 'Paper 3', 'Paper 4'], 'the most recent, in the library\'s order');
  assert.equal(within(recent).getByRole('link', { name: 'View all' }).getAttribute('href'), '/editor');
  fireEvent.click(papers[2]);
  assert.equal(opened[0]?.id, '2611.00002');

  const disclosure = screen.getByRole('button', { name: 'Hide edited papers' });
  assert.equal(disclosure.getAttribute('aria-expanded'), 'true');
  fireEvent.click(disclosure, { detail: 0 });
  assert.equal(screen.getByRole('button', { name: 'Show edited papers' }).getAttribute('aria-expanded'), 'false');
  assert.equal(screen.getByRole('list', { hidden: true, name: 'Recently edited' }).parentElement?.hasAttribute('inert'), true, 'a closed fold takes no focus while it folds away');
  cleanup();
  render(group());
  assert.equal(screen.getByRole('button', { name: 'Show edited papers' }).getAttribute('aria-expanded'), 'false', 'the fold is remembered');
  cleanup();
  stub.setEditorLibraryState('another-reader', { status: 'ready', error: null, projects: many });
  render(group('another-reader'));
  assert.equal(screen.getByRole('button', { name: 'Hide edited papers' }).getAttribute('aria-expanded'), 'true', 'for that account only');
});

test('the Editor menu folds the recent papers and leaves each paper its own commands', async t => {
  const { Group, library, DesktopPageMenu, DesktopNavigationContext, close } = await loadEditorProjects();
  mockDesktop(() => {});
  Object.assign(globalThis, { DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement, matchMedia: window.matchMedia });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  t.after(async () => {
    cleanup();
    library.resetEditorLibrary();
    localStorage.clear();
    for (const name of ['paperTokDesktop', 'DOMRect', 'HTMLAnchorElement', 'matchMedia']) Reflect.deleteProperty(globalThis, name);
    Reflect.deleteProperty(document, 'fonts');
    await close();
  });
  const opened: string[] = [];
  library.setEditorLibraryState('writer', { status: 'ready', error: null, projects: [entry('2611.00001', 'Sparse attention')] });
  const group = createElement(Group, { uid: 'writer', active: false, onOpenEditor: (paper: Paper) => { opened.push(paper.title); } });
  render(createElement(MemoryRouter, null, createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) },
    createElement(DesktopPageMenu, null, createElement('ul', null, group)))));
  const closed = () => waitFor(() => assert.ok(!screen.queryByRole('menu')));
  const all = screen.getByRole('link', { name: 'View all' });
  all.focus();
  fireEvent.keyDown(all, { key: 'F10', shiftKey: true });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Hide edited papers' }));
  await closed();
  const show = screen.getByRole('button', { name: 'Show edited papers' });
  assert.ok(document.activeElement === show);
  fireEvent.contextMenu(screen.getByRole('link', { name: 'Editor' }), { button: 2 });
  assert.ok(await screen.findByRole('menuitem', { name: 'Open Editor' }));
  assert.ok(!screen.queryByRole('menuitem', { name: 'Copy link' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Show edited papers' }));
  await closed();
  fireEvent.contextMenu(screen.getByRole('button', { name: 'Sparse attention' }), { button: 2 });
  assert.ok(await screen.findByRole('menuitem', { name: 'Show in Finder' }));
  assert.ok(screen.getByRole('menuitem', { name: 'Copy paper link' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open in Editor' }));
  await closed();
  assert.deepEqual(opened, ['Sparse attention']);
});

test('the web app has no Editor page', async (t) => {
  const { stop } = await renderApp('/editor');
  t.after(stop);
  assert.ok(await screen.findByRole('heading', { name: 'We could not find this page' }));
});

test('the sort list opened from the keyboard appears without its open transition', async (t) => {
  const { Page, stub, wrap, close } = await load();
  t.after(async () => { cleanup(); stub.resetEditorLibrary(); await close(); });
  stub.setEditorLibraryState('editor-reader', { status: 'ready', error: null, projects: [entry('2611.00001', 'Sparse attention')] });
  render(wrap(createElement(Page, { onOpenEditor() {} })));
  const trigger = screen.getByRole('combobox', { name: 'Sort by' });
  act(() => { trigger.focus(); });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const list = await screen.findByRole('listbox');
  assert.equal(list.closest('[data-slot="select-content"]')?.hasAttribute('data-keyboard'), true);
});
