import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast, Toaster } from 'sonner';
import { NOTES_WIDTH_STORAGE_KEY } from '../../utils/reader-preferences.ts';
import { selectedMathText } from './passage-clipboard.ts';
import { loadViewerNotes } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';
import { DesktopNavigation } from '../../utils/desktop-navigation.ts';
import type { PassageAnnotation } from '../../hooks/use-passage-annotations.ts';

test('the passage editor copies the full selection and keeps the draft available after a denied write', async t => {
  const { PassageEditor, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  render(createElement(Toaster));
  const notifications = within(screen.getByRole('region', { name: /Notifications/ }));
  const clipboardText = 'First paragraph.\n\nMiddle paragraph.\n\nLast paragraph.';
  const writes: string[] = [];
  let denied = true;
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => {
    if (denied) throw new Error('Denied');
    writes.push(text);
  } } });
  t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: window.DOMRect });
  t.after(() => Reflect.deleteProperty(globalThis, 'DOMRect'));

  const editor = (text: string) => createElement(PassageEditor, {
    quote: 'First paragraph. … Last paragraph.', clipboardText: text, anchor: { contextElement: document.body, getBoundingClientRect: () => new window.DOMRect(0, 0, 80, 16) },
    busy: false, error: false, sheet: false, initialNote: 'My note', returnFocus: null,
    onSave: () => assert.fail('Copy submitted the note'), onCancel: () => assert.fail('Copy dismissed the editor'),
  });
  const { rerender } = render(editor(clipboardText));
  const field = screen.getByRole<HTMLTextAreaElement>('textbox');
  const copy = screen.getByRole('button', { name: 'Copy selected text' });
  fireEvent.click(copy);
  await notifications.findByText('Could not copy the passage. Try again.');
  assert.equal(screen.queryByRole('status'), null);
  assert.deepEqual(writes, []);
  assert.equal(field.value, 'My note');
  assert.equal(document.querySelectorAll('textarea').length, 1, 'the fallback cleaned up its temporary field');

  denied = false;
  fireEvent.click(copy);
  await notifications.findByText('Text copied');
  assert.equal(toast.getToasts().length, 1, 'a successful retry clears the previous failure');
  assert.equal(screen.getAllByText('Text copied').length, 1, 'the editor does not repeat the announcement');
  assert.deepEqual(writes, [clipboardText]);
  field.setSelectionRange(0, 2);
  assert.ok(fireEvent.keyDown(field, { key: 'c', metaKey: true }), 'native copy handles selected words in the note');
  field.setSelectionRange(2, 2);
  await act(async () => { assert.equal(fireEvent.keyDown(field, { key: 'c', metaKey: true }), false); });
  assert.deepEqual(writes, [clipboardText, clipboardText]);
  assert.equal(toast.getToasts().length, 1, 'a second copy renews the same notice');
  toast.dismiss();
  for (const value of ['D', 'Draft', 'Draft in progress']) fireEvent.change(field, { target: { value } });
  assert.equal(toast.getToasts().length, 0, 'typing is not a save');
  rerender(editor(clipboardText + ' More words.'));
  assert.equal(screen.queryByRole('status'), null);
  assert.equal(field.value, 'Draft in progress');
  await act(async () => { fireEvent.click(copy); });
  assert.equal(toast.getToasts().length, 1);
  assert.equal(writes.at(-1), clipboardText + ' More words.');
  denied = true;
  await act(async () => { fireEvent.click(copy); });
  assert.deepEqual(toast.getToasts().map(item => 'title' in item && item.title), ['Could not copy the passage. Try again.']);
});

