import '../../../tests/dom/dom-environment.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { loadPassageHandles } from '../../../tests/dom/component-modules.ts';

test('a mouse press on either handle adjusts text through the editor, including a release without a pointer event', async t => {
  const { PassageHandles, close } = await loadPassageHandles();
  t.after(async () => { cleanup(); await close(); });
  Object.assign(globalThis, { Text: window.Text, AbortController: window.AbortController });

  const stage = document.createElement('div');
  const root = document.createElement('article');
  const editor = document.createElement('textarea');
  stage.append(root, editor);
  document.body.append(stage);
  t.after(() => stage.remove());
  const paragraphs = ['A red fox', 'ran home', 'Other section'].map((text, index) => {
    const p = document.createElement('p');
    p.dataset.passage = String(index);
    p.dataset.section = index === 2 ? 'other' : 'main';
    p.append(text);
    root.append(p);
    return p;
  });
  // The DOM runner has no layout engine. Each character is 10px wide on a 20px row.
  const rect = (x: number, y: number, width: number, height: number) => new window.DOMRect(x, y, width, height);
  Object.assign(stage, { getBoundingClientRect: () => rect(0, 0, 140, 90) });
  Object.assign(root, { getBoundingClientRect: () => rect(0, 0, 140, 90) });
  Object.assign(window.Range.prototype, {
    getClientRects(this: Range) {
      const row = paragraphs.indexOf(this.startContainer.parentElement as HTMLParagraphElement);
      return [rect(10 * this.startOffset, 10 + 30 * row, 10, 20)];
    },
  });
  const paragraphAt = (y: number) => paragraphs[Math.floor((y - 10) / 30)];
  Object.assign(document, {
    elementFromPoint: (x: number, y: number) => x < 0 ? editor : paragraphAt(y),
    caretPositionFromPoint: (x: number, y: number) => ({ offsetNode: paragraphAt(y).firstChild, offset: Math.round(x / 10) }),
  });
  let range = document.createRange();
  range.setStart(paragraphs[0].firstChild!, 2);
  range.setEnd(paragraphs[0].firstChild!, 5);
  const moved: string[] = [];
  const committed: string[] = [];
  const props = {
    onCancel: () => assert.fail('Adjusting the selection dismissed the editor'),
    root, acrossPassages: true, range: () => range,
    onMove: (next: Range) => moved.push(next.toString()),
    onEnd: (next: Range | null) => {
      assert.ok(next);
      range = next;
      committed.push(next.toString());
    },
  };
  const handles = render(createElement(PassageHandles, props), { container: stage.appendChild(document.createElement('div')) });
  const handle = (edge: string) => within(stage).getByRole('button', { name: 'Extend selection ' + edge });
  fireEvent.mouseDown(handle('end'), { clientX: 50, clientY: 35, button: 0 });
  fireEvent.mouseMove(editor, { clientX: 30, clientY: 65, buttons: 1 });
  assert.deepEqual(moved, ['red foxran']);
  fireEvent.mouseMove(editor, { clientX: -5, clientY: 65, buttons: 1 });
  fireEvent.mouseMove(editor, { clientX: 30, clientY: 95, buttons: 1 });
  assert.deepEqual(moved, ['red foxran']);
  fireEvent.mouseUp(editor, { clientX: 30, clientY: 65, button: 0 });
  assert.deepEqual(committed, ['red foxran']);
  assert.equal(fireEvent.click(editor, { button: 0, detail: 1 }), false);
  handles.rerender(createElement(PassageHandles, props));
  fireEvent.mouseDown(handle('start'), { clientX: 20, clientY: 5, button: 0 });
  fireEvent.mouseUp(paragraphs[0], { clientX: 60, clientY: 5, button: 0 });
  assert.deepEqual(committed, ['red foxran', 'foxran']);
  fireEvent.mouseDown(editor, { button: 0 });
  assert.equal(fireEvent.click(editor, { button: 0, detail: 1 }), true);

  handles.rerender(createElement(PassageHandles, props));
  const end = handle('end');
  Object.assign(end, { setPointerCapture() {} });
  fireEvent.pointerDown(end, { button: 0, pointerType: 'mouse', pointerId: 1, clientX: 30, clientY: 65 });
  fireEvent.lostPointerCapture(end, { pointerId: 1 });
  fireEvent.pointerUp(editor, { button: 0, pointerId: 1, clientX: 80, clientY: 65 });
  assert.deepEqual(committed, ['red foxran', 'foxran', 'foxran home']);

  range = document.createRange();
  range.setStart(paragraphs[0].firstChild!, 2);
  range.setEnd(paragraphs[0].firstChild!, 5);
  handles.rerender(createElement(PassageHandles, props));
  // A summary commit replaces the marked run after the handles have rendered.
  paragraphs[0].replaceChildren(document.createTextNode('A red fox'));
  range = document.createRange();
  range.setStart(paragraphs[0].firstChild!, 2);
  range.setEnd(paragraphs[0].firstChild!, 5);
  fireEvent.mouseDown(handle('end'), { clientX: 50, clientY: 35, button: 0 });
  fireEvent.mouseUp(paragraphs[0], { clientX: 90, clientY: 35, button: 0 });
  assert.equal(committed.at(-1), 'red fox');

  // The handles lie over the ends of the word a double click took. A third click that lands on
  // one is for the paragraph under it.
  handles.rerender(createElement(PassageHandles, props));
  fireEvent.mouseDown(editor, { button: 0 });
  fireEvent.click(handle('start'), { button: 0, detail: 3, clientX: 20, clientY: 45 });
  assert.equal(committed.at(-1), 'ran home');
});

