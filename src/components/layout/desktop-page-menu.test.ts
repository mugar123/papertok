import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, type ReactNode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { toast, Toaster } from 'sonner';
import katex from 'katex';
import { loadAgentTitleField, loadDesktopPageMenu } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';

async function renderPageMenu(t: TestContext, child?: (parts: Awaited<ReturnType<typeof loadDesktopPageMenu>>) => ReactNode) {
  const parts = await loadDesktopPageMenu();
  const { DesktopPageMenu, DesktopNavigationContext, close } = parts;
  t.after(async () => { cleanup(); await close(); });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: window.DOMRect });
  t.after(() => { Reflect.deleteProperty(document, 'fonts'); Reflect.deleteProperty(globalThis, 'DOMRect'); });
  Object.defineProperty(globalThis, 'HTMLAnchorElement', { configurable: true, value: window.HTMLAnchorElement });
  t.after(() => Reflect.deleteProperty(globalThis, 'HTMLAnchorElement'));
  render(createElement(DesktopNavigationContext, { value: new DesktopNavigation(history) }, createElement(DesktopPageMenu, null, child?.(parts))));
}

test('a right click outside a selection opens the page menu without the word WebKit selected', async t => {
  await renderPageMenu(t);
  const paragraph = document.body.appendChild(document.createElement('p'));
  t.after(() => paragraph.remove());
  const text = paragraph.appendChild(document.createTextNode('Words to read.'));
  fireEvent.mouseDown(paragraph, { button: 2 });
  // WebKit selects the word under a secondary click before it dispatches contextmenu.
  window.getSelection()!.setBaseAndExtent(text, 0, text, 'Words'.length);
  // Read inside the event, before the menu renders and takes focus.
  let collapsedInEvent = false;
  act(() => {
    paragraph.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    collapsedInEvent = window.getSelection()!.isCollapsed;
  });
  assert.equal(collapsedInEvent, true);
  assert.ok(await screen.findByRole('menuitem', { name: 'Reload' }));
});

test('a right click inside a selection keeps it for Copy selected text', async t => {
  await renderPageMenu(t);
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true,
    value: () => [new DOMRect(0, 0, 100, 20)] });
  t.after(() => Reflect.deleteProperty(window.Range.prototype, 'getClientRects'));
  const paragraph = document.body.appendChild(document.createElement('p'));
  t.after(() => paragraph.remove());
  const text = paragraph.appendChild(document.createTextNode('Words to read.'));
  window.getSelection()!.setBaseAndExtent(text, 0, text, 'Words to'.length);
  const point = { clientX: 10, clientY: 10 };
  fireEvent.mouseDown(paragraph, { ...point, button: 2 });
  let kept = '';
  act(() => {
    paragraph.dispatchEvent(new window.MouseEvent('contextmenu', { ...point, bubbles: true, cancelable: true, button: 2 }));
    kept = String(window.getSelection());
  });
  assert.equal(kept, 'Words to');
  assert.ok(await screen.findByRole('menuitem', { name: 'Copy selected text' }));
});

test('a right click between the lines of a selection keeps it, as one on the words beside it does not', async t => {
  await renderPageMenu(t);
  const paragraph = document.body.appendChild(document.createElement('p'));
  const text = paragraph.appendChild(document.createTextNode('Words to read, and more.'));
  // Two lines with letters 20px tall, 30px apart. The engine names the text nearest to the pointer.
  let nearest: { offsetNode: Node; offset: number };
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [new DOMRect(0, 0, 100, 20), new DOMRect(0, 30, 40, 20)] });
  Object.defineProperty(document, 'caretPositionFromPoint', { configurable: true, value: () => nearest });
  t.after(() => {
    paragraph.remove();
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
    Reflect.deleteProperty(document, 'caretPositionFromPoint');
  });
  const keeps = (point: { clientX: number; clientY: number }, node: Node, offset: number) => {
    window.getSelection()!.setBaseAndExtent(text, 0, text, 'Words to read'.length);
    nearest = { offsetNode: node, offset };
    fireEvent.mouseDown(paragraph, { ...point, button: 2 });
    let kept = '';
    act(() => {
      paragraph.dispatchEvent(new window.MouseEvent('contextmenu', { ...point, bubbles: true, cancelable: true, button: 2 }));
      kept = String(window.getSelection());
    });
    return kept;
  };
  assert.equal(keeps({ clientX: 10, clientY: 25 }, text, 6), 'Words to read');
  assert.ok(await screen.findByRole('menuitem', { name: 'Copy selected text' }));
  assert.equal(keeps({ clientX: 60, clientY: 40 }, text, 20), '');
  // On an image among the words, what is nearest is a place between nodes.
  assert.equal(keeps({ clientX: 10, clientY: 25 }, paragraph, 0), '');
});