test('highlight actions announce failures in Notifications and ignore a late copy after switching accounts', async t => {
  const { HighlightActions, forgetAccountToasts, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); toast.dismiss(); await close(); });
  render(createElement(Toaster));
  const notifications = within(screen.getByRole('region', { name: /Notifications/ }));
  const anchor = document.createElement('button');
  document.body.append(anchor);
  t.after(() => anchor.remove());
  forgetAccountToasts('reader');
  let closed = 0;
  let denied = true;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  render(createElement(HighlightActions, {
    passage: { color: 'yellow' }, anchor, returnFocus: anchor,
    onCopy: async () => { if (denied) throw new Error('Unavailable'); await pending; },
    onColor: async () => { if (denied) throw new Error('Unavailable'); },
    onDelete: () => assert.fail('Unexpected deletion'), onClose: () => { closed++; },
  }));
  const copy = screen.getByRole('button', { name: 'Copy text' });
  const violet = screen.getByRole('button', { name: 'Violet' });
  fireEvent.click(copy);
  await notifications.findByText('Could not copy the full passage.');
  fireEvent.click(violet);
  await notifications.findByText('Could not change the colour. Try again.');
  assert.equal(screen.queryByRole('status'), null);
  assert.equal(closed, 0, 'the actions stay available after failures');
  denied = false;
  fireEvent.click(copy);
  await act(async () => { fireEvent.click(violet); });
  assert.equal(closed, 1);
  assert.equal(toast.getToasts().length, 0, 'retrying both actions clears the old errors');
  forgetAccountToasts('next-reader');
  await act(async () => finish());
  assert.equal(toast.getToasts().length, 0);
});

test('an oversized selection keeps Copy available and blocks save and ask until shortened', async t => {
  const { PassageEditor, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); await close(); });
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: window.DOMRect });
  t.after(() => Reflect.deleteProperty(globalThis, 'DOMRect'));
  const saved: string[] = [];
  const asked: string[] = [];
  const editor = (quote: string, selectionTooLong: boolean) => createElement(PassageEditor, {
    quote, clipboardText: quote, selectionTooLong, anchor: { contextElement: document.body, getBoundingClientRect: () => new window.DOMRect(0, 0, 80, 16) },
    busy: false, error: false, sheet: false, initialNote: 'My note', returnFocus: null,
    ask: { disabled: false, price: null, onAsk: question => asked.push(question) },
    onSave: note => saved.push(note), onCancel: () => {},
  });
  const { rerender } = render(editor('a'.repeat(10_001), true));
  const field = screen.getByRole<HTMLTextAreaElement>('textbox');
  assert.match(document.getElementById(field.getAttribute('aria-describedby')!)!.textContent, /too long to save/i);
  assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Copy selected text' }).disabled, false);
  assert.equal(screen.getByRole<HTMLButtonElement>('button', { name: 'Save highlight with note' }).disabled, true);
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.deepEqual(saved, []);

  fireEvent.click(screen.getByRole('tab', { name: 'Ask AI' }));
  const ask = screen.getByRole('button', { name: 'Ask AI' });
  assert.equal(ask.getAttribute('aria-disabled'), 'true');
  fireEvent.click(ask);
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.deepEqual(asked, []);

  rerender(editor('Shorter selection.', false));
  assert.equal(field.hasAttribute('aria-describedby'), false);
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.deepEqual(asked, ['My note']);
  fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
  fireEvent.keyDown(field, { key: 'Enter' });
  assert.deepEqual(saved, ['My note']);
});

function secondaryClick(target: Element, control: boolean, point = { clientX: 0, clientY: 0 }) {
  const press = { ...point, button: control ? 0 : 2, ctrlKey: control };
  fireEvent.pointerDown(target, press);
  fireEvent.mouseDown(target, press);
  const nativeMenu = fireEvent.contextMenu(target, press);
  fireEvent.pointerUp(target, press);
  fireEvent.mouseUp(target, press);
  if (control) fireEvent.click(target, { button: 0, detail: 1 });
  return nativeMenu;
}

