import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createElement, createRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { undoDepth, undo } from '@codemirror/commands';
import { foldEffect, foldedRanges, unfoldEffect } from '@codemirror/language';
import { loadLatexSourceEditor } from '../../../tests/dom/component-modules.ts';

async function source(t: TestContext, text = 'first\nkeep this\nlast') {
  Object.assign(globalThis, { Window: window.Window });
  Object.defineProperty(window.Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(window.Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new window.DOMRect() });
  const { LatexSourceEditor, close } = await loadLatexSourceEditor();
  const handle = createRef<{ receive: (path: string, text: string) => void; reload: (path: string, text: string) => void; selectionRange: () => { from: number; to: number } | null; goToLine: (line: number) => void; focus: () => void }>();
  const edits: string[] = [];
  const component = (path: string, doc: string) => createElement(LatexSourceEditor, {
    path, text: doc, readOnly: false, onChange: (_path: string, value: string) => { edits.push(value); }, onSave() {}, onBuild() {}, handle,
  });
  const rendered = render(component('main.tex', text));
  const dom = rendered.container.querySelector('.cm-editor');
  assert.ok(dom instanceof HTMLElement);
  const editor = EditorView.findFromDOM(dom);
  assert.ok(editor);
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  t.mock.method(globalThis, 'requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
  t.mock.method(globalThis, 'cancelAnimationFrame', (id: number) => { frames.delete(id); });
  editor.scrollDOM.getBoundingClientRect = () => new window.DOMRect(0, 100, 500, 400);
  t.after(async () => {
    cleanup();
    t.mock.timers.reset();
    await close();
    Reflect.deleteProperty(globalThis, 'Window');
    Reflect.deleteProperty(window.Range.prototype, 'getClientRects');
    Reflect.deleteProperty(window.Range.prototype, 'getBoundingClientRect');
  });
  const receive = (next: string, path = 'main.tex') => act(() => { handle.current?.receive(path, next); });
  const choose = (path: string, doc: string) => rendered.rerender(component(path, doc));
  const marks = () => [...editor.dom.querySelectorAll('.cm-source-updated')].map(line => line.textContent);
  const frame = (tops?: number[]) => act(() => {
    [...editor.dom.querySelectorAll('.cm-source-updated')].forEach((element, index) => {
      element.getBoundingClientRect = () => new window.DOMRect(0, tops?.[index] ?? 110 + index * 30, 400, 24);
    });
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach(callback => callback(0));
  });
  const revealing = () => [...editor.dom.querySelectorAll<HTMLElement>('[data-source-reveal]')];
  return { editor, edits, receive, choose, marks, rendered, frame, revealing };
}

test('native content security authorizes the editor stylesheet from its first mount and across files', async t => {
  const trusted = document.createElement('style');
  trusted.nonce = 'native-style-nonce';
  document.head.append(trusted);
  t.after(() => trusted.remove());
  const inserted: string[] = [];
  const insert = document.head.insertBefore.bind(document.head);
  t.mock.method(document.head, 'insertBefore', (node: Node, child: Node | null) => {
    if (node instanceof window.HTMLStyleElement) inserted.push(node.nonce);
    return insert(node, child);
  });
  const { editor, choose } = await source(t, '\\documentclass{article}\nHello');
  assert.deepEqual(inserted, ['native-style-nonce']);
  assert.equal(editor.state.facet(EditorView.cspNonce), 'native-style-nonce');
  choose('methods.tex', 'Other file');
  assert.equal(editor.state.facet(EditorView.cspNonce), 'native-style-nonce');
  choose('main.tex', 'Ignored seed');
  assert.equal(editor.state.doc.toString(), '\\documentclass{article}\nHello');
  assert.equal(editor.state.facet(EditorView.cspNonce), 'native-style-nonce');
});

test('receiving source preserves selection, focus and folds, clears stale undo, and never echoes a save', async t => {
  const { editor, edits, receive, marks } = await source(t, 'red middle blue\nfold one\nfold two\nend');
  act(() => {
    editor.dispatch({ changes: { from: editor.state.doc.length, insert: '!' } });
    editor.dispatch({ selection: { anchor: 4, head: 10 }, effects: foldEffect.of({ from: 23, to: 32 }) });
    editor.focus();
  });
  assert.equal(undoDepth(editor.state), 1);
  receive('longer middle green\nfold one\nfold two\nend!');
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'middle');
  assert.equal(editor.hasFocus, true);
  assert.equal(foldedRanges(editor.state).size, 1);
  assert.equal(undoDepth(editor.state), 0);
  assert.equal(undo(editor), false);
  assert.deepEqual(edits, ['red middle blue\nfold one\nfold two\nend!']);
  assert.deepEqual(marks(), ['longer middle green']);
  receive('short middle yellow\nfold one\nfold two\nend!');
  assert.equal(undoDepth(editor.state), 0);
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'middle');
});