test('copying a selection inside an abstract puts each formula on the clipboard as TeX', async t => {
  await renderPageMenu(t);
  const abstract = document.body.appendChild(document.createElement('p'));
  t.after(() => abstract.remove());
  abstract.innerHTML = `<span class="scientific-text">measured with ${katex.renderToString('\\theta_*')} today</span>`;
  window.getSelection()!.selectAllChildren(abstract.firstElementChild!);
  const copied = new Map<string, string>();
  const event = new window.Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { setData: (type: string, value: string) => { copied.set(type, value); } } });
  document.dispatchEvent(event);
  assert.equal(copied.get('text/plain'), 'measured with $\\theta_*$ today');
  assert.equal(event.defaultPrevented, true);
});

test('closing the page menu returns focus to the element that had it, not to its first control', async t => {
  await renderPageMenu(t);
  // The selection's release reads the motion preference, which the DOM environment lacks.
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: true }) });
  t.after(() => Reflect.deleteProperty(globalThis, 'matchMedia'));
  const main = document.body.appendChild(document.createElement('div'));
  t.after(() => main.remove());
  main.tabIndex = -1;
  main.innerHTML = '<button type="button">Like</button><p>Words to read.</p>';
  main.focus();
  const paragraph = main.querySelector('p')!;
  window.getSelection()!.setBaseAndExtent(paragraph.firstChild!, 0, paragraph.firstChild!, 'Words'.length);
  fireEvent.keyDown(paragraph, { key: 'F10', shiftKey: true });
  const item = await screen.findByRole('menuitem', { name: 'Copy selected text' });
  fireEvent.keyDown(item, { key: 'Escape' });
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  await waitFor(() => assert.equal(document.activeElement, main));
});

test('closing the page menu leaves focus where the reader moved it meanwhile', async t => {
  await renderPageMenu(t);
  Object.defineProperty(globalThis, 'matchMedia', { configurable: true, value: () => ({ matches: true }) });
  t.after(() => Reflect.deleteProperty(globalThis, 'matchMedia'));
  const main = document.body.appendChild(document.createElement('div'));
  t.after(() => main.remove());
  main.tabIndex = -1;
  main.innerHTML = '<input aria-label="Search"><p>Words to read.</p>';
  main.focus();
  const paragraph = main.querySelector('p')!;
  window.getSelection()!.setBaseAndExtent(paragraph.firstChild!, 0, paragraph.firstChild!, 'Words'.length);
  fireEvent.keyDown(paragraph, { key: 'F10', shiftKey: true });
  await screen.findByRole('menuitem', { name: 'Copy selected text' });
  const search = main.querySelector('input')!;
  act(() => search.focus());
  fireEvent.pointerDown(search);
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.equal(document.activeElement, search);
});

test('a command that needs focus waits for dismissal and skips a row that left the page', async t => {
  const focused: string[] = [];
  let removeRow = false;
  await renderPageMenu(t, ({ useDesktopMenu, ContextMenuItem }) => {
    function Row() {
      const menu = useDesktopMenu();
      const [gone, setGone] = useState(false);
      if (gone) return null;
      return createElement('button', menu('File actions', (_trigger, afterClose) => createElement(ContextMenuItem, {
        onClick() {
          if (removeRow) setGone(true);
          afterClose(() => focused.push(document.activeElement?.textContent ?? ''));
        },
      }, 'Rename')), 'Study notes');
    }
    return createElement(Row);
  });
  const row = screen.getByRole('button', { name: 'Study notes' });
  row.focus();
  for (const action of ['cancel', 'rename', 'remove']) {
    fireEvent.keyDown(row, { key: 'ContextMenu' });
    const item = await screen.findByRole('menuitem', { name: 'Rename' });
    removeRow = action === 'remove';
    if (action === 'cancel') fireEvent.keyDown(item, { key: 'Escape' });
    else fireEvent.click(item);
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
    assert.deepEqual(focused, action === 'cancel' ? [] : ['Study notes']);
  }
  assert.ok(!row.isConnected);
});