test('secondary clicks leave a desktop highlight draft, its colour and the native note menu available', async t => {
  const { PassageEditor, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); await close(); });
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: window.DOMRect });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'DOMRect');
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
  });

  const paper = document.createElement('article');
  paper.className = 'pdf-overlay';
  document.body.append(paper);
  t.after(() => paper.remove());
  const saved: string[][] = [];
  let dismissals = 0;
  render(createElement(PassageEditor, {
    quote: 'A paper passage', clipboardText: 'A paper passage', anchor: { contextElement: document.body, getBoundingClientRect: () => new window.DOMRect(0, 0, 80, 16) },
    busy: false, error: false, sheet: false, initialNote: 'Unfinished note', returnFocus: paper,
    onCancel: () => { dismissals++; }, onSave: (...args) => saved.push(args),
  }));
  const field = screen.getByRole<HTMLTextAreaElement>('textbox');
  const violet = screen.getByRole<HTMLInputElement>('radio', { name: 'Violet' });
  for (const target of [violet, paper, field]) {
    for (const control of [false, true]) {
      assert.equal(secondaryClick(target, control), target === field);
      assert.equal(dismissals, 0);
      assert.equal(violet.checked, false);
      assert.equal(field.value, 'Unfinished note');
    }
  }
  const teal = screen.getByRole<HTMLInputElement>('radio', { name: 'Teal' });
  const label = teal.labels![0];
  const point = { clientX: 463, clientY: 376.25 };
  fireEvent.change(field, { target: { value: 'Keep the yellow highlight' } });
  const press = { ...point, button: 2, pointerType: 'mouse' };
  fireEvent.pointerDown(label, press);
  fireEvent.contextMenu(label, press);
  fireEvent.pointerUp(label, press);
  fireEvent.click(teal, { detail: 0, clientX: 463, clientY: 376 });
  secondaryClick(paper, false);
  const save = screen.getByRole('button', { name: 'Save highlight with note' });
  fireEvent.pointerDown(save, { button: 0 });
  fireEvent.click(save, { detail: 1 });
  assert.deepEqual(saved, [['Keep the yellow highlight', 'yellow']]);

  secondaryClick(label, false, point);
  fireEvent.keyDown(teal, { key: ' ' });
  fireEvent.keyUp(teal, { key: ' ' });
  fireEvent.click(teal, { detail: 0, clientX: 463, clientY: 376 });
  assert.equal(teal.checked, true);
  fireEvent.pointerDown(violet, { button: 0 });
  fireEvent.click(violet, { detail: 1 });
  assert.equal(violet.checked, true);
  fireEvent.pointerDown(paper, { button: 0 });
  fireEvent.click(paper, { detail: 1 });
  assert.equal(dismissals, 1);
});

test('secondary clicks preserve saved highlight actions until a primary or keyboard activation', async t => {
  const { HighlightActions, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); await close(); });
  Object.defineProperty(globalThis, 'paperTokDesktop', { configurable: true, value: {} });
  t.after(() => Reflect.deleteProperty(globalThis, 'paperTokDesktop'));
  const paper = document.createElement('article');
  paper.className = 'pdf-overlay';
  document.body.append(paper);
  t.after(() => paper.remove());
  const colors: string[] = [];
  let closed = 0;
  render(createElement(HighlightActions, {
    passage: { color: 'yellow' }, anchor: paper, returnFocus: paper,
    onColor: async color => { colors.push(color); }, onClose: () => { closed++; },
    onCopy: async () => assert.fail('Secondary click copied the highlight'),
    onDelete: () => assert.fail('Secondary click deleted the highlight'),
  }));
  const violet = screen.getByRole('button', { name: 'Violet' });
  const remove = screen.getByRole('button', { name: 'Delete highlight' });
  for (const target of [violet, remove, paper]) {
    for (const control of [false, true]) secondaryClick(target, control);
  }
  assert.deepEqual(colors, []);
  assert.equal(closed, 0);
  assert.ok(screen.getByRole('dialog', { name: 'Highlight actions' }));
  const point = { clientX: 45, clientY: 26 };
  secondaryClick(violet, false, point);
  const laterActivation = new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 0, ...point });
  Object.defineProperty(laterActivation, 'timeStamp', { value: laterActivation.timeStamp + 2000 });
  fireEvent(violet, laterActivation);
  assert.deepEqual(colors, ['violet']);
});

const savedHighlight: PassageAnnotation = {
  id: 'h1', paperId: 'fixture', level: 'full-text', language: 'en', sectionId: 'intro', paragraphIndex: 0,
  quote: 'First line.', note: 'My note.', kind: 'user',
};