test('repeated arrow keys keep each caret across replaced text runs and trimmed spaces', async t => {
  const { PassageHandles, close } = await loadPassageHandles();
  t.after(async () => { cleanup(); await close(); });
  Object.assign(globalThis, { Text: window.Text, NodeFilter: window.NodeFilter });
  const rect = () => new window.DOMRect(0, 0, 120, 24);
  Object.assign(window.Range.prototype, { getClientRects: () => [rect()], getBoundingClientRect: rect });

  const stage = document.createElement('div');
  const root = document.createElement('article');
  const paragraph = document.createElement('p');
  paragraph.dataset.passage = 'intro';
  const text = 'An unmarked paragraph.';
  paragraph.textContent = text;
  root.append(paragraph);
  stage.append(root);
  document.body.append(stage);
  t.after(() => stage.remove());
  Object.assign(root, { getBoundingClientRect: rect });

  const selection = window.getSelection()!;
  // jsdom does not implement Selection.modify. The fixture has one ASCII text run.
  Object.assign(selection, { modify(_alter: string, direction: string) {
    const offset = selection.focusNode === paragraph ? (selection.focusOffset ? text.length : 0) : selection.focusOffset;
    selection.extend(paragraph.firstChild!, Math.max(0, Math.min(text.length, offset + (direction === 'left' ? -1 : 1))));
  } });
  let quote = text;
  render(createElement(PassageHandles, {
    onCancel: () => assert.fail('Adjusting the selection dismissed the editor'),
    root, acrossPassages: true,
    range: () => {
      const selected = document.createRange();
      const start = text.indexOf(quote);
      selected.setStart(paragraph.firstChild!, start);
      selected.setEnd(paragraph.firstChild!, start + quote.length);
      return selected;
    },
    onMove: () => assert.fail('keyboard adjustment began a pointer drag'),
    onEnd: (selected: Range | null) => {
      assert.ok(selected);
      quote = selected.toString().trim();
      paragraph.replaceChildren(document.createTextNode(text));
    },
  }), { container: stage.appendChild(document.createElement('div')) });

  const press = (key: string, expected: string) => {
    fireEvent.keyDown(document.activeElement!, { key });
    assert.equal(quote, expected);
  };
  const end = within(root).getByRole('button', { name: 'Extend selection end' });
  end.focus();
  for (const expected of ['An unmarked paragraph', 'An unmarked paragrap', 'An unmarked paragra', 'An unmarked paragr']) {
    press('ArrowLeft', expected);
  }
  assert.equal(document.activeElement, end);
  const start = within(root).getByRole('button', { name: 'Extend selection start' });
  start.focus();
  for (const expected of ['n unmarked paragr', 'unmarked paragr', 'unmarked paragr', 'nmarked paragr']) {
    press('ArrowRight', expected);
  }
  for (const expected of ['unmarked paragr', 'unmarked paragr', 'n unmarked paragr', 'An unmarked paragr']) {
    press('ArrowLeft', expected);
  }
  assert.equal(document.activeElement, start);
});
