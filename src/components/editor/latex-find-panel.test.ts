import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { openSearchPanel, SearchQuery, searchPanelOpen } from '@codemirror/search';
import { loadLatexSourceEditor } from '../../../tests/dom/component-modules.ts';
import { mockDesktop } from '../../../tests/dom/desktop.ts';

const TEXT = '\\section{Preparación}\nSee \\ref{Preparación} and preparación.\n\\label{prep} {Preparación}';

async function editorWithFind(t: TestContext, { readOnly = false, text = TEXT } = {}) {
  Object.assign(globalThis, { Window: window.Window });
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(window.Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new window.DOMRect() });
  const { LatexSourceEditor, close } = await loadLatexSourceEditor();
  const edits: string[] = [];
  let file = { path: 'main.tex', text, readOnly };
  const component = () => createElement(LatexSourceEditor, {
    ...file, onChange: (_path: string, value: string) => { edits.push(value); }, onSave() {}, onBuild() {}, handle: null,
  });
  const rendered = render(component());
  const dom = rendered.container.querySelector('.cm-editor');
  assert.ok(dom instanceof HTMLElement);
  const editor = EditorView.findFromDOM(dom);
  assert.ok(editor);
  t.after(async () => {
    cleanup();
    await close();
    Reflect.deleteProperty(globalThis, 'Window');
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
    Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect');
  });
  const bar = () => editor.dom.querySelector<HTMLElement>('[role="search"]');
  const field = (name: string) => {
    const element = bar()?.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`);
    assert.ok(element, `${name} field`);
    return element;
  };
  const button = (name: string) => {
    const element = bar()?.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
      ?? [...bar()?.querySelectorAll('button') ?? []].find(candidate => candidate.textContent?.trim() === name);
    assert.ok(element, `${name} button`);
    return element;
  };
  const count = () => bar()?.querySelector('[role="status"]')?.textContent ?? '';
  const selected = () => editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to);
  // Mod-f is pressed in the text, so the text has the caret when the bar opens.
  const open = () => act(() => { editor.focus(); openSearchPanel(editor); });
  const type = (name: string, value: string) => act(() => { fireEvent.change(field(name), { target: { value } }); });
  const press = (target: Element, key: string, init: KeyboardEventInit = {}) => act(() => {
    fireEvent.keyDown(target, { key, keyCode: key === 'Enter' ? 13 : key === 'Escape' ? 27 : 0, ...init });
  });
  const lock = (locked: boolean) => { file = { ...file, readOnly: locked }; rendered.rerender(component()); };
  const choose = (path: string, doc: string) => { file = { ...file, path, text: doc }; rendered.rerender(component()); };
  // CodeMirror reads Mod as Command on a Mac and Control elsewhere.
  const mod = (key: string, init: KeyboardEventInit = {}) => {
    const mac = /Mac/.test(navigator.platform);
    editor.contentDOM.dispatchEvent(new window.KeyboardEvent('keydown', {
      key, keyCode: key.toUpperCase().charCodeAt(0), metaKey: mac, ctrlKey: !mac, bubbles: true, cancelable: true, ...init,
    }));
  };
  return { editor, edits, bar, field, button, count, selected, open, type, press, lock, choose, mod };
}

test('a selection opens the bar as a working query: its matches are counted and Enter walks them', async t => {
  const { editor, field, count, selected, open, press } = await editorWithFind(t);
  const start = TEXT.indexOf('{Preparación}');
  act(() => { editor.dispatch({ selection: { anchor: start, head: start + '{Preparación}'.length } }); });
  open();
  const find = field('Find');
  assert.equal(find.value, '{Preparación}');
  assert.equal(document.activeElement, find);
  assert.equal(find.selectionStart, 0);
  assert.equal(find.selectionEnd, find.value.length);
  assert.equal(count(), '1 of 3');
  press(find, 'Enter');
  assert.equal(count(), '2 of 3');
  assert.equal(editor.state.selection.main.from, TEXT.indexOf('{Preparación}', start + 1));
  press(find, 'Enter');
  press(find, 'Enter');
  assert.equal(count(), '1 of 3', 'Enter wraps past the last match');
  press(find, 'Enter', { shiftKey: true });
  assert.equal(count(), '3 of 3', 'Shift+Enter goes back');
  assert.equal(selected(), '{Preparación}');
  assert.equal(document.activeElement, find, 'the caret stays in the query while moving');
});

test('match case, whole word and regular expressions narrow the query, and a broken pattern is labelled', async t => {
  const { field, button, count, open, type } = await editorWithFind(t);
  open();
  type('Find', 'preparación');
  assert.equal(count(), '4 matches');
  act(() => { fireEvent.click(button('Match case')); });
  assert.equal(button('Match case').getAttribute('aria-pressed'), 'true');
  assert.equal(count(), '1 match');
  act(() => { fireEvent.click(button('Match case')); });
  type('Find', 'prep');
  act(() => { fireEvent.click(button('Whole word')); });
  assert.equal(count(), '1 match', 'only \\label{prep} is the whole word');
  act(() => { fireEvent.click(button('Whole word')); });
  act(() => { fireEvent.click(button('Regular expression')); });
  type('Find', '\\\\(section|ref)\\{');
  assert.equal(count(), '2 matches');
  type('Find', '(unclosed');
  assert.equal(count(), 'Invalid pattern');
  assert.equal(field('Find').getAttribute('aria-invalid'), 'true');
  assert.equal(field('Find').getAttribute('aria-describedby'), field('Find').closest('[role="search"]')?.querySelector('[role="status"]')?.id);
  assert.equal(button('Next match').getAttribute('aria-disabled'), 'true');
  type('Find', 'nothing here');
  assert.equal(count(), 'No matches');
});

test('replace waits behind its toggle, then replaces one match with Enter and the rest with Replace all', async t => {
  const { editor, edits, field, button, count, open, type, press } = await editorWithFind(t);
  open();
  const toggle = button('Toggle replace');
  const row = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
  assert.ok(row);
  assert.equal(row.hidden, true, 'the replace row is closed until asked for');
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  act(() => { fireEvent.click(toggle); });
  assert.equal(row.hidden, false);
  assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  type('Find', '{Preparación}');
  act(() => { fireEvent.click(button('Match case')); });
  type('Replace with', '{Setup}');
  press(field('Find'), 'Enter');
  assert.equal(count(), '1 of 3');
  press(field('Replace with'), 'Enter');
  assert.equal(editor.state.doc.line(1).text, '\\section{Setup}');
  assert.equal(count(), '1 of 2', 'the next match is selected for the next Replace');
  act(() => { fireEvent.click(button('Replace all')); });
  assert.equal(editor.state.doc.toString(), TEXT.replaceAll('{Preparación}', '{Setup}'));
  assert.equal(count(), 'No matches');
  assert.equal(edits.at(-1), editor.state.doc.toString());
  assert.equal(button('Replace all').getAttribute('aria-disabled'), 'true');
});

test('Ctrl+Alt+Enter replaces every match in the Windows app, and AltGr+Enter only one', async t => {
  mockDesktop(() => null);
  Object.assign(Reflect.get(globalThis, 'paperTokDesktop'), { platform: 'windows' });
  t.after(() => { Reflect.deleteProperty(globalThis, 'paperTokDesktop'); });
  const { editor, field, button, count, open, type, press } = await editorWithFind(t, { text: 'one one one one' });
  open();
  act(() => { fireEvent.click(button('Toggle replace')); });
  type('Find', 'one');
  type('Replace with', 'two');
  press(field('Find'), 'Enter');
  press(field('Replace with'), 'Enter', { ctrlKey: true, altKey: true, modifierAltGraph: true });
  assert.equal(count(), '1 of 3');
  press(field('Replace with'), 'Enter', { ctrlKey: true, altKey: true });
  assert.equal(editor.state.doc.toString(), 'two two two two');
});

test('Mod-Alt-f opens the bar with the caret in the replace field', async t => {
  const { editor, field, mod } = await editorWithFind(t);
  act(() => { editor.focus(); });
  await act(async () => {
    mod('f', { altKey: true });
    await Promise.resolve();
  });
  assert.equal(searchPanelOpen(editor.state), true);
  assert.equal(document.activeElement, field('Replace with'));
});

test('select all matches turns each match into a cursor and hands the caret back to the text', async t => {
  const { editor, button, open, type } = await editorWithFind(t);
  open();
  type('Find', 'Preparación');
  act(() => { fireEvent.click(button('Select all matches')); });
  assert.deepEqual(editor.state.selection.ranges.map(range => editor.state.sliceDoc(range.from, range.to)), ['Preparación', 'Preparación', 'preparación', 'Preparación']);
  assert.equal(editor.hasFocus, true);
});

test('Escape closes the bar and returns the caret to the source', async t => {
  const { editor, field, open, press } = await editorWithFind(t);
  open();
  press(field('Find'), 'Escape');
  assert.equal(searchPanelOpen(editor.state), false);
  assert.equal(editor.hasFocus, true);
});

test('a read-only file can be searched but offers no replace, and locking it moves the caret out of the replace row', async t => {
  const { bar, button, field, count, open, type, lock, editor } = await editorWithFind(t);
  open();
  act(() => { fireEvent.click(button('Toggle replace')); });
  act(() => { field('Replace with').focus(); });
  act(() => { lock(true); });
  assert.equal(bar()?.querySelector('input[aria-label="Replace with"]'), null);
  assert.equal(bar()?.querySelector('button[aria-label="Toggle replace"]'), null);
  assert.equal(document.activeElement, field('Find'));
  type('Find', 'Preparación');
  assert.equal(count(), '4 matches');
  act(() => { lock(false); });
  assert.ok(field('Replace with'), 'unlocking brings back the row the reader had open');
  assert.equal(editor.contentDOM.tabIndex, 0, 'the source stays reachable after a file unlocks');
  assert.equal(editor.contentDOM.getAttribute('aria-readonly'), 'false');
});

test('locking the file while the caret is on the replace toggle keeps the caret in the bar', async t => {
  const { button, field, open, lock } = await editorWithFind(t);
  open();
  act(() => { button('Toggle replace').focus(); });
  act(() => { lock(true); });
  assert.equal(document.activeElement, field('Find'));
});

test('a locked file stays in the tab order: Mod-f searches it, Escape returns to it, and keys do not edit it', async t => {
  const text = '\\begin{proof}\nlocked text';
  const { editor, field, count, type, press, mod } = await editorWithFind(t, { readOnly: true, text });
  assert.equal(editor.contentDOM.tabIndex, 0);
  assert.equal(editor.contentDOM.getAttribute('aria-readonly'), 'true');
  act(() => { editor.contentDOM.focus(); });
  assert.equal(editor.hasFocus, true);
  act(() => { editor.dispatch({ selection: { anchor: '\\begin{proof}'.length } }); });
  act(() => { editor.contentDOM.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true })); });
  assert.equal(editor.state.doc.toString(), text, 'Enter after \\begin does not write the closing line');
  await act(async () => { mod('f'); await Promise.resolve(); });
  assert.equal(document.activeElement, field('Find'));
  type('Find', 'locked');
  assert.equal(count(), '1 match');
  press(field('Find'), 'Escape');
  assert.equal(searchPanelOpen(editor.state), false);
  assert.equal(document.activeElement, editor.contentDOM);
  assert.equal(editor.state.doc.toString(), text);
});

test('a file swapped out and back with its bar open keeps the bar, its query and the caret where it was', async t => {
  const errors: unknown[][] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args); });
  const { editor, field, count, open, type, choose } = await editorWithFind(t);
  open();
  type('Find', 'Preparación');
  const tree = document.body.appendChild(document.createElement('button'));
  t.after(() => tree.remove());
  act(() => { tree.focus(); });
  act(() => { choose('methods.tex', 'Other file'); });
  act(() => { choose('main.tex', 'Ignored seed'); });
  await act(async () => { await Promise.resolve(); });
  assert.equal(searchPanelOpen(editor.state), true);
  assert.equal(field('Find').value, 'Preparación');
  assert.equal(count(), '4 matches');
  assert.equal(document.activeElement, tree, 'reopening a file does not pull the caret into its bar');
  type('Find', 'preparación');
  act(() => { field('Find').closest('[role="search"]')?.querySelector<HTMLButtonElement>('button[aria-label="Match case"]')?.click(); });
  assert.equal(count(), '1 match');
  assert.deepEqual(errors, [], 'no React warning while the bar remounts');
});

test('select all stops where CodeMirror does: past 1000 matches it is off and the selection stays', async t => {
  const { editor, field, button, count, open, type, press } = await editorWithFind(t, { text: 'x '.repeat(1001) });
  open();
  type('Find', 'x');
  assert.equal(count(), '1000+ matches');
  assert.equal(button('Select all matches').getAttribute('aria-disabled'), 'true');
  const before = editor.state.selection;
  act(() => { fireEvent.click(button('Select all matches')); });
  press(field('Find'), 'Enter', { altKey: true });
  assert.ok(editor.state.selection.eq(before));
  press(field('Find'), 'Enter');
  assert.equal(count(), '1 of 1000+', 'moving through the matches still works');
  type('Find', 'x x');
  assert.equal(count(), '500 matches');
  act(() => { fireEvent.click(button('Select all matches')); });
  assert.equal(editor.state.selection.ranges.length, 500);
});

test('a file too long to count is searched without a count, and no edit of the query or replacement scans it', async t => {
  const long = `${'Sea $G$ un grupo finito y $H$ un subgrupo normal.\n'.repeat(5000)}needle`;
  const { editor, field, button, count, open, type, press } = await editorWithFind(t, { text: long });
  const scans = t.mock.method(SearchQuery.prototype, 'getCursor');
  open();
  act(() => { fireEvent.click(button('Toggle replace')); });
  type('Find', 'absent word');
  type('Find', 'needle');
  type('Replace with', 'thread');
  assert.equal(scans.mock.callCount(), 0, 'typing never searches the whole file');
  assert.equal(count(), '');
  assert.equal(button('Next match').getAttribute('aria-disabled'), 'false');
  assert.equal(button('Select all matches').getAttribute('aria-disabled'), 'false');
  press(field('Find'), 'Enter');
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'needle');
  press(field('Replace with'), 'Enter');
  assert.ok(editor.state.doc.toString().endsWith('thread'));
});

test('in a file that is counted, a change to the replacement alone does not search again', async t => {
  const { button, count, open, type } = await editorWithFind(t);
  open();
  act(() => { fireEvent.click(button('Toggle replace')); });
  type('Find', 'Preparación');
  const scans = t.mock.method(SearchQuery.prototype, 'getCursor');
  type('Replace with', 'Setup');
  type('Replace with', 'Setup2');
  assert.equal(scans.mock.callCount(), 0);
  assert.equal(count(), '4 matches');
});

test('the Escape that closes Find never reaches the reader around the editor, and the next one does', async t => {
  const { editor, field, count, open, type, press } = await editorWithFind(t);
  // The reader is a Base UI dialog: it closes on any Escape that bubbles to the document, whether
  // or not something prevented its default (pdf-viewer.test.ts covers the dialog itself).
  const reached: string[] = [];
  const reader = (event: KeyboardEvent) => { if (event.key === 'Escape') reached.push(document.activeElement === editor.contentDOM ? 'text' : 'bar'); };
  document.addEventListener('keydown', reader);
  t.after(() => document.removeEventListener('keydown', reader));
  const escapeText = () => act(() => {
    editor.contentDOM.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
  });
  // Find opened empty, then with a match found by Enter, as in the packaged app.
  open();
  press(field('Find'), 'Escape');
  assert.equal(searchPanelOpen(editor.state), false);
  assert.equal(document.activeElement, editor.contentDOM, 'the caret returns to the source');
  open();
  type('Find', '\\label');
  press(field('Find'), 'Enter');
  assert.equal(count(), '1 of 1');
  press(field('Find'), 'Escape');
  assert.equal(searchPanelOpen(editor.state), false);
  assert.deepEqual(reached, []);
  // With the caret in the text and Find open, Escape closes only Find.
  open();
  act(() => { editor.focus(); });
  escapeText();
  assert.equal(searchPanelOpen(editor.state), false);
  assert.deepEqual(reached, []);
  // With Find closed the next Escape is the reader's, even while the found match is still selected.
  assert.equal(editor.state.selection.main.empty, false);
  escapeText();
  assert.deepEqual(reached, ['text']);
});

test('in a file too long to count, each explicit command still works and says when it found nothing or too much', async t => {
  const line = 'Sea $G$ un grupo finito y $H$ un subgrupo normal.\n';
  const long = `twin ${line.repeat(5000)}twin`;
  const { editor, field, button, count, open, type, press } = await editorWithFind(t, { text: long });
  open();
  type('Find', 'twin');
  press(field('Find'), 'Enter', { altKey: true });
  assert.deepEqual(editor.state.selection.ranges.map(range => editor.state.sliceDoc(range.from, range.to)), ['twin', 'twin']);
  assert.equal(editor.hasFocus, true, 'select all hands the caret to the text');
  open();
  type('Find', 'absent word');
  assert.equal(count(), '', 'nothing is claimed before a command runs');
  press(field('Find'), 'Enter');
  assert.equal(count(), 'No matches');
  type('Find', 'absent words');
  assert.equal(count(), '', 'a new query clears what the last command found');
  act(() => { fireEvent.click(button('Previous match')); });
  assert.equal(count(), 'No matches');
  type('Find', 'G');
  act(() => { fireEvent.click(button('Match case')); });
  const before = editor.state.selection;
  act(() => { fireEvent.click(button('Select all matches')); });
  assert.ok(editor.state.selection.eq(before), 'CodeMirror selects no more than 1000');
  assert.equal(count(), 'Over 1000 matches: narrow the search to select them');
  press(field('Find'), 'Enter');
  assert.equal(count(), '', 'a move that finds clears the notice');
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'G');
});