async function renderNotesCards(t: TestContext, first = savedHighlight) {
  const { NotesSidebar, DesktopPageMenu, DesktopNavigationContext, close } = await loadViewerNotes();
  mockDesktop(() => null);
  const copies: string[] = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (value: string) => { copies.push(value); } } });
  Object.defineProperty(document, 'fonts', { configurable: true, value: new window.EventTarget() });
  Object.assign(globalThis, { CSS: window.CSS, DOMRect: window.DOMRect, HTMLAnchorElement: window.HTMLAnchorElement });
  t.after(async () => {
    cleanup();
    toast.dismiss();
    for (const key of ['CSS', 'DOMRect', 'HTMLAnchorElement', 'paperTokDesktop']) Reflect.deleteProperty(globalThis, key);
    Reflect.deleteProperty(document, 'fonts');
    Reflect.deleteProperty(navigator, 'clipboard');
    await close();
  });
  const went: string[] = [];
  const deleted: string[] = [];
  const next = { ...savedHighlight, id: 'h2', quote: 'Second line.', note: undefined, unsaved: true };
  const navigation = new DesktopNavigation(history);
  const tree = (open = true, aiOnly = false) => createElement(DesktopNavigationContext, { value: navigation }, createElement(DesktopPageMenu, null,
    createElement(NotesSidebar, {
      id: 'notes', open, aiOnly, onAiOnlyChange() {}, onClose() {},
      passages: [first, next].filter(item => !deleted.includes(item.id)),
      highlightText: passage => passage.unsaved ? null : passage.quote,
      onGoTo: passage => went.push(passage.id), onActions: () => assert.fail('Unexpected colour change'),
      onRemove: passage => deleted.push(passage.id),
    })));
  const view = render(tree());
  const quote = screen.getByRole('button', { name: savedHighlight.quote });
  const nextDelete = screen.getByRole('button', { name: 'Delete highlight “Second line.”' });
  return { quote, nextDelete, went, deleted, copies, refresh: (open = true, aiOnly = false) => view.rerender(tree(open, aiOnly)) };
}

test('Notes follows a desktop drag before release and rolls it back on cancellation or a shortcut', async t => {
  const { NotesSidebar, close } = await loadViewerNotes();
  mockDesktop(() => null);
  const stored = () => localStorage.getItem(NOTES_WIDTH_STORAGE_KEY);
  t.after(async () => {
    cleanup();
    localStorage.removeItem(NOTES_WIDTH_STORAGE_KEY);
    Reflect.deleteProperty(globalThis, 'paperTokDesktop');
    await close();
  });
  const tree = (open: boolean) => createElement('div', { className: 'pdf-stage' },
    createElement(NotesSidebar, {
      id: 'notes', open, aiOnly: false, passages: [], onAiOnlyChange() {}, onRemove() {}, onClose() {},
    }));
  const view = render(tree(true));
  const handle = screen.getByRole('separator', { name: 'Notes width' });
  const stage = handle.parentElement!;
  const panel = document.getElementById('notes')!;
  const preview = () => stage.style.getPropertyValue('--notes-user-w');
  t.mock.method(panel, 'getBoundingClientRect', () => new window.DOMRect(0, 0, Number.parseInt(preview()) || 300, 600));
  Object.assign(handle, { setPointerCapture() {} });
  const pointer = { pointerId: 1, button: 0, isPrimary: true, clientX: 512 };
  const drag = async () => {
    fireEvent.pointerDown(handle, pointer);
    fireEvent.pointerMove(handle, { ...pointer, clientX: 470 });
    fireEvent.pointerMove(handle, { ...pointer, pointerId: 2, isPrimary: false, clientX: 550 });
    await act(() => new Promise<void>(resolve => { requestAnimationFrame(() => resolve()); }));
    assert.ok(handle.hasAttribute('data-dragging'));
    assert.equal(panel.style.width, '', 'the panel shares the document width instead of covering it');
  };
  await drag();
  assert.equal(preview(), '342px');
  assert.equal(stored(), null);
  fireEvent.pointerCancel(handle, pointer);
  assert.equal(preview(), '');
  assert.equal(stored(), null);
  await drag();
  fireEvent.pointerMove(handle, { ...pointer, clientX: 480 });
  fireEvent.pointerUp(handle, { ...pointer, clientX: 480 });
  assert.equal(preview(), '332px', 'release uses the last move, even before its next frame');
  assert.equal(stored(), '332');
  await drag();
  assert.equal(preview(), '374px');
  view.rerender(tree(false));
  assert.equal(preview(), '332px');
  assert.equal(stored(), '332');
  view.rerender(tree(true));
  assert.ok(!screen.getByRole('separator', { name: 'Notes width' }).hasAttribute('data-dragging'));
});