test('successive updates replace their marks and expire without an old timer clearing a newer update', async t => {
  const { receive, marks, frame, revealing } = await source(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  receive('changed\nkeep this\nlast');
  assert.equal(revealing().length, 0, 'text is readable before the first frame');
  frame();
  assert.equal(revealing()[0].dataset.sourceReveal, 'fade');
  act(() => { t.mock.timers.tick(500); });
  receive('changed\nkeep this\nnew ending');
  assert.deepEqual(marks(), ['new ending']);
  assert.equal(revealing().length, 0);
  frame();
  act(() => { t.mock.timers.tick(200); });
  assert.deepEqual(revealing().map(element => element.textContent), ['new ending']);
  act(() => { t.mock.timers.tick(400); });
  assert.deepEqual(marks(), []);
  assert.equal(revealing().length, 0);
});

test('source reveal survives CodeMirror selection and focus updates until its cleanup deadline', async t => {
  const { editor, receive, frame, revealing, edits, marks } = await source(t, 'old words\nkeep this');
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  receive('changed words\nkeep this');
  frame();
  const original = revealing()[0];
  assert.ok(original);
  act(() => { t.mock.timers.tick(200); });
  act(() => {
    editor.dispatch({ selection: { anchor: 8, head: 13 } });
    editor.focus();
  });
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'words');
  assert.deepEqual(revealing().map(element => [element.textContent, element.dataset.sourceReveal, element.style.animationDelay]), [['changed words', 'sweep', '40ms']]);
  assert.equal(revealing()[0], original, 'updating selection keeps the existing animation node');
  assert.deepEqual(edits, [], 'motion state never echoes source edits');
  act(() => { t.mock.timers.tick(400); });
  assert.deepEqual(marks(), []);
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'words');
});

test('file switches do not replay marks, and background updates preserve that file’s selection', async t => {
  const { editor, receive, choose, marks, edits } = await source(t);
  act(() => { editor.dispatch({ selection: { anchor: 6, head: 15 } }); });
  receive('new first\nkeep this\nlast');
  choose('methods.tex', 'Other file');
  receive('updated first\nkeep this\nlast');
  assert.equal(editor.state.doc.toString(), 'Other file');
  assert.deepEqual(marks(), []);
  choose('main.tex', 'This seed must not replace the cached file');
  assert.equal(editor.state.doc.toString(), 'updated first\nkeep this\nlast');
  assert.equal(editor.state.sliceDoc(editor.state.selection.main.from, editor.state.selection.main.to), 'keep this');
  assert.deepEqual(marks(), []);
  assert.deepEqual(edits, []);
});

test('typing clears external feedback; normalized identical snapshots do not reset local undo', async t => {
  const { editor, receive, marks } = await source(t);
  receive('𝛼\nkeep this\nlast');
  assert.deepEqual(marks(), ['𝛼']);
  act(() => { editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' local' } }); });
  assert.deepEqual(marks(), []);
  receive('𝛼\r\nkeep this\r\nlast local');
  assert.equal(undoDepth(editor.state), 1);
  receive('');
  assert.equal(editor.state.doc.length, 0);
  assert.equal(marks().length, 0, 'a complete deletion has no remaining ink to reveal');
});