test('the Reader image menu copies its own caption with the formula source', async t => {
  const { emit } = mockDesktop(() => true);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));
  await renderPageMenu(t, () => createElement('figure', { className: 'ft-figure' },
    createElement('figure', { className: 'ft-figure-frame' },
      createElement('img', { src: 'plate.png', alt: 'Panel B' }),
      createElement('figcaption', null, 'Panel B. ', createElement('span', { className: 'ft-math', 'data-tex': 'x^2' }, 'x²'))),
    createElement('figcaption', null, 'Overview.')));
  fireEvent.contextMenu(screen.getByRole('img'), { button: 2 });
  await act(async () => { emit('desktop-edit-menu', { ticket: 'plate', commands: [{ action: 'copyImage', enabled: true }] }); });
  const copy = await screen.findByRole('menuitem', { name: 'Copy caption' });
  assert.ok(screen.getByRole('menuitem', { name: 'Copy image' }));
  fireEvent.click(copy);
  await waitFor(() => assert.deepEqual(copied, ['Panel B. x^2']));
});

test('closing a native edit menu restores the field selection before applying or cancelling the command', async t => {
  const calls: unknown[] = [];
  const { emit } = mockDesktop((command, args) => {
    const field = document.activeElement;
    if (field instanceof HTMLInputElement) calls.push([command, args, field.selectionStart, field.selectionEnd]);
    return true;
  });
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  await renderPageMenu(t, () => createElement('input', { 'aria-label': 'Title', defaultValue: 'Study notes' }));
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Title' });
  field.focus();
  for (const ticket of ['apply', 'cancel']) {
    field.setSelectionRange(6, 11);
    fireEvent.contextMenu(field, { button: 2 });
    await act(async () => { emit('desktop-edit-menu', { ticket, commands: [{ action: 'cut', enabled: true }] }); });
    const cut = await screen.findByRole('menuitem', { name: 'Cut' });
    if (ticket === 'apply') {
      field.setSelectionRange(0, 0);
      fireEvent.click(cut);
    } else fireEvent.keyDown(cut, { key: 'Escape' });
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  }
  assert.deepEqual(calls, [
    ['desktop_edit', { ticket: 'apply', index: 0 }, 6, 11],
    ['desktop_edit', { ticket: 'cancel', index: null }, 6, 11],
  ]);
});

test('reader surfaces own their menus and links offer link actions without page navigation', async t => {
  await renderPageMenu(t);
  const portal = document.createElement('div');
  portal.dataset.slot = 'dialog-portal';
  document.body.append(portal);
  t.after(() => portal.remove());
  const reader = portal.appendChild(document.createElement('div'));
  reader.className = 'rd';
  const portaledButton = portal.appendChild(document.createElement('button'));
  fireEvent.contextMenu(portaledButton, { button: 0, ctrlKey: true });
  assert.ok(!screen.queryByRole('menu'));

  for (const className of ['pdf-overlay', 'rd', 'vn-pop-positioner', 'vn-handle']) {
    const surface = document.createElement('div');
    surface.className = className;
    const target = surface.appendChild(document.createElement('div'));
    document.body.append(surface);
    fireEvent.contextMenu(target, { button: 2 });
    fireEvent.doubleClick(target);
    fireEvent.keyDown(target, { key: 'F10', shiftKey: true });
    assert.ok(!screen.queryByRole('menu'), className);
    surface.remove();
  }
  const link = document.createElement('a');
  link.href = 'https://example.org/paper';
  document.body.append(link);
  t.after(() => link.remove());
  fireEvent.contextMenu(link, { button: 0, ctrlKey: true });
  assert.ok(await screen.findByRole('menuitem', { name: 'Copy link' }));
  assert.ok(!screen.queryByRole('menuitem', { name: 'Reload' }));
});

test('copying again shows a confirmation when the last one is covered or expiring', async t => {
  await renderPageMenu(t);
  render(createElement(Toaster, { duration: 500 }));
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));
  const paragraph = document.body.appendChild(document.createElement('p'));
  paragraph.className = 'abstract-sheet-text';
  t.after(() => paragraph.remove());
  const text = paragraph.appendChild(document.createTextNode('A selected abstract.'));
  function openCopyMenu() {
    window.getSelection()!.setBaseAndExtent(text, 0, text, text.length);
    fireEvent.keyDown(paragraph, { key: 'F10', shiftKey: true });
    return screen.getByRole('menuitem', { name: 'Copy selected text' });
  }
  function frontConfirmation() {
    return screen.queryAllByText('Text copied').map(label => label.closest('li')).find(
      notice => notice?.dataset.front === 'true' && notice.dataset.removed === 'false',
    );
  }

  fireEvent.click(openCopyMenu());
  await waitFor(() => assert.ok(frontConfirmation()));
  const otherId = toast('Another notification', { duration: Infinity });
  t.after(() => toast.dismiss(otherId));
  const other = (await screen.findByText('Another notification')).closest('li')!;
  await waitFor(() => assert.equal(other.dataset.front, 'true'));
  fireEvent.click(openCopyMenu());
  const second = await waitFor(() => {
    const notice = frontConfirmation();
    assert.ok(notice);
    return notice;
  });
  assert.equal(other.dataset.removed, 'false');
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  const copyAgain = openCopyMenu();
  await waitFor(() => assert.equal(second.dataset.removed, 'true'));
  fireEvent.click(copyAgain);
  await waitFor(() => assert.ok(frontConfirmation()));
  assert.deepEqual(copied, ['A selected abstract.', 'A selected abstract.', 'A selected abstract.']);
});