test('the AI view counts an agent highlight without a note and leaves a manual highlight in Notes', async t => {
  const { refresh, deleted } = await renderNotesCards(t, { ...savedHighlight, kind: 'agent', note: undefined });
  assert.ok(screen.getByRole('tab', { name: 'Notes 2', selected: true }));
  assert.ok(screen.getByText('AI highlight'));
  assert.ok(screen.getByText('Your highlight'));
  assert.ok(screen.getByRole('tab', { name: 'AI 1' }));
  refresh(true, true);
  assert.ok(screen.getByRole('button', { name: savedHighlight.quote }));
  assert.ok(!screen.queryByRole('button', { name: 'Second line.' }));
  fireEvent.click(screen.getByRole('button', { name: /Delete highlight “First line/ }));
  assert.deepEqual(deleted, [savedHighlight.id]);
  refresh(true, true);
  assert.ok(screen.getByRole('tab', { name: 'AI 0', selected: true }));
  assert.ok(screen.getByRole('tab', { name: 'Notes 1' }));
  refresh();
  assert.ok(screen.getByRole('button', { name: 'Second line.' }));
});

test('the AI view shows a saved agent explanation and tells how to add one after removal', async t => {
  const { refresh, deleted } = await renderNotesCards(t, { ...savedHighlight, kind: 'agent' });
  refresh(true, true);
  assert.ok(screen.getByRole('tab', { name: 'AI 1', selected: true }));
  assert.ok(screen.getByRole('button', { name: savedHighlight.quote }));
  assert.ok(!screen.queryByRole('button', { name: 'Second line.' }));
  assert.ok(!screen.queryByText(/Add note/));
  deleted.push(savedHighlight.id);
  refresh(true, true);
  assert.ok(screen.getByRole('tab', { name: 'AI 0', selected: true }));
  assert.ok(screen.getByText(/Add note/));
  refresh();
  assert.ok(!screen.queryByText(/Add note/));
  assert.ok(screen.getByRole('button', { name: 'Second line.' }));
});