test('only visible changed source lines reveal, with syntax inside one wrapping span and bounded stagger', async t => {
  const { editor, receive, frame, revealing } = await source(t, 'keep\nold\nold\nold\nold\nold\nold\nold');
  t.mock.method(window, 'matchMedia', (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  const long = '\\textbf{a changed paragraph} ' + 'readable source '.repeat(60);
  receive(`keep\n${long}\nnew 2\nnew 3\nnew 4\nnew 5\nnew 6\nnew offscreen`);
  assert.equal(revealing().length, 0);
  frame([110, 150, 190, 230, 270, 310, 900]);
  const lines = revealing();
  assert.deepEqual(lines.map(element => element.textContent), [long, 'new 2', 'new 3', 'new 4', 'new 5', 'new 6']);
  assert.deepEqual(lines.map(element => element.style.animationDelay), ['40ms', '80ms', '120ms', '160ms', '200ms', '200ms']);
  assert.ok(lines.every(element => element.tagName === 'SPAN' && element.dataset.sourceReveal === 'sweep'));
  assert.ok(lines[0].querySelector('span'), 'syntax colours remain inside the single outer reveal');
  assert.equal(editor.state.doc.line(2).text, long);
  assert.equal(editor.dom.querySelector('.cm-line')?.textContent, 'keep');
});

test('reduced motion, deletion-only edits, cancelled frames and a stalled frame leave source readable', async t => {
  const { editor, receive, frame, revealing, marks } = await source(t, 'prefix removed suffix\nkeep');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  receive('prefix suffix\nkeep');
  frame();
  assert.deepEqual(revealing().map(element => [element.textContent, element.dataset.sourceReveal, element.style.animationDelay]), [['prefix suffix', 'fade', '0ms']]);
  act(() => { editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' typing' } }); });
  assert.deepEqual(marks(), []);
  assert.equal(revealing().length, 0);
  receive('incoming\nkeep typing');
  act(() => { editor.dispatch({ changes: { from: editor.state.doc.length, insert: '!' } }); });
  frame();
  assert.equal(revealing().length, 0, 'a cancelled first frame cannot hide local typing');
  receive('next incoming\nkeep typing!');
  act(() => { t.mock.timers.tick(250); });
  act(() => { t.mock.timers.tick(600); });
  assert.deepEqual(marks(), [], 'the fallback cleans up even when no animation frame or animationend arrives');
  assert.equal(editor.state.doc.toString(), 'next incoming\nkeep typing!');
});

test('rapid updates cancel old masks and file changes clean up running source animations', async t => {
  const { editor, receive, frame, choose } = await source(t);
  const cancelled: string[] = [];
  const played: string[] = [];
  const animations = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'getAnimations');
  t.after(() => {
    if (animations) Object.defineProperty(window.HTMLElement.prototype, 'getAnimations', animations);
    else Reflect.deleteProperty(window.HTMLElement.prototype, 'getAnimations');
  });
  Object.defineProperty(window.HTMLElement.prototype, 'getAnimations', { configurable: true, value: function(this: HTMLElement) {
    const text = this.textContent ?? '';
    return [{ animationName: 'rdWriteIn', currentTime: 50, play: () => { played.push(text); }, cancel: () => { cancelled.push(text); } }];
  } });
  receive('new first\nkeep this\nlast');
  frame();
  const prior = editor.dom.querySelector<HTMLElement>('[data-source-reveal]');
  assert.ok(prior);
  receive('newer first\nkeep this\nlast');
  assert.deepEqual(cancelled, ['new first']);
  assert.equal(prior.dataset.sourceReveal, undefined);
  frame();
  assert.deepEqual(played, ['new first', 'newer first']);
  const latest = editor.dom.querySelector<HTMLElement>('[data-source-reveal]');
  assert.ok(latest);
  choose('methods.tex', 'Other file');
  assert.deepEqual(cancelled, ['new first', 'newer first']);
  assert.equal(latest.dataset.sourceReveal, undefined);
});

test('changes inside a folded source block do not reveal its placeholder or replay when unfolded', async t => {
  const { editor, receive, frame, marks, revealing } = await source(t, 'top\nhidden one\nhidden two\nbottom');
  act(() => { editor.dispatch({ effects: foldEffect.of({ from: 3, to: 24 }) }); });
  receive('top\nhidden revised\nhidden two\nbottom');
  frame();
  assert.equal(foldedRanges(editor.state).size, 1);
  assert.deepEqual(marks(), []);
  assert.deepEqual(revealing(), []);
  assert.ok(editor.dom.querySelector('.cm-foldPlaceholder'));
  act(() => { editor.dispatch({ effects: unfoldEffect.of({ from: 3, to: 28 }) }); });
  assert.equal(foldedRanges(editor.state).size, 0);
  frame();
  assert.deepEqual(revealing(), []);
});