test('unhandled reader selections offer only Copy selected text on right-click and double-click', async t => {
  await renderPageMenu(t);
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true,
    value: () => [new DOMRect(0, 0, 100, 20)] });
  t.after(() => Reflect.deleteProperty(window.Range.prototype, 'getClientRects'));
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } });
  t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));

  const paper = document.createElement('article');
  document.body.append(paper);
  t.after(() => paper.remove());
  const paragraph = paper.appendChild(document.createElement('p'));
  const text = paragraph.appendChild(document.createTextNode('Read the full selection.'));
  const selection = window.getSelection()!;
  const point = { clientX: 10, clientY: 10 };
  for (const gesture of ['contextmenu', 'dblclick']) {
    paper.className = gesture === 'contextmenu' ? 'pdf-overlay' : 'rd';
    selection.setBaseAndExtent(text, 5, text, 23);
    fireEvent.mouseDown(paragraph, { ...point, button: gesture === 'contextmenu' ? 2 : 0, detail: 1 });
    selection.setBaseAndExtent(text, 5, text, 8);
    if (gesture === 'contextmenu') fireEvent.contextMenu(paragraph, { ...point, button: 2 });
    else {
      fireEvent.mouseDown(paragraph, { ...point, button: 0, detail: 2 });
      fireEvent.doubleClick(paragraph, point);
    }
    const copy = screen.getByRole('menuitem', { name: 'Copy selected text' });
    assert.equal(screen.getAllByRole('menuitem').length, 1);
    fireEvent.click(copy);
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  }
  assert.deepEqual(copied, ['the full selection', 'the full selection']);

  for (const guard of ['overlay', 'handled']) {
    const popup = document.createElement('div');
    popup.className = 'vn-pop';
    if (guard === 'overlay') document.body.append(popup);
    else paragraph.addEventListener('contextmenu', event => event.preventDefault(), { once: true });
    selection.setBaseAndExtent(text, 5, text, 23);
    fireEvent.mouseDown(paragraph, { ...point, button: 2 });
    fireEvent.contextMenu(paragraph, { ...point, button: 2 });
    assert.ok(!screen.queryByRole('menu'));
    popup.remove();
  }
});

test('a paper result opens its own commands and lets a nested author link keep its address', async t => {
  const calls: string[] = [];
  await renderPageMenu(t, ({ PaperListRow }) => createElement(PaperListRow, {
    paper: { title: 'Learning from signals', doi: '10.1000/signals' },
    onOpen: () => calls.push('paper'),
  }, createElement('a', { href: '/explorer/author/A42' }, 'An author')));
  const result = screen.getByRole('button', { name: 'Learning from signals' });
  result.focus();
  fireEvent.keyDown(result, { shiftKey: true, key: 'F10' });
  assert.ok(await screen.findByRole('menu', { name: 'Paper actions' }));
  assert.ok(screen.getByRole('menuitem', { name: 'Copy DOI' }));
  assert.ok(screen.getByRole('menuitem', { name: 'Copy paper link' }));
  assert.ok(!screen.queryByRole('menuitem', { name: 'Reload' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open paper' }));
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  assert.deepEqual(calls, ['paper']);
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));
  fireEvent.contextMenu(screen.getByRole('link', { name: 'An author' }), { button: 2 });
  assert.ok(await screen.findByRole('menu', { name: 'Link actions' }));
  assert.ok(!screen.queryByRole('menuitem', { name: 'Open paper' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Copy link' }));
  await waitFor(() => assert.deepEqual(copied, ['https://papertok.app/explorer/author/A42']));
  assert.deepEqual(calls, ['paper']);
});

test('links to account pages can open without offering a public address', async t => {
  const opened: string[] = [];
  const paths = [
    '/lists/__favorites__', '/feeds/f_91', '/editor', '/settings/agents', '/profile',
    '/search?q=draft', 'https://papertok.app/lists/agent_99', 'https://papertok.app/#/feeds/f_91',
  ];
  await renderPageMenu(t, () => createElement('nav', null, paths.map(href => createElement('a', {
    key: href, href, onClick: event => { event.preventDefault(); opened.push(href); },
  }, href))));
  for (const href of paths) {
    fireEvent.contextMenu(screen.getByRole('link', { name: href }), { button: 2 });
    const open = await screen.findByRole('menuitem', { name: 'Open link' });
    assert.ok(!screen.queryByRole('menuitem', { name: 'Copy link' }), href);
    assert.ok(!screen.queryByRole('menuitem', { name: 'Reload' }), href);
    fireEvent.click(open);
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  }
  assert.deepEqual(opened, paths);
});

test('public pages and resources keep their full copyable addresses', async t => {
  const copied: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copied.push(value); } } });
  t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));
  const paths = ['/paper/arxiv:1706.03762', '/public/list/published', '/conferences', '/help#library', '/privacy.html', '/licenses/ccf-deadlines.txt'];
  await renderPageMenu(t, () => createElement('nav', null, paths.map(href => createElement('a', { key: href, href }, href))));
  for (const href of paths) {
    fireEvent.contextMenu(screen.getByRole('link', { name: href }), { button: 2 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }));
    await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  }
  assert.deepEqual(copied, paths.map(path => 'https://papertok.app' + path));
});