test('an agent note typesets inline and display math and Copy note returns the original source', async t => {
  const note = 'For \\(x < y\\),\n\\[\\frac{x}{y} < 1\\]';
  const { copies } = await renderNotesCards(t, { ...savedHighlight, kind: 'agent', note });
  const formulas = () => [...document.querySelectorAll('math annotation[encoding="application/x-tex"]')];
  await waitFor(() => assert.deepEqual(formulas().map(item => item.textContent), ['x < y', '\\frac{x}{y} < 1']));
  assert.equal(formulas()[1].closest('math')?.getAttribute('display'), 'block');
  const formula = document.querySelector('.katex-html');
  assert.ok(formula);
  const selected = document.createRange();
  selected.selectNodeContents(formula);
  assert.equal(selectedMathText(selected), '\\(x < y\\)');
  selected.selectNodeContents(document.querySelector('.note-equation .katex-html')!);
  assert.equal(selectedMathText(selected), '\\[\\frac{x}{y} < 1\\]');
  selected.selectNodeContents(formula.closest('.note-text')!);
  assert.equal(selectedMathText(selected), note, 'a multiline selection keeps the note’s line breaks');
  fireEvent.contextMenu(formula, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy note' }));
  await waitFor(() => assert.deepEqual(copies, [note]));
});

test('closing Notes releases its selected formula without clearing a selection in the paper', async t => {
  const { refresh } = await renderNotesCards(t, { ...savedHighlight, note: 'Phase $x^2$.' });
  const selected = window.getSelection()!;
  const formula = await waitFor(() => {
    const glyphs = document.querySelector('.katex-html');
    assert.ok(glyphs);
    return glyphs;
  });
  selected.selectAllChildren(formula);
  assert.equal(selected.isCollapsed, false);
  refresh(false);
  assert.equal(selected.isCollapsed, true, 'the hidden note no longer owns copy and keyboard shortcuts');
  refresh(true);
  const paper = document.body.appendChild(document.createElement('p'));
  t.after(() => paper.remove());
  paper.textContent = 'The measurement.';
  selected.selectAllChildren(paper);
  refresh(false);
  assert.equal(selected.toString(), 'The measurement.');
});

test('the Notes card offers Go to passage and Copy note from the keyboard or anywhere on the card', async t => {
  const { quote, nextDelete, went, copies, deleted } = await renderNotesCards(t);
  assert.equal(quote.getAttribute('title'), null);
  assert.equal(screen.queryByRole('button', { name: /Actions for highlight/ }), null);
  fireEvent.click(quote);
  assert.deepEqual(went, ['h1']);
  fireEvent.contextMenu(screen.getByText('My note.'), { button: 2 });
  const menu = await screen.findByRole('menu', { name: 'Highlight actions' });
  assert.ok(within(menu).getByRole('menuitem', { name: 'Copy note' }));
  assert.equal(within(menu).getByRole('menuitem', { name: 'Delete highlight' }).getAttribute('aria-keyshortcuts'), null);
  fireEvent.keyDown(menu, { key: 'c', shiftKey: true, metaKey: true });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.deepEqual(copies, ['My note.']);
  quote.focus();
  fireEvent.keyDown(quote, { key: 'F10', shiftKey: true });
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Highlight actions' }), { key: 'o', metaKey: true });
  await waitFor(() => assert.deepEqual(went, ['h1', 'h1']));
  fireEvent.click(nextDelete, { button: 0, ctrlKey: true, detail: 1 });
  const unavailable = await screen.findByRole('menu', { name: 'Highlight actions' });
  assert.equal(within(unavailable).queryByRole('menuitem', { name: 'Copy note' }), null);
  for (const name of ['Change colour…', 'Copy highlight']) assert.equal(within(unavailable).getByRole('menuitem', { name }).getAttribute('aria-disabled'), 'true');
  fireEvent.keyDown(unavailable, { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.deepEqual(deleted, []);
});

test('Control-click cannot activate a Notes button, including across a render, and the next press still works', async t => {
  const { quote, nextDelete, went, deleted, refresh } = await renderNotesCards(t);
  secondaryClick(nextDelete, true);
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Highlight actions' }), { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  assert.deepEqual(deleted, [], 'a Control-click on the trash never deletes the highlight');
  const control = { button: 0, ctrlKey: true };
  fireEvent.mouseDown(quote, control);
  fireEvent.contextMenu(quote, control);
  refresh();
  fireEvent.mouseUp(quote, { button: 0 });
  assert.equal(fireEvent.click(quote, { button: 0, detail: 1 }), false);
  assert.deepEqual(went, [], 'the trailing click cannot jump to the passage after a render');
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Highlight actions' }), { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  fireEvent.mouseDown(quote, control);
  fireEvent.contextMenu(quote, control);
  fireEvent.keyDown(await screen.findByRole('menu', { name: 'Highlight actions' }), { key: 'Escape' });
  await waitFor(() => assert.equal(screen.queryByRole('menu'), null));
  fireEvent.click(quote, { detail: 0 });
  assert.deepEqual(went, ['h1'], 'a keyboard activation works even with no mouse event');
  for (const detail of [1, 2]) {
    fireEvent.mouseDown(quote, { button: 0, detail });
    fireEvent.mouseUp(quote, { button: 0, detail });
    fireEvent.click(quote, { button: 0, detail });
  }
  assert.deepEqual(went, ['h1', 'h1', 'h1'], 'a new press and both clicks of a double click still work');
});

test('deleting from the Notes menu moves focus to the next card’s Delete button', async t => {
  const { quote, nextDelete, deleted, refresh } = await renderNotesCards(t);
  fireEvent.contextMenu(quote, { button: 2 });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete highlight' }));
  await waitFor(() => assert.deepEqual(deleted, ['h1']));
  refresh();
  assert.ok(document.activeElement === nextDelete);
  assert.ok(!quote.isConnected || quote.closest('[inert]'), 'Shift+Tab must not reach a departing card');
  assert.ok(!nextDelete.closest('[inert]'));
  fireEvent.click(nextDelete);
  assert.deepEqual(deleted, ['h1', 'h2']);
});

test('the web Notes card keeps its ordinary passage link and delete action', async t => {
  const { NotesSidebar, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); await close(); });
  const calls: string[] = [];
  render(createElement(NotesSidebar, {
    id: 'notes', open: true, aiOnly: false, passages: [savedHighlight], onAiOnlyChange() {}, onClose() {},
    onGoTo: passage => calls.push(passage.id), onRemove: passage => calls.push('remove ' + passage.id),
  }));
  const quote = screen.getByRole('button', { name: savedHighlight.quote });
  assert.ok(fireEvent.contextMenu(quote, { button: 2 }));
  assert.equal(quote.getAttribute('aria-keyshortcuts'), null);
  fireEvent.click(quote);
  fireEvent.click(screen.getByRole('button', { name: 'Delete highlight “First line.”' }));
  assert.deepEqual(calls, ['h1', 'remove h1']);
  assert.equal(document.activeElement?.textContent, 'Notes');
});

test('notes that could not be checked say so, and Try again asks the account again, keeping focus until it answers', async t => {
  const { NotesSidebar, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); await close(); });
  let asked = 0;
  let answer: (status: string) => void = () => {};
  // As the reader's hook does: asking again turns the status to checking until the account answers.
  function Reader() {
    const [readStatus, setReadStatus] = useState('unavailable');
    answer = setReadStatus;
    return createElement(NotesSidebar, {
      id: 'notes', open: true, passages: [], readStatus, aiOnly: false, onAiOnlyChange: () => {}, onRemove: () => {}, onClose: () => {},
      onReconnect: () => { asked++; setReadStatus('checking'); },
    });
  }
  render(createElement(Reader));
  // True with saved notes and with none: nothing says the list holds any.
  assert.equal(screen.getByRole('status').textContent, 'Your notes could not be checked for updates.');
  const button = screen.getByRole('button', { name: 'Try again' });
  act(() => { button.focus(); });
  fireEvent.click(button);
  assert.equal(asked, 1);
  // The new watcher checks: the button stays where focus is, busy, until the account answers.
  assert.ok(document.activeElement === button, 'focus stays on the button while it tries');
  assert.match(button.textContent ?? '', /^Trying…$/);
  assert.equal(button.getAttribute('aria-busy'), 'true');
  act(() => answer('unavailable'));
  assert.ok(document.activeElement === button && button.textContent === 'Try again', 'no answer again: the same button offers another try');
  fireEvent.click(button);
  act(() => answer('ready'));
  assert.ok(screen.queryByRole('button', { name: /Try/ }) === null, 'checked: the line goes');
  assert.equal(document.activeElement?.textContent, 'Notes', 'focus moves to the panel’s title');
});