test('a dialog has no page commands, and editing fields keep their native menu', async t => {
  await renderPageMenu(t);
  const dialog = document.body.appendChild(document.createElement('div'));
  dialog.setAttribute('role', 'dialog');
  t.after(() => dialog.remove());
  for (const tag of ['input', 'textarea', 'button', 'div']) {
    const field = dialog.appendChild(document.createElement(tag));
    if (tag === 'div') field.setAttribute('contenteditable', 'true');
    assert.ok(fireEvent.contextMenu(field, { button: 2 }));
    assert.ok(!screen.queryByRole('menu'));
  }
  const link = dialog.appendChild(document.createElement('a'));
  link.href = 'https://example.org/article';
  let opened = 0;
  link.onclick = event => { opened++; event.preventDefault(); };
  fireEvent.contextMenu(link, { button: 2 });
  const commands = await screen.findByRole('menu', { name: 'Link actions' });
  assert.ok(dialog.contains(commands));
  assert.ok(!screen.queryByRole('menuitem', { name: 'Reload' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Open link' }));
  assert.equal(opened, 1);
});

test('opening the edit menu while renaming a chat keeps the draft until a real blur', async t => {
  const { emit } = mockDesktop(() => true);
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const { TitleField, close } = await loadAgentTitleField();
  t.after(close);
  const names: string[] = [];
  await renderPageMenu(t, () => createElement(TitleField, {
    value: 'Notes', label: 'Rename chat', maxLength: 120,
    onSave: async name => { names.push(name); },
  }));
  fireEvent.click(screen.getByRole('button', { name: 'Rename chat: Notes' }));
  const title = screen.getByRole<HTMLInputElement>('textbox', { name: 'Rename chat' });
  fireEvent.change(title, { target: { value: 'Study notes' } });
  title.setSelectionRange(6, 11);
  fireEvent.contextMenu(title, { button: 2 });
  await act(async () => { emit('desktop-edit-menu', { ticket: 'draft', commands: [{ action: 'selectAll', enabled: true }] }); });
  const command = await screen.findByRole('menuitem', { name: 'Select all' });
  act(() => command.focus());
  assert.deepEqual(names, []);
  fireEvent.click(command);
  await waitFor(() => assert.equal(document.activeElement, title));
  assert.deepEqual([title.selectionStart, title.selectionEnd], [0, title.value.length]);
  assert.deepEqual(names, []);
  await act(async () => title.blur());
  assert.deepEqual(names, ['Study notes']);
});

test('Open link sends a plain external destination to the Mac browser only through its menu action', async t => {
  const calls: unknown[] = [];
  mockDesktop((command, args) => { calls.push([command, args]); });
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const href = 'https://example.org/conference';
  await renderPageMenu(t, () => createElement('a', { href }, 'Conference website'));
  const link = screen.getByRole('link', { name: 'Conference website' });
  fireEvent.contextMenu(link, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open link' }));
  assert.deepEqual(calls, [['open_browser_link', { href }]]);
  await waitFor(() => assert.ok(!screen.queryByRole('menu')));
  link.onclick = event => event.preventDefault();
  fireEvent.contextMenu(link, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Open link' }));
  assert.equal(calls.length, 1, 'a page action handled the link');
});