test('without a way to ask again, notes that could not be checked say to reopen the paper', async t => {
  const { NotesSidebar, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); await close(); });
  render(createElement(NotesSidebar, {
    id: 'notes', open: true, passages: [], readStatus: 'unavailable', aiOnly: false,
    onAiOnlyChange: () => {}, onRemove: () => {}, onClose: () => {},
  }));
  assert.equal(screen.getByRole('status').textContent, 'Your notes could not be checked for updates. Reopen the paper to try again.');
  assert.ok(screen.queryByRole('button', { name: 'Try again' }) === null, 'no Try again');
});

test('the Mac asks its agent directly and sends a typed question only on request', async t => {
  const { PassageEditor, close } = await loadViewerNotes();
  t.after(async () => { cleanup(); await close(); });
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: window.DOMRect });
  t.after(() => Reflect.deleteProperty(globalThis, 'DOMRect'));
  const questions: [string, boolean][] = [];
  const renderEditor = (disabled: boolean) => createElement(PassageEditor, {
    quote: 'Some words to explain.', clipboardText: 'Some words to explain.',
    anchor: { contextElement: document.body, getBoundingClientRect: () => new window.DOMRect(0, 0, 80, 16) },
    busy: false, error: false, sheet: false, initialNote: '', returnFocus: null,
    askAgent: { disabled, onAsk: (text, pointer) => { questions.push([text, pointer]); return true; } },
    onSave: () => assert.fail('Ask AI must not write a note'), onCancel: () => {},
  });
  const { rerender } = render(renderEditor(false));
  const ask = screen.getByRole('button', { name: 'Ask AI' });
  assert.equal(screen.queryByRole('tab', { name: 'Ask AI' }), null);
  fireEvent.click(ask, { detail: 1 });
  const field = screen.getByRole('textbox');
  fireEvent.change(field, { target: { value: 'What makes this useful?' } });
  assert.deepEqual(questions, [['', true]]);
  fireEvent.click(ask);
  rerender(renderEditor(true));
  fireEvent.click(ask);
  assert.deepEqual(questions, [['', true], ['What makes this useful?', false]]);
});
